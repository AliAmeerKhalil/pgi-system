// Settings, vessels and skips. Weights are stored in KG; vessel figures are entered in MT.
import { db } from "./firebase.js";
import { logAction } from "./session.js";
import { doc, getDoc, setDoc, addDoc, updateDoc, deleteDoc, collection, getDocs, query, where, serverTimestamp }
  from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

export const DEFAULT_SETTINGS = {
  shifts: [{ name: "Day shift", start: "06:00" }, { name: "Night shift", start: "18:00" }],
  tareDiffKg: 200,          // warn if today's empty weight differs from the saved one by more than this
  skipMode: "number",       // "number" = each skip has its own weight, "default" = one weight for all
  skipDefaultKg: 0,
  skipCheckDays: 7,         // skip turns red when not re-weighed for this many days
  containerDefaultKg: 2500,
  idleMinutes: 30,
  seqToleranceKg: 25000,    // a hold counts as complete when this close to its quantity
  location: "SULB WHARF",
  etaWindowHours: 6,        // expected completion uses the loading rate of the last N hours
  surveyMinutes: 45         // stop for the draft survey before trimming, added to the expected completion
};

export async function getSettings() {
  const snap = await getDoc(doc(db, "settings", "general"));
  return { ...DEFAULT_SETTINGS, ...(snap.exists() ? snap.data() : {}) };
}

export async function saveSettings(s) {
  const shifts = (s.shifts || []).filter(x => x.name.trim());
  if (!shifts.length) throw new Error("Add at least one shift");
  for (const x of shifts) if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(x.start)) throw new Error(`Bad start time for ${x.name}`);
  const starts = shifts.map(x => x.start);
  if (new Set(starts).size !== starts.length) throw new Error("Two shifts have the same start time");
  shifts.sort((a, b) => a.start.localeCompare(b.start));
  const clean = { ...s, shifts, updatedAt: serverTimestamp() };
  await setDoc(doc(db, "settings", "general"), clean);
  await logAction("change settings");
}

// A shift runs from its start time until the next shift's start.
export function shiftEnd(shifts, i) {
  return shifts[(i + 1) % shifts.length].start;
}

// ---- Vessels ----
export async function getCurrentVessel() {
  const cur = await getDoc(doc(db, "settings", "current"));
  if (!cur.exists() || !cur.data().vesselId) return null;
  const v = await getDoc(doc(db, "vessels", cur.data().vesselId));
  if (!v.exists()) return null;
  const d = v.data();
  // Vessels made before v0.3.0 had one shared limit.
  return { id: v.id, loadedKg: 0, tripCount: 0, holds: {}, cargoType: "bulk", ...d,
           maxSkipKg: d.maxSkipKg ?? d.maxLoadKg ?? 0, maxContainerKg: d.maxContainerKg ?? d.maxLoadKg ?? 0 };
}

function vesselFields(v, type = "bulk") {
  const mt = (x, label, required = true) => {
    const n = Number(x);
    if (x === "" || x === null || x === undefined) { if (required) throw new Error(`Enter ${label}`); return 0; }
    if (!isFinite(n) || n < 0) throw new Error(`${label} must be a positive number`);
    return Math.round(n * 1000);
  };
  if (!v.name.trim()) throw new Error("Enter the vessel name");
  if (!v.cargo.trim()) throw new Error("Enter the cargo name");
  // Beams vessels have no weighing: quantities come from the uploaded files.
  if (type === "beams") return { name: v.name.trim(), cargo: v.cargo.trim() };
  const totalKg = mt(v.totalMt, "Total quantity");
  const trimmingKg = mt(v.trimmingMt, "Trimming quantity", false);
  const maxSkipKg = mt(v.maxSkipMt, "Max net per skip");
  const maxContainerKg = mt(v.maxContainerMt, "Max net per container");
  if (totalKg === 0) throw new Error("Total quantity must be more than 0");
  if (trimmingKg >= totalKg) throw new Error("Trimming must be less than the total");
  if (maxSkipKg === 0 || maxContainerKg === 0) throw new Error("Max net per trip must be more than 0");
  return { name: v.name.trim(), cargo: v.cargo.trim(), totalKg, trimmingKg, maxSkipKg, maxContainerKg };
}

export async function createVessel(v) {
  const open = await getDocs(query(collection(db, "vessels"), where("status", "==", "active")));
  if (!open.empty) throw new Error(`Vessel "${open.docs[0].data().name}" is still active. Close it first (comes in a later step).`);
  const cargoType = v.cargoType === "beams" ? "beams" : "bulk";
  const data = { ...vesselFields(v, cargoType), cargoType, status: "active", loadedKg: 0, tripCount: 0, createdAt: serverTimestamp() };
  const ref = await addDoc(collection(db, "vessels"), data);
  await setDoc(doc(db, "settings", "current"), { vesselId: ref.id });
  await logAction("create vessel", `${data.name} (${cargoType})`);
}

export async function updateVessel(vessel, v) {
  const data = vesselFields(v, vessel.cargoType);
  const changes = Object.keys(data).filter(k => data[k] !== vessel[k]).map(k => `${k}: ${vessel[k]} → ${data[k]}`);
  if (!changes.length) return;
  await updateDoc(doc(db, "vessels", vessel.id), data);
  await logAction("edit vessel", `${vessel.name} | ${changes.join(", ")}`);
}

// ---- Skips ----
export async function listSkips() {
  const snap = await getDocs(collection(db, "skips"));
  return snap.docs.map(d => ({ no: d.id, ...d.data() }))
    .sort((a, b) => a.no.localeCompare(b.no, undefined, { numeric: true }));
}

export async function saveSkip(no, weightKg, isNew) {
  no = String(no).trim().toUpperCase();
  if (!/^[A-Z0-9-]{1,10}$/.test(no)) throw new Error("Skip number: letters, numbers or - only");
  const w = Number(weightKg);
  if (!isFinite(w) || w <= 0 || w > 20000) throw new Error("Skip weight must be between 1 and 20,000 KG");
  const ref = doc(db, "skips", no);
  const old = await getDoc(ref);
  if (isNew && old.exists()) throw new Error(`Skip ${no} already exists`);
  await setDoc(ref, { weightKg: Math.round(w), lastWeighedAt: serverTimestamp() });
  await logAction(isNew ? "add skip" : "re-weigh skip",
    isNew ? `${no}: ${Math.round(w)} kg` : `${no}: ${old.data()?.weightKg} → ${Math.round(w)} kg`);
}

export async function deleteSkip(no) {
  await deleteDoc(doc(db, "skips", no));
  await logAction("delete skip", no);
}

export function skipIsOverdue(skip, days) {
  if (!skip.lastWeighedAt || !days) return false;
  return Date.now() - skip.lastWeighedAt.toDate().getTime() > days * 86400000;
}

// ---- Stowage plan: holds with a target each. Loaded per hold is added at discharge. ----
export async function saveHolds(vessel, rows) {
  const holds = {};
  for (const r of rows) {
    const no = String(r.no).trim().toUpperCase();
    if (!/^[A-Z0-9-]{1,6}$/.test(no)) throw new Error("Hold number: letters, numbers or - only");
    if (holds[no]) throw new Error(`Hold ${no} is listed twice`);
    const t = Number(r.targetMt);
    if (!isFinite(t) || t < 0) throw new Error(`Hold ${no}: target must be a positive number`);
    holds[no] = { targetKg: Math.round(t * 1000), loadedKg: vessel.holds?.[no]?.loadedKg || 0 };
  }
  for (const [no, h] of Object.entries(vessel.holds || {}))
    if (!holds[no] && h.loadedKg > 0) throw new Error(`Hold ${no} already has cargo and can't be removed`);
  const before = Object.entries(vessel.holds || {}).map(([n, h]) => `${n}:${h.targetKg / 1000}`).join(" ");
  const after = Object.entries(holds).map(([n, h]) => `${n}:${h.targetKg / 1000}`).join(" ");
  if (before === after) return;
  await updateDoc(doc(db, "vessels", vessel.id), { holds });
  await logAction("stowage plan change", `${vessel.name} | ${before || "(none)"} → ${after}`);
}

// ---- Close (archive) a vessel: hidden from everyone except admin, nothing deleted ----
export async function closeVessel(vessel, clearTrucks) {
  const { writeBatch } = await import("https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js");
  const open = await getDocs(query(collection(db, "trips"), where("vesselId", "==", vessel.id),
                                   where("status", "in", ["truck_in", "loaded"])));
  const trucks = await getDocs(collection(db, "trucks"));
  const openIds = new Set(open.docs.map(d => d.id));
  const ops = [];
  open.docs.forEach(d => ops.push(b => b.update(d.ref, { status: "cancelled", cancelledReason: "vessel closed", updatedAt: serverTimestamp() })));
  trucks.docs.forEach(d => {
    if (clearTrucks) ops.push(b => b.delete(d.ref));
    else if (openIds.has(d.data().openTripId)) ops.push(b => b.update(d.ref, { openTripId: "" }));
  });
  ops.push(b => b.update(doc(db, "vessels", vessel.id),
    { status: "closed", closedAt: serverTimestamp(), closedBy: window.__profile?.name || "" }));
  ops.push(b => b.set(doc(db, "settings", "current"), { vesselId: "" }));
  for (let i = 0; i < ops.length; i += 400) {          // a batch holds up to 500 writes
    const b = writeBatch(db);
    ops.slice(i, i + 400).forEach(f => f(b));
    await b.commit();
  }
  await logAction("close vessel", `${vessel.name} | ${open.size} open trips cancelled${clearTrucks ? " | trucks list cleared" : ""}`);
}

// ---- Reopen a closed vessel (admin). Trips cancelled at closing stay cancelled. ----
export async function reopenVessel(vessel) {
  const open = await getDocs(query(collection(db, "vessels"), where("status", "==", "active")));
  if (!open.empty) throw new Error(`Vessel "${open.docs[0].data().name}" is active. Close it first.`);
  await updateDoc(doc(db, "vessels", vessel.id),
    { status: "active", reopenedAt: serverTimestamp(), reopenedBy: window.__profile?.name || "" });
  await setDoc(doc(db, "settings", "current"), { vesselId: vessel.id });
  await logAction("reopen vessel", vessel.name);
}

// ---- Trimming: stop for the draft survey, then load to the captain's plan ----
export async function setTrimPhase(vessel, phase) {
  await updateDoc(doc(db, "vessels", vessel.id), { trimPhase: phase });
  await logAction(phase === "stopped" ? "stop loading" : phase === "continue" ? "continue loading (draft survey postponed)" : "resume normal loading", vessel.name);
}

// plan = { holdNo: MT }. fromZero starts a new trimming round (after a draft survey).
export async function saveTrimPlan(vessel, plan, fromZero) {
  const trimPlan = {};
  for (const [no, mtv] of Object.entries(plan)) {
    const n = Number(mtv);
    if (mtv === "" || n === 0) continue;
    if (!isFinite(n) || n < 0) throw new Error(`Hold ${no}: quantity must be a positive number`);
    if (!vessel.holds?.[no]) throw new Error(`Hold ${no} is not in the stowage plan`);
    trimPlan[no] = Math.round(n * 1000);
  }
  if (!Object.keys(trimPlan).length) throw new Error("Enter the trimming quantity for at least one hold");
  const upd = { trimPlan, trimPhase: "trimming" };
  if (vessel.sequence?.length) {
    const t = holdTargets(vessel.sequence, trimPlan);
    for (const no of Object.keys(vessel.holds || {})) upd[`holds.${no}.targetKg`] = t[no] || 0;
  }
  if (fromZero) {
    upd.trimLoadedKg = 0;
    upd.trimStartedAt = serverTimestamp();
    for (const no of Object.keys(vessel.holds || {})) upd[`holds.${no}.trimKg`] = 0;
  }
  await updateDoc(doc(db, "vessels", vessel.id), upd);
  const txt = Object.entries(trimPlan).map(([n, k]) => `${n}:${k / 1000}`).join(" ");
  await logAction(fromZero ? "start trimming" : "change trimming plan", `${vessel.name} | ${txt}`);
}

// ---- Loading sequence: steps of hold quantities. Hold targets are the sum of the steps
// (plus the captain's trimming quantity). Shipping opens and closes holds by hand.
const kg = (v) => Math.round(Number(v || 0) * 1000);

// Step i is finished for a hold once Shipping has moved that hold past it.
export function stepLocked(vessel, i) {
  const st = vessel.sequence?.[i];
  if (!st) return false;
  const holds = Object.entries(st.holds || {}).filter(([, q]) => q > 0);
  if (!holds.length) return false;
  return holds.every(([no]) => {
    const h = vessel.holds?.[no] || {};
    return (h.seqPtr ?? -1) > i || ((h.seqPtr ?? -1) === i && !h.open && !h.paused);
  });
}

function holdTargets(sequence, trimPlan) {
  const t = {};
  sequence.forEach(st => Object.entries(st.holds || {}).forEach(([no, q]) => t[no] = (t[no] || 0) + q));
  Object.entries(trimPlan || {}).forEach(([no, q]) => t[no] = (t[no] || 0) + q);
  return t;
}

// rows: [{ holds: { no: MT } }], holdNos: column list
export async function saveSequence(vessel, rows, holdNos) {
  const nos = holdNos.map(n => String(n).trim().toUpperCase());
  for (const no of nos) if (!/^[A-Z0-9-]{1,6}$/.test(no)) throw new Error("Hold number: letters, numbers or - only");
  if (new Set(nos).size !== nos.length) throw new Error("A hold is listed twice");
  const sequence = rows.map((r, i) => {
    const holds = {};
    Object.entries(r.holds).forEach(([no, v]) => {
      const n = Number(v);
      if (v !== "" && (!isFinite(n) || n < 0)) throw new Error(`Step ${i + 1}, hold ${no}: enter a positive number`);
      if (n > 0) holds[no] = kg(v);
    });
    return { holds };
  }).filter((s, i, a) => Object.keys(s.holds).length || i < (vessel.sequence || []).length);
  // Finished steps can't change.
  (vessel.sequence || []).forEach((old, i) => {
    if (stepLocked(vessel, i) && JSON.stringify(old.holds) !== JSON.stringify(sequence[i]?.holds || {}))
      throw new Error(`Step ${i + 1} is finished and can't be changed`);
  });
  for (const [no, h] of Object.entries(vessel.holds || {}))
    if (!nos.includes(no) && (h.loadedKg || 0) > 0) throw new Error(`Hold ${no} already has cargo and can't be removed`);

  const targets = holdTargets(sequence, vessel.trimPlan);
  const holds = {};
  for (const no of nos) {
    const old = vessel.holds?.[no] || {};
    const h = { ...old, targetKg: targets[no] || 0, loadedKg: old.loadedKg || 0 };
    // The open allowance follows an edit of the step it came from.
    if (old.open && old.openStep !== null && old.openStep !== undefined && sequence[old.openStep]?.holds?.[no] !== undefined)
      h.allowKg = sequence[old.openStep].holds[no];
    holds[no] = h;
  }
  const before = (vessel.sequence || []).map((s, i) => `S${i + 1}[${Object.entries(s.holds).map(([n, q]) => `${n}:${q / 1000}`).join(" ")}]`).join(" ");
  const after = sequence.map((s, i) => `S${i + 1}[${Object.entries(s.holds).map(([n, q]) => `${n}:${q / 1000}`).join(" ")}]`).join(" ");
  await updateDoc(doc(db, "vessels", vessel.id), { sequence, holds });
  if (before !== after) await logAction("loading sequence change", `${vessel.name} | ${before || "(none)"} → ${after}`);
}

// Next step in the plan for a hold, after the last one opened.
export function nextStepFor(vessel, no) {
  const from = (vessel.holds?.[no]?.seqPtr ?? -1) + 1;
  const seq = vessel.sequence || [];
  for (let i = from; i < seq.length; i++) if (seq[i].holds?.[no] > 0) return { step: i, qtyKg: seq[i].holds[no] };
  return null;
}

export async function openHold(vessel, no, qtyMt, step, reason = "") {
  const allow = kg(qtyMt);
  if (!(allow > 0)) throw new Error("Enter the quantity to load");
  const h = vessel.holds?.[no] || {};
  await updateDoc(doc(db, "vessels", vessel.id), {
    [`holds.${no}.open`]: true, [`holds.${no}.paused`]: false, [`holds.${no}.allowKg`]: allow, [`holds.${no}.openLoadedKg`]: 0,
    [`holds.${no}.openStep`]: step ?? null, [`holds.${no}.seqPtr`]: step ?? (h.seqPtr ?? -1)
  });
  await logAction("open hold", `${vessel.name} | hold ${no} | ${allow / 1000} MT` +
    (step !== null && step !== undefined ? ` | step ${step + 1}` : " | outside plan") + (reason ? ` | ${reason}` : ""));
}

// pause = true: closed for now, Resume carries on with the same step and count.
// pause = false: the step is finished for this hold.
export async function closeHold(vessel, no, pause = true, reason = "") {
  const h = vessel.holds?.[no] || {};
  await updateDoc(doc(db, "vessels", vessel.id), { [`holds.${no}.open`]: false, [`holds.${no}.paused`]: !!pause });
  await logAction(pause ? "pause hold" : "close hold (step finished)",
    `${vessel.name} | hold ${no} | loaded ${(h.openLoadedKg || 0) / 1000} of ${(h.allowKg || 0) / 1000} MT` + (reason ? ` | ${reason}` : ""));
}

export async function resumeHold(vessel, no) {
  const h = vessel.holds?.[no] || {};
  await updateDoc(doc(db, "vessels", vessel.id), { [`holds.${no}.open`]: true, [`holds.${no}.paused`]: false });
  await logAction("resume hold", `${vessel.name} | hold ${no} | ${(h.openLoadedKg || 0) / 1000} of ${(h.allowKg || 0) / 1000} MT so far`);
}

export async function setAllowance(vessel, no, qtyMt) {
  const allow = kg(qtyMt);
  if (!(allow > 0)) throw new Error("Enter a quantity");
  const h = vessel.holds?.[no] || {};
  await updateDoc(doc(db, "vessels", vessel.id), { [`holds.${no}.allowKg`]: allow });
  await logAction("change hold quantity", `${vessel.name} | hold ${no} | ${(h.allowKg || 0) / 1000} → ${allow / 1000} MT`);
}

// Opens every hold of step i whose next step in the plan is i, in one write.
export function stepOpenPlan(vessel, i) {
  const st = vessel.sequence?.[i];
  const open = [], skip = [];
  Object.entries(st?.holds || {}).forEach(([no, q]) => {
    if (!(q > 0)) return;
    const nxt = nextStepFor(vessel, no);
    if (nxt && nxt.step === i) open.push({ no, qtyKg: q });
    else skip.push({ no, why: (vessel.holds?.[no]?.seqPtr ?? -1) >= i ? "already opened for this step" : `step ${nxt ? nxt.step + 1 : "?"} comes first` });
  });
  return { open, skip };
}

export async function openStep(vessel, i) {
  const { open } = stepOpenPlan(vessel, i);
  if (!open.length) throw new Error("No hold in this step can be opened now");
  const upd = {};
  open.forEach(({ no, qtyKg }) => Object.assign(upd, {
    [`holds.${no}.open`]: true, [`holds.${no}.paused`]: false, [`holds.${no}.allowKg`]: qtyKg, [`holds.${no}.openLoadedKg`]: 0,
    [`holds.${no}.openStep`]: i, [`holds.${no}.seqPtr`]: i
  }));
  await updateDoc(doc(db, "vessels", vessel.id), upd);
  await logAction("open step", `${vessel.name} | step ${i + 1} | ` + open.map(h => `hold ${h.no}: ${h.qtyKg / 1000}`).join(", "));
}

// Puts a hold back on a chosen step (e.g. after it was moved on by mistake).
// loadedKg: what is already in the hold for that step. Left paused; Shipping resumes it.
export async function setHoldStep(vessel, no, step, loadedKg) {
  const qty = vessel.sequence?.[step]?.holds?.[no];
  if (!(qty > 0)) throw new Error(`Hold ${no} has no quantity in step ${step + 1}`);
  if (!(loadedKg >= 0)) throw new Error("Enter the quantity already loaded in this step (0 if none)");
  await updateDoc(doc(db, "vessels", vessel.id), {
    [`holds.${no}.seqPtr`]: step, [`holds.${no}.openStep`]: step, [`holds.${no}.allowKg`]: qty,
    [`holds.${no}.openLoadedKg`]: Math.round(loadedKg), [`holds.${no}.open`]: false, [`holds.${no}.paused`]: true
  });
  await logAction("set hold step", `${vessel.name} | hold ${no} → step ${step + 1} | ${Math.round(loadedKg) / 1000} of ${qty / 1000} MT already loaded`);
}

// A reserved hold can only be used by trucks assigned to it.
export async function setHoldReserved(vessel, no, reserved) {
  await updateDoc(doc(db, "vessels", vessel.id), { [`holds.${no}.reserved`]: !!reserved });
  await logAction(reserved ? "reserve hold" : "unreserve hold", `${vessel.name} | hold ${no}`);
}
