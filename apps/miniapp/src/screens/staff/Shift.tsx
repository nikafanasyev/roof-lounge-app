import { useEffect, useState } from "react";
import { useStore } from "@/data/useStore";
import {
  closeShift,
  getCurrentStaffRole,
  getStaffProfile,
  isChecklistComplete,
  openShift,
  setCurrentStaffRole,
  shiftStore,
  toggleCloseChecklistItem,
  toggleOpenChecklistItem,
} from "@/data/repo";
import CameraCapture from "@/components/CameraCapture";
import { isCurrentUserManager } from "@/lib/telegram";
import { businessDateIso, fetchMyArrivalToday, fetchMyShiftTimesToday, fetchTodayArrivals, getTechTasksForRoleOnDate, getTechTasksWithCarry, mondayOfIso, loadTechMarks, markTechTaskDoneByStaff, techMarkFor, techMarksStore, techTasksStore, recordArrival, recordDeparture, shiftTimesFor, fetchMyArrivalChecklist, saveMyArrivalChecklist, SIMPLE_ROLE_CHECKLISTS, scheduleStore, sendTechPhotos, staffProfileStore, techRoleKeyForWorkRole } from "@/data/repo";
import type { TodayArrival } from "@/data/repo";
import { ROLE_LABELS as ALL_ROLE_LABELS } from "@/lib/roles";
import type { ChecklistItem, StaffRole, WorkRole } from "@/types";

const ROLE_LABELS: Record<StaffRole, string> = { bar: "Бар", hookah: "Кальяны" };

const MAX_SHIFT_PHOTOS = 3; // обязательна минимум одна, максимум три
const MAX_BAR_PHOTOS = 6; // у бара больше зон для фото (фидбек Никиты 22.11.2026)

interface CapturedPhoto {
  url: string;
  blob: Blob;
}

/** Одно окно для фото смены: первое обязательно, можно добавить до MAX_SHIFT_PHOTOS. */
function PhotoSet({ photos, onChange, max = MAX_SHIFT_PHOTOS, optional = false }: { photos: CapturedPhoto[]; onChange: (next: CapturedPhoto[]) => void; max?: number; optional?: boolean }) {
  return (
    <div>
      {photos.length > 0 && (
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 8 }}>
          {photos.map((ph, i) => (
            <div key={ph.url} style={{ position: "relative", width: 96, height: 96 }}>
              <img src={ph.url} alt="" style={{ width: "100%", height: "100%", objectFit: "cover", borderRadius: 8, display: "block" }} />
              <button
                type="button"
                aria-label="Убрать фото"
                onClick={() => onChange(photos.filter((_, j) => j !== i))}
                style={{ position: "absolute", top: 4, right: 4, width: 22, height: 22, borderRadius: 11, border: "none", background: "rgba(0,0,0,0.6)", color: "#fff", cursor: "pointer", lineHeight: "22px", padding: 0 }}
              >
                ✕
              </button>
            </div>
          ))}
        </div>
      )}
      {photos.length < max && (
        <CameraCapture
          onCapture={(url, blob) => onChange([...photos, { url, blob }])}
          label={photos.length === 0 ? (optional ? "Добавить фото" : "Сделать фото (обязательно)") : `Добавить фото (${photos.length} из ${max})`}
        />
      )}
    </div>
  );
}

/** Отметки тех. задач за текущую неделю — для переноса невыполненных (подписка + загрузка). */
function useTechWeekMarks() {
  useStore(techMarksStore);
  useStore(techTasksStore);
  useEffect(() => {
    loadTechMarks(mondayOfIso(businessDateIso()), businessDateIso());
  }, []);
}

/** Отправка фото выполнения тех. задачи руководителю (до трёх фото, минимум одно). */
function TechPhotoSender({ role, task, date }: { role: WorkRole; task: string; date?: string }) {
  useStore(techMarksStore);
  useStore(techTasksStore);
  const today = date ?? businessDateIso();
  const roleKey = techRoleKeyForWorkRole(role) ?? "";
  useEffect(() => {
    loadTechMarks(mondayOfIso(businessDateIso()), businessDateIso());
  }, [today]);
  const mark = techMarkFor(today, roleKey, task);
  const [open, setOpen] = useState(false);
  const [photos, setPhotos] = useState<CapturedPhoto[]>([]);
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState("");

  async function send() {
    setBusy(true);
    setError("");
    const ok = await sendTechPhotos(role, task, photos.map((p) => p.blob));
    setBusy(false);
    if (!ok) return setError("Не получилось отправить, попробуйте ещё раз");
    if (roleKey) void markTechTaskDoneByStaff(today, roleKey, task);
    setSent(true);
    setOpen(false);
    setPhotos([]);
  }

  if (mark?.approvedAt && !open) {
    return (
      <div className="muted" style={{ fontSize: 13, margin: "-4px 0 12px 4px", color: "var(--good, #3fb950)" }}>
        ✓ Принято руководителем
      </div>
    );
  }
  if ((sent || mark?.doneAt) && !open) {
    return (
      <div className="muted" style={{ fontSize: 13, margin: "-4px 0 12px 4px" }}>
        ✓ Отмечено выполненным · ждёт проверки руководителя{" "}
        <button type="button" className="btn ghost" style={{ padding: "2px 8px", fontSize: 12 }} onClick={() => { setSent(false); setOpen(true); }}>
          ещё фото
        </button>
      </div>
    );
  }
  if (!open) {
    return (
      <button className="btn secondary" style={{ width: "100%", margin: "-4px 0 12px" }} onClick={() => setOpen(true)}>
        📸 Отправить фото выполнения
      </button>
    );
  }
  return (
    <div className="card" style={{ marginTop: -4 }}>
      <div className="eyebrow">Фото выполненной работы (со штампом даты и времени)</div>
      <PhotoSet photos={photos} onChange={setPhotos} />
      {error && <div style={{ color: "var(--danger, #e5484d)", fontSize: 13, marginTop: 8 }}>{error}</div>}
      <div className="btn-row" style={{ marginTop: 10 }}>
        <button className="btn primary" disabled={photos.length === 0 || busy} onClick={send}>
          {busy ? "Отправляем…" : photos.length === 0 ? "Сделайте фото" : "Отправить"}
        </button>
        <button className="btn secondary" onClick={() => { setOpen(false); setPhotos([]); }}>
          Отмена
        </button>
      </div>
    </div>
  );
}

/** Статусы всех зон сегодня: бар и кальяны из смены заведения, остальные — по отметкам прихода и графику. */
function ZoneStatuses({ shift }: { shift: ReturnType<typeof shiftStore.get> }) {
  const schedule = useStore(scheduleStore);
  const [arrivals, setArrivals] = useState<TodayArrival[]>([]);
  useEffect(() => {
    let alive = true;
    const load = () => fetchTodayArrivals().then((a) => alive && setArrivals(a));
    load();
    const t = setInterval(load, 30000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, []);
  const today = businessDateIso();
  const scheduled = new Set(schedule.filter((e) => e.date.slice(0, 10) === today).map((e) => e.role));
  const order: WorkRole[] = ["bar", "hookah", "waiter", "kitchen", "cleaning"];

  return (
    <div className="card">
      {order.map((r, i) => {
        let state: string;
        let who: string | undefined;
        if (r === "bar" || r === "hookah") {
          const rs = r === "bar" ? shift.bar : shift.hookah;
          state = rs.closedAt ? "закрыта" : rs.openedAt ? "открыта" : "не открыта";
          who = rs.openedBy && !rs.closedAt ? rs.openedBy : undefined;
        } else {
          // Человек на двух ролях (кухня + клининг) отмечается один раз — засчитываем приход
          // и для второй роли, если он стоит на неё в графике сегодня.
          const scheduledIds = new Set(schedule.filter((e) => e.date.slice(0, 10) === today && e.role === r).map((e) => e.staffId));
          const list = arrivals.filter((a) => a.role === r || (a.staffId && scheduledIds.has(a.staffId)));
          const active = list.find((a) => !a.closedAt);
          if (active) {
            state = "открыта";
            who = active.staffName;
          } else if (list.length > 0) {
            state = "закрыта";
          } else {
            state = scheduled.has(r) ? "не открыта" : "нет в графике";
          }
        }
        return (
          <div key={r} className="card-row" style={{ marginTop: i === 0 ? 0 : 8 }}>
            <span>{ALL_ROLE_LABELS[r]}</span>
            <span className="muted" style={{ fontSize: 13 }}>
              {state}
              {who ? ` · ${who}` : ""}
            </span>
          </div>
        );
      })}
    </div>
  );
}

/** Чек-лист с пунктами, сгруппированными по секции (если она задана в данных). */
function ChecklistGroups({
  items,
  onToggle,
}: {
  items: ChecklistItem[];
  onToggle: (itemId: string) => void;
}) {
  const groups: { section?: string; items: ChecklistItem[] }[] = [];
  for (const item of items) {
    const last = groups[groups.length - 1];
    if (last && last.section === item.section) {
      last.items.push(item);
    } else {
      groups.push({ section: item.section, items: [item] });
    }
  }
  return (
    <>
      {groups.map((group, idx) => (
        <div key={idx}>
          {group.section && (
            <div className="eyebrow" style={{ marginTop: idx === 0 ? 0 : 12 }}>
              {group.section}
            </div>
          )}
          {group.items.map((item) => (
            <label key={item.id} className="card card-row" style={{ cursor: "pointer" }}>
              <span>{item.label}</span>
              <input type="checkbox" checked={item.done} onChange={() => onToggle(item.id)} />
            </label>
          ))}
        </div>
      ))}
    </>
  );
}

function ZoneShift() {
  const shift = useStore(shiftStore);
  useTechWeekMarks();
  const [role, setRole] = useState<StaffRole>(getCurrentStaffRole);
  const [handoverNote, setHandoverNote] = useState("");
  const [openPhotos, setOpenPhotos] = useState<CapturedPhoto[]>([]);
  const [closePhotos, setClosePhotos] = useState<CapturedPhoto[]>([]);
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState("");
  // Шаг 1 — пришёл: фото в заведении (время прихода, от него считается опоздание).
  // Шаг 2 — чек-лист и открытие зоны (фидбек Никиты 29.11.2026).
  const [arrivedAt, setArrivedAt] = useState<string | undefined>();
  const [arrivalLoaded, setArrivalLoaded] = useState(false);
  const [arrivalPhoto, setArrivalPhoto] = useState<CapturedPhoto | undefined>();
  useEffect(() => {
    fetchMyShiftTimesToday()
      .then((t) => setArrivedAt(t.openedAt))
      .finally(() => setArrivalLoaded(true));
  }, []);

  const roleShift = role === "bar" ? shift.bar : shift.hookah;

  function selectRole(next: StaffRole) {
    setRole(next);
    setCurrentStaffRole(next);
  }

  const openReady = isChecklistComplete(roleShift.openChecklist) && !!arrivedAt;
  const closeReady = isChecklistComplete(roleShift.closeChecklist) && closePhotos.length >= 1;

  // У каждой зоны (бар/кальяны) своё открытие и закрытие, по отметке самой
  // зоны, а не по общему статусу смены: смену могут открыть двое сотрудников,
  // каждый — свою зону (фидбек Никиты 12.11.2026).
  const roleOpened = !!roleShift.openedAt;
  const roleClosed = !!roleShift.closedAt;
  const showOpenChecklist = !roleOpened;
  // Закрыть зону может тот, кто её открыл, или руководитель — чтобы сотрудник
  // не закрывал чужую зону (фидбек Никиты 19.11.2026).
  const myName = getStaffProfile().name;
  // Если неизвестно, кто открыл зону, закрыть её может только тот, кто стоит на неё
  // в графике сегодня, или руководитель (фидбек Никиты 29.11.2026).
  const scheduledHere = scheduleStore
    .get()
    .some((e) => e.staffId === getStaffProfile().id && e.role === role && e.date.slice(0, 10) === businessDateIso());
  // Сравниваем по id сотрудника, не по имени (имя могло не подгрузиться — 30.11 Артём не мог закрыть бар).
  void myName;
  const canCloseZone = isCurrentUserManager() || (roleShift.openedById ? roleShift.openedById === getStaffProfile().id : scheduledHere);
  const showCloseChecklist = roleOpened && !roleClosed && canCloseZone;
  const techKey = techRoleKeyForWorkRole(role);
  const techTasks = techKey ? getTechTasksWithCarry(techKey, businessDateIso()) : [];

  return (
    <div className="screen">
      <h1>Смена</h1>

      <div className="card">
        <div className="card-row">
          <span>
            <span className={`badge-dot ${shift.status === "open" ? "done" : "open"}`} />
            Статус: {shift.status === "open" ? "открыта" : "закрыта"}
          </span>
        </div>
        {shift.openedAt && (
          <div className="muted" style={{ fontSize: 13, marginTop: 6 }}>
            Открыта в {new Date(shift.openedAt).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" })}
            {shift.openedBy ? ` · ${shift.openedBy}` : ""}
          </div>
        )}
      </div>

      <ZoneStatuses shift={shift} />

      <div className="eyebrow" style={{ marginTop: 4 }}>
        Моя зона на этой смене
      </div>
      <div className="card-row" style={{ gap: 8 }}>
        {(Object.keys(ROLE_LABELS) as StaffRole[]).map((r) => (
          <button
            key={r}
            className={`btn ${role === r ? "primary" : ""}`}
            style={{ flex: 1 }}
            onClick={() => selectRole(r)}
          >
            {ROLE_LABELS[r]}
          </button>
        ))}
      </div>

      {showOpenChecklist && arrivalLoaded && !arrivedAt && (
        <>
          <h2>Шаг 1. Вы на месте</h2>
          <div className="muted" style={{ fontSize: 13, marginBottom: 8 }}>
            Сфотографируйтесь в заведении — по этому фото фиксируется время прихода. Потом откроется чек-лист.
          </div>
          <CameraCapture previewUrl={arrivalPhoto?.url} onCapture={(url, blob) => setArrivalPhoto({ url, blob })} label="Сфотографироваться в заведении" />
          <button
            className="btn primary"
            style={{ marginTop: 12 }}
            disabled={!arrivalPhoto || sending}
            onClick={async () => {
              if (!arrivalPhoto) return;
              setSending(true);
              setSendError("");
              const res = await recordArrival(role, arrivalPhoto.blob);
              setSending(false);
              if (!res.ok) return setSendError("Не получилось отправить — проверьте интернет и попробуйте ещё раз.");
              setArrivedAt(res.openedAt);
              setArrivalPhoto(undefined);
            }}
          >
            {sending ? "Отправляем…" : arrivalPhoto ? "Я на месте" : "Сделайте фото"}
          </button>
          {sendError && <div style={{ color: "var(--danger, #e5484d)", fontSize: 13, marginTop: 8 }}>{sendError}</div>}
        </>
      )}

      {showOpenChecklist && arrivedAt && (
        <>
          <div
            className="card"
            style={{ marginTop: 12, borderColor: "var(--warn, #d4a017)", background: "rgba(212,160,23,0.08)" }}
          >
            <div style={{ fontWeight: 700 }}>⚠️ Смена ещё НЕ открыта</div>
            <div className="muted" style={{ fontSize: 13, marginTop: 4 }}>
              Вы отметились «на месте» в {new Date(arrivedAt).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" })}. Отметьте все пункты чек-листа ниже и
              нажмите «Открыть смену» — без этого зону вечером закрыть не получится.
            </div>
          </div>
          <h2>Шаг 2. Чек-лист открытия — {ROLE_LABELS[role]}</h2>
          <ChecklistGroups items={roleShift.openChecklist} onToggle={(id) => toggleOpenChecklistItem(role, id)} />

          <div className="eyebrow" style={{ marginTop: 8 }}>
            Фото зоны (по желанию, уходят руководителю в Telegram)
          </div>
          <PhotoSet photos={openPhotos} onChange={setOpenPhotos} max={role === "bar" ? MAX_BAR_PHOTOS : MAX_SHIFT_PHOTOS} optional />

          <button
            className="btn primary"
            style={{ marginTop: 12 }}
            disabled={!openReady || sending}
            onClick={async () => {
              setSending(true);
              setSendError("");
              const ok = await openShift(role, getStaffProfile().name, openPhotos.map((x) => x.blob));
              setSending(false);
              if (!ok) return setSendError("Не получилось отправить — проверьте интернет и нажмите «Отправить» ещё раз. Не закрывайте приложение, пока идёт отправка.");
              setOpenPhotos([]);
            }}
          >
            {sending ? "Открываем…" : openReady ? "Открыть смену" : "Отметьте все пункты"}
          </button>
          {sendError && <div style={{ color: "var(--danger, #e5484d)", fontSize: 13, marginTop: 8 }}>{sendError}</div>}
        </>
      )}

      {/* Тех. задачи показываем всем зонам, включая бар (фидбек Никиты 07.12.2026:
          у бара задачи есть в «Тех. задачах», а на «Смене» их не было). */}
      {roleOpened && !roleClosed && (
        <>
          <div className="eyebrow" style={{ marginTop: 20 }}>
            Тех. задача на сегодня
          </div>
          {techTasks.length === 0 && <div className="card muted">На сегодня тех. задач нет</div>}
          {techTasks.map((t, i) => (
            <div key={i}>
              <div className="card">
                <div>{t.task}</div>
                <div className="muted" style={{ fontSize: 12 }}>
                  {t.note}
                </div>
              </div>
              <TechPhotoSender role={role} task={t.task} date={t.date} />
            </div>
          ))}
        </>
      )}

      {roleOpened && !roleClosed && !canCloseZone && (
        <div className="card muted" style={{ marginTop: 12 }}>
          Зону «{ROLE_LABELS[role]}» открыл(а) {roleShift.openedBy ?? "другой сотрудник"}. Закрыть её может он(а), тот, кто стоит на неё в графике, или руководитель.
        </div>
      )}

      {/* Зона уже открыта, а чек-лист открытия заполнен не до конца (открыли до обновления,
          или добавили новый пункт, например «Написать стоп-лист») — можно дозаполнить. */}
      {roleOpened && !roleClosed && canCloseZone && !isChecklistComplete(roleShift.openChecklist) && (
        <>
          <h2>Чек-лист открытия — дозаполнить</h2>
          <div className="muted" style={{ fontSize: 13, marginTop: -6, marginBottom: 8 }}>
            Отмечено {roleShift.openChecklist.filter((i) => i.done).length} из {roleShift.openChecklist.length}. Отметки сохраняются сразу.
          </div>
          <ChecklistGroups items={roleShift.openChecklist} onToggle={(id) => toggleOpenChecklistItem(role, id)} />
        </>
      )}

      {showCloseChecklist && (
        <>
          <h2>Чек-лист закрытия — {ROLE_LABELS[role]}</h2>
          <ChecklistGroups items={roleShift.closeChecklist} onToggle={(id) => toggleCloseChecklistItem(role, id)} />

          <div className="eyebrow" style={{ marginTop: 8 }}>
            Фото контрольных зон (со штампом даты и времени, уходит руководителю в Telegram)
          </div>
          <PhotoSet photos={closePhotos} onChange={setClosePhotos} max={role === "bar" ? MAX_BAR_PHOTOS : MAX_SHIFT_PHOTOS} />

          <div className="eyebrow" style={{ marginTop: 12 }}>
            Передача смены (заметка для следующей)
          </div>
          <textarea
            value={handoverNote}
            onChange={(e) => setHandoverNote(e.target.value)}
            placeholder="Например: стол №4 — проблема с розеткой, завтра бронь на 12 человек"
            style={{ marginBottom: 16 }}
          />

          <button
            className="btn primary"
            disabled={!closeReady || sending}
            onClick={async () => {
              setSending(true);
              setSendError("");
              const ok = await closeShift(role, getStaffProfile().name, handoverNote || undefined, closePhotos.map((x) => x.blob));
              setSending(false);
              if (!ok) return setSendError("Не получилось отправить — проверьте интернет и нажмите «Отправить» ещё раз. Не закрывайте приложение, пока идёт отправка.");
              setClosePhotos([]);
              setHandoverNote("");
            }}
          >
            {sending ? "Отправляем фото…" : closeReady ? "Отправить" : !isChecklistComplete(roleShift.closeChecklist) ? "Отметьте все пункты" : "Сделайте хотя бы одно фото"}
          </button>
          {sendError && <div style={{ color: "var(--danger, #e5484d)", fontSize: 13, marginTop: 8 }}>{sendError}</div>}
        </>
      )}

      {roleOpened && roleClosed && (
        <div className="card muted" style={{ marginTop: 12 }}>
          Зона «{ROLE_LABELS[role]}» закрыта{roleShift.closedBy ? ` · ${roleShift.closedBy}` : ""}.
        </div>
      )}

      {shift.handoverNote && shift.status === "closed" && (
        <>
          <div className="eyebrow" style={{ marginTop: 20 }}>
            Заметка предыдущей смены
          </div>
          <div className="card muted">{shift.handoverNote}</div>
        </>
      )}
    </div>
  );
}

/** Кухня и клининг: без чек-листа — кнопка "Открыть смену" + фото на месте. */
/**
 * Смена ролей без зоны (кухня, клининг, официант). Если у человека сегодня
 * несколько таких ролей (Азиза: кухня + клининг), экран общий: одно фото прихода
 * и одно фото ухода, чек-листы и тех. задачи всех ролей (фидбек Никиты 29.11.2026).
 */
function SimpleShift({ roles }: { roles: SimpleRole[] }) {
  useTechWeekMarks();
  // Приход записываем под ролью с самым ранним началом смены — от неё считается опоздание.
  const role = [...roles].sort((a, b) => shiftTimesFor(a, businessDateIso()).start.localeCompare(shiftTimesFor(b, businessDateIso()).start))[0];
  const [openedAt, setOpenedAt] = useState<string | undefined>();
  const [closedAt, setClosedAt] = useState<string | undefined>();
  const [closePhoto, setClosePhoto] = useState<CapturedPhoto | undefined>();
  const [photo, setPhoto] = useState<CapturedPhoto | undefined>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    // Закрытие смены с фото — у всех ролей без чек-листа (кухня, клининг, официант),
    // не только у официанта (фидбек Никиты 26.11.2026).
    fetchMyShiftTimesToday().then((t) => {
      setOpenedAt(t.openedAt);
      setClosedAt(t.closedAt);
    });
  }, [role]);
  const techByRole = roles.map((r) => {
    const key = techRoleKeyForWorkRole(r);
    return { role: r, tasks: key ? getTechTasksWithCarry(key, businessDateIso()) : [] };
  });
  const techTotal = techByRole.reduce((n, x) => n + x.tasks.length, 0);

  async function open() {
    if (!photo) return;
    setBusy(true);
    setError("");
    const res = await recordArrival(role, photo.blob);
    setBusy(false);
    if (!res.ok) return setError("Не получилось открыть смену, попробуйте ещё раз");
    setOpenedAt(res.openedAt);
    setPhoto(undefined);
  }

  // Короткий чек-лист (кухня — «Написать стоп-лист»), отметки — в запись прихода.
  const [miniList, setMiniList] = useState<ChecklistItem[]>([]);
  useEffect(() => {
    if (openedAt) fetchMyArrivalChecklist(roles).then(setMiniList);
  }, [openedAt, roles.join(",")]);
  function toggleMini(id: string) {
    const next = miniList.map((i) => (i.id === id ? { ...i, done: !i.done } : i));
    setMiniList(next);
    void saveMyArrivalChecklist(next);
  }

  async function close() {
    if (!closePhoto) return;
    setBusy(true);
    setError("");
    const res = await recordDeparture(role, closePhoto.blob);
    setBusy(false);
    if (!res.ok) return setError("Не получилось закрыть смену, попробуйте ещё раз");
    setClosedAt(res.closedAt);
    setClosePhoto(undefined);
  }

  return (
    <div className="screen">
      <h1>Смена</h1>
      {roles.length > 1 && (
        <div className="muted" style={{ fontSize: 13, marginTop: -6, marginBottom: 10 }}>
          Сегодня у вас: {roles.map((r) => ALL_ROLE_LABELS[r]).join(" + ")}
        </div>
      )}
      {!openedAt ? (
        <>
          <div className="eyebrow">Фото на месте (со штампом даты и времени, уходит руководителю в Telegram)</div>
          <CameraCapture previewUrl={photo?.url} onCapture={(url, blob) => setPhoto({ url, blob })} label="Сфотографироваться в заведении" />
          {error && <div style={{ color: "var(--danger, #e5484d)", fontSize: 13, marginTop: 8 }}>{error}</div>}
          <button className="btn primary" style={{ marginTop: 12, width: "100%" }} disabled={!photo || busy} onClick={open}>
            {busy ? "Открываем…" : photo ? "Открыть смену" : "Сделайте фото"}
          </button>
        </>
      ) : (
        <>
          <div className="card">
            <span className="badge-dot done" />
            Смена открыта в {new Date(openedAt).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" })}
          </div>
          {roles.some((r) => (SIMPLE_ROLE_CHECKLISTS[r]?.length ?? 0) > 0) && miniList.length > 0 && (
            <>
              <div className="eyebrow" style={{ marginTop: 16 }}>
                Чек-лист открытия
              </div>
              <ChecklistGroups items={miniList} onToggle={toggleMini} />
            </>
          )}
          <div className="eyebrow" style={{ marginTop: 20 }}>
            Тех. задачи на сегодня
          </div>
          {techTotal === 0 && <div className="card muted">На сегодня тех. задач нет</div>}
          {techByRole.map(({ role: r, tasks }) =>
            tasks.map((t, i) => (
              <div key={`${r}-${i}`}>
                <div className="card">
                  <div>{t.task}</div>
                  <div className="muted" style={{ fontSize: 12 }}>
                    {roles.length > 1 ? `${ALL_ROLE_LABELS[r]} · ` : ""}
                    {t.note}
                  </div>
                </div>
                <TechPhotoSender role={r} task={t.task} date={t.date} />
              </div>
            )),
          )}
          {!closedAt && (
            <>
              <div className="eyebrow" style={{ marginTop: 20 }}>
                Закрытие смены: фото (со штампом даты и времени)
              </div>
              <CameraCapture previewUrl={closePhoto?.url} onCapture={(url, blob) => setClosePhoto({ url, blob })} label="Сфотографировать зал" />
              {error && <div style={{ color: "var(--danger, #e5484d)", fontSize: 13, marginTop: 8 }}>{error}</div>}
              <button className="btn primary" style={{ marginTop: 12, width: "100%" }} disabled={!closePhoto || busy} onClick={close}>
                {busy ? "Закрываем…" : closePhoto ? "Закрыть смену" : "Сделайте фото"}
              </button>
            </>
          )}
          {closedAt && (
            <div className="card" style={{ marginTop: 12 }}>
              <span className="badge-dot done" />
              Смена закрыта в {new Date(closedAt).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" })}
            </div>
          )}
        </>
      )}
    </div>
  );
}

type SimpleRole = "kitchen" | "cleaning" | "waiter";
const isSimpleRole = (r?: WorkRole): r is SimpleRole => r === "kitchen" || r === "cleaning" || r === "waiter";

/** Роль по должности, если в карточке роль не задана: «Повар» → кухня, «Клинер» → клининг и т.п. */
function roleFromPosition(position?: string): WorkRole | undefined {
  const p = (position ?? "").toLowerCase();
  if (/повар|кух|шеф/.test(p)) return "kitchen";
  if (/клин|уборщ/.test(p)) return "cleaning";
  if (/официант/.test(p)) return "waiter";
  if (/бармен|бар/.test(p)) return "bar";
  if (/кальян/.test(p)) return "hookah";
  return undefined;
}

/**
 * Какой экран смены показать. Приоритет: график на сегодня → роль в карточке →
 * должность. Чек-листы бара/кальянов — только для этих ролей и руководителей
 * (фидбек Никиты 19.11.2026: повару и клинерам показывался чек-лист бара).
 */
export default function Shift() {
  const me = useStore(staffProfileStore);
  const schedule = useStore(scheduleStore);
  const today = businessDateIso();
  const todayRoles = schedule.filter((e) => e.staffId === me.id && e.date.slice(0, 10) === today).map((e) => e.role);
  const scheduledZone = todayRoles.find((r) => r === "bar" || r === "hookah");
  const scheduledSimple = [...new Set(todayRoles.filter(isSimpleRole))];
  const role = me.role ?? roleFromPosition(me.position);

  if (scheduledZone) return <ZoneShift />;
  if (scheduledSimple.length) return <SimpleShift roles={scheduledSimple} />;
  if (isSimpleRole(role)) return <SimpleShift roles={[role]} />;
  if (role === "bar" || role === "hookah" || isCurrentUserManager()) return <ZoneShift />;
  return (
    <div className="screen">
      <h1>Смена</h1>
      <div className="card muted">
        В вашей карточке не указана роль на смене, и сегодня вас нет в графике. Попросите руководителя указать роль (Бар, Кальяны,
        Кухня, Клининг или Официант) в разделе «Сотрудники».
      </div>
    </div>
  );
}
