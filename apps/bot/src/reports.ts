import ExcelJS from "exceljs";
import type { SupabaseClient } from "@supabase/supabase-js";

// Excel-отчёты, которые бот собирает сам и присылает в личку (см. запрос
// Никиты 12.11.2026: "формировать Excel и отправлять мне в личку").
// Итоги — живые формулы, как в выгрузке из мини-аппа.

const ymd = (y: number, m: number, d: number) => new Date(Date.UTC(y, m - 1, d)).toISOString().slice(0, 10);

/** Зарплатные периоды 11–24 и 25–10 (копия getPayrollPeriodForDate из мини-аппа). */
export function payrollPeriodForDate(dateIso: string) {
  const [year, month, day] = dateIso.split("-").map(Number);
  if (day >= 11 && day <= 24) return { start: ymd(year, month, 11), end: ymd(year, month, 24) };
  if (day >= 25) return { start: ymd(year, month, 25), end: ymd(year, month + 1, 10) };
  return { start: ymd(year, month - 1, 25), end: ymd(year, month, 10) };
}

const fmtDate = (iso: string) => iso.split("-").reverse().join(".");
const ROLE_LABELS: Record<string, string> = { bar: "Бар", hookah: "Кальяны", kitchen: "Кухня", cleaning: "Клининг", waiter: "Официант" };

type SalaryModel =
  | { type: "fixed"; value: number }
  | { type: "percent"; value: number }
  | { type: "fixed_plus_percent"; base: number; percent: number };

function salaryFormula(m: SalaryModel | null, ref: string): string {
  if (!m || m.type === "fixed") return "";
  if (m.type === "percent") return `ROUND(${ref}*${m.value}/100,0)`;
  return `ROUND(${m.base}+${ref}*${m.percent}/100,0)`;
}
function rateLabel(m: SalaryModel | null): string {
  if (!m) return "";
  if (m.type === "fixed") return `фикс. ${m.value} ₽/смена`;
  if (m.type === "percent") return `${m.value}% от выручки`;
  return `${m.base} ₽ + ${m.percent}%`;
}

function whiteSheet(sheet: ExcelJS.Worksheet, cols: number) {
  sheet.eachRow((row) => {
    for (let c = 1; c <= cols; c++) {
      const cell = row.getCell(c);
      cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFFFFFFF" } };
      cell.font = { ...(cell.font ?? {}), color: cell.font?.color ?? { argb: "FF000000" } };
    }
  });
}

export async function buildSalaryWorkbook(supabase: SupabaseClient, periodStart: string) {
  const period = payrollPeriodForDate(periodStart);
  const label = `${fmtDate(period.start)} – ${fmtDate(period.end)}`;

  const { data: staff } = await supabase.from("staff").select("id, name, salary_model, archived").order("name");
  // Уволенные тоже: у них могут быть смены в этом периоде (пустые ниже пропускаются).
  const staffRows = (staff ?? []) as { id: string; name: string; salary_model: SalaryModel | null; archived: boolean | null }[];
  const [shiftsRes, adjRes, fixedRes] = await Promise.all([
    supabase.from("shift_payroll").select("staff_id, date, role, revenue, salary").gte("date", period.start).lte("date", period.end).order("date"),
    supabase.from("adjustments").select("staff_id, type, amount, reason, date, deleted_at").gte("date", period.start).lte("date", period.end).order("date"),
    supabase.from("fixed_accruals").select("staff_id, amount, label, active"),
  ]);
  const shifts = (shiftsRes.data ?? []) as { staff_id: string; date: string; role: string | null; revenue: number; salary: number }[];
  const adjs = ((adjRes.data ?? []) as { staff_id: string; type: string; amount: number; reason: string; date: string; deleted_at: string | null }[]).filter((a) => !a.deleted_at);
  const fixed = ((fixedRes.data ?? []) as { staff_id: string; amount: number; label: string | null; active: boolean }[]).filter((f) => f.active);

  const wb = new ExcelJS.Workbook();
  wb.creator = "Roof Lounge bot";
  wb.calcProperties.fullCalcOnLoad = true; // формулы пересчитываются при открытии
  await addTabelSheet(wb, supabase, period, label);
  const sheet = wb.addWorksheet("Зарплата");
  sheet.columns = [{ width: 16 }, { width: 12 }, { width: 14 }, { width: 22 }, { width: 16 }];
  sheet.addRow([`Зарплатная ведомость — Roof Lounge · ${label}`]).font = { bold: true, size: 14 };
  sheet.addRow([`Выгружено ${new Date().toLocaleString("ru-RU", { timeZone: "Europe/Moscow" })}`]).font = { italic: true, color: { argb: "FF888888" } };
  sheet.addRow([]);

  const payoutRefs: string[] = [];
  for (const s of staffRows) {
    const sh = shifts.filter((x) => x.staff_id === s.id);
    const ad = adjs.filter((x) => x.staff_id === s.id);
    const fx = fixed.filter((x) => x.staff_id === s.id);
    if (!sh.length && !ad.length && !fx.length) continue;

    const nameRow = sheet.addRow([s.name]);
    nameRow.font = { bold: true, size: 12 };
    sheet.mergeCells(nameRow.number, 1, nameRow.number, 5);
    sheet.addRow(["Дата / статья", "Роль", "Выручка, ₽", "Ставка", "Сумма, ₽"]).font = { bold: true, color: { argb: "FF888888" } };

    const amountRefs: string[] = [];
    for (const x of sh) {
      const row = sheet.addRow([fmtDate(x.date).slice(0, 5), x.role ? ROLE_LABELS[x.role] ?? x.role : "", Number(x.revenue), rateLabel(s.salary_model), 0]);
      const f = salaryFormula(s.salary_model, `C${row.number}`);
      row.getCell(5).value = f ? { formula: f, result: Number(x.salary) } : Number(x.salary);
      row.getCell(5).numFmt = "#,##0";
      amountRefs.push(`E${row.number}`);
    }
    for (const a of ad) {
      const row = sheet.addRow([fmtDate(a.date).slice(0, 5), a.type === "fine" ? "Штраф" : "Премия", "", a.reason, a.type === "fine" ? -Number(a.amount) : Number(a.amount)]);
      row.getCell(5).numFmt = "#,##0";
      amountRefs.push(`E${row.number}`);
    }
    for (const f of fx) {
      const row = sheet.addRow(["", "", "", f.label || "Фикс. начисление", Number(f.amount)]);
      row.getCell(5).numFmt = "#,##0";
      amountRefs.push(`E${row.number}`);
    }
    const total = sheet.addRow(["", "", "", "ИТОГО к выплате", 0]);
    total.font = { bold: true };
    total.getCell(5).value = { formula: `SUM(${amountRefs.join(",")})`, result: 0 };
    total.getCell(5).numFmt = "#,##0";
    payoutRefs.push(`E${total.number}`);
    sheet.addRow([]);
  }

  const grand = sheet.addRow(["", "", "", "ИТОГО НА РУКИ", 0]);
  grand.font = { bold: true, size: 12 };
  grand.getCell(5).value = payoutRefs.length ? { formula: `SUM(${payoutRefs.join(",")})`, result: 0 } : 0;
  grand.getCell(5).numFmt = "#,##0";
  const ndfl = sheet.addRow(["", "", "", "НДФЛ 13% (сверху)", 0]);
  ndfl.getCell(5).value = { formula: `ROUND(E${grand.number}*13/87,0)`, result: 0 };
  ndfl.getCell(5).numFmt = "#,##0";
  const gross = sheet.addRow(["", "", "", "ИТОГО + НДФЛ", 0]);
  gross.font = { bold: true, size: 12 };
  gross.getCell(5).value = { formula: `E${grand.number}+E${ndfl.number}`, result: 0 };
  gross.getCell(5).numFmt = "#,##0";
  whiteSheet(sheet, 5);

  const buffer = Buffer.from(await wb.xlsx.writeBuffer());
  return { buffer, filename: `зарплата-${period.start}.xlsx`, caption: `Зарплатная ведомость ${label}` };
}

// --- Лист «Табель»: как РУФ_ЗП.xlsx от Никиты (26.12.2026) ---
// Строка «касса» (выручка по дням), сотрудники × дни (ЗП за смену), итог к выдаче
// (округление до 100 ₽ вниз, как в приложении), авансы/штрафы/премии/фикс/перенос,
// «Табель на выдачу» по плательщикам и матрица штрафов по дням.

const WD = ["вс", "пн", "вт", "ср", "чт", "пт", "сб"];
function colL(n: number): string {
  let s = "";
  while (n > 0) {
    const m = (n - 1) % 26;
    s = String.fromCharCode(65 + m) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}
function payoutDateFor(start: string): string {
  const [y, m, d] = start.split("-").map(Number);
  return d === 11 ? ymd(y, m, 30) : ymd(y, m + 1, 15);
}

async function addTabelSheet(wb: ExcelJS.Workbook, supabase: SupabaseClient, period: { start: string; end: string }, label: string) {
  const payoutDate = payoutDateFor(period.start);
  const days: string[] = [];
  for (let d = new Date(`${period.start}T12:00:00Z`); d.toISOString().slice(0, 10) <= period.end; d.setUTCDate(d.getUTCDate() + 1)) days.push(d.toISOString().slice(0, 10));

  const [staffRes, shiftsRes, adjRes, fixedRes, payRes, planRes] = await Promise.all([
    supabase.from("staff").select("id, name, white_salary, white_salary_from").order("name"),
    supabase.from("shift_payroll").select("staff_id, date, role, revenue, salary").gte("date", period.start).lte("date", period.end),
    supabase.from("adjustments").select("staff_id, type, amount, date, deleted_at").gte("date", period.start).lte("date", period.end),
    supabase.from("fixed_accruals").select("staff_id, amount, cadence, active, created_at"),
    supabase.from("payouts").select("staff_id, amount, date, kind, from_cash, period_start, deleted_at").gte("date", ymd(Number(period.start.slice(0, 4)), Number(period.start.slice(5, 7)) - 2, 1)),
    supabase.from("payout_plans").select("data").eq("period_start", period.start).maybeSingle(),
  ]);
  const staffAll = (staffRes.data ?? []) as { id: string; name: string; white_salary?: number | null; white_salary_from?: string | null }[];
  const shifts = (shiftsRes.data ?? []) as { staff_id: string; date: string; role: string | null; revenue: number; salary: number }[];
  const adjs = ((adjRes.data ?? []) as { staff_id: string; type: string; amount: number; date: string; deleted_at: string | null }[]).filter((a) => !a.deleted_at);
  const fixed = ((fixedRes.data ?? []) as { staff_id: string; amount: number; cadence: string; active: boolean; created_at: string | null }[]).filter(
    (f) => f.active && (!f.created_at || f.created_at.slice(0, 10) <= period.end),
  );
  const payouts = ((payRes.data ?? []) as { staff_id: string; amount: number; date: string; kind: string | null; from_cash: boolean | null; period_start: string | null; deleted_at: string | null }[]).filter(
    (p) => !p.deleted_at && (p.period_start ? p.period_start.slice(0, 10) === period.start : p.date >= period.start && p.date <= payoutDate),
  );
  const plan = ((planRes.data?.data ?? {}) as { assign?: Record<string, string>; extras?: { payer: string; label: string; amount: number; paid?: boolean }[] }) ?? {};

  const sumBy = <T,>(list: T[], f: (x: T) => number) => list.reduce((a, x) => a + f(x), 0);
  const fixedAmount = (f: { amount: number; cadence: string }) => (f.cadence === "weekly" ? f.amount * 2 : f.cadence === "monthly" ? Math.round(f.amount / 2) : Number(f.amount));

  type Person = { id: string; name: string; section: "зал" | "кухня"; byDay: Record<string, number>; fines: number; finesByDay: Record<string, number>; bonuses: number; fixed: number; advances: number; cash: number; white: number; carryIn: number; paid: number };
  const people: Person[] = [];
  for (const st of staffAll) {
    const sh = shifts.filter((x) => x.staff_id === st.id);
    const ad = adjs.filter((x) => x.staff_id === st.id);
    const fx = fixed.filter((x) => x.staff_id === st.id);
    const pay = payouts.filter((x) => x.staff_id === st.id);
    if (!sh.length && !ad.length && !fx.length) continue;
    const roles = sh.map((x) => x.role ?? "");
    const kitchenish = roles.filter((r) => r === "kitchen" || r === "cleaning").length;
    const byDay: Record<string, number> = {};
    for (const x of sh) byDay[x.date] = (byDay[x.date] ?? 0) + Number(x.salary);
    const finesByDay: Record<string, number> = {};
    for (const a of ad) if (a.type === "fine") finesByDay[a.date] = (finesByDay[a.date] ?? 0) + Number(a.amount);
    people.push({
      id: st.id,
      name: st.name,
      section: kitchenish > roles.length / 2 ? "кухня" : "зал",
      byDay,
      fines: sumBy(ad.filter((a) => a.type === "fine"), (a) => Number(a.amount)),
      finesByDay,
      bonuses: sumBy(ad.filter((a) => a.type === "bonus"), (a) => Number(a.amount)),
      fixed: sumBy(fx, fixedAmount),
      advances: sumBy(pay.filter((p) => p.kind === "advance" && !p.from_cash), (p) => Number(p.amount)),
      cash: sumBy(pay.filter((p) => p.kind === "advance" && p.from_cash), (p) => Number(p.amount)),
      white: st.white_salary && (!st.white_salary_from || st.white_salary_from.slice(0, 10) <= period.start) ? Number(st.white_salary) : 0,
      carryIn: -sumBy(pay.filter((p) => p.kind === "carry" && Number(p.amount) < 0), (p) => Number(p.amount)),
      paid: sumBy(pay.filter((p) => (p.kind ?? "salary") === "salary" && !p.from_cash), (p) => Number(p.amount)),
    });
  }

  const ws = wb.addWorksheet("Табель");
  const n = days.length;
  const C = { day0: 2, total: 2 + n, adv: 3 + n, cash: 4 + n, white: 5 + n, fine: 6 + n, bonus: 7 + n, fixed: 8 + n, carry: 9 + n };
  ws.columns = [{ width: 18 }, ...days.map(() => ({ width: 8 })), { width: 11 }, { width: 10 }, { width: 10 }, { width: 10 }, { width: 10 }, { width: 10 }, { width: 10 }, { width: 10 }];
  const money = "#,##0";
  const dayRange = (r: number) => `${colL(C.day0)}${r}:${colL(C.day0 + n - 1)}${r}`;

  const title = ws.addRow([`Табель — Roof Lounge · ${label}`]);
  title.font = { bold: true, size: 14 };
  ws.addRow([`Выгружено ${new Date().toLocaleString("ru-RU", { timeZone: "Europe/Moscow" })}`]).font = { italic: true, color: { argb: "FF888888" } };

  const revenueByDay = days.map((d) => Math.max(0, ...shifts.filter((x) => x.date === d).map((x) => Number(x.revenue) || 0)));
  const kassa = ws.addRow(["касса", ...revenueByDay.map((v) => v || null)]);
  kassa.getCell(C.total).value = { formula: `SUM(${dayRange(kassa.number)})`, result: sumBy(revenueByDay, (v) => v) };
  for (let i = 0; i <= n; i++) kassa.getCell(C.day0 + i).numFmt = money;
  kassa.font = { bold: true };
  const dnum = ws.addRow(["", ...days.map((d) => Number(d.slice(8, 10)))]);
  dnum.getCell(C.total).value = "дней";
  const wd = ws.addRow(["", ...days.map((d) => WD[new Date(`${d}T12:00:00Z`).getUTCDay()])]);
  wd.getCell(C.total).value = { formula: `COUNT(${dayRange(dnum.number)})`, result: n };
  [dnum, wd].forEach((r) => (r.font = { color: { argb: "FF888888" } }));
  const head = ws.addRow([""]);
  head.getCell(C.total).value = "к выдаче";
  head.getCell(C.adv).value = "авансы";
  head.getCell(C.cash).value = "нал касса";
  head.getCell(C.white).value = "белая ЗП";
  head.getCell(C.fine).value = "штрафы";
  head.getCell(C.bonus).value = "премии";
  head.getCell(C.fixed).value = "фикс";
  head.getCell(C.carry).value = "перенос";
  head.font = { bold: true, color: { argb: "FF888888" } };

  const totalRef = new Map<string, string>();
  const totalCells: string[] = [];
  const sectionRows: number[] = [];
  const personRows: number[] = [];
  const fineRows: number[] = [];
  const ndflBaseCells: string[] = []; // база НДФЛ: всё, кроме налички из кассы
  for (const section of ["зал", "кухня"] as const) {
    const list = people.filter((p) => p.section === section);
    if (!list.length) continue;
    const secRow = ws.addRow([section === "зал" ? "Зал" : "Кухня и клининг"]);
    secRow.font = { bold: true, italic: true };
    sectionRows.push(secRow.number);
    for (const p of list) {
      const row = ws.addRow([p.name, ...days.map((d) => (p.byDay[d] ? Math.round(p.byDay[d]) : null))]);
      const r = row.number;
      personRows.push(r);
      row.getCell(C.adv).value = p.advances || null;
      row.getCell(C.cash).value = p.cash || null;
      row.getCell(C.white).value = p.white || null;
      row.getCell(C.fine).value = p.fines || null;
      row.getCell(C.bonus).value = p.bonuses || null;
      row.getCell(C.fixed).value = p.fixed || null;
      row.getCell(C.carry).value = p.carryIn || null;
      const L = (c: number) => `${colL(c)}${r}`;
      const net = sumBy(Object.values(p.byDay), (v) => v) + p.bonuses + p.fixed + p.carryIn - p.fines;
      row.getCell(C.total).value = {
        formula: `MAX(0,ROUNDDOWN(SUM(${dayRange(r)})+${L(C.bonus)}+${L(C.fixed)}+${L(C.carry)}-${L(C.fine)},-2))-${L(C.adv)}-${L(C.cash)}-${L(C.white)}`,
        result: Math.max(0, Math.floor(net / 100) * 100) - p.advances - p.cash - p.white,
      };
      row.getCell(C.total).font = { bold: true };
      for (let c = C.day0; c <= C.carry; c++) row.getCell(c).numFmt = money;
      totalRef.set(p.id, L(C.total));
      totalCells.push(L(C.total));
      ndflBaseCells.push(L(C.total), L(C.adv), L(C.white));
    }
  }
  const itog = ws.addRow([""]);
  itog.getCell(C.total - 1).value = "итого:";
  itog.getCell(C.total).value = { formula: totalCells.length ? `SUM(${totalCells.join(",")})` : "0", result: 0 };
  itog.getCell(C.total).numFmt = money;
  itog.font = { bold: true };

  // Табель на выдачу — по плательщикам из «Кто кому платит» в приложении.
  ws.addRow([]);
  const th = ws.addRow(["ТАБЕЛЬ НА ВЫДАЧУ", "", "ВЫДАНО", "ОСТАТОК"]);
  th.font = { bold: true };
  const assign = plan.assign ?? {};
  const extras = plan.extras ?? [];
  const payers = Array.from(new Set([...Object.values(assign), ...extras.map((e) => e.payer)])).filter(Boolean);
  const unassigned = people.filter((p) => !assign[p.id]);
  const blocks: { name: string; refs: string[]; extra: number; paid: number; who: string }[] = payers.map((payer) => {
    const mine = people.filter((p) => assign[p.id] === payer);
    const ex = extras.filter((e) => e.payer === payer);
    return {
      name: payer,
      refs: mine.map((p) => totalRef.get(p.id)!).filter(Boolean),
      extra: sumBy(ex, (e) => Number(e.amount)),
      paid: sumBy(mine, (p) => p.paid) + sumBy(ex.filter((e) => e.paid), (e) => Number(e.amount)),
      who: [...mine.map((p) => p.name.split(" ")[0]), ...ex.map((e) => `${e.label} ${e.amount > 0 ? "+" : ""}${e.amount}`)].join(", "),
    };
  });
  if (unassigned.length) {
    blocks.push({ name: "не распределено", refs: unassigned.map((p) => totalRef.get(p.id)!).filter(Boolean), extra: 0, paid: sumBy(unassigned, (p) => p.paid), who: unassigned.map((p) => p.name.split(" ")[0]).join(", ") });
  }
  const first = ws.rowCount + 1;
  for (const b of blocks) {
    const row = ws.addRow([b.name]);
    const r = row.number;
    const parts = [...b.refs, ...(b.extra ? [String(b.extra)] : [])];
    row.getCell(2).value = { formula: parts.length ? parts.join("+") : "0", result: 0 };
    row.getCell(3).value = b.paid;
    row.getCell(4).value = { formula: `B${r}-C${r}`, result: 0 };
    row.getCell(6).value = b.who;
    row.getCell(6).font = { color: { argb: "FF888888" } };
    [2, 3, 4].forEach((c) => (row.getCell(c).numFmt = money));
  }
  const last = ws.rowCount;
  const sumRow = ws.addRow(["НА РУКИ"]);
  const ndflRow = ws.addRow(["НДФЛ"]);
  const allRow = ws.addRow(["ИТОГО"]);
  for (const c of ["B", "C", "D"]) {
    const ci = c.charCodeAt(0) - 64;
    sumRow.getCell(ci).value = { formula: blocks.length ? `SUM(${c}${first}:${c}${last})` : "0", result: 0 };
    // НДФЛ — только в столбце «к выдаче»: с начисленного без налички из кассы (как в приложении).
    if (c === "B") {
      const extrasTotal = extras.reduce((a, e) => a + Number(e.amount), 0);
      const base = `(${[...ndflBaseCells, ...(extrasTotal ? [String(extrasTotal)] : [])].join("+") || "0"})`;
      ndflRow.getCell(ci).value = { formula: `ROUND(${base}*13/87,0)`, result: 0 };
    }
    if (c === "B") allRow.getCell(ci).value = { formula: `${c}${sumRow.number}+${c}${ndflRow.number}`, result: 0 };
    [sumRow, ndflRow, allRow].forEach((r) => (r.getCell(ci).numFmt = money));
  }
  [sumRow, ndflRow, allRow].forEach((r) => (r.font = { bold: true }));

  // Штрафы по дням.
  ws.addRow([]);
  const fh = ws.addRow(["ШТРАФЫ", ...days.map((d) => Number(d.slice(8, 10)))]);
  fh.getCell(C.total).value = "итого";
  fh.font = { bold: true };
  for (const p of people.filter((x) => x.fines > 0)) {
    const row = ws.addRow([p.name, ...days.map((d) => p.finesByDay[d] || null)]);
    fineRows.push(row.number);
    row.getCell(C.total).value = { formula: `SUM(${dayRange(row.number)})`, result: p.fines };
    for (let c = C.day0; c <= C.total; c++) row.getCell(c).numFmt = money;
  }
  // --- Оформление: сетка, шапки, выходные, итоги (как обычная таблица Excel) ---
  whiteSheet(ws, C.carry);
  const thin = { style: "thin" as const, color: { argb: "FFBFBFBF" } };
  const medium = { style: "medium" as const, color: { argb: "FF7F7F7F" } };
  const GRID = { top: thin, left: thin, bottom: thin, right: thin };
  const HEAD = "FFE7E6E6";
  const SECTION = "FFDDEBF7";
  const WEEKEND = "FFFFF2CC";
  const TOTAL = "FFE2EFDA";
  const KASSA = "FFFCE4D6";
  const isWeekend = days.map((d) => [0, 6].includes(new Date(`${d}T12:00:00Z`).getUTCDay()));
  const fill = (cell: ExcelJS.Cell, argb: string) => (cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb } });
  const styleRow = (r: number, from: number, to: number, opts: { fill?: string; bold?: boolean; center?: boolean; weekend?: boolean; topMedium?: boolean } = {}) => {
    const row = ws.getRow(r);
    for (let c = from; c <= to; c++) {
      const cell = row.getCell(c);
      cell.border = opts.topMedium ? { ...GRID, top: medium } : GRID;
      const dayIdx = c - C.day0;
      if (opts.fill) fill(cell, opts.fill);
      else if (opts.weekend && dayIdx >= 0 && dayIdx < n && isWeekend[dayIdx]) fill(cell, WEEKEND);
      if (opts.bold) cell.font = { ...(cell.font ?? {}), bold: true };
      cell.alignment = { vertical: "middle", horizontal: opts.center ? "center" : c === 1 ? "left" : "right" };
    }
    row.height = 18;
  };

  ws.mergeCells(title.number, 1, title.number, C.carry);
  ws.getRow(title.number).height = 24;
  styleRow(kassa.number, 1, C.total, { fill: KASSA, bold: true });
  styleRow(dnum.number, 1, C.carry, { fill: HEAD, bold: true, center: true });
  styleRow(wd.number, 1, C.carry, { fill: HEAD, center: true });
  styleRow(head.number, 1, C.carry, { fill: HEAD, bold: true, center: true });
  for (let i = 0; i < n; i++) if (isWeekend[i]) [dnum, wd].forEach((r) => (r.getCell(C.day0 + i).font = { bold: true, color: { argb: "FFC00000" } }));
  for (const r of sectionRows) {
    styleRow(r, 1, C.carry, { fill: SECTION, bold: true });
    ws.getRow(r).getCell(1).font = { bold: true, italic: true, color: { argb: "FF1F4E78" } };
  }
  for (const r of personRows) {
    styleRow(r, 1, C.carry, { weekend: true });
    fill(ws.getRow(r).getCell(C.total), TOTAL);
  }
  styleRow(itog.number, 1, C.carry, { fill: TOTAL, bold: true, topMedium: true });
  ws.mergeCells(itog.number, 1, itog.number, C.total - 1);
  ws.getRow(itog.number).getCell(1).value = "ИТОГО к выдаче";
  ws.getRow(itog.number).getCell(1).alignment = { horizontal: "right", vertical: "middle" };

  // Табель на выдачу
  ws.getRow(th.number).getCell(2).value = "К ВЫДАЧЕ";
  styleRow(th.number, 1, 4, { fill: HEAD, bold: true, center: true });
  for (let r = first; r <= last; r++) {
    styleRow(r, 1, 4);
    ws.getRow(r).getCell(6).font = { italic: true, color: { argb: "FF7F7F7F" } };
  }
  styleRow(sumRow.number, 1, 4, { fill: TOTAL, bold: true, topMedium: true });
  styleRow(ndflRow.number, 1, 4, { bold: true });
  styleRow(allRow.number, 1, 4, { fill: TOTAL, bold: true });

  // Штрафы
  styleRow(fh.number, 1, C.total, { fill: HEAD, bold: true, center: true });
  for (const r of fineRows) {
    styleRow(r, 1, C.total, { weekend: true });
    ws.getRow(r).getCell(C.total).font = { bold: true, color: { argb: "FFC00000" } };
  }

  ws.getColumn(1).width = 24;
  ws.getColumn(C.total).width = 12;
  ws.views = [{ state: "frozen", xSplit: 1, ySplit: head.number }];
  ws.pageSetup = { orientation: "landscape", fitToPage: true, fitToWidth: 1, fitToHeight: 0 };
}

const MONTHS_RU = ["январь", "февраль", "март", "апрель", "май", "июнь", "июль", "август", "сентябрь", "октябрь", "ноябрь", "декабрь"];

export async function buildExpensesWorkbook(supabase: SupabaseClient, monthKey: string) {
  const [y, m] = monthKey.split("-").map(Number);
  const start = ymd(y, m, 1);
  const lastDay = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
  const [expRes, incRes] = await Promise.all([
    supabase.from("expenses").select("date, category, supplier, department, amount, note, created_by_name, deleted_at").gte("date", start).lte("date", lastDay).order("date"),
    supabase.from("incomes").select("date, category, amount, note, created_by_name, deleted_at").gte("date", start).lte("date", lastDay).order("date"),
  ]);
  const expenses = ((expRes.data ?? []) as any[]).filter((r) => !r.deleted_at);
  const incomes = ((incRes.data ?? []) as any[]).filter((r) => !r.deleted_at);

  const wb = new ExcelJS.Workbook();
  wb.creator = "Roof Lounge bot";
  const title = `${MONTHS_RU[m - 1]} ${y}`;

  const eSheet = wb.addWorksheet("Расходы");
  eSheet.columns = [{ width: 12 }, { width: 22 }, { width: 20 }, { width: 12 }, { width: 14 }, { width: 30 }, { width: 18 }];
  eSheet.addRow([`Расходы — ${title}`]).font = { bold: true, size: 14 };
  eSheet.addRow([]);
  eSheet.addRow(["Дата", "Статья", "Поставщик", "Раздел", "Сумма, ₽", "Комментарий", "Провёл"]).font = { bold: true, color: { argb: "FF888888" } };
  const eFirst = eSheet.rowCount + 1;
  for (const r of expenses) {
    const row = eSheet.addRow([fmtDate(r.date).slice(0, 5), r.category, r.supplier ?? "", r.department ?? "", Number(r.amount), r.note ?? "", r.created_by_name ?? ""]);
    row.getCell(5).numFmt = "#,##0";
  }
  const eLast = eSheet.rowCount;
  const eTotal = eSheet.addRow(["", "", "", "ИТОГО", expenses.length ? { formula: `SUM(E${eFirst}:E${eLast})`, result: 0 } : 0]);
  eTotal.font = { bold: true };
  eTotal.getCell(5).numFmt = "#,##0";
  whiteSheet(eSheet, 7);

  const iSheet = wb.addWorksheet("Доходы");
  iSheet.columns = [{ width: 12 }, { width: 24 }, { width: 14 }, { width: 30 }, { width: 18 }];
  iSheet.addRow([`Доходы (ручной ввод) — ${title}`]).font = { bold: true, size: 14 };
  iSheet.addRow([]);
  iSheet.addRow(["Дата", "Статья", "Сумма, ₽", "Комментарий", "Провёл"]).font = { bold: true, color: { argb: "FF888888" } };
  const iFirst = iSheet.rowCount + 1;
  for (const r of incomes) {
    const row = iSheet.addRow([fmtDate(r.date).slice(0, 5), r.category, Number(r.amount), r.note ?? "", r.created_by_name ?? ""]);
    row.getCell(3).numFmt = "#,##0";
  }
  const iLast = iSheet.rowCount;
  const iTotal = iSheet.addRow(["", "ИТОГО", incomes.length ? { formula: `SUM(C${iFirst}:C${iLast})`, result: 0 } : 0]);
  iTotal.font = { bold: true };
  iTotal.getCell(3).numFmt = "#,##0";
  whiteSheet(iSheet, 5);

  // Итоги по разделам — формулами по листу "Расходы".
  const sSheet = wb.addWorksheet("Итоги");
  sSheet.columns = [{ width: 26 }, { width: 16 }];
  sSheet.addRow([`Итоги — ${title}`]).font = { bold: true, size: 14 };
  sSheet.addRow([]);
  sSheet.addRow(["Раздел расходов", "Сумма, ₽"]).font = { bold: true, color: { argb: "FF888888" } };
  const depts = Array.from(new Set(expenses.map((r) => r.department || "Без раздела")));
  const range = (col: string) => `Расходы!${col}${eFirst}:${col}${Math.max(eLast, eFirst)}`;
  for (const d of depts) {
    const crit = d === "Без раздела" ? `""` : `"${d}"`;
    const row = sSheet.addRow([d, { formula: `SUMIF(${range("D")},${crit},${range("E")})`, result: 0 }]);
    row.getCell(2).numFmt = "#,##0";
  }
  sSheet.addRow([]);
  const exp = sSheet.addRow(["Расходы всего", { formula: `Расходы!E${eTotal.number}`, result: 0 }]);
  const inc = sSheet.addRow(["Доходы (ручной ввод)", { formula: `Доходы!C${iTotal.number}`, result: 0 }]);
  const bal = sSheet.addRow(["Баланс", { formula: `B${inc.number}-B${exp.number}`, result: 0 }]);
  bal.font = { bold: true };
  [exp, inc, bal].forEach((r) => (r.getCell(2).numFmt = "#,##0"));
  whiteSheet(sSheet, 2);

  const buffer = Buffer.from(await wb.xlsx.writeBuffer());
  return { buffer, filename: `расходы-${monthKey}.xlsx`, caption: `Расходы и доходы — ${title}` };
}
