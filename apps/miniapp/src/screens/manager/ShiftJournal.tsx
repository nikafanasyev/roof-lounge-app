import { useEffect, useState } from "react";
import { fetchShiftJournal, type JournalDay, type JournalZone } from "@/data/repo";
import { ROLE_COLORS, ROLE_LABELS } from "@/lib/roles";
import type { ChecklistItem } from "@/types";

const hm = (iso?: string) => (iso ? new Date(iso).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" }) : "—");

function Checklist({ title, items }: { title: string; items?: ChecklistItem[] }) {
  if (!items?.length) return null;
  const done = items.filter((i) => i.done).length;
  return (
    <div style={{ marginTop: 8 }}>
      <div className="muted" style={{ fontSize: 12, fontWeight: 600 }}>
        {title}: {done} из {items.length}
      </div>
      {items.map((i) => (
        <div key={i.id} style={{ display: "flex", gap: 6, fontSize: 13, padding: "2px 0", opacity: i.done ? 1 : 0.75 }}>
          <span style={{ color: i.done ? "var(--good, #3fb950)" : "var(--danger, #e5484d)", flex: "none" }}>{i.done ? "✓" : "✗"}</span>
          <span>{i.label}</span>
        </div>
      ))}
    </div>
  );
}

function ZoneRow({ z }: { z: JournalZone }) {
  const [open, setOpen] = useState(false);
  const hasLists = !!(z.openChecklist?.length || z.closeChecklist?.length);
  return (
    <div style={{ borderTop: "1px solid var(--border)" }}>
      <button
        onClick={() => setOpen((v) => !v)}
        style={{ display: "flex", width: "100%", gap: 8, alignItems: "center", padding: "9px 0", background: "none", border: "none", color: "inherit", font: "inherit", cursor: "pointer", textAlign: "left" }}
      >
        <span style={{ width: 8, height: 8, borderRadius: "50%", background: ROLE_COLORS[z.role], flex: "none" }} />
        <span className="muted" style={{ width: 76, flex: "none", fontSize: 14 }}>
          {ROLE_LABELS[z.role]}
        </span>
        <span style={{ flex: 1, minWidth: 0 }}>
          <span style={{ fontWeight: 600 }}>{z.staffName ?? "—"}</span>
          <span className="muted" style={{ display: "block", fontSize: 12 }}>
            {z.arrivedAt && z.arrivedAt !== z.openedAt ? `пришёл ${hm(z.arrivedAt)} · ` : ""}
            открыл {hm(z.openedAt)} · {z.closedAt ? `закрыл ${hm(z.closedAt)}${z.closedBy && z.closedBy !== z.staffName ? ` (${z.closedBy})` : ""}` : "не закрыта"}
          </span>
        </span>
        <span className="muted">{open ? "▾" : "▸"}</span>
      </button>
      {open && (
        <div style={{ paddingBottom: 10, paddingLeft: 16 }}>
          {hasLists ? (
            <>
              <Checklist title="Открытие" items={z.openChecklist} />
              <Checklist title="Закрытие" items={z.closedAt ? z.closeChecklist : undefined} />
            </>
          ) : (
            <div className="muted" style={{ fontSize: 13 }}>У этой роли нет чек-листа — только фото прихода и ухода (в чате Telegram).</div>
          )}
        </div>
      )}
    </div>
  );
}

/** Журнал смен: по дням — кто открыл/закрыл бар, кальяны, кухню, клининг; провал в чек-листы. */
export default function ShiftJournal() {
  const [days, setDays] = useState<JournalDay[] | null>(null);
  useEffect(() => {
    fetchShiftJournal(14).then(setDays);
  }, []);

  return (
    <div className="screen">
      <h1>Журнал смен</h1>
      <p className="muted" style={{ fontSize: 13, marginTop: -8, marginBottom: 12 }}>
        Кто пришёл, открыл и закрыл смену по каждой зоне. Нажмите на сотрудника, чтобы увидеть отмеченные пункты чек-листа.
      </p>
      {!days && <div className="muted">Загружаем…</div>}
      {days?.length === 0 && <div className="list-empty">Смен пока нет</div>}
      {days?.map((d) => {
        const dt = new Date(`${d.date}T12:00:00`);
        return (
          <div key={d.date} className="card" style={{ paddingBottom: 6 }}>
            <div style={{ fontWeight: 700, textTransform: "capitalize", marginBottom: 4 }}>
              {dt.toLocaleDateString("ru-RU", { weekday: "short", day: "2-digit", month: "2-digit" })}
            </div>
            {d.zones.map((z, i) => (
              <ZoneRow key={i} z={z} />
            ))}
          </div>
        );
      })}
    </div>
  );
}
