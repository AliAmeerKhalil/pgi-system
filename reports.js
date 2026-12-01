// Reports: shift loading report (by discharge time), search, CSV export.
import { db } from "./firebase.js";
import { logAction } from "./session.js";
import { doc, getDoc, setDoc, collection, getDocs, query, where, serverTimestamp }
  from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

const toMin = (hhmm) => { const [h, m] = hhmm.split(":").map(Number); return h * 60 + m; };

export async function listVessels() {
  const snap = await getDocs(collection(db, "vessels"));
  return snap.docs.map(d => ({ id: d.id, ...d.data() }))
    .sort((a, b) => (b.createdAt?.toMillis() || 0) - (a.createdAt?.toMillis() || 0));
}

// All finished trips of one vessel (one read per trip; done only when a report is opened).
export async function loadVesselTrips(vesselId) {
  const snap = await getDocs(query(collection(db, "trips"), where("vesselId", "==", vesselId)));
  return snap.docs.map(d => ({ id: d.id, ...d.data() })).filter(t => t.status !== "truck_in");
}

// Start and end of a shift. dateStr is the date the shift started (YYYY-MM-DD).
export function shiftRange(shifts, dateStr, name) {
  const s = [...shifts].sort((a, b) => a.start.localeCompare(b.start));
  const i = s.findIndex(x => x.name === name);
  if (i < 0) throw new Error("Unknown shift");
  const [y, m, d] = dateStr.split("-").map(Number);
  const start = new Date(y, m - 1, d, ...s[i].start.split(":").map(Number));
  const next = s[(i + 1) % s.length].start;
  const end = new Date(y, m - 1, d, ...next.split(":").map(Number));
  if (toMin(next) <= toMin(s[i].start)) end.setDate(end.getDate() + 1);
  return { start, end, from: s[i].start, to: next };
}

const ms = (ts) => ts ? ts.toMillis() : null;

// Builds the hold-by-hold shift report.
export function buildShiftReport(trips, holds, start, end) {
  const a = start.getTime(), b = end.getTime();
  const types = ["skip", "container", "none"];
  const rows = {};
  const blank = () => ({ count: 0, kg: 0, totCount: 0, totKg: 0 });
  for (const no of Object.keys(holds)) rows[no] = { skip: blank(), container: blank(), none: blank() };

  for (const t of trips) {
    if (t.status !== "discharged") continue;
    const at = ms(t.dischargedAt);
    if (at === null || at >= b) continue;            // after this shift: not counted yet
    const r = rows[t.holdNo] || (rows[t.holdNo] = { skip: blank(), container: blank(), none: blank() });
    const c = r[types.includes(t.carrierType) ? t.carrierType : "none"];
    c.totCount++; c.totKg += t.netKg;
    if (at >= a) { c.count++; c.kg += t.netKg; }
  }
  // Loaded before the end of the shift but not discharged by then.
  const pending = trips.filter(t => {
    const p = ms(t.pgiAt), d = ms(t.dischargedAt);
    return t.status !== "cancelled" && p !== null && p < b && (d === null || d >= b);
  });
  return { rows, pending };
}

export function shiftTrips(trips, start, end) {
  const a = start.getTime(), b = end.getTime();
  return trips.filter(t => t.status === "discharged" && ms(t.dischargedAt) >= a && ms(t.dischargedAt) < b)
    .sort((x, y) => ms(x.dischargedAt) - ms(y.dischargedAt));
}

// Remarks saved per vessel + shift so a reprint shows the same text.
const notesId = (vesselId, date, shift) => `${vesselId}_${date}_${shift}`.replace(/[\/\s]+/g, "-");
export async function getNotes(vesselId, date, shift) {
  const s = await getDoc(doc(db, "shiftNotes", notesId(vesselId, date, shift)));
  return s.exists() ? s.data().remarks || {} : {};
}
export async function saveNotes(vesselId, date, shift, remarks) {
  await setDoc(doc(db, "shiftNotes", notesId(vesselId, date, shift)),
    { vesselId, date, shift, remarks, updatedAt: serverTimestamp(), by: window.__profile?.name || "" });
  await logAction("shift remarks", `${date} ${shift}`);
}

// CSV opens directly in Excel. The BOM keeps Arabic text readable.
export function downloadCsv(filename, header, rows) {
  const cell = (v) => {
    const s = v === null || v === undefined ? "" : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const text = "﻿" + [header, ...rows].map(r => r.map(cell).join(",")).join("\r\n");
  const url = URL.createObjectURL(new Blob([text], { type: "text/csv;charset=utf-8" }));
  const a = document.createElement("a");
  a.href = url; a.download = filename; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}
