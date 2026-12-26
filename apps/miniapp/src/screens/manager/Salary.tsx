import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { useStore } from "@/data/useStore";
import {
  adjustmentsStore,
  computeSalaryOverview,
  computeSalaryPeriodBreakdown,
  fixedAccrualsStore,
  formatFixedAccrualCadence,
  groupShiftsByPayrollPeriod,
  listAdjustmentsForStaff,
  listFixedAccrualsForStaff,
  listShiftPayrollForStaff,
  listStaffDirectory,
  listPayoutsForStaff,
  payoutsStore,
  shiftPayrollStore,
  staffDirectoryStore,
} from "@/data/repo";
import { exportSalaryWorkbook } from "@/lib/salaryExport";
import { SendReportButton } from "@/components/SendReportButton";
import { FinesList } from "@/components/FinesList";
import { ROLE_LABELS, WORK_ROLES, ROLE_COLORS, POSITION_SUGGESTIONS } from "@/lib/roles";
import type { WorkRole } from "@/types";


function money(n: number): string {
  return Math.round(n).toLocaleString("ru-RU") + " ₽";
}

function formatShiftDate(iso: string): string {
  return new Date(iso).toLocaleDateString("ru-RU", { day: "2-digit", month: "2-digit" });
}

type SortOrder = "desc" | "asc";

/**
 * Карточка одного сотрудника: ФИО в заголовке, дальше посменно дата/выручка/
 * зп (сгруппировано по зарплатным периодам), отдельно фиксированные
 * начисления, и штрафы/премии — ровно та раскладка, которую просил Никита
 * 13.10.2026 взамен громоздкой гугл-таблицы "ЗП руф". Сознательно НЕ
 * переиспользует StaffDetail.tsx — там карточка одного сотрудника для
 * редактирования, здесь свод для быстрого обзора.
 */
function StaffSalaryCard({ overview, order }: { overview: ReturnType<typeof computeSalaryOverview>["staff"][number]; order: SortOrder }) {
  const periods = useMemo(() => groupShiftsByPayrollPeriod(overview.shifts, order), [overview.shifts, order]);
  useStore(payoutsStore);
  const [showFines, setShowFines] = useState(false);
  // Выданные авансы (в т.ч. наличкой из кассы) — видны в карточке (фидбек 26.12.2026).
  const advances = listPayoutsForStaff(overview.staffId).filter((p) => p.kind === "advance").slice(0, 10);

  return (
    <div className="card">
      <div className="card-row" style={{ alignItems: "center", marginBottom: 10 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          {overview.photoUrl ? (
            <img src={overview.photoUrl} alt="" style={{ width: 36, height: 36, borderRadius: "50%", objectFit: "cover" }} />
          ) : (
            <div
              style={{
                width: 36,
                height: 36,
                borderRadius: "50%",
                background: "var(--surface-2, #eee)",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                fontSize: 14,
              }}
            >
              👤
            </div>
          )}
          <div style={{ fontWeight: 700, fontSize: 17 }}>{overview.name}</div>
        </div>
        <div style={{ fontWeight: 700, color: "var(--accent)" }}>{money(overview.netTotal)}</div>
      </div>

      {overview.shifts.length === 0 && overview.fixedAccruals.length === 0 && (
        <div className="muted" style={{ fontSize: 13 }}>
          Начислений пока нет
        </div>
      )}

      {periods.map((group) => (
        <div key={group.key} style={{ marginBottom: 10 }}>
          <div className="card-row" style={{ fontSize: 12 }}>
            <span className="muted">{group.label}</span>
            <span className="muted">{money(group.total)}</span>
          </div>
          {group.shifts.map((s) => (
            <div
              key={s.id}
              style={{ display: "flex", justifyContent: "space-between", fontSize: 13, padding: "4px 0", borderTop: "1px solid var(--border)" }}
            >
              <span className="muted">
                {formatShiftDate(s.date)}
                {s.role ? ` · ${ROLE_LABELS[s.role]}` : ""} · выручка {money(s.revenue)}
              </span>
              <span style={{ fontWeight: 600 }}>{money(s.salary)}</span>
            </div>
          ))}
        </div>
      ))}

      {overview.fixedAccruals.length > 0 && (
        <>
          <div className="muted" style={{ fontSize: 12, marginBottom: 6 }}>
            Фиксированные начисления
          </div>
          <div style={{ marginBottom: 10 }}>
            {overview.fixedAccruals.map((f) => (
              <div key={f.id} style={{ display: "flex", justifyContent: "space-between", fontSize: 13, padding: "4px 0", borderTop: "1px solid var(--border)" }}>
                <span className="muted">{f.label || "Начисление"} ({formatFixedAccrualCadence(f.cadence)})</span>
                <span style={{ fontWeight: 600 }}>{money(f.amount)}</span>
              </div>
            ))}
          </div>
        </>
      )}

      {advances.length > 0 && (
        <>
          <div className="muted" style={{ fontSize: 12, marginBottom: 6 }}>
            Авансы
          </div>
          <div style={{ marginBottom: 10 }}>
            {advances.map((p) => (
              <div key={p.id} style={{ display: "flex", justifyContent: "space-between", fontSize: 13, padding: "4px 0", borderTop: "1px solid var(--border)" }}>
                <span className="muted">
                  {formatShiftDate(p.date)} · {p.fromCash ? "наличка из кассы" : "аванс"}
                  {p.note ? ` · ${p.note}` : ""}
                </span>
                <span style={{ fontWeight: 600 }}>{money(p.amount)}</span>
              </div>
            ))}
          </div>
        </>
      )}

      {(overview.fines > 0 || overview.bonuses > 0) && (
        <div className="chip-row" style={{ margin: 0 }}>
          {overview.bonuses > 0 && <span className="chip accent">+ премии {money(overview.bonuses)}</span>}
          {overview.fines > 0 && (
            <button className="chip" style={{ color: "var(--danger)", cursor: "pointer" }} onClick={() => setShowFines((v) => !v)}>
              − штрафы {money(overview.fines)} {showFines ? "▴" : "▾"}
            </button>
          )}
        </div>
      )}
      {showFines && <FinesList staffId={overview.staffId} />}
    </div>
  );
}

/**
 * Выгрузка в Excel "как раньше", но с формулами, а не только цифрами (см.
 * запрос Никиты 14.10.2026) — exportSalaryWorkbook сам пересчитывает ЗП
 * каждой смены формулой от выручки по salary_model сотрудника.
 */
function ExportButton({ periods }: { periods: { key: string; label: string }[] }) {
  const [busy, setBusy] = useState(false);
  const [periodKey, setPeriodKey] = useState(periods[0]?.key ?? "");
  const selected = periods.find((p) => p.key === periodKey) ?? periods[0];

  async function handleExport() {
    setBusy(true);
    try {
      const staffInputs = listStaffDirectory().map((profile) => ({
        profile,
        shifts: listShiftPayrollForStaff(profile.id),
        adjustments: listAdjustmentsForStaff(profile.id),
        fixedAccruals: listFixedAccrualsForStaff(profile.id),
      }));
      await exportSalaryWorkbook(staffInputs, { periodKey: selected?.key, periodLabel: selected?.label });
    } catch (err) {
      console.error("Не удалось выгрузить ведомость:", err);
      alert("Не удалось сформировать файл — попробуйте ещё раз.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="card" style={{ marginBottom: 14 }}>
      <div className="eyebrow">Выгрузка в Excel — за период</div>
      <select value={selected?.key ?? ""} onChange={(e) => setPeriodKey(e.target.value)} style={{ marginBottom: 8 }}>
        {periods.map((p) => (
          <option key={p.key} value={p.key}>
            {p.label}
          </option>
        ))}
      </select>
      <button className="btn secondary" style={{ width: "100%" }} disabled={busy || !selected} onClick={handleExport}>
        {busy ? "Формирую файл…" : "Скачать ведомость"}
      </button>
      <div style={{ marginTop: 8 }}>
        {selected && <SendReportButton kind="salary" param={selected.key} />}
      </div>
    </div>
  );
}

export default function Salary() {
  useStore(staffDirectoryStore);
  useStore(shiftPayrollStore);
  useStore(adjustmentsStore);
  useStore(fixedAccrualsStore);
  const [order, setOrder] = useState<SortOrder>("desc");

  const overview = useMemo(() => computeSalaryOverview(), [staffDirectoryStore.get(), shiftPayrollStore.get(), adjustmentsStore.get(), fixedAccrualsStore.get()]);
  const periodTotals = useMemo(
    () => computeSalaryPeriodBreakdown(),
    [staffDirectoryStore.get(), shiftPayrollStore.get(), adjustmentsStore.get(), fixedAccrualsStore.get()],
  );
  const orderedPeriodTotals = order === "desc" ? periodTotals : [...periodTotals].reverse();
  const staffWithData = overview.staff.filter((s) => s.shifts.length > 0 || s.fixedAccruals.length > 0 || s.fines > 0 || s.bonuses > 0);
  const staffWithoutData = overview.staff.filter((s) => !staffWithData.includes(s));

  return (
    <div className="screen">
      <div className="card-row" style={{ alignItems: "flex-start" }}>
        <h1 style={{ margin: 0 }}>Зарплата</h1>
        <button
          className="btn secondary"
          style={{ width: "auto", padding: "6px 12px", fontSize: 13 }}
          onClick={() => setOrder((o) => (o === "desc" ? "asc" : "desc"))}
        >
          {order === "desc" ? "сначала новые ↓" : "сначала старые ↑"}
        </button>
      </div>
      <p className="muted" style={{ fontSize: 13, marginBottom: 16 }}>
        Свод начислений по всем сотрудникам — отдельно от карточек в «Сотрудники». Смены сгруппированы по
        зарплатным периодам (11–24 / 25–10 число), штрафы и премии уже учтены в сумме «на руки».
      </p>

      <div className="card" style={{ background: "var(--accent-soft, var(--surface))" }}>
        <div className="card-row">
          <span className="muted">Итого на руки (всё время)</span>
          <span style={{ fontWeight: 700 }}>{money(overview.netTotal)}</span>
        </div>
        <div className="card-row" style={{ marginTop: 6 }}>
          <span className="muted">НДФЛ (13% от итого ≈ 15% от на руки)</span>
          <span>{money(overview.ndfl)}</span>
        </div>
        <div className="card-row" style={{ marginTop: 6, borderTop: "1px solid var(--border)", paddingTop: 8 }}>
          <span style={{ fontWeight: 700 }}>Итого с НДФЛ</span>
          <span style={{ fontWeight: 700, color: "var(--accent)" }}>{money(overview.grossTotal)}</span>
        </div>
      </div>

      {periodTotals.length > 0 && (
        <>
          <div className="eyebrow" style={{ marginTop: 14 }}>
            По периодам
          </div>
          {orderedPeriodTotals.map((p) => (
            <Link key={p.key} to={`/manager/salary/${p.key}`} className="card" style={{ display: "block", textDecoration: "none", color: "inherit" }}>
              <div className="card-row">
                <span style={{ fontWeight: 600 }}>{p.label}</span>
                <span style={{ fontWeight: 700, color: "var(--accent)" }}>{money(p.net)}</span>
              </div>
              <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>
                НДФЛ {money(p.ndfl)} · итого {money(p.gross)} · →
              </div>
            </Link>
          ))}
        </>
      )}

      <ExportButton periods={periodTotals} />

      {staffWithData.map((s) => (
        <StaffSalaryCard key={s.staffId} overview={s} order={order} />
      ))}

      {staffWithoutData.length > 0 && (
        <div className="list-empty">
          Без начислений: {staffWithoutData.map((s) => s.name).join(", ")}
        </div>
      )}

      {overview.staff.length === 0 && <div className="list-empty">Сотрудников пока нет</div>}
    </div>
  );
}
