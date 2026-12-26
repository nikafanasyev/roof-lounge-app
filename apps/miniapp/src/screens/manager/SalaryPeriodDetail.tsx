import { useState } from "react";
import { Link, useParams } from "react-router-dom";
import { useStore } from "@/data/useStore";
import {
  adjustmentsStore,
  computeSalaryOverviewForPeriod,
  fixedAccrualsStore,
  formatFixedAccrualCadence,
  listPayoutsForStaff,
  payoutBelongsToPeriod,
  payoutsStore,
  shiftPayrollStore,
  staffSettlement,
  staffDirectoryStore,
} from "@/data/repo";
import { ROLE_LABELS, WORK_ROLES, ROLE_COLORS, POSITION_SUGGESTIONS } from "@/lib/roles";
import type { WorkRole } from "@/types";
import type { PayrollPeriod } from "@/data/repo";
import { PayoutPlanCard } from "@/components/PayoutPlanCard";
import { SendReportButton } from "@/components/SendReportButton";


function money(n: number): string {
  return Math.round(n).toLocaleString("ru-RU") + " ₽";
}

function formatShiftDate(iso: string): string {
  return new Date(iso).toLocaleDateString("ru-RU", { day: "2-digit", month: "2-digit" });
}

/** Штрафы / премии сотрудника за период — одной строкой с суммой, по нажатию раскрываются по датам (фидбек 26.12.2026). */
function AdjustmentGroup({ title, sign, color, items }: { title: string; sign: string; color: string; items: { id: string; date: string; reason: string; amount: number }[] }) {
  const [open, setOpen] = useState(false);
  if (!items.length) return null;
  const total = items.reduce((a, x) => a + x.amount, 0);
  return (
    <div style={{ borderTop: "1px solid var(--border)" }}>
      <button
        onClick={() => setOpen((v) => !v)}
        style={{ display: "flex", justifyContent: "space-between", width: "100%", background: "none", border: "none", padding: "6px 0", font: "inherit", fontSize: 13, color: "inherit", cursor: "pointer" }}
      >
        <span>
          {title} · {items.length} {open ? "▴" : "▾"}
        </span>
        <span style={{ fontWeight: 700, color }}>
          {sign}
          {money(total)}
        </span>
      </button>
      {open &&
        [...items]
          .sort((x, y) => x.date.localeCompare(y.date))
          .map((a) => (
            <div key={a.id} style={{ display: "flex", justifyContent: "space-between", gap: 8, fontSize: 13, padding: "4px 0 4px 12px", borderTop: "1px dashed var(--border)" }}>
              <span className="muted">
                {formatShiftDate(a.date)} · {a.reason}
              </span>
              <span style={{ fontWeight: 600, color, whiteSpace: "nowrap" }}>
                {sign}
                {money(a.amount)}
              </span>
            </div>
          ))}
    </div>
  );
}

/** Авансы сотрудника за период (наличка из кассы, обычные, белая ЗП) и остаток на карту (фидбек 26.12.2026). */
function AdvancesBlock({ staffId, net, period }: { staffId: string; net: number; period: PayrollPeriod }) {
  const st = staffSettlement(staffId, period, net);
  const items = listPayoutsForStaff(staffId)
    .filter((p) => p.kind === "advance" && payoutBelongsToPeriod(p, period))
    .map((p) => ({ id: p.id, date: p.date, amount: p.amount, reason: [p.fromCash ? "Наличка из кассы" : "Аванс", p.note].filter(Boolean).join(" · ") }));
  if (st.white > 0) items.push({ id: "white", date: period.payoutDate, amount: st.white, reason: "Белая ЗП (банк)" });
  if (!items.length) return null;
  return (
    <>
      <AdjustmentGroup title="Авансы" sign="−" color="var(--accent)" items={items} />
      <div style={{ display: "flex", justifyContent: "space-between", fontSize: 13, padding: "6px 0", borderTop: "1px solid var(--border)" }}>
        <span style={{ fontWeight: 700 }}>Остаток к выдаче</span>
        <span style={{ fontWeight: 700 }}>{money(st.remaining)}</span>
      </div>
    </>
  );
}

/**
 * Детализация одного зарплатного периода — та же раскладка по сотруднику,
 * что попадает в Excel-ведомость (см. lib/salaryExport.ts), только прямо в
 * интерфейсе, без скачивания файла. Открывается кликом по карточке периода
 * на экране "Зарплата". См. запрос Никиты 14.10.2026.
 */
export default function SalaryPeriodDetail() {
  useStore(staffDirectoryStore);
  useStore(shiftPayrollStore);
  useStore(adjustmentsStore);
  useStore(fixedAccrualsStore);
  useStore(payoutsStore);
  const { periodKey = "" } = useParams();
  const overview = computeSalaryOverviewForPeriod(periodKey);
  const staffWithData = overview.staff.filter((s) => s.shifts.length > 0 || s.fixedAccruals.length > 0 || s.fines > 0 || s.bonuses > 0);

  return (
    <div className="screen">
      <Link to="/manager/salary" className="muted" style={{ textDecoration: "none", fontSize: 14 }}>
        ← Зарплата
      </Link>

      <h1 style={{ textTransform: "capitalize" }}>{overview.period.label}</h1>
      <p className="muted" style={{ fontSize: 13, marginTop: -8, marginBottom: 16 }}>
        Выплата {new Date(`${overview.period.payoutDate}T12:00:00`).toLocaleDateString("ru-RU", { day: "2-digit", month: "long" })}
      </p>

      <div className="card" style={{ background: "var(--accent-soft, var(--surface))" }}>
        <div className="card-row">
          <span className="muted">Итого на руки</span>
          <span style={{ fontWeight: 700 }}>{money(overview.netTotal)}</span>
        </div>
        <div className="card-row" style={{ marginTop: 6 }}>
          <span className="muted">Итого на руки с округлением</span>
          <span style={{ fontWeight: 700 }}>{money(overview.roundedTotal)}</span>
        </div>
        <div className="card-row" style={{ marginTop: 6 }}>
          <span className="muted">НДФЛ (с суммы на карты, без авансов)</span>
          <span>{money(overview.ndfl)}</span>
        </div>
        <div className="card-row" style={{ marginTop: 6, borderTop: "1px solid var(--border)", paddingTop: 8 }}>
          <span style={{ fontWeight: 700 }}>Итого с НДФЛ</span>
          <span style={{ fontWeight: 700, color: "var(--accent)" }}>{money(overview.grossTotal)}</span>
        </div>
      </div>

      <div style={{ marginBottom: 12 }}>
        <SendReportButton kind="salary" param={overview.period.start} label="📥 Табель и ведомость за период — Excel в Telegram" />
      </div>

      {staffWithData.length > 0 && (
        <PayoutPlanCard period={overview.period} staff={staffWithData.map((s) => ({ staffId: s.staffId, name: s.name, net: s.netTotal }))} />
      )}

      {staffWithData.length === 0 && <div className="list-empty">За этот период начислений нет</div>}

      {staffWithData.map((s) => (
        <div key={s.staffId} className="card">
          <div className="card-row" style={{ alignItems: "center", marginBottom: 10 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
              {s.photoUrl ? (
                <img src={s.photoUrl} alt="" style={{ width: 32, height: 32, borderRadius: "50%", objectFit: "cover" }} />
              ) : (
                <div
                  style={{
                    width: 32,
                    height: 32,
                    borderRadius: "50%",
                    background: "var(--surface-2, #eee)",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    fontSize: 13,
                  }}
                >
                  👤
                </div>
              )}
              <div style={{ fontWeight: 700 }}>{s.name}</div>
            </div>
            <div style={{ fontWeight: 700, color: "var(--accent)" }}>{money(s.netTotal)}</div>
          </div>

          {s.shifts.map((sh) => (
            <div key={sh.id} style={{ display: "flex", justifyContent: "space-between", fontSize: 13, padding: "4px 0", borderTop: "1px solid var(--border)" }}>
              <span className="muted">
                {formatShiftDate(sh.date)}
                {sh.role ? ` · ${ROLE_LABELS[sh.role]}` : ""} · выручка {money(sh.revenue)}
              </span>
              <span style={{ fontWeight: 600 }}>{money(sh.salary)}</span>
            </div>
          ))}

          {s.fixedAccruals.map((f) => (
            <div key={f.id} style={{ display: "flex", justifyContent: "space-between", fontSize: 13, padding: "4px 0", borderTop: "1px solid var(--border)" }}>
              <span className="muted">{f.label || "Фикс. начисление"} ({formatFixedAccrualCadence(f.cadence)})</span>
              <span style={{ fontWeight: 600 }}>{money(f.amount)}</span>
            </div>
          ))}

          <AdjustmentGroup title="Штрафы" sign="−" color="var(--danger)" items={s.adjustments.filter((a) => a.type === "fine")} />
          <AdjustmentGroup title="Премии" sign="+" color="var(--good)" items={s.adjustments.filter((a) => a.type === "bonus")} />
          <AdvancesBlock staffId={s.staffId} net={s.netTotal} period={overview.period} />
        </div>
      ))}
    </div>
  );
}
