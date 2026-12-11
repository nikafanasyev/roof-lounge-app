import { randomUUID } from "node:crypto";
import { Bot, InlineKeyboard, InputFile, InputMediaBuilder } from "grammy";
import { createClient } from "@supabase/supabase-js";
import { env } from "./env";
import { watchLoyaltyCardRequests, watchPayrollRecalcRequests, watchServiceCalls, watchShiftPhotos, watchStaffArchived, watchStaffInvites } from "./notify";
import { startShiftNotifier } from "./shiftNotify";
import { startFlavorProposalNotifier } from "./flavorNotify";
import { buildGuestPost, getTodayShift, scheduleDailyGuestPost, sendGuestPost } from "./guestPost";
import { buildExpensesWorkbook, buildSalaryWorkbook, payrollPeriodForDate } from "./reports";
import { createLoyaltyCardInQuickResto, fetchRevenueSplitForDate, manuallyAccrueDate, manuallySyncCashSplit, debugCashSplit, scheduleDailyCashSplitSync, buildCashReconText, scheduleDailyCashRecon, scheduleCashInRegisterSync, scheduleUnclosedZoneCheck, scheduleWeeklyTechFines, watchArrivalWithoutOpen, scheduleDailyCrmCustomerSync, scheduleDailyPayrollJob, watchQuickRestoShifts, type ProcessScheduledDateResult } from "./quickresto";

const bot = new Bot(env.BOT_TOKEN);

// Группа стала супергруппой — у чата новый ID, старый перестаёт работать и
// Telegram отвечает 400 "group chat was upgraded to a supergroup chat" с
// parameters.migrate_to_chat_id. Подхватываем новый ID на лету: повторяем
// запрос и подменяем ID в настройках на время работы бота. Чтобы пережить
// перезапуск, всё равно обновите STAFF_CHAT_ID (и др.) на Railway — новый ID
// пишется в логи.
bot.api.config.use(async (prev, method, payload, signal) => {
  const res = await prev(method, payload, signal);
  const newId = (res as { parameters?: { migrate_to_chat_id?: number } }).parameters?.migrate_to_chat_id;
  const oldId = (payload as { chat_id?: string | number }).chat_id;
  if (!res.ok && newId && oldId !== undefined) {
    for (const key of ["STAFF_CHAT_ID", "SHIFT_PHOTOS_CHAT_ID", "QR_CHAT_ID", "SHIFT_OPEN_CHAT_ID", "SHIFT_CLOSE_CHAT_ID"] as const) {
      if (String(env[key]) === String(oldId)) env[key] = String(newId);
    }
    console.warn(`Чат ${oldId} стал супергруппой, новый ID: ${newId} — обновите переменную окружения на Railway.`);
    return prev(method, { ...(payload as object), chat_id: newId } as typeof payload, signal);
  }
  return res;
});

bot.command("start", async (ctx) => {
  // Кнопка типа web_app (открытие мини-аппа прямо в Telegram) разрешена Telegram
  // только в личных сообщениях с ботом — в группах API отвечает BUTTON_TYPE_INVALID.
  // Поэтому в группах даём обычную ссылку в личку с ботом, а мини-апп открываем
  // кнопкой web_app только один на один.
  const isPrivate = ctx.chat.type === "private";
  const keyboard = isPrivate
    ? new InlineKeyboard().webApp("Открыть Roof Lounge", env.MINI_APP_URL)
    : new InlineKeyboard().url("Написать боту в личку", `https://t.me/${ctx.me.username}?start=open`);

  const supa = env.SUPABASE_URL && env.SUPABASE_SERVICE_ROLE_KEY ? createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY) : null;
  let isStaff = false;
  if (ctx.from && supa) {
    // Ссылка-приглашение для сотрудника (?start=staff) заводит запись в staff —
    // с этого момента приложение открывается рабочим кабинетом, а не гостевым.
    // Уволенного (telegram_id со знаком минус) заново не заводим по старой ссылке.
    const { data: activeSelf } = await supa.from("staff").select("id").eq("telegram_id", ctx.from.id).maybeSingle();
    const { data: archivedTwin } = activeSelf
      ? { data: null }
      : await supa.from("staff").select("id").eq("telegram_id", -ctx.from.id).eq("archived", true).maybeSingle();
    if (isPrivate && ctx.match === "staff" && !archivedTwin) {
      const fullName = [ctx.from.first_name, ctx.from.last_name].filter(Boolean).join(" ").trim() || "Сотрудник";
      const { error } = await supa
        .from("staff")
        .upsert({ telegram_id: ctx.from.id, name: fullName, role: "master" }, { onConflict: "telegram_id", ignoreDuplicates: true });
      if (error) console.error("start staff: не удалось записать сотрудника:", error.message);
    }
    const { data } = await supa.from("staff").select("id, archived").eq("telegram_id", ctx.from.id).maybeSingle();
    isStaff = (!!data && !data.archived) || (await isReportAdmin(ctx.from.id));
  }

  await ctx.reply(
    isStaff
      ? "Добро пожаловать в Roof Lounge.\n\nЗдесь — рабочие инструменты для персонала. Откройте приложение кнопкой ниже."
      : "Добро пожаловать в Roof Lounge!\n\nВ приложении можно позвать мастера или официанта, попросить счёт, посмотреть бонусы и настроить свой вкусовой профиль. Откройте его кнопкой ниже — а за столом достаточно отсканировать QR-код.",
    { reply_markup: keyboard },
  );
});

// Гость делится номером через WebApp.requestContact — Telegram присылает боту
// контакт. Принимаем только контакт самого отправителя (иначе можно «подтвердить»
// чужой номер) и кладём в telegram_contacts — оттуда его забирает мини-апп.
bot.on("message:contact", async (ctx) => {
  const contact = ctx.message.contact;
  if (!ctx.from || contact.user_id !== ctx.from.id) {
    await ctx.reply("Пожалуйста, поделитесь своим собственным номером через кнопку в приложении.");
    return;
  }
  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) return;
  const supa = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
  const digits = contact.phone_number.replace(/\D/g, "");
  const phone = digits.length === 11 && digits[0] === "8" ? "7" + digits.slice(1) : digits;
  const { error } = await supa
    .from("telegram_contacts")
    .upsert({ telegram_id: ctx.from.id, phone, updated_at: new Date().toISOString() }, { onConflict: "telegram_id" });
  if (error) {
    console.error("telegram_contacts: ошибка записи:", error.message);
    await ctx.reply("Не получилось сохранить номер — попробуйте ещё раз через минуту.");
    return;
  }
  await ctx.reply("✅ Номер получен — возвращайтесь в приложение.", { reply_markup: { remove_keyboard: true } });
});

// Показывает Telegram ID — нужен, чтобы добавить аккаунт в VITE_MANAGER_TELEGRAM_IDS / REPORT_ADMIN_IDS.
bot.command("myid", (ctx) => ctx.reply(`Ваш Telegram ID: ${ctx.from?.id ?? "?"}`));

// /del в ответ на служебное сообщение бота — удаляет его у всех руководителей.
bot.command("del", async (ctx) => {
  if (!ctx.from || !(await isReportAdmin(ctx.from.id))) return;
  const replied = ctx.message?.reply_to_message;
  if (!replied || replied.from?.id !== ctx.me.id) {
    await ctx.reply("Ответьте командой /del на сообщение бота, которое нужно удалить у всех руководителей.");
    return;
  }
  const targets = new Map<string, { chat_id: number; message_id: number }>();
  const add = (chat_id: number, message_id: number) => targets.set(`${chat_id}:${message_id}`, { chat_id, message_id });
  add(ctx.chat.id, replied.message_id);
  const db = notificationsDb();
  if (db) {
    const { data: row } = await db
      .from("bot_notifications")
      .select("group_key")
      .eq("chat_id", ctx.chat.id)
      .eq("message_id", replied.message_id)
      .maybeSingle();
    if (row?.group_key) {
      const { data: copies } = await db.from("bot_notifications").select("chat_id, message_id").eq("group_key", row.group_key);
      for (const c of copies ?? []) add(Number(c.chat_id), Number(c.message_id));
      await db.from("bot_notifications").delete().eq("group_key", row.group_key);
    }
  }
  for (const t of targets.values()) {
    try {
      await ctx.api.deleteMessage(t.chat_id, t.message_id);
    } catch (err) {
      console.error("/del: не удалось удалить сообщение", t, err);
    }
  }
  try {
    await ctx.api.deleteMessage(ctx.chat.id, ctx.message!.message_id);
  } catch {
    /* команду пользователя в личке бот может не удалить — не страшно */
  }
});

// Технический пинг, чтобы быстро проверить, что бот жив после деплоя.
bot.command("ping", (ctx) => ctx.reply("pong"));

// Проверка доступа бота к рабочим чатам: шлёт тестовое сообщение в чаты смены и
// фото и сообщает, куда дошло (только руководителям).
bot.command("testchat", async (ctx) => {
  if (!ctx.from || !(await isReportAdmin(ctx.from.id))) {
    await ctx.reply("Нет доступа: команда только для руководителей.");
    return;
  }
  const targets: [string, string][] = [
    ["SHIFT_OPEN_CHAT_ID (открытие смены)", env.SHIFT_OPEN_CHAT_ID],
    ["SHIFT_CLOSE_CHAT_ID (закрытие смены)", env.SHIFT_CLOSE_CHAT_ID || env.STAFF_CHAT_ID],
    ["STAFF_CHAT_ID (общий чат)", env.STAFF_CHAT_ID],
  ];
  const lines: string[] = [];
  for (const [name, id] of targets) {
    if (!id) {
      lines.push(`${name}: не задан`);
      continue;
    }
    try {
      await bot.api.sendMessage(id, `Проверка связи: этот чат подключён как ${name.split(" ")[0]}.`);
      lines.push(`✅ ${name}: доставлено`);
    } catch (err) {
      lines.push(`❌ ${name}: ${String(err).replace(/^.*?: /, "")}`);
    }
  }
  await ctx.reply(lines.join("\n"));
});

// ID текущего чата — чтобы прописать его в переменных окружения (SHIFT_CHAT_ID и т.п.).
bot.command("chatid", (ctx) => ctx.reply(`ID этого чата: ${ctx.chat.id}${ctx.chat.type === "private" ? "\n(это личная переписка, не группа)" : ""}`));

// Выручка за конкретный бизнес-день (11:00-11:00 МСК) — тот же отчёт Quick
// Resto, что и /revenue в roofinfobot, портирован на переиспользуемый
// логин/куки этого бота (см. quickresto.ts). Показывает и кальянную, и общую
// выручку — общая нужна вручную посчитать ЗП по текущей формуле (8,5% от
// общей выручки каждому, см. DEFAULT_SALARY_MODEL) за дни до включения
// автоматического начисления. Формат: /revenue 02.09.2026.
// /guestpost — предпросмотр сегодняшнего поста для гостевого чата (в личку).
// /guestpost send — отправить его в гостевой чат прямо сейчас.
bot.command("guestpost", async (ctx) => {
  if (!ctx.from || !(await isReportAdmin(ctx.from.id))) {
    await ctx.reply("Нет доступа: команда только для руководителей.");
    return;
  }
  try {
    if (ctx.match?.toString().trim() === "send") {
      if (!env.GUEST_CHAT_ID) {
        await ctx.reply("GUEST_CHAT_ID не задан — некуда отправлять. Добавь бота в гостевой чат, напиши там /chatid и пропиши ID в Railway.");
        return;
      }
      await sendGuestPost(bot, env.GUEST_CHAT_ID);
      await ctx.reply("Отправил пост в гостевой чат ✅");
      return;
    }
    const text = buildGuestPost(await getTodayShift());
    await ctx.reply(`Предпросмотр (в гостевой чат уйдёт в ${env.GUEST_POST_TIME}):\n\n${text}\n\nОтправить сейчас: /guestpost send`);
  } catch (err) {
    await ctx.reply(`Ошибка: ${(err as Error).message}`);
  }
});

bot.command("revenue", async (ctx) => {
  if (!env.QR_LOGIN || !env.QR_PASSWORD) {
    await ctx.reply("Интеграция с Quick Resto не настроена (нет QR_LOGIN/QR_PASSWORD).");
    return;
  }
  const arg = ctx.match?.toString().trim();
  const parsed = arg?.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})$/);
  if (!parsed) {
    await ctx.reply("Формат: /revenue ДД.ММ.ГГГГ, например /revenue 02.09.2026");
    return;
  }
  const [, dd, mm, yyyy] = parsed;
  const date = new Date(Date.UTC(Number(yyyy), Number(mm) - 1, Number(dd), 8, 0, 0));
  try {
    const { hookah, barKitchen, total } = await fetchRevenueSplitForDate(date);
    const salaryPerPerson = Math.round(total * 0.085);
    await ctx.reply(
      `Выручка за ${dd}.${mm}.${yyyy}:\n` +
        `Кальяны: ${Math.round(hookah).toLocaleString("ru-RU")} ₽\n` +
        `Бар/кухня: ${Math.round(barKitchen).toLocaleString("ru-RU")} ₽\n` +
        `Итого: ${Math.round(total).toLocaleString("ru-RU")} ₽\n\n` +
        `8,5% каждому на смене: ${salaryPerPerson.toLocaleString("ru-RU")} ₽`,
    );
  } catch (err) {
    console.error("Quick Resto: /revenue ошибка:", err);
    await ctx.reply("Не удалось получить выручку из Quick Resto — см. логи бота.");
  }
});

// Ручная синхронизация нал/безнал за месяц (ежедневная авто-синхронизация
// трогает только текущий). Формат: /cashsplit 2026-10 (без аргумента —
// текущий месяц). Данные попадают в monthly_cash_split и на "Сводку".
bot.command("cashsplit", async (ctx) => {
  if (!env.QR_LOGIN || !env.QR_PASSWORD || !env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) {
    await ctx.reply("Интеграция с Quick Resto/Supabase не настроена.");
    return;
  }
  const arg = ctx.match?.toString().trim();
  const now = new Date();
  const monthKey = arg || `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(monthKey)) {
    await ctx.reply("Формат: /cashsplit ГГГГ-ММ, например /cashsplit 2026-10");
    return;
  }
  try {
    const { cash, cashless } = await manuallySyncCashSplit(monthKey);
    await ctx.reply(
      `Нал/безнал за ${monthKey}:\n` +
        `Наличные: ${Math.round(cash).toLocaleString("ru-RU")} ₽\n` +
        `Безналичные: ${Math.round(cashless).toLocaleString("ru-RU")} ₽`,
    );
  } catch (err) {
    console.error("Quick Resto: /cashsplit ошибка:", err);
    await ctx.reply("Не удалось получить данные из Quick Resto — см. логи бота.");
  }
});

// Диагностика расхождения нал/безнал с таблицей: /cashdebug [ДД.ММ.ГГГГ] [ДД.ММ.ГГГГ]
// — по бизнес-дням (11:00–11:00 МСК) + все строки финансового отчёта за период.
bot.command("cashdebug", async (ctx) => {
  if (!ctx.from || !(await isReportAdmin(ctx.from.id))) return;
  const toIso = (s: string) => {
    const m = s.match(/^(\d{2})\.(\d{2})\.(\d{4})$/);
    return m ? `${m[3]}-${m[2]}-${m[1]}` : null;
  };
  const args = (ctx.match?.toString().trim() ?? "").split(/\s+/).filter(Boolean);
  const now = new Date(Date.now() + 3 * 3600_000);
  const defFrom = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}-01`;
  const defTo = new Date(Date.now() + 3 * 3600_000 - 86400000).toISOString().slice(0, 10);
  const from = args[0] ? toIso(args[0]) : defFrom;
  const to = args[1] ? toIso(args[1]) : args[0] ? from : defTo;
  if (!from || !to) {
    await ctx.reply("Формат: /cashdebug 01.11.2026 11.11.2026");
    return;
  }
  try {
    const { days, rows } = await debugCashSplit(from, to);
    const fmt = (n: number) => Math.round(n * 100) / 100;
    const sum = days.reduce((a, d) => ({ c: a.c + d.cash, l: a.l + d.cashless }), { c: 0, l: 0 });
    let text = `Нал/безнал по бизнес-дням ${from} — ${to}:\n` + days.map((d) => `${d.iso.slice(8)}.${d.iso.slice(5, 7)}  нал ${fmt(d.cash)}  безнал ${fmt(d.cashless)}`).join("\n");
    text += `\n\nИтого: нал ${fmt(sum.c)}, безнал ${fmt(sum.l)}`;
    await ctx.reply(text);
    const lines = rows.filter((r) => r.account && r.sum !== 0).map((r) => `${r.account}: ${fmt(r.sum)}`);
    await ctx.reply(`Строки финансового отчёта за период:\n${lines.slice(0, 70).join("\n")}`.slice(0, 4000));
  } catch (err) {
    console.error("/cashdebug ошибка:", err);
    await ctx.reply("Не удалось получить данные из Quick Resto — см. логи бота.");
  }
});

bot.command("cashrecon", async (ctx) => {
  if (!ctx.from || !(await isReportAdmin(ctx.from.id))) return;
  const m = (ctx.match?.toString().trim() ?? "").match(/^(\d{2})\.(\d{2})\.(\d{4})$/);
  const iso = m ? `${m[3]}-${m[2]}-${m[1]}` : new Date(Date.now() + 3 * 3600_000 - 86400000).toISOString().slice(0, 10);
  try {
    await ctx.reply(await buildCashReconText(createClient(env.SUPABASE_URL!, env.SUPABASE_SERVICE_ROLE_KEY!), iso));
  } catch (err) {
    console.error("/cashrecon ошибка:", err);
    await ctx.reply("Не удалось собрать сверку кассы — см. логи бота.");
  }
});

// Сверка выручки: /revcheck [ДД.ММ.ГГГГ] [ДД.ММ.ГГГГ] — по бизнес-дням выручка Quick Resto
// против той, что записана в начислениях (shift_payroll), расхождения помечаются.
bot.command("revcheck", async (ctx) => {
  if (!ctx.from || !(await isReportAdmin(ctx.from.id))) return;
  const toIso = (x: string) => {
    const m = x.match(/^(\d{2})\.(\d{2})\.(\d{4})$/);
    return m ? `${m[3]}-${m[2]}-${m[1]}` : null;
  };
  const args = (ctx.match?.toString().trim() ?? "").split(/\s+/).filter(Boolean);
  const now = new Date(Date.now() + 3 * 3600_000);
  const defFrom = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}-01`;
  const defTo = new Date(Date.now() + 3 * 3600_000 - 86400000 * 2).toISOString().slice(0, 10);
  const from = args[0] ? toIso(args[0]) : defFrom;
  const to = args[1] ? toIso(args[1]) : args[0] ? from : defTo;
  if (!from || !to) {
    await ctx.reply("Формат: /revcheck 01.11.2026 16.11.2026");
    return;
  }
  try {
    const supa = createClient(env.SUPABASE_URL!, env.SUPABASE_SERVICE_ROLE_KEY!);
    const { data, error } = await supa.from("shift_payroll").select("date, revenue").gte("date", from).lte("date", to);
    if (error) throw error;
    const recorded = new Map<string, number>();
    for (const r of data ?? []) {
      const d = String(r.date).slice(0, 10);
      recorded.set(d, Math.max(recorded.get(d) ?? 0, Number(r.revenue)));
    }
    const lines: string[] = [];
    let sumQr = 0;
    let sumRec = 0;
    let bad = 0;
    for (let t = new Date(`${from}T12:00:00+03:00`).getTime(); t <= new Date(`${to}T12:00:00+03:00`).getTime(); t += 86400000) {
      const qr = await fetchRevenueSplitForDate(new Date(t));
      const rec = recorded.get(qr.isoDate);
      sumQr += qr.total;
      sumRec += rec ?? 0;
      const diff = rec === undefined ? null : Math.round((rec - qr.total) * 100) / 100;
      const mark = rec === undefined ? "нет начисления" : Math.abs(diff!) < 1 ? "ок" : `разница ${diff}`;
      if (rec === undefined || Math.abs(diff!) >= 1) bad++;
      lines.push(`${qr.isoDate.slice(8)}.${qr.isoDate.slice(5, 7)}  QR ${Math.round(qr.total)}  база ${rec === undefined ? "—" : Math.round(rec)}  ${mark}`);
    }
    await ctx.reply(`Сверка выручки ${from} — ${to}\n` + lines.join("\n") + `\n\nИтого: Quick Resto ${Math.round(sumQr)}, в начислениях ${Math.round(sumRec)}. Расхождений: ${bad}.`);
  } catch (err) {
    console.error("/revcheck ошибка:", err);
    await ctx.reply("Не удалось сверить выручку — см. логи бота.");
  }
});

// Превращает результат processScheduledDate/manuallyAccrueDate в человеко-
// читаемое русское сообщение — раньше /accrue и кнопка пересчёта в миниаппе
// всегда отвечали обобщённым "Готово", даже если на самом деле ничего не
// начислилось (см. разбор с Никитой 13.10.2026: 11.10 и 12.10 "Готово"
// пришло, а начисления не было). Теперь каждая ветка processScheduledDate
// возвращает статус, и здесь он разворачивается в точный текст с причиной.
function describeAccrueResult(result: ProcessScheduledDateResult, dateLabel: string): { ok: boolean; text: string } {
  switch (result.status) {
    case "no_schedule":
      return { ok: false, text: `На ${dateLabel} график не выставлен — сначала внесите его в «Руководитель» → «График», затем повторите.` };
    case "already_handled":
      return { ok: true, text: `За ${dateLabel} уже всё начислено ранее — повторное начисление не требуется (см. «Руководитель» → «Зарплата»).` };
    case "read_error":
      return { ok: false, text: `Не удалось прочитать график на ${dateLabel} из базы: ${result.error}` };
    case "revenue_fetch_failed":
      return { ok: false, text: `Не удалось получить выручку из Quick Resto за ${dateLabel}: ${result.error}` };
    case "employees_fetch_failed":
      return { ok: false, text: `Не удалось получить список сотрудников из Quick Resto для сверки за ${dateLabel}: ${result.error}` };
    case "write_failed":
      return { ok: false, text: `Начисление за ${dateLabel} не записалось в базу: ${result.errors.join("; ")}` };
    case "deferred":
      return { ok: true, text: `За ${dateLabel} начисление отложено на сверку (${result.roles.join(", ")}) — см. «Руководитель» → «Проблемы».` };
    case "accrued":
      return { ok: true, text: `Начислено за ${dateLabel} (${result.roles.join(", ")}) — см. «Руководитель» → «Зарплата».` };
  }
}

// Ручной бэкфилл начисления ЗП за дату, если график внесли задним числом
// больше чем на 7 дней назад — дальше этого окна ежедневное задание
// (scheduleDailyPayrollJob) само уже не пересматривает. Для свежих дат (до
// недели) бэкфилл не нужен — следующий же ночной прогон подхватит сам.
bot.command("accrue", async (ctx) => {
  if (!env.QR_LOGIN || !env.QR_PASSWORD || !env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) {
    await ctx.reply("Интеграция с Quick Resto/Supabase не настроена.");
    return;
  }
  // /accrue ДД.ММ.ГГГГ — одна дата; /accrue ДД.ММ.ГГГГ ДД.ММ.ГГГГ — диапазон
  // включительно (не больше 62 дней за раз), например весь месяц после
  // того, как руководитель внёс график задним числом.
  const dates = (ctx.match?.toString().match(/\d{1,2}\.\d{1,2}\.\d{4}/g) ?? []).map((d) => {
    const [dd, mm, yyyy] = d.split(".");
    return `${yyyy}-${mm.padStart(2, "0")}-${dd.padStart(2, "0")}`;
  });
  if (dates.length < 1 || dates.length > 2) {
    await ctx.reply("Формат: /accrue ДД.ММ.ГГГГ или /accrue ДД.ММ.ГГГГ ДД.ММ.ГГГГ (диапазон), например /accrue 01.11.2026 11.11.2026 — начислит ЗП по уже внесённому графику.");
    return;
  }
  const startIso = dates[0];
  const endIso = dates[1] ?? dates[0];
  const days: string[] = [];
  for (let t = Date.parse(startIso); t <= Date.parse(endIso); t += 86400_000) days.push(new Date(t).toISOString().slice(0, 10));
  if (!days.length || days.length > 62) {
    await ctx.reply("Диапазон пустой или длиннее 62 дней — укажите даты по возрастанию и не больше двух месяцев за раз.");
    return;
  }
  await ctx.reply(days.length === 1 ? `Начисляю ЗП за ${startIso.split("-").reverse().join(".")}...` : `Начисляю ЗП за ${days.length} дн. (${startIso} — ${endIso})...`);
  const lines: string[] = [];
  for (const dateIso of days) {
    const dateLabel = dateIso.split("-").reverse().join(".");
    try {
      const result = await manuallyAccrueDate(
        dateIso,
        async () => {}, // onIssue — актуально только при reconcile:true, здесь не используется
        async () => {}, // onMissingSchedule — статус no_schedule ниже даёт то же самое сообщение
      );
      const { ok, text } = describeAccrueResult(result, dateLabel);
      // В диапазоне не шумим про уже начисленное и пустой график — только итог.
      if (days.length === 1 || (ok && result.status === "accrued") || (!ok && result.status !== "no_schedule")) lines.push(text);
    } catch (err) {
      console.error("Quick Resto: /accrue ошибка:", err);
      lines.push(`Не удалось начислить за ${dateLabel} — см. логи бота. (${String(err)})`);
    }
  }
  await ctx.reply(lines.length ? lines.join("\n") : "Новых начислений нет: за эти дни всё уже начислено или график не внесён.");
});

// --- Excel-отчёты в личку (см. reports.ts, supabase/migrations/0021_report_requests.sql) ---

async function isReportAdmin(telegramId: number): Promise<boolean> {
  const ids = env.REPORT_ADMIN_IDS.split(",").map((x) => x.trim()).filter(Boolean);
  if (ids.includes(String(telegramId))) return true;
  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) return false;
  const supabaseAdmin = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
  const { data, error } = await supabaseAdmin.from("staff").select("role").eq("telegram_id", telegramId).maybeSingle();
  if (error) console.error("isReportAdmin: ошибка чтения staff:", error.message);
  return data?.role === "manager";
}

const todayMsk = () => new Date(Date.now() + 3 * 3600_000).toISOString().slice(0, 10);

/** Начало последнего ЗАКРЫВШЕГОСЯ зарплатного периода (за ним — ближайшая выплата). */
function lastClosedPeriodStart(): string {
  const current = payrollPeriodForDate(todayMsk());
  const prevDay = new Date(Date.parse(current.start) - 86400_000).toISOString().slice(0, 10);
  return payrollPeriodForDate(prevDay).start;
}

async function sendReport(kind: "salary" | "expenses", param: string, chatId: number) {
  const supabaseAdmin = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
  const { buffer, filename, caption } = kind === "salary" ? await buildSalaryWorkbook(supabaseAdmin, param) : await buildExpensesWorkbook(supabaseAdmin, param);
  await bot.api.sendDocument(chatId, new InputFile(buffer, filename), { caption });
}

bot.command("salary", async (ctx) => {
  if (!ctx.from || !(await isReportAdmin(ctx.from.id))) {
    await ctx.reply(`Нет доступа: отчёты доступны только руководителям. Ваш Telegram ID: ${ctx.from?.id ?? "?"}. Он должен быть в REPORT_ADMIN_IDS или у строки в staff должна быть role = manager.`);
    return;
  }
  const arg = ctx.match?.toString().trim();
  let start = lastClosedPeriodStart();
  if (arg) {
    const m = arg.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})$/);
    if (!m) {
      await ctx.reply("Формат: /salary — прошлый закрытый период, или /salary ДД.ММ.ГГГГ — период, в который попадает дата.");
      return;
    }
    start = payrollPeriodForDate(`${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`).start;
  }
  try {
    await sendReport("salary", start, ctx.from.id);
  } catch (err) {
    console.error("/salary ошибка:", err);
    await ctx.reply(`Не удалось собрать ведомость: ${String(err)}`);
  }
});

bot.command("expenses", async (ctx) => {
  if (!ctx.from || !(await isReportAdmin(ctx.from.id))) {
    await ctx.reply(`Нет доступа: отчёты доступны только руководителям. Ваш Telegram ID: ${ctx.from?.id ?? "?"}. Он должен быть в REPORT_ADMIN_IDS или у строки в staff должна быть role = manager.`);
    return;
  }
  const arg = ctx.match?.toString().trim() || todayMsk().slice(0, 7);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(arg)) {
    await ctx.reply("Формат: /expenses ГГГГ-ММ, например /expenses 2026-11 (без аргумента — текущий месяц).");
    return;
  }
  try {
    await sendReport("expenses", arg, ctx.from.id);
  } catch (err) {
    console.error("/expenses ошибка:", err);
    await ctx.reply(`Не удалось собрать отчёт: ${String(err)}`);
  }
});

// Запросы из мини-аппа (кнопка "Отправить мне в Telegram") — опрос таблицы.
if (env.SUPABASE_URL && env.SUPABASE_SERVICE_ROLE_KEY) {
  const supabaseAdmin = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
  const busy = new Set<string>();
  const pollReports = async () => {
    const { data } = await supabaseAdmin.from("report_requests").select("id, kind, param, requested_by_telegram_id").eq("status", "pending").order("created_at").limit(5);
    for (const r of data ?? []) {
      if (busy.has(r.id)) continue;
      busy.add(r.id);
      try {
        if (!(await isReportAdmin(Number(r.requested_by_telegram_id)))) throw new Error("нет доступа");
        await sendReport(r.kind as "salary" | "expenses", r.param, Number(r.requested_by_telegram_id));
        await supabaseAdmin.from("report_requests").update({ status: "done", handled_at: new Date().toISOString() }).eq("id", r.id);
      } catch (err) {
        console.error("report_requests ошибка:", err);
        await supabaseAdmin.from("report_requests").update({ status: "failed", result: String(err), handled_at: new Date().toISOString() }).eq("id", r.id);
      } finally {
        busy.delete(r.id);
      }
    }
  };
  setInterval(() => void pollReports().catch((e) => console.error("pollReports:", e)), 5000);
}

bot.catch((err) => {
  console.error("Необработанная ошибка бота:", err);
});

/** Личное сообщение каждому руководителю из REPORT_ADMIN_IDS (ссылки-приглашения и т.п.). */
function notificationsDb() {
  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) return null;
  return createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
}

/** Удаляет служебные сообщения руководителям старше суток (Telegram разрешает до 48 часов). */
async function cleanupOldNotifications() {
  const db = notificationsDb();
  if (!db) return;
  const cutoff = new Date(Date.now() - 24 * 3600_000).toISOString();
  const { data, error } = await db.from("bot_notifications").select("id, chat_id, message_id").lt("sent_at", cutoff).limit(200);
  if (error) return console.error("cleanupOldNotifications:", error.message);
  for (const r of data ?? []) {
    try {
      await bot.api.deleteMessage(Number(r.chat_id), Number(r.message_id));
    } catch {
      /* уже удалено вручную или старше 48 часов — просто убираем запись */
    }
  }
  if (data?.length) await db.from("bot_notifications").delete().in("id", data.map((r) => r.id));
}

async function notifyManagers(text: string) {
  const set = new Set(env.REPORT_ADMIN_IDS.split(",").map((x) => x.trim()).filter(Boolean));
  // Руководители, назначенные в приложении (staff.role = 'manager'), тоже получают сообщения.
  if (env.SUPABASE_URL && env.SUPABASE_SERVICE_ROLE_KEY) {
    const supa = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
    const { data } = await supa.from("staff").select("telegram_id").eq("role", "manager");
    for (const r of data ?? []) if (Number(r.telegram_id) > 0) set.add(String(r.telegram_id));
  }
  const ids = Array.from(set);
  const groupKey = randomUUID();
  const db = notificationsDb();
  for (const id of ids) {
    try {
      const sent = await bot.api.sendMessage(id, text);
      // Запоминаем отправленное, чтобы удалить через сутки или командой /del.
      if (db) {
        const { error } = await db.from("bot_notifications").insert({ chat_id: sent.chat.id, message_id: sent.message_id, group_key: groupKey });
        if (error) console.error("bot_notifications: не записалось:", error.message);
      }
    } catch (err) {
      console.error(`Не удалось отправить личное сообщение ${id}:`, err);
    }
  }
}

async function main() {
  startShiftNotifier(bot);
  startFlavorProposalNotifier(notifyManagers);
  setInterval(() => void cleanupOldNotifications().catch((e) => console.error("cleanupOldNotifications:", e)), 30 * 60_000);

  // Уведомления персоналу о QR-вызовах (см. README, раздел про Supabase Realtime).
  // Без настроенных SUPABASE_URL/SUPABASE_SERVICE_ROLE_KEY просто не запускается —
  // бот при этом продолжает отвечать на /start.
  if (env.SUPABASE_URL && env.SUPABASE_SERVICE_ROLE_KEY && env.STAFF_CHAT_ID) {
    watchServiceCalls(async (call) => {
      const labels: Record<string, string> = {
        waiter: "🙋 Позвать сотрудника",
        bill: "🧾 Попросить счёт",
        help: "🆘 Нужна помощь",
        master: "🧑‍🔧 Позвать мастера",
      };
      const table = call.table_number >= 11 ? `${Math.floor(call.table_number / 10)}-${call.table_number % 10}` : String(call.table_number);
      if (call.type === "discount") {
        // «Применить мою скидку» из приложения гостя: привязать карту к счёту ДО оплаты
        // по QR Яндекс Пэй — иначе скидка не попадёт в сумму (фидбек Никиты 07.12.2026).
        const p = call.guest?.phone?.replace(/\D/g, "") ?? "";
        const phone = p.length >= 10 ? `+7 ${p.slice(-10, -7)} ${p.slice(-7, -4)}-${p.slice(-4, -2)}-${p.slice(-2)}` : "";
        const who = [call.guest?.name, phone].filter(Boolean).join(", ");
        await bot.api.sendMessage(
          env.STAFF_CHAT_ID,
          `💳 Стол №${table} — гость с картой лояльности${who ? `\n${who}` : ""}\nПривяжите карту к счёту в Quick Resto ДО оплаты (по телефону или QR из приложения).`,
        );
        return;
      }
      await bot.api.sendMessage(env.STAFF_CHAT_ID, `${labels[call.type] ?? call.type}\nСтол №${table}`);
    });
    console.log("Слушаю service_calls через Supabase Realtime — уведомления персоналу включены.");
  } else {
    console.log("SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY / STAFF_CHAT_ID не заданы — уведомления о вызовах выключены.");
  }

  // Приглашение сотрудника в рабочие чаты (кнопка "Пригласить" в разделе
  // "Сотрудники" у руководителя — см. supabase/migrations/0012_salary_screen.sql
  // и watchStaffInvites в notify.ts). Сейчас единственный рабочий чат —
  // STAFF_CHAT_ID; когда заведут отдельные чаты под бар/кальяны/кухню, сюда
  // нужно будет добавить создание нескольких ссылок. Боту нужны права
  // администратора с "Приглашение пользователей" в этом чате — без них
  // createChatInviteLink вернёт ошибку, и заявка уйдёт в status=failed.
  //
  // Результат (готовая ссылка или текст ошибки) никуда не шлём отдельным
  // сообщением — просто пишем в staff_invites, а раздел "Сотрудники" в
  // приложении сам подхватывает это через Realtime и показывает ссылку (с
  // кнопкой "Скопировать") прямо под формой приглашения — см. обсуждение с
  // Никитой 09.11.2026.
  if (env.SUPABASE_URL && env.SUPABASE_SERVICE_ROLE_KEY) {
    watchStaffInvites(async (invite) => {
      try {
        // Без группового чата (решение Никиты 12.11.2026): приглашение — это
        // ссылка на самого бота, сотрудник открывает её, жмёт /start и
        // попадает в приложение. Добавлять в рабочую группу — вручную.
        const me = await bot.api.getMe();
        const link = { invite_link: `https://t.me/${me.username}?start=staff` };
        await invite.markSent(link.invite_link);
        await notifyManagers(`Ссылка для ${invite.fullName} — перешлите сотруднику, он откроет бота и нажмёт Start:\n${link.invite_link}`);
      } catch (err) {
        console.error("Quick Resto: не удалось создать инвайт-ссылку:", err);
        await invite.markFailed(String(err));
        await notifyManagers(`Не удалось создать ссылку-приглашение для ${invite.fullName}: ${String(err)}`);
      }
    });
    console.log("Слушаю staff_invites через Supabase Realtime — приглашения сотрудников включены.");
  }

  // Архивация сотрудника (кнопка "Удалить" в карточке сотрудника) — выводим
  // его из рабочего чата (кик = бан + немедленный разбан, чтобы человек мог
  // при желании вступить заново по новой ссылке, а не был забанен навсегда).
  // ПИН-код на терминале Quick Resto бот отключить не может (нет такого API
  // в текущей интеграции, см. quickresto.ts) — это остаётся ручным шагом.
  if (env.SUPABASE_URL && env.SUPABASE_SERVICE_ROLE_KEY && env.STAFF_CHAT_ID) {
    watchStaffArchived(async (archived) => {
      let kicked = false;
      if (archived.telegramId) {
        try {
          await bot.api.banChatMember(env.STAFF_CHAT_ID, archived.telegramId);
          await bot.api.unbanChatMember(env.STAFF_CHAT_ID, archived.telegramId, { only_if_banned: true });
          kicked = true;
        } catch (err) {
          console.error(`Quick Resto: не удалось вывести ${archived.name} из чата:`, err);
        }
      }
      // Только в личку руководителям (REPORT_ADMIN_IDS), не в рабочий чат.
      await notifyManagers(
        `🗂 Сотрудник ${archived.name} удалён из раздела «Сотрудники».
` +
          `${kicked ? "Из рабочего чата выведен автоматически." : "Из рабочего чата НЕ выведен (нет Telegram ID или не хватило прав у бота) — сделайте это вручную."}
` +
          `Не забудьте отключить его ПИН-код на терминале Quick Resto — бот это сделать не может.`,
      );
    });
    console.log("Слушаю архивацию сотрудников через Supabase Realtime — автоматический вывод из чата включён.");
  }

  // Кнопка "Начислить ЗП за дату" в мини-аппе (см. supabase/migrations/0013_payroll_recalc.sql
  // и notify.ts watchPayrollRecalcRequests) — тот же manuallyAccrueDate, что
  // и команда /accrue, просто запущенный по запросу из интерфейса, а не из
  // Telegram.
  if (env.SUPABASE_URL && env.SUPABASE_SERVICE_ROLE_KEY && env.QR_LOGIN && env.QR_PASSWORD) {
    const notifyChatId = env.QR_CHAT_ID || env.SHIFT_PHOTOS_CHAT_ID || env.STAFF_CHAT_ID;
    watchPayrollRecalcRequests(async (req) => {
      const dateLabel = new Date(`${req.date}T00:00:00`).toLocaleDateString("ru-RU", { day: "2-digit", month: "2-digit", year: "numeric" });
      try {
        const result = await manuallyAccrueDate(
          req.date,
          async () => {}, // onIssue — актуально только при reconcile:true
          async () => {}, // onMissingSchedule — статус no_schedule ниже даёт то же самое сообщение
        );
        const { ok, text } = describeAccrueResult(result, dateLabel);
        await req.markDone(text);
        if (notifyChatId) await bot.api.sendMessage(notifyChatId, `${ok ? "✅" : "⚠️"} Пересчёт ЗП за ${dateLabel}: ${text}`);
      } catch (err) {
        console.error("Quick Resto: не удалось выполнить пересчёт ЗП по запросу из миниаппа:", err);
        await req.markFailed(String(err));
        if (notifyChatId) await bot.api.sendMessage(notifyChatId, `⚠️ Не удалось пересчитать ЗП за ${dateLabel} — см. логи бота. (${String(err)})`);
      }
    });
    console.log("Слушаю payroll_recalc_requests через Supabase Realtime — пересчёт ЗП из миниаппа включён.");
  }

  // "Создать карту лояльности" в мини-аппе (см. supabase/migrations/0016_loyalty_card_requests.sql
  // и notify.ts watchLoyaltyCardRequests) — создаёт клиента в Quick Resto,
  // привязывает телефон и QR-идентификатор, пишет id/ключ обратно в guests.
  if (env.SUPABASE_URL && env.SUPABASE_SERVICE_ROLE_KEY && env.QR_LOGIN && env.QR_PASSWORD) {
    const notifyChatId = env.QR_CHAT_ID || env.SHIFT_PHOTOS_CHAT_ID || env.STAFF_CHAT_ID;
    const supabaseAdmin = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
    watchLoyaltyCardRequests(async (req) => {
      const { data: guest, error } = await supabaseAdmin
        .from("guests")
        .select("display_name, last_name, first_name, middle_name, birth_date, gender, phone, quickresto_customer_id")
        .eq("id", req.guestId)
        .maybeSingle();
      if (error || !guest) {
        await req.markFailed(`Гость не найден: ${error?.message ?? req.guestId}`);
        return;
      }
      // Гости из CRM Quick Resto приходят с одним display_name (без
      // раздельных ФИО/телефона/пола) — берём имя оттуда. Если карточка уже
      // есть в кассе (quickresto_customer_id), создавать клиента не нужно,
      // только добавить QR-код.
      const parts = (guest.display_name ?? "").trim().split(/\s+/).filter(Boolean);
      const lastName = guest.last_name || parts[parts.length > 1 ? parts.length - 1 : 0] || "";
      const firstName = guest.first_name || (parts.length > 1 ? parts[0] : "") || lastName;
      if (!guest.quickresto_customer_id && !lastName) {
        await req.markFailed("У гостя нет имени — карту в Quick Resto не создать.");
        return;
      }
      try {
        const { customerId, qrKey } = await createLoyaltyCardInQuickResto({
          lastName,
          firstName,
          middleName: guest.middle_name ?? undefined,
          birthDate: guest.birth_date ?? undefined,
          gender: (guest.gender as "male" | "female" | null) ?? undefined,
          phone: guest.phone ?? undefined,
          existingCustomerId: guest.quickresto_customer_id ?? undefined,
        });
        await supabaseAdmin
          .from("guests")
          .update({ quickresto_customer_id: customerId, quickresto_qr_key: qrKey })
          .eq("id", req.guestId);
        await req.markDone(`Создано, id клиента в Quick Resto: ${customerId}`);
        if (notifyChatId) {
          await bot.api.sendMessage(notifyChatId, `✅ Карта лояльности создана в Quick Resto для ${guest.display_name}.`);
        }
      } catch (err) {
        console.error("Quick Resto: не удалось создать карту лояльности по запросу из миниаппа:", err);
        await req.markFailed(String(err));
        if (notifyChatId) {
          await bot.api.sendMessage(
            notifyChatId,
            `⚠️ Не удалось создать карту лояльности в Quick Resto для ${guest.display_name} — см. логи бота. (${String(err)})`,
          );
        }
      }
    });
    console.log("Слушаю loyalty_card_requests через Supabase Realtime — создание карт лояльности в Quick Resto включено.");
  }

  // Фото открытия/закрытия смены: пересылаем руководителю (или в отдельный чат,
  // если задан SHIFT_PHOTOS_CHAT_ID) и сразу стираем из Storage — не храним.
  // Фото открытия — в чат открытия, фото закрытия — в чат закрытия (если
  // отдельные чаты не заданы, как раньше: SHIFT_PHOTOS_CHAT_ID или STAFF_CHAT_ID).
  const photoChatFor = (kind: "open" | "close" | "tech") =>
    kind === "open"
      ? env.SHIFT_OPEN_CHAT_ID || env.SHIFT_PHOTOS_CHAT_ID || env.STAFF_CHAT_ID
      : env.SHIFT_CLOSE_CHAT_ID || env.STAFF_CHAT_ID || env.SHIFT_PHOTOS_CHAT_ID;
  if (env.SUPABASE_URL && env.SUPABASE_SERVICE_ROLE_KEY && (env.SHIFT_OPEN_CHAT_ID || env.SHIFT_PHOTOS_CHAT_ID || env.STAFF_CHAT_ID)) {
    watchShiftPhotos(async (event) => {
      const buffers = await event.downloadPhotos();
      if (buffers.length === 0) return;
      const kindLabel = event.kind === "open" ? "Открытие смены" : event.kind === "tech" ? "Тех. задача выполнена" : "Закрытие смены";
      const roleLabel = ({ bar: "Бар", hookah: "Кальяны", kitchen: "Кухня", cleaning: "Клининг", waiter: "Официант" } as const)[event.role];
      const caption = `${kindLabel} — ${roleLabel}${event.staffName ? ` · ${event.staffName}` : ""}${event.caption ? `\n${event.caption}` : ""}`;
      if (buffers.length === 1) {
        await bot.api.sendPhoto(photoChatFor(event.kind), new InputFile(buffers[0], "shift.jpg"), { caption });
        return;
      }
      // Несколько фото — одним сообщением-альбомом, подпись у первого.
      await bot.api.sendMediaGroup(
        photoChatFor(event.kind),
        buffers.map((buf, i) => InputMediaBuilder.photo(new InputFile(buf, `shift-${i + 1}.jpg`), i === 0 ? { caption } : {})),
      );
    });
    console.log("Слушаю shift_photo_uploads через Supabase Realtime — пересылка фото смен включена.");
  } else {
    console.log("SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY / STAFF_CHAT_ID (или SHIFT_PHOTOS_CHAT_ID) не заданы — пересылка фото смен выключена.");
  }

  // Статус смены заведения из Quick Resto (ПИН-код на терминале) — заменяет
  // ручное открытие/закрытие смены в мини-аппе, см. README и
  // claude/quickresto-shift-integration.md в проекте.
  if (env.SUPABASE_URL && env.SUPABASE_SERVICE_ROLE_KEY && env.QR_LOGIN && env.QR_PASSWORD) {
    const qrChatId = env.QR_CHAT_ID || env.SHIFT_PHOTOS_CHAT_ID || env.STAFF_CHAT_ID;
    watchQuickRestoShifts(async (event) => {
      const label = event.type === "opened" ? "Смена открыта" : "Смена закрыта";
      // Railway крутит контейнер в UTC — без явной таймзоны время в
      // уведомлении отличалось бы от московского на 3 часа.
      const time = event.at.toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/Moscow" });
      console.log(`Quick Resto: ${label.toLowerCase()} — ${event.employee.name}, ${time}`);
      // Закрытие смены из Quick Resto в чат не шлём — оно дублирует закрытие в
      // приложении и приходило не в тот чат (фидбек Никиты 19.11.2026).
      if (qrChatId && event.type === "opened") {
        await bot.api.sendMessage(qrChatId, `${label} (Quick Resto)\n${event.employee.name}, ${time}`);
      }
    });
    console.log("Слушаю статус смены через Quick Resto (ПИН на терминале).");

    // Ежедневное начисление ЗП по графику (11.10.2026, см.
    // claude/quickresto-shift-integration.md). Сверка "кто реально зашёл по
    // ПИН-коду на терминале" (reconcile: true) пока ВЫКЛЮЧЕНА — у сотрудников
    // ещё нет личных ПИНов, поэтому "кто реально работал" по Quick Resto
    // нельзя надёжно сопоставить с конкретным сотрудником. Сейчас начисляем
    // просто всем, кто стоит в графике (руководитель составляет его заранее в
    // разделе «Руководитель» → «График») — ровно то же самое, что раньше
    // делали вручную SQL-бэкфиллом, теперь ежедневно и автоматически.
    scheduleCashInRegisterSync();
    if (qrChatId) watchArrivalWithoutOpen((text) => bot.api.sendMessage(qrChatId, text));
    if (qrChatId) scheduleWeeklyTechFines((text) => bot.api.sendMessage(qrChatId, text));
    if (qrChatId) scheduleUnclosedZoneCheck((text) => bot.api.sendMessage(qrChatId, text));
    if (qrChatId) scheduleDailyCashRecon((text) => bot.api.sendMessage(qrChatId, text));
    scheduleDailyPayrollJob(
      async (issue) => {
        // onIssue срабатывает только при reconcile: true — сейчас не используется.
        const roleLabel = ({ hookah: "Кальяны", bar: "Бар", kitchen: "Кухня", cleaning: "Клининг", waiter: "Официант" } as Record<string, string>)[issue.role] ?? issue.role;
        const dateLabel = new Date(`${issue.date}T00:00:00`).toLocaleDateString("ru-RU", { day: "2-digit", month: "2-digit", year: "numeric" });
        const actual = issue.actualStaffNames.length ? issue.actualStaffNames.join(", ") : "никто (по данным Quick Resto)";
        const text =
          `⚠️ ЗП не начислена автоматически\n${dateLabel} · ${roleLabel}\n` +
          `По графику: ${issue.expectedStaffName}\n` +
          `По Quick Resto реально работал: ${actual}\n\n` +
          `Проверьте и начислите вручную: «Руководитель» → «График» → «Начислить вручную».`;
        if (qrChatId) await bot.api.sendMessage(qrChatId, text);
      },
      async (missingDateIso) => {
        // Раньше в этом случае бот молча ничего не делал — ни начисления, ни
        // уведомления (см. обсуждение с Никитой 13.10.2026). Как только
        // график на эту дату внесут задним числом, следующий ночной прогон
        // (смотрит последние 7 дней) сам всё начислит — отдельно нажимать
        // ничего не нужно, если не прошло больше недели.
        const [y, m, d] = missingDateIso.split("-");
        const dateLabel = new Date(`${missingDateIso}T00:00:00`).toLocaleDateString("ru-RU", { day: "2-digit", month: "2-digit", year: "numeric" });
        const text =
          `⚠️ График на ${dateLabel} не выставлен — ЗП за этот день не начислена.\n\n` +
          `Внесите график задним числом: «Руководитель» → «График» → выберите ${dateLabel} → назначьте бар/кальяны. ` +
          `В течение недели бот подхватит и начислит сам; если дата старше недели — после внесения графика пришлите боту «/accrue ${d}.${m}.${y}».`;
        if (qrChatId) await bot.api.sendMessage(qrChatId, text);
      },
      { reconcile: false },
    );

    // Перенос базы клиентов Quick Resto (ФИО + номер карты, без телефона —
    // см. claude/quickresto-shift-integration.md) в наш guests, ежедневно.
    scheduleDailyCrmCustomerSync();

    // Синхронизация нал/безнал по текущему месяцу (отчёт
    // finances.reports.financial), ежедневно в 7:00 МСК.
    scheduleDailyCashSplitSync();
  } else {
    console.log("QR_LOGIN / QR_PASSWORD (или SUPABASE_*) не заданы — интеграция с Quick Resto выключена.");
  }

  // Ежедневный пост «кто сегодня на смене» в гостевой чат (см. guestPost.ts).
  if (env.GUEST_CHAT_ID && env.SUPABASE_URL && env.SUPABASE_SERVICE_ROLE_KEY) {
    const warnChatId = env.QR_CHAT_ID || env.SHIFT_PHOTOS_CHAT_ID || env.STAFF_CHAT_ID;
    scheduleDailyGuestPost(bot, async (text) => {
      if (warnChatId) await bot.api.sendMessage(warnChatId, text);
    });
  } else {
    console.log("GUEST_CHAT_ID не задан — ежедневный пост в гостевой чат выключен.");
  }

  // Кнопка "Открыть Roof Lounge" в ответе на /start — обычное сообщение в
  // чате, и при активном боте (много уведомлений: вызовы официанта, фото
  // смен и т.д.) она быстро "улетает наверх" и теряется в истории (см.
  // обсуждение с Никитой 09.11.2026). Меню-кнопка рядом с полем ввода
  // (setChatMenuButton) не прокручивается вместе с сообщениями — она
  // закреплена всегда, открывает тот же мини-апп. Ставим её разом для всех
  // пользователей бота (без chat_id — дефолт для всех личных чатов).
  await bot.api.setChatMenuButton({
    menu_button: { type: "web_app", text: "Roof Lounge", web_app: { url: env.MINI_APP_URL } },
  });

  await bot.start();
}

main().catch((err) => {
  console.error("Бот не смог запуститься:", err);
  process.exit(1);
});
