// Ежедневный пост в гостевой чат: «кто сегодня на смене» + режим работы.
// Раньше этот текст каждый день писали вручную (через GPT), имена брали из
// графика. Теперь бот сам берёт кальянного мастера и бармена из
// schedule_entries на сегодняшнюю дату (тот же график, что руководитель
// ведёт в мини-аппе: «Руководитель» → «График») и подставляет в один из
// шаблонов ниже. Шаблоны — а не нейросеть: бесплатно и без ошибок в именах.
import type { Bot } from "grammy";
import { createClient } from "@supabase/supabase-js";
import { env } from "./env";

type Shift = { hookah: string[]; bar: string[] };

// Сегодняшняя дата по Москве (YYYY-MM-DD) — Railway крутится в UTC.
function todayMsk(): string {
  return new Date(Date.now() + 3 * 3600_000).toISOString().slice(0, 10);
}

// День недели по Москве: 0 — воскресенье … 6 — суббота.
function weekdayMsk(dateIso: string): number {
  return new Date(`${dateIso}T12:00:00Z`).getUTCDay();
}

// В staff.name хранится «Имя Фамилия» — гостям показываем только имя.
function firstName(full: string): string {
  return full.trim().split(/\s+/)[0] ?? full;
}

export async function getTodayShift(dateIso = todayMsk()): Promise<Shift> {
  const supabase = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
  const { data, error } = await supabase
    .from("schedule_entries")
    .select("role, staff:staff_id(name)")
    .eq("date", dateIso)
    .in("role", ["hookah", "bar"]);
  if (error) throw new Error(`schedule_entries: ${error.message}`);
  const shift: Shift = { hookah: [], bar: [] };
  for (const row of (data ?? []) as Array<{ role: "hookah" | "bar"; staff: { name: string } | { name: string }[] | null }>) {
    const staff = Array.isArray(row.staff) ? row.staff[0] : row.staff;
    if (staff?.name) shift[row.role].push(firstName(staff.name));
  }
  return shift;
}

// --- Шаблоны ---------------------------------------------------------------
// Вступления по дням недели. Каждый день берём следующее по кругу (по номеру
// дня в году), чтобы тексты не повторялись подряд.
const INTRO: Record<"mon" | "midweek" | "fri" | "sat" | "sun", string[]> = {
  mon: [
    "Приветствуем, уважаемые гости! Начнём неделю правильно — с хорошего дыма и спокойного вайба. Заходи перезагрузиться после тяжёлого дня, мы уже всё подготовили для твоего идеального вечера.",
    "Добрый день, друзья! Понедельник — лучший повод выдохнуть. Поднимайся к нам на крышу: тёплый свет, вкусный кальян и никакой суеты.",
    "Новая неделя — новые вкусы! Заглядывай в Roof Lounge, чтобы начать её спокойно и со вкусом.",
  ],
  midweek: [
    "Приветствуем, уважаемые гости! Середина недели — самое время сделать паузу. Заходи на крышу, мы приготовим кальян под твоё настроение.",
    "Добрый день! Рабочие дела никуда не убегут, а хороший вечер — может. Ждём тебя в Roof Lounge на вкусный кальян и авторские напитки.",
    "Друзья, привет! Сегодня отличный день, чтобы встретиться с друзьями на крыше. Уютные места, вид на город и кальян, собранный с душой.",
    "Приветствуем! Если день выдался насыщенным — у нас есть идеальный способ перезагрузиться. Заходи, всё уже готово.",
    "Добрый день, гости! Хочется тишины, дыма и хорошей компании? Тогда тебе к нам — на крышу Roof Lounge.",
  ],
  fri: [
    "Пятница, друзья! Неделя позади — время отдыхать. Собирай компанию и поднимайся на крышу, вечер обещает быть отличным.",
    "Приветствуем! Пятничный вечер создан для хорошего кальяна и любимых людей. Ждём вас в Roof Lounge.",
    "Наконец-то пятница! Заходи отметить конец недели — мы подготовили всё для идеального вечера.",
  ],
  sat: [
    "Суббота — день, когда можно всё! Приходи на крышу Roof Lounge за вкусным кальяном и атмосферой выходных.",
    "Приветствуем, гости! Выходные в самом разгаре — проведи этот вечер с видом на город и в хорошей компании.",
    "Добрый день! Субботний вечер на крыше — лучшее, что можно себе подарить. Бронируй стол и приходи.",
  ],
  sun: [
    "Воскресенье — время замедлиться. Заходи провести спокойный вечер на крыше перед новой неделей.",
    "Приветствуем, друзья! Завершаем выходные правильно — с хорошим дымом и уютной атмосферой. Ждём тебя.",
    "Добрый день! Последний выходной хочется провести красиво — Roof Lounge для этого и создан.",
  ],
};

const OUTRO = ["До встречи в Roof Lounge!", "Ждём тебя на крыше!", "До встречи на крыше Roof Lounge!", "Увидимся вечером!"];

function dayOfYear(dateIso: string): number {
  const d = new Date(`${dateIso}T12:00:00Z`);
  return Math.floor((d.getTime() - Date.UTC(d.getUTCFullYear(), 0, 1)) / 86400_000);
}

function joinNames(names: string[]): string {
  return names.length <= 1 ? names.join("") : `${names.slice(0, -1).join(", ")} и ${names[names.length - 1]}`;
}

export function buildGuestPost(shift: Shift, dateIso = todayMsk()): string {
  const wd = weekdayMsk(dateIso);
  const bucket = wd === 1 ? "mon" : wd === 5 ? "fri" : wd === 6 ? "sat" : wd === 0 ? "sun" : "midweek";
  const n = dayOfYear(dateIso);
  const intro = INTRO[bucket][n % INTRO[bucket].length];
  const outro = OUTRO[n % OUTRO.length];

  const staffLines: string[] = [];
  if (shift.hookah.length) staffLines.push(`💨 ${shift.hookah.length > 1 ? "Кальянные мастера" : "Кальянный мастер"}: ${joinNames(shift.hookah)}`);
  if (shift.bar.length) staffLines.push(`🍸 ${shift.bar.length > 1 ? "Бармены" : "Бармен"}: ${joinNames(shift.bar)}`);

  const parts = [intro, ""];
  if (staffLines.length) parts.push("✅ Сегодня на смене:", ...staffLines, "");
  const hours = wd === 5 || wd === 6 ? env.GUEST_POST_HOURS_WEEKEND : env.GUEST_POST_HOURS;
  parts.push(`🕓 Режим работы: ${hours}`, "", outro);
  return parts.join("\n");
}

// --- Отправка и расписание -------------------------------------------------

/** Собирает пост на сегодня и отправляет в chatId. Возвращает текст и смену. */
export async function sendGuestPost(bot: Bot, chatId: string | number): Promise<{ text: string; shift: Shift }> {
  const shift = await getTodayShift();
  const text = buildGuestPost(shift);
  await bot.api.sendMessage(chatId, text);
  return { text, shift };
}

function msUntilNextMoscowTime(hour: number, minute: number): number {
  const nowMsk = new Date(Date.now() + 3 * 3600_000);
  const target = new Date(nowMsk);
  target.setUTCHours(hour, minute, 0, 0);
  if (target.getTime() <= nowMsk.getTime()) target.setUTCDate(target.getUTCDate() + 1);
  return target.getTime() - nowMsk.getTime();
}

/**
 * Каждый день в GUEST_POST_TIME (по умолчанию 12:00 МСК) шлёт пост в
 * GUEST_CHAT_ID. При старте бота НЕ отправляет — чтобы редеплой на Railway
 * не дублировал пост в гостевом чате.
 * onWarn — куда сообщить руководству, если график на сегодня пустой или
 * отправка упала (гостям при пустом графике уходит пост без имён).
 */
export function scheduleDailyGuestPost(bot: Bot, onWarn: (text: string) => Promise<void>) {
  const [h, m] = env.GUEST_POST_TIME.split(":").map(Number);
  const run = async () => {
    try {
      const { shift } = await sendGuestPost(bot, env.GUEST_CHAT_ID);
      const missing = [!shift.hookah.length && "кальянный мастер", !shift.bar.length && "бармен"].filter(Boolean);
      if (missing.length) {
        await onWarn(`⚠️ Пост в гостевой чат ушёл без имён — в графике на сегодня не назначен: ${missing.join(", ")}.\n«Руководитель» → «График».`);
      }
    } catch (err) {
      console.error("Гостевой пост: ошибка отправки:", err);
      await onWarn(`⚠️ Не удалось отправить пост в гостевой чат: ${(err as Error).message}`).catch(() => {});
    }
  };
  const scheduleNext = () => {
    const delay = msUntilNextMoscowTime(h, m);
    console.log(`Гостевой пост: следующая отправка через ${Math.round(delay / 60000)} мин (${env.GUEST_POST_TIME} МСК)`);
    setTimeout(() => void run().finally(scheduleNext), delay);
  };
  scheduleNext();
}
