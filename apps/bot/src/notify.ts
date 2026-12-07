import { createClient } from "@supabase/supabase-js";
import { env } from "./env";

interface ServiceCallEvent {
  type: "waiter" | "bill" | "help" | "master" | "discount";
  table_number: number;
  /** Для «discount»: имя и телефон гостя — чтобы официант нашёл его в кассе. */
  guest?: { name: string | null; phone: string | null } | null;
}

interface ShiftPhotoEvent {
  kind: "open" | "close" | "tech";
  /** Для kind = "tech": текст тех. задачи. */
  caption: string | null;
  role: "bar" | "hookah" | "kitchen" | "cleaning" | "waiter";
  staffName: string | null;
  /** Скачивает байты всех фото этого открытия/закрытия смены (одна группа, обычно 1–3 штуки). */
  downloadPhotos: () => Promise<Buffer[]>;
}

/**
 * Подписывается на новые записи в service_calls через Supabase Realtime
 * и вызывает onCall с уже подставленным номером стола.
 *
 * В таблице service_calls (см. supabase/migrations/0001_init.sql) хранится
 * table_id, а не номер стола напрямую — здесь держим маленький кэш
 * restaurant_tables, чтобы не ходить в БД на каждое уведомление.
 */
// Supabase Realtime иногда молча роняет websocket-соединение (например, после
// сетевого сбоя или рестарта контейнера) — без явной ошибки, просто канал
// переходит в CLOSED/TIMED_OUT/CHANNEL_ERROR и больше никогда не пришлёт
// событие. .subscribe() без обработки этих статусов выглядит "живым" в логах
// (одна строка про SUBSCRIBED при старте) и после такого обрыва тихо
// перестаёт работать. Поэтому логируем каждый статус и переподписываемся
// заново при разрыве, вместо того чтобы полагаться на то, что соединение
// сама себя восстановит.
function resubscribable(label: string, createChannel: () => ReturnType<ReturnType<typeof createClient>["channel"]>) {
  let attempt = 0;
  function connect() {
    const channel = createChannel();
    // Once we've decided to reconnect for THIS channel instance, ignore any
    // further status callbacks it fires — calling channel.unsubscribe()
    // synchronously from inside this callback re-triggers a CLOSED event on
    // the same tick, which re-enters this same callback and recurses until
    // the stack overflows. `settled` stops that re-entrancy, and the actual
    // unsubscribe/reconnect happens later, outside this call stack.
    let settled = false;
    channel.subscribe((status: string) => {
      if (settled) return;
      if (status === "SUBSCRIBED") {
        attempt = 0;
        console.log(`Подписка на ${label} активна.`);
        return;
      }
      if (status === "CLOSED" || status === "TIMED_OUT" || status === "CHANNEL_ERROR") {
        settled = true;
        attempt += 1;
        const delayMs = Math.min(30_000, 1_000 * 2 ** attempt);
        console.error(`Подписка на ${label} прервалась (${status}), переподключаюсь через ${delayMs}мс.`);
        setTimeout(() => {
          try {
            channel.unsubscribe();
          } catch (err) {
            console.error(`Не удалось отписаться от старого канала ${label}:`, err);
          }
          connect();
        }, delayMs);
      }
    });
  }
  connect();
}

export function watchServiceCalls(onCall: (event: ServiceCallEvent) => void | Promise<void>) {
  const supabase = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
  const tableNumberById = new Map<string, number>();

  async function refreshTablesCache() {
    const { data, error } = await supabase.from("restaurant_tables").select("id, number");
    if (error) {
      console.error("Не удалось получить список столов:", error.message);
      return;
    }
    tableNumberById.clear();
    for (const row of data ?? []) {
      tableNumberById.set(row.id as string, row.number as number);
    }
  }

  refreshTablesCache();
  // Столы меняются редко — обновляем кэш раз в 5 минут, не на каждый вызов.
  setInterval(refreshTablesCache, 5 * 60_000);

  resubscribable("service_calls", () =>
    supabase.channel(`service_calls_inserts_${Date.now()}`).on(
      "postgres_changes",
      { event: "INSERT", schema: "public", table: "service_calls" },
      async (payload) => {
        const row = payload.new as { type: ServiceCallEvent["type"]; table_id: string; guest_id?: string | null };
        if (!tableNumberById.has(row.table_id)) await refreshTablesCache();
        const tableNumber = tableNumberById.get(row.table_id) ?? 0;
        let guest: ServiceCallEvent["guest"] = null;
        if (row.guest_id) {
          const { data } = await supabase.from("guests").select("display_name, phone").eq("id", row.guest_id).maybeSingle();
          if (data) guest = { name: (data.display_name as string | null) ?? null, phone: (data.phone as string | null) ?? null };
        }
        await onCall({ type: row.type, table_number: tableNumber, guest });
      },
    ),
  );
}

/**
 * Подписывается на новые записи в shift_photo_uploads (миниапп кладёт туда
 * строку сразу после загрузки фото в Storage-бакет shift-photos — см.
 * supabase/migrations/0002_shift_photos.sql). Мы намеренно НЕ храним фото:
 * onEvent должен переслать его (например, в Telegram), а после этого — вне
 * зависимости от результата — файл и запись удаляются, чтобы фото нигде не
 * оседало постоянно.
 */
export function watchShiftPhotos(onEvent: (event: ShiftPhotoEvent) => void | Promise<void>) {
  const supabase = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);

  type PhotoRow = {
    id: string;
    shift_id: string | null;
    kind: "open" | "close" | "tech";
    caption?: string | null;
    role: "bar" | "hookah" | "kitchen" | "cleaning" | "waiter";
    storage_path: string;
    staff_name: string | null;
  };
  // Фото одного открытия/закрытия смены (до 3 штук) приходят отдельными строками
  // почти одновременно — склеиваем их в одну группу и шлём в Telegram одним
  // сообщением-альбомом. Группа отправляется, когда 4 секунды новых фото нет
  // (или через 12 секунд после первого).
  const QUIET_MS = 4000;
  const MAX_WAIT_MS = 12000;
  // queued защищает от двойной отправки, когда одну строку ловят и Realtime,
  // и запасной опрос.
  const queued = new Set<string>();
  const groups = new Map<string, { rows: PhotoRow[]; timer: ReturnType<typeof setTimeout>; firstAt: number }>();

  async function flush(key: string) {
    const group = groups.get(key);
    if (!group) return;
    groups.delete(key);
    clearTimeout(group.timer);
    const rows = group.rows;
    const first = rows[0];
    let sent = false;
    try {
      await onEvent({
        kind: first.kind,
        caption: first.caption ?? null,
        role: first.role,
        staffName: first.staff_name,
        downloadPhotos: async () => {
          const buffers: Buffer[] = [];
          for (const row of rows) {
            const { data, error } = await supabase.storage.from("shift-photos").download(row.storage_path);
            if (error || !data) {
              console.error("Не удалось скачать фото смены:", error?.message);
              continue;
            }
            buffers.push(Buffer.from(await data.arrayBuffer()));
          }
          return buffers;
        },
      });
      sent = true;
    } catch (err) {
      console.error("Ошибка при обработке фото смены (повторим через 15 с):", err);
    } finally {
      // Удаляем только после успешной отправки. При ошибке (Telegram/сеть) строки
      // остаются — запасной опрос раз в 15 с попробует снова (старше 6 ч — чистится).
      if (sent) {
        await supabase.storage.from("shift-photos").remove(rows.map((r) => r.storage_path));
        await supabase.from("shift_photo_uploads").delete().in("id", rows.map((r) => r.id));
      }
      rows.forEach((r) => queued.delete(r.id));
    }
  }

  function enqueue(row: PhotoRow) {
    if (queued.has(row.id)) return;
    queued.add(row.id);
    const key = [row.shift_id ?? "", row.role, row.kind, row.staff_name ?? "", row.caption ?? ""].join("|");
    const existing = groups.get(key);
    if (existing) {
      existing.rows.push(row);
      clearTimeout(existing.timer);
      const wait = Math.max(0, Math.min(QUIET_MS, MAX_WAIT_MS - (Date.now() - existing.firstAt)));
      existing.timer = setTimeout(() => void flush(key), wait);
    } else {
      groups.set(key, { rows: [row], firstAt: Date.now(), timer: setTimeout(() => void flush(key), QUIET_MS) });
    }
  }

  // Запасной путь: событие Realtime может потеряться (перезапуск бота,
  // переподключение) — раз в 15 сек добираем необработанные строки из таблицы.
  async function pollPending() {
    const { data, error } = await supabase
      .from("shift_photo_uploads")
      .select("id, shift_id, kind, caption, role, storage_path, staff_name, created_at")
      .order("created_at", { ascending: true })
      .limit(30);
    if (error) {
      console.error("shift_photo_uploads: ошибка опроса:", error.message);
      return;
    }
    for (const row of (data ?? []) as (PhotoRow & { created_at: string })[]) {
      // Фото старше 6 часов не пересылаем задним числом (устарело) — просто чистим.
      if (Date.now() - Date.parse(row.created_at) > 6 * 3600_000) {
        await supabase.storage.from("shift-photos").remove([row.storage_path]);
        await supabase.from("shift_photo_uploads").delete().eq("id", row.id);
        continue;
      }
      enqueue(row);
    }
  }
  pollPending();
  setInterval(pollPending, 15000);

  resubscribable("shift_photo_uploads", () =>
    supabase.channel(`shift_photo_uploads_inserts_${Date.now()}`).on(
      "postgres_changes",
      { event: "INSERT", schema: "public", table: "shift_photo_uploads" },
      (payload) => {
        enqueue(payload.new as PhotoRow);
      },
    ),
  );
}

interface StaffInviteEvent {
  id: string;
  fullName: string;
  phone: string | null;
  telegramId: string | null;
  /** Проставляет итог обработки приглашения (ссылка/ошибка) в saff_invites. */
  markSent: (inviteLink: string) => Promise<void>;
  markFailed: (error: string) => Promise<void>;
}

/**
 * Подписывается на новые заявки на приглашение сотрудника (кнопка
 * "Пригласить" в разделе "Сотрудники" у руководителя, см.
 * supabase/migrations/0012_salary_screen.sql и createStaffInvite в
 * apps/miniapp/src/data/repo.ts). onInvite сам решает, как создать
 * инвайт-ссылку (нужны права администратора бота в рабочем чате) — здесь
 * только доставка события и запись результата обратно в staff_invites.
 */
export function watchStaffInvites(onInvite: (event: StaffInviteEvent) => void | Promise<void>) {
  const supabase = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);

  resubscribable("staff_invites", () =>
    supabase.channel(`staff_invites_inserts_${Date.now()}`).on(
      "postgres_changes",
      { event: "INSERT", schema: "public", table: "staff_invites" },
      async (payload) => {
        const row = payload.new as { id: string; full_name: string; phone: string | null; telegram_id: string | null; status: string };
        if (row.status !== "pending") return;
        try {
          await onInvite({
            id: row.id,
            fullName: row.full_name,
            phone: row.phone,
            telegramId: row.telegram_id,
            markSent: async (inviteLink: string) => {
              await supabase.from("staff_invites").update({ status: "sent", invite_link: inviteLink, handled_at: new Date().toISOString() }).eq("id", row.id);
            },
            markFailed: async (error: string) => {
              await supabase.from("staff_invites").update({ status: "failed", error, handled_at: new Date().toISOString() }).eq("id", row.id);
            },
          });
        } catch (err) {
          console.error("Ошибка при обработке приглашения сотрудника:", err);
          await supabase.from("staff_invites").update({ status: "failed", error: String(err), handled_at: new Date().toISOString() }).eq("id", row.id);
        }
      },
    ),
  );
}

interface StaffArchivedEvent {
  staffId: string;
  name: string;
  telegramId: number | null;
}

/**
 * Подписывается на архивацию сотрудника (кнопка "Удалить" в карточке
 * сотрудника у руководителя — помечает staff.archived=true, саму строку и
 * историю начислений не трогает, см. 0012_salary_screen.sql). onArchived
 * должен вывести человека из рабочих чатов; отключение ПИН-кода на
 * терминале Quick Resto бот сделать не может (нет такого API) — это
 * остаётся ручным шагом для руководителя.
 */
export function watchStaffArchived(onArchived: (event: StaffArchivedEvent) => void | Promise<void>) {
  const supabase = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);

  resubscribable("staff_archived", () =>
    supabase.channel(`staff_archived_updates_${Date.now()}`).on(
      "postgres_changes",
      { event: "UPDATE", schema: "public", table: "staff" },
      async (payload) => {
        const before = payload.old as { archived?: boolean };
        const after = payload.new as { id: string; name: string; telegram_id: number | null; archived?: boolean };
        if (before.archived || !after.archived) return; // интересует только переход false -> true
        try {
          await onArchived({ staffId: after.id, name: after.name, telegramId: after.telegram_id != null ? Math.abs(after.telegram_id) : null });
        } catch (err) {
          console.error("Ошибка при обработке архивации сотрудника:", err);
        }
      },
    ),
  );
}

interface PayrollRecalcRequestEvent {
  id: string;
  date: string; // ISO YYYY-MM-DD
  markDone: (result: string) => Promise<void>;
  markFailed: (error: string) => Promise<void>;
}

/**
 * Кнопка "Начислить ЗП за дату" в мини-аппе (экран "Руководитель" → "График")
 * пишет сюда вместо того, чтобы дёргать бота напрямую — у миниаппа нет
 * credentials Quick Resto и сервисного ключа Supabase, они есть только у
 * бота. onRequest должен вызвать manuallyAccrueDate (см. quickresto.ts) и
 * вызвать markDone/markFailed — миниапп покажет результат через realtime.
 */
export function watchPayrollRecalcRequests(onRequest: (event: PayrollRecalcRequestEvent) => void | Promise<void>) {
  const supabase = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);

  resubscribable("payroll_recalc_requests", () =>
    supabase.channel(`payroll_recalc_requests_inserts_${Date.now()}`).on(
      "postgres_changes",
      { event: "INSERT", schema: "public", table: "payroll_recalc_requests" },
      async (payload) => {
        const row = payload.new as { id: string; date: string; status: string };
        if (row.status !== "pending") return;
        try {
          await onRequest({
            id: row.id,
            date: row.date,
            markDone: async (result: string) => {
              await supabase.from("payroll_recalc_requests").update({ status: "done", result, handled_at: new Date().toISOString() }).eq("id", row.id);
            },
            markFailed: async (error: string) => {
              await supabase.from("payroll_recalc_requests").update({ status: "failed", result: error, handled_at: new Date().toISOString() }).eq("id", row.id);
            },
          });
        } catch (err) {
          console.error("Ошибка при обработке запроса на пересчёт ЗП:", err);
          await supabase.from("payroll_recalc_requests").update({ status: "failed", result: String(err), handled_at: new Date().toISOString() }).eq("id", row.id);
        }
      },
    ),
  );
}

interface LoyaltyCardRequestEvent {
  id: string;
  guestId: string;
  markDone: (result: string) => Promise<void>;
  markFailed: (error: string) => Promise<void>;
}

/**
 * "Создать карту лояльности" в мини-аппе (и у гостя в своём кабинете, и у
 * мастера в карточке гостя) пишет сюда вместо прямого вызова Quick Resto —
 * тот же мотив, что у payroll_recalc_requests выше: у миниаппа нет и не
 * должно быть credentials Quick Resto. onRequest должен сам прочитать
 * нужные поля гостя из guests (id гостя есть в событии), вызвать
 * createLoyaltyCardInQuickResto (см. quickresto.ts) и обновить
 * guests.quickresto_customer_id/quickresto_qr_key.
 */
export function watchLoyaltyCardRequests(onRequest: (event: LoyaltyCardRequestEvent) => void | Promise<void>) {
  const supabase = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);

  // Запасной путь: Realtime-событие может потеряться (переподключение, бот
  // был перезапущен в момент вставки). Раз в 15 сек добираем pending-запросы
  // напрямую из таблицы. inFlight защищает от двойной обработки одной строки.
  const inFlight = new Set<string>();
  async function handleRow(row: { id: string; guest_id: string; status: string }) {
    if (row.status !== "pending" || inFlight.has(row.id)) return;
    inFlight.add(row.id);
    try {
      await onRequest({
        id: row.id,
        guestId: row.guest_id,
        markDone: async (result: string) => {
          await supabase.from("loyalty_card_requests").update({ status: "done", result, handled_at: new Date().toISOString() }).eq("id", row.id);
        },
        markFailed: async (error: string) => {
          await supabase.from("loyalty_card_requests").update({ status: "failed", result: error, handled_at: new Date().toISOString() }).eq("id", row.id);
        },
      });
    } catch (err) {
      console.error("Ошибка при обработке запроса на создание карты лояльности:", err);
      await supabase.from("loyalty_card_requests").update({ status: "failed", result: String(err), handled_at: new Date().toISOString() }).eq("id", row.id);
    } finally {
      inFlight.delete(row.id);
    }
  }
  async function pollPending() {
    // Устаревшие запросы (бот был выключен/событие потерялось) не обрабатываем
    // задним числом — иначе в Quick Resto можно создать дубль клиента спустя
    // дни. Помечаем failed, повторить можно кнопкой в карточке гостя.
    await supabase
      .from("loyalty_card_requests")
      .update({ status: "failed", result: "Запрос устарел — повторите кнопкой в карточке гостя", handled_at: new Date().toISOString() })
      .eq("status", "pending")
      .lt("created_at", new Date(Date.now() - 30 * 60_000).toISOString());
    const { data, error } = await supabase
      .from("loyalty_card_requests")
      .select("id, guest_id, status")
      .eq("status", "pending")
      .order("created_at", { ascending: true })
      .limit(10);
    if (error) {
      console.error("loyalty_card_requests: ошибка опроса:", error.message);
      return;
    }
    for (const row of data ?? []) await handleRow(row);
  }
  pollPending();
  setInterval(pollPending, 15000);

  resubscribable("loyalty_card_requests", () =>
    supabase.channel(`loyalty_card_requests_inserts_${Date.now()}`).on(
      "postgres_changes",
      { event: "INSERT", schema: "public", table: "loyalty_card_requests" },
      async (payload) => {
        await handleRow(payload.new as { id: string; guest_id: string; status: string });
      },
    ),
  );
}
