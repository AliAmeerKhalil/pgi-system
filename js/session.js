// Login, logout, activity log, presence and idle logout.
import { auth, db, EMAIL_DOMAIN, BOOTSTRAP_ADMIN_UID, IDLE_LOGOUT_MINUTES } from "./firebase.js";
import { signInWithEmailAndPassword, signOut, onAuthStateChanged }
  from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import { doc, getDoc, setDoc, updateDoc, addDoc, collection, serverTimestamp }
  from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

export function cleanUsername(u) {
  return String(u || "").trim().toLowerCase();
}

export async function logAction(action, details = "") {
  const u = auth.currentUser;
  if (!u) return;
  const profile = window.__profile || {};
  try {
    await addDoc(collection(db, "activityLog"), {
      action, details,
      uid: u.uid,
      username: profile.username || "",
      name: profile.name || "",
      at: serverTimestamp()
    });
  } catch (e) { console.warn("log failed", e); }
}

export async function login(username, password) {
  const name = cleanUsername(username);
  if (!name || !password) throw new Error("Enter username and password");

  // Find the account's current email (it changes when an admin issues a new password).
  let email = `${name}@${EMAIL_DOMAIN}`;
  const map = await getDoc(doc(db, "usernames", name));
  if (map.exists()) email = map.data().email;

  await signInWithEmailAndPassword(auth, email, password);
  const profile = await loadProfile(auth.currentUser);
  if (!profile || profile.active !== true) {
    await signOut(auth);
    throw new Error("This account is disabled. Contact the admin.");
  }
  window.__profile = profile;
  await logAction("login");
  return profile;
}

// Reads the user's profile. Creates it once for the first admin.
export async function loadProfile(user) {
  const ref = doc(db, "users", user.uid);
  const snap = await getDoc(ref);
  if (snap.exists()) return { uid: user.uid, ...snap.data() };

  if (user.uid === BOOTSTRAP_ADMIN_UID) {
    const username = user.email.split("@")[0];
    const profile = { username, name: "Admin", role: "admin", active: true,
                      email: user.email, createdAt: serverTimestamp() };
    await setDoc(ref, profile);
    await setDoc(doc(db, "usernames", username), { email: user.email, uid: user.uid });
    return { uid: user.uid, ...profile };
  }
  return null;
}

export async function logout(reason = "logout") {
  await logAction(reason);
  await signOut(auth);
  location.href = "index.html";
}

// Guards a page: returns the profile or sends the user to the login page.
export function requireLogin(allowedRoles = null) {
  return new Promise((resolve) => {
    onAuthStateChanged(auth, async (user) => {
      if (!user) { location.href = "index.html"; return; }
      const profile = await loadProfile(user);
      if (!profile || profile.active !== true) { await signOut(auth); location.href = "index.html"; return; }
      if (allowedRoles && !allowedRoles.includes(profile.role)) { location.href = "app.html"; return; }
      window.__profile = profile;
      startPresence(user.uid);
      let idle = IDLE_LOGOUT_MINUTES;
      try {
        const s = await getDoc(doc(db, "settings", "general"));
        if (s.exists() && Number(s.data().idleMinutes) > 0) idle = Number(s.data().idleMinutes);
      } catch (e) { /* keep default */ }
      startIdleTimer(idle);
      resolve(profile);
    });
  });
}

// "Online" marker. Every ping is a database write (and the free plan allows 20,000 a day),
// so it runs every 5 minutes and only while the page is actually on screen.
function startPresence(uid) {
  let last = 0;
  const ping = () => {
    if (document.visibilityState !== "visible" || Date.now() - last < 4.5 * 60 * 1000) return;
    last = Date.now();
    updateDoc(doc(db, "users", uid), { lastSeen: serverTimestamp() }).catch(() => {});
  };
  ping();
  setInterval(ping, 60 * 1000);
  document.addEventListener("visibilitychange", ping);
}

function startIdleTimer(minutes) {
  let timer;
  const reset = () => {
    clearTimeout(timer);
    timer = setTimeout(() => logout("auto-logout (idle)"), minutes * 60 * 1000);
  };
  ["click", "keydown", "mousemove", "touchstart"].forEach(ev => window.addEventListener(ev, reset, { passive: true }));
  reset();
}
