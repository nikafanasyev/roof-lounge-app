// Доменные типы Roof Lounge mini-app.
// Форма объектов рассчитана на прямой маппинг в таблицы Supabase (см. supabase/migrations).

export type Role = "master" | "staff" | "manager";

export interface Guest {
  id: string;
  displayName: string;
  avatarUrl?: string;
  badges?: string[]; // например ["VIP"], аналог бейджей "Boss"/"100%" в референсе
  tableTelegramId?: string; // для связки с Telegram, без телефона

  // Самостоятельная регистрация гостя по QR на столе (см. screens/guest/) —
  // отдельная личность от staff/мастера, авторизация по телефону без
  // SMS-кода на старте (см. обсуждение с Никитой 11.10.2026).
  phone?: string;
  birthDate?: string; // ISO-дата
  lastName?: string; // Фамилия — отдельно от displayName, нужна для создания клиента в Quick Resto
  firstName?: string; // Имя
  middleName?: string; // Отчество — нужна для создания клиента в Quick Resto
  gender?: "male" | "female"; // Quick Resto требует пол при создании клиента crm.customer
  loyaltyCode?: string; // короткий код для QR лояльности и ручного ввода на кассе — работает только внутри приложения
  quickrestoCustomerId?: number; // id клиента в Quick Resto, если карта уже создана там
  quickrestoQrKey?: string; // QR-идентификатор, который реально сканируется на кассе Quick Resto (см. supabase/migrations/0016_loyalty_card_requests.sql)
  bonusPoints?: number;
  lastVisitAt?: string; // ISO-дата последнего визита (обновляется при открытии гостевого экрана)

  // Активный визит — стол и момент начала, если гость сейчас на месте;
  // NULL/undefined = визита нет. Завершается вручную сотрудником или
  // автоматически при закрытии смены заведения (см. supabase/migrations/0010_guest_visits.sql).
  activeTableNumber?: number;
  activeVisitStartedAt?: string;

  // Вкусовой профиль
  tasteDirections?: AromaDirection[]; // направления ароматов, которые нравятся
  likedAromaIds?: string[]; // минимум 3 при заполнении квиза
  dislikedAromaIds?: string[];
}

// 11 направлений ароматов для вкусового квиза гостя (см. supabase/migrations/0006_guest_profile.sql).
export type AromaDirection =
  | "fruit"
  | "berry"
  | "dessert"
  | "herbal"
  | "spice"
  | "tea"
  | "alcohol"
  | "perfume"
  | "drinks"
  | "gastro"
  | "non_aromatic";

export const AROMA_DIRECTION_LABELS: Record<AromaDirection, string> = {
  fruit: "Фрукты",
  berry: "Ягоды",
  dessert: "Десертное",
  herbal: "Травянистое",
  spice: "Пряное",
  tea: "Чайное",
  alcohol: "Алкогольное",
  perfume: "Парфюм",
  drinks: "Напитки",
  gastro: "Гастрономия",
  non_aromatic: "Неароматика",
};

// Справочник ароматов для вкусового квиза — обобщённые названия ("малина",
// "сандал"), не привязанные к конкретному бренду табака (ту задачу решает
// Flavor ниже, для мастера при сборке микса).
export interface AromaTag {
  id: string;
  name: string;
  direction: AromaDirection;
  custom?: boolean; // добавлен гостем вручную, если своего аромата не было в списке
}

export interface Flavor {
  id: string;
  brand: string;
  name: string;
  code: string; // номер позиции, как "077"
  categories: string[]; // теги вкуса, например ["Фруктовый", "Цитрусовый"] — основа для taste_profile
  strength?: string; // крепость по каталогу поставщика, например "Выше среднего" — справочно для мастера
}

export interface MixItem {
  flavorId: string;
  sharePercent: number;
}

export interface Mix {
  id: string;
  guestId: string;
  masterId: string;
  masterName: string;
  title: string;
  coverEmoji: string; // вместо фото для прототипа
  items: MixItem[];
  strength: number; // 1-5, считается из состава
  bowlType?: string;
  density?: string;
  masterNote?: string; // приватная техническая заметка
  description?: string; // художественное описание для гостя
  tags: string[];
  createdAt: string;
  rating?: number; // 1-5, если гость оценил
}

export interface StaffMember {
  id: string;
  name: string;
  role: Role;
}

export type ServiceCallType = "waiter" | "bill" | "help" | "master" | "discount";
export type ServiceCallStatus = "open" | "resolved";

export interface ServiceCall {
  id: string;
  tableNumber: number;
  type: ServiceCallType;
  status: ServiceCallStatus;
  createdAt: string;
  resolvedAt?: string;
  guestId?: string; // кто вызвал, если гость был авторизован (см. screens/guest/)
}

export interface ChecklistItem {
  id: string;
  label: string;
  done: boolean;
  section?: string; // заголовок группы пунктов внутри чек-листа, например "Открытие рабочей зоны"
}

export type ShiftStatus = "closed" | "open";

// Смена одна на заведение (венью-статус приходит из Quick Resto), но с двумя
// одновременными "универсалами" на смене у каждого — свой чек-лист:
// один отвечает за бар, второй за кальянную зону. См.
// claude/quickresto-shift-integration.md и роли ниже.
export type StaffRole = "bar" | "hookah";

// Рабочая роль в графике и начислениях — шире StaffRole (чек-листы смены есть
// пока только у бара и кальянов): кухня и клининг добавлены 12.11.2026,
// чек-листы им заполним позже.
export type WorkRole = "bar" | "hookah" | "kitchen" | "cleaning" | "waiter";

export interface RoleChecklists {
  openChecklist: ChecklistItem[];
  closeChecklist: ChecklistItem[];
  /** Запись shifts, в которой открыта эта зона (закрытие пишется туда же). */
  rowId?: string;
  /** id сотрудника, открывшего зону — по нему (а не по имени) решаем, кто может закрыть. */
  openedById?: string;
  openedBy?: string;
  openedAt?: string;
  closedBy?: string;
  closedAt?: string;
}

export interface Shift {
  id: string;
  status: ShiftStatus;
  openedBy?: string;
  openedAt?: string;
  closedBy?: string;
  closedAt?: string;
  bar: RoleChecklists;
  hookah: RoleChecklists;
  handoverNote?: string;
  // Фото открытия/закрытия смены НЕ хранится в этой записи — оно загружается
  // в Storage, бот пересылает его руководителю в Telegram и сразу удаляет
  // (см. data/repo.ts uploadAndNotifyShiftPhoto и supabase/migrations/0002).
}

export type ProblemCategory =
  | "hall"
  | "equipment"
  | "plumbing"
  | "electric"
  | "register"
  | "furniture"
  | "other";

export type ProblemStatus = "open" | "in_progress" | "done";

export interface Problem {
  id: string;
  category: ProblemCategory;
  description: string;
  reportedBy: string;
  createdAt: string;
  status: ProblemStatus;
  assignee?: string;
}

export type TaskPriority = "critical" | "high" | "medium" | "low";
export type TaskStatus = "created" | "in_progress" | "done";

export interface Task {
  id: string;
  title: string;
  /** YYYY-MM-DD */
  dueDate?: string;
  priority: TaskPriority;
  status: TaskStatus;
  assigneeId?: string; // ответственный (staff.id)
  helperIds: string[]; // помощники (staff.id)
  createdById?: string;
  done: boolean; // = status === "done", оставлено для совместимости со "Сводкой"
}

export interface WaitlistEntry {
  id: string;
  guestName: string;
  partySize: number;
  createdAt: string;
}

// --- Личный кабинет сотрудника ---

// Модель ЗП у каждого сотрудника своя и назначается руководителем:
// фиксированная ставка за смену, процент от выручки смены, либо
// комбинация — фиксированная часть + процент от выручки (например,
// "1000 + 15%").
export type SalaryModelType = "fixed" | "percent" | "fixed_plus_percent";

export type SalaryModel =
  | { type: "fixed"; value: number } // ₽ за смену
  | { type: "percent"; value: number } // % от выручки смены
  | { type: "fixed_plus_percent"; base: number; percent: number }; // ₽ за смену + % от выручки

export interface StaffProfile {
  id: string;
  name: string;
  photoUrl?: string;
  // Телефон приходит из Telegram (шаринг контакта), почта и медкнижка —
  // заполняются руководителем. Сотрудник эти поля не редактирует.
  phone?: string;
  email?: string;
  medicalBookNumber?: string;
  medicalBookExpiry?: string; // ISO-дата, до какого числа действует медкнижка
  hiredAt: string; // ISO-дата трудоустройства, отсюда считается выслуга лет
  salaryModel: SalaryModel;
  role?: WorkRole; // основная зона ответственности на смене (бар/кальяны/кухня/клининг), для карточки в разделе "Сотрудники" у руководителя
  position?: string; // должность (администратор, управляющий и т.п.) — свободный текст с подсказками, отдельно от роли на смене
  telegramId?: number; // для вывода из рабочего чата при увольнении (см. apps/bot/src/notify.ts watchStaffArchived)
  whiteSalary?: number; // белая ЗП за период (банк), вычитается из «к выдаче» (0050)
  whiteSalaryFrom?: string; // с какого зарплатного периода действует
  archived?: boolean; // "уволен" — сотрудник скрыт из списков и выбора в графике, но вся история ЗП сохраняется (см. 0012_salary_screen.sql)
}

// Фиксированные начисления вне сменной сетки — не привязаны к выручке
// конкретной смены (например, доплата руководителю раз в 2 недели). Экран
// "Зарплата" показывает их отдельным блоком от начислений по сменам.
export type FixedAccrualCadence = "weekly" | "biweekly" | "monthly";

export interface FixedAccrual {
  id: string;
  staffId: string;
  amount: number;
  cadence: FixedAccrualCadence;
  label?: string;
  active: boolean;
  createdAt?: string; // с какого периода начисляется
}

export type StaffInviteStatus = "pending" | "sent" | "failed";

export interface StaffInvite {
  id: string;
  fullName: string;
  phone?: string;
  telegramId?: string;
  status: StaffInviteStatus;
  inviteLink?: string;
  error?: string;
  createdAt: string;
}

export interface ShiftPayrollEntry {
  id: string;
  staffId: string; // на чей счёт эта смена — раньше зарплата считалась только "для себя", теперь на сотрудника
  date: string; // ISO-дата смены
  revenue: number; // выручка за смену, ₽
  salary: number; // начислено сотруднику за смену, ₽
  role?: WorkRole; // за какую зону отвечал в эту смену (для отображения в разделе "Сотрудники")
}

// Выплаты происходят не по сменам, а за период (например раз в две недели) —
// отдельная запись на каждую фактическую выплату.
export interface PayoutRecord {
  id: string;
  staffId: string;
  date: string; // ISO-дата выплаты
  amount: number;
  note?: string; // например "за первую половину августа"
  kind?: "salary" | "advance" | "carry"; // аванс виден в зарплате, но не попадает в расходы; carry — перенос копеек (<100 ₽) на следующую выплату
  periodStart?: string; // за какой зарплатный период (0048); без него — по дате выплаты
  fromCash?: boolean; // выдано из кассы заведения, а не плательщиком из табеля (0047)
  deletedAt?: string; // удалён (не учитывается), см. 0042
  deletedByName?: string;
  deleteReason?: string;
}

export type AdjustmentType = "fine" | "bonus";

export interface Adjustment {
  id: string;
  staffId: string;
  type: AdjustmentType;
  amount: number; // ₽, всегда положительное число
  reason: string;
  date: string; // ISO-дата
  // Удаление не жёсткое (DELETE), а пометка — запись остаётся для аудита
  // (кто и почему отменил начисление), см. 0014_soft_delete_adjustments.sql.
  // Удалённые записи не входят в расчёт ЗП (listAdjustmentsForStaff их
  // отфильтровывает), но видны зачёркнутыми в "Штрафы".
  deletedAt?: string;
  deletedByName?: string;
  deleteReason?: string;
}

// Расходы заведения — ручной ввод руководителем (закупки, аренда, ремонт и
// т.п.), см. 0017_expenses.sql. Мягкое удаление — тот же принцип, что у
// Adjustment выше: запись остаётся для аудита, но не считается в сумме.
export interface Expense {
  id: string;
  amount: number; // ₽
  category: string; // свободный текст — см. комментарий в 0017_expenses.sql
  supplier?: string; // см. 0018_expenses_supplier.sql
  department?: string; // Бар/Кухня/Кальян/Общее — см. 0020_expense_department_and_incomes.sql
  note?: string;
  createdByName?: string; // кто провёл запись
  date: string; // ISO-дата
  deletedAt?: string;
  deletedByName?: string;
  deleteReason?: string;
}

/**
 * Доходы — ручной учёт, отдельно от автоматической выручки из Quick Resto
 * (см. 0020_expense_department_and_incomes.sql и запрос Никиты 12.11.2026).
 */
export interface Income {
  id: string;
  amount: number; // ₽
  category: string; // свободный текст, подсказки в Expenses.tsx
  note?: string;
  createdByName?: string; // кто провёл запись
  date: string; // ISO-дата
  deletedAt?: string;
  deletedByName?: string;
  deleteReason?: string;
}

// График теперь составляет руководитель заранее (кто на какой роли в какой
// день) — это и есть источник истины для начисления ЗП: на следующий день
// бот сверяет график с тем, кто реально работал по Quick Resto (см.
// apps/bot/src/quickresto.ts processScheduledDate), а не пытается угадывать
// роль в реальном времени по действиям в чек-листе.
export interface ScheduleEntry {
  id: string;
  staffId: string;
  role: WorkRole;
  date: string; // ISO-дата (день, на который выставлена смена)
  startTime: string; // "18:00"
  endTime: string; // "02:00"
}

// Расхождение графика с тем, что реально показал Quick Resto на следующий
// день — начисление отложено, руководитель разрешает его вручную (см.
// PayrollIssues.tsx / resolvePayrollIssue в data/repo.ts).
export interface PayrollIssue {
  id: string;
  date: string; // ISO-дата
  role: WorkRole;
  expectedStaffId: string; // кто был по графику
  actualStaffIds: string[]; // кто реально работал по Quick Resto в этот день (может быть пусто)
  revenue: number; // выручка по этой роли за день, уже посчитана и ждёт начисления
  resolved: boolean;
}

export type PayrollRecalcStatus = "pending" | "done" | "failed";

export interface PayrollRecalcRequest {
  id: string;
  date: string; // ISO-дата
  status: PayrollRecalcStatus;
  result?: string;
  createdAt: string;
}

export interface KnowledgeArticle {
  id: string;
  category: string;
  title: string;
  body: string; // краткий текст-заглушка, наполняется реальным контентом позже
  /** YYYY-MM-DD — когда статью последний раз правили (показывается под заголовком, если задано) */
  updatedAt?: string;
}

export interface Tip {
  id: string;
  staffId: string;
  amount: number;
  /** YYYY-MM-DD */
  date: string;
  note?: string;
}

export interface FlavorProposal {
  id: string;
  brand: string;
  name: string;
  note?: string;
  proposedByName?: string;
  status: "pending" | "approved" | "rejected";
  createdAt: string;
}

export interface LateProposal {
  id: string;
  staffId: string;
  date: string; // YYYY-MM-DD (бизнес-день)
  role: WorkRole;
  arrivedAt: string;
  amount: number;
  reason: string;
  status: "pending" | "applied" | "dismissed";
}
