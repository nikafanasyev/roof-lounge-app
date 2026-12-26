import { flavorMatches } from "../lib/flavorSearch";
// Единая точка доступа к данным приложения.
//
// Без настроенного Supabase-проекта (см. .env.example) работает поверх
// in-memory моков (seed.ts) — этого достаточно, чтобы пройти все сценарии
// интерфейса прямо сейчас, без единой настройки.
//
// Если VITE_SUPABASE_URL / VITE_SUPABASE_ANON_KEY заданы — при старте
// приложения (initData(), вызывается из main.tsx) сторы заполняются реальными
// данными из Supabase, а мутации (createMix, resolveServiceCall и т.д.)
// синхронно обновляют стор для мгновенного отклика интерфейса И параллельно,
// в фоне, пишут то же самое в Supabase — экраны об этом не знают, сигнатуры
// функций не поменялись.
//
// Текущий сотрудник определяется по Telegram-аккаунту (см. ensureCurrentStaff
// ниже) — каждый, кто открывает мини-апп через Telegram, получает свою
// собственную строку staff (или ту, что уже создал бот при входе по ПИН на
// терминале Quick Resto, см. apps/bot/src/quickresto.ts), а не общую демо-запись.

import type {
  Adjustment,
  AdjustmentType,
  AromaDirection,
  AromaTag,
  ChecklistItem,
  Expense,
  FixedAccrual,
  FlavorProposal,
  Tip,
  FixedAccrualCadence,
  Flavor,
  Guest,
  Income,
  KnowledgeArticle,
  Mix,
  MixItem,
  PayoutRecord,
  PayrollIssue,
  PayrollRecalcRequest,
  Problem,
  ProblemCategory,
  RoleChecklists,
  SalaryModel,
  ScheduleEntry,
  ServiceCall,
  ServiceCallType,
  Shift,
  ShiftPayrollEntry,
  StaffInvite,
  StaffProfile,
  StaffRole,
  WorkRole,
  LateProposal,
  Task,
  TaskPriority,
  TaskStatus,
} from "@/types";
import {
  BAR_OPEN_CHECKLIST,
  BAR_CLOSE_CHECKLIST,
  HOOKAH_OPEN_CHECKLIST,
  HOOKAH_CLOSE_CHECKLIST,
  CLEANING_BAR_WEEKS,
  CLEANING_KITCHEN_WEEKS,
  CLEANING_KM_WEEKS,
  CLEANING_UBORSHITSA_WEEKS,
  seedAdjustments,
  seedFlavors,
  seedGuests,
  seedKnowledgeArticles,
  seedMixes,
  seedPayouts,
  seedPayrollIssues,
  seedProblems,
  seedSchedule,
  seedServiceCalls,
  seedShift,
  seedShiftPayroll,
  seedStaffDirectory,
  seedStaffProfile,
  seedTasks,
  type WeekBlock,
} from "./seed";
import { isSupabaseConfigured, supabase } from "@/lib/supabase";
import { getTelegramUser, isCurrentUserManager, isGuestTestAccount, isTelegramWebView, setDbManager, waitForTelegramUser } from "@/lib/telegram";
import { computeShiftSalary, DEFAULT_SALARY_MODEL } from "@/lib/payroll";
import { hamming } from "@/lib/photoGuard";
import { computeLateFine } from "@/lib/lateness";

// --- простой реактивный стор (pub/sub), чтобы экраны обновлялись после мутаций ---

type Listener = () => void;

class Store<T> {
  constructor(private value: T) {}
  private listeners = new Set<Listener>();

  get(): T {
    return this.value;
  }

  set(next: T) {
    this.value = next;
    this.listeners.forEach((l) => l());
  }

  update(fn: (prev: T) => T) {
    this.set(fn(this.value));
  }

  subscribe(listener: Listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

export const guestsStore = new Store<Guest[]>(seedGuests);
export const flavorsStore = new Store<Flavor[]>(seedFlavors);
export const aromaTagsStore = new Store<AromaTag[]>([]); // справочник вкусового квиза гостя, грузится из Supabase (см. loadAromaTags)
export const mixesStore = new Store<Mix[]>(seedMixes);
export const serviceCallsStore = new Store<ServiceCall[]>(seedServiceCalls);
export const shiftStore = new Store<Shift>(seedShift);
export const problemsStore = new Store<Problem[]>(seedProblems);
export const tasksStore = new Store<Task[]>(seedTasks);
export const lateProposalsStore = new Store<LateProposal[]>([]);

/** Настройки заведения (раздел «Настройки» у руководителя). */
export interface DayHours {
  closed: boolean;
  open: string; // "12:00"
  close: string; // "02:00" — может быть после полуночи
}
/** Шаблон смены роли: будни (вс–чт) и выходные (пт, сб). */
export interface ShiftTemplate {
  weekdayStart: string;
  weekdayEnd: string;
  weekendStart: string;
  weekendEnd: string;
}
export interface VenueSettings {
  /** Время смен по ролям — подставляется при постановке в график. */
  shifts: Record<WorkRole, ShiftTemplate>;
  /** Часы работы по дням недели, 0 = воскресенье … 6 = суббота (как Date.getDay()). */
  hours: DayHours[];
  /** Час, с которого начинается бизнес-день (смена, выручка, начисления). */
  businessDayStartHour: number;
  coalCycleMin: number;
  coalSoonMin: number;
  coalLateMin: number;
  /** Кто раздаёт зарплату наличными (табель на выдачу): Андрей, Маша, … */
  payers: string[];
}
const tpl = (a: string, b: string, c: string, d: string): ShiftTemplate => ({ weekdayStart: a, weekdayEnd: b, weekendStart: c, weekendEnd: d });
export const DEFAULT_VENUE_SETTINGS: VenueSettings = {
  shifts: {
    bar: tpl("11:30", "02:00", "11:30", "03:00"),
    hookah: tpl("11:30", "02:00", "11:30", "03:00"),
    waiter: tpl("18:00", "00:00", "18:00", "00:00"),
    kitchen: tpl("12:30", "23:45", "12:30", "01:45"),
    cleaning: tpl("11:00", "23:00", "11:00", "23:00"),
  },
  hours: Array.from({ length: 7 }, () => ({ closed: false, open: "12:00", close: "02:00" })),
  businessDayStartHour: 11,
  coalCycleMin: 20,
  coalSoonMin: 3,
  coalLateMin: 3,
  payers: ["Андрей", "Маша", "Рыжая", "Артём"],
};
export const venueSettingsStore = new Store<VenueSettings>(DEFAULT_VENUE_SETTINGS);

async function loadVenueSettings() {
  const { data, error } = await supabase!.from("venue_settings").select("data").eq("id", 1).maybeSingle();
  if (error) return logSyncError("loadVenueSettings", error);
  const d = (data?.data ?? {}) as Partial<VenueSettings>;
  venueSettingsStore.set({
    ...DEFAULT_VENUE_SETTINGS,
    ...d,
    hours: Array.isArray(d.hours) && d.hours.length === 7 ? d.hours : DEFAULT_VENUE_SETTINGS.hours,
    shifts: { ...DEFAULT_VENUE_SETTINGS.shifts, ...(d.shifts ?? {}) },
    payers: Array.isArray(d.payers) ? d.payers : DEFAULT_VENUE_SETTINGS.payers,
  });
}

export function saveVenueSettings(next: VenueSettings) {
  venueSettingsStore.set(next);
  if (isSupabaseConfigured && supabase) {
    supabase
      .from("venue_settings")
      .upsert({ id: 1, data: next, updated_at: new Date().toISOString() })
      .then(({ error }) => error && logSyncError("saveVenueSettings", error));
  }
}
export const staffProfileStore = new Store<StaffProfile>(seedStaffProfile);
export const staffDirectoryStore = new Store<StaffProfile[]>(seedStaffDirectory);
export const shiftPayrollStore = new Store<ShiftPayrollEntry[]>(seedShiftPayroll);
export const payoutsStore = new Store<PayoutRecord[]>(seedPayouts);
export const adjustmentsStore = new Store<Adjustment[]>(seedAdjustments);
export const scheduleStore = new Store<ScheduleEntry[]>(seedSchedule);
export const payrollIssuesStore = new Store<PayrollIssue[]>(seedPayrollIssues);
export const knowledgeStore = new Store<KnowledgeArticle[]>(seedKnowledgeArticles);
export const fixedAccrualsStore = new Store<FixedAccrual[]>([]);
export const tipsStore = new Store<Tip[]>([]);
export const flavorProposalsStore = new Store<FlavorProposal[]>([]);
export const staffInvitesStore = new Store<StaffInvite[]>([]);
export const payrollRecalcRequestsStore = new Store<PayrollRecalcRequest[]>([]);
export const expensesStore = new Store<Expense[]>([]);
export const incomesStore = new Store<Income[]>([]);
// Нал/безнал по месяцам — заполняется ботом (apps/bot/src/quickresto.ts,
// syncMonthlyCashSplit) раз в сутки из отчёта Quick Resto
// finances.reports.financial. Пока синхронизации не было для месяца —
// просто нет строки (см. getCashSplitForMonth ниже).
export const cashSplitStore = new Store<MonthCashSplit[]>([]);

/** Остаток наличных в кассе по Quick Resto (бот обновляет каждые 5 минут). */
export interface CashInRegister {
  amount: number;
  updatedAt: string;
  terminals: { terminal: string; amount: number }[];
}
export const cashInRegisterStore = new Store<CashInRegister | null>(null);
async function loadCashInRegister() {
  const { data, error } = await supabase!.from("cash_in_register").select("*").eq("id", 1).maybeSingle();
  if (error) return logSyncError("loadCashInRegister", error);
  cashInRegisterStore.set(data ? { amount: Number(data.amount), updatedAt: data.updated_at, terminals: data.details ?? [] } : null);
}

// Статус загрузки реальных данных — см. initData() ниже. Пока он не "ok",
// сотрудник/руководитель видит примерные данные из data/seed.ts (гости,
// сотрудники, смены, ЗП, штрафы — правдоподобные цифры "для верстки",
// неотличимые от настоящих на глаз). Раньше это никак не показывалось в
// интерфейсе: если Supabase не настроен на конкретном деплое или загрузка
// реальных данных по какой-то причине не прошла, экраны молча оставались
// на seed-данных — выглядело как настоящая (но на самом деле выдуманная)
// зарплатная история (см. разбор с Никитой 14.10.2026 — скриншот "Моя
// зарплата" с тестового гостевого аккаунта оказался как раз таким случаем:
// цифры 1-в-1 совпали с data/seed.ts, посчитанными относительно "сегодня").
export type DataSyncStatus = "unconfigured" | "loading" | "ok" | "error";
export const dataSyncStatusStore = new Store<DataSyncStatus>(isSupabaseConfigured ? "loading" : "unconfigured");

const uid = () => crypto.randomUUID();

/**
 * Кто открыл приложение: "unknown" — ещё проверяем, "guest" — гость (его нет
 * среди сотрудников), "staff" — сотрудник/руководитель. Определяется один раз в
 * initData по Telegram id (staff-запись) — см. isStaffTelegramUser.
 */
export type AppMode = "unknown" | "guest" | "staff";
export const appModeStore = new Store<AppMode>(
  typeof window !== "undefined" && window.location.pathname.startsWith("/table/") ? "guest" : "unknown",
);

/** Есть ли у этого Telegram-аккаунта активная запись в staff (архивные хранят отрицательный id). */
async function isStaffTelegramUser(): Promise<boolean> {
  const tgUser = getTelegramUser();
  if (!tgUser) return true; // вне Telegram (разработка) — как раньше, рабочий режим
  if (isCurrentUserManager()) return true;
  if (!supabase) return true;
  const { data, error } = await supabase.from("staff").select("id, role, archived").eq("telegram_id", tgUser.id).maybeSingle();
  if (error) {
    logSyncError("isStaffTelegramUser", error);
    return true; // при сбое сети не выкидываем сотрудника в гостевой режим
  }
  // Архивная (удалённая) запись — это уже не сотрудник: такой аккаунт видит гостевой экран.
  if (!data || data.archived) {
    setDbManager(false);
    return false;
  }
  setDbManager(data.role === "manager");
  return true;
}

export interface ManagerCandidate {
  id: string;
  name: string;
  isManager: boolean;
}

/** Активные сотрудники и признак руководителя — для экрана "Руководители" (только владелец). */
export async function fetchManagerCandidates(): Promise<ManagerCandidate[]> {
  if (!isSupabaseConfigured || !supabase) return [];
  const { data, error } = await supabase.from("staff").select("id, name, role, archived").order("name");
  if (error) {
    logSyncError("fetchManagerCandidates", error);
    return [];
  }
  return (data ?? [])
    .filter((r) => !r.archived)
    .map((r) => ({ id: r.id as string, name: r.name as string, isManager: r.role === "manager" }));
}

/** Назначить сотрудника руководителем или снять права. */
export async function setStaffManager(staffId: string, makeManager: boolean): Promise<boolean> {
  if (!isSupabaseConfigured || !supabase) return false;
  const { error } = await supabase.from("staff").update({ role: makeManager ? "manager" : "master" }).eq("id", staffId);
  if (error) {
    logSyncError("setStaffManager", error);
    return false;
  }
  return true;
}

// --- Синхронизация с Supabase (см. заголовок файла) ---

// Фолбэк вне Telegram (обычный браузер при разработке, без initDataUnsafe.user) —
// см. ensureCurrentStaff ниже. В реальном Telegram-клиенте используется
// настоящий telegram_id пользователя, отдельно от этого фолбэка.
const DEMO_STAFF_TELEGRAM_ID = 1;
const DEMO_STAFF_NAME = "Никита Афанасьев";

let syncInitialized = false;
const staffNameById = new Map<string, string>();
const tableIdByNumber = new Map<number, string>();
const tableNumberById = new Map<string, number>();

function logSyncError(scope: string, error: unknown) {
  // MVP: логируем в консоль, не блокируем интерфейс. Экран уже обновился
  // оптимистично из локального стора независимо от результата записи в Supabase.
  console.error(`[supabase:${scope}]`, error);
}

/**
 * Вызывается один раз при старте приложения (см. main.tsx), ДО того как
 * React-роутер решил, какой это экран — гостевой /table/<token> или обычный
 * кабинет. Раньше звала ensureCurrentStaff() безусловно для любого
 * Telegram-аккаунта, из-за чего КАЖДЫЙ, кто открыл мини-апп — включая
 * гостя по QR-ссылке со стола и тестовый гостевой аккаунт — записывался в
 * таблицу staff и видел кабинет "Сотрудник" вместо гостевого сценария (см.
 * обсуждение с Никитой 14.10.2026, скриншоты). Для гостевого контекста
 * (путь /table/... или тестовый гостевой telegram_id, см. lib/telegram.ts)
 * пропускаем и upsert в staff, и загрузку персонал-данных (график, ЗП,
 * штрафы и т.д.) — гостю они не нужны.
 */
export async function initData(): Promise<void> {
  if (!isSupabaseConfigured || !supabase || syncInitialized) return;
  syncInitialized = true;
  dataSyncStatusStore.set("loading");
  await waitForTelegramUser();
  let guestOnly = window.location.pathname.startsWith("/table/") || isGuestTestAccount();
  if (!guestOnly) {
    guestOnly = !(await isStaffTelegramUser());
  }
  appModeStore.set(guestOnly ? "guest" : "staff");
  // Раньше ensureCurrentStaff()/loadTables() ждали друг друга СНАРУЖИ
  // общего Promise.all — если любой из них бросал необработанное
  // исключение (не просто ошибку запроса Supabase — та возвращается в
  // {error} и уже обрабатывается внутри каждой load-функции, — а, например,
  // сетевой сбой), весь try целиком падал в catch, и НИ ОДНА из остальных
  // загрузок даже не начиналась: все сторы молча оставались на
  // seed-данных из data/seed.ts без какого-либо признака в интерфейсе, что
  // это не настоящие цифры. Теперь каждый шаг обёрнут отдельно — сбой
  // одного не блокирует остальные, а статус ниже отражает итог честно.
  let hadError = false;
  try {
    if (!guestOnly) {
      try {
        await ensureCurrentStaff();
      } catch (error) {
        hadError = true;
        logSyncError("initData:ensureCurrentStaff", error);
      }
    }
    try {
      await loadTables();
    } catch (error) {
      hadError = true;
      logSyncError("initData:loadTables", error);
    }
    const guestLoads = [loadFlavors(), loadGuests(), loadAromaTags(), loadMixes()];
    const staffLoads = guestOnly
      ? []
      : [
          loadServiceCalls(),
          loadShift(),
          loadProblems(),
          loadTasks(),
          loadLateProposals(),
          loadVenueSettings(),
          loadCashInRegister(),
          loadTechTasks(),
          loadStaffDirectory(),
          loadShiftPayroll(),
          loadAdjustments(),
          loadAdjustmentHistory(),
          loadPayouts(),
          loadSchedule(),
          loadPayrollIssues(),
          loadTodayCleaningLog(),
          loadFixedAccruals(),
          loadTips(),
          loadFlavorProposals(),
          loadStaffInvites(),
          loadPayrollRecalcRequests(),
          loadExpenses(),
          loadIncomes(),
          loadCashSplit(),
        ];
    const results = await Promise.allSettled([...guestLoads, ...staffLoads]);
    if (results.some((r) => r.status === "rejected")) {
      hadError = true;
      results.forEach((r) => r.status === "rejected" && logSyncError("initData:load", r.reason));
    }
    // Realtime-подписка остаётся общей (один канал на все таблицы, см.
    // subscribeRealtime ниже) — гостю всё равно нужны живые обновления по
    // mixes/guests (мастер мог досыпать микс, пока гость сидит за столом),
    // а лишние события по персонал-таблицам не вредят, просто не используются.
    subscribeRealtime();
    dataSyncStatusStore.set(hadError ? "error" : "ok");
  } catch (error) {
    logSyncError("initData", error);
    dataSyncStatusStore.set("error");
  }
}

/**
 * Определяет текущего сотрудника по Telegram-аккаунту (initDataUnsafe.user.id,
 * см. lib/telegram.ts) — раньше здесь всегда была одна служебная демо-запись
 * DEMO_STAFF_ID, из-за чего все, кто открывал мини-апп, писались "за одного
 * человека". Вне Telegram (обычный браузер при разработке) getTelegramUser()
 * вернёт null — тогда используем DEMO_STAFF_TELEGRAM_ID, как и раньше.
 *
 * upsert с ignoreDuplicates: строка для этого telegram_id может уже
 * существовать — её мог создать бот раньше (apps/bot/src/quickresto.ts
 * upsertStaffForEmployee, при входе по ПИН на терминале Quick Resto). Тогда
 * ничего не перезаписываем, а просто читаем то, что уже есть (имя из Quick
 * Resto точнее, чем из Telegram; salary_model и т.д. мог проставить бот).
 */
async function ensureCurrentStaff() {
  const tgUser = getTelegramUser();
  // Внутри Telegram без данных пользователя — не подставляем демо-аккаунт.
  if (!tgUser && isTelegramWebView()) throw new Error("Telegram user is not available");
  const telegramId = tgUser?.id ?? DEMO_STAFF_TELEGRAM_ID;
  const fallbackName = tgUser ? `${tgUser.first_name}${tgUser.last_name ? ` ${tgUser.last_name}` : ""}`.trim() : DEMO_STAFF_NAME;

  // Уволенный сотрудник хранится с telegram_id со знаком минус (см. 0026). Раньше
  // при следующем открытии приложения под ним заводилась НОВАЯ запись — так
  // «удалённые» снова появлялись в списке (фидбек Никиты 19.11.2026).
  // Действующая карточка важнее уволенного двойника (у владельца бывают оба).
  const { data: activeRow } = await supabase!.from("staff").select("id").eq("telegram_id", telegramId).maybeSingle();
  const { data: archivedRow } = activeRow
    ? { data: null }
    : await supabase!.from("staff").select("id").eq("telegram_id", -telegramId).eq("archived", true).maybeSingle();
  const lookupTelegramId = archivedRow ? -telegramId : telegramId;
  if (!archivedRow) {
    const { error: upsertError } = await supabase!
      .from("staff")
      .upsert({ telegram_id: telegramId, name: fallbackName, role: "master" }, { onConflict: "telegram_id", ignoreDuplicates: true });
    if (upsertError) logSyncError("ensureCurrentStaff:upsert", upsertError);
  }

  const { data: row, error: selectError } = await supabase!
    .from("staff")
    .select("id, name, work_role, position, salary_model, photo_url, phone, email, medical_book_number, medical_book_expiry, hired_at")
    .eq("telegram_id", lookupTelegramId)
    .single();
  if (selectError || !row) {
    logSyncError("ensureCurrentStaff:select", selectError);
    throw selectError ?? new Error("staff row not found");
  }

  staffNameById.set(row.id, row.name ?? fallbackName);
  staffProfileStore.update((prev) => ({
    ...prev,
    id: row.id,
    name: row.name ?? fallbackName,
    photoUrl: row.photo_url ?? prev.photoUrl,
    phone: row.phone ?? prev.phone,
    email: row.email ?? prev.email,
    medicalBookNumber: row.medical_book_number ?? prev.medicalBookNumber,
    medicalBookExpiry: row.medical_book_expiry ?? prev.medicalBookExpiry,
    hiredAt: row.hired_at ?? prev.hiredAt,
    // Модель ЗП и роль на смене — из Supabase, если уже проставлены вручную
    // (руководитель через Supabase Studio), иначе дефолт 8,5% от общей
    // выручки (см. DEFAULT_SALARY_MODEL).
    salaryModel: (row.salary_model as SalaryModel | null) ?? DEFAULT_SALARY_MODEL,
    // Без подстановки демо-роли: незаданная роль должна оставаться незаданной (иначе повар видел чек-лист бара).
    role: (row.work_role as WorkRole | null) ?? undefined,
    position: (row.position as string | null) ?? prev.position,
  }));
}

async function loadTables() {
  const { data, error } = await supabase!.from("restaurant_tables").select("*");
  if (error) return logSyncError("loadTables", error);
  tableIdByNumber.clear();
  tableNumberById.clear();
  for (const row of data ?? []) {
    tableIdByNumber.set(row.number, row.id);
    tableNumberById.set(row.id, row.number);
  }
}

async function getOrCreateTableId(tableNumber: number): Promise<string | null> {
  if (!supabase) return null;
  const cached = tableIdByNumber.get(tableNumber);
  if (cached) return cached;
  const { data, error } = await supabase
    .from("restaurant_tables")
    .upsert({ number: tableNumber }, { onConflict: "number" })
    .select()
    .single();
  if (error || !data) {
    logSyncError("getOrCreateTableId", error);
    return null;
  }
  tableIdByNumber.set(data.number, data.id);
  tableNumberById.set(data.id, data.number);
  return data.id;
}

async function loadFlavors() {
  const { data, error } = await supabase!.from("flavors").select("*").eq("active", true);
  if (error) return logSyncError("loadFlavors", error);
  flavorsStore.set(
    (data ?? []).map((r) => ({
      id: r.id,
      brand: r.brand,
      name: r.name,
      code: r.code ?? "",
      categories: r.categories ?? [],
      strength: r.strength ?? undefined,
    })),
  );
}

async function loadAromaTags() {
  const { data, error } = await supabase!.from("aroma_tags").select("*").order("name");
  if (error) return logSyncError("loadAromaTags", error);
  aromaTagsStore.set(
    (data ?? []).map((r) => ({
      id: r.id,
      name: r.name,
      direction: r.direction as AromaDirection,
      custom: Boolean(r.custom),
    })),
  );
}

// ВАЖНО: только эти колонки, не select("*") — initData() грузит это при
// любом открытии мини-аппа, включая гостевой QR-сценарий без авторизации
// (см. /table/:token). Телефон/дату рождения/бонусы/код лояльности других
// гостей так светить нельзя — их тянем точечно, по конкретному гостю (см.
// findGuestByPhone/getGuestByIdRemote ниже).
/** Ручное обновление списка гостей (кнопка "Обновить" у сотрудника). */
export async function refreshGuests(): Promise<void> {
  if (!isSupabaseConfigured || !supabase) return;
  await loadGuests();
}

async function loadGuests() {
  const { data, error } = await supabase!
    .from("guests")
    .select(
      "id, display_name, badges, telegram_id, taste_directions, liked_aroma_ids, disliked_aroma_ids, active_table_number, active_visit_started_at, last_visit_at",
    );
  if (error) return logSyncError("loadGuests", error);
  guestsStore.set(
    (data ?? []).map((r) => ({
      id: r.id,
      displayName: r.display_name,
      badges: r.badges ?? [],
      tableTelegramId: r.telegram_id ? String(r.telegram_id) : undefined,
      tasteDirections: r.taste_directions ?? [],
      likedAromaIds: r.liked_aroma_ids ?? [],
      dislikedAromaIds: r.disliked_aroma_ids ?? [],
      activeTableNumber: r.active_table_number ?? undefined,
      activeVisitStartedAt: r.active_visit_started_at ?? undefined,
      lastVisitAt: r.last_visit_at ?? undefined,
    })),
  );
}

async function loadMixes() {
  const [mixesRes, itemsRes, ratingsRes] = await Promise.all([
    supabase!.from("mixes").select("*").order("created_at", { ascending: false }),
    supabase!.from("mix_items").select("*"),
    supabase!.from("mix_ratings").select("*"),
  ]);
  if (mixesRes.error) return logSyncError("loadMixes", mixesRes.error);
  if (itemsRes.error) logSyncError("loadMixes:items", itemsRes.error);
  if (ratingsRes.error) logSyncError("loadMixes:ratings", ratingsRes.error);

  const itemsByMix = new Map<string, MixItem[]>();
  for (const it of itemsRes.data ?? []) {
    const list = itemsByMix.get(it.mix_id) ?? [];
    list.push({ flavorId: it.flavor_id, sharePercent: it.share_percent });
    itemsByMix.set(it.mix_id, list);
  }
  const ratingByMix = new Map<string, number>();
  for (const r of ratingsRes.data ?? []) {
    ratingByMix.set(r.mix_id, r.rating);
  }

  mixesStore.set(
    (mixesRes.data ?? []).map((r) => ({
      id: r.id,
      guestId: r.guest_id,
      masterId: r.master_id,
      masterName: staffNameById.get(r.master_id) ?? DEMO_STAFF_NAME,
      title: r.title,
      coverEmoji: r.cover_url ?? "🍃",
      items: itemsByMix.get(r.id) ?? [],
      strength: r.strength ?? 0,
      bowlType: r.bowl_type ?? undefined,
      density: r.density ?? undefined,
      masterNote: r.master_note ?? undefined,
      description: r.description ?? undefined,
      tags: r.tags ?? [],
      createdAt: r.created_at,
      rating: ratingByMix.get(r.id),
    })),
  );
}

async function loadServiceCalls() {
  const { data, error } = await supabase!.from("service_calls").select("*").order("created_at", { ascending: false });
  if (error) return logSyncError("loadServiceCalls", error);
  serviceCallsStore.set(
    (data ?? []).map((r) => ({
      id: r.id,
      tableNumber: tableNumberById.get(r.table_id) ?? 0,
      type: r.type,
      status: r.status,
      createdAt: r.created_at,
      resolvedAt: r.resolved_at ?? undefined,
    })),
  );
}

/** Пункты про тех. задачи в чек-листах не показываем (их нет в seed, но они могли сохраниться в старой смене в базе). */
/** Пункты, добавленные в seed позже, дописываем в чек-лист, сохранённый в старой смене. */
function withNewSeedItems(list: ChecklistItem[], seed: ChecklistItem[]): ChecklistItem[] {
  if (!list.length) return list;
  const have = new Set(list.map((i) => i.id));
  const out = [...list];
  for (const item of seed) {
    if (have.has(item.id)) continue;
    // ставим после последнего пункта того же раздела, иначе в конец
    let at = -1;
    out.forEach((x, idx) => {
      if (x.section === item.section) at = idx;
    });
    out.splice(at >= 0 ? at + 1 : out.length, 0, { ...item, done: false });
  }
  return out;
}

function dropTechItems(list: ChecklistItem[] | null | undefined): ChecklistItem[] {
  return (list ?? [])
    .filter((i) => i.id !== "bar-c-6" && !/тех\.?\s*задач/i.test(i.label))
    // Подпись пункта из старой смены в базе — на актуальную (лампы теперь раз в 4 дня, 19.11.2026).
    .map((i) => (i.id === "bar-c-20" ? { ...i, label: "Лампы (раз в 4 дня)" } : i));
}

async function loadShift() {
  const { data: rows, error } = await supabase!
    .from("shifts")
    .select("*")
    .order("created_at", { ascending: false })
    .limit(6);
  if (error) return logSyncError("loadShift", error);
  // Строки, где не открыта ни одна зона, раньше заводил бот по входу в Quick Resto —
  // они не смена приложения, пропускаем их (фидбек Никиты 20.11.2026).
  const all = rows ?? [];
  const data = all.find((r) => r.bar_opened_at || r.hookah_opened_at) ?? all[0] ?? null;
  if (!data) return; // смен ещё не было — оставляем закрытую заготовку из seed
  const prev = shiftStore.get();
  const dayOf = (r: { opened_at?: string | null; created_at?: string | null }) => businessDateIso(new Date(r.opened_at ?? r.created_at ?? Date.now()));
  // Последняя смена из прошлого бизнес-дня (день меняется в 11:00) — показываем новую
  // пустую смену, даже если вчерашнюю «смену в зале» не закрыли. Иначе у зон нет
  // кнопки «Открыть» и открыть смену утром нельзя (фидбек Никиты 26.11.2026).
  if (dayOf(data) !== businessDateIso()) {
    // Уже открыли новую смену локально и ждём ответ Supabase — не сбрасываем.
    if (prev.status === "open" && prev.openedAt && businessDateIso(new Date(prev.openedAt)) === businessDateIso()) return;
    const clear = (items: ChecklistItem[]) => items.map((i) => ({ ...i, done: false }));
    shiftStore.set({
      id: crypto.randomUUID(),
      status: "closed",
      bar: { openChecklist: clear(prev.bar.openChecklist), closeChecklist: clear(prev.bar.closeChecklist) },
      hookah: { openChecklist: clear(prev.hookah.openChecklist), closeChecklist: clear(prev.hookah.closeChecklist) },
    });
    return;
  }
  // Зоны собираем со всех записей этого бизнес-дня: если бар и кальяны оказались в
  // разных записях, обе зоны всё равно видны правильно (фидбек Никиты 29.11.2026).
  const sameDay = all.filter((r) => dayOf(r) === dayOf(data));
  const zoneRow = (z: "bar" | "hookah") => sameDay.find((r) => r[`${z}_opened_at`]) ?? data;
  const barRow = zoneRow("bar");
  const hookahRow = zoneRow("hookah");
  const zoneOpen = (r: Record<string, unknown>, z: string) => !!r[`${z}_opened_at`] && !r[`${z}_closed_at`];
  const zonesOpened = (barRow.bar_opened_at ? 1 : 0) + (hookahRow.hookah_opened_at ? 1 : 0);
  const zonesStillOpen = (zoneOpen(barRow, "bar") ? 1 : 0) + (zoneOpen(hookahRow, "hookah") ? 1 : 0);
  // Все открытые зоны закрыты — смена в зале закрыта, даже если общий closed_at не записался.
  const allZonesClosed = zonesOpened > 0 && zonesStillOpen === 0;
  if (allZonesClosed && !data.closed_at) {
    const lastClose = [barRow.bar_closed_at, hookahRow.hookah_closed_at].filter(Boolean).sort().pop();
    supabase!
      .from("shifts")
      .update({ closed_at: lastClose })
      .eq("id", data.id)
      .is("closed_at", null)
      .then(({ error: e }) => e && logSyncError("loadShift:selfHeal", e));
  }
  // Без подстановки демо-имени: раньше неизвестный id показывался как «Никита Афанасьев»
  // (фидбек 01.12.2026). Имена догружаются вместе со справочником сотрудников.
  const name = (id: string | null | undefined) => (id ? staffNameById.get(id) : undefined);
  const zone = (r: Record<string, any>, z: "bar" | "hookah", seedOpen: ChecklistItem[], seedClose: ChecklistItem[], prevZ: RoleChecklists): RoleChecklists => ({
    rowId: r[`${z}_opened_at`] ? r.id : undefined,
    openedById: r[`${z}_opened_by`] ?? undefined,
    openChecklist: dropTechItems(r[`${z}_open_checklist`]).length ? withNewSeedItems(dropTechItems(r[`${z}_open_checklist`]), seedOpen) : prevZ.openChecklist,
    closeChecklist: dropTechItems(r[`${z}_close_checklist`]).length ? withNewSeedItems(dropTechItems(r[`${z}_close_checklist`]), seedClose) : prevZ.closeChecklist,
    openedBy: name(r[`${z}_opened_by`]),
    openedAt: r[`${z}_opened_at`] ?? undefined,
    closedBy: name(r[`${z}_closed_by`]),
    closedAt: r[`${z}_closed_at`] ?? undefined,
  });
  shiftStore.set({
    id: data.id,
    status: allZonesClosed || (data.closed_at && zonesStillOpen === 0) ? "closed" : zonesStillOpen > 0 || data.opened_at ? "open" : "closed",
    openedBy: name(data.opened_by),
    openedAt: data.opened_at ?? undefined,
    closedBy: name(data.closed_by),
    closedAt: data.closed_at ?? undefined,
    bar: zone(barRow, "bar", BAR_OPEN_CHECKLIST, BAR_CLOSE_CHECKLIST, prev.bar),
    hookah: zone(hookahRow, "hookah", HOOKAH_OPEN_CHECKLIST, HOOKAH_CLOSE_CHECKLIST, prev.hookah),
    handoverNote: data.handover_note ?? undefined,
  });
}

async function loadProblems() {
  const { data, error } = await supabase!.from("problems").select("*").order("created_at", { ascending: false });
  if (error) return logSyncError("loadProblems", error);
  problemsStore.set(
    (data ?? []).map((r) => ({
      id: r.id,
      category: r.category,
      description: r.description,
      reportedBy: r.reported_by ? staffNameById.get(r.reported_by) ?? DEMO_STAFF_NAME : "",
      createdAt: r.created_at,
      status: r.status,
      assignee: r.assignee ? staffNameById.get(r.assignee) : undefined,
    })),
  );
}

async function loadTasks() {
  const { data, error } = await supabase!.from("tasks").select("*").order("created_at", { ascending: false });
  if (error) return logSyncError("loadTasks", error);
  tasksStore.set(
    (data ?? []).map((r) => ({
      id: r.id,
      title: r.title,
      dueDate: r.due_date ?? undefined,
      priority: (r.priority ?? "medium") as TaskPriority,
      status: (r.status ?? (r.done ? "done" : "created")) as TaskStatus,
      assigneeId: r.assignee ?? undefined,
      helperIds: (r.helpers ?? []) as string[],
      createdById: r.created_by ?? undefined,
      done: r.status ? r.status === "done" : !!r.done,
    })),
  );
}

async function loadLateProposals() {
  const { data, error } = await supabase!.from("late_proposals").select("*").order("created_at", { ascending: false });
  if (error) return logSyncError("loadLateProposals", error);
  lateProposalsStore.set(
    (data ?? []).map((r) => ({
      id: r.id,
      staffId: r.staff_id,
      date: r.date,
      role: r.role,
      arrivedAt: r.arrived_at,
      amount: r.amount,
      reason: r.reason,
      status: r.status,
    })),
  );
}

async function loadStaffDirectory() {
  // Загружаем ВСЕХ сотрудников, включая уволенных (archived=true) — раньше
  // фильтровали .eq("archived", false) прямо в запросе, из-за чего уволенный
  // пропадал не только из выбора в графике (это и было целью), но и из имён
  // (staffNameById) и из расчёта ЗП/штрафов везде, где используется
  // listStaffDirectory() — его прошлые начисления и штрафы переставали
  // резолвиться в имя ("сотрудник не найден") и выпадали из "Зарплата"/
  // "Штрафы" целиком, хотя строки в shift_payroll/adjustments никуда не
  // делись (см. жалобу Никиты 14.10.2026: "штрафы нужно хранить в штрафах
  // тоже"). Теперь фильтрация "только активные" — на уровне UI
  // (listActiveStaffDirectory ниже), только там, где нужен выбор "кому
  // назначить смену/штраф", а не для истории/отчётов.
  const { data, error } = await supabase!.from("staff").select("*");
  if (error) return logSyncError("loadStaffDirectory", error);
  for (const r of data ?? []) staffNameById.set(r.id, r.name);
  // Смена могла загрузиться раньше справочника — перечитываем, чтобы подставились имена.
  if (isSupabaseConfigured && supabase) void loadShift();
  staffDirectoryStore.set(
    (data ?? []).map((r) => ({
      id: r.id,
      name: r.name,
      photoUrl: r.photo_url ?? undefined,
      phone: r.phone ?? undefined,
      email: r.email ?? undefined,
      medicalBookNumber: r.medical_book_number ?? undefined,
      medicalBookExpiry: r.medical_book_expiry ?? undefined,
      hiredAt: r.hired_at ?? r.created_at,
      // Раньше без явной salary_model сотрудник вообще не попадал в этот
      // список (карточка "Сотрудники", выбор в "Графике") — из-за этого
      // список почти всегда оказывался пустым, потому что вручную модель
      // почти никто не проставлял. Теперь есть настоящий дефолт (8,5% от
      // общей выручки, см. DEFAULT_SALARY_MODEL) — фильтр убран, все, кто
      // когда-то вошёл по ПИН/Telegram, считаются сотрудниками.
      salaryModel: (r.salary_model as SalaryModel | null) ?? DEFAULT_SALARY_MODEL,
      role: (r.work_role as WorkRole | null) ?? undefined,
      position: (r.position as string | null) ?? undefined,
      telegramId: typeof r.telegram_id === "number" ? r.telegram_id : undefined,
      whiteSalary: r.white_salary != null ? Number(r.white_salary) : undefined,
      whiteSalaryFrom: r.white_salary_from ? String(r.white_salary_from).slice(0, 10) : undefined,
      archived: Boolean(r.archived),
    })),
  );
}

async function loadFixedAccruals() {
  const { data, error } = await supabase!.from("fixed_accruals").select("*").eq("active", true).order("created_at", { ascending: true });
  if (error) return logSyncError("loadFixedAccruals", error);
  fixedAccrualsStore.set(
    (data ?? []).map((r) => ({
      id: r.id,
      staffId: r.staff_id,
      amount: Number(r.amount),
      cadence: r.cadence as FixedAccrualCadence,
      label: r.label ?? undefined,
      active: Boolean(r.active),
      createdAt: r.created_at ?? undefined,
    })),
  );
}

async function loadFlavorProposals() {
  const { data, error } = await supabase!.from("flavor_proposals").select("*").order("created_at", { ascending: false });
  if (error) return logSyncError("loadFlavorProposals", error);
  flavorProposalsStore.set(
    (data ?? []).map((r) => ({
      id: r.id,
      brand: r.brand,
      name: r.name,
      note: r.note ?? undefined,
      proposedByName: r.proposed_by_name ?? undefined,
      status: r.status as FlavorProposal["status"],
      createdAt: r.created_at,
    })),
  );
}

async function loadTips() {
  const { data, error } = await supabase!.from("tips").select("*").order("date", { ascending: false }).order("created_at", { ascending: false });
  if (error) return logSyncError("loadTips", error);
  tipsStore.set(
    (data ?? []).map((r) => ({
      id: r.id,
      staffId: r.staff_id,
      amount: Number(r.amount),
      date: String(r.date).slice(0, 10),
      note: r.note ?? undefined,
    })),
  );
}

async function loadStaffInvites() {
  const { data, error } = await supabase!.from("staff_invites").select("*").order("created_at", { ascending: false });
  if (error) return logSyncError("loadStaffInvites", error);
  staffInvitesStore.set(
    (data ?? []).map((r) => ({
      id: r.id,
      fullName: r.full_name,
      phone: r.phone ?? undefined,
      telegramId: r.telegram_id ?? undefined,
      status: r.status,
      inviteLink: r.invite_link ?? undefined,
      error: r.error ?? undefined,
      createdAt: r.created_at,
    })),
  );
}

async function loadPayrollRecalcRequests() {
  const { data, error } = await supabase!.from("payroll_recalc_requests").select("*").order("created_at", { ascending: false }).limit(20);
  if (error) return logSyncError("loadPayrollRecalcRequests", error);
  payrollRecalcRequestsStore.set(
    (data ?? []).map((r) => ({
      id: r.id,
      date: r.date,
      status: r.status,
      result: r.result ?? undefined,
      createdAt: r.created_at,
    })),
  );
}

async function loadShiftPayroll() {
  const { data, error } = await supabase!.from("shift_payroll").select("*").order("date", { ascending: false });
  if (error) return logSyncError("loadShiftPayroll", error);
  shiftPayrollStore.set(
    (data ?? []).map((r) => ({
      id: r.id,
      staffId: r.staff_id,
      date: r.date,
      revenue: Number(r.revenue),
      salary: Number(r.salary),
      role: (r.role as WorkRole | null) ?? undefined,
    })),
  );
}

// --- История изменений штрафов и премий (фидбек Никиты 26.12.2026, 0049) ---
export interface AdjustmentChange {
  id: string;
  adjustmentId: string;
  changedAt: string;
  changedByName?: string;
  oldAmount: number;
  newAmount: number;
  comment: string;
}
export const adjustmentHistoryStore = new Store<AdjustmentChange[]>([]);

async function loadAdjustmentHistory() {
  const { data, error } = await supabase!.from("adjustment_history").select("*").order("changed_at", { ascending: false });
  if (error) return logSyncError("loadAdjustmentHistory", error);
  adjustmentHistoryStore.set(
    (data ?? []).map((r) => ({
      id: r.id,
      adjustmentId: r.adjustment_id,
      changedAt: r.changed_at,
      changedByName: r.changed_by_name ?? undefined,
      oldAmount: Number(r.old_amount),
      newAmount: Number(r.new_amount),
      comment: r.comment ?? "",
    })),
  );
}

export function adjustmentHistoryFor(adjustmentId: string): AdjustmentChange[] {
  return adjustmentHistoryStore.get().filter((h) => h.adjustmentId === adjustmentId);
}

/** Изменить сумму штрафа/премии с обязательным комментарием; пишется история (кто, когда, почему). */
export async function editAdjustmentAmount(id: string, newAmount: number, comment: string): Promise<boolean> {
  const a = adjustmentsStore.get().find((x) => x.id === id);
  if (!a || !(newAmount > 0) || !comment.trim()) return false;
  const change: AdjustmentChange = {
    id: uid(),
    adjustmentId: id,
    changedAt: new Date().toISOString(),
    changedByName: getStaffProfile().name,
    oldAmount: a.amount,
    newAmount,
    comment: comment.trim(),
  };
  if (isSupabaseConfigured && supabase) {
    const up = await supabase.from("adjustments").update({ amount: newAmount }).eq("id", id);
    if (up.error) {
      logSyncError("editAdjustmentAmount", up.error);
      return false;
    }
    const ins = await supabase.from("adjustment_history").insert({
      id: change.id,
      adjustment_id: id,
      changed_at: change.changedAt,
      changed_by_name: change.changedByName,
      old_amount: change.oldAmount,
      new_amount: newAmount,
      comment: change.comment,
    });
    if (ins.error) logSyncError("editAdjustmentAmount:history", ins.error);
  }
  adjustmentsStore.update((list) => list.map((x) => (x.id === id ? { ...x, amount: newAmount } : x)));
  adjustmentHistoryStore.update((list) => [change, ...list]);
  return true;
}

/** Белая ЗП сотрудника за период (банк): вычитается из «к выдаче» в табеле. */
export async function setStaffWhiteSalary(staffId: string, amount: number): Promise<boolean> {
  const prev = staffDirectoryStore.get().find((s) => s.id === staffId);
  const from = prev?.whiteSalary && prev.whiteSalaryFrom ? prev.whiteSalaryFrom : getPayrollPeriodForDate(localDateIso()).start;
  staffDirectoryStore.update((list) => list.map((s) => (s.id === staffId ? { ...s, whiteSalary: amount, whiteSalaryFrom: from } : s)));
  if (!isSupabaseConfigured || !supabase) return true;
  const { error } = await supabase.from("staff").update({ white_salary: amount, white_salary_from: from }).eq("id", staffId);
  if (error) logSyncError("setStaffWhiteSalary", error);
  return !error;
}

async function loadAdjustments() {
  const { data, error } = await supabase!.from("adjustments").select("*").order("date", { ascending: false });
  if (error) return logSyncError("loadAdjustments", error);
  adjustmentsStore.set(
    (data ?? []).map((r) => ({
      id: r.id,
      staffId: r.staff_id,
      type: r.type,
      amount: Number(r.amount),
      reason: r.reason,
      date: r.date,
      // Колонки появляются миграцией 0014_soft_delete_adjustments.sql — пока
      // она не применена в Supabase, select("*") просто не вернёт их, и здесь
      // будет undefined (запись ведёт себя как неудалённая) — не ломается.
      deletedAt: r.deleted_at ?? undefined,
      deletedByName: r.deleted_by_name ?? undefined,
      deleteReason: r.delete_reason ?? undefined,
    })),
  );
}

async function loadPayouts() {
  const { data, error } = await supabase!.from("payouts").select("*").order("date", { ascending: false });
  if (error) return logSyncError("loadPayouts", error);
  payoutsStore.set(
    (data ?? []).map((r) => ({
      id: r.id,
      staffId: r.staff_id,
      date: r.date,
      amount: Number(r.amount),
      note: r.note ?? undefined,
      kind: r.kind === "advance" ? "advance" : r.kind === "carry" ? "carry" : "salary",
      fromCash: !!r.from_cash,
      periodStart: r.period_start ? String(r.period_start).slice(0, 10) : undefined,
      deletedAt: r.deleted_at ?? undefined,
      deletedByName: r.deleted_by_name ?? undefined,
      deleteReason: r.delete_reason ?? undefined,
    })),
  );
}

async function loadSchedule() {
  const { data, error } = await supabase!.from("schedule_entries").select("*").order("date", { ascending: true });
  if (error) return logSyncError("loadSchedule", error);
  scheduleStore.set(
    (data ?? []).map((r) => ({
      id: r.id,
      staffId: r.staff_id,
      role: r.role as WorkRole,
      date: r.date,
      startTime: r.start_time,
      endTime: r.end_time,
    })),
  );
}

async function loadPayrollIssues() {
  const { data, error } = await supabase!.from("payroll_issues").select("*").order("date", { ascending: false });
  if (error) return logSyncError("loadPayrollIssues", error);
  payrollIssuesStore.set(
    (data ?? []).map((r) => ({
      id: r.id,
      date: r.date,
      role: r.role as WorkRole,
      expectedStaffId: r.expected_staff_id,
      actualStaffIds: r.actual_staff_ids ?? [],
      revenue: Number(r.revenue),
      resolved: r.resolved,
    })),
  );
}

async function loadExpenses() {
  const { data, error } = await supabase!.from("expenses").select("*").order("date", { ascending: false });
  if (error) return logSyncError("loadExpenses", error);
  expensesStore.set(
    (data ?? []).map((r) => ({
      id: r.id,
      amount: Number(r.amount),
      category: r.category,
      // Колонка появляется миграцией 0018_expenses_supplier.sql — пока она
      // не применена, select("*") просто не вернёт её, и здесь будет
      // undefined (тот же принцип, что у deletedAt выше).
      supplier: r.supplier ?? undefined,
      // Колонка появляется миграцией 0020_expense_department_and_incomes.sql —
      // та же логика фолбэка, что у supplier выше.
      department: r.department ?? undefined,
      createdByName: r.created_by_name ?? undefined,
      note: r.note ?? undefined,
      date: r.date,
      deletedAt: r.deleted_at ?? undefined,
      deletedByName: r.deleted_by_name ?? undefined,
      deleteReason: r.delete_reason ?? undefined,
    })),
  );
}

async function loadIncomes() {
  const { data, error } = await supabase!.from("incomes").select("*").order("date", { ascending: false });
  if (error) return logSyncError("loadIncomes", error);
  incomesStore.set(
    (data ?? []).map((r) => ({
      id: r.id,
      amount: Number(r.amount),
      category: r.category,
      createdByName: r.created_by_name ?? undefined,
      note: r.note ?? undefined,
      date: r.date,
      deletedAt: r.deleted_at ?? undefined,
      deletedByName: r.deleted_by_name ?? undefined,
      deleteReason: r.delete_reason ?? undefined,
    })),
  );
}

async function loadCashSplit() {
  const { data, error } = await supabase!.from("monthly_cash_split").select("*");
  if (error) return logSyncError("loadCashSplit", error);
  cashSplitStore.set(
    (data ?? []).map((r) => ({
      monthKey: r.month_key,
      cash: Number(r.cash),
      cashless: Number(r.cashless),
      syncedAt: r.synced_at,
    })),
  );
}

function subscribeRealtime() {
  if (!supabase) return;
  supabase
    .channel("roof-lounge-sync")
    .on("postgres_changes", { event: "*", schema: "public", table: "mixes" }, () => loadMixes())
    .on("postgres_changes", { event: "*", schema: "public", table: "mix_items" }, () => loadMixes())
    .on("postgres_changes", { event: "*", schema: "public", table: "mix_ratings" }, () => loadMixes())
    .on("postgres_changes", { event: "*", schema: "public", table: "guests" }, () => loadGuests())
    .on("postgres_changes", { event: "*", schema: "public", table: "service_calls" }, () => loadServiceCalls())
    .on("postgres_changes", { event: "*", schema: "public", table: "shifts" }, () => loadShift())
    .on("postgres_changes", { event: "*", schema: "public", table: "problems" }, () => loadProblems())
    .on("postgres_changes", { event: "*", schema: "public", table: "tasks" }, () => loadTasks())
    .on("postgres_changes", { event: "*", schema: "public", table: "late_proposals" }, () => loadLateProposals())
    .on("postgres_changes", { event: "*", schema: "public", table: "venue_settings" }, () => loadVenueSettings())
    .on("postgres_changes", { event: "*", schema: "public", table: "tech_tasks" }, () => loadTechTasks())
    .on("postgres_changes", { event: "*", schema: "public", table: "cash_in_register" }, () => loadCashInRegister())
    .on("postgres_changes", { event: "*", schema: "public", table: "staff" }, () => loadStaffDirectory())
    .on("postgres_changes", { event: "*", schema: "public", table: "shift_payroll" }, () => loadShiftPayroll())
    .on("postgres_changes", { event: "*", schema: "public", table: "adjustments" }, () => loadAdjustments())
    .on("postgres_changes", { event: "*", schema: "public", table: "payouts" }, () => loadPayouts())
    .on("postgres_changes", { event: "*", schema: "public", table: "schedule_entries" }, () => loadSchedule())
    .on("postgres_changes", { event: "*", schema: "public", table: "payroll_issues" }, () => loadPayrollIssues())
    .on("postgres_changes", { event: "*", schema: "public", table: "fixed_accruals" }, () => loadFixedAccruals())
    .on("postgres_changes", { event: "*", schema: "public", table: "flavor_proposals" }, () => loadFlavorProposals())
    .on("postgres_changes", { event: "*", schema: "public", table: "tips" }, () => loadTips())
    .on("postgres_changes", { event: "*", schema: "public", table: "staff_invites" }, () => loadStaffInvites())
    .on("postgres_changes", { event: "*", schema: "public", table: "payroll_recalc_requests" }, () => loadPayrollRecalcRequests())
    .on("postgres_changes", { event: "*", schema: "public", table: "expenses" }, () => loadExpenses())
    .on("postgres_changes", { event: "*", schema: "public", table: "incomes" }, () => loadIncomes())
    .on("postgres_changes", { event: "*", schema: "public", table: "monthly_cash_split" }, () => loadCashSplit())
    .subscribe();
}

// --- Гости и вкусовой профиль ---

export function listGuests(): Guest[] {
  return guestsStore.get();
}

export function getGuest(id: string): Guest | undefined {
  return guestsStore.get().find((g) => g.id === id);
}

export function listMixesForGuest(guestId: string): Mix[] {
  return mixesStore
    .get()
    .filter((m) => m.guestId === guestId)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export function rateMix(mixId: string, rating: number) {
  mixesStore.update((mixes) => mixes.map((m) => (m.id === mixId ? { ...m, rating } : m)));
  if (isSupabaseConfigured && supabase) {
    const mix = mixesStore.get().find((m) => m.id === mixId);
    if (mix) {
      supabase
        .from("mix_ratings")
        .upsert({ mix_id: mixId, guest_id: mix.guestId, rating }, { onConflict: "mix_id,guest_id" })
        .then(({ error }) => error && logSyncError("rateMix", error));
    }
  }
}

export function removeMix(mixId: string) {
  mixesStore.update((mixes) => mixes.filter((m) => m.id !== mixId));
  if (isSupabaseConfigured && supabase) {
    supabase
      .from("mixes")
      .delete()
      .eq("id", mixId)
      .then(({ error }) => error && logSyncError("removeMix", error));
  }
}

export function getFlavor(id: string): Flavor | undefined {
  return flavorsStore.get().find((f) => f.id === id);
}

export function searchFlavors(query: string): Flavor[] {
  if (!query.trim()) return flavorsStore.get();
  return flavorsStore.get().filter((f) => flavorMatches(f.brand, f.name, query));
}

/** Вкусовой профиль гостя, посчитанный из истории миксов (аналог taste_profile). */
export interface TasteProfile {
  topCategories: string[];
  averageStrength: number | null;
  categoryShare: Record<string, number>; // 0..1, для шкал "Любит"
  favoriteMixes: Mix[];
}

export function computeTasteProfile(guestId: string): TasteProfile {
  const mixes = listMixesForGuest(guestId);
  const categoryWeight: Record<string, number> = {};
  let strengthSum = 0;
  let strengthCount = 0;

  for (const mix of mixes) {
    if (mix.strength) {
      strengthSum += mix.strength;
      strengthCount += 1;
    }
    for (const item of mix.items) {
      const flavor = getFlavor(item.flavorId);
      if (!flavor) continue;
      const weight = (item.sharePercent / 100) * (mix.rating ?? 3); // выше оценка — сильнее влияет
      for (const cat of flavor.categories) {
        categoryWeight[cat] = (categoryWeight[cat] ?? 0) + weight;
      }
    }
  }

  const maxWeight = Math.max(1, ...Object.values(categoryWeight));
  const categoryShare: Record<string, number> = {};
  for (const [cat, w] of Object.entries(categoryWeight)) {
    categoryShare[cat] = w / maxWeight;
  }

  const topCategories = Object.entries(categoryWeight)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 2)
    .map(([cat]) => cat);

  const favoriteMixes = [...mixes]
    .filter((m) => (m.rating ?? 0) >= 4)
    .sort((a, b) => (b.rating ?? 0) - (a.rating ?? 0));

  return {
    topCategories,
    averageStrength: strengthCount ? strengthSum / strengthCount : null,
    categoryShare,
    favoriteMixes,
  };
}

// --- Сборка микса ---

export function computeStrengthFromItems(items: MixItem[]): number {
  // Заглушка вместо реальной формулы крепости по табакам — усредняем по позициям.
  if (!items.length) return 0;
  const total = items.reduce((sum, it) => {
    const flavor = getFlavor(it.flavorId);
    const base = flavor?.categories.includes("Чайный") ? 2 : 3;
    return sum + base * (it.sharePercent / 100);
  }, 0);
  return Math.max(1, Math.min(5, Math.round(total)));
}

export function createMix(input: {
  guestId: string;
  masterId: string;
  masterName: string;
  title: string;
  coverEmoji: string;
  items: MixItem[];
  bowlType?: string;
  density?: string;
  masterNote?: string;
  description?: string;
  tags: string[];
}): Mix {
  const mix: Mix = {
    id: uid(),
    ...input,
    strength: computeStrengthFromItems(input.items),
    createdAt: new Date().toISOString(),
  };
  mixesStore.update((mixes) => [mix, ...mixes]);

  if (isSupabaseConfigured && supabase) {
    supabase
      .from("mixes")
      .insert({
        id: mix.id,
        guest_id: mix.guestId,
        master_id: getStaffProfile().id,
        title: mix.title,
        cover_url: mix.coverEmoji,
        strength: mix.strength,
        bowl_type: mix.bowlType,
        density: mix.density,
        master_note: mix.masterNote,
        description: mix.description,
        tags: mix.tags,
        created_at: mix.createdAt,
      })
      .then(({ error }) => {
        if (error) return logSyncError("createMix", error);
        if (!mix.items.length) return;
        supabase!
          .from("mix_items")
          .insert(mix.items.map((it) => ({ mix_id: mix.id, flavor_id: it.flavorId, share_percent: it.sharePercent })))
          .then(({ error: itemsError }) => itemsError && logSyncError("createMix:items", itemsError));
      });
  }

  return mix;
}

// --- QR-вызовы персонала (гостевой сценарий за столом) ---

export function listServiceCalls(): ServiceCall[] {
  return [...serviceCallsStore.get()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export function createServiceCall(tableNumber: number, type: ServiceCallType, guestId?: string): ServiceCall {
  const call: ServiceCall = {
    id: uid(),
    tableNumber,
    type,
    status: "open",
    createdAt: new Date().toISOString(),
    guestId,
  };
  serviceCallsStore.update((calls) => [call, ...calls]);

  if (isSupabaseConfigured && supabase) {
    getOrCreateTableId(tableNumber).then((tableId) => {
      if (!tableId) return;
      supabase!
        .from("service_calls")
        .insert({
          id: call.id,
          table_id: tableId,
          type: call.type,
          status: call.status,
          created_at: call.createdAt,
          guest_id: guestId ?? null,
        })
        .then(({ error }) => error && logSyncError("createServiceCall", error));
    });
  }

  return call;
}

// --- Гостевой профиль (QR на столе -> /table/:token, см. screens/guest/) ---
//
// Отдельная личность от сотрудников/мастера: гость заходит по телефону, без
// SMS-кода на старте (см. обсуждение с Никитой 11.10.2026) — если телефон
// уже есть в базе, сразу попадает в свой профиль, иначе короткая регистрация
// (ФИО, телефон, дата рождения) и вкусовой квиз. Личность хранится в
// localStorage на устройстве гостя (см. screens/guest/GuestFlow.tsx), не
// привязана к Telegram.
//
// Эти функции НЕ используют guestsStore (он урезан до id/displayName/badges
// для общего справочника у мастера, см. loadGuests выше) — читают/пишут
// Supabase напрямую, по одному гостю за раз, чтобы не тянуть чужие
// телефоны/даты рождения в браузер первого встречного со сканом QR.

function mapGuestRow(r: Record<string, unknown>): Guest {
  return {
    id: r.id as string,
    displayName: r.display_name as string,
    badges: (r.badges as string[] | null) ?? [],
    tableTelegramId: r.telegram_id ? String(r.telegram_id) : undefined,
    phone: (r.phone as string | null) ?? undefined,
    birthDate: (r.birth_date as string | null) ?? undefined,
    lastName: (r.last_name as string | null) ?? undefined,
    firstName: (r.first_name as string | null) ?? undefined,
    middleName: (r.middle_name as string | null) ?? undefined,
    gender: (r.gender as "male" | "female" | null) ?? undefined,
    loyaltyCode: (r.loyalty_code as string | null) ?? undefined,
    quickrestoCustomerId: (r.quickresto_customer_id as number | null) ?? undefined,
    quickrestoQrKey: (r.quickresto_qr_key as string | null) ?? undefined,
    bonusPoints: Number(r.bonus_points ?? 0),
    lastVisitAt: (r.last_visit_at as string | null) ?? undefined,
    tasteDirections: (r.taste_directions as AromaDirection[] | null) ?? [],
    likedAromaIds: (r.liked_aroma_ids as string[] | null) ?? [],
    dislikedAromaIds: (r.disliked_aroma_ids as string[] | null) ?? [],
    activeTableNumber: (r.active_table_number as number | null) ?? undefined,
    activeVisitStartedAt: (r.active_visit_started_at as string | null) ?? undefined,
  };
}

/** Нормализация ввода — сравниваем телефоны по цифрам, не по форматированию (+7/8, пробелы, скобки). */
function normalizePhone(phone: string): string {
  const digits = phone.replace(/\D/g, "");
  if (digits.length === 11 && (digits[0] === "7" || digits[0] === "8")) return "7" + digits.slice(1);
  if (digits.length === 10) return "7" + digits;
  return digits;
}

export async function findGuestByPhone(phone: string): Promise<Guest | null> {
  if (!isSupabaseConfigured || !supabase) return null;
  const normalized = normalizePhone(phone);
  const { data, error } = await supabase.from("guests").select("*").eq("phone", normalized).maybeSingle();
  if (error) {
    logSyncError("findGuestByPhone", error);
    return null;
  }
  return data ? mapGuestRow(data) : null;
}

export async function getGuestByTelegramId(telegramId: number): Promise<Guest | null> {
  if (!isSupabaseConfigured || !supabase) return null;
  const { data, error } = await supabase.from("guests").select("*").eq("telegram_id", telegramId).maybeSingle();
  if (error) {
    logSyncError("getGuestByTelegramId", error);
    return null;
  }
  return data ? mapGuestRow(data) : null;
}

/** Привязывает гостя к Telegram-аккаунту (если ещё не привязан или привязан к другому). */
export async function linkGuestToTelegram(guestId: string, telegramId: number): Promise<void> {
  if (!isSupabaseConfigured || !supabase) return;
  // Если этот telegram_id уже занят другой карточкой — освобождаем (номер подтверждён Telegram).
  await supabase.from("guests").update({ telegram_id: null }).eq("telegram_id", telegramId).neq("id", guestId);
  const { error } = await supabase.from("guests").update({ telegram_id: telegramId }).eq("id", guestId);
  if (error) logSyncError("linkGuestToTelegram", error);
}

/** Подтверждённый Telegram номер текущего пользователя (его пишет бот после requestContact). */
export async function fetchVerifiedPhone(telegramId: number): Promise<string | null> {
  if (!isSupabaseConfigured || !supabase) return null;
  const { data } = await supabase.from("telegram_contacts").select("phone").eq("telegram_id", telegramId).maybeSingle();
  return (data?.phone as string | undefined) ?? null;
}

export async function getGuestByIdRemote(guestId: string): Promise<Guest | null> {
  if (!isSupabaseConfigured || !supabase) return null;
  const { data, error } = await supabase.from("guests").select("*").eq("id", guestId).maybeSingle();
  if (error) {
    logSyncError("getGuestByIdRemote", error);
    return null;
  }
  return data ? mapGuestRow(data) : null;
}

export type RegisterGuestError = "duplicate_phone" | "unknown";

/**
 * Поставить в очередь создание карты лояльности в Quick Resto (клиент +
 * телефон + QR-идентификатор) — делает бот (см. supabase/migrations/0016_loyalty_card_requests.sql
 * и watchLoyaltyCardRequests в apps/bot), у миниаппа нет credentials
 * Quick Resto. Не блокирует регистрацию гостя — если вставка запроса не
 * получилась, гость всё равно создан, просто карта в Quick Resto не
 * появится (можно будет повторить вручную позже).
 */
async function enqueueLoyaltyCardRequest(guestId: string): Promise<void> {
  if (!isSupabaseConfigured || !supabase) return;
  const { error } = await supabase.from("loyalty_card_requests").insert({ guest_id: guestId });
  if (error) logSyncError("enqueueLoyaltyCardRequest", error);
}

/**
 * Запросить (повторно) создание/привязку карты лояльности в Quick Resto —
 * для гостей, у которых это не случилось автоматически при регистрации
 * (например, были заведены до появления этой функции, или первая попытка
 * провалилась — см. apps/bot watchLoyaltyCardRequests). Результат не
 * возвращается напрямую — guestsStore обновится через Realtime, когда бот
 * обработает запрос.
 */
export async function requestLoyaltyCardCreation(guestId: string): Promise<void> {
  await enqueueLoyaltyCardRequest(guestId);
}

/** Статус последнего запроса карты лояльности — чтобы показать причину сбоя. */
export async function getLatestLoyaltyRequest(
  guestId: string,
): Promise<{ status: "pending" | "done" | "failed"; result: string | null } | null> {
  if (!isSupabaseConfigured || !supabase) return null;
  const { data } = await supabase
    .from("loyalty_card_requests")
    .select("status, result")
    .eq("guest_id", guestId)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  return (data as { status: "pending" | "done" | "failed"; result: string | null } | null) ?? null;
}

export async function registerGuest(
  input: {
    phone: string;
    lastName: string;
    firstName: string;
    middleName?: string;
    birthDate: string;
    gender: "male" | "female";
    telegramId?: number;
  },
  retried = false,
): Promise<{ guest: Guest } | { error: RegisterGuestError; detail?: string }> {
  if (!isSupabaseConfigured || !supabase) return { error: "unknown" };
  const normalized = normalizePhone(input.phone);
  const lastName = input.lastName.trim();
  const firstName = input.firstName.trim();
  const middleName = input.middleName?.trim() || null;
  const displayName = [lastName, firstName].filter(Boolean).join(" ");
  const { data, error } = await supabase
    .from("guests")
    .insert({
      phone: normalized,
      telegram_id: input.telegramId ?? null,
      display_name: displayName,
      last_name: lastName,
      first_name: firstName,
      middle_name: middleName,
      gender: input.gender,
      birth_date: input.birthDate,
      last_visit_at: new Date().toISOString(),
    })
    .select("*")
    .single();
  if (error) {
    logSyncError("registerGuest", error);
    // 23505 — уникальный телефон уже занят (кто-то уже зарегистрирован с этим номером).
    if (error.code === "23505" && /telegram/i.test(error.message + (error.details ?? ""))) {
      // этот Telegram уже привязан к другой карточке — освобождаем и пробуем ещё раз
      if (input.telegramId && !retried) {
        await supabase.from("guests").update({ telegram_id: null }).eq("telegram_id", input.telegramId);
        return registerGuest(input, true);
      }
    }
    return { error: error.code === "23505" ? "duplicate_phone" : "unknown", detail: `${error.code ?? ""} ${error.message}`.trim() };
  }
  const guest = mapGuestRow(data);
  // Оптимистично добавляем гостя в общий справочник (guestsStore) —
  // иначе экран карточки гостя (GuestProfile), на который сразу после
  // создания переходит мастер, на долю секунды показывает "Гость не
  // найден": guestsStore обновляется только полной перезагрузкой через
  // loadGuests()/Realtime, а до этого момента там ещё пусто. Добавляем
  // только безопасное подмножество полей (без телефона/даты рождения/кода
  // лояльности — см. комментарий у loadGuests, почему их нельзя светить в
  // общем справочнике).
  guestsStore.update((prev) => [
    ...prev,
    {
      id: guest.id,
      displayName: guest.displayName,
      badges: guest.badges,
      tasteDirections: guest.tasteDirections,
      likedAromaIds: guest.likedAromaIds,
      dislikedAromaIds: guest.dislikedAromaIds,
      lastVisitAt: guest.lastVisitAt,
    },
  ]);
  await enqueueLoyaltyCardRequest(guest.id);
  return { guest };
}

export async function saveGuestTasteProfile(
  guestId: string,
  profile: { tasteDirections: AromaDirection[]; likedAromaIds: string[]; dislikedAromaIds: string[] },
): Promise<void> {
  if (!isSupabaseConfigured || !supabase) return;
  const { error } = await supabase
    .from("guests")
    .update({
      taste_directions: profile.tasteDirections,
      liked_aroma_ids: profile.likedAromaIds,
      disliked_aroma_ids: profile.dislikedAromaIds,
    })
    .eq("id", guestId);
  if (error) logSyncError("saveGuestTasteProfile", error);
}

/** Отмечает визит (вызывается при открытии главного гостевого экрана, если визит уже активен). */
export async function touchGuestVisit(guestId: string): Promise<void> {
  if (!isSupabaseConfigured || !supabase) return;
  const { error } = await supabase.from("guests").update({ last_visit_at: new Date().toISOString() }).eq("id", guestId);
  if (error) logSyncError("touchGuestVisit", error);
}

/**
 * Начинает активный визит гостя за столом (вызывается при открытии главного
 * гостевого экрана, если активного визита ещё нет — см. GuestHome.tsx).
 * Завершается вручную сотрудником (endGuestVisit) или автоматически при
 * закрытии смены заведения (endAllActiveVisits, дёргает бот — см.
 * apps/bot/src/quickresto.ts closeVenueShift).
 */
export async function startGuestVisit(guestId: string, tableNumber: number): Promise<void> {
  if (!isSupabaseConfigured || !supabase) return;
  const now = new Date().toISOString();
  const { error } = await supabase
    .from("guests")
    .update({ active_table_number: tableNumber, active_visit_started_at: now, last_visit_at: now })
    .eq("id", guestId);
  if (error) logSyncError("startGuestVisit", error);
}

/** Завершает активный визит гостя вручную — кнопка "Завершить визит" у сотрудника (GuestProfile.tsx). */
export function endGuestVisit(guestId: string) {
  guestsStore.update((guests) =>
    guests.map((g) => (g.id === guestId ? { ...g, activeTableNumber: undefined, activeVisitStartedAt: undefined } : g)),
  );
  if (!isSupabaseConfigured || !supabase) return;
  supabase
    .from("guests")
    .update({ active_table_number: null, active_visit_started_at: null })
    .eq("id", guestId)
    .then(({ error }) => error && logSyncError("endGuestVisit", error));
}

export function listAromaTags(): AromaTag[] {
  return aromaTagsStore.get();
}

export function listAromaTagsByDirection(direction: AromaDirection): AromaTag[] {
  return aromaTagsStore.get().filter((t) => t.direction === direction);
}

export function searchAromaTags(query: string): AromaTag[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  return aromaTagsStore.get().filter((t) => t.name.toLowerCase().includes(q));
}

/** N случайных ароматов (для квиза — показываем не весь список сразу, см. обсуждение с Никитой 11.10.2026). */
export function randomAromaTags(count: number, excludeIds: string[] = []): AromaTag[] {
  const pool = aromaTagsStore.get().filter((t) => !excludeIds.includes(t.id));
  const shuffled = [...pool].sort(() => Math.random() - 0.5);
  return shuffled.slice(0, count);
}

/** Гость добавляет свой аромат, если в списке нет подходящего — сразу доступен для выбора (локально и в общем справочнике). */
export async function addCustomAromaTag(name: string, direction: AromaDirection): Promise<AromaTag | null> {
  const trimmed = name.trim();
  if (!trimmed) return null;
  if (!isSupabaseConfigured || !supabase) {
    const local: AromaTag = { id: uid(), name: trimmed, direction, custom: true };
    aromaTagsStore.update((list) => [...list, local]);
    return local;
  }
  // Обычный insert (upsert требует права UPDATE и мог молча падать); если такое
  // название уже есть — берём существующую запись. Ошибки не глотаем, а
  // пробрасываем наверх, чтобы гость видел причину.
  let { data, error } = await supabase.from("aroma_tags").insert({ name: trimmed, direction, custom: true }).select("*").single();
  if (error?.code === "23505") {
    const existing = await supabase.from("aroma_tags").select("*").eq("name", trimmed).maybeSingle();
    if (existing.data) {
      data = existing.data;
      error = null;
    }
  }
  if (error || !data) {
    logSyncError("addCustomAromaTag", error);
    throw new Error(`${error?.code ?? ""} ${error?.message ?? "нет ответа"}`.trim());
  }
  const tag: AromaTag = { id: data.id, name: data.name, direction: data.direction as AromaDirection, custom: Boolean(data.custom) };
  aromaTagsStore.update((list) => (list.some((t) => t.id === tag.id) ? list : [...list, tag]));
  return tag;
}

export function resolveServiceCall(id: string) {
  const resolvedAt = new Date().toISOString();
  serviceCallsStore.update((calls) =>
    calls.map((c) => (c.id === id ? { ...c, status: "resolved", resolvedAt } : c)),
  );
  if (isSupabaseConfigured && supabase) {
    supabase
      .from("service_calls")
      .update({ status: "resolved", resolved_at: resolvedAt, resolved_by: getStaffProfile().id })
      .eq("id", id)
      .then(({ error }) => error && logSyncError("resolveServiceCall", error));
  }
}

/**
 * Финансовая сводка для "Сводка" у руководителя, за ОДИН календарный месяц
 * с разбивкой расходов по статьям — раньше было скользящее окно "30 дней"
 * без деления на месяцы и без разбивки (см. запрос Никиты 11.11.2026:
 * "может быть финансовые показатели сюда добавить и динамику?"), но после
 * того, как Никита прислал свой ОДДС (который ведётся помесячно) и попросил
 * переключатель по месяцам + статьи расходов на этом же экране (см. запрос
 * 12.11.2026), скользящее окно уже не подходит — переключили на календарный
 * месяц. Выручка — то, что уже синхронизирует бот: shift_payroll.revenue,
 * общая выручка заведения за бизнес-день, одна и та же у всех ролей в этот
 * день, поэтому дедуплицируем по дате.
 */
export interface MonthFinancials {
  monthKey: string; // "YYYY-MM"
  revenue: number; // автоматическая выручка (shift_payroll, из Quick Resto)
  prevMonthRevenue: number;
  changePercent: number | null; // null — нет данных за предыдущий месяц для сравнения
  manualIncome: number; // ручные "Доходы" (incomes) — см. запрос Никиты 12.11.2026
  expenses: number;
  net: number; // revenue + manualIncome - expenses
  expensesByCategory: { category: string; amount: number }[]; // по убыванию суммы
  expensesByDepartment: { department: string; amount: number }[]; // Бар/Кухня/Кальян/Общее, по убыванию суммы; без department — "Без раздела"
  incomeByCategory: { category: string; amount: number }[]; // по убыванию суммы
}

export function currentMonthKey(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
}

export function shiftMonthKey(monthKey: string, delta: number): string {
  const [y, m] = monthKey.split("-").map(Number);
  const d = new Date(Date.UTC(y, m - 1 + delta, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

/**
 * Месяцы, за которые есть хоть какие-то данные (выручка или расходы) — для
 * переключателя на "Сводке", плюс всегда текущий месяц (даже без данных,
 * чтобы было куда вернуться стрелкой "вперёд"). По убыванию (новые сверху).
 */
export function listAvailableMonths(): string[] {
  const keys = new Set<string>([currentMonthKey()]);
  for (const e of shiftPayrollStore.get()) keys.add(e.date.slice(0, 7));
  for (const e of expensesStore.get()) keys.add(e.date.slice(0, 7));
  for (const i of incomesStore.get()) keys.add(i.date.slice(0, 7));
  return [...keys].sort((a, b) => b.localeCompare(a));
}

export function computeMonthFinancials(monthKey: string): MonthFinancials {
  const byDate = new Map<string, number>();
  for (const e of shiftPayrollStore.get()) {
    if (!byDate.has(e.date)) byDate.set(e.date, e.revenue);
  }

  let revenue = 0;
  for (const [date, rev] of byDate) if (date.startsWith(monthKey)) revenue += rev;

  const prevMonthKey = shiftMonthKey(monthKey, -1);
  let prevMonthRevenue = 0;
  for (const [date, rev] of byDate) if (date.startsWith(prevMonthKey)) prevMonthRevenue += rev;

  const changePercent = prevMonthRevenue > 0 ? Math.round(((revenue - prevMonthRevenue) / prevMonthRevenue) * 100) : null;

  const byCategory = new Map<string, number>();
  const byDepartment = new Map<string, number>();
  for (const e of listActiveExpenses()) {
    if (!e.date.startsWith(monthKey)) continue;
    byCategory.set(e.category, (byCategory.get(e.category) ?? 0) + e.amount);
    const dept = e.department?.trim() || "Без раздела";
    byDepartment.set(dept, (byDepartment.get(dept) ?? 0) + e.amount);
  }
  const expensesByCategory = [...byCategory.entries()]
    .map(([category, amount]) => ({ category, amount }))
    .sort((a, b) => b.amount - a.amount);
  const expensesByDepartment = [...byDepartment.entries()]
    .map(([department, amount]) => ({ department, amount }))
    .sort((a, b) => b.amount - a.amount);
  const expenses = expensesByCategory.reduce((sum, c) => sum + c.amount, 0);

  const incomeByCategoryMap = new Map<string, number>();
  for (const i of listActiveIncomes()) {
    if (!i.date.startsWith(monthKey)) continue;
    incomeByCategoryMap.set(i.category, (incomeByCategoryMap.get(i.category) ?? 0) + i.amount);
  }
  const incomeByCategory = [...incomeByCategoryMap.entries()]
    .map(([category, amount]) => ({ category, amount }))
    .sort((a, b) => b.amount - a.amount);
  const manualIncome = incomeByCategory.reduce((sum, c) => sum + c.amount, 0);

  return {
    monthKey,
    revenue,
    prevMonthRevenue,
    changePercent,
    manualIncome,
    expenses,
    net: revenue + manualIncome - expenses,
    expensesByCategory,
    expensesByDepartment,
    incomeByCategory,
  };
}

/**
 * Нал/безнал за месяц — отдельно от computeMonthFinancials, так как это не
 * вычисляется из shift_payroll, а приходит из Quick Resto (отчёт
 * finances.reports.financial, см. claude/quickresto-shift-integration.md)
 * через ежедневную синхронизацию бота в таблицу monthly_cash_split. Для
 * месяца, который бот ещё не синхронизировал (например, прошлые месяцы —
 * бот синхронизирует только текущий), строки просто нет — возвращаем null,
 * экран показывает это как "нет данных", а не как 0 ₽.
 */
export interface MonthCashSplit {
  monthKey: string; // "YYYY-MM"
  cash: number;
  cashless: number;
  syncedAt: string;
}

export function getCashSplitForMonth(monthKey: string): MonthCashSplit | null {
  return cashSplitStore.get().find((s) => s.monthKey === monthKey) ?? null;
}

export function averageReactionMinutes(): number | null {
  const resolved = serviceCallsStore.get().filter((c) => c.resolvedAt);
  if (!resolved.length) return null;
  const totalMs = resolved.reduce(
    (sum, c) => sum + (new Date(c.resolvedAt!).getTime() - new Date(c.createdAt).getTime()),
    0,
  );
  return Math.round(totalMs / resolved.length / 60000);
}

// --- Смена персонала ---
//
// Упрощение MVP: и в моках, и в Supabase текущая смена — одна изменяемая
// запись (id не меняется между открытием/закрытием), а не история по одной
// строке на смену. Полноценный лог смен — отдельная доработка на будущее.

export function getShift(): Shift {
  return shiftStore.get();
}

// Статус смены (открыта/закрыта, кем и когда) теперь выставляет бот через
// интеграцию с Quick Resto (apps/bot/src/quickresto.ts, по ПИН-входу
// сотрудника на терминале) — см. claude/quickresto-shift-integration.md в
// проекте. Отсюда мы больше НЕ пишем opened_by/opened_at/closed_by/closed_at,
// чтобы не перезатирать то, что записал бот, — только чек-листы и заметку
// передачи смены, точечными update по id уже существующей строки.
function roleChecklistColumn(role: StaffRole, kind: "open" | "close"): string {
  return `${role}_${kind}_checklist`;
}

function syncChecklist(role: StaffRole, kind: "open" | "close", items: ChecklistItem[]) {
  if (!isSupabaseConfigured || !supabase) return;
  supabase
    .from("shifts")
    .update({ [roleChecklistColumn(role, kind)]: items })
    // Пишем в запись, где открыта зона (если зона в другой записи дня).
    .eq("id", shiftStore.get()[role].rowId || shiftStore.get().id)
    .then(({ error }) => error && logSyncError("syncChecklist", error));
}

// {role}_opened_by / {role}_closed_by — кто именно из "универсалов" на смене
// отвечал за бар/кальяны (не путать с opened_by/closed_at на самой строке —
// это венью-статус из Quick Resto, см. комментарий выше). Нужно для
// автоматического начисления ЗП: бот при закрытии смены читает эти поля,
// чтобы понять, кому какую выручку начислять (apps/bot/src/quickresto.ts
// writePayrollForClosedShift).
function roleStaffColumn(role: StaffRole, kind: "open" | "close"): string {
  return kind === "open" ? `${role}_opened_by` : `${role}_closed_by`;
}

/**
 * Отметка открытия/закрытия зоны в базе — с подтверждением и повторами. Раньше
 * отправлялась «в фоне»: если не доходила, на телефоне зона выглядела открытой,
 * а в базе её не было (28.11 кальяны). Пишем в запись, где зона открыта.
 */
async function syncRoleClaim(role: StaffRole, kind: "open" | "close", at: string): Promise<boolean> {
  if (!isSupabaseConfigured || !supabase) return true;
  const s = shiftStore.get();
  const rowId = (kind === "close" && s[role].rowId) || s.id;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, 1200 * attempt));
    const { data, error } = await supabase
      .from("shifts")
      .update({
        [roleStaffColumn(role, kind)]: getStaffProfile().id || null,
        [`${role}_${kind === "open" ? "opened_at" : "closed_at"}`]: at,
      })
      .eq("id", rowId)
      .select("id");
    if (!error && data && data.length === 1) return true;
    logSyncError("syncRoleClaim", error ?? { message: `строка смены ${rowId} не найдена` });
  }
  return false;
}

/**
 * Раньше статус смены заведения (открыта/закрыта) целиком приходил из Quick
 * Resto (по ПИН-входу на терминале) — но этот детект оказался ненадёжным
 * (задержки, сотрудники без личных ПИНов, см. claude/quickresto-shift-integration.md),
 * из-за чего кнопка "Отправить" в чек-листе открытия переставала реально
 * что-либо открывать: чек-лист и фото уходили, а статус смены не менялся.
 * Возвращаем кнопку как источник истины: если смена ещё не открыта — создаём
 * новую строку в `shifts` (или просто помечаем локально открытой без
 * Supabase). Quick Resto по-прежнему опрашивается ботом и шлёт уведомления в
 * Telegram, но на статус в мини-аппе больше не влияет.
 */
async function openVenueShiftIfNeeded(): Promise<string | null> {
  const current = shiftStore.get();
  if (current.status === "open") return current.id;

  // Напарник мог уже открыть смену с другого телефона, а до нас ещё не дошло
  // обновление — тогда не заводим вторую строку, а подхватываем его (иначе бар и
  // кальяны оказываются в разных строках и одна из зон показывается «не открыта»).
  if (isSupabaseConfigured && supabase) {
    await loadShift();
    const fresh = shiftStore.get();
    if (fresh.status === "open") return fresh.id;
  }

  const openedAt = new Date().toISOString();
  const openedByName = getStaffProfile().name;
  // Новая смена — все чек-листы с чистого листа (раньше галочки предыдущей
  // смены переезжали в новую, и открытие второй зоны казалось уже сделанным —
  // см. фидбек Никиты 12.11.2026: открыть смену могли не оба сотрудника).
  const clear = (items: ChecklistItem[]) => items.map((i) => ({ ...i, done: false }));
  // Помечаем открытой сразу, не дожидаясь ответа Supabase, — чтобы интерфейс
  // не "подвисал" на плохой связи.
  shiftStore.update((s) => ({
    ...s,
    status: "open",
    openedBy: openedByName,
    openedAt,
    closedBy: undefined,
    closedAt: undefined,
    bar: { openChecklist: clear(s.bar.openChecklist), closeChecklist: clear(s.bar.closeChecklist) },
    hookah: { openChecklist: clear(s.hookah.openChecklist), closeChecklist: clear(s.hookah.closeChecklist) },
  }));

  if (!isSupabaseConfigured || !supabase) return current.id;

  const staffId = getStaffProfile().id;
  const { data, error } = await supabase
    .from("shifts")
    .insert({
      opened_by: staffId || null,
      opened_at: openedAt,
      bar_open_checklist: shiftStore.get().bar.openChecklist,
      bar_close_checklist: shiftStore.get().bar.closeChecklist,
      hookah_open_checklist: shiftStore.get().hookah.openChecklist,
      hookah_close_checklist: shiftStore.get().hookah.closeChecklist,
    })
    .select("id")
    .single();

  if (error || !data) {
    logSyncError("openVenueShiftIfNeeded", error);
    // Смена в базе не создалась — откатываем «открыто», иначе зона откроется только на этом телефоне.
    shiftStore.set(current);
    return null;
  }

  const newId = data.id as string;
  shiftStore.update((s) => ({ ...s, id: newId }));
  return newId;
}

/** Закрывает смену заведения на кнопку — см. комментарий у openVenueShiftIfNeeded. */
function closeVenueShift(closedBy: string, closedAt: string, handoverNote?: string) {
  if (!isSupabaseConfigured || !supabase) return;
  const staffId = getStaffProfile().id;
  supabase
    .from("shifts")
    .update({
      closed_by: staffId || null,
      closed_at: closedAt,
      ...(handoverNote ? { handover_note: handoverNote } : {}),
    })
    .eq("id", shiftStore.get().id)
    .then(({ error }) => error && logSyncError("closeVenueShift", error));
}

/**
 * Фото открытия/закрытия смены НЕ сохраняется у нас: загружаем в Storage-бакет
 * shift-photos и кладём строку в shift_photo_uploads — бот (apps/bot) подхватывает
 * её через Realtime, пересылает фото руководителю в Telegram и сразу удаляет и
 * файл, и запись. Без Supabase — просто no-op, фото живёт только в памяти вкладки.
 */
/**
 * Загружает фото и ставит его в очередь боту. Возвращает true, только когда фото
 * точно дошло (с двумя повторами). Раньше загрузка шла фоном после того, как зона
 * уже показывалась закрытой — сотрудник закрывал приложение, загрузка обрывалась,
 * и фото закрытия не доходили (фидбек Дани 21.11.2026).
 */
async function uploadAndNotifyShiftPhoto(role: StaffRole, kind: "open" | "close", blob: Blob, staffName: string, index = 0): Promise<boolean> {
  if (!isSupabaseConfigured || !supabase) return true;
  const shiftId = shiftStore.get().id;
  const path = `${shiftId}/${role}-${kind}-${Date.now()}-${index}.jpg`;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, 1500 * attempt));
    const up = await supabase.storage.from("shift-photos").upload(path, blob, { contentType: "image/jpeg", upsert: true });
    if (up.error) {
      logSyncError("uploadShiftPhoto", up.error);
      continue;
    }
    const ins = await supabase.from("shift_photo_uploads").insert({ shift_id: shiftId, kind, role, storage_path: path, staff_name: staffName });
    if (ins.error) {
      logSyncError("shiftPhotoUpload:insert", ins.error);
      continue;
    }
    return true;
  }
  return false;
}

function toBlobList(b?: Blob | Blob[]): Blob[] {
  return b ? (Array.isArray(b) ? b : [b]) : [];
}

function roleChecklists(shift: Shift, role: StaffRole): RoleChecklists {
  return role === "bar" ? shift.bar : shift.hookah;
}

export function toggleOpenChecklistItem(role: StaffRole, itemId: string) {
  shiftStore.update((shift) => ({
    ...shift,
    [role]: {
      ...roleChecklists(shift, role),
      openChecklist: roleChecklists(shift, role).openChecklist.map((i) =>
        i.id === itemId ? { ...i, done: !i.done } : i,
      ),
    },
  }));
  syncChecklist(role, "open", roleChecklists(shiftStore.get(), role).openChecklist);
}

export function toggleCloseChecklistItem(role: StaffRole, itemId: string) {
  shiftStore.update((shift) => ({
    ...shift,
    [role]: {
      ...roleChecklists(shift, role),
      closeChecklist: roleChecklists(shift, role).closeChecklist.map((i) =>
        i.id === itemId ? { ...i, done: !i.done } : i,
      ),
    },
  }));
  syncChecklist(role, "close", roleChecklists(shiftStore.get(), role).closeChecklist);
}

/**
 * Открывает смену заведения на кнопку (см. openVenueShiftIfNeeded), помечает,
 * что эту роль на смене занял текущий сотрудник (для истории/будущей
 * сверки), и отправляет фото открытия руководителю в Telegram. Чек-лист уже
 * сохранён поштучно через toggleOpenChecklistItem. Принимает роль (бар/
 * кальяны), т.к. у каждой роли свой чек-лист и своё фото.
 */
export async function openShift(role: StaffRole, openedBy: string, photoBlobs?: Blob | Blob[]): Promise<boolean> {
  // Галочки, отмеченные до открытия, сохраняем: создание смены дня сбрасывает чек-листы.
  const ticked = roleChecklists(shiftStore.get(), role).openChecklist;
  if ((await openVenueShiftIfNeeded()) === null) return false;
  shiftStore.update((s) => ({ ...s, [role]: { ...roleChecklists(s, role), openChecklist: ticked } }));
  // Сначала фото (дожидаемся), потом отметка зоны — чтобы зона не открылась без фото.
  const results = await Promise.all(toBlobList(photoBlobs).map((b, i) => uploadAndNotifyShiftPhoto(role, "open", b, openedBy, i)));
  if (results.some((ok) => !ok)) return false;
  const at = new Date().toISOString();
  // Каждая зона (бар/кальяны) открывается отдельно и своим сотрудником.
  // Сначала база (с подтверждением), потом экран — чтобы не было «открыто» только у себя.
  if (!(await syncRoleClaim(role, "open", at))) return false;
  shiftStore.update((s) => ({ ...s, [role]: { ...s[role], rowId: s.id, openedById: getStaffProfile().id, openedBy, openedAt: at, closedBy: undefined, closedAt: undefined } }));
  // Отмеченный чек-лист — в запись смены (для журнала смен у руководителя).
  if (isSupabaseConfigured && supabase) {
    const { error } = await supabase.from("shifts").update({ [roleChecklistColumn(role, "open")]: ticked }).eq("id", shiftStore.get().id);
    if (error) logSyncError("openShift:checklist", error);
  }
  // Штраф за опоздание теперь считается по фото прихода (recordArrival), не по открытию зоны.
  return true;
}

/**
 * Закрывает свою зону. Смена заведения в целом закрывается только когда
 * закрыты все открытые зоны — иначе первый закрывшийся "выключал" смену
 * второму сотруднику посреди работы.
 */
export async function closeShift(role: StaffRole, closedBy: string, handoverNote?: string, photoBlobs?: Blob | Blob[]): Promise<boolean> {
  // Свежее состояние: напарник мог закрыть свою зону с другого телефона, а до нас
  // ещё не дошло — иначе решим, что его зона открыта, и смена в зале не закроется.
  if (isSupabaseConfigured && supabase) await loadShift();
  // Сначала фото (дожидаемся), потом закрытие зоны.
  const results = await Promise.all(toBlobList(photoBlobs).map((b, i) => uploadAndNotifyShiftPhoto(role, "close", b, closedBy, i)));
  if (results.some((ok) => !ok)) return false;
  const closedAt = new Date().toISOString();
  const otherRole: StaffRole = role === "bar" ? "hookah" : "bar";
  const before = shiftStore.get();
  const otherStillOpen = !!before[otherRole].openedAt && !before[otherRole].closedAt;
  if (!(await syncRoleClaim(role, "close", closedAt))) return false;
  if (isSupabaseConfigured && supabase) {
    const rowId = before[role].rowId || before.id;
    const { error } = await supabase.from("shifts").update({ [roleChecklistColumn(role, "close")]: before[role].closeChecklist }).eq("id", rowId);
    if (error) logSyncError("closeShift:checklist", error);
  }

  shiftStore.update((shift) => ({
    ...shift,
    ...(otherStillOpen ? {} : { status: "closed" as const, closedBy, closedAt }),
    [role]: { ...shift[role], closedBy, closedAt },
    handoverNote: handoverNote ?? shift.handoverNote,
  }));
  if (!otherStillOpen) closeVenueShift(closedBy, closedAt, handoverNote);
  else if (handoverNote && isSupabaseConfigured && supabase) {
    supabase.from("shifts").update({ handover_note: handoverNote }).eq("id", before.id).then(({ error }) => error && logSyncError("closeShift:note", error));
  }
  return true;
}

export function isChecklistComplete(items: ChecklistItem[]): boolean {
  return items.length > 0 && items.every((i) => i.done);
}

// --- Поломки и задачи ---

export function listProblems(): Problem[] {
  return [...problemsStore.get()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export function reportProblem(input: { category: ProblemCategory; description: string; reportedBy: string }) {
  const problem: Problem = { id: uid(), ...input, createdAt: new Date().toISOString(), status: "open" };
  problemsStore.update((problems) => [problem, ...problems]);
  if (isSupabaseConfigured && supabase) {
    supabase
      .from("problems")
      .insert({
        id: problem.id,
        category: problem.category,
        description: problem.description,
        reported_by: getStaffProfile().id,
        status: problem.status,
        created_at: problem.createdAt,
      })
      .then(({ error }) => error && logSyncError("reportProblem", error));
  }
}

export function resolveProblem(id: string) {
  const resolvedAt = new Date().toISOString();
  problemsStore.update((problems) => problems.map((p) => (p.id === id ? { ...p, status: "done" as const } : p)));
  if (isSupabaseConfigured && supabase) {
    supabase
      .from("problems")
      .update({ status: "done", resolved_at: resolvedAt })
      .eq("id", id)
      .then(({ error }) => error && logSyncError("resolveProblem", error));
  }
}

export function daysOpen(createdAt: string): number {
  return Math.floor((Date.now() - new Date(createdAt).getTime()) / 86400000);
}

export function listTasks(): Task[] {
  return tasksStore.get();
}

// --- Генеральная уборка: чек-листы по ролям внутри базы знаний ---
//
// Графики по ролям (CLEANING_*_WEEKS) живут в data/seed.ts — тот же массив,
// из которого раньше собирался статичный текст статьи "Генеральная уборка"
// (k12); теперь статья рендерит их интерактивно (см.
// screens/employee/CleaningChecklist.tsx) — чекбокс на каждый пункт
// сегодняшнего дня, выполнение сохраняется в cleaning_log (кто и когда).
// Привязки графика к конкретной календарной дате нам не давали, поэтому
// неделя ротации считается по номеру недели года (ISO) по модулю 4 — если
// это не совпадает с реальным графиком на стене, скажи, с какой календарной
// недели реально начинается "Неделя 1", и я поправлю привязку.
// Пока нет привязки роли к сотруднику через График — сотрудник выбирает сам,
// за что отвечает в эту смену (бар или кальяны), и это запоминается на
// устройстве (см. screens/staff/Shift.tsx). Та же роль используется, чтобы
// в базе знаний сразу показать "свой" чек-лист генеральной уборки (см.
// screens/employee/CleaningChecklist.tsx) без похода в меню ролей. Когда
// появится распределение ролей в Графике — заменить на значение оттуда.
const STAFF_ROLE_STORAGE_KEY = "roofLounge.staffRole";

export function getCurrentStaffRole(): StaffRole {
  const stored = localStorage.getItem(STAFF_ROLE_STORAGE_KEY);
  return stored === "bar" || stored === "hookah" ? stored : "bar";
}

export function setCurrentStaffRole(role: StaffRole) {
  localStorage.setItem(STAFF_ROLE_STORAGE_KEY, role);
}

export const CLEANING_ROLE_WEEKS: Record<string, WeekBlock[]> = {
  "Бар": CLEANING_BAR_WEEKS,
  "Кухня": CLEANING_KITCHEN_WEEKS,
  "Уборщица": CLEANING_UBORSHITSA_WEEKS,
  "Кальянный мастер": CLEANING_KM_WEEKS,
};

// StaffRole ("bar"/"hookah", см. localStorage "roofLounge.staffRole" —
// см. getCurrentStaffRole ниже) -> какая роль в графике уборки ему
// соответствует, чтобы сразу показать "свой" чек-лист без выбора из меню.
// Кухня/Уборщица пока не отдельные StaffRole в приложении — для них меню
// ролей остаётся как есть.
export const STAFF_ROLE_TO_CLEANING_ROLE: Record<StaffRole, string> = {
  bar: "Бар",
  hookah: "Кальянный мастер",
};

const WEEKDAY_NAMES = [
  "Воскресенье",
  "Понедельник",
  "Вторник",
  "Среда",
  "Четверг",
  "Пятница",
  "Суббота",
];

function isoWeekNumber(date: Date): number {
  const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  const dayNum = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  return Math.ceil(((d.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
}

function dayOfYear(date: Date): number {
  const start = new Date(date.getFullYear(), 0, 0);
  return Math.floor((date.getTime() - start.getTime()) / 86400000);
}

/** Номер недели ротации (1..4) и подпись на сегодня, для заголовка чек-листа. */
export function cleaningRotationWeek(now: Date = new Date()): { index: number; label: string } {
  const index = (isoWeekNumber(now) - 1) % 4;
  return { index, label: `Неделя ${index + 1}` };
}

export interface TodayCleaningTask {
  task: string;
  note: string; // "сегодня" / "каждый день" / "через день"
}

/** Задачи генеральной уборки на сегодня для одной роли (Бар/Кухня/Уборщица/Кальянный мастер). */
/**
 * «Сегодня» для тех. задач — по бизнес-дню (рабочий интервал заведения), а не по
 * календарю: после полуночи смена ещё идёт, и задачи остаются вчерашними до начала
 * нового бизнес-дня (по умолчанию 11:00).
 */
export function getTodayCleaningTasksForRole(role: string, nowArg?: Date): TodayCleaningTask[] {
  const now = nowArg ?? (() => {
    const [y, m, d] = businessDateIso().split("-").map(Number);
    return new Date(y, m - 1, d, 12, 0, 0);
  })();
  const weeks = CLEANING_ROLE_WEEKS[role];
  if (!weeks) return [];
  const { index: weekIndex } = cleaningRotationWeek(now);
  const week = weeks[weekIndex];
  if (!week) return [];
  const todayName = WEEKDAY_NAMES[now.getDay()];
  const evenDay = dayOfYear(now) % 2 === 0;

  const result: TodayCleaningTask[] = [];
  for (const [day, task] of week.tasks) {
    if (day === todayName) result.push({ task, note: "сегодня" });
    else if (day === "Каждый день") result.push({ task, note: "каждый день" });
    else if (day === "Каждый второй день" && evenDay) result.push({ task, note: "через день" });
    else if (day === "Каждый четвёртый день" && dayOfYear(now) % 4 === 0) result.push({ task, note: "раз в 4 дня" });
  }
  return result;
}

// --- Открытие смены без чек-листа (кухня, клининг) ---

/** Бизнес-дата: до начала бизнес-дня (по умолчанию 11:00) ещё идёт вчерашняя смена. */
export function businessDateIso(now: Date = new Date()): string {
  const d = new Date(now.getTime() - venueSettingsStore.get().businessDayStartHour * 3600_000);
  return localDateIso(d);
}

/** Когда сотрудник сегодня открыл смену (ISO) или undefined. */
export async function fetchMyArrivalToday(): Promise<string | undefined> {
  if (!isSupabaseConfigured || !supabase) return undefined;
  const { data, error } = await supabase
    .from("staff_arrivals")
    .select("opened_at")
    .eq("staff_id", getStaffProfile().id)
    .eq("date", businessDateIso())
    .maybeSingle();
  if (error) {
    logSyncError("fetchMyArrivalToday", error);
    return undefined;
  }
  return (data?.opened_at as string | undefined) ?? undefined;
}

/** Кнопка "Открыть смену" у кухни/клининга: фиксируем приход и шлём фото в чат открытия. */
/**
 * Отметка прихода «Я на месте». Сначала фото (с повторами), потом запись прихода —
 * раньше приход записывался, даже если фото не ушло, и в чате его не было (01.12.2026).
 */
export async function recordArrival(role: WorkRole, photoBlob: Blob): Promise<{ ok: boolean; openedAt: string }> {
  const me = getStaffProfile();
  const openedAt = new Date().toISOString();
  if (!isSupabaseConfigured || !supabase) return { ok: true, openedAt };
  const date = businessDateIso();
  // Уже отмечался сегодня — берём первое время, фото повторно не шлём.
  const { data: existing } = await supabase.from("staff_arrivals").select("opened_at").eq("staff_id", me.id).eq("date", date).maybeSingle();
  if (existing?.opened_at) return { ok: true, openedAt: existing.opened_at };
  const path = `arrivals/${me.id}-${Date.now()}.jpg`;
  let photoOk = false;
  for (let attempt = 0; attempt < 3 && !photoOk; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, 1500 * attempt));
    const up = await supabase.storage.from("shift-photos").upload(path, photoBlob, { contentType: "image/jpeg", upsert: true });
    if (up.error) {
      logSyncError("recordArrival:upload", up.error);
      continue;
    }
    const ins = await supabase.from("shift_photo_uploads").insert({ shift_id: shiftStore.get().id, kind: "open", role, storage_path: path, staff_name: me.name });
    if (ins.error) {
      logSyncError("recordArrival:photo", ins.error);
      continue;
    }
    photoOk = true;
  }
  if (!photoOk) return { ok: false, openedAt };
  const { error } = await supabase.from("staff_arrivals").upsert({ staff_id: me.id, role, date, opened_at: openedAt }, { onConflict: "staff_id,date", ignoreDuplicates: true });
  if (error) {
    logSyncError("recordArrival", error);
    return { ok: false, openedAt };
  }
  void proposeLateFine(role, new Date(openedAt));
  return { ok: true, openedAt };
}

/** Если сотрудник пришёл позже допустимого — создаём предложение штрафа (раз в бизнес-день); применяет или отклоняет руководитель. */
/**
 * Предложение штрафа за опоздание. Первое опоздание за двухнедельный табель —
 * предупреждение (0 ₽), со второго — штраф по сетке (редакция 22.11.2026).
 */
async function proposeLateFine(role: WorkRole, arrivedAt: Date) {
  const date = businessDateIso(arrivedAt);
  const fine = computeLateFine(role, arrivedAt, shiftTimesFor(role, date).start);
  if (!fine || !isSupabaseConfigured || !supabase) return;
  const staffId = getStaffProfile().id;
  const period = getPayrollPeriodForDate(date);
  const { data: earlier } = await supabase
    .from("late_proposals")
    .select("id")
    .eq("staff_id", staffId)
    .eq("kind", "late")
    .gte("date", period.start)
    .lt("date", date)
    // Предупреждение (0 ₽) считается, даже если его «отклонили» — иначе каждое следующее
    // опоздание снова шло предупреждением (Саша, 12/17/24.12.2026). Отклонённый штраф — не считается.
    .or("status.neq.dismissed,amount.eq.0")
    .limit(1);
  const first = !earlier?.length;
  const { error } = await supabase.from("late_proposals").upsert(
    {
      staff_id: staffId,
      date,
      kind: "late",
      role,
      arrived_at: arrivedAt.toISOString(),
      amount: first ? 0 : fine.amount,
      reason: first ? `Предупреждение (первое опоздание за табель, по сетке было бы ${fine.amount} ₽). ${fine.reason}` : fine.reason,
    },
    { onConflict: "staff_id,date,kind", ignoreDuplicates: true },
  );
  if (error) logSyncError("proposeLateFine", error);
}

export function listPendingLateProposals(): LateProposal[] {
  return lateProposalsStore.get().filter((p) => p.status === "pending");
}

/** Руководитель применяет предложение (создаётся штраф) или отклоняет его. */
export function resolveLateProposal(id: string, apply: boolean) {
  const p = lateProposalsStore.get().find((x) => x.id === id);
  if (!p) return;
  const status = apply ? "applied" : "dismissed";
  // Предупреждение (0 ₽) — только отмечаем, штраф не создаём.
  if (apply && p.amount > 0) addAdjustment("fine", p.amount, p.reason, p.staffId, p.date);
  lateProposalsStore.update((list) => list.map((x) => (x.id === id ? { ...x, status } : x)));
  if (isSupabaseConfigured && supabase) {
    supabase
      .from("late_proposals")
      .update({ status })
      .eq("id", id)
      .then(({ error }) => error && logSyncError("resolveLateProposal", error));
  }
}

/** Фото выполнения тех. задачи: уходит руководителю в Telegram (как фото смены). */
export async function sendTechPhotos(role: WorkRole, task: string, photoBlobs: Blob[]): Promise<boolean> {
  if (!isSupabaseConfigured || !supabase) return true;
  const me = getStaffProfile();
  let ok = true;
  for (let i = 0; i < photoBlobs.length; i++) {
    const path = `tech/${me.id}-${Date.now()}-${i}.jpg`;
    const up = await supabase.storage.from("shift-photos").upload(path, photoBlobs[i], { contentType: "image/jpeg" });
    if (up.error) {
      logSyncError("sendTechPhotos:upload", up.error);
      ok = false;
      continue;
    }
    const ins = await supabase
      .from("shift_photo_uploads")
      .insert({ shift_id: shiftStore.get().id, kind: "tech", role, storage_path: path, staff_name: me.name, caption: task });
    if (ins.error) {
      logSyncError("sendTechPhotos:insert", ins.error);
      ok = false;
    }
  }
  return ok;
}

export interface TodayArrival {
  role: WorkRole;
  staffId?: string;
  staffName?: string;
  openedAt: string;
  closedAt?: string;
}

/** Кто из ролей без чек-листов (официант/кухня/клининг) сегодня открыл смену. */
export async function fetchTodayArrivals(): Promise<TodayArrival[]> {
  if (!isSupabaseConfigured || !supabase) return [];
  const { data, error } = await supabase
    .from("staff_arrivals")
    .select("role, staff_id, opened_at, closed_at, staff:staff_id(name)")
    .eq("date", businessDateIso());
  if (error) {
    logSyncError("fetchTodayArrivals", error);
    return [];
  }
  return (data ?? []).map((r: any) => ({
    role: r.role as WorkRole,
    staffId: r.staff_id ?? undefined,
    staffName: (Array.isArray(r.staff) ? r.staff[0]?.name : r.staff?.name) ?? undefined,
    openedAt: r.opened_at,
    closedAt: r.closed_at ?? undefined,
  }));
}

/** Закрытие смены у ролей без чек-листа (официант): отметка времени + фото. */
export async function recordDeparture(role: WorkRole, photoBlob: Blob): Promise<{ ok: boolean; closedAt: string }> {
  const me = getStaffProfile();
  const closedAt = new Date().toISOString();
  if (!isSupabaseConfigured || !supabase) return { ok: true, closedAt };
  const { error } = await supabase
    .from("staff_arrivals")
    .update({ closed_at: closedAt })
    .eq("staff_id", me.id)
    .eq("date", businessDateIso());
  if (error) {
    logSyncError("recordDeparture", error);
    return { ok: false, closedAt };
  }
  const path = `arrivals/${me.id}-close-${Date.now()}.jpg`;
  const up = await supabase.storage.from("shift-photos").upload(path, photoBlob, { contentType: "image/jpeg" });
  if (up.error) {
    logSyncError("recordDeparture:upload", up.error);
    return { ok: true, closedAt };
  }
  const ins = await supabase
    .from("shift_photo_uploads")
    .insert({ shift_id: shiftStore.get().id, kind: "close", role, storage_path: path, staff_name: me.name });
  if (ins.error) logSyncError("recordDeparture:photo", ins.error);
  return { ok: true, closedAt };
}

/** Открыта ли и закрыта ли смена у роли без чек-листа сегодня. */
export async function fetchMyShiftTimesToday(): Promise<{ openedAt?: string; closedAt?: string }> {
  if (!isSupabaseConfigured || !supabase) return {};
  const { data } = await supabase
    .from("staff_arrivals")
    .select("opened_at, closed_at")
    .eq("staff_id", getStaffProfile().id)
    .eq("date", businessDateIso())
    .maybeSingle();
  return { openedAt: data?.opened_at ?? undefined, closedAt: data?.closed_at ?? undefined };
}

// --- Технические задачи (ротация из CLEANING_*_WEEKS) ---
//
// В чек-листах открытия/закрытия тех. задач больше нет: после открытия зоны
// сотрудник видит свою задачу на сегодня (только текст, без статуса), а
// отметки о выполнении ставит руководство (экран "Тех. задачи", пишет в
// cleaning_log — см. setTechTaskDone).

export const TECH_ROLES: { key: string; workRole: WorkRole; label: string }[] = [
  { key: "Бар", workRole: "bar", label: "Бар" },
  { key: "Кальянный мастер", workRole: "hookah", label: "Кальян" },
  { key: "Кухня", workRole: "kitchen", label: "Кухня" },
  { key: "Уборщица", workRole: "cleaning", label: "Клининг" },
];

export function techRoleKeyForWorkRole(role: WorkRole): string | undefined {
  return TECH_ROLES.find((r) => r.workRole === role)?.key;
}


export function localDateIso(now: Date = new Date()): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

/** Отметки руководства за выбранную дату: ключ "роль::задача" -> момент отметки. */
export const techLogStore = new Store<{ date: string; marks: Record<string, string> }>({ date: "", marks: {} });

export async function loadTechLog(dateIso: string) {
  if (!isSupabaseConfigured || !supabase) return;
  const { data, error } = await supabase.from("cleaning_log").select("role, task, done_at").eq("log_date", dateIso);
  if (error) return logSyncError("loadTechLog", error);
  const marks: Record<string, string> = {};
  for (const r of data ?? []) marks[cleaningLogKey(r.role as string, r.task as string)] = r.done_at as string;
  techLogStore.set({ date: dateIso, marks });
}

export function techTaskMark(dateIso: string, roleKey: string, task: string): string | undefined {
  const cur = techLogStore.get();
  return cur.date === dateIso ? cur.marks[cleaningLogKey(roleKey, task)] : undefined;
}

export async function setTechTaskDone(dateIso: string, roleKey: string, task: string, done: boolean) {
  const key = cleaningLogKey(roleKey, task);
  const now = new Date().toISOString();
  techLogStore.update((cur) => {
    const marks = { ...(cur.date === dateIso ? cur.marks : {}) };
    if (done) marks[key] = now;
    else delete marks[key];
    return { date: dateIso, marks };
  });
  if (!isSupabaseConfigured || !supabase) return;
  if (done) {
    const { error } = await supabase
      .from("cleaning_log")
      .upsert({ role: roleKey, task, log_date: dateIso, done_by: getStaffProfile().id, done_at: now }, { onConflict: "role,task,log_date" });
    if (error) logSyncError("setTechTaskDone", error);
  } else {
    const { error } = await supabase.from("cleaning_log").delete().eq("role", roleKey).eq("task", task).eq("log_date", dateIso);
    if (error) logSyncError("setTechTaskDone", error);
  }
}

// --- Лог выполнения генеральной уборки (supabase/migrations/0011_cleaning_log.sql) ---

function cleaningLogKey(role: string, task: string): string {
  return `${role}::${task}`;
}

function todayDateStr(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

/** ключ "роль::задача" -> ISO-момент отметки сегодня (undefined — ещё не отмечено). */
export const cleaningLogStore = new Store<Record<string, string>>({});

async function loadTodayCleaningLog() {
  if (!isSupabaseConfigured || !supabase) return;
  const { data, error } = await supabase
    .from("cleaning_log")
    .select("role, task, done_at")
    .eq("log_date", todayDateStr());
  if (error) return logSyncError("loadTodayCleaningLog", error);
  const map: Record<string, string> = {};
  for (const r of data ?? []) map[cleaningLogKey(r.role as string, r.task as string)] = r.done_at as string;
  cleaningLogStore.set(map);
}

export function isCleaningTaskDone(role: string, task: string): string | undefined {
  return cleaningLogStore.get()[cleaningLogKey(role, task)];
}

/** Отмечает/снимает отметку о выполнении пункта уборки на сегодня — чекбокс в базе знаний. */
export async function setCleaningTaskDone(role: string, task: string, done: boolean): Promise<void> {
  const key = cleaningLogKey(role, task);
  const now = new Date().toISOString();
  cleaningLogStore.update((map) => {
    const next = { ...map };
    if (done) next[key] = now;
    else delete next[key];
    return next;
  });
  if (!isSupabaseConfigured || !supabase) return;
  if (done) {
    const { error } = await supabase
      .from("cleaning_log")
      .upsert(
        { role, task, log_date: todayDateStr(), done_by: getStaffProfile().id, done_at: now },
        { onConflict: "role,task,log_date" },
      );
    if (error) logSyncError("setCleaningTaskDone", error);
  } else {
    const { error } = await supabase
      .from("cleaning_log")
      .delete()
      .eq("role", role)
      .eq("task", task)
      .eq("log_date", todayDateStr());
    if (error) logSyncError("setCleaningTaskDone", error);
  }
}

export function setTaskStatus(id: string, status: TaskStatus) {
  tasksStore.update((tasks) => tasks.map((t) => (t.id === id ? { ...t, status, done: status === "done" } : t)));
  if (isSupabaseConfigured && supabase) {
    supabase
      .from("tasks")
      .update({ status, done: status === "done" })
      .eq("id", id)
      .then(({ error }) => error && logSyncError("setTaskStatus", error));
  }
}

export function addTask(input: { title: string; priority: TaskPriority; assigneeId?: string; helperIds?: string[]; dueDate?: string }) {
  const task: Task = {
    id: uid(),
    title: input.title,
    priority: input.priority,
    status: "created",
    assigneeId: input.assigneeId,
    helperIds: input.helperIds ?? [],
    dueDate: input.dueDate,
    createdById: getStaffProfile().id,
    done: false,
  };
  tasksStore.update((tasks) => [task, ...tasks]);
  if (isSupabaseConfigured && supabase) {
    supabase
      .from("tasks")
      .insert({
        id: task.id,
        title: task.title,
        priority: task.priority,
        status: task.status,
        assignee: task.assigneeId ?? null,
        helpers: task.helperIds,
        due_date: task.dueDate ?? null,
        done: false,
        created_by: task.createdById,
      })
      .then(({ error }) => error && logSyncError("addTask", error));
  }
}

// --- Личный кабинет сотрудника ---
//
// Пока работает только на моках: под эти сущности (staff_profile, payroll,
// adjustments, schedule, knowledge_base) ещё нет таблиц в Supabase — это
// следующий шаг, когда определимся с моделью ЗП и структурой базы знаний.

export function getStaffProfile(): StaffProfile {
  return staffProfileStore.get();
}

export function updateStaffProfile(patch: Partial<Omit<StaffProfile, "id">>) {
  staffProfileStore.update((profile) => ({ ...profile, ...patch }));
}

// --- Раздел "Сотрудники" у руководителя ---
//
// Список всех сотрудников (не только текущего вошедшего) + начисления по
// каждому из них. Пока тоже только на моках, как и весь личный кабинет выше.

export function listStaffDirectory(): StaffProfile[] {
  return staffDirectoryStore.get();
}

/**
 * Только действующие сотрудники (не уволенные) — для выбора "кому назначить
 * смену" (график) или "кому начислить штраф/премию" (новая запись). Для
 * истории/отчётов (Зарплата, Штрафы, экспорт, карточка сотрудника)
 * используем listStaffDirectory() — там уволенные тоже должны быть видны.
 */
export function listActiveStaffDirectory(): StaffProfile[] {
  return staffDirectoryStore.get().filter((s) => !s.archived);
}

export function getStaffProfileById(staffId: string): StaffProfile | undefined {
  return staffDirectoryStore.get().find((s) => s.id === staffId);
}

/**
 * Правка карточки сотрудника руководителем (роль на смене, модель ЗП,
 * контакты, фото) — в отличие от updateStaffProfile выше (который правит
 * только самого текущего вошедшего), это для ЛЮБОГО сотрудника из раздела
 * "Сотрудники". Пишем оптимистично в стор и, если настроен Supabase, следом
 * в staff-таблицу.
 */
/**
 * telegramId — отдельно от остальных полей: staff.telegram_id уникален в
 * БД, поэтому его нельзя применять оптимистично (можем показать значение,
 * которое Supabase тут же отклонит как дубликат). Остальные поля
 * обновляем в staffDirectoryStore сразу, telegramId — только после
 * успешного ответа. Возвращаем промис с { error: "duplicate_telegram_id" }
 * на случай конфликта уникальности (23505) — экран редактирования
 * сотрудника (StaffDetail.tsx) показывает это как понятную ошибку, а не
 * молча проваливается (см. запрос Никиты 09.11.2026 про привязку
 * существующего сотрудника к его Telegram ID, чтобы не плодить дубли при
 * приглашении в рабочий чат).
 */
export function updateStaffProfileById(
  staffId: string,
  patch: Partial<Pick<StaffProfile, "name" | "phone" | "email" | "role" | "position" | "salaryModel" | "photoUrl" | "telegramId">>,
): Promise<{ error?: "duplicate_telegram_id" | "unknown" } | void> {
  const { telegramId, ...rest } = patch;
  if (Object.keys(rest).length > 0) {
    staffDirectoryStore.update((list) => list.map((s) => (s.id === staffId ? { ...s, ...rest } : s)));
  }
  if (!isSupabaseConfigured || !supabase) return Promise.resolve();
  const row: Record<string, unknown> = {};
  if (rest.name !== undefined) row.name = rest.name;
  if (rest.phone !== undefined) row.phone = rest.phone;
  if (rest.email !== undefined) row.email = rest.email;
  if (rest.role !== undefined) row.work_role = rest.role;
  if (rest.position !== undefined) row.position = rest.position || null;
  if (rest.salaryModel !== undefined) row.salary_model = rest.salaryModel;
  if (rest.photoUrl !== undefined) row.photo_url = rest.photoUrl;
  if (telegramId !== undefined) row.telegram_id = telegramId;
  return Promise.resolve(
    supabase
      .from("staff")
      .update(row)
      .eq("id", staffId)
      .then(({ error }) => {
        if (error) {
          logSyncError("updateStaffProfileById", error);
          const code: "duplicate_telegram_id" | "unknown" = error.code === "23505" ? "duplicate_telegram_id" : "unknown";
          return { error: code };
        }
        if (telegramId !== undefined) {
          staffDirectoryStore.update((list) => list.map((s) => (s.id === staffId ? { ...s, telegramId } : s)));
        }
      }),
  );
}

/** Уменьшает фото до 800px по длинной стороне и сжимает в JPEG — сырые снимки с телефона по 5–10 МБ не загружались. */
async function resizeImageToJpeg(file: Blob, maxSide = 800): Promise<Blob> {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("Не удалось прочитать изображение"));
      el.src = url;
    });
    const scale = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
    canvas.getContext("2d")!.drawImage(img, 0, 0, canvas.width, canvas.height);
    return await new Promise<Blob>((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("Не удалось сжать фото"))), "image/jpeg", 0.85));
  } finally {
    URL.revokeObjectURL(url);
  }
}

/**
 * Фото сотрудника — постоянное, публичный бакет staff-photos (см.
 * 0012_salary_screen.sql), не путать с эфемерными фото смен. Возвращает
 * текст ошибки (или null при успехе), чтобы экран мог его показать.
 */
export async function uploadStaffPhoto(staffId: string, file: Blob): Promise<string | null> {
  try {
    const blob = await resizeImageToJpeg(file);
    if (!isSupabaseConfigured || !supabase) {
      const local = URL.createObjectURL(blob);
      await updateStaffProfileById(staffId, { photoUrl: local });
      if (staffId === getStaffProfile().id) staffProfileStore.update((p) => ({ ...p, photoUrl: local }));
      return null;
    }
    const path = `${staffId}/${Date.now()}.jpg`;
    const { error } = await supabase.storage.from("staff-photos").upload(path, blob, { contentType: "image/jpeg", upsert: true });
    if (error) {
      logSyncError("uploadStaffPhoto", error);
      return `Не удалось загрузить фото: ${error.message}`;
    }
    const { data } = supabase.storage.from("staff-photos").getPublicUrl(path);
    const res = await updateStaffProfileById(staffId, { photoUrl: data.publicUrl });
    if (res && res.error) return "Фото загружено, но не сохранилось в карточке — попробуйте ещё раз";
    if (staffId === getStaffProfile().id) staffProfileStore.update((p) => ({ ...p, photoUrl: data.publicUrl }));
    return null;
  } catch (err) {
    logSyncError("uploadStaffPhoto", err);
    return "Не удалось обработать фото — попробуйте другое";
  }
}

/**
 * "Удалить сотрудника" в разделе "Сотрудники" — на самом деле мягкая
 * архивация (staff.archived=true), а не DROP строки: shift_payroll /
 * adjustments / payouts ссылаются на staff.id, и жёсткое удаление стёрло бы
 * всю его историю начислений. Бот слушает этот переход через Supabase
 * Realtime (watchStaffArchived в apps/bot/src/notify.ts) и сам выводит
 * сотрудника из рабочего чата; ПИН на терминале Quick Resto бот снять не
 * может — это остаётся ручным шагом для руководителя.
 */
export function archiveStaff(staffId: string) {
  staffDirectoryStore.update((list) => list.filter((s) => s.id !== staffId));
  if (!isSupabaseConfigured || !supabase) return;
  supabase
    .from("staff")
    .update({ archived: true, archived_at: new Date().toISOString() })
    .eq("id", staffId)
    .then(({ error }) => {
      if (error) logSyncError("archiveStaff", error);
    });
}

// --- Приглашение сотрудника (кнопка "Пригласить" в разделе "Сотрудники") ---

export function listStaffInvites(): StaffInvite[] {
  return staffInvitesStore.get();
}

// --- Пересчёт ЗП за дату (кнопка в "Руководитель" → "График", см. 0013_payroll_recalc.sql) ---

export function listPayrollRecalcRequests(): PayrollRecalcRequest[] {
  return payrollRecalcRequestsStore.get();
}

export function latestPayrollRecalcRequestForDate(dateIso: string): PayrollRecalcRequest | undefined {
  return payrollRecalcRequestsStore.get().find((r) => r.date === dateIso);
}

/**
 * Пишет запрос на пересчёт — миниапп не может сам дёрнуть Quick Resto
 * (credentials только у бота), поэтому просит бота через ту же схему, что
 * staff_invites: insert → бот слушает через Realtime (watchPayrollRecalcRequests
 * в apps/bot/src/notify.ts) → сам вызывает manuallyAccrueDate и проставляет
 * статус обратно.
 */
export function requestPayrollRecalc(dateIso: string) {
  if (!isSupabaseConfigured || !supabase) return;
  supabase
    .from("payroll_recalc_requests")
    .insert({ date: dateIso })
    .then(async ({ error }) => {
      if (error) return logSyncError("requestPayrollRecalc", error);
      await loadPayrollRecalcRequests();
      // Realtime-обновление статуса в Telegram WebView иногда не доходит — статус
      // «считаю…» зависал, хотя бот уже ответил «Начислено». Опрашиваем сами,
      // пока бот не закончит (до 2 минут), и подтягиваем свежие начисления.
      for (let i = 0; i < 40; i++) {
        await new Promise((r) => setTimeout(r, 3000));
        await loadPayrollRecalcRequests();
        const req = latestPayrollRecalcRequestForDate(dateIso);
        if (req && req.status !== "pending") {
          await loadShiftPayroll();
          break;
        }
      }
    });
}

/** Удаляет запись приглашения (например, неудавшуюся) — это журнал результата, не аудит. */
export function deleteStaffInvite(id: string) {
  staffInvitesStore.update((list) => list.filter((i) => i.id !== id));
  if (!isSupabaseConfigured || !supabase) return;
  supabase
    .from("staff_invites")
    .delete()
    .eq("id", id)
    .then(({ error }) => error && logSyncError("deleteStaffInvite", error));
}

export function createStaffInvite(input: { fullName: string; phone?: string; telegramId?: string }) {
  if (!isSupabaseConfigured || !supabase) return;
  supabase
    .from("staff_invites")
    .insert({ full_name: input.fullName, phone: input.phone || null, telegram_id: input.telegramId || null })
    .then(({ error }) => {
      if (error) return logSyncError("createStaffInvite", error);
      loadStaffInvites();
    });
}

// --- Фиксированные начисления (см. 0012_salary_screen.sql) ---

export function listFixedAccrualsForStaff(staffId: string): FixedAccrual[] {
  return fixedAccrualsStore.get().filter((f) => f.staffId === staffId);
}

export function formatFixedAccrualCadence(cadence: FixedAccrualCadence): string {
  if (cadence === "weekly") return "раз в неделю";
  if (cadence === "monthly") return "раз в месяц";
  return "раз в 2 недели";
}

export function createFixedAccrual(staffId: string, amount: number, cadence: FixedAccrualCadence, label?: string) {
  if (!isSupabaseConfigured || !supabase) return;
  supabase
    .from("fixed_accruals")
    .insert({ staff_id: staffId, amount, cadence, label: label || null })
    .then(({ error }) => {
      if (error) return logSyncError("createFixedAccrual", error);
      loadFixedAccruals();
    });
}

export function removeFixedAccrual(id: string) {
  if (!isSupabaseConfigured || !supabase) return;
  supabase
    .from("fixed_accruals")
    .update({ active: false })
    .eq("id", id)
    .then(({ error }) => {
      if (error) return logSyncError("removeFixedAccrual", error);
      loadFixedAccruals();
    });
}

export function yearsOfService(hiredAt: string): { years: number; months: number } {
  const ms = Date.now() - new Date(hiredAt).getTime();
  const totalMonths = Math.max(0, Math.floor(ms / (86400000 * 30.44)));
  return { years: Math.floor(totalMonths / 12), months: totalMonths % 12 };
}

export function formatSalaryModel(profile: StaffProfile): string {
  const { salaryModel } = profile;
  if (salaryModel.type === "fixed") return `Фиксированная ставка: ${salaryModel.value.toLocaleString("ru-RU")} ₽ / смена`;
  if (salaryModel.type === "percent") return `Процент от выручки: ${salaryModel.value}%`;
  return `${salaryModel.base.toLocaleString("ru-RU")} ₽ + ${salaryModel.percent}% от выручки`;
}

export { computeShiftSalary };

export function listShiftPayrollForStaff(staffId: string): ShiftPayrollEntry[] {
  return shiftPayrollStore
    .get()
    .filter((s) => s.staffId === staffId)
    .sort((a, b) => b.date.localeCompare(a.date));
}

/** Личный кабинет сотрудника — всегда про текущего вошедшего (см. ensureCurrentStaff выше). */
export function listShiftPayroll(): ShiftPayrollEntry[] {
  return listShiftPayrollForStaff(getStaffProfile().id);
}

/** Смены сгруппированы по месяцу — выплаты идут не по сменам, а за период. */
export function listShiftPayrollByMonthForStaff(staffId: string): { monthLabel: string; total: number; shifts: ShiftPayrollEntry[] }[] {
  const shifts = listShiftPayrollForStaff(staffId);
  const groups = new Map<string, ShiftPayrollEntry[]>();
  for (const s of shifts) {
    const key = s.date.slice(0, 7); // YYYY-MM
    const list = groups.get(key) ?? [];
    list.push(s);
    groups.set(key, list);
  }
  return Array.from(groups.entries()).map(([key, list]) => ({
    monthLabel: new Date(key + "-01").toLocaleDateString("ru-RU", { month: "long", year: "numeric" }),
    total: list.reduce((sum, s) => sum + s.salary, 0),
    shifts: list,
  }));
}

export function listShiftPayrollByMonth(): { monthLabel: string; total: number; shifts: ShiftPayrollEntry[] }[] {
  return listShiftPayrollByMonthForStaff(getStaffProfile().id);
}

/** Действующие выплаты/авансы (удалённые не учитываются в зарплате). */
export function listPayoutsForStaff(staffId: string): PayoutRecord[] {
  return listAllPayoutsForStaff(staffId).filter((p) => !p.deletedAt);
}

/** Все выплаты/авансы сотрудника, включая удалённые (для истории в карточке). */
export function listAllPayoutsForStaff(staffId: string): PayoutRecord[] {
  return payoutsStore
    .get()
    .filter((p) => p.staffId === staffId)
    .sort((a, b) => b.date.localeCompare(a.date));
}

/** Удалить аванс/выплату с комментарием: запись помечается удалённой, история остаётся. */
export function deletePayout(id: string, reason: string) {
  const deletedAt = new Date().toISOString();
  const deletedByName = getStaffProfile().name;
  payoutsStore.update((list) => list.map((p) => (p.id === id ? { ...p, deletedAt, deletedByName, deleteReason: reason } : p)));
  if (isSupabaseConfigured && supabase) {
    supabase
      .from("payouts")
      .update({ deleted_at: deletedAt, deleted_by_name: deletedByName, delete_reason: reason })
      .eq("id", id)
      .then(({ error }) => error && logSyncError("deletePayout", error));
  }
}

/**
 * Записать фактическую выплату — раньше таблица payouts только читалась
 * (listPayoutsForStaff/"Выплачено"/"К выплате"), создать запись было
 * негде, "Остаток к выплате" не мог никогда уменьшиться (см. запрос
 * Никиты 11.11.2026: "у нас вроде не реализована функция выплат").
 * Кнопка "Отметить выплаченным" у карточки периода (PayrollPeriods.tsx,
 * только в кабинете руководителя) вызывает это с суммой "К выплате" этого
 * периода по умолчанию — можно поправить вручную, если выплатили не всё.
 */
export function addPayout(staffId: string, amount: number, dateIso?: string, note?: string, kind: "salary" | "advance" | "carry" = "salary", fromCash = false, periodStart?: string) {
  const date = dateIso || new Date().toISOString().slice(0, 10);
  const entry: PayoutRecord = { id: uid(), staffId, date, amount, note: note || undefined, kind, ...(fromCash ? { fromCash: true } : {}), ...(periodStart ? { periodStart } : {}) };
  payoutsStore.update((list) => [entry, ...list]);
  if (isSupabaseConfigured && supabase) {
    supabase
      .from("payouts")
      .insert({ id: entry.id, staff_id: staffId, date, amount, note: note || null, kind, ...(fromCash ? { from_cash: true } : {}), ...(periodStart ? { period_start: periodStart } : {}) })
      .then(({ error }) => error && logSyncError("addPayout", error));
  }
}

export function listPayouts(): PayoutRecord[] {
  return listPayoutsForStaff(getStaffProfile().id);
}

// Штрафы/премии не привязаны к ролям — не считаются по "своему" отфильтрованному
// начислению. listAdjustmentsForStaff исключает мягко удалённые (см.
// deleteAdjustment) — они не должны влиять на расчёт ЗП, только оставаться
// видны для аудита через listAllAdjustments.
export function listAdjustmentsForStaff(staffId: string): Adjustment[] {
  return adjustmentsStore
    .get()
    .filter((a) => a.staffId === staffId && !a.deletedAt)
    .sort((a, b) => b.date.localeCompare(a.date));
}

export function listAdjustments(): Adjustment[] {
  return listAdjustmentsForStaff(getStaffProfile().id);
}

/**
 * Все штрафы/премии по ВСЕМ сотрудникам (включая мягко удалённые — для
 * аудита, см. deleteAdjustment) — экран "Штрафы" у руководителя. Раньше там
 * ошибочно использовался listAdjustments() (= только записи текущего
 * вошедшего аккаунта) — поэтому штрафы, начисленные другим сотрудникам,
 * фактически не было видно в "Штрафы" (см. жалобу Никиты 14.10.2026:
 * "штрафы нужно хранить в штрафах тоже").
 */
export function listAllAdjustments(): Adjustment[] {
  return adjustmentsStore.get().sort((a, b) => b.date.localeCompare(a.date));
}

/**
 * dateIso — необязательная дата события (например, "опоздание 07.11", а
 * заносим штраф только сегодня, 11.11) — раньше всегда бралась "сегодня",
 * без возможности указать прошлую дату (см. запрос Никиты 11.11.2026:
 * "нужно добавить возможность выписать штраф в определённые даты").
 * Формат — "YYYY-MM-DD", как в колонке date (не timestamptz).
 */
export function addAdjustment(type: AdjustmentType, amount: number, reason: string, staffId: string = getStaffProfile().id, dateIso?: string) {
  const date = dateIso || new Date().toISOString().slice(0, 10);
  const entry: Adjustment = { id: uid(), staffId, type, amount, reason, date };
  adjustmentsStore.update((list) => [entry, ...list]);
  if (isSupabaseConfigured && supabase) {
    supabase
      .from("adjustments")
      .insert({
        id: entry.id,
        staff_id: staffId,
        type,
        amount,
        reason,
        date,
      })
      .then(({ error }) => error && logSyncError("addAdjustment", error));
  }
}

/**
 * "Удаление" штрафа/премии — не жёсткий DELETE, а пометка кто и почему
 * отменил запись (см. 0014_soft_delete_adjustments.sql и запрос Никиты
 * 14.10.2026: "у записей должна быть возможность удаления с комментарием и
 * кто удалил запись"). Запись остаётся в списке (Fines.tsx рисует её
 * зачёркнутой), но перестаёт учитываться в ЗП (listAdjustmentsForStaff её
 * отфильтровывает).
 */
export function deleteAdjustment(id: string, reason: string) {
  const deletedAt = new Date().toISOString();
  const deletedByName = getStaffProfile().name;
  adjustmentsStore.update((list) => list.map((a) => (a.id === id ? { ...a, deletedAt, deletedByName, deleteReason: reason } : a)));
  if (!isSupabaseConfigured || !supabase) return;
  supabase
    .from("adjustments")
    .update({ deleted_at: deletedAt, deleted_by: getStaffProfile().id, deleted_by_name: deletedByName, delete_reason: reason })
    .eq("id", id)
    .then(({ error }) => error && logSyncError("deleteAdjustment", error));
}

// --- Расходы заведения (см. 0017_expenses.sql) ---

/**
 * Все расходы (включая мягко удалённые — для аудита, тот же принцип, что
 * у listAllAdjustments выше) — экран "Расходы" у руководителя.
 */
export function listAllExpenses(): Expense[] {
  return expensesStore.get().sort((a, b) => b.date.localeCompare(a.date));
}

/**
 * Только действующие (не удалённые) расходы — для сумм/агрегатов ("Сводка").
 */
export function listActiveExpenses(): Expense[] {
  return expensesStore.get().filter((e) => !e.deletedAt);
}

/**
 * Поставщики, которые уже встречались в расходах — чтобы однажды введённый
 * вручную новый поставщик (которого нет в стартовом списке-подсказке в
 * Expenses.tsx) сам стал подсказкой в следующий раз, без отдельной таблицы
 * "поставщики" (см. запрос Никиты 12.11.2026: "в случае нового поставщика
 * должна быть опция создать" — создание здесь просто означает "записал
 * расход с новым именем", оно само появится в списке дальше).
 */
export function listKnownSuppliers(): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const e of expensesStore.get()) {
    const s = e.supplier?.trim();
    if (s && !seen.has(s.toLowerCase())) {
      seen.add(s.toLowerCase());
      result.push(s);
    }
  }
  return result;
}

/**
 * dateIso — "YYYY-MM-DD" (как в adjustments/payouts — колонка date, не
 * timestamptz), по умолчанию сегодня, но можно указать прошлую дату (та же
 * логика, что addAdjustment).
 */
export function addExpense(
  amount: number,
  category: string,
  supplier: string | undefined,
  department: string | undefined,
  note: string | undefined,
  dateIso?: string,
) {
  const date = dateIso || new Date().toISOString().slice(0, 10);
  const entry: Expense = { id: uid(), amount, category, supplier: supplier || undefined, department: department || undefined, note: note || undefined, date, createdByName: getStaffProfile().name };
  expensesStore.update((list) => [entry, ...list]);
  if (isSupabaseConfigured && supabase) {
    supabase
      .from("expenses")
      .insert({
        id: entry.id,
        amount,
        category,
        supplier: supplier || null,
        department: department || null,
        note: note || null,
        date,
        created_by_staff_id: getStaffProfile().id,
        created_by_name: getStaffProfile().name,
      })
      .then(({ error }) => error && logSyncError("addExpense", error));
  }
}

export function deleteExpense(id: string, reason: string) {
  const deletedAt = new Date().toISOString();
  const deletedByName = getStaffProfile().name;
  expensesStore.update((list) => list.map((e) => (e.id === id ? { ...e, deletedAt, deletedByName, deleteReason: reason } : e)));
  if (!isSupabaseConfigured || !supabase) return;
  supabase
    .from("expenses")
    .update({ deleted_at: deletedAt, deleted_by_name: deletedByName, delete_reason: reason })
    .eq("id", id)
    .then(({ error }) => error && logSyncError("deleteExpense", error));
}

// --- Доходы (см. 0020_expense_department_and_incomes.sql) ---
//
// Та же логика, что у расходов выше — ручной журнал записей с мягким
// удалением, отдельно от автоматической выручки Quick Resto.

export function listAllIncomes(): Income[] {
  return incomesStore.get().sort((a, b) => b.date.localeCompare(a.date));
}

export function listActiveIncomes(): Income[] {
  return incomesStore.get().filter((i) => !i.deletedAt);
}

export function addIncome(amount: number, category: string, note: string | undefined, dateIso?: string) {
  const date = dateIso || new Date().toISOString().slice(0, 10);
  const entry: Income = { id: uid(), amount, category, note: note || undefined, date, createdByName: getStaffProfile().name };
  incomesStore.update((list) => [entry, ...list]);
  if (isSupabaseConfigured && supabase) {
    supabase
      .from("incomes")
      .insert({
        id: entry.id,
        amount,
        category,
        note: note || null,
        date,
        created_by_staff_id: getStaffProfile().id,
        created_by_name: getStaffProfile().name,
      })
      .then(({ error }) => error && logSyncError("addIncome", error));
  }
}

export function deleteIncome(id: string, reason: string) {
  const deletedAt = new Date().toISOString();
  const deletedByName = getStaffProfile().name;
  incomesStore.update((list) => list.map((i) => (i.id === id ? { ...i, deletedAt, deletedByName, deleteReason: reason } : i)));
  if (!isSupabaseConfigured || !supabase) return;
  supabase
    .from("incomes")
    .update({ deleted_at: deletedAt, deleted_by_name: deletedByName, delete_reason: reason })
    .eq("id", id)
    .then(({ error }) => error && logSyncError("deleteIncome", error));
}


export interface PayrollSummary {
  earned: number; // сумма ЗП по сменам + премии − штрафы
  fines: number;
  bonuses: number;
  paid: number;
  due: number;
}

export function computePayrollSummaryForStaff(staffId: string): PayrollSummary {
  const shifts = listShiftPayrollForStaff(staffId);
  const adjustments = listAdjustmentsForStaff(staffId);
  const payouts = listPayoutsForStaff(staffId).filter((p) => p.kind !== "carry");
  const fromShifts = shifts.reduce((sum, s) => sum + s.salary, 0);
  const paid = payouts.reduce((sum, p) => sum + p.amount, 0);
  const fines = adjustments.filter((a) => a.type === "fine").reduce((sum, a) => sum + a.amount, 0);
  const bonuses = adjustments.filter((a) => a.type === "bonus").reduce((sum, a) => sum + a.amount, 0);
  const earned = fromShifts + bonuses - fines;
  return { earned, fines, bonuses, paid, due: earned - paid };
}

export function computePayrollSummary(): PayrollSummary {
  return computePayrollSummaryForStaff(getStaffProfile().id);
}

// --- Экран "Зарплата" у руководителя (см. обсуждение с Никитой 13.10.2026) ---
//
// Отдельно от раздела "Сотрудники" (который про карточку одного человека —
// контакты, модель ЗП, стаж) — здесь свод по всем сразу: кто сколько
// заработал по сменам, фиксированные начисления, штрафы, и итог с НДФЛ.
// Намеренно не переиспользует StaffDetail.tsx целиком, а строит свою
// агрегацию поверх тех же данных (shift_payroll/adjustments/fixed_accruals),
// чтобы раскладка была "а-ля таблица" по ФИО, а не карточка-на-экран.

export interface StaffSalaryOverview {
  staffId: string;
  name: string;
  photoUrl?: string;
  shifts: ShiftPayrollEntry[]; // по смене: дата / выручка / зп
  shiftsTotal: number;
  fixedAccruals: FixedAccrual[]; // "Никита 10000 (раз в 2 недели)" и т.п.
  fixedAccrualsTotal: number;
  fines: number;
  bonuses: number;
  netTotal: number; // смены + фикс.начисления + премии − штрафы, "на руки"
}

export interface SalaryOverview {
  staff: StaffSalaryOverview[];
  netTotal: number; // сумма netTotal по всем сотрудникам — то, что реально выдаётся на руки
  ndfl: number; // НДФЛ 13% от суммы «на руки»
  grossTotal: number; // netTotal + ndfl — полная стоимость ФОТ с учётом налога
}

/**
 * НДФЛ сверху суммы «на руки» по схеме Андрея (20.11.2026): итого = на руки / 0,87,
 * НДФЛ = итого − на руки = 13% от итого ≈ 14,94% («15%») от суммы на руки.
 * Пример: на руки 433 700 → НДФЛ 64 806 → итого 498 506.
 */
export function computeNdflOnTop(netAmount: number): number {
  return Math.round((netAmount * 13) / 87);
}

/** Комиссия за вывод средств: 15% от суммы «на руки». */
export function computeWithdrawalFee(netAmount: number): number {
  return Math.round(netAmount * 0.15);
}

export interface PayrollPeriodShiftGroup {
  key: string; // period.start
  label: string;
  payoutDate: string;
  total: number;
  shifts: ShiftPayrollEntry[];
}

/** Смены одного сотрудника, сгруппированные по зарплатным периодам (11–24 / 25–10) — общая раскладка для экрана «Зарплата» и экспорта в Excel. */
export function groupShiftsByPayrollPeriod(shifts: ShiftPayrollEntry[], order: "asc" | "desc" = "desc"): PayrollPeriodShiftGroup[] {
  const groups = new Map<string, PayrollPeriodShiftGroup>();
  for (const s of shifts) {
    const period = getPayrollPeriodForDate(s.date);
    const existing = groups.get(period.start);
    if (existing) {
      existing.shifts.push(s);
      existing.total += s.salary;
    } else {
      groups.set(period.start, { key: period.start, label: period.label, payoutDate: period.payoutDate, total: s.salary, shifts: [s] });
    }
  }
  const sorted = Array.from(groups.values()).sort((a, b) => (order === "desc" ? b.key.localeCompare(a.key) : a.key.localeCompare(b.key)));
  for (const g of sorted) g.shifts.sort((a, b) => (order === "desc" ? b.date.localeCompare(a.date) : a.date.localeCompare(b.date)));
  return sorted;
}

export interface SalaryPeriodTotal {
  key: string; // period.start
  label: string;
  payoutDate: string;
  net: number;
  ndfl: number;
  gross: number;
}

/**
 * То же самое "Итого на руки" / НДФЛ / "Итого + НДФЛ", что в общей сводке
 * (computeSalaryOverview), но разбитое по зарплатным периодам (см. запрос
 * Никиты 14.10.2026: "итого на руки надо передать в периоды тоже") — те же
 * периоды 11–24 / 25–10, что уже используются в карточке сотрудника.
 * Фиксированные начисления не привязаны к дате (идут "раз в N недель" без
 * конкретного дня) — условно относим их к текущему периоду, как к ближайшей
 * выплате.
 */
export function computeSalaryPeriodBreakdown(): SalaryPeriodTotal[] {
  const staff = listStaffDirectory();
  const buckets = new Map<string, { label: string; payoutDate: string; net: number }>();
  function addToBucket(dateIso: string, amount: number) {
    const period = getPayrollPeriodForDate(dateIso);
    const existing = buckets.get(period.start);
    if (existing) existing.net += amount;
    else buckets.set(period.start, { label: period.label, payoutDate: period.payoutDate, net: amount });
  }
  for (const s of staff) {
    for (const sh of listShiftPayrollForStaff(s.id)) addToBucket(sh.date, sh.salary);
    for (const a of listAdjustmentsForStaff(s.id)) addToBucket(a.date, a.type === "bonus" ? a.amount : -a.amount);
  }
  // Фикс. начисления — в каждый период, как в детализации и карточках сотрудников
  // (fixedAccrualsForPeriod), а не только в текущий: иначе суммы расходились (фидбек 11.12.2026).
  addToBucket(new Date().toISOString().slice(0, 10), 0);
  for (const [key, b] of buckets) {
    const period = getPayrollPeriodForDate(key);
    b.net += staff.reduce((sum, s) => sum + fixedAccrualsForPeriod(s.id, period).reduce((a, f) => a + f.amount, 0), 0);
  }

  return Array.from(buckets.entries())
    .sort((a, b) => b[0].localeCompare(a[0]))
    .map(([key, b]) => {
      // НДФЛ и итого — как в детализации: с округлённой суммы без авансов.
      const o = computeSalaryOverviewForPeriod(key);
      return { key, label: b.label, payoutDate: b.payoutDate, net: b.net, ndfl: o.ndfl, gross: o.grossTotal };
    });
}

export interface StaffSalaryPeriodOverview {
  staffId: string;
  name: string;
  photoUrl?: string;
  shifts: ShiftPayrollEntry[]; // смены, попавшие в этот период
  shiftsTotal: number;
  adjustments: Adjustment[]; // штрафы/премии, попавшие в этот период (по дате)
  fines: number;
  bonuses: number;
  fixedAccruals: FixedAccrual[]; // показываем только в текущем (ещё не закрытом) периоде — см. комментарий ниже
  fixedAccrualsTotal: number;
  netTotal: number;
}

export interface SalaryPeriodOverview {
  period: PayrollPeriod;
  staff: StaffSalaryPeriodOverview[];
  netTotal: number;
  /** На руки с округлением до 100 ₽ вниз по каждому сотруднику (с переносом). */
  roundedTotal: number;
  /** Авансы и белая ЗП — НДФЛ на них не считается. */
  advancesTotal: number;
  ndfl: number;
  grossTotal: number;
}

/**
 * Детализация одного зарплатного периода (экран "Зарплата" → клик по
 * периоду) — то же самое, что попадает в Excel-ведомость за этот период, но
 * прямо в интерфейсе. periodStartIso — любая дата внутри периода (обычно
 * сам period.start, см. SalaryPeriodTotal.key) — getPayrollPeriodForDate сам
 * находит границы периода, которому она принадлежит.
 *
 * Фиксированные начисления не привязаны к дате (см. computeSalaryPeriodBreakdown
 * выше) — условно относим их к текущему периоду (тому, что содержит
 * сегодняшний день), как к ближайшей выплате, а не ко всем сразу.
 */
export function computeSalaryOverviewForPeriod(periodStartIso: string): SalaryPeriodOverview {
  const period = getPayrollPeriodForDate(periodStartIso);
  const isCurrentPeriod = period.start === getPayrollPeriodForDate(new Date().toISOString().slice(0, 10)).start;
  const inRange = (iso: string) => {
    const d = iso.slice(0, 10);
    return d >= period.start && d <= period.end;
  };

  const staff: StaffSalaryPeriodOverview[] = listStaffDirectory().map((s) => {
    const shifts = listShiftPayrollForStaff(s.id).filter((sh) => inRange(sh.date));
    const shiftsTotal = shifts.reduce((sum, sh) => sum + sh.salary, 0);
    const adjustments = listAdjustmentsForStaff(s.id).filter((a) => inRange(a.date));
    const fines = adjustments.filter((a) => a.type === "fine").reduce((sum, a) => sum + a.amount, 0);
    const bonuses = adjustments.filter((a) => a.type === "bonus").reduce((sum, a) => sum + a.amount, 0);
    const fixedAccruals = fixedAccrualsForPeriod(s.id, period);
    const fixedAccrualsTotal = fixedAccruals.reduce((sum, f) => sum + f.amount, 0);
    const netTotal = shiftsTotal + fixedAccrualsTotal + bonuses - fines;
    return { staffId: s.id, name: s.name, photoUrl: s.photoUrl, shifts, shiftsTotal, adjustments, fines, bonuses, fixedAccruals, fixedAccrualsTotal, netTotal };
  });

  const netTotal = staff.reduce((sum, r) => sum + r.netTotal, 0);
  const totals = computePeriodTotals(period, staff);
  return { period, staff, netTotal, roundedTotal: totals.rounded, advancesTotal: totals.advances, ndfl: totals.ndfl, grossTotal: totals.gross };
}

export function computeSalaryOverview(): SalaryOverview {
  const staff = listStaffDirectory();
  const rows: StaffSalaryOverview[] = staff.map((s) => {
    const shifts = listShiftPayrollForStaff(s.id);
    const shiftsTotal = shifts.reduce((sum, sh) => sum + sh.salary, 0);
    const fixedAccruals = listFixedAccrualsForStaff(s.id);
    const fixedAccrualsTotal = fixedAccruals.reduce((sum, f) => sum + f.amount, 0);
    const adjustments = listAdjustmentsForStaff(s.id);
    const fines = adjustments.filter((a) => a.type === "fine").reduce((sum, a) => sum + a.amount, 0);
    const bonuses = adjustments.filter((a) => a.type === "bonus").reduce((sum, a) => sum + a.amount, 0);
    const netTotal = shiftsTotal + fixedAccrualsTotal + bonuses - fines;
    return { staffId: s.id, name: s.name, photoUrl: s.photoUrl, shifts, shiftsTotal, fixedAccruals, fixedAccrualsTotal, fines, bonuses, netTotal };
  });
  const netTotal = rows.reduce((sum, r) => sum + r.netTotal, 0);
  const ndfl = computeNdflOnTop(netTotal);
  return { staff: rows, netTotal, ndfl, grossTotal: netTotal + ndfl };
}

// --- Зарплатные периоды (см. обсуждение с Никитой 11.10.2026) ---
//
// В заведении два периода в месяц: 11–24 число включительно (выплата
// 30-го числа того же месяца) и 25 число – 10 число следующего месяца
// включительно (выплата 15-го числа следующего месяца). "К выплате" на
// экранах теперь показывает оба периода отдельно, а не одну общую сумму —
// легко спутать, за что уже выплачено, когда они смешаны. "Заработано за
// месяц" (ниже) — отдельная метрика по календарному месяцу, не путать с
// зарплатным периодом: он не совпадает с границами месяца.

export interface PayrollPeriod {
  start: string; // ISO-дата YYYY-MM-DD, включительно
  end: string; // ISO-дата YYYY-MM-DD, включительно
  payoutDate: string; // ISO-дата YYYY-MM-DD, когда выплачивается
  label: string; // "11–24 октября" / "25 сентября – 10 октября"
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/** month — 1-based (как из monthDayFromIso); Date сам нормализует переполнение/уход в соседний месяц или год. */
function ymd(year: number, month: number, day: number): string {
  const d = new Date(year, month - 1, day);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function monthDayFromIso(iso: string): { year: number; month: number; day: number } {
  const [year, month, day] = iso.slice(0, 10).split("-").map(Number);
  return { year, month, day };
}

function formatPeriodLabel(start: string, end: string): string {
  const s = new Date(`${start}T12:00:00`);
  const e = new Date(`${end}T12:00:00`);
  const endLabel = e.toLocaleDateString("ru-RU", { day: "numeric", month: "long" }); // ICU сам даёт родительный падеж при наличии дня, например "24 октября"
  if (s.getFullYear() === e.getFullYear() && s.getMonth() === e.getMonth()) {
    return `${s.getDate()}–${endLabel}`; // "11–24 октября"
  }
  const startLabel = s.toLocaleDateString("ru-RU", { day: "numeric", month: "long" });
  return `${startLabel} – ${endLabel}`; // "25 сентября – 10 октября"
}

export function getPayrollPeriodForDate(dateIso: string): PayrollPeriod {
  const { year, month, day } = monthDayFromIso(dateIso);
  if (day >= 11 && day <= 24) {
    const start = ymd(year, month, 11);
    const end = ymd(year, month, 24);
    const payoutDate = ymd(year, month, 30);
    return { start, end, payoutDate, label: formatPeriodLabel(start, end) };
  }
  if (day >= 25) {
    const start = ymd(year, month, 25);
    const end = ymd(year, month + 1, 10);
    const payoutDate = ymd(year, month + 1, 15);
    return { start, end, payoutDate, label: formatPeriodLabel(start, end) };
  }
  // day <= 10 — хвост периода, начавшегося 25-го числа предыдущего месяца
  const start = ymd(year, month - 1, 25);
  const end = ymd(year, month, 10);
  const payoutDate = ymd(year, month, 15);
  return { start, end, payoutDate, label: formatPeriodLabel(start, end) };
}

/** Период, непосредственно предшествующий данному (день перед его началом). */
function previousPayrollPeriod(period: PayrollPeriod): PayrollPeriod {
  const { year, month, day } = monthDayFromIso(period.start);
  const prevDayIso = ymd(year, month, day - 1);
  return getPayrollPeriodForDate(prevDayIso);
}

/**
 * Два периода, актуальных "сейчас": только что закрывшийся (скоро будет
 * выплачен) и текущий (ещё копится). Например, 11.10.2026 это период
 * 25.09–10.10 (выплата 15.10) и период 11–24.10 (выплата 30.10).
 */
export function getActivePayrollPeriods(referenceDate: Date = new Date()): [PayrollPeriod, PayrollPeriod] {
  const iso = `${referenceDate.getFullYear()}-${pad2(referenceDate.getMonth() + 1)}-${pad2(referenceDate.getDate())}`;
  const current = getPayrollPeriodForDate(iso);
  return [previousPayrollPeriod(current), current];
}

export interface PayrollPeriodSummary {
  period: PayrollPeriod;
  earned: number;
  paid: number;
  /** К выплате с учётом переноса, округлено до 100 ₽ вниз, минус уже выданное. */
  due: number;
  settlement: StaffSettlement;
}

export function computePayrollPeriodSummary(staffId: string, period: PayrollPeriod): PayrollPeriodSummary {
  const inRange = (iso: string) => {
    const d = iso.slice(0, 10);
    return d >= period.start && d <= period.end;
  };
  const shifts = listShiftPayrollForStaff(staffId).filter((s) => inRange(s.date));
  const adjustments = listAdjustmentsForStaff(staffId).filter((a) => inRange(a.date));
  const fromShifts = shifts.reduce((sum, s) => sum + s.salary, 0);
  const fines = adjustments.filter((a) => a.type === "fine").reduce((sum, a) => sum + a.amount, 0);
  const bonuses = adjustments.filter((a) => a.type === "bonus").reduce((sum, a) => sum + a.amount, 0);
  // Фикс. начисления (доплата за старшинство и т.п.) входят в выплату периода (фидбек Никиты 07.12.2026).
  const fixed = fixedAccrualsForPeriod(staffId, period).reduce((sum, f) => sum + f.amount, 0);
  const earned = fromShifts + bonuses - fines + fixed;
  const settlement = staffSettlement(staffId, period, earned);
  return { period, earned, paid: settlement.paid + settlement.cash + settlement.white, due: settlement.remaining, settlement };
}

/** "К выплате", разбитое на два актуальных периода — см. getActivePayrollPeriods. */
export function listActivePayrollPeriodSummariesForStaff(staffId: string, referenceDate: Date = new Date()): PayrollPeriodSummary[] {
  return getActivePayrollPeriods(referenceDate).map((period) => computePayrollPeriodSummary(staffId, period));
}

export function listActivePayrollPeriodSummaries(referenceDate: Date = new Date()): PayrollPeriodSummary[] {
  return listActivePayrollPeriodSummariesForStaff(getStaffProfile().id, referenceDate);
}

/** Заработано за текущий календарный месяц — отдельно от зарплатных периодов выше. */
export function computeEarnedThisCalendarMonthForStaff(staffId: string, referenceDate: Date = new Date()): number {
  const key = `${referenceDate.getFullYear()}-${pad2(referenceDate.getMonth() + 1)}`;
  const inMonth = (iso: string) => iso.slice(0, 7) === key;
  const shifts = listShiftPayrollForStaff(staffId).filter((s) => inMonth(s.date));
  const adjustments = listAdjustmentsForStaff(staffId).filter((a) => inMonth(a.date));
  const fromShifts = shifts.reduce((sum, s) => sum + s.salary, 0);
  const fines = adjustments.filter((a) => a.type === "fine").reduce((sum, a) => sum + a.amount, 0);
  const bonuses = adjustments.filter((a) => a.type === "bonus").reduce((sum, a) => sum + a.amount, 0);
  return fromShifts + bonuses - fines;
}

export function computeEarnedThisCalendarMonth(referenceDate: Date = new Date()): number {
  return computeEarnedThisCalendarMonthForStaff(getStaffProfile().id, referenceDate);
}

/** Средняя ЗП за смену по всем записанным сменам — для раздела "Сотрудники" у руководителя. */
export function computeAverageSalaryPerShift(staffId: string): number {
  const shifts = listShiftPayrollForStaff(staffId);
  if (!shifts.length) return 0;
  return Math.round(shifts.reduce((sum, s) => sum + s.salary, 0) / shifts.length);
}

// --- График (составляет руководитель) и разрешение расхождений с Quick Resto ---
//
// График — источник истины для начисления ЗП: кто в какой день отвечает за
// бар/кальяны. На следующий день бот (apps/bot/src/quickresto.ts) сверяет
// график с тем, кто реально работал по Quick Resto, и либо начисляет
// автоматически, либо откладывает начисление в payroll_issues и уведомляет
// руководителя — тогда он разрешает расхождение здесь, вручную.

/** Все назначения в графике (для руководителя — построение графика). */
export function listSchedule(): ScheduleEntry[] {
  return [...scheduleStore.get()].sort((a, b) => a.date.localeCompare(b.date));
}

/** График конкретного сотрудника (личный кабинет — "мои смены"). */
export function listScheduleForStaff(staffId: string): ScheduleEntry[] {
  return listSchedule().filter((e) => e.staffId === staffId);
}

export function listMySchedule(): ScheduleEntry[] {
  return listScheduleForStaff(getStaffProfile().id);
}

/** Назначить сотрудника на роль в конкретный день (руководитель). Одна роль в день — один сотрудник, повторная запись переставляет назначение. */
export function shiftTimesFor(role: WorkRole, dateIso: string): { start: string; end: string } {
  const [y, m, d] = dateIso.slice(0, 10).split("-").map(Number);
  const dow = new Date(y, m - 1, d, 12).getDay();
  const t = venueSettingsStore.get().shifts[role] ?? DEFAULT_VENUE_SETTINGS.shifts[role];
  const weekend = dow === 5 || dow === 6;
  return weekend ? { start: t.weekendStart, end: t.weekendEnd } : { start: t.weekdayStart, end: t.weekdayEnd };
}

export function setScheduleEntry(staffId: string, role: WorkRole, date: string, startTimeArg?: string, endTimeArg?: string) {
  const dateKey = date.slice(0, 10);
  const def = shiftTimesFor(role, dateKey);
  const startTime = startTimeArg ?? def.start;
  const endTime = endTimeArg ?? def.end;
  const entry: ScheduleEntry = { id: uid(), staffId, role, date, startTime, endTime };
  scheduleStore.update((list) => [...list.filter((e) => !(e.date.slice(0, 10) === dateKey && e.role === role)), entry]);
  if (isSupabaseConfigured && supabase) {
    supabase
      .from("schedule_entries")
      .upsert(
        { staff_id: staffId, role, date: dateKey, start_time: startTime, end_time: endTime },
        { onConflict: "date,role" },
      )
      .then(({ error }) => error && logSyncError("setScheduleEntry", error));
  }
}

export function removeScheduleEntry(id: string) {
  const entry = scheduleStore.get().find((e) => e.id === id);
  scheduleStore.update((list) => list.filter((e) => e.id !== id));
  if (isSupabaseConfigured && supabase) {
    // Удаляем по дате и роли, а не по id: у только что поставленной записи id локальный
    // (в базе другой), и удаление молча не срабатывало (фидбек 27.12.2026).
    const q = supabase.from("schedule_entries").delete();
    const del = entry ? q.eq("date", entry.date.slice(0, 10)).eq("role", entry.role).eq("staff_id", entry.staffId) : q.eq("id", id);
    del.then(({ error }) => {
      if (error) return logSyncError("removeScheduleEntry", error);
      // Начисление снимает триггер в базе (0036) — подтягиваем свежие начисления.
      void loadShiftPayroll();
    });
  }
}

/** Нерешённые расхождения графика с Quick Resto — ждут ручного начисления. */
export function listPayrollIssues(): PayrollIssue[] {
  return [...payrollIssuesStore.get()].filter((i) => !i.resolved).sort((a, b) => b.date.localeCompare(a.date));
}

/**
 * Руководитель вручную решает, кому в итоге начислить выручку по этой роли/дню
 * (обычно — кто-то из actualStaffIds, реально работавший по Quick Resto, но
 * можно выбрать и любого другого сотрудника). Пишет shift_payroll по модели
 * ЗП выбранного сотрудника и закрывает issue.
 */
export function resolvePayrollIssue(issueId: string, staffId: string) {
  const issue = payrollIssuesStore.get().find((i) => i.id === issueId);
  if (!issue) return;
  const staff = getStaffProfileById(staffId);
  const salary = staff ? computeShiftSalary(staff.salaryModel, issue.revenue) : 0;

  payrollIssuesStore.update((list) => list.map((i) => (i.id === issueId ? { ...i, resolved: true } : i)));
  shiftPayrollStore.update((list) => [
    { id: uid(), staffId, date: issue.date, revenue: issue.revenue, salary, role: issue.role },
    ...list,
  ]);

  if (isSupabaseConfigured && supabase) {
    supabase
      .from("shift_payroll")
      .insert({ staff_id: staffId, role: issue.role, date: issue.date.slice(0, 10), revenue: issue.revenue, salary })
      .then(({ error }) => error && logSyncError("resolvePayrollIssue:insert", error));
    supabase
      .from("payroll_issues")
      .update({ resolved: true, resolved_staff_id: staffId, resolved_at: new Date().toISOString() })
      .eq("id", issueId)
      .then(({ error }) => error && logSyncError("resolvePayrollIssue:resolve", error));
  }
}

/**
 * Переназначить уже начисленную смену другому сотруднику — для случая
 * "в графике была замена, а бот успел начислить не тому" (см. обсуждение с
 * Никитой 11.10.2026): перенос ЗП на нужного человека задним числом, без
 * ручного SQL в Supabase. Выручка смены не трогается — только сотрудник и
 * сумма (пересчитывается по salary_model нового сотрудника).
 */
export function reassignShiftPayroll(entryId: string, newStaffId: string) {
  const entry = shiftPayrollStore.get().find((e) => e.id === entryId);
  if (!entry) return;
  const newStaff = getStaffProfileById(newStaffId);
  const salary = newStaff ? computeShiftSalary(newStaff.salaryModel, entry.revenue) : entry.salary;

  shiftPayrollStore.update((list) => list.map((e) => (e.id === entryId ? { ...e, staffId: newStaffId, salary } : e)));

  if (isSupabaseConfigured && supabase) {
    supabase
      .from("shift_payroll")
      .update({ staff_id: newStaffId, salary })
      .eq("id", entryId)
      .then(({ error }) => error && logSyncError("reassignShiftPayroll", error));
  }
}

/**
 * Строки статьи с префиксом «{{роль,роль}} » видны только этим ролям и
 * руководителям (например, ветка опозданий кухни в штрафной сетке — фидбек
 * Никиты 22.11.2026). Роль — из карточки, а если не задана — по должности.
 */
export function filterAudience(body: string): string {
  const me = getStaffProfile();
  const pos = (me.position ?? "").toLowerCase();
  const role =
    me.role ??
    (/повар|кух|шеф/.test(pos) ? "kitchen" : /клин|уборщ/.test(pos) ? "cleaning" : /официант/.test(pos) ? "waiter" : /бармен/.test(pos) ? "bar" : /кальян/.test(pos) ? "hookah" : undefined);
  const manager = isCurrentUserManager();
  return body
    .split("\n")
    .filter((line) => {
      const m = line.match(/^\{\{([^}]+)\}\} /);
      if (!m) return true;
      return manager || (!!role && m[1].split(",").map((x) => x.trim()).includes(role));
    })
    .map((line) => line.replace(/^\{\{[^}]+\}\} /, ""))
    .join("\n");
}

const withAudience = (a: KnowledgeArticle): KnowledgeArticle => (a.body.includes("{{") ? { ...a, body: filterAudience(a.body) } : a);

export function listKnowledgeArticles(): KnowledgeArticle[] {
  return knowledgeStore.get().map(withAudience);
}

export function getKnowledgeArticle(id: string): KnowledgeArticle | undefined {
  const a = knowledgeStore.get().find((x) => x.id === id);
  return a && withAudience(a);
}

export function groupKnowledgeByCategory(): { category: string; articles: KnowledgeArticle[] }[] {
  const byCategory = new Map<string, KnowledgeArticle[]>();
  for (const article of knowledgeStore.get().map(withAudience)) {
    const list = byCategory.get(article.category) ?? [];
    list.push(article);
    byCategory.set(article.category, list);
  }
  return Array.from(byCategory.entries()).map(([category, articles]) => ({ category, articles }));
}

export interface KnowledgeSection {
  title: string;
  body: string; // включает свою строку "# Заголовок" — так KnowledgeBody рендерит её как h2
}

// Длинные статьи (тех. карты бара/кухни, штрафная сетка) собраны из нескольких
// разделов "# Раздел" подряд — вместо одной "простыни" даём экран-меню с
// кнопками по разделам, а не всё сразу. Если в статье меньше двух разделов
// (ровно один "# ..." или вообще без разметки) — секции не нужны, показываем
// статью целиком, как раньше.
export function splitKnowledgeSections(body: string): KnowledgeSection[] {
  const lines = body.split("\n");
  const sections: KnowledgeSection[] = [];
  let current: { title: string; lines: string[] } | null = null;
  for (const rawLine of lines) {
    if (rawLine.trim().startsWith("# ")) {
      if (current) sections.push({ title: current.title, body: current.lines.join("\n") });
      current = { title: rawLine.trim().slice(2), lines: [rawLine] };
    } else if (current) {
      current.lines.push(rawLine);
    }
  }
  if (current) sections.push({ title: current.title, body: current.lines.join("\n") });
  return sections;
}


/** Запрос Excel-отчёта в личку Telegram (обрабатывает бот, см. apps/bot/src/reports.ts). */
export async function requestReportToTelegram(kind: "salary" | "expenses", param: string): Promise<string | null> {
  if (!isSupabaseConfigured || !supabase) return null;
  const tgId = getTelegramUser()?.id;
  if (!tgId) return null;
  const { data, error } = await supabase
    .from("report_requests")
    .insert({ kind, param, requested_by_telegram_id: tgId })
    .select("id")
    .single();
  if (error) {
    logSyncError("requestReportToTelegram", error);
    return null;
  }
  return data.id as string;
}

export async function getReportRequestStatus(id: string): Promise<{ status: "pending" | "done" | "failed"; result: string | null } | null> {
  if (!isSupabaseConfigured || !supabase) return null;
  const { data } = await supabase.from("report_requests").select("status, result").eq("id", id).maybeSingle();
  return (data as { status: "pending" | "done" | "failed"; result: string | null } | null) ?? null;
}


// --- Личные чаевые (не входят в зарплату) ---

/** Чаевые текущего сотрудника, свежие сверху. */
export function listMyTips(): Tip[] {
  const me = getStaffProfile().id;
  return tipsStore
    .get()
    .filter((t) => t.staffId === me)
    .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
}

/** monthKey = YYYY-MM. */
export function computeMyTipsForMonth(monthKey: string): number {
  return listMyTips()
    .filter((t) => t.date.startsWith(monthKey))
    .reduce((sum, t) => sum + t.amount, 0);
}

export function addTip(amount: number, date: string, note?: string) {
  const entry: Tip = { id: uid(), staffId: getStaffProfile().id, amount, date, note: note?.trim() || undefined };
  tipsStore.update((list) => [entry, ...list]);
  if (isSupabaseConfigured && supabase) {
    supabase
      .from("tips")
      .insert({ id: entry.id, staff_id: entry.staffId, amount, date, note: entry.note ?? null })
      .then(({ error }) => error && logSyncError("addTip", error));
  }
}

export function deleteTip(id: string) {
  tipsStore.update((list) => list.filter((t) => t.id !== id));
  if (isSupabaseConfigured && supabase) {
    supabase
      .from("tips")
      .delete()
      .eq("id", id)
      .then(({ error }) => error && logSyncError("deleteTip", error));
  }
}

// --- Предложения новых вкусов (согласует руководство) ---

export function listPendingFlavorProposals(): FlavorProposal[] {
  return flavorProposalsStore.get().filter((p) => p.status === "pending");
}

export async function proposeFlavor(brand: string, name: string, note?: string): Promise<string | null> {
  const b = brand.trim();
  const n = name.trim();
  if (!b || !n) return "Укажите бренд и название";
  const exists = flavorsStore.get().some((f) => f.brand.toLowerCase() === b.toLowerCase() && f.name.toLowerCase() === n.toLowerCase());
  if (exists) return "Такой вкус уже есть в каталоге";
  const dup = listPendingFlavorProposals().some((p) => p.brand.toLowerCase() === b.toLowerCase() && p.name.toLowerCase() === n.toLowerCase());
  if (dup) return "Этот вкус уже отправлен на согласование";
  const me = getStaffProfile();
  const entry: FlavorProposal = {
    id: uid(),
    brand: b,
    name: n,
    note: note?.trim() || undefined,
    proposedByName: me.name,
    status: "pending",
    createdAt: new Date().toISOString(),
  };
  flavorProposalsStore.update((list) => [entry, ...list]);
  if (isSupabaseConfigured && supabase) {
    const { error } = await supabase.from("flavor_proposals").insert({
      id: entry.id,
      brand: b,
      name: n,
      note: entry.note ?? null,
      proposed_by: me.id,
      proposed_by_name: me.name,
    });
    if (error) {
      logSyncError("proposeFlavor", error);
      flavorProposalsStore.update((list) => list.filter((p) => p.id !== entry.id));
      return "Не получилось отправить, попробуйте ещё раз";
    }
  }
  return null;
}

export async function decideFlavorProposal(id: string, approve: boolean, overrides?: { brand: string; name: string; strength?: string }) {
  const p = flavorProposalsStore.get().find((x) => x.id === id);
  if (!p) return;
  const brand = (overrides?.brand ?? p.brand).trim();
  const name = (overrides?.name ?? p.name).trim();
  flavorProposalsStore.update((list) => list.map((x) => (x.id === id ? { ...x, status: approve ? "approved" : "rejected" } : x)));
  if (!isSupabaseConfigured || !supabase) return;
  if (approve) {
    const { error } = await supabase
      .from("flavors")
      .upsert({ brand, name, strength: overrides?.strength || null, categories: [], active: true }, { onConflict: "brand,name" });
    if (error) logSyncError("approveFlavor", error);
    else loadFlavors();
  }
  const { error } = await supabase
    .from("flavor_proposals")
    .update({ status: approve ? "approved" : "rejected", decided_by_name: getStaffProfile().name, decided_at: new Date().toISOString() })
    .eq("id", id);
  if (error) logSyncError("decideFlavorProposal", error);
}

// --- Тех. задачи по датам (supabase/migrations/0040_tech_tasks.sql) ---
// Задача: роль, текст, дата старта и повтор «раз в N дней» (0 — разово). Без
// привязки к неделям и дням недели (фидбек Никиты 19.11.2026). Пока таблица
// пустая — работает старая 4-недельная ротация из seed (CLEANING_*_WEEKS).

export interface TechTask {
  id: string;
  roleKey: string;
  title: string;
  startDate: string; // YYYY-MM-DD
  everyDays: number; // 0 — разово
}
export const techTasksStore = new Store<TechTask[]>([]);

async function loadTechTasks() {
  const { data, error } = await supabase!.from("tech_tasks").select("*").eq("active", true).order("created_at");
  if (error) return logSyncError("loadTechTasks", error);
  techTasksStore.set(
    (data ?? []).map((r) => ({ id: r.id, roleKey: r.role, title: r.title, startDate: String(r.start_date).slice(0, 10), everyDays: Number(r.every_days) })),
  );
}

function isoToDayNumber(iso: string): number {
  const [y, m, d] = iso.slice(0, 10).split("-").map(Number);
  return Math.round(Date.UTC(y, m - 1, d) / 86400000);
}

export function techTaskOccursOn(t: TechTask, dateIso: string): boolean {
  const diff = isoToDayNumber(dateIso) - isoToDayNumber(t.startDate);
  if (diff < 0) return false;
  return t.everyDays > 0 ? diff % t.everyDays === 0 : diff === 0;
}

export function techRepeatLabel(everyDays: number): string {
  if (everyDays === 0) return "разово";
  if (everyDays === 1) return "каждый день";
  if (everyDays === 2) return "через день";
  if (everyDays === 7) return "раз в неделю";
  if (everyDays === 14) return "раз в 2 недели";
  if (everyDays % 7 === 0) return `раз в ${everyDays / 7} нед.`;
  return `раз в ${everyDays} дн.`;
}

/** Используется ли новый формат (в таблице есть задачи). */
export function techTasksByDateEnabled(): boolean {
  return techTasksStore.get().length > 0;
}

/** Задачи роли на дату: из tech_tasks, а пока их нет — из старой ротации. */
export function getTechTasksForRoleOnDate(roleKey: string, dateIso: string): TodayCleaningTask[] {
  if (techTasksByDateEnabled()) {
    return techTasksStore
      .get()
      .filter((t) => t.roleKey === roleKey && techTaskOccursOn(t, dateIso))
      .map((t) => ({ task: t.title, note: techRepeatLabel(t.everyDays) }));
  }
  const [y, m, d] = dateIso.split("-").map(Number);
  return getTodayCleaningTasksForRole(roleKey, new Date(y, m - 1, d, 12, 0, 0));
}

export function addTechTask(input: { roleKey: string; title: string; startDate: string; everyDays: number }) {
  const t: TechTask = { id: uid(), ...input };
  techTasksStore.update((list) => [...list, t]);
  if (isSupabaseConfigured && supabase) {
    supabase
      .from("tech_tasks")
      .insert({ id: t.id, role: t.roleKey, title: t.title, start_date: t.startDate, every_days: t.everyDays })
      .then(({ error }) => error && logSyncError("addTechTask", error));
  }
}

export function removeTechTask(id: string) {
  techTasksStore.update((list) => list.filter((t) => t.id !== id));
  if (isSupabaseConfigured && supabase) {
    supabase
      .from("tech_tasks")
      .update({ active: false })
      .eq("id", id)
      .then(({ error }) => error && logSyncError("removeTechTask", error));
  }
}

/**
 * Перенос старой 4-недельной ротации в задачи по датам: «каждый день» — раз в 1
 * день, «через день» — 2, «раз в 4 дня» — 4, задачи по дню недели — раз в 28 дней
 * с ближайшей даты, когда они выпадали бы по старой таблице. Ничего не теряется:
 * в ближайшие 4 недели задачи выпадут на те же дни, что и раньше.
 */
export function importRotationAsTechTasks() {
  const today = businessDateIso();
  const [y, m, d] = today.split("-").map(Number);
  const seen = new Set<string>();
  const rows: { roleKey: string; title: string; startDate: string; everyDays: number }[] = [];
  for (const r of TECH_ROLES) {
    for (let offset = 0; offset < 28; offset++) {
      const date = new Date(y, m - 1, d + offset, 12);
      const iso = localDateIso(date);
      for (const t of getTodayCleaningTasksForRole(r.key, date)) {
        const every = t.note === "каждый день" ? 1 : t.note === "через день" ? 2 : t.note === "раз в 4 дня" ? 4 : 28;
        const key = `${r.key}|${t.task}|${every}`;
        // Повторяющиеся по N дней — одна строка; по дням недели — своя строка на каждое выпадение в 4 неделях.
        const k = every === 28 ? `${key}|${offset}` : key;
        if (seen.has(k)) continue;
        seen.add(k);
        rows.push({ roleKey: r.key, title: t.task, startDate: iso, everyDays: every });
      }
    }
  }
  for (const row of rows) addTechTask(row);
  return rows.length;
}

/** Отметки: сотрудник «сделал» (done_*), руководитель «принял» (approved_*). Ключ "дата::роль::задача". */
export interface TechMark {
  doneAt?: string;
  doneBy?: string;
  approvedAt?: string;
}
export const techMarksStore = new Store<Record<string, TechMark>>({});
const techMarkKey = (date: string, role: string, task: string) => `${date}::${role}::${task}`;

/** Какой диапазон дат отметок уже загружен (чтобы не показывать «перенесено» до загрузки). */
let techMarksLoaded: { from: string; to: string } | null = null;

export async function loadTechMarks(fromIso: string, toIso: string) {
  if (!isSupabaseConfigured || !supabase) return;
  const { data, error } = await supabase
    .from("cleaning_log")
    .select("role, task, log_date, done_at, done_by, approved_at")
    .gte("log_date", fromIso)
    .lte("log_date", toIso);
  if (error) return logSyncError("loadTechMarks", error);
  if (!techMarksLoaded || fromIso <= techMarksLoaded.from) techMarksLoaded = { from: fromIso, to: toIso > (techMarksLoaded?.to ?? "") ? toIso : techMarksLoaded!.to };
  techMarksStore.update((cur) => {
    const next = { ...cur };
    for (const k of Object.keys(next)) {
      const date = k.slice(0, 10);
      if (date >= fromIso && date <= toIso) delete next[k];
    }
    for (const r of data ?? []) {
      next[techMarkKey(String(r.log_date).slice(0, 10), r.role, r.task)] = {
        doneAt: r.done_by ? r.done_at ?? undefined : undefined,
        doneBy: r.done_by ?? undefined,
        approvedAt: r.approved_at ?? undefined,
      };
    }
    return next;
  });
}

export function techMarkFor(date: string, role: string, task: string): TechMark | undefined {
  return techMarksStore.get()[techMarkKey(date, role, task)];
}

/** Сотрудник отметил задачу выполненной (вызывается при отправке фото выполнения). */
export async function markTechTaskDoneByStaff(date: string, role: string, task: string) {
  const me = getStaffProfile();
  const now = new Date().toISOString();
  techMarksStore.update((cur) => ({ ...cur, [techMarkKey(date, role, task)]: { ...cur[techMarkKey(date, role, task)], doneAt: now, doneBy: me.id } }));
  if (!isSupabaseConfigured || !supabase) return;
  const { error } = await supabase
    .from("cleaning_log")
    .upsert({ role, task, log_date: date, done_by: me.id || null, done_at: now }, { onConflict: "role,task,log_date" });
  if (error) logSyncError("markTechTaskDoneByStaff", error);
}

/** Руководитель принял / снял приёмку. */
export async function approveTechTask(date: string, role: string, task: string, approve: boolean) {
  const key = techMarkKey(date, role, task);
  const existing = techMarksStore.get()[key];
  const now = new Date().toISOString();
  techMarksStore.update((cur) => ({ ...cur, [key]: { ...cur[key], approvedAt: approve ? now : undefined } }));
  if (!isSupabaseConfigured || !supabase) return;
  const me = getStaffProfile();
  if (!approve && !existing?.doneBy) {
    const { error } = await supabase.from("cleaning_log").delete().eq("role", role).eq("task", task).eq("log_date", date);
    if (error) logSyncError("approveTechTask:delete", error);
    return;
  }
  const row = { role, task, log_date: date, approved_at: approve ? now : null, approved_by: approve ? me.id || null : null };
  const { error } = existing
    ? await supabase.from("cleaning_log").update({ approved_at: row.approved_at, approved_by: row.approved_by }).eq("role", role).eq("task", task).eq("log_date", date)
    : await supabase.from("cleaning_log").upsert({ ...row, done_at: null }, { onConflict: "role,task,log_date" });
  if (error) logSyncError("approveTechTask", error);
}


/**
 * Пересчитать уже записанные начисления сотрудника по его новой модели ЗП —
 * за смены с fromIso включительно (по умолчанию текущий зарплатный период).
 * Начисление — снимок на момент расчёта, поэтому смена модели в карточке сама
 * по себе старые суммы не меняет (фидбек Никиты 20.11.2026, официант).
 * Кухня в дни, когда тот же человек был и на клининге, не трогаем — там своя
 * сумма за день (10 250 ₽, считается ботом).
 */
export function recalcStaffPayrollFrom(staffId: string, model: SalaryModel, fromIso: string, dryRun = false): number {
  const all = shiftPayrollStore.get();
  const targets = all.filter((e) => {
    if (e.staffId !== staffId || e.date.slice(0, 10) < fromIso) return false;
    if (e.role === "kitchen" && all.some((x) => x.staffId === staffId && x.role === "cleaning" && x.date.slice(0, 10) === e.date.slice(0, 10))) return false;
    return true;
  });
  const updates = targets
    .map((e) => ({ id: e.id, salary: computeShiftSalary(model, e.revenue) }))
    .filter((u) => u.salary !== targets.find((t) => t.id === u.id)!.salary);
  if (!updates.length || dryRun) return updates.length;
  shiftPayrollStore.update((list) => list.map((e) => {
    const u = updates.find((x) => x.id === e.id);
    return u ? { ...e, salary: u.salary } : e;
  }));
  if (isSupabaseConfigured && supabase) {
    for (const u of updates) {
      supabase
        .from("shift_payroll")
        .update({ salary: u.salary })
        .eq("id", u.id)
        .then(({ error }) => error && logSyncError("recalcStaffPayrollFrom", error));
    }
  }
  return updates.length;
}

// --- Отпечатки фото (supabase/migrations/0041_photo_fingerprints.sql) ---

/** Было ли уже такое фото (почти идентичное) за последние 60 дней. */
export async function findDuplicatePhoto(hash: string): Promise<{ staffName?: string; createdAt: string } | null> {
  if (!hash || !isSupabaseConfigured || !supabase) return null;
  const since = new Date(Date.now() - 60 * 86400000).toISOString();
  const { data, error } = await supabase.from("photo_fingerprints").select("hash, staff_name, created_at").gte("created_at", since).limit(5000);
  if (error) {
    logSyncError("findDuplicatePhoto", error);
    return null;
  }
  const hit = (data ?? []).find((r) => hamming(String(r.hash), hash) <= 2);
  return hit ? { staffName: hit.staff_name ?? undefined, createdAt: hit.created_at } : null;
}

export function rememberPhoto(hash: string) {
  if (!hash || !isSupabaseConfigured || !supabase) return;
  const me = getStaffProfile();
  supabase
    .from("photo_fingerprints")
    .insert({ hash, staff_id: me.id || null, staff_name: me.name || null })
    .then(({ error }) => error && logSyncError("rememberPhoto", error));
}

// --- Журнал смен по дням (руководитель, фидбек Никиты 29.11.2026) ---

export interface JournalZone {
  role: WorkRole;
  staffName?: string;
  arrivedAt?: string;
  openedAt?: string;
  closedAt?: string;
  closedBy?: string;
  openChecklist?: ChecklistItem[];
  closeChecklist?: ChecklistItem[];
}
export interface JournalDay {
  date: string; // бизнес-день YYYY-MM-DD
  zones: JournalZone[];
}

/** Смены за последние N бизнес-дней: бар/кальяны из shifts (с чек-листами), остальные — из staff_arrivals. */
export async function fetchShiftJournal(days = 14): Promise<JournalDay[]> {
  if (!isSupabaseConfigured || !supabase) return [];
  const since = new Date(Date.now() - (days + 1) * 86400000).toISOString();
  const sinceDate = since.slice(0, 10);
  const [sh, arr] = await Promise.all([
    supabase.from("shifts").select("*").gte("created_at", since).order("created_at", { ascending: false }),
    supabase.from("staff_arrivals").select("staff_id, role, date, opened_at, closed_at, checklist").gte("date", sinceDate),
  ]);
  if (sh.error) logSyncError("fetchShiftJournal:shifts", sh.error);
  if (arr.error) logSyncError("fetchShiftJournal:arrivals", arr.error);
  const names = new Map(listStaffDirectory().map((s) => [s.id, s.name]));
  const nm = (id?: string | null) => (id ? names.get(id) ?? staffNameById.get(id) : undefined);
  const byDay = new Map<string, JournalZone[]>();
  const push = (date: string, z: JournalZone) => byDay.set(date, [...(byDay.get(date) ?? []), z]);
  const arrivals = (arr.data ?? []) as { staff_id: string; role: WorkRole; date: string; opened_at: string; closed_at: string | null; checklist?: ChecklistItem[] | null }[];

  for (const r of (sh.data ?? []) as Record<string, any>[]) {
    for (const z of ["bar", "hookah"] as const) {
      if (!r[`${z}_opened_at`]) continue;
      const date = businessDateIso(new Date(r[`${z}_opened_at`]));
      const staffId = r[`${z}_opened_by`] as string | null;
      const arrival = arrivals.find((a) => a.staff_id === staffId && a.date === date);
      push(date, {
        role: z,
        staffName: nm(staffId),
        arrivedAt: arrival?.opened_at,
        openedAt: r[`${z}_opened_at`],
        closedAt: r[`${z}_closed_at`] ?? undefined,
        closedBy: nm(r[`${z}_closed_by`]),
        openChecklist: r[`${z}_open_checklist`] ?? undefined,
        closeChecklist: r[`${z}_close_checklist`] ?? undefined,
      });
    }
  }
  for (const a of arrivals) {
    if (a.role === "bar" || a.role === "hookah") continue;
    push(a.date, { role: a.role, staffName: nm(a.staff_id), arrivedAt: a.opened_at, openedAt: a.opened_at, closedAt: a.closed_at ?? undefined, openChecklist: a.checklist ?? undefined });
  }
  const order: WorkRole[] = ["bar", "hookah", "waiter", "kitchen", "cleaning"];
  return [...byDay.entries()]
    .sort((x, y) => y[0].localeCompare(x[0]))
    .slice(0, days)
    .map(([date, zones]) => ({ date, zones: zones.sort((p, q) => order.indexOf(p.role) - order.indexOf(q.role)) }));
}


// --- Короткий чек-лист ролей без зоны (0044): кухня — «Написать стоп-лист» ---
export const SIMPLE_ROLE_CHECKLISTS: Partial<Record<WorkRole, ChecklistItem[]>> = {
  kitchen: [{ id: "kitchen-o-1", section: "Открытие смены", label: "Написать стоп-лист", done: false }],
};

export async function fetchMyArrivalChecklist(roles: WorkRole[]): Promise<ChecklistItem[]> {
  const base = roles.flatMap((r) => SIMPLE_ROLE_CHECKLISTS[r] ?? []).map((i) => ({ ...i }));
  if (!base.length || !isSupabaseConfigured || !supabase) return base;
  const { data } = await supabase.from("staff_arrivals").select("checklist").eq("staff_id", getStaffProfile().id).eq("date", businessDateIso()).maybeSingle();
  const saved = (data?.checklist ?? []) as ChecklistItem[];
  return base.map((i) => ({ ...i, done: saved.find((x) => x.id === i.id)?.done ?? false }));
}

export async function saveMyArrivalChecklist(items: ChecklistItem[]): Promise<boolean> {
  if (!isSupabaseConfigured || !supabase) return true;
  const { error } = await supabase.from("staff_arrivals").update({ checklist: items }).eq("staff_id", getStaffProfile().id).eq("date", businessDateIso());
  if (error) logSyncError("saveMyArrivalChecklist", error);
  return !error;
}


// --- Перенос невыполненных тех. задач (фидбек Никиты 29.11.2026) ---
// Задача, не отмеченная выполненной в свой день, переносится на следующие дни
// той же недели (пн–вс). Отметка ставится на исходную дату задачи. Не сделанные
// до конца недели — автоматический штраф 500 ₽ (бот, понедельник 11:30).

export interface DatedTechTask extends TodayCleaningTask {
  date: string; // исходная дата задачи
  carried: boolean;
}

export function mondayOfIso(dateIso: string): string {
  const [y, m, d] = dateIso.split("-").map(Number);
  const dt = new Date(y, m - 1, d, 12);
  dt.setDate(dt.getDate() - ((dt.getDay() + 6) % 7));
  return localDateIso(dt);
}

export function isTechMarkDone(mark?: TechMark): boolean {
  return !!(mark?.doneAt || mark?.approvedAt);
}

/** Задачи роли на сегодня + невыполненные с прошлых дней этой недели. */
export function getTechTasksWithCarry(roleKey: string, todayIso: string): DatedTechTask[] {
  const today = getTechTasksForRoleOnDate(roleKey, todayIso).map((t) => ({ ...t, date: todayIso, carried: false }));
  const monday = mondayOfIso(todayIso);
  const loaded = techMarksLoaded && techMarksLoaded.from <= monday && techMarksLoaded.to >= todayIso;
  if (!loaded || monday === todayIso) return today;
  const carried: DatedTechTask[] = [];
  const [y, m, d] = monday.split("-").map(Number);
  for (let i = 0; ; i++) {
    const day = localDateIso(new Date(y, m - 1, d + i, 12));
    if (day >= todayIso) break;
    for (const t of getTechTasksForRoleOnDate(roleKey, day)) {
      if (isTechMarkDone(techMarkFor(day, roleKey, t.task))) continue;
      // Та же задача стоит и на сегодня — не дублируем, достаточно сегодняшней.
      if (today.some((x) => x.task === t.task)) continue;
      const [, mm, dd] = day.split("-");
      carried.push({ task: t.task, note: `не сделано ${dd}.${mm} — перенесено`, date: day, carried: true });
    }
  }
  return [...carried, ...today];
}


// --- Табель на выдачу: кто кому платит в периоде (фидбек Никиты 07.12.2026) ---
// Каждому сотруднику периода назначается плательщик (список — в Настройках).
// «К выдаче» у плательщика = на руки его сотрудников + ручные строки
// (остаток, замены, «Аскар −17 400»). «Выдано» = записанные выплаты его
// сотрудникам за период + отмеченные ручные строки. Хранится в payout_plans (0046).

export interface PayoutPlanExtra {
  id: string;
  payer: string;
  label: string;
  amount: number; // может быть отрицательной
  paid?: boolean;
}
export interface PayoutPlan {
  assign: Record<string, string>; // staffId -> плательщик
  extras: PayoutPlanExtra[];
}
export const payoutPlansStore = new Store<Record<string, PayoutPlan>>({});
const emptyPlan = (): PayoutPlan => ({ assign: {}, extras: [] });

export function payoutPlanFor(periodStart: string): PayoutPlan {
  return payoutPlansStore.get()[periodStart] ?? emptyPlan();
}

export async function loadPayoutPlans() {
  if (!isSupabaseConfigured || !supabase) return;
  const { data, error } = await supabase.from("payout_plans").select("period_start, data");
  if (error) return logSyncError("loadPayoutPlans", error);
  const next: Record<string, PayoutPlan> = {};
  for (const r of data ?? []) {
    const d = (r.data ?? {}) as Partial<PayoutPlan>;
    next[String(r.period_start).slice(0, 10)] = { assign: d.assign ?? {}, extras: Array.isArray(d.extras) ? d.extras : [] };
  }
  payoutPlansStore.set(next);
}

export async function savePayoutPlan(periodStart: string, plan: PayoutPlan): Promise<boolean> {
  payoutPlansStore.update((all) => ({ ...all, [periodStart]: plan }));
  if (!isSupabaseConfigured || !supabase) return true;
  const { error } = await supabase
    .from("payout_plans")
    .upsert({ period_start: periodStart, data: plan, updated_at: new Date().toISOString() });
  if (error) logSyncError("savePayoutPlan", error);
  return !error;
}

export function newPayoutExtraId(): string {
  return uid();
}

/**
 * Выплата относится к периоду: явно (period_start, 0048) или, для старых записей,
 * если её дата в самом периоде или до дня выплаты включительно.
 */
export function payoutBelongsToPeriod(p: PayoutRecord, period: PayrollPeriod): boolean {
  if (p.periodStart) return p.periodStart === period.start;
  const d = p.date.slice(0, 10);
  return d >= period.start && d <= period.payoutDate;
}

/** Выплаты сотруднику за период (без переносов). fromCash: только «из кассы» / только остальные. */
export function paidForPeriod(staffId: string, period: PayrollPeriod, fromCash = false): number {
  return listPayoutsForStaff(staffId)
    .filter((p) => p.kind !== "carry" && payoutBelongsToPeriod(p, period) && !!p.fromCash === fromCash)
    .reduce((sum, p) => sum + p.amount, 0);
}

// --- Округление ЗП до 100 ₽ вниз с переносом остатка (фидбек Никиты 07.12.2026) ---
// К выплате = (на руки + перенос с прошлой выплаты − выданное из кассы), округлённое
// до 100 ₽ в меньшую сторону. Остаток (<100 ₽) при выплате фиксируется как перенос:
// запись carry +N в этом периоде и −N в следующем (в расходы не попадает).

export interface StaffSettlement {
  net: number; // на руки за период
  carryIn: number; // перенос с прошлой выплаты
  toPay: number; // net + carryIn
  payable: number; // toPay, округлённое до 100 ₽ вниз («начислено»)
  cash: number; // аванс наличкой из кассы (без НДФЛ)
  white: number; // белая ЗП за период (банк), из карточки сотрудника
  paid: number; // выдано плательщиками (выплаты и авансы, без кассы)
  carryOut: number; // уже зафиксированный перенос на следующую выплату
  carryPending: number; // перенос, который зафиксируется при выплате
  advances: number; // всё выданное авансом: наличка, прочие авансы, белая ЗП (без НДФЛ)
  cardPaid: number; // уже выплаченная на карты ЗП (с НДФЛ)
  remaining: number; // payable − advances − cardPaid: уйдёт на карты
}

/** Белая ЗП сотрудника за период (если задана и действует с этого периода). */
export function whiteSalaryFor(staffId: string, period: PayrollPeriod): number {
  const s = staffDirectoryStore.get().find((x) => x.id === staffId);
  if (!s?.whiteSalary) return 0;
  if (s.whiteSalaryFrom && period.start < s.whiteSalaryFrom) return 0;
  return s.whiteSalary;
}

export function staffSettlement(staffId: string, period: PayrollPeriod, net: number): StaffSettlement {
  const list = listPayoutsForStaff(staffId).filter((p) => payoutBelongsToPeriod(p, period));
  const sum = (f: (p: PayoutRecord) => boolean) => list.filter(f).reduce((a, p) => a + p.amount, 0);
  const carryIn = -sum((p) => p.kind === "carry" && p.amount < 0);
  const carryOut = sum((p) => p.kind === "carry" && p.amount > 0);
  const cash = sum((p) => p.kind !== "carry" && !!p.fromCash);
  const paid = sum((p) => p.kind !== "carry" && !p.fromCash);
  const toPay = Math.round(net + carryIn);
  const payable = Math.max(0, Math.floor(toPay / 100) * 100);
  const white = payable > 0 ? Math.min(whiteSalaryFor(staffId, period), payable) : 0;
  const carryPending = carryOut > 0 ? 0 : Math.max(0, toPay - payable);
  const otherAdvances = sum((p) => p.kind === "advance" && !p.fromCash);
  const advances = Math.min(payable, cash + otherAdvances + white);
  const cardPaid = Math.min(payable - advances, paid - otherAdvances);
  return { net, carryIn, toPay, payable, cash, white, paid, carryOut, carryPending, advances, cardPaid, remaining: payable - advances - cardPaid };
}

/**
 * Итоги периода: на руки как есть, на руки с округлением (по сотрудникам, до 100 ₽ вниз
 * с переносом), НДФЛ только с того, что идёт на карты (без авансов и белой ЗП), итого.
 */
export function computePeriodTotals(period: PayrollPeriod, staff: { staffId: string; netTotal: number }[]) {
  let net = 0;
  let rounded = 0;
  let advances = 0;
  for (const s of staff) {
    const st = staffSettlement(s.staffId, period, s.netTotal);
    net += s.netTotal;
    rounded += st.payable;
    advances += st.advances;
  }
  const ndfl = computeNdflOnTop(rounded - advances);
  return { net, rounded, advances, ndfl, gross: rounded + ndfl };
}

function nextPayrollPeriod(period: PayrollPeriod): PayrollPeriod {
  const { year, month, day } = monthDayFromIso(period.end);
  return getPayrollPeriodForDate(ymd(year, month, day + 1));
}

/**
 * «Выдано»: записать выплату на остаток (кратно 100 ₽) и зафиксировать перенос
 * копеек на следующую выплату. amount — если выдали не всю сумму.
 */
export function settleStaffPeriod(staffId: string, period: PayrollPeriod, net: number, amount?: number, note?: string) {
  const s = staffSettlement(staffId, period, net);
  const today = new Date().toISOString().slice(0, 10);
  const value = amount ?? s.remaining;
  if (value > 0) addPayout(staffId, value, today, note || `ЗП ${period.label}`, "salary", false, period.start);
  if (s.carryPending > 0) {
    addPayout(staffId, s.carryPending, today, "Перенос на следующую выплату", "carry", false, period.start);
    addPayout(staffId, -s.carryPending, today, `Перенос с выплаты ${period.label}`, "carry", false, nextPayrollPeriod(period).start);
  }
}

/** Предыдущий период (для «как в прошлый раз»). */
export function previousPayrollPeriodStart(periodStart: string): string {
  return previousPayrollPeriod(getPayrollPeriodForDate(periodStart)).start;
}


/**
 * Фикс. начисления сотрудника за зарплатный период (в сумме на период):
 * раз в 2 недели — вся сумма, раз в неделю — ×2, раз в месяц — половина.
 * Начисляются с периода, в котором их завели (created_at).
 */
export function fixedAccrualsForPeriod(staffId: string, period: PayrollPeriod): FixedAccrual[] {
  return listFixedAccrualsForStaff(staffId)
    .filter((f) => !f.createdAt || f.createdAt.slice(0, 10) <= period.end)
    .map((f) => ({ ...f, amount: f.cadence === "weekly" ? f.amount * 2 : f.cadence === "monthly" ? Math.round(f.amount / 2) : f.amount }));
}
