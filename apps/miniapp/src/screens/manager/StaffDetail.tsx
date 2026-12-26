import { NameEditor } from "@/components/NameEditor";
import { useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { useStore } from "@/data/useStore";
import {
  addPayout,
  archiveStaff,
  getPayrollPeriodForDate,
  recalcStaffPayrollFrom,
  listPayoutsForStaff,
  listAllPayoutsForStaff,
  deletePayout,
  payoutsStore,
  computeAverageSalaryPerShift,
  computeEarnedThisCalendarMonthForStaff,
  computePayrollSummaryForStaff,
  createFixedAccrual,
  fixedAccrualsStore,
  formatFixedAccrualCadence,
  formatSalaryModel,
  getStaffProfileById,
  listActivePayrollPeriodSummariesForStaff,
  listFixedAccrualsForStaff,
  listShiftPayrollByMonthForStaff,
  listStaffDirectory,
  reassignShiftPayroll,
  removeFixedAccrual,
  setStaffWhiteSalary,
  shiftPayrollStore,
  staffDirectoryStore,
  updateStaffProfileById,
  uploadStaffPhoto,
  yearsOfService,
} from "@/data/repo";
import PayrollPeriods from "@/components/PayrollPeriods";
import { FinesList } from "@/components/FinesList";
import { ROLE_LABELS, WORK_ROLES, ROLE_COLORS, POSITION_SUGGESTIONS } from "@/lib/roles";
import type { FixedAccrualCadence, SalaryModel, SalaryModelType, WorkRole } from "@/types";

const SALARY_TYPE_LABELS: Record<SalaryModelType, string> = {
  fixed: "Фиксированная ставка за смену",
  percent: "Процент от выручки",
  fixed_plus_percent: "Ставка + процент",
};

function money(n: number): string {
  return n.toLocaleString("ru-RU") + " ₽";
}

function formatTenure(hiredAt: string): string {
  const { years, months } = yearsOfService(hiredAt);
  const parts: string[] = [];
  if (years > 0) parts.push(`${years} г.`);
  parts.push(`${months} мес.`);
  return parts.join(" ");
}

function formatExpiry(iso?: string): string {
  if (!iso) return "не указано";
  return new Date(iso).toLocaleDateString("ru-RU", { day: "2-digit", month: "2-digit", year: "numeric" });
}

/**
 * Карточка одной начисленной смены + переназначение на другого сотрудника —
 * на случай, если в графике была замена, а бот успел начислить не тому (см.
 * reassignShiftPayroll в data/repo.ts). Выручка переносится как есть,
 * сумма пересчитывается по salary_model выбранного сотрудника.
 */
function ShiftRow({ id, staffId, date, role, revenue, salary }: { id: string; staffId: string; date: string; role?: WorkRole; revenue: number; salary: number }) {
  const [open, setOpen] = useState(false);
  const staff = listStaffDirectory();
  const others = staff.filter((s) => s.id !== staffId);
  const [pick, setPick] = useState(() => others[0]?.id ?? "");

  return (
    <div className="card">
      <div className="card-row">
        <div>
          <div style={{ fontWeight: 700 }}>
            {new Date(date).toLocaleDateString("ru-RU", { day: "2-digit", month: "2-digit" })}
            {role ? ` · ${ROLE_LABELS[role]}` : ""}
          </div>
          <div className="muted" style={{ fontSize: 12 }}>
            выручка {money(revenue)}
          </div>
        </div>
        <div style={{ textAlign: "right" }}>
          <div style={{ fontWeight: 700, color: "var(--accent)" }}>{money(salary)}</div>
          <button
            className="muted"
            style={{ background: "none", border: "none", padding: 0, fontSize: 12, textDecoration: "underline", cursor: "pointer" }}
            onClick={() => setOpen((v) => !v)}
          >
            {open ? "отмена" : "переназначить"}
          </button>
        </div>
      </div>
      {open && (
        <div style={{ display: "flex", gap: 8, marginTop: 10 }}>
          <select style={{ flex: 1 }} value={pick} onChange={(e) => setPick(e.target.value)}>
            {others.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
          <button
            className="btn primary"
            style={{ width: "auto", padding: "11px 16px" }}
            disabled={!pick}
            onClick={() => {
              reassignShiftPayroll(id, pick);
              setOpen(false);
            }}
          >
            Перенести
          </button>
        </div>
      )}
    </div>
  );
}

/** Модель ЗП, роль на смене и контакты — редактируются прямо здесь, без отдельного экрана (см. запрос Никиты 13.10.2026). */
function EditableCard({ staffId, profile }: { staffId: string; profile: ReturnType<typeof getStaffProfileById> }) {
  if (!profile) return null;
  const currentTelegramId = profile.telegramId;
  const [editing, setEditing] = useState(false);
  const [role, setRole] = useState<WorkRole | "">(profile.role ?? "");
  const [position, setPosition] = useState(profile.position ?? "");
  const [phone, setPhone] = useState(profile.phone ?? "");
  const [email, setEmail] = useState(profile.email ?? "");
  const [telegramId, setTelegramId] = useState(currentTelegramId != null ? String(currentTelegramId) : "");
  const [telegramIdError, setTelegramIdError] = useState<string | null>(null);
  const [salaryType, setSalaryType] = useState<SalaryModelType>(profile.salaryModel.type);
  const [salaryValue, setSalaryValue] = useState(String(profile.salaryModel.type === "fixed_plus_percent" ? profile.salaryModel.base : profile.salaryModel.value));
  const [salaryPercent, setSalaryPercent] = useState(String(profile.salaryModel.type === "fixed_plus_percent" ? profile.salaryModel.percent : ""));
  // После смены модели ЗП — предложить пересчитать уже начисленные смены текущего периода.
  const [recalcModel, setRecalcModel] = useState<SalaryModel | null>(null);
  const [recalcResult, setRecalcResult] = useState<string | null>(null);
  const periodStart = getPayrollPeriodForDate(new Date().toISOString().slice(0, 10)).start;

  async function save() {
    let salaryModel: SalaryModel;
    if (salaryType === "fixed") salaryModel = { type: "fixed", value: Number(salaryValue) || 0 };
    else if (salaryType === "percent") salaryModel = { type: "percent", value: Number(salaryValue) || 0 };
    else salaryModel = { type: "fixed_plus_percent", base: Number(salaryValue) || 0, percent: Number(salaryPercent) || 0 };

    const trimmedTelegramId = telegramId.trim();
    const telegramIdChanged = trimmedTelegramId !== (currentTelegramId != null ? String(currentTelegramId) : "");
    if (telegramIdChanged && trimmedTelegramId && !/^\d+$/.test(trimmedTelegramId)) {
      setTelegramIdError("Telegram ID — это число (см. у @userinfobot), без букв и пробелов");
      return;
    }

    const result = await updateStaffProfileById(staffId, {
      role: role || undefined,
      position: position.trim(),
      phone: phone.trim() || undefined,
      email: email.trim() || undefined,
      salaryModel,
      ...(telegramIdChanged && trimmedTelegramId ? { telegramId: Number(trimmedTelegramId) } : {}),
    });
    if (result?.error === "duplicate_telegram_id") {
      setTelegramIdError("Этот Telegram ID уже привязан к другому сотруднику — проверь, не дублируется ли карточка");
      return;
    }
    if (result?.error) {
      setTelegramIdError("Не получилось сохранить — попробуй ещё раз");
      return;
    }
    setTelegramIdError(null);
    setEditing(false);
    if (JSON.stringify(salaryModel) !== JSON.stringify(profile!.salaryModel)) {
      setRecalcModel(salaryModel);
      setRecalcResult(null);
    }
  }

  if (!editing) {
    return (
      <div className="card">
        <div className="card-row">
          <span className="muted">Стаж</span>
          <span>{formatTenure(profile.hiredAt)}</span>
        </div>
        <div className="card-row" style={{ marginTop: 8 }}>
          <span className="muted">Роль на смене</span>
          <span>{profile.role ? ROLE_LABELS[profile.role] : "не задана"}</span>
        </div>
        <div className="card-row" style={{ marginTop: 8 }}>
          <span className="muted">Должность</span>
          <span>{profile.position || "не указана"}</span>
        </div>
        <div className="card-row" style={{ marginTop: 8 }}>
          <span className="muted">Телефон</span>
          <span>{profile.phone || "не указан"}</span>
        </div>
        <div className="card-row" style={{ marginTop: 8 }}>
          <span className="muted">Почта</span>
          <span>{profile.email || "не указана"}</span>
        </div>
        <div className="card-row" style={{ marginTop: 8 }}>
          <span className="muted">Telegram ID</span>
          <span>{profile.telegramId ?? "не указан"}</span>
        </div>
        <div className="card-row" style={{ marginTop: 8 }}>
          <span className="muted">Модель ЗП</span>
          <span>{formatSalaryModel(profile)}</span>
        </div>
        <button className="btn secondary" style={{ marginTop: 12, padding: "8px 12px", fontSize: 13 }} onClick={() => setEditing(true)}>
          Изменить
        </button>
        {!recalcModel && recalcStaffPayrollFrom(staffId, profile.salaryModel, periodStart, true) > 0 && (
          <div style={{ marginTop: 12, borderTop: "1px solid var(--border)", paddingTop: 10 }}>
            <div style={{ fontSize: 14 }}>
              {recalcStaffPayrollFrom(staffId, profile.salaryModel, periodStart, true)} смен(ы) текущего периода начислены не по текущей модели ЗП.
            </div>
            <button
              className="btn secondary"
              style={{ marginTop: 8, padding: "8px 12px", fontSize: 13 }}
              onClick={() => {
                const n = recalcStaffPayrollFrom(staffId, profile.salaryModel, periodStart);
                setRecalcResult(`Пересчитано смен: ${n}`);
              }}
            >
              Пересчитать по текущей модели
            </button>
          </div>
        )}
        {recalcModel && (
          <div style={{ marginTop: 12, borderTop: "1px solid var(--border)", paddingTop: 10 }}>
            <div style={{ fontSize: 14 }}>
              Модель ЗП изменена. Уже начисленные смены считаются по старой — пересчитать смены с{" "}
              {new Date(`${periodStart}T12:00:00`).toLocaleDateString("ru-RU", { day: "2-digit", month: "long" })} по новой модели?
            </div>
            <div className="btn-row" style={{ marginTop: 8 }}>
              <button
                className="btn primary"
                onClick={() => {
                  const n = recalcStaffPayrollFrom(staffId, recalcModel, periodStart);
                  setRecalcResult(n ? `Пересчитано смен: ${n}` : "Пересчитывать нечего — суммы уже совпадают");
                  setRecalcModel(null);
                }}
              >
                Пересчитать
              </button>
              <button className="btn secondary" onClick={() => setRecalcModel(null)}>
                Не надо
              </button>
            </div>
          </div>
        )}
        {recalcResult && <div className="muted" style={{ fontSize: 13, marginTop: 8 }}>{recalcResult}</div>}
      </div>
    );
  }

  return (
    <div className="card">
      <div className="eyebrow">Роль на смене</div>
      <select value={role} onChange={(e) => setRole(e.target.value as WorkRole | "")} style={{ marginBottom: 10 }}>
        <option value="">не задана</option>
        {WORK_ROLES.map((r) => (
          <option key={r} value={r}>
            {ROLE_LABELS[r]}
          </option>
        ))}
      </select>

      <div className="eyebrow">Должность</div>
      <input type="text" value={position} onChange={(e) => setPosition(e.target.value)} placeholder="Например: администратор" style={{ marginBottom: 8 }} />
      <div className="chip-row" style={{ marginTop: 0, marginBottom: 10 }}>
        {POSITION_SUGGESTIONS.map((p) => (
          <button key={p} type="button" className={`chip${position === p ? " accent" : ""}`} style={{ cursor: "pointer" }} onClick={() => setPosition(p)}>
            {p}
          </button>
        ))}
      </div>

      <div className="eyebrow">Телефон</div>
      <input type="tel" value={phone} onChange={(e) => setPhone(e.target.value)} style={{ marginBottom: 10 }} />

      <div className="eyebrow">Почта</div>
      <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} style={{ marginBottom: 10 }} />

      <div className="eyebrow">Telegram ID</div>
      <input
        type="text"
        inputMode="numeric"
        value={telegramId}
        onChange={(e) => {
          setTelegramId(e.target.value);
          setTelegramIdError(null);
        }}
        placeholder="Например: 123456789"
        style={{ marginBottom: telegramIdError ? 4 : 10 }}
      />
      {telegramIdError && (
        <div className="muted" style={{ fontSize: 12, color: "var(--danger, #c0392b)", marginBottom: 10 }}>
          {telegramIdError}
        </div>
      )}
      {/*
        Чтобы узнать свой числовой Telegram ID, сотрудник пишет любому
        боту-"узнавалке" (например, @userinfobot) — он сразу присылает
        число в ответ. Задавать его здесь заранее стоит, когда карточка
        сотрудника уже существует (ЗП/график/история), а он пока не
        открывал приложение сам — так первое открытие подвяжется к этой же
        карточке, а не создаст дубликат (см. обсуждение с Никитой
        09.11.2026).
      */}

      <div className="eyebrow">Модель ЗП</div>
      <select value={salaryType} onChange={(e) => setSalaryType(e.target.value as SalaryModelType)} style={{ marginBottom: 8 }}>
        <option value="percent">{SALARY_TYPE_LABELS.percent}</option>
        <option value="fixed">{SALARY_TYPE_LABELS.fixed}</option>
        <option value="fixed_plus_percent">{SALARY_TYPE_LABELS.fixed_plus_percent}</option>
      </select>
      <div style={{ display: "flex", gap: 8, marginBottom: 10 }}>
        <input
          type="number"
          value={salaryValue}
          onChange={(e) => setSalaryValue(e.target.value)}
          placeholder={salaryType === "percent" ? "% от выручки" : "₽ за смену"}
          style={{ flex: 1 }}
        />
        {salaryType === "fixed_plus_percent" && (
          <input type="number" value={salaryPercent} onChange={(e) => setSalaryPercent(e.target.value)} placeholder="% от выручки" style={{ flex: 1 }} />
        )}
      </div>

      <div className="btn-row">
        <button className="btn secondary" onClick={() => setEditing(false)}>
          Отмена
        </button>
        <button className="btn primary" onClick={save}>
          Сохранить
        </button>
      </div>
    </div>
  );
}

/** Авансы и выплаты: аванс уменьшает «к выплате», но в расходы не попадает. */
function AdvancesCard({ staffId }: { staffId: string }) {
  useStore(payoutsStore);
  const payouts = listPayoutsForStaff(staffId);
  const history = listAllPayoutsForStaff(staffId);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [deleteReason, setDeleteReason] = useState("");
  const [open, setOpen] = useState(false);
  const [amount, setAmount] = useState("");
  const [date, setDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [note, setNote] = useState("");
  const [fromCash, setFromCash] = useState(false);
  const advancesThisMonth = payouts
    .filter((p) => p.kind === "advance" && p.date.slice(0, 7) === new Date().toISOString().slice(0, 7))
    .reduce((a, p) => a + p.amount, 0);

  return (
    <div className="card">
      <div className="card-row">
        <div className="eyebrow" style={{ margin: 0 }}>Авансы и выплаты</div>
        {!open && (
          <button className="btn secondary" style={{ width: "auto", padding: "6px 12px", fontSize: 13 }} onClick={() => setOpen(true)}>
            + Аванс
          </button>
        )}
      </div>
      {advancesThisMonth > 0 && (
        <div className="muted" style={{ fontSize: 13, marginTop: 6 }}>
          Авансов в этом месяце: {money(advancesThisMonth)}
        </div>
      )}
      {open && (
        <div style={{ marginTop: 10 }}>
          <input type="number" inputMode="numeric" placeholder="Сумма аванса, ₽" value={amount} onChange={(e) => setAmount(e.target.value)} style={{ marginBottom: 8 }} />
          <input type="date" value={date} onChange={(e) => setDate(e.target.value)} style={{ marginBottom: 8 }} />
          <input type="text" placeholder="Комментарий (необязательно)" value={note} onChange={(e) => setNote(e.target.value)} style={{ marginBottom: 8 }} />
          <label style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 14, marginBottom: 8 }}>
            <input type="checkbox" checked={fromCash} onChange={(e) => setFromCash(e.target.checked)} />
            Выдано из кассы (например, расчёт при увольнении)
          </label>
          <div className="muted" style={{ fontSize: 12, marginBottom: 8 }}>
            Аванс уменьшит «к выплате» в зарплате, но не попадёт в расходы.{fromCash ? " Из кассы — не попадёт и в табель на выдачу у плательщиков." : ""}
          </div>
          <div className="btn-row">
            <button
              className="btn primary"
              disabled={!(Number(amount) > 0)}
              onClick={() => {
                addPayout(staffId, Math.round(Number(amount)), date, note.trim() || undefined, "advance", fromCash);
                setAmount("");
                setFromCash(false);
                setNote("");
                setOpen(false);
              }}
            >
              Выдать аванс
            </button>
            <button className="btn secondary" onClick={() => setOpen(false)}>
              Отмена
            </button>
          </div>
        </div>
      )}
      {history.length > 0 && (
        <div style={{ marginTop: 10 }}>
          {history.slice(0, 10).map((p) => {
            const removed = Boolean(p.deletedAt);
            return (
              <div key={p.id} style={{ borderTop: "1px solid var(--border)", padding: "6px 0", fontSize: 14 }}>
                <div className="card-row" style={{ opacity: removed ? 0.5 : 1 }}>
                  <span>
                    {new Date(`${p.date.slice(0, 10)}T12:00:00`).toLocaleDateString("ru-RU", { day: "2-digit", month: "2-digit" })}{" "}
                    <span className={`chip ${p.kind === "advance" && !removed ? "accent" : ""}`} style={{ fontSize: 11, marginLeft: 4 }}>
                      {p.kind === "advance" ? "аванс" : p.kind === "carry" ? "перенос" : "выплата"}
                    </span>
                    {p.fromCash && <span className="chip" style={{ fontSize: 11, marginLeft: 4 }}>из кассы</span>}
                    {p.note && <span className="muted" style={{ fontSize: 12 }}> · {p.note}</span>}
                  </span>
                  <span style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <span style={{ fontWeight: 600, textDecoration: removed ? "line-through" : undefined }}>{money(p.amount)}</span>
                    {!removed && deleting !== p.id && (
                      <button
                        className="muted"
                        aria-label="Удалить"
                        style={{ background: "none", border: "none", fontSize: 16, cursor: "pointer", padding: 0 }}
                        onClick={() => {
                          setDeleting(p.id);
                          setDeleteReason("");
                        }}
                      >
                        ✕
                      </button>
                    )}
                  </span>
                </div>
                {removed && (
                  <div className="muted" style={{ fontSize: 12, marginTop: 2 }}>
                    удалено{p.deletedByName ? ` · ${p.deletedByName}` : ""}
                    {p.deleteReason ? ` · «${p.deleteReason}»` : ""}
                  </div>
                )}
                {deleting === p.id && (
                  <div style={{ marginTop: 6 }}>
                    <input
                      type="text"
                      placeholder="Почему удаляете (обязательно)"
                      value={deleteReason}
                      onChange={(e) => setDeleteReason(e.target.value)}
                      style={{ marginBottom: 6 }}
                    />
                    <div className="btn-row">
                      <button
                        className="btn primary"
                        disabled={!deleteReason.trim()}
                        onClick={() => {
                          deletePayout(p.id, deleteReason.trim());
                          setDeleting(null);
                        }}
                      >
                        Удалить {p.kind === "advance" ? "аванс" : "выплату"}
                      </button>
                      <button className="btn secondary" onClick={() => setDeleting(null)}>
                        Отмена
                      </button>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** Фиксированные начисления вне сменной сетки — см. запрос Никиты: "Никита 10000 (раз в 2 недели)". */
/** Белая ЗП за период (банк) — каждый период вычитается из «к выдаче» в табеле (фидбек Андрея 26.12.2026). */
function WhiteSalaryCard({ staffId }: { staffId: string }) {
  const directory = useStore(staffDirectoryStore);
  const s = directory.find((x) => x.id === staffId);
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState("");
  const [error, setError] = useState("");
  return (
    <div className="card">
      <div className="card-row">
        <div>
          <div className="eyebrow" style={{ margin: 0 }}>Белая ЗП за период (банк)</div>
          <div style={{ fontWeight: 700, marginTop: 4 }}>{s?.whiteSalary ? money(s.whiteSalary) : "не задана"}</div>
          {!!s?.whiteSalary && (
            <div className="muted" style={{ fontSize: 12 }}>
              Каждый период вычитается из «к выдаче»{s.whiteSalaryFrom ? ` · с периода от ${s.whiteSalaryFrom.split("-").reverse().join(".")}` : ""}
            </div>
          )}
        </div>
        {!editing && (
          <button
            className="btn secondary"
            style={{ width: "auto", padding: "6px 12px", fontSize: 13 }}
            onClick={() => {
              setValue(s?.whiteSalary ? String(s.whiteSalary) : "");
              setError("");
              setEditing(true);
            }}
          >
            {s?.whiteSalary ? "Изменить" : "Задать"}
          </button>
        )}
      </div>
      {editing && (
        <div style={{ marginTop: 10 }}>
          <input type="number" inputMode="numeric" placeholder="Сумма за период, ₽ (0 — убрать)" value={value} onChange={(e) => setValue(e.target.value)} style={{ marginBottom: 8 }} />
          {error && <div style={{ color: "var(--danger)", fontSize: 13, marginBottom: 8 }}>{error}</div>}
          <div className="btn-row">
            <button className="btn secondary" onClick={() => setEditing(false)}>
              Отмена
            </button>
            <button
              className="btn primary"
              disabled={value === "" || Number(value) < 0}
              onClick={async () => {
                const ok = await setStaffWhiteSalary(staffId, Math.round(Number(value)));
                if (ok) setEditing(false);
                else setError("Не сохранилось — нужно выполнить SQL 0050.");
              }}
            >
              Сохранить
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function FixedAccrualsCard({ staffId }: { staffId: string }) {
  // Раньше компонент не подписывался на fixedAccrualsStore — после
  // createFixedAccrual() стор обновлялся, но React об этом не узнавал и не
  // перерисовывал карточку, из-за чего новое начисление визуально "никуда
  // не сохранялось" (см. фидбек Никиты 12.11.2026), хотя на самом деле
  // сохранялось и в сторе, и в Supabase — просто не отображалось без
  // перехода на другой экран и обратно.
  useStore(fixedAccrualsStore);
  const accruals = listFixedAccrualsForStaff(staffId);
  const [adding, setAdding] = useState(false);
  const [amount, setAmount] = useState("");
  const [cadence, setCadence] = useState<FixedAccrualCadence>("biweekly");
  const [label, setLabel] = useState("");

  function submit() {
    const n = Number(amount);
    if (!n) return;
    createFixedAccrual(staffId, n, cadence, label.trim() || undefined);
    setAmount("");
    setLabel("");
    setAdding(false);
  }

  return (
    <div style={{ marginBottom: "var(--space-5)" }}>
      <h2>Фиксированные начисления</h2>
      {accruals.map((f) => (
        <div key={f.id} className="card" style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12 }}>
          <div style={{ minWidth: 0 }}>
            <div style={{ fontWeight: 600 }}>{f.label || "Начисление"}</div>
            <div className="muted" style={{ fontSize: 13 }}>{formatFixedAccrualCadence(f.cadence)}</div>
          </div>
          <div style={{ textAlign: "right", flexShrink: 0 }}>
            <div style={{ fontWeight: 700, whiteSpace: "nowrap" }}>{money(f.amount)}</div>
            <button className="muted" style={{ background: "none", border: "none", padding: 0, fontSize: 12, textDecoration: "underline", cursor: "pointer" }} onClick={() => removeFixedAccrual(f.id)}>
              убрать
            </button>
          </div>
        </div>
      ))}
      {!adding ? (
        <button className="btn secondary" style={{ padding: "8px 12px", fontSize: 13 }} onClick={() => setAdding(true)}>
          + Добавить начисление
        </button>
      ) : (
        <div className="card">
          <input type="text" value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Например: доплата за старшинство" style={{ marginBottom: 8 }} />
          <div style={{ display: "flex", gap: 8, marginBottom: 8 }}>
            <input type="number" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="Сумма ₽" style={{ flex: 1 }} />
            <select value={cadence} onChange={(e) => setCadence(e.target.value as FixedAccrualCadence)} style={{ flex: 1 }}>
              <option value="weekly">раз в неделю</option>
              <option value="biweekly">раз в 2 недели</option>
              <option value="monthly">раз в месяц</option>
            </select>
          </div>
          <div className="btn-row">
            <button className="btn secondary" onClick={() => setAdding(false)}>
              Отмена
            </button>
            <button className="btn primary" disabled={!Number(amount)} onClick={submit}>
              Добавить
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * Месяц со сменами — сворачиваемый (по умолчанию раскрыт только самый свежий),
 * иначе в карточке сотрудника бесконечный список смен за всё время (см.
 * фидбек Никиты 12.11.2026: "у сотрудника в карточке бесконечные смены").
 */
function pluralShifts(n: number): string {
  const m10 = n % 10;
  const m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return `${n} смена`;
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return `${n} смены`;
  return `${n} смен`;
}

function MonthShifts({
  group,
  defaultOpen,
}: {
  group: ReturnType<typeof listShiftPayrollByMonthForStaff>[number];
  defaultOpen: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div style={{ marginBottom: 12 }}>
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="card-row"
        style={{ width: "100%", background: "none", border: "none", padding: "8px 0", cursor: "pointer", color: "inherit", font: "inherit", marginBottom: 6 }}
      >
        <span className="muted" style={{ fontSize: 13, textTransform: "capitalize" }}>
          {open ? "▾" : "▸"} {group.monthLabel} · {pluralShifts(group.shifts.length)}
        </span>
        <span style={{ fontWeight: 700 }}>{money(group.total)}</span>
      </button>
      {open &&
        group.shifts.map((s) => (
          <ShiftRow key={s.id} id={s.id} staffId={s.staffId} date={s.date} role={s.role} revenue={s.revenue} salary={s.salary} />
        ))}
    </div>
  );
}

function DangerZone({ staffId, name }: { staffId: string; name: string }) {
  const navigate = useNavigate();
  const [confirming, setConfirming] = useState(false);

  return (
    <div className="card" style={{ borderColor: "var(--danger)", marginTop: 20 }}>
      {!confirming ? (
        <button className="btn danger-ghost" onClick={() => setConfirming(true)}>
          Удалить сотрудника
        </button>
      ) : (
        <>
          <div style={{ fontSize: 13, marginBottom: 10 }}>
            {name} будет скрыт из списка «Сотрудники» и графика — вся история начислений сохранится. Бот сам выведет
            его из рабочего чата; ПИН на терминале Quick Resto отключите вручную.
          </div>
          <div className="btn-row">
            <button className="btn secondary" onClick={() => setConfirming(false)}>
              Отмена
            </button>
            <button
              className="btn danger-ghost"
              onClick={() => {
                archiveStaff(staffId);
                navigate("/manager/staff");
              }}
            >
              Подтвердить удаление
            </button>
          </div>
        </>
      )}
    </div>
  );
}

export default function StaffDetail() {
  useStore(staffDirectoryStore);
  useStore(shiftPayrollStore);
  const { staffId = "" } = useParams();
  const profile = getStaffProfileById(staffId);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [photoMsg, setPhotoMsg] = useState("");
  const [showFines, setShowFines] = useState(false);

  if (!profile) {
    return (
      <div className="screen">
        <Link to="/manager/staff" className="muted" style={{ textDecoration: "none", fontSize: 14 }}>
          ← Сотрудники
        </Link>
        <div className="list-empty">Сотрудник не найден</div>
      </div>
    );
  }

  async function handlePhotoPick(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setPhotoMsg("Загружаем фото…");
    const err = await uploadStaffPhoto(staffId, file);
    setPhotoMsg(err ?? "");
  }

  const summary = computePayrollSummaryForStaff(staffId);
  const periods = listActivePayrollPeriodSummariesForStaff(staffId);
  const earnedThisMonth = computeEarnedThisCalendarMonthForStaff(staffId);
  const avgPerShift = computeAverageSalaryPerShift(staffId);
  const months = listShiftPayrollByMonthForStaff(staffId);
  const expirySoon =
    profile.medicalBookExpiry && new Date(profile.medicalBookExpiry).getTime() - Date.now() < 86400000 * 30;

  return (
    <div className="screen">
      <Link to="/manager/staff" className="muted" style={{ textDecoration: "none", fontSize: 14 }}>
        ← Сотрудники
      </Link>

      {photoMsg && (
        <div className="muted" style={{ fontSize: 13, marginTop: 8, color: photoMsg.startsWith("Загружаем") ? undefined : "var(--danger, #e5484d)" }}>
          {photoMsg}
        </div>
      )}
      <div className="card" style={{ display: "flex", gap: 14, alignItems: "center", marginTop: 12 }}>
        <div className="avatar-upload" onClick={() => fileInputRef.current?.click()}>
          {profile.photoUrl ? <img src={profile.photoUrl} alt="" /> : "📷"}
        </div>
        <input ref={fileInputRef} type="file" accept="image/*" onChange={handlePhotoPick} style={{ display: "none" }} />
        <div style={{ minWidth: 0, flex: 1 }}>
          <div className="eyebrow">{profile.role ? ROLE_LABELS[profile.role] : "Роль не задана"}</div>
          <NameEditor name={profile.name} onSave={(next) => updateStaffProfileById(staffId, { name: next })} />
          <button className="btn ghost" style={{ padding: "6px 10px", fontSize: 12, marginTop: 6 }} onClick={() => fileInputRef.current?.click()}>
            Сменить фото
          </button>
        </div>
      </div>

      <div className="eyebrow" style={{ marginTop: 12 }}>
        Медкнижка
      </div>
      <div className="card">
        <div className="card-row">
          <span className="muted">Номер</span>
          <span style={{ color: expirySoon ? "var(--warn)" : "var(--ink)" }}>
            {profile.medicalBookNumber ? `№ ${profile.medicalBookNumber} · до ${formatExpiry(profile.medicalBookExpiry)}` : "не указана"}
          </span>
        </div>
      </div>

      <div className="eyebrow">Карточка</div>
      <EditableCard staffId={staffId} profile={profile} />

      <PayrollPeriods summaries={periods} staffId={staffId} />

      <div className="stat-grid">
        <div className="stat-tile">
          <div className="value">{money(earnedThisMonth)}</div>
          <div className="label">Заработано за месяц</div>
        </div>
        <div className="stat-tile">
          <div className="value">{money(avgPerShift)}</div>
          <div className="label">Средняя ЗП за смену</div>
        </div>
      </div>

      {/*
        "Начислено (всего)" убрали — та же лишняя сумма за всё время с
        момента найма, что раньше убрали с "Моя зарплата" у сотрудника
        (см. обсуждение с Никитой 09.11.2026 и 11.11.2026: "эти поля с
        общей зп наверное не нужны, перегружено"). cols-3 — три плашки в
        ровный ряд вместо четырёх.
      */}
      <div className="stat-grid cols-3">
        <div className="stat-tile good">
          <div className="value">{money(summary.paid)}</div>
          <div className="label">Выплачено</div>
        </div>
        <button className="stat-tile danger" style={{ textAlign: "left", cursor: "pointer", font: "inherit", color: "inherit" }} onClick={() => setShowFines((v) => !v)}>
          <div className="value">{money(summary.fines)}</div>
          <div className="label">Штрафы {showFines ? "▴" : "▾"}</div>
        </button>
        <div className="stat-tile good">
          <div className="value">{money(summary.bonuses)}</div>
          <div className="label">Премии</div>
        </div>
      </div>
      {showFines && (
        <div className="card">
          <div className="eyebrow">Штрафы по датам</div>
          <FinesList staffId={staffId} />
        </div>
      )}

      <WhiteSalaryCard staffId={staffId} />

      <FixedAccrualsCard staffId={staffId} />

      <AdvancesCard staffId={staffId} />

      <h2>Начисления по сменам</h2>
      {months.length === 0 && <div className="list-empty">Смен пока не было</div>}
      {months.map((group, i) => (
        <MonthShifts key={group.monthLabel} group={group} defaultOpen={i === 0} />
      ))}

      {profile.archived ? (
        <div className="card" style={{ borderColor: "var(--border)", marginTop: 20 }}>
          <div className="muted" style={{ fontSize: 13 }}>
            Уволен — скрыт из «Сотрудники» и графика, вся история начислений выше сохранена.
          </div>
        </div>
      ) : (
        <DangerZone staffId={staffId} name={profile.name} />
      )}
    </div>
  );
}
