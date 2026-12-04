// Reports: shift loading report (by discharge time), search, CSV export.
import { db } from "./firebase.js";
import { logAction } from "./session.js";
import { doc, getDoc, setDoc, collection, getDocs, query, where, serverTimestamp, Timestamp }
  from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

const toMin = (hhmm) => { const [h, m] = hhmm.split(":").map(Number); return h * 60 + m; };

export async function listVessels() {
  const snap = await getDocs(collection(db, "vessels"));
  return snap.docs.map(d => ({ id: d.id, ...d.data() }))
    .sort((a, b) => (b.createdAt?.toMillis() || 0) - (a.createdAt?.toMillis() || 0));
}

// Trips of a vessel for reports. The first time on a PC all trips are read once; after that only
// trips changed since the last look are read (each read counts against the daily Firebase quota).
// The copy is kept in this browser; "Reload data" with full=true reads everything again.
const CACHE_V = 1;
const tsOut = (v) => v && typeof v.toMillis === "function" ? { __ts: v.toMillis() } : v;
const tsIn = (v) => v && typeof v === "object" && "__ts" in v ? Timestamp.fromMillis(v.__ts) : v;
const pack = (t) => Object.fromEntries(Object.entries(t).map(([k, v]) => [k, tsOut(v)]));
const unpack = (t) => Object.fromEntries(Object.entries(t).map(([k, v]) => [k, tsIn(v)]));
const memCache = {};

function readCache(vesselId) {
  if (memCache[vesselId]) return memCache[vesselId];
  try {
    const raw = JSON.parse(localStorage.getItem("pgi.trips." + vesselId) || "null");
    if (raw && raw.v === CACHE_V) {
      memCache[vesselId] = { syncedMs: raw.syncedMs, trips: Object.fromEntries(Object.entries(raw.trips).map(([id, t]) => [id, unpack(t)])) };
      return memCache[vesselId];
    }
  } catch (e) { /* no or broken copy: read everything */ }
  return null;
}
function writeCache(vesselId, c) {
  memCache[vesselId] = c;
  try {
    localStorage.setItem("pgi.trips." + vesselId, JSON.stringify({ v: CACHE_V, syncedMs: c.syncedMs,
      trips: Object.fromEntries(Object.entries(c.trips).map(([id, t]) => [id, pack(t)])) }));
  } catch (e) { /* storage full or blocked: the copy stays in memory for this session */ }
}

export let lastLoadReads = 0;
export async function loadVesselTrips(vesselId, full = false) {
  let c = full ? null : readCache(vesselId);
  const started = Date.now();
  if (!c) {
    const snap = await getDocs(query(collection(db, "trips"), where("vesselId", "==", vesselId)));
    c = { syncedMs: started, trips: {} };
    snap.docs.forEach(d => { c.trips[d.id] = { id: d.id, ...d.data() }; });
    lastLoadReads = snap.size;
  } else {
    // 10 minutes of overlap covers clock differences between PCs and the server.
    const since = Timestamp.fromMillis(c.syncedMs - 10 * 60 * 1000);
    const snap = await getDocs(query(collection(db, "trips"), where("updatedAt", ">", since)));
    snap.docs.forEach(d => { const t = d.data(); if (t.vesselId === vesselId) c.trips[d.id] = { id: d.id, ...t }; });
    c.syncedMs = started;
    lastLoadReads = snap.size;
  }
  writeCache(vesselId, c);
  return Object.values(c.trips).filter(t => !["truck_in", "deleted"].includes(t.status));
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
