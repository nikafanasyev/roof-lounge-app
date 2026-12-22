import { parseTable } from "./tables";

// Тонкая обёртка над Telegram WebApp SDK.
// Вне Telegram (обычный браузер при разработке) деградирует до заглушки,
// чтобы можно было верстать и тестировать экраны без реального клиента.

interface TelegramWebApp {
  ready: () => void;
  expand: () => void;
  setHeaderColor?: (color: string) => void;
  setBackgroundColor?: (color: string) => void;
  initDataUnsafe?: {
    start_param?: string;
    user?: {
      id: number;
      first_name: string;
      last_name?: string;
      username?: string;
    };
  };
  isVersionAtLeast?: (version: string) => boolean;
  platform?: string;
  initData?: string;
  requestContact?: (callback?: (shared: boolean) => void) => void;
  HapticFeedback?: {
    impactOccurred: (style: "light" | "medium" | "heavy") => void;
  };
}

declare global {
  interface Window {
    Telegram?: { WebApp: TelegramWebApp };
  }
}

export function initTelegram() {
  const webApp = window.Telegram?.WebApp;
  if (!webApp) return;
  webApp.ready();
  webApp.expand();
  webApp.setHeaderColor?.("#11161d");
  webApp.setBackgroundColor?.("#11161d");
}

export function getTelegramUser() {
  return window.Telegram?.WebApp?.initDataUnsafe?.user ?? null;
}

/**
 * Открыто внутри Telegram (даже если данные пользователя ещё не пришли).
 * Вне Telegram SDK тоже загружен, но platform = "unknown" и initData пустая.
 */
export function isTelegramWebView(): boolean {
  const w = window.Telegram?.WebApp;
  if (!w) return false;
  return (!!w.platform && w.platform !== "unknown") || !!w.initData;
}

/**
 * Ждём данные пользователя Telegram (до timeoutMs). Раньше, если они приходили с
 * задержкой, приложение считало это «браузером разработчика» и на несколько секунд
 * показывало демо-профиль «Никита Афанасьев» с переключателем руководителя
 * (фидбек Никиты 14.12.2026: Даня видел чужой аккаунт).
 */
export async function waitForTelegramUser(timeoutMs = 3000): Promise<void> {
  if (getTelegramUser() || !isTelegramWebView()) return;
  const started = Date.now();
  while (!getTelegramUser() && Date.now() - started < timeoutMs) {
    await new Promise((r) => setTimeout(r, 100));
  }
}

export function haptic(style: "light" | "medium" | "heavy" = "light") {
  window.Telegram?.WebApp?.HapticFeedback?.impactOccurred(style);
}


// Список telegram_id руководителей — задаётся переменной окружения
// VITE_MANAGER_TELEGRAM_IDS (через запятую, напр. "123456789,987654321") в
// настройках деплоя мини-аппа на Vercel. У кого id в списке — тот видит и
// кабинет "Сотрудник", и "Руководитель" с ручным переключателем (как сейчас,
// удобно для тебя как суперпользователя); у всех остальных переключатель
// скрыт — сразу открывается кабинет "Сотрудник".
const MANAGER_TELEGRAM_IDS = new Set(
  (import.meta.env.VITE_MANAGER_TELEGRAM_IDS ?? "")
    .split(",")
    .map((id: string) => id.trim())
    .filter(Boolean),
);

// Руководители, назначенные через приложение (staff.role = 'manager'): флаг
// выставляет initData (data/repo.ts) после чтения записи staff.
let dbManager = false;
export function setDbManager(value: boolean) {
  dbManager = value;
}

/**
 * Владелец — аккаунт из VITE_MANAGER_TELEGRAM_IDS. Только он назначает и снимает
 * руководителей и может переключаться между кабинетами "Сотрудник" и
 * "Руководитель" внутри Telegram. Вне Telegram (разработка) — считается владельцем.
 */
export function isOwner(): boolean {
  const tgUser = getTelegramUser();
  if (!tgUser) return !isTelegramWebView();
  return MANAGER_TELEGRAM_IDS.has(String(tgUser.id));
}

export function isCurrentUserManager(): boolean {
  const tgUser = getTelegramUser();
  // Вне Telegram (разработка, прямая ссылка в браузере без initData) — считаем
  // руководителем, чтобы не мешать тестировать оба экрана.
  if (!tgUser) return !isTelegramWebView();
  return MANAGER_TELEGRAM_IDS.has(String(tgUser.id)) || dbManager;
}

/**
 * Открыто ли приложение внутри настоящего Telegram-клиента (есть initData),
 * в отличие от прямой ссылки в обычном браузере. См. обсуждение с Никитой
 * 13.10.2026: в браузере — видно оба кабинета с переключателем (для теста),
 * в Telegram — у каждого аккаунта закреплён ровно один кабинет, без
 * переключателя (App.tsx RoleShell использует это вместе с
 * isCurrentUserManager, чтобы решить, показывать ли переключатель).
 */
export function isInsideTelegramClient(): boolean {
  return getTelegramUser() !== null;
}

// Тестовый гостевой аккаунт — задаётся VITE_GUEST_TEST_TELEGRAM_IDS (та же
// идея, что MANAGER_TELEGRAM_IDS выше). Нужен из-за бага: раньше ЛЮБОЙ
// Telegram-аккаунт, открывший мини-апп обычной кнопкой (не по QR-ссылке
// стола /table/<token>), автоматически попадал в кабинет "Сотрудник" и
// записывался в таблицу staff (см. ensureCurrentStaff в data/repo.ts) — так
// и тестовый гостевой аккаунт Никиты вместо гостевого сценария видел
// "Сотрудник" → "Моя зарплата" (см. обсуждение 14.10.2026, скриншоты). Для
// id из этого списка RoleShell (App.tsx) и initData (data/repo.ts) всегда
// ведут себя как гостевой QR-сценарий за столом, независимо от пути и без
// записи в staff.
const GUEST_TEST_TELEGRAM_IDS = new Set(
  (import.meta.env.VITE_GUEST_TEST_TELEGRAM_IDS ?? "")
    .split(",")
    .map((id: string) => id.trim())
    .filter(Boolean),
);

export function isGuestTestAccount(): boolean {
  const tgUser = getTelegramUser();
  if (!tgUser) return false;
  return GUEST_TEST_TELEGRAM_IDS.has(String(tgUser.id));
}


/** Параметр из ссылки t.me/<бот>/app?startapp=... (например "table_7"). */
export function getStartParam(): string | null {
  return window.Telegram?.WebApp?.initDataUnsafe?.start_param ?? null;
}

/** Номер стола из start_param вида "table_7" (или "table-7"). */
export function getStartTableNumber(): number | null {
  const m = (getStartParam() ?? "").match(/^table[_-]?(.+)$/i);
  return m ? parseTable(m[1]) : null;
}

/** Умеет ли этот Telegram-клиент запросить у пользователя номер телефона (Bot API 8.0+). */
export function canRequestContact(): boolean {
  const w = window.Telegram?.WebApp;
  return !!w?.requestContact && (w.isVersionAtLeast?.("8.0") ?? false);
}

/** Показывает системное окно Telegram "Поделиться номером"; true — пользователь согласился. */
export function requestTelegramContact(): Promise<boolean> {
  return new Promise((resolve) => {
    const w = window.Telegram?.WebApp;
    if (!w?.requestContact) return resolve(false);
    try {
      w.requestContact((shared) => resolve(!!shared));
    } catch {
      resolve(false);
    }
  });
}
