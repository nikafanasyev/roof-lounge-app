import { useEffect, useState } from "react";
import Sheet from "@/components/Sheet";
import { useStore } from "@/data/useStore";
import {
  addPayout,
  computeNdflOnTop,
  loadPayoutPlans,
  newPayoutExtraId,
  settleStaffPeriod,
  staffSettlement,
  payoutPlanFor,
  payoutPlansStore,
  payoutsStore,
  previousPayrollPeriodStart,
  savePayoutPlan,
  venueSettingsStore,
} from "@/data/repo";
import type { PayoutPlan, PayrollPeriod } from "@/data/repo";

function money(n: number): string {
  return Math.round(n).toLocaleString("ru-RU") + " ₽";
}

export interface PlanStaffRow {
  staffId: string;
  name: string;
  net: number;
}

const UNASSIGNED = "Не распределено";

/**
 * «Табель на выдачу» периода: кто кому платит (фидбек Никиты 07.12.2026).
 * Сверху — таблица по плательщикам (к выдаче / выдано / остаток + НДФЛ и итого),
 * ниже — у каждого сотрудника выбор плательщика и ручные строки.
 */
export function PayoutPlanCard({ period, staff: staffAll }: { period: PayrollPeriod; staff: PlanStaffRow[] }) {
  useStore(payoutPlansStore);
  useStore(payoutsStore);
  const settings = useStore(venueSettingsStore);
  const plan = payoutPlanFor(period.start);
  // Начислено — с переносом и округлением до 100 ₽ вниз. Авансы, наличка
  // и белая ЗП — в «Выдано», НДФЛ — с остатка (фидбек 26.12.2026).
  const staff = staffAll
    .map((s) => ({ ...s, st: staffSettlement(s.staffId, period, s.net) }))
    .filter((s) => s.st.payable > 0 || s.st.paid > 0 || s.st.cash > 0 || plan.assign[s.staffId]);
  const [cashOpen, setCashOpen] = useState(false);
  const [cashStaff, setCashStaff] = useState("");
  const [cashAmount, setCashAmount] = useState("");
  const [cashNote, setCashNote] = useState("");
  const [adding, setAdding] = useState(false);
  const [exPayer, setExPayer] = useState(settings.payers[0] ?? "");
  const [exLabel, setExLabel] = useState("");
  const [exAmount, setExAmount] = useState("");
  const [copied, setCopied] = useState(false);
  const [saveError, setSaveError] = useState(false);
  const [confirmId, setConfirmId] = useState<string | null>(null);

  useEffect(() => {
    loadPayoutPlans();
  }, []);

  async function save(next: PayoutPlan) {
    const ok = await savePayoutPlan(period.start, next);
    setSaveError(!ok);
  }

  const payers = Array.from(new Set([...settings.payers, ...Object.values(plan.assign), ...plan.extras.map((e) => e.payer)])).filter(Boolean);

  type Col = { due: number; paid: number; cardPaid: number; who: string[]; items: { label: string; amount: number; advances: number; done: boolean }[] };
  const cols = new Map<string, Col>();
  const col = (p: string) => {
    if (!cols.has(p)) cols.set(p, { due: 0, paid: 0, cardPaid: 0, who: [], items: [] });
    return cols.get(p)!;
  };
  for (const p of payers) col(p);
  for (const s of staff) {
    const payer = plan.assign[s.staffId] || UNASSIGNED;
    const c = col(payer);
    c.due += s.st.payable;
    c.paid += s.st.advances + s.st.cardPaid;
    c.cardPaid += s.st.cardPaid;
    c.who.push(s.name.split(" ")[0]);
    c.items.push({ label: s.name, amount: s.st.payable, advances: s.st.advances, done: s.st.payable > 0 && s.st.remaining === 0 });
  }
  for (const e of plan.extras) {
    const c = col(e.payer);
    c.due += e.amount;
    if (e.paid) {
      c.paid += e.amount;
      c.cardPaid += e.amount;
    }
    c.who.push(`${e.label} (${e.amount > 0 ? "+" : "−"}${money(Math.abs(e.amount))})`);
    c.items.push({ label: e.label, amount: e.amount, advances: 0, done: !!e.paid });
  }
  const rows = Array.from(cols.entries()).filter(([p, c]) => p !== UNASSIGNED || c.due !== 0 || c.who.length);
  const tot = rows.reduce((a, [, c]) => ({ due: a.due + c.due, paid: a.paid + c.paid, cardPaid: a.cardPaid + c.cardPaid }), { due: 0, paid: 0, cardPaid: 0 });
  // НДФЛ — с остатка: именно он уходит на карты. Для уже выплаченного на карты налог
  // показываем в «Выдано», чтобы он не пропадал после выплаты. Авансы — без НДФЛ.
  const rest = tot.due - tot.paid;
  const ndflRest = computeNdflOnTop(rest);
  const ndflPaid = computeNdflOnTop(tot.cardPaid);
  const prevPlan = payoutPlanFor(previousPayrollPeriodStart(period.start));
  const hasAssign = Object.keys(plan.assign).length > 0;

  /** Текст для чата: у каждого плательщика — кому и сколько (фидбек Никиты 11.12.2026). */
  function copyText() {
    const payoutDay = new Date(`${period.payoutDate}T12:00:00`).toLocaleDateString("ru-RU", { day: "2-digit", month: "2-digit" });
    const blocks = rows
      .filter(([p, c]) => p !== UNASSIGNED && c.items.length > 0)
      .map(([p, c]) => {
        const lines = c.items.map(
          (it) => `• ${it.label} — ${it.amount < 0 ? "−" : ""}${money(Math.abs(it.amount))}${it.advances ? ` (аванс ${money(it.advances)}, остаток ${money(it.amount - it.advances)})` : ""}${it.done ? " ✅" : ""}`,
        );
        const rest = c.due - c.paid;
        const tail = c.paid > 0 ? (rest > 0 ? ` (выдано ${money(c.paid)}, осталось ${money(rest)})` : " (всё выдано)") : "";
        return `${p} — ${money(c.due)}${tail}\n${lines.join("\n")}`;
      });
    const unassigned = cols.get(UNASSIGNED);
    if (unassigned && unassigned.items.length) {
      blocks.push(`Не распределено — ${money(unassigned.due)}\n${unassigned.items.map((it) => `• ${it.label} — ${money(it.amount)}`).join("\n")}`);
    }
    const text = [`ЗП ${period.label} (выплата ${payoutDay})`, ...blocks, `Итого на руки: ${money(tot.due)}`].join("\n\n");
    const done = () => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    };
    const fallback = () => {
      const ta = document.createElement("textarea");
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      try {
        document.execCommand("copy");
        done();
      } finally {
        ta.remove();
      }
    };
    if (navigator.clipboard?.writeText) navigator.clipboard.writeText(text).then(done, fallback);
    else fallback();
  }

  const cell = { padding: "6px 4px", textAlign: "right" as const, whiteSpace: "nowrap" as const };
  const head = { ...cell, fontSize: 12, color: "var(--muted)", fontWeight: 600 };

  return (
    <div className="card">
      <div className="card-row" style={{ marginBottom: 8 }}>
        <span style={{ fontWeight: 700 }}>Табель на выдачу</span>
        <button className="chip" style={{ cursor: "pointer" }} onClick={copyText}>
          {copied ? "Скопировано ✓" : "Текст для чата"}
        </button>
      </div>

      <div style={{ overflowX: "auto" }}>
        <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 14 }}>
          <thead>
            <tr>
              <th style={{ ...head, textAlign: "left" }}>Кто платит</th>
              <th style={head}>Начислено</th>
              <th style={head}>Выдано</th>
              <th style={head}>Остаток</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(([p, c]) => (
              <tr key={p} style={{ borderTop: "1px solid var(--border)" }}>
                <td style={{ ...cell, textAlign: "left", whiteSpace: "normal" }}>
                  <div style={{ color: p === UNASSIGNED ? "var(--danger)" : undefined }}>{p}</div>
                  <div className="muted" style={{ fontSize: 12 }}>{c.who.join(", ") || "—"}</div>
                </td>
                <td style={cell}>{money(c.due)}</td>
                <td style={cell}>{money(c.paid)}</td>
                <td style={{ ...cell, color: c.due - c.paid > 0 ? "var(--danger)" : undefined }}>{money(c.due - c.paid)}</td>
              </tr>
            ))}
            <tr style={{ borderTop: "2px solid var(--border)", fontWeight: 700 }}>
              <td style={{ ...cell, textAlign: "left" }}>На руки</td>
              <td style={cell}>{money(tot.due)}</td>
              <td style={cell}>{money(tot.paid)}</td>
              <td style={cell}>{money(rest)}</td>
            </tr>
            <tr style={{ borderTop: "1px solid var(--border)", fontWeight: 700 }}>
              <td style={{ ...cell, textAlign: "left" }}>НДФЛ</td>
              <td style={cell} />
              <td style={cell}>{ndflPaid ? money(ndflPaid) : ""}</td>
              <td style={cell}>{money(ndflRest)}</td>
            </tr>
            <tr style={{ borderTop: "1px solid var(--border)", fontWeight: 700 }}>
              <td style={{ ...cell, textAlign: "left" }}>Итого</td>
              <td style={cell} />
              <td style={cell}>{money(tot.paid + ndflPaid)}</td>
              <td style={cell}>{money(rest + ndflRest)}</td>
            </tr>
          </tbody>
        </table>
      </div>

      <div className="eyebrow" style={{ marginTop: 14 }}>Кто кому платит</div>
      {!hasAssign && Object.keys(prevPlan.assign).length > 0 && (
        <button className="btn secondary" style={{ marginBottom: 8 }} onClick={() => save({ ...plan, assign: { ...prevPlan.assign } })}>
          Как в прошлом периоде
        </button>
      )}
      {staff.map((s) => (
        <div key={s.staffId} className="card-row" style={{ borderTop: "1px solid var(--border)", padding: "6px 0", gap: 8 }}>
          <span style={{ flex: 1 }}>
            {s.name} <span className="muted" style={{ fontSize: 13 }}>· {money(s.st.payable)}</span>
            {s.st.advances > 0 && (
              <div className="muted" style={{ fontSize: 12 }}>
                {[
                  s.st.advances - s.st.white > 0 ? `аванс ${money(s.st.advances - s.st.white)}` : "",
                  s.st.white > 0 ? `белая ЗП ${money(s.st.white)} (банк)` : "",
                ]
                  .filter(Boolean)
                  .join(" · ")}
                {` · к выдаче ${money(s.st.remaining)}`}
              </div>
            )}
            {(s.st.carryIn > 0 || s.st.carryOut > 0 || s.st.carryPending > 0) && (
              <div className="muted" style={{ fontSize: 12 }}>
                {s.st.carryIn > 0 ? `+${money(s.st.carryIn)} перенос с прошлой выплаты` : ""}
                {s.st.carryIn > 0 && (s.st.carryOut > 0 || s.st.carryPending > 0) ? " · " : ""}
                {s.st.carryOut > 0 ? `${money(s.st.carryOut)} перенесено на след. выплату` : s.st.carryPending > 0 ? `${money(s.st.carryPending)} перенесётся на след. выплату` : ""}
              </div>
            )}
          </span>
          {s.st.remaining > 0 ? (
            <button
              className="chip accent"
              style={{ cursor: "pointer", flex: "none" }}
              onClick={() => {
                if (confirmId === s.staffId) {
                  settleStaffPeriod(s.staffId, period, s.net);
                  setConfirmId(null);
                } else setConfirmId(s.staffId);
              }}
            >
              {confirmId === s.staffId ? `Выдать ${money(s.st.remaining)}?` : "Выдано"}
            </button>
          ) : s.st.payable > 0 ? (
            <span className="chip" style={{ flex: "none" }}>✓ выдано</span>
          ) : null}
          <select
            value={plan.assign[s.staffId] ?? ""}
            onChange={(e) => {
              const assign = { ...plan.assign };
              if (e.target.value) assign[s.staffId] = e.target.value;
              else delete assign[s.staffId];
              save({ ...plan, assign });
            }}
            style={{ width: "auto", minWidth: 120 }}
          >
            <option value="">— кто платит</option>
            {payers.map((p) => (
              <option key={p} value={p}>
                {p}
              </option>
            ))}
          </select>
        </div>
      ))}

      {plan.extras.length > 0 && <div className="eyebrow" style={{ marginTop: 14 }}>Доп. строки</div>}
      {plan.extras.map((e) => (
        <div key={e.id} className="card-row" style={{ borderTop: "1px solid var(--border)", padding: "6px 0", gap: 8 }}>
          <label style={{ display: "flex", alignItems: "center", gap: 6, flex: 1 }}>
            <input
              type="checkbox"
              checked={!!e.paid}
              onChange={(ev) => save({ ...plan, extras: plan.extras.map((x) => (x.id === e.id ? { ...x, paid: ev.target.checked } : x)) })}
            />
            <span>
              {e.payer}: {e.label} <span className="muted">{e.paid ? "· выдано" : ""}</span>
            </span>
          </label>
          <span style={{ fontWeight: 600, color: e.amount < 0 ? "var(--danger)" : undefined }}>
            {e.amount < 0 ? "−" : "+"}
            {money(Math.abs(e.amount))}
          </span>
          <button className="muted" style={{ background: "none", border: "none", cursor: "pointer", fontSize: 16 }} onClick={() => save({ ...plan, extras: plan.extras.filter((x) => x.id !== e.id) })} aria-label="Удалить">
            ✕
          </button>
        </div>
      ))}

      {adding ? (
        <div style={{ marginTop: 10, display: "grid", gap: 8 }}>
          <select value={exPayer} onChange={(e) => setExPayer(e.target.value)}>
            {payers.map((p) => (
              <option key={p} value={p}>
                {p}
              </option>
            ))}
          </select>
          <input type="text" value={exLabel} onChange={(e) => setExLabel(e.target.value)} placeholder="Что: остаток, замены, Аскар…" />
          <input type="text" inputMode="numeric" value={exAmount} onChange={(e) => setExAmount(e.target.value)} placeholder="Сумма, можно с минусом: -17400" />
          <div className="btn-row">
            <button
              className="btn primary"
              disabled={!exPayer || !exLabel.trim() || !Number(exAmount.replace(/[\s₽]/g, "").replace(",", ".").replace("−", "-"))}
              onClick={() => {
                const amount = Number(exAmount.replace(/[\s₽]/g, "").replace(",", ".").replace("−", "-"));
                save({ ...plan, extras: [...plan.extras, { id: newPayoutExtraId(), payer: exPayer, label: exLabel.trim(), amount }] });
                setExLabel("");
                setExAmount("");
                setAdding(false);
              }}
            >
              Добавить
            </button>
            <button className="btn secondary" onClick={() => setAdding(false)}>
              Отмена
            </button>
          </div>
        </div>
      ) : (
        <button className="btn secondary" style={{ marginTop: 10 }} onClick={() => setAdding(true)}>
          + Строка (остаток, замены, удержание)
        </button>
      )}
      <button
        className="btn primary"
        style={{ marginTop: 14, padding: "14px 16px", fontSize: 16 }}
        onClick={() => {
          const first = staff.find((x) => x.st.remaining > 0) ?? staff[0];
          setCashStaff(first?.staffId ?? "");
          setCashAmount(first ? String(first.st.remaining) : "");
          setCashNote("");
          setCashOpen(true);
        }}
      >
        💵 Выдать наличку из кассы
      </button>
      {cashOpen && (
        <Sheet onClose={() => setCashOpen(false)}>
          <h2 style={{ marginTop: 0, textTransform: "none", color: "var(--ink)", fontSize: 18 }}>Выдать наличку из кассы</h2>
          <div className="muted" style={{ fontSize: 13, marginBottom: 10 }}>
            Запишется аванс наличкой за {period.label}: уменьшит «к выдаче», НДФЛ на него не считается.
          </div>
          <div className="eyebrow">Кому</div>
          <select
            value={cashStaff}
            onChange={(e) => {
              setCashStaff(e.target.value);
              const st = staff.find((x) => x.staffId === e.target.value)?.st;
              if (st) setCashAmount(String(st.remaining));
            }}
            style={{ marginBottom: 10 }}
          >
            {staff.map((x) => (
              <option key={x.staffId} value={x.staffId}>
                {x.name} — к выдаче {money(x.st.remaining)}
              </option>
            ))}
          </select>
          <div className="eyebrow">Сумма, ₽</div>
          <input type="number" inputMode="numeric" value={cashAmount} onChange={(e) => setCashAmount(e.target.value)} style={{ marginBottom: 10 }} />
          <div className="eyebrow">Комментарий (необязательно)</div>
          <input type="text" value={cashNote} onChange={(e) => setCashNote(e.target.value)} placeholder="Аванс наличка" style={{ marginBottom: 14 }} />
          <div className="btn-row">
            <button className="btn secondary" onClick={() => setCashOpen(false)}>
              Отмена
            </button>
            <button
              className="btn primary"
              disabled={!cashStaff || !(Number(cashAmount) > 0)}
              onClick={() => {
                addPayout(cashStaff, Math.round(Number(cashAmount)), new Date().toISOString().slice(0, 10), cashNote.trim() || "Аванс наличка из кассы", "advance", true, period.start);
                setCashOpen(false);
              }}
            >
              Выдать {Number(cashAmount) > 0 ? money(Number(cashAmount)) : ""}
            </button>
          </div>
        </Sheet>
      )}
      {saveError && (
        <div style={{ color: "var(--danger)", fontSize: 13, marginTop: 8 }}>
          Не сохранилось — нужно выполнить SQL 0046 (таблица payout_plans).
        </div>
      )}
      <div className="muted" style={{ fontSize: 12, marginTop: 8 }}>
        Суммы округлены до 100 ₽ вниз, остаток переносится на следующую выплату. «Выдано» — авансы (в том числе наличка из кассы), белая ЗП и записанные выплаты. НДФЛ считается с остатка, который уйдёт на карты; на авансы и белую ЗП — нет. Кнопка «Выдано» записывает выплату сотруднику (видна в его карточке) и фиксирует перенос. Доп. строки попадают в «Выдано» после галочки. Список плательщиков — в Настройках.
      </div>
    </div>
  );
}
