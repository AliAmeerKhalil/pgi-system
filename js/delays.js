// Delay log (Shipping + Admin). A delay that runs across a shift change is split into one line
// per shift, so each shift report shows only its own minutes.
import { db, auth } from "./firebase.js";
import { logAction } from "./session.js";
import { currentShift } from "./trips.js";
import { doc, getDoc, setDoc, updateDoc, deleteDoc, collection, getDocs, query, where, runTransaction, serverTimestamp, Timestamp }
  from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

export const DEFAULT_DELAY_TYPES = ["Crane breakdown", "Truck breakdown", "Payloader", "Initial draft survey",
  "Intermediate draft survey", "Final draft survey", "Bad weather", "System issue", "No trucks"];

const norm = (s) => String(s || "").trim().replace(/\s+/g, " ").toLowerCase();

export async function getDelayTypes() {
  const s = await getDoc(doc(db, "settings", "delayTypes"));
  return s.exists() && Array.isArray(s.data().types) ? s.data().types : [...DEFAULT_DELAY_TYPES];
}
export async function addDelayType(name, types) {
  const clean = String(name || "").trim().replace(/\s+/g, " ");
  if (!clean) throw new Error("Enter the new delay type");
  if (types.some(t => norm(t) === norm(clean))) throw new Error(`"${clean}" is already in the list`);
  const next = [...types, clean];
  await setDoc(doc(db, "settings", "delayTypes"), { types: next });
  await logAction("add delay type", clean);
  return next;
}
export async function removeDelayType(name, types) {
  const next = types.filter(t => t !== name);
  await setDoc(doc(db, "settings", "delayTypes"), { types: next });
  await logAction("remove delay type", name);
  return next;
}

// Times where a new shift starts, between a and b.
function shiftBreaks(shifts, a, b) {
  const starts = [...shifts].map(s => s.start).sort();
  const out = [];
  const d = new Date(a); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - 1);
  while (d.getTime() <= b.getTime()) {
    for (const st of starts) {
      const [h, m] = st.split(":").map(Number);
      const t = new Date(d); t.setHours(h, m, 0, 0);
      if (t > a && t < b) out.push(t);
    }
    d.setDate(d.getDate() + 1);
  }
  return out.sort((x, y) => x - y);
}

function pieces(shifts, a, b) {
  const cuts = [a, ...shiftBreaks(shifts, a, b), b];
  const res = [];
  for (let i = 0; i < cuts.length - 1; i++) {
    const s = currentShift(shifts, cuts[i]);
    res.push({ start: cuts[i], end: cuts[i + 1], shiftName: s.name, shiftDate: s.date,
               minutes: Math.round((cuts[i + 1] - cuts[i]) / 60000) });
  }
  return res;
}

async function nextNumbers(vesselId, count) {
  let first = 0;
  await runTransaction(db, async (tx) => {
    const ref = doc(db, "vessels", vesselId);
    const v = await tx.get(ref);
    first = (v.data().delayCount || 0) + 1;
    tx.update(ref, { delayCount: first + count - 1 });
  });
  return first;
}

function check(type, a, b) {
  if (!type) throw new Error("Choose the delay type");
  if (!(a instanceof Date) || isNaN(a)) throw new Error("Enter the start date and time");
  if (b && (!(b instanceof Date) || isNaN(b))) throw new Error("Enter the end date and time");
  if (b && b <= a) throw new Error("The end time must be after the start time");
  if (a.getTime() > Date.now() + 60000 || (b && b.getTime() > Date.now() + 60000)) throw new Error("Times can't be in the future");
}

// Saves a finished delay (split per shift). Returns the numbers given.
async function writePieces(vesselId, shifts, type, a, b, remarks, keepRef = null) {
  const parts = pieces(shifts, a, b);
  const me = window.__profile;
  const needNew = keepRef ? parts.length - 1 : parts.length;
  let no = needNew ? await nextNumbers(vesselId, needNew) : 0;
  const nos = [];
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    const data = { vesselId, type, remarks: remarks || "", startAt: Timestamp.fromDate(p.start), endAt: Timestamp.fromDate(p.end),
                   minutes: p.minutes, shiftName: p.shiftName, shiftDate: p.shiftDate, running: false,
                   continued: i > 0, by: auth.currentUser.uid, byName: me.name };
    if (i === 0 && keepRef) { await updateDoc(keepRef.ref, data); nos.push(keepRef.no); }
    else { await setDoc(doc(collection(db, "delays")), { ...data, no, createdAt: serverTimestamp() }); nos.push(no); no++; }
  }
  return nos;
}

export async function addDelay(vessel, shifts, type, a, b, remarks) {
  check(type, a, b);
  const nos = await writePieces(vessel.id, shifts, type, a, b, remarks);
  await logAction("add delay", `${vessel.name} | ${type} | ${a.toLocaleString("en-GB")} - ${b.toLocaleString("en-GB")}${remarks ? " | " + remarks : ""}`);
  return nos;
}

// Running delay: started now, ended later with the End button.
export async function startDelay(vessel, shifts, type, remarks) {
  if (!type) throw new Error("Choose the delay type");
  const no = await nextNumbers(vessel.id, 1);
  const me = window.__profile, s = currentShift(shifts);
  await setDoc(doc(collection(db, "delays")), {
    vesselId: vessel.id, no, type, remarks: remarks || "", startAt: serverTimestamp(), endAt: null, minutes: 0,
    shiftName: s.name, shiftDate: s.date, running: true, continued: false,
    by: auth.currentUser.uid, byName: me.name, createdAt: serverTimestamp()
  });
  await logAction("start delay", `${vessel.name} | ${type}${remarks ? " | " + remarks : ""}`);
}
export async function endDelay(vessel, shifts, d) {
  const a = d.startAt.toDate(), b = new Date();
  await writePieces(vessel.id, shifts, d.type, a, b, d.remarks, { ref: doc(db, "delays", d.id), no: d.no });
  await logAction("end delay", `${vessel.name} | #${d.no} ${d.type} | ${Math.round((b - a) / 60000)} min`);
}

export async function editDelay(vessel, shifts, d, type, a, b, remarks) {
  check(type, a, b);
  await writePieces(vessel.id, shifts, type, a, b, remarks, { ref: doc(db, "delays", d.id), no: d.no });
  await logAction("edit delay", `${vessel.name} | #${d.no} | ${d.type} → ${type} | ` +
    `${d.startAt?.toDate().toLocaleString("en-GB")}-${d.endAt?.toDate().toLocaleString("en-GB") || "running"} → ${a.toLocaleString("en-GB")}-${b.toLocaleString("en-GB")}`);
}

export async function deleteDelay(vessel, d) {
  await deleteDoc(doc(db, "delays", d.id));
  await logAction("delete delay", `${vessel.name} | #${d.no} ${d.type} | ${d.minutes} min`);
}

export async function listDelays(vesselId) {
  const snap = await getDocs(query(collection(db, "delays"), where("vesselId", "==", vesselId)));
  return snap.docs.map(d => ({ id: d.id, ...d.data() }))
    .sort((x, y) => (x.startAt?.toMillis() || Date.now()) - (y.startAt?.toMillis() || Date.now()) || x.no - y.no);
}

export const fmtMin = (m) => `${Math.floor(m / 60)}:${String(m % 60).padStart(2, "0")}`;
