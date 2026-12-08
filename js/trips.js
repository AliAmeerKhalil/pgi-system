// Trucks and trips: Truck In, PGI, delete, edit empty weight. Weights in KG.
import { db, auth, firebaseConfig, EMAIL_DOMAIN } from "./firebase.js";
import { logAction, cleanUsername } from "./session.js";
import { initializeApp, deleteApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import { getAuth, signInWithEmailAndPassword, EmailAuthProvider, reauthenticateWithCredential }
  from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import { getFirestore, doc, getDoc, collection, query, where, onSnapshot, runTransaction, serverTimestamp, Timestamp }
  from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

// Loading is stopped for the draft survey once the trimming quantity is reached,
// or when Shipping stops it by hand. Shipping restarts it with the captain's trimming plan.
export function loadingStopped(v) {
  if (!v) return false;
  if (v.trimPhase === "stopped") return true;
  if (v.trimPhase === "continue") return false;   // Shipping chose to keep loading and do the survey later
  return (v.trimPhase || "normal") === "normal" && v.trimmingKg > 0 && (v.loadedKg || 0) >= v.totalKg - v.trimmingKg;
}

export const STATUS = { truck_in: "Truck In", loaded: "Loaded", discharged: "Discharged", cancelled: "Cancelled" };

// ---- Shifts and the operational day (uses this PC's clock) ----
const toMin = (hhmm) => { const [h, m] = hhmm.split(":").map(Number); return h * 60 + m; };
const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

export function currentShift(shifts, d = new Date()) {
  const s = [...shifts].sort((a, b) => a.start.localeCompare(b.start));
  const now = d.getHours() * 60 + d.getMinutes();
  let i = s.length - 1;
  for (let k = 0; k < s.length; k++) if (toMin(s[k].start) <= now) i = k;
  const date = new Date(d);
  if (now < toMin(s[i].start)) date.setDate(date.getDate() - 1);   // shift started yesterday
  return { name: s[i].name, date: ymd(date) };
}

// The operational day starts with the first shift of the day (06:00 by default).
export function operationalDay(shifts, d = new Date()) {
  const first = [...shifts].sort((a, b) => a.start.localeCompare(b.start))[0].start;
  const x = new Date(d);
  if (x.getHours() * 60 + x.getMinutes() < toMin(first)) x.setDate(x.getDate() - 1);
  return ymd(x);
}

export function cleanTruckNo(no) {
  return String(no || "").trim().toUpperCase().replace(/\s+/g, "");
}

export async function getTruck(no) {
  const snap = await getDoc(doc(db, "trucks", cleanTruckNo(no)));
  return snap.exists() ? { no: snap.id, ...snap.data() } : null;
}

// ---- Truck In ----
export async function truckIn({ truckNo, emptyKg, tareDay }, vessel) {
  const me = window.__profile;
  truckNo = cleanTruckNo(truckNo);
  if (!/^[A-Z0-9-]{1,12}$/.test(truckNo)) throw new Error("Truck number: letters, numbers or - only");
  if (!(emptyKg > 0 && emptyKg < 60000)) throw new Error("Empty weight must be between 1 and 60,000 KG");

  const truckRef = doc(db, "trucks", truckNo);
  const tripRef = doc(collection(db, "trips"));
  await runTransaction(db, async (tx) => {
    const truck = await tx.get(truckRef);
    if (truck.exists() && truck.data().openTripId) {
      const open = await tx.get(doc(db, "trips", truck.data().openTripId));
      if (open.exists()) throw new Error(`Truck ${truckNo} is already in the system (${STATUS[open.data().status]}).`);
    }
    tx.set(tripRef, {
      updatedAt: serverTimestamp(), vesselId: vessel.id, truckNo, emptyKg, tareDay, carrierType: "", skipNo: "", carrierKg: 0,
      status: "truck_in", inAt: serverTimestamp(), inBy: auth.currentUser.uid, inByName: me.name
    });
    tx.set(truckRef, { emptyKg, tareDay, openTripId: tripRef.id, updatedAt: serverTimestamp() }, { merge: true });
  });
  await logAction("truck in", `${truckNo} | empty ${emptyKg} kg`);
}

// ---- PGI ----
// payload = { carrierType: "skip" | "container" | "none", skipNo, carrierKg }
// Late entry (admin only): "at" is the real time of a weighing entered afterwards,
// for example after the system was unavailable. The entry time is kept as well.
function lateFields(at, prefix) {
  if (!at) return {};
  return { [prefix]: true, [prefix + "EnteredAt"]: serverTimestamp(), [prefix + "EnteredBy"]: window.__profile?.name || "" };
}
export function checkLateTime(at) {
  if (!at) return;
  if (!(at instanceof Date) || isNaN(at)) throw new Error("Enter the actual date and time");
  if (at.getTime() > Date.now() + 60000) throw new Error("The actual time can't be in the future");
}

export async function pgi(trip, grossKg, payload, override = null, at = null) {
  checkLateTime(at);
  const me = window.__profile;
  const tripRef = doc(db, "trips", trip.id);
  const vesselRef = doc(db, "vessels", trip.vesselId);
  const counterRef = doc(db, "counters", "deliveryNo");
  let net = 0, dn = "", trimming = false;
  await runTransaction(db, async (tx) => {
    const t = await tx.get(tripRef);
    const v = await tx.get(vesselRef);
    const c = await tx.get(counterRef);
    if (!t.exists() || t.data().status !== "truck_in") throw new Error("This truck is no longer waiting for PGI. Refresh.");
    const vd = v.data();
    if (loadingStopped(vd)) throw new Error("Loading is stopped for the draft survey. Wait for Shipping to restart it.");
    const d = t.data();
    net = grossKg - d.emptyKg - payload.carrierKg;
    if (net <= 0) throw new Error("Net weight is zero or less. Check the gross weight.");
    const next = c.exists() ? c.data().next : 100001;
    dn = "DN-" + next;
    trimming = vd.trimPhase === "trimming";
    tx.set(counterRef, { next: next + 1 });
    tx.update(tripRef, {
      updatedAt: serverTimestamp(), deliveryNo: dn, trimming,
      grossKg, netKg: net, status: "loaded",
      carrierType: payload.carrierType, skipNo: payload.skipNo || "", carrierKg: payload.carrierKg,
      pgiAt: at ? Timestamp.fromDate(at) : serverTimestamp(), pgiBy: auth.currentUser.uid, pgiByName: me.name,
      ...lateFields(at, "lateEntry"),
      ...(override ? { overrideBy: override.name, overrideReason: override.reason } : {})
    });
    tx.update(vesselRef, { loadedKg: (vd.loadedKg || 0) + net, tripCount: (vd.tripCount || 0) + 1,
                           ...(trimming ? { trimLoadedKg: (vd.trimLoadedKg || 0) + net } : {}) });
  });
  await logAction("PGI", `${dn}${trimming ? " (trimming)" : ""}${at ? " (late entry, actual " + at.toLocaleString("en-GB") + ")" : ""} | ${trip.truckNo} | ${payload.carrierType}${payload.skipNo ? " " + payload.skipNo : ""} ${payload.carrierKg} kg | gross ${grossKg} | net ${net} kg` +
    (override ? ` | over limit, approved by ${override.name}: ${override.reason}` : ""));
  return { net, dn, trimming };
}

// ---- Delete (before PGI: own password; after PGI: admin) ----
export async function deleteTrip(trip, reason, database = db) {
  const tripRef = doc(database, "trips", trip.id);
  const truckRef = doc(database, "trucks", trip.truckNo);
  const vesselRef = doc(database, "vessels", trip.vesselId);
  await runTransaction(database, async (tx) => {
    const t = await tx.get(tripRef);
    const truck = await tx.get(truckRef);
    const v = await tx.get(vesselRef);
    if (!t.exists()) throw new Error("Already deleted. Refresh.");
    const d = t.data();
    if (d.status === "loaded") {
      tx.update(vesselRef, { loadedKg: (v.data().loadedKg || 0) - d.netKg, tripCount: Math.max(0, (v.data().tripCount || 0) - 1),
                             ...(d.trimming ? { trimLoadedKg: Math.max(0, (v.data().trimLoadedKg || 0) - d.netKg) } : {}) });
    }
    if (truck.exists() && truck.data().openTripId === trip.id) tx.update(truckRef, { openTripId: "" });
    // Kept as "deleted" (not removed) so report copies on other PCs learn about it.
    tx.update(tripRef, { status: "deleted", deletedFrom: d.status, deleteReason: reason, updatedAt: serverTimestamp(), deletedBy: window.__profile?.name || "" });
  });
  await logAction("delete trip", `${trip.deliveryNo ? trip.deliveryNo + " " : ""}${trip.truckNo} (${STATUS[trip.status]}${trip.netKg ? ", net " + trip.netKg + " kg" : ""}) | reason: ${reason}`);
}

export async function editEmpty(trip, emptyKg, tareDay) {
  if (!(emptyKg > 0 && emptyKg < 60000)) throw new Error("Empty weight must be between 1 and 60,000 KG");
  await runTransaction(db, async (tx) => {
    const t = await tx.get(doc(db, "trips", trip.id));
    if (!t.exists() || t.data().status !== "truck_in") throw new Error("Only trucks waiting for PGI can be edited.");
    tx.update(doc(db, "trips", trip.id), { updatedAt: serverTimestamp(), emptyKg, tareDay });
    tx.update(doc(db, "trucks", trip.truckNo), { emptyKg, tareDay });
  });
  await logAction("edit empty weight", `${trip.truckNo}: ${trip.emptyKg} → ${emptyKg} kg`);
}

// ---- Password checks ----
export async function checkOwnPassword(password) {
  const cred = EmailAuthProvider.credential(auth.currentUser.email, password);
  await reauthenticateWithCredential(auth.currentUser, cred).catch(() => { throw new Error("Wrong password"); });
}

// Signs another user in on a side connection to confirm their password and level.
// Returns { profile, db, close } so the caller can act with that user's rights.
export async function checkOtherUser(username, password, roles) {
  username = cleanUsername(username);
  const map = await getDoc(doc(db, "usernames", username));
  const email = map.exists() ? map.data().email : `${username}@${EMAIL_DOMAIN}`;
  const tmp = initializeApp(firebaseConfig, "check-" + Date.now());
  const close = () => deleteApp(tmp);
  try {
    const cred = await signInWithEmailAndPassword(getAuth(tmp), email, password);
    const tdb = getFirestore(tmp);
    const p = await getDoc(doc(tdb, "users", cred.user.uid));
    if (!p.exists() || p.data().active !== true || !roles.includes(p.data().role)) throw new Error("not-allowed");
    return { profile: p.data(), db: tdb, close };
  } catch (e) {
    await close();
    throw new Error(e.message === "not-allowed" ? "This user is not allowed to approve this" : "Wrong username or password");
  }
}

// ---- Live lists (only open trips of the current vessel are read) ----
export function watchOpenTrips(vesselId, cb) {
  const q = query(collection(db, "trips"), where("vesselId", "==", vesselId), where("status", "in", ["truck_in", "loaded"]));
  return onSnapshot(q, (snap) => cb(snap.docs.map(d => ({ id: d.id, ...d.data() }))),
    (err) => console.error(err));
}

export function watchVessel(vesselId, cb) {
  return onSnapshot(doc(db, "vessels", vesselId), (s) => s.exists() && cb({ id: s.id, ...s.data() }));
}

// ---- Hold / Release (loaded trucks only): a held truck can't be discharged ----
export async function setHold(trip, hold, reason = "") {
  const me = window.__profile;
  const ref = doc(db, "trips", trip.id);
  await runTransaction(db, async (tx) => {
    const t = await tx.get(ref);
    if (!t.exists() || t.data().status !== "loaded") throw new Error("Only loaded trucks can be held or released.");
    const d = t.data();
    if (hold) {
      if (d.held) throw new Error("Already on hold.");
      tx.update(ref, { updatedAt: serverTimestamp(), held: true, holdReason: reason, heldBy: me.name, heldAt: serverTimestamp() });
    } else {
      if (!d.held) throw new Error("This truck is not on hold.");
      const mins = d.heldAt ? Math.round((Date.now() - d.heldAt.toMillis()) / 60000) : 0;
      tx.update(ref, { updatedAt: serverTimestamp(), held: false, releasedBy: me.name, releasedAt: serverTimestamp(),
                       heldMinutes: (d.heldMinutes || 0) + mins });
    }
  });
  await logAction(hold ? "hold" : "release", `${trip.truckNo}${hold ? " | reason: " + reason : ""}`);
}

// ---- Discharge into a hold: closes the trip and opens the truck's next trip ----
export async function discharge(trip, holdNo, deviation = "", at = null) {
  checkLateTime(at);
  if (at && trip.pgiAt && at.getTime() < trip.pgiAt.toMillis()) throw new Error("Discharge time can't be before the PGI time");
  const me = window.__profile;
  const tripRef = doc(db, "trips", trip.id);
  const vesselRef = doc(db, "vessels", trip.vesselId);
  const truckRef = doc(db, "trucks", trip.truckNo);
  const nextRef = doc(collection(db, "trips"));
  await runTransaction(db, async (tx) => {
    const t = await tx.get(tripRef), v = await tx.get(vesselRef), truck = await tx.get(truckRef);
    if (!t.exists() || t.data().status !== "loaded") throw new Error("This truck is no longer loaded. Refresh.");
    if (t.data().held) throw new Error("This truck is on hold.");
    const assigned = holdsOf(v.data(), trip.truckNo);
    const holds = v.data().holds || {};
    if (!t.data().anyHold) {
      if (assigned.length && !assigned.includes(holdNo))
        throw new Error(`Truck ${trip.truckNo} is assigned to Hold ${assigned.join(", ")}. Ask Shipping to allow another hold.`);
      if (!assigned.length && holds[holdNo]?.reserved)
        throw new Error(`Hold ${holdNo} is for assigned trucks only.`);
    }
    if (!holds[holdNo]) throw new Error(`Hold ${holdNo} is not in the stowage plan.`);
    const vd = v.data();
    if ((vd.sequence || []).length && vd.trimPhase !== "trimming" && !holds[holdNo].open)
      throw new Error(`Hold ${holdNo} is closed. Ask Shipping to open it.`);
    const net = t.data().netKg;
    tx.update(tripRef, { updatedAt: serverTimestamp(), status: "discharged", holdNo, dischargedAt: at ? Timestamp.fromDate(at) : serverTimestamp(),
                         ...lateFields(at, "lateDischarge"),
                         dischargedBy: auth.currentUser.uid, dischargedByName: me.name,
                         ...(deviation ? { seqDeviation: deviation } : {}) });
    tx.update(vesselRef, { [`holds.${holdNo}.loadedKg`]: (holds[holdNo].loadedKg || 0) + net,
      ...(t.data().trimming ? { [`holds.${holdNo}.trimKg`]: (holds[holdNo].trimKg || 0) + net } : {}),
      ...(holds[holdNo].open ? { [`holds.${holdNo}.openLoadedKg`]: (holds[holdNo].openLoadedKg || 0) + net } : {}) });
    const td = truck.exists() ? truck.data() : {};
    tx.set(nextRef, { updatedAt: serverTimestamp(), 
      vesselId: trip.vesselId, truckNo: trip.truckNo, emptyKg: td.emptyKg ?? t.data().emptyKg,
      tareDay: td.tareDay || "", carrierType: "", skipNo: "", carrierKg: 0, status: "truck_in",
      inAt: at ? Timestamp.fromDate(at) : serverTimestamp(), inBy: auth.currentUser.uid, inByName: me.name, auto: true
    });
    tx.set(truckRef, { openTripId: nextRef.id }, { merge: true });
  });
  await logAction("discharge", `${trip.deliveryNo || ""} ${trip.truckNo} | net ${trip.netKg} kg | hold ${holdNo}` +
    (at ? ` | late entry, actual ${at.toLocaleString("en-GB")}` : "") +
    (deviation ? ` | sequence deviation: ${deviation}` : ""));
}

// ---- Admin: give delivery numbers to trips weighed before v0.7.0 (in order of PGI time) ----
export async function previewBackfill(vesselId) {
  const { getDocs } = await import("https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js");
  const snap = await getDocs(query(collection(db, "trips"), where("vesselId", "==", vesselId)));
  const all = snap.docs.map(d => ({ id: d.id, ...d.data() }));
  const missing = all.filter(t => !t.deliveryNo && t.pgiAt && ["loaded", "discharged"].includes(t.status))
    .sort((a, b) => a.pgiAt.toMillis() - b.pgiAt.toMillis());
  const numbered = all.filter(t => t.deliveryNo);
  const c = await getDoc(doc(db, "counters", "deliveryNo"));
  return { missing, numbered, next: c.exists() ? c.data().next : 100001 };
}

export async function applyBackfill(missing) {
  const { writeBatch } = await import("https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js");
  const counterRef = doc(db, "counters", "deliveryNo");
  let first = 0;
  // Reserve a block of numbers so a PGI happening at the same moment can't take the same ones.
  await runTransaction(db, async (tx) => {
    const c = await tx.get(counterRef);
    first = c.exists() ? c.data().next : 100001;
    tx.set(counterRef, { next: first + missing.length });
  });
  for (let i = 0; i < missing.length; i += 400) {
    const b = writeBatch(db);
    missing.slice(i, i + 400).forEach((t, k) => b.update(doc(db, "trips", t.id), { deliveryNo: "DN-" + (first + i + k), dnBackfilled: true, updatedAt: serverTimestamp() }));
    await b.commit();
  }
  await logAction("backfill delivery numbers", `${missing.length} trips: DN-${first} to DN-${first + missing.length - 1}`);
  return { first, last: first + missing.length - 1 };
}

// ---- Admin: enter a complete trip that never went through the system (e.g. during an outage).
// Creates it already discharged, with its real PGI and discharge times, and updates the totals.
export async function manualTrip(vessel, f) {
  const me = window.__profile;
  checkLateTime(f.pgiAt); checkLateTime(f.disAt);
  if (f.disAt < f.pgiAt) throw new Error("Discharge time can't be before the PGI time");
  const truckNo = cleanTruckNo(f.truckNo);
  if (!/^[A-Z0-9-]{1,12}$/.test(truckNo)) throw new Error("Truck number: letters, numbers or - only");
  const net = f.grossKg - f.emptyKg - f.carrierKg;
  if (!(f.emptyKg > 0)) throw new Error("Enter the truck's empty weight");
  if (net <= 0) throw new Error("Net weight is zero or less. Check the weights.");
  const tripRef = doc(collection(db, "trips"));
  const vesselRef = doc(db, "vessels", vessel.id);
  const counterRef = doc(db, "counters", "deliveryNo");
  let dn = "";
  await runTransaction(db, async (tx) => {
    const v = await tx.get(vesselRef), c = await tx.get(counterRef);
    const vd = v.data(), holds = vd.holds || {};
    if (!holds[f.holdNo]) throw new Error(`Hold ${f.holdNo} is not in the stowage plan`);
    const next = c.exists() ? c.data().next : 100001;
    dn = "DN-" + next;
    tx.set(counterRef, { next: next + 1 });
    tx.set(tripRef, {
      updatedAt: serverTimestamp(), vesselId: vessel.id, truckNo, emptyKg: f.emptyKg, tareDay: "", status: "discharged",
      carrierType: f.carrierType, skipNo: f.skipNo || "", carrierKg: f.carrierKg,
      grossKg: f.grossKg, netKg: net, deliveryNo: dn, trimming: !!f.trimming,
      inAt: Timestamp.fromDate(f.pgiAt), inBy: auth.currentUser.uid, inByName: me.name,
      pgiAt: Timestamp.fromDate(f.pgiAt), pgiBy: auth.currentUser.uid, pgiByName: me.name,
      holdNo: f.holdNo, dischargedAt: Timestamp.fromDate(f.disAt), dischargedBy: auth.currentUser.uid, dischargedByName: me.name,
      manualEntry: true, lateEntry: true, lateDischarge: true,
      lateEntryEnteredAt: serverTimestamp(), lateEntryEnteredBy: me.name
    });
    const h = holds[f.holdNo];
    tx.update(vesselRef, {
      loadedKg: (vd.loadedKg || 0) + net, tripCount: (vd.tripCount || 0) + 1,
      ...(f.trimming ? { trimLoadedKg: (vd.trimLoadedKg || 0) + net, [`holds.${f.holdNo}.trimKg`]: (h.trimKg || 0) + net } : {}),
      [`holds.${f.holdNo}.loadedKg`]: (h.loadedKg || 0) + net,
      ...(h.open ? { [`holds.${f.holdNo}.openLoadedKg`]: (h.openLoadedKg || 0) + net } : {})
    });
  });
  await logAction("manual trip", `${dn} | ${truckNo} | net ${net} kg | hold ${f.holdNo} | PGI ${f.pgiAt.toLocaleString("en-GB")} | discharged ${f.disAt.toLocaleString("en-GB")}`);
  return { dn, net };
}

// ---- Admin: correct a weighed trip. Totals per vessel and hold are moved to match,
// and every change (old -> new) is kept on the trip and in the activity log.
export async function editTrip(trip, f, reason) {
  if (!reason || !reason.trim()) throw new Error("Enter the reason for the correction");
  checkLateTime(f.pgiAt);
  if (f.disAt) { checkLateTime(f.disAt); if (f.disAt < f.pgiAt) throw new Error("Discharge time can't be before the PGI time"); }
  const tripRef = doc(db, "trips", trip.id), vesselRef = doc(db, "vessels", trip.vesselId);
  let changes = [];
  await runTransaction(db, async (tx) => {
    const t = await tx.get(tripRef), v = await tx.get(vesselRef);
    if (!t.exists()) throw new Error("This trip no longer exists");
    const o = t.data(), vd = v.data(), holds = vd.holds || {};
    if (!["loaded", "discharged"].includes(o.status)) throw new Error("Only weighed trips can be corrected here");
    const n = {
      truckNo: cleanTruckNo(f.truckNo), emptyKg: f.emptyKg, grossKg: f.grossKg, carrierType: f.carrierType,
      skipNo: f.skipNo || "", carrierKg: f.carrierKg, trimming: !!f.trimming
    };
    n.netKg = n.grossKg - n.emptyKg - n.carrierKg;
    if (!/^[A-Z0-9-]{1,12}$/.test(n.truckNo)) throw new Error("Truck number: letters, numbers or - only");
    if (n.netKg <= 0) throw new Error("Net weight is zero or less. Check the weights.");
    const disc = o.status === "discharged";
    if (!disc && n.truckNo !== o.truckNo) throw new Error("The truck number can only be corrected after the truck is discharged");
    if (disc) { n.holdNo = f.holdNo; if (!holds[n.holdNo]) throw new Error(`Hold ${n.holdNo} is not in the stowage plan`); }

    const fmt = (x) => x && x.toDate ? x.toDate().toLocaleString("en-GB") : x instanceof Date ? x.toLocaleString("en-GB") : x;
    for (const k of Object.keys(n)) if (o[k] !== n[k]) changes.push({ field: k, from: o[k] ?? "", to: n[k] });
    const newPgi = Timestamp.fromDate(f.pgiAt);
    if (!o.pgiAt || o.pgiAt.toMillis() !== newPgi.toMillis()) changes.push({ field: "pgiAt", from: fmt(o.pgiAt), to: fmt(f.pgiAt) });
    let newDis = null;
    if (disc && f.disAt) {
      newDis = Timestamp.fromDate(f.disAt);
      if (!o.dischargedAt || o.dischargedAt.toMillis() !== newDis.toMillis()) changes.push({ field: "dischargedAt", from: fmt(o.dischargedAt), to: fmt(f.disAt) });
    }
    if (!changes.length) throw new Error("Nothing was changed");

    // Move the totals: take the old trip out, put the corrected one in.
    const vu = { loadedKg: (vd.loadedKg || 0) - o.netKg + n.netKg };
    const trimDelta = (n.trimming ? n.netKg : 0) - (o.trimming ? o.netKg : 0);
    if (trimDelta) vu.trimLoadedKg = Math.max(0, (vd.trimLoadedKg || 0) + trimDelta);
    if (disc) {
      const add = (no, key, kg) => {
        const path = `holds.${no}.${key}`;
        const base = vu[path] ?? (holds[no]?.[key] || 0);
        vu[path] = base + kg;
      };
      add(o.holdNo, "loadedKg", -o.netKg); add(n.holdNo, "loadedKg", n.netKg);
      if (o.trimming) add(o.holdNo, "trimKg", -o.netKg);
      if (n.trimming) add(n.holdNo, "trimKg", n.netKg);
      if (holds[o.holdNo]?.open) add(o.holdNo, "openLoadedKg", -o.netKg);
      if (holds[n.holdNo]?.open) add(n.holdNo, "openLoadedKg", n.netKg);
    }
    tx.update(vesselRef, vu);
    const edit = { by: window.__profile?.name || "", at: Timestamp.now(), reason: reason.trim(),
                   changes: changes.map(c => ({ field: c.field, from: String(c.from), to: String(c.to) })) };
    tx.update(tripRef, { ...n, updatedAt: serverTimestamp(), pgiAt: newPgi, ...(newDis ? { dischargedAt: newDis } : {}),
                         edited: true, edits: [...(o.edits || []), edit] });
  });
  await logAction("edit trip", `${trip.deliveryNo || ""} ${trip.truckNo} | ` +
    changes.map(c => `${c.field}: ${c.from} → ${c.to}`).join(", ") + ` | reason: ${reason.trim()}`);
  return changes;
}

// ---- Truck -> hold assignment (per vessel, kept until Shipping/Admin changes it) ----
// A truck can have several holds. Older data kept one hold as text.
export function holdsOf(vessel, truckNo) {
  const a = (vessel?.truckHolds || {})[truckNo];
  return !a ? [] : Array.isArray(a) ? a : [a];
}
// changes = { truckNo: [hold, ...] }; an empty list means "any open hold" (not the reserved ones).
export async function setTruckHolds(vessel, changes) {
  const { updateDoc, deleteField } = await import("https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js");
  const upd = {}, txt = [];
  for (const [truck, list] of Object.entries(changes)) {
    const no = cleanTruckNo(truck);
    const holds = [...new Set(list || [])].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    upd[`truckHolds.${no}`] = holds.length ? holds : deleteField();
    txt.push(`${no} → ${holds.length ? holds.join(", ") : "any hold"}`);
  }
  if (!txt.length) return;
  await updateDoc(doc(db, "vessels", vessel.id), upd);
  await logAction("truck assignment", `${vessel.name} | ${txt.join(", ")}`);
}

// Shipping lets an assigned truck use any hold for its current trip only.
export async function allowAnyHold(trip, allow) {
  const { updateDoc, deleteField } = await import("https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js");
  const me = window.__profile;
  await updateDoc(doc(db, "trips", trip.id), allow
    ? { updatedAt: serverTimestamp(), anyHold: true, anyHoldBy: me.name, askHold: deleteField() }
    : { updatedAt: serverTimestamp(), askHold: { ...(trip.askHold || {}), denied: true, deniedBy: me.name } });
  await logAction(allow ? "allow any hold" : "deny other hold", `${trip.deliveryNo || ""} ${trip.truckNo}`);
}

// The tally asks Shipping, from the discharge screen.
export async function askOtherHold(trip) {
  const { updateDoc } = await import("https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js");
  const me = window.__profile;
  await updateDoc(doc(db, "trips", trip.id), { updatedAt: serverTimestamp(), askHold: { by: me.name, at: Timestamp.now(), denied: false } });
  await logAction("ask other hold", `${trip.deliveryNo || ""} ${trip.truckNo}`);
}
