import { useStore } from "@/data/useStore";
import { adjustmentsStore, listAdjustmentsForStaff } from "@/data/repo";

function money(n: number): string {
  return Math.round(n).toLocaleString("ru-RU") + " ₽";
}

/** Штрафы сотрудника по датам (раскрывающийся список под плашкой «Штрафы»), фидбек 26.12.2026. */
export function FinesList({ staffId, fromIso, toIso }: { staffId: string; fromIso?: string; toIso?: string }) {
  useStore(adjustmentsStore);
  const fines = listAdjustmentsForStaff(staffId)
    .filter((a) => a.type === "fine")
    .filter((a) => (!fromIso || a.date.slice(0, 10) >= fromIso) && (!toIso || a.date.slice(0, 10) <= toIso));
  if (!fines.length) return <div className="muted" style={{ fontSize: 13, padding: "6px 0" }}>Штрафов нет</div>;
  return (
    <div>
      {fines.map((a) => (
        <div key={a.id} style={{ display: "flex", justifyContent: "space-between", gap: 8, fontSize: 13, padding: "6px 0", borderTop: "1px solid var(--border)" }}>
          <span className="muted">
            {new Date(`${a.date.slice(0, 10)}T12:00:00`).toLocaleDateString("ru-RU", { day: "2-digit", month: "2-digit" })} · {a.reason}
          </span>
          <span style={{ fontWeight: 600, color: "var(--danger)", whiteSpace: "nowrap" }}>−{money(a.amount)}</span>
        </div>
      ))}
    </div>
  );
}
