import { useState } from "react";
import { useStore } from "@/data/useStore";
import { addAdjustment, adjustmentHistoryFor, adjustmentHistoryStore, adjustmentsStore, deleteAdjustment, editAdjustmentAmount, getActivePayrollPeriods, lateProposalsStore, listActiveStaffDirectory, listAllAdjustments, listPendingLateProposals, listStaffDirectory, resolveLateProposal, staffDirectoryStore } from "@/data/repo";
import type { AdjustmentType } from "@/types";

function money(n: number): string {
  return n.toLocaleString("ru-RU") + " ₽";
}

function isoDay(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function dayHeader(iso: string): string {
  const [y, m, d] = iso.slice(0, 10).split("-").map(Number);
  const s = new Date(y, m - 1, d, 12).toLocaleDateString("ru-RU", { weekday: "short", day: "numeric", month: "long", year: y === new Date().getFullYear() ? undefined : "numeric" });
  return s.charAt(0).toUpperCase() + s.slice(1);
}

type PeriodKey = "all" | "payCur" | "payPrev" | "month" | "prevMonth" | "custom";

/**
 * Начисление штрафов/премий для руководителя — раньше такая форма была
 * только в кабинете "Сотрудник" (экран "Ещё" → "Штрафы и премии",
 * screens/employee/Adjustments.tsx), а руководитель внутри Telegram заперт
 * в кабинете "Руководитель" без доступа к "Сотрудник" (см. RoleShell в
 * App.tsx) — физически не мог туда попасть. Этот экран — то же самое
 * (addAdjustment в data/repo.ts), но в разделе руководителя и сразу по
 * всем сотрудникам, без привязки "это я". См. запрос Никиты 14.10.2026.
 */
export default function Fines() {
  useStore(adjustmentsStore);
  useStore(staffDirectoryStore);
  useStore(lateProposalsStore);
  const pendingLate = listPendingLateProposals();
  // Раньше здесь был listAdjustments() — он возвращает записи только
  // текущего вошедшего аккаунта, поэтому штрафы/премии, начисленные другим
  // сотрудникам, в этом списке фактически не появлялись (см. жалобу Никиты
  // 14.10.2026: "штрафы нужно хранить в штрафах тоже"). listAllAdjustments()
  // — все записи по всем сотрудникам, включая удалённые (показываем их
  // зачёркнутыми, см. ниже).
  const allEntries = listAllAdjustments();
  // Фильтр "Актуальные/Удалённые/Все" — список разросся и вперемешку
  // показывал зачёркнутые удалённые записи среди действующих, что мешало
  // (см. фидбек Никиты 12.11.2026: "будто бы пора удалить" + "может быть
  // сделать фильтры? типа удаленные штрафы, актуальные"). По умолчанию —
  // только актуальные, удалённые остаются доступны отдельной вкладкой (не
  // теряем аудит, просто не показываем по умолчанию).
  const [filter, setFilter] = useState<"active" | "deleted" | "all">("active");
  const [search, setSearch] = useState("");
  const needle = search.trim().toLowerCase();
  const staffNames = new Map(listStaffDirectory().map((s) => [s.id, s.name]));
  // Фильтры и сортировка (фидбек Никиты 11.12.2026, как в «Расходах»).
  const [period, setPeriod] = useState<PeriodKey>("all");
  const [fromDate, setFromDate] = useState("");
  const [toDate, setToDate] = useState("");
  const [staffFilter, setStaffFilter] = useState("");
  const [typeFilter, setTypeFilter] = useState<"" | AdjustmentType>("");
  const [sort, setSort] = useState<"new" | "old" | "big" | "small">("new");
  const [payPrev, payCur] = getActivePayrollPeriods();
  const now = new Date();
  const range: [string, string] | null =
    period === "payCur" ? [payCur.start, payCur.end]
    : period === "payPrev" ? [payPrev.start, payPrev.end]
    : period === "month" ? [isoDay(new Date(now.getFullYear(), now.getMonth(), 1)), isoDay(now)]
    : period === "prevMonth" ? [isoDay(new Date(now.getFullYear(), now.getMonth() - 1, 1)), isoDay(new Date(now.getFullYear(), now.getMonth(), 0))]
    : period === "custom" ? [fromDate || "0000-00-00", toDate || "9999-99-99"]
    : null;
  const entries = allEntries.filter((a) => {
    if (filter === "deleted" && !a.deletedAt) return false;
    if (filter === "active" && a.deletedAt) return false;
    if (range && (a.date.slice(0, 10) < range[0] || a.date.slice(0, 10) > range[1])) return false;
    if (staffFilter && a.staffId !== staffFilter) return false;
    if (typeFilter && a.type !== typeFilter) return false;
    if (!needle) return true;
    const [y, m, d] = a.date.slice(0, 10).split("-");
    const hay = [staffNames.get(a.staffId), a.reason, a.type === "fine" ? "штраф" : "премия", a.deletedByName, a.deleteReason, a.date.slice(0, 10), `${d}.${m}.${y}`, `${d}.${m}`, String(a.amount)]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    return needle.split(/\s+/).every((w) => hay.includes(w));
  }).sort((a, b) =>
    sort === "new" ? b.date.localeCompare(a.date) : sort === "old" ? a.date.localeCompare(b.date) : sort === "big" ? b.amount - a.amount : a.amount - b.amount,
  );
  const byDate = sort === "new" || sort === "old";
  const sumOf = (list: typeof entries) => ({
    fines: list.filter((a) => a.type === "fine" && !a.deletedAt).reduce((s, a) => s + a.amount, 0),
    bonuses: list.filter((a) => a.type === "bonus" && !a.deletedAt).reduce((s, a) => s + a.amount, 0),
  });
  const totals = sumOf(entries);
  const fmtTotals = (t: { fines: number; bonuses: number }) =>
    [t.fines ? `−${money(t.fines)}` : "", t.bonuses ? `+${money(t.bonuses)}` : ""].filter(Boolean).join(" · ");
  const staffOptions = listStaffDirectory().slice().sort((a, b) => a.name.localeCompare(b.name, "ru"));
  // Для выбора "Кому" в форме — только действующие сотрудники (уволенному
  // новый штраф не начислить), но для подписи уже существующих записей
  // нужны ВСЕ (включая уволенных) — иначе после увольнения его старые
  // штрафы показывали бы "сотрудник не найден".
  const pickableStaff = listActiveStaffDirectory();
  const staffNameById = new Map(listStaffDirectory().map((s) => [s.id, s.name]));

  const today = new Date().toISOString().slice(0, 10);
  const [showForm, setShowForm] = useState(false);
  const [type, setType] = useState<AdjustmentType>("fine");
  const [amount, setAmount] = useState("");
  const [reason, setReason] = useState("");
  const [staffId, setStaffId] = useState(pickableStaff[0]?.id ?? "");
  // Дата самого события (например, опоздания), а не дата, когда штраф
  // заносят в приложение — по умолчанию сегодня, но можно выбрать прошлую
  // дату (см. запрос Никиты 11.11.2026).
  const [date, setDate] = useState(today);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  // Изменение суммы с комментарием и историей (фидбек Никиты 26.12.2026).
  useStore(adjustmentHistoryStore);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editAmount, setEditAmount] = useState("");
  const [editComment, setEditComment] = useState("");
  const [editError, setEditError] = useState("");
  const [deleteReason, setDeleteReason] = useState("");

  function submit() {
    const value = Number(amount);
    if (!value || !reason.trim() || !staffId) return;
    addAdjustment(type, value, reason.trim(), staffId, date || today);
    setAmount("");
    setReason("");
    setDate(today);
    setShowForm(false);
  }

  function confirmDelete(id: string) {
    if (!deleteReason.trim()) return;
    deleteAdjustment(id, deleteReason.trim());
    setDeletingId(null);
    setDeleteReason("");
  }

  return (
    <div className="screen">
      <h1>Штрафы и премии</h1>
      <p className="muted" style={{ fontSize: 13, marginTop: -8, marginBottom: 16 }}>
        Учитываются в «Зарплата» и в карточке сотрудника автоматически.
      </p>

      {pendingLate.length > 0 && (
        <div style={{ marginBottom: 14 }}>
          <div className="eyebrow">Предложены штрафы (опоздания, незакрытые зоны) · {pendingLate.length}</div>
          {pendingLate.map((p) => (
            <div key={p.id} className="card">
              <div style={{ fontWeight: 700 }}>
                {listStaffDirectory().find((s) => s.id === p.staffId)?.name ?? "Сотрудник"} · {p.amount > 0 ? money(p.amount) : "предупреждение"}
              </div>
              <div style={{ fontSize: 13, marginTop: 4 }}>
                📅 {new Date(`${String(p.date).slice(0, 10)}T12:00:00`).toLocaleDateString("ru-RU", { weekday: "short", day: "2-digit", month: "long" })}
              </div>
              <div className="muted" style={{ fontSize: 13, marginTop: 2 }}>
                {p.reason}
              </div>
              <div style={{ display: "flex", gap: 8, marginTop: 10 }}>
                <button className="btn" onClick={() => resolveLateProposal(p.id, true)}>
                  Применить
                </button>
                <button className="btn secondary" onClick={() => resolveLateProposal(p.id, false)}>
                  Отклонить
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {!showForm && (
        <button className="btn secondary" style={{ width: "100%", marginBottom: 14 }} onClick={() => setShowForm(true)}>
          + Начислить штраф или премию
        </button>
      )}

      {showForm && (
        <div className="card" style={{ marginBottom: 14 }}>
          <div className="tabs">
            <button className={`tab-btn ${type === "fine" ? "active" : ""}`} onClick={() => setType("fine")}>
              Штраф
            </button>
            <button className={`tab-btn ${type === "bonus" ? "active" : ""}`} onClick={() => setType("bonus")}>
              Премия
            </button>
          </div>
          <div className="eyebrow">Кому</div>
          <select value={staffId} onChange={(e) => setStaffId(e.target.value)} style={{ marginBottom: 12 }}>
            {pickableStaff.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
          <div className="eyebrow">Сумма, ₽</div>
          <input type="number" value={amount} onChange={(e) => setAmount(e.target.value)} style={{ marginBottom: 12 }} />
          <div className="eyebrow">Причина</div>
          <input type="text" value={reason} onChange={(e) => setReason(e.target.value)} style={{ marginBottom: 12 }} />
          <div className="eyebrow">Дата события</div>
          <input type="date" value={date} max={today} onChange={(e) => setDate(e.target.value)} style={{ marginBottom: 12 }} />
          <div className="btn-row">
            <button className="btn secondary" style={{ flex: 1 }} onClick={() => setShowForm(false)}>
              Отмена
            </button>
            <button className="btn primary" style={{ flex: 1 }} disabled={!staffId} onClick={submit}>
              Начислить
            </button>
          </div>
        </div>
      )}

      <div className="tabs">
        <button className={`tab-btn ${filter === "active" ? "active" : ""}`} onClick={() => setFilter("active")}>
          Актуальные
        </button>
        <button className={`tab-btn ${filter === "deleted" ? "active" : ""}`} onClick={() => setFilter("deleted")}>
          Удалённые
        </button>
        <button className={`tab-btn ${filter === "all" ? "active" : ""}`} onClick={() => setFilter("all")}>
          Все
        </button>
      </div>

      <input
        type="search"
        placeholder="Поиск: сотрудник, причина, сумма, дата"
        value={search}
        onChange={(e) => setSearch(e.target.value)}
        style={{ marginBottom: 12 }}
      />
      <div style={{ display: "flex", flexWrap: "wrap", gap: 6, justifyContent: "flex-end", marginBottom: 8 }}>
        <select value={period} onChange={(e) => setPeriod(e.target.value as PeriodKey)} style={{ width: "auto" }} aria-label="Период">
          <option value="all">Всё время</option>
          <option value="payCur">Период ЗП: {payCur.label}</option>
          <option value="payPrev">Период ЗП: {payPrev.label}</option>
          <option value="month">Этот месяц</option>
          <option value="prevMonth">Прошлый месяц</option>
          <option value="custom">Свои даты…</option>
        </select>
        <select value={staffFilter} onChange={(e) => setStaffFilter(e.target.value)} style={{ width: "auto", maxWidth: 180 }} aria-label="Сотрудник">
          <option value="">Все сотрудники</option>
          {staffOptions.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>
        <select value={typeFilter} onChange={(e) => setTypeFilter(e.target.value as "" | AdjustmentType)} style={{ width: "auto" }} aria-label="Тип">
          <option value="">Штрафы и премии</option>
          <option value="fine">Только штрафы</option>
          <option value="bonus">Только премии</option>
        </select>
        <select value={sort} onChange={(e) => setSort(e.target.value as typeof sort)} style={{ width: "auto" }} aria-label="Сортировка">
          <option value="new">Сначала новые</option>
          <option value="old">Сначала старые</option>
          <option value="big">Сумма ↓</option>
          <option value="small">Сумма ↑</option>
        </select>
      </div>
      {period === "custom" && (
        <div style={{ display: "flex", gap: 6, justifyContent: "flex-end", alignItems: "center", marginBottom: 8 }}>
          <input type="date" value={fromDate} onChange={(e) => setFromDate(e.target.value)} style={{ width: "auto" }} />
          <span className="muted">–</span>
          <input type="date" value={toDate} onChange={(e) => setToDate(e.target.value)} style={{ width: "auto" }} />
        </div>
      )}
      {(range || staffFilter || typeFilter) && entries.length > 0 && (
        <div className="muted" style={{ fontSize: 13, textAlign: "right", marginBottom: 8 }}>
          {entries.length} записей · {fmtTotals(totals) || "0 ₽"}
        </div>
      )}
      {entries.length === 0 && (
        <div className="list-empty">{needle || range || staffFilter || typeFilter ? "Ничего не найдено" : filter === "deleted" ? "Удалённых записей нет" : "Записей пока нет"}</div>
      )}
      {entries.map((a, idx) => {
        const day = a.date.slice(0, 10);
        const newDay = byDate && (idx === 0 || entries[idx - 1].date.slice(0, 10) !== day);
        const isDeleted = Boolean(a.deletedAt);
        return (
          <div key={a.id}>
          {newDay && (
            <div className="card-row" style={{ margin: idx === 0 ? "4px 4px 6px" : "16px 4px 6px" }}>
              <span style={{ fontWeight: 700, fontSize: 15 }}>{dayHeader(day)}</span>
              <span className="muted" style={{ fontSize: 13 }}>{fmtTotals(sumOf(entries.filter((x) => x.date.slice(0, 10) === day)))}</span>
            </div>
          )}
          <div className="card" style={{ opacity: isDeleted ? 0.55 : 1 }}>
            <div className="card-row">
              <div>
                <div style={{ fontWeight: 700, textDecoration: isDeleted ? "line-through" : "none" }}>
                  {staffNameById.get(a.staffId) ?? "сотрудник не найден"}
                </div>
                <div className="muted" style={{ fontSize: 13, textDecoration: isDeleted ? "line-through" : "none" }}>
                  {a.reason} · {new Date(a.date).toLocaleDateString("ru-RU", { day: "2-digit", month: "short" })}
                </div>
                {isDeleted && (
                  <div className="muted" style={{ fontSize: 12, marginTop: 4, color: "var(--danger)" }}>
                    Удалено: {a.deletedByName ?? "?"} — {a.deleteReason}
                  </div>
                )}
                {adjustmentHistoryFor(a.id).map((h) => (
                  <div key={h.id} className="muted" style={{ fontSize: 12, marginTop: 4 }}>
                    ✏️ {new Date(h.changedAt).toLocaleDateString("ru-RU", { day: "2-digit", month: "2-digit" })} {h.changedByName ?? ""}: {money(h.oldAmount)} → {money(h.newAmount)} — {h.comment}
                  </div>
                ))}
              </div>
              <span style={{ fontWeight: 700, whiteSpace: "nowrap", flex: "none", color: a.type === "bonus" ? "var(--good)" : "var(--danger)", textDecoration: isDeleted ? "line-through" : "none" }}>
                {a.type === "bonus" ? "+" : "−"}
                {money(a.amount)}
              </span>
            </div>

            {!isDeleted && deletingId !== a.id && editingId !== a.id && (
              <div style={{ display: "flex", gap: 8, marginTop: 10 }}>
                <button
                  className="btn secondary"
                  style={{ padding: "6px 10px", fontSize: 13, width: "auto" }}
                  onClick={() => {
                    setEditingId(a.id);
                    setEditAmount(String(a.amount));
                    setEditComment("");
                    setEditError("");
                  }}
                >
                  Изменить сумму
                </button>
                <button className="btn secondary" style={{ padding: "6px 10px", fontSize: 13, width: "auto" }} onClick={() => setDeletingId(a.id)}>
                  Удалить запись
                </button>
              </div>
            )}

            {!isDeleted && editingId === a.id && (
              <div style={{ marginTop: 10 }}>
                <div className="eyebrow">Новая сумма, ₽ (было {money(a.amount)})</div>
                <input type="number" inputMode="numeric" value={editAmount} onChange={(e) => setEditAmount(e.target.value)} style={{ marginBottom: 8 }} />
                <input type="text" value={editComment} onChange={(e) => setEditComment(e.target.value)} placeholder="Причина изменения (обязательно)" style={{ marginBottom: 8 }} />
                {editError && <div style={{ color: "var(--danger)", fontSize: 13, marginBottom: 8 }}>{editError}</div>}
                <div className="btn-row">
                  <button className="btn secondary" style={{ flex: 1, padding: "6px 10px", fontSize: 13 }} onClick={() => setEditingId(null)}>
                    Отмена
                  </button>
                  <button
                    className="btn primary"
                    style={{ flex: 1, padding: "6px 10px", fontSize: 13 }}
                    disabled={!(Number(editAmount) > 0) || Number(editAmount) === a.amount || !editComment.trim()}
                    onClick={async () => {
                      const ok = await editAdjustmentAmount(a.id, Math.round(Number(editAmount)), editComment);
                      if (ok) setEditingId(null);
                      else setEditError("Не сохранилось — нужно выполнить SQL 0049 (история изменений).");
                    }}
                  >
                    Сохранить
                  </button>
                </div>
              </div>
            )}

            {!isDeleted && deletingId === a.id && (
              <div style={{ marginTop: 10 }}>
                <input
                  type="text"
                  value={deleteReason}
                  onChange={(e) => setDeleteReason(e.target.value)}
                  placeholder="Причина удаления (обязательно)"
                  style={{ marginBottom: 8 }}
                />
                <div className="btn-row">
                  <button
                    className="btn secondary"
                    style={{ flex: 1, padding: "6px 10px", fontSize: 13 }}
                    onClick={() => {
                      setDeletingId(null);
                      setDeleteReason("");
                    }}
                  >
                    Отмена
                  </button>
                  <button
                    className="btn primary"
                    style={{ flex: 1, padding: "6px 10px", fontSize: 13 }}
                    disabled={!deleteReason.trim()}
                    onClick={() => confirmDelete(a.id)}
                  >
                    Подтвердить удаление
                  </button>
                </div>
              </div>
            )}
          </div>
          </div>
        );
      })}
    </div>
  );
}
