// Beams vessels (control sheet). Lines are keyed by Special Stock Number and kept on the vessel
// document (field "bm"), so they stay tied to this vessel only.
import { db } from "./firebase.js";
import { logAction } from "./session.js";
import { doc, updateDoc, serverTimestamp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

let xlsxLib = null;
function loadXlsx() {
  if (window.XLSX) return Promise.resolve();
  if (!xlsxLib) xlsxLib = new Promise((ok, bad) => {
    const s = document.createElement("script");
    s.src = "https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js";
    s.onload = ok;
    s.onerror = () => { xlsxLib = null; bad(new Error("Couldn't load the Excel reader. Check the internet connection.")); };
    document.head.appendChild(s);
  });
  return xlsxLib;
}

// Reads every sheet of an Excel file into arrays of rows.
async function readBook(file) {
  await loadXlsx();
  const wb = window.XLSX.read(await file.arrayBuffer(), { type: "array" });
  const out = {};
  for (const name of wb.SheetNames)
    out[name] = window.XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1, defval: "", raw: true });
  return out;
}

const norm = (s) => String(s ?? "").toLowerCase().replace(/[^a-z0-9%]/g, "");
const txt = (v) => String(v ?? "").trim();
const num = (v) => { const n = Number(String(v ?? "").toString().replace(/,/g, "").trim()); return isFinite(n) ? n : 0; };
// Special Stock Number: digits only (Excel may store it as a number, or as text with spaces).
const ssnOf = (v) => {
  if (typeof v === "number") return isFinite(v) ? BigInt(Math.round(v)).toString() : "";
  return txt(v).replace(/\.0+$/, "").replace(/\D/g, "");
};
// Built from sales order + item when the SSN cell is empty: 3000006008 + 000020.
const ssnFrom = (so, item) => (/^\d{10}$/.test(txt(so)) && /^\d+$/.test(txt(item))) ? txt(so) + txt(item).padStart(6, "0") : "";
const validSsn = (s) => /^\d{12,18}$/.test(s);

// Colors: "." / "No Color" / empty = none. Two colors are written with "+": "BLACK + YELLOW" -> "BLACK+YELLOW".
export const normColor = (v) => {
  const t = txt(v);
  if (/^(\.|-|no ?colou?r|none|)$/i.test(t)) return "";
  return t.split("+").map(x => x.trim().toUpperCase()).filter(Boolean).join("+");
};
// The color the line uses: line manual, then the sales order color (shipping), then SAP, then the sequence file.
export const lineColor = (l, orders) => l.manualColor ?? orders?.[l.so]?.color ?? (l.sap?.color || l.color || "");
// Volume of one bundle (m3) = height x width (mm -> m) x length, as in the control sheet.
export const bundleCbm = (l) => {
  const h = l.sap?.hMm || l.hMm, w = l.sap?.wMm || l.wMm, len = l.sap?.len || l.len;
  return h && w && len ? (h / 1000) * (w / 1000) * len : 0;
};

// Finds the header row (the one holding "Special Stock Number") and maps column names to positions.
function table(rows) {
  const hi = rows.findIndex(r => r.some(c => norm(c) === "specialstocknumber" || norm(c) === "specstockno"));
  if (hi < 0) return null;
  const head = rows[hi].map(norm);
  const col = (...names) => { for (const n of names) { const i = head.indexOf(norm(n)); if (i >= 0) return i; } return -1; };
  return { rows: rows.slice(hi + 1), col };
}

// Picks the sheet with the most usable lines (a workbook may hold empty copies of the same headers).
function pickTable(book) {
  let best = null; const seen = [];
  for (const [name, rows] of Object.entries(book)) {
    const t = table(rows); if (!t) continue;
    const ci = t.col("Special Stock Number", "Spec.Stock No."), so = t.col("Sales document", "Sales Doc."), it = t.col("Sales Document Item", "Item", "Sales Order Item");
    const keyOf = (r) => { const k = ssnOf(r[ci]); return validSsn(k) ? k : ssnFrom(r[so], r[it]); };
    const count = t.rows.filter(r => validSsn(keyOf(r))).length;
    seen.push(`"${name}": ${count} lines (first values: ${t.rows.slice(0, 3).map(r => JSON.stringify(r[ci])).join(", ")})`);
    if (!best || count > best.count) best = { name, ...t, keyOf, count };
  }
  if (!best) throw new Error('No sheet with a "Special Stock Number" column was found in this file.');
  if (!best.count) throw new Error("No lines were found. Sheets checked: " + seen.join(" | "));
  return best;
}

// ---- Loading sequence file: decides which lines belong to the vessel and their hold ----
export async function parseSequence(file) {
  const book = await readBook(file);
  const t = pickTable(book);
  const c = {
    ssn: t.col("Special Stock Number"), so: t.col("Sales document"), item: t.col("Sales Document Item"),
    desc: t.col("Description"), len: t.col("Length"), size: t.col("Size"), kgm: t.col("KgPerMeter"),
    soQty: t.col("Sales Order Qty"), soB: t.col("SO - Number of Bundles"), soP: t.col("SO - Number of Pieces"),
    bpb: t.col("Bars Per Bundle"), color: t.col("Color Code", "Color Coding"), hold: t.col("Hold Number"), sn: t.col("SN", "S/N"),
    h: t.col("Height Calculation"), w: t.col("Width Calculation")
  };
  if (c.hold < 0) throw new Error('The sequence file has no "Hold Number" column.');
  // Optional sheet "Customer Color": Sales order | Customer | Color (no header).
  const custSheet = Object.entries(book).find(([n]) => norm(n) === "customercolor");
  const cust = {};
  if (custSheet) for (const r of custSheet[1]) if (txt(r[0])) cust[txt(r[0])] = { customer: txt(r[1]), color: txt(r[2]) };
  const lines = {}; const dup = []; let ord = 0;
  for (const r of t.rows) {
    const ssn = t.keyOf(r);
    if (!validSsn(ssn)) continue;
    if (lines[ssn]) { dup.push(ssn); continue; }
    const so = txt(r[c.so]) || ssn.slice(0, 10);
    const color = normColor(r[c.color]) || normColor(cust[so]?.color);
    ord++;
    lines[ssn] = {
      so, item: txt(r[c.item]) || String(Number(ssn.slice(10)) || ""), desc: txt(r[c.desc]),
      len: num(r[c.len]), size: txt(r[c.size]), kgm: num(r[c.kgm]),
      soKg: Math.round(num(r[c.soQty]) * 1000), soB: num(r[c.soB]), soP: num(r[c.soP]), bpb: num(r[c.bpb]),
      color, ord, sn: (c.sn >= 0 && num(r[c.sn])) || ord,
      hMm: c.h >= 0 ? num(r[c.h]) : 0, wMm: c.w >= 0 ? num(r[c.w]) : 0,
      customer: cust[so]?.customer || "", hold: txt(r[c.hold]).toUpperCase()
    };
  }
  if (!Object.keys(lines).length) throw new Error("No lines were found in the sequence file.");
  return { lines, dup, sheet: t.name };
}

// Saving a new sequence keeps the SAP figures of lines that are still there.
export async function saveSequenceFile(vessel, parsed, fileName) {
  const old = vessel.bm?.lines || {};
  const lines = {};
  for (const [ssn, l] of Object.entries(parsed.lines)) {
    lines[ssn] = { ...l, sap: old[ssn]?.sap || null };
    if (old[ssn]?.manualColor !== undefined) lines[ssn].manualColor = old[ssn].manualColor;
    if (old[ssn]?.colorChanged) lines[ssn].colorChanged = old[ssn].colorChanged;
  }
  await updateDoc(doc(db, "vessels", vessel.id), {
    "bm.lines": lines, "bm.seqFile": fileName, "bm.seqAt": serverTimestamp()
  });
  await logAction("beams: upload loading sequence", `${vessel.name} | ${fileName} | ${Object.keys(lines).length} lines`);
}

// ---- Customer report (ZSD014 from SAP): refreshes only the SAP columns ----
export async function parsePacking(file, vessel) {
  const t = pickTable(await readBook(file));
  const c = {
    ssn: t.col("Special Stock Number"), soQty: t.col("Sales Order Qty"), soB: t.col("SO - Number of Bundles"),
    soP: t.col("SO - Number of Pieces"), stockKg: t.col("Stock (MT)"), dispKg: t.col("Dispatched Qty"),
    dispB: t.col("Dispatched Bundles"), dispP: t.col("Dispatched Pieces"), stockB: t.col("Stock Bundles"),
    stockP: t.col("Stock (Pieces)"), schKg: t.col("Scheduled Qty (MT)"), schB: t.col("Scheduled Bundles"),
    schP: t.col("Scheduled Pieces"), loc: t.col("Location"), customer: t.col("Customer Name"), color: t.col("Color Code"),
    tol: t.col("LC Overdeliv. Tolerance"), h: t.col("Height Calculation"), w: t.col("Width Calculation"), len: t.col("Length")
  };
  const need = { ssn: "Special Stock Number", dispP: "Dispatched Pieces", stockP: "Stock (Pieces)", schKg: "Scheduled Qty (MT)" };
  for (const k of Object.keys(need)) if (c[k] < 0) throw new Error(`The customer report is missing the column "${need[k]}".`);
  const mine = vessel.bm?.lines || {};
  const sap = {}; const newInSo = [];
  const sos = new Set(Object.values(mine).map(l => l.so));
  for (const r of t.rows) {
    const ssn = t.keyOf(r);
    if (!validSsn(ssn)) continue;
    if (!mine[ssn]) { if (sos.has(ssn.slice(0, 10))) newInSo.push(ssn); continue; }
    const g = (i, f = num) => (i >= 0 ? f(r[i]) : null);
    sap[ssn] = {
      soKg: Math.round(g(c.soQty) * 1000), soB: g(c.soB), soP: g(c.soP),
      dispKg: Math.round(g(c.dispKg) * 1000), dispB: g(c.dispB), dispP: g(c.dispP),
      stockKg: Math.round(g(c.stockKg) * 1000), stockB: g(c.stockB), stockP: g(c.stockP),
      schKg: Math.round(g(c.schKg) * 1000), schB: g(c.schB), schP: g(c.schP),
      hMm: g(c.h) || 0, wMm: g(c.w) || 0, len: g(c.len) || 0,
      loc: g(c.loc, txt) || "", customer: g(c.customer, txt) || "", color: c.color >= 0 ? normColor(r[c.color]) : ""
    };
  }
  const missing = Object.keys(mine).filter(s => !sap[s]);
  return { sap, newInSo, missing };
}

export async function savePacking(vessel, parsed, fileName) {
  const upd = { "bm.sapFile": fileName, "bm.sapAt": serverTimestamp() };
  for (const [ssn, s] of Object.entries(parsed.sap)) {
    upd[`bm.lines.${ssn}.sap`] = s;
    const l = vessel.bm.lines[ssn];
    if (!l.customer && s.customer) upd[`bm.lines.${ssn}.customer`] = s.customer;
    // A color change after loading started is flagged: early bundles may carry the old color.
    const before = l.sap?.color || l.color || "";
    const fixed = l.manualColor !== undefined || vessel.bm.orders?.[l.so]?.color !== undefined;
    if (s.color && before && s.color !== before && (l.sap?.dispP || 0) > 0 && !fixed)
      upd[`bm.lines.${ssn}.colorChanged`] = { from: before, to: s.color };
  }
  await updateDoc(doc(db, "vessels", vessel.id), upd);
  await logAction("beams: upload customer report", `${vessel.name} | ${fileName} | ${Object.keys(parsed.sap).length} lines updated`);
}

// ---- Manual color (shipping). null removes it and the line goes back to the SAP color. ----
export async function setManualColor(vessel, ssn, color) {
  const { deleteField } = await import("https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js");
  const l = vessel.bm.lines[ssn];
  const val = color === null ? deleteField() : normColor(color);
  await updateDoc(doc(db, "vessels", vessel.id), { [`bm.lines.${ssn}.manualColor`]: val, [`bm.lines.${ssn}.colorChanged`]: deleteField() });
  await logAction("beams: manual color", `${vessel.name} | ${ssn} | ${lineColor(l) || "none"} → ${color === null ? "(SAP color)" : normColor(color) || "none"}`);
}
// ---- Sales order settings (shipping): color, customer, ship-to country. Empty value = back to the files. ----
export async function setOrder(vessel, so, vals) {
  const { deleteField } = await import("https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js");
  const old = vessel.bm?.orders?.[so] || {};
  const upd = {}; const log = [];
  for (const k of ["color", "customer", "country"]) {
    if (!(k in vals)) continue;
    let v = vals[k];
    if (v === null) upd[`bm.orders.${so}.${k}`] = deleteField();
    else { v = k === "color" ? normColor(v) : String(v).trim(); upd[`bm.orders.${so}.${k}`] = v; }
    if ((old[k] ?? null) !== (v ?? null)) log.push(`${k}: ${old[k] ?? "(file)"} → ${v ?? "(file)"}`);
  }
  if (!log.length) return;
  await updateDoc(doc(db, "vessels", vessel.id), upd);
  await logAction("beams: sales order", `${vessel.name} | ${so} | ${log.join(", ")}`);
}

export async function clearColorChange(vessel, ssn) {
  const { deleteField } = await import("https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js");
  await updateDoc(doc(db, "vessels", vessel.id), { [`bm.lines.${ssn}.colorChanged`]: deleteField() });
  await logAction("beams: color change seen", `${vessel.name} | ${ssn}`);
}

// ---- Line status from the last SAP upload ----
export function lineStatus(l) {
  const s = l.sap;
  if (!s) return { key: "nosap", label: "No SAP data" };
  const soP = s.soP ?? l.soP, done = s.dispP >= soP && soP > 0;
  if (done && s.stockP === 0) return { key: "done", label: "Completed" };
  if (!done && s.stockP === 0) return { key: "a1", label: "Stock finished – line open", alert: true };
  if (done && s.stockP > 0) return { key: "a3", label: "Complete – stock left", alert: true };
  if (s.stockP > 0 && !s.schKg) return { key: "a2", label: "Stock without DN", alert: true };
  return { key: "open", label: "Ongoing" };
}
