function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Не задана переменная окружения ${name}. См. README для списка нужных переменных.`);
  }
  return value;
}

export const env = {
  BOT_TOKEN: required("BOT_TOKEN"),
  MINI_APP_URL: required("MINI_APP_URL"), // публичный URL задеплоенного apps/miniapp
  SUPABASE_URL: process.env.SUPABASE_URL ?? "",
  SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY ?? "",
  // Кому можно запрашивать Excel-отчёты (telegram_id через запятую). Если не
  // задано — берём MANAGER_TELEGRAM_IDS (как в мини-аппе); плюс staff.role='manager'.
  REPORT_ADMIN_IDS: process.env.REPORT_ADMIN_IDS ?? process.env.MANAGER_TELEGRAM_IDS ?? "",
  // Чаты смены: открытие и закрытие — в разные чаты. SHIFT_OPEN_CHAT_ID (старое
  // имя SHIFT_CHAT_ID тоже читаем) — уведомления и фото открытия; SHIFT_CLOSE_CHAT_ID
  // (если не задан — STAFF_CHAT_ID) — уведомления и фото закрытия.
  SHIFT_OPEN_CHAT_ID: process.env.SHIFT_OPEN_CHAT_ID ?? process.env.SHIFT_CHAT_ID ?? "",
  SHIFT_CLOSE_CHAT_ID: process.env.SHIFT_CLOSE_CHAT_ID ?? "",
  STAFF_CHAT_ID: process.env.STAFF_CHAT_ID ?? "", // куда падают уведомления о QR-вызовах
  // Куда пересылать фото открытия/закрытия смены. Если не задано — падают в STAFF_CHAT_ID.
  SHIFT_PHOTOS_CHAT_ID: process.env.SHIFT_PHOTOS_CHAT_ID ?? "",

  // Интеграция с Quick Resto (статус смены заведения по ПИН-входу сотрудников
  // на терминале) — см. apps/bot/src/quickresto.ts и
  // claude/quickresto-shift-integration.md в проекте. Если QR_LOGIN/QR_PASSWORD
  // не заданы — интеграция просто не запускается.
  QR_HOST: process.env.QR_HOST ?? "hu554.quickresto.ru",
  // Хост Keycloak, через который с 09.2026 идёт сама авторизация (логин —
  // это отдельный сервер от бэк-офиса, см. login() в quickresto.ts).
  QR_ID_HOST: process.env.QR_ID_HOST ?? "id.quickresto.ru",
  QR_LOGIN: process.env.QR_LOGIN ?? "",
  QR_PASSWORD: process.env.QR_PASSWORD ?? "",
  // Куда слать уведомления об открытии/закрытии смены. Если не задано —
  // используется SHIFT_PHOTOS_CHAT_ID (пока обкатываем — личка), а если и его
  // нет — общий STAFF_CHAT_ID.
  QR_CHAT_ID: process.env.QR_CHAT_ID ?? "",
  // Опрашиваем только в часы работы заведения, чтобы не дёргать Quick Resto
  // впустую днём. Диапазон переходит через полночь (10..8) — с запасом на
  // продления вечера до 6-7 утра, а не жёстко до 4:00.
  QR_POLL_START_HOUR: Number(process.env.QR_POLL_START_HOUR ?? 10),
  QR_POLL_END_HOUR: Number(process.env.QR_POLL_END_HOUR ?? 8),
  QR_POLL_INTERVAL_MS: Number(process.env.QR_POLL_INTERVAL_MS ?? 90_000),

  // Ежедневный пост «кто сегодня на смене» в гостевой чат (см. guestPost.ts).
  // Без GUEST_CHAT_ID пост не отправляется. ID чата — командой /chatid в нём.
  GUEST_CHAT_ID: process.env.GUEST_CHAT_ID ?? "",
  GUEST_POST_TIME: process.env.GUEST_POST_TIME ?? "12:00", // HH:MM по Москве
  GUEST_POST_HOURS: process.env.GUEST_POST_HOURS ?? "12:00–02:00",
  // Пятница и суббота — работаем дольше.
  GUEST_POST_HOURS_WEEKEND: process.env.GUEST_POST_HOURS_WEEKEND ?? "12:00–03:00",
};
