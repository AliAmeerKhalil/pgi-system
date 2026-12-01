// Admin: create users, disable/enable, issue a new password, see who is online.
import { db, firebaseConfig, EMAIL_DOMAIN, ROLES } from "./firebase.js";
import { cleanUsername, logAction } from "./session.js";
import { initializeApp, deleteApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import { getAuth, createUserWithEmailAndPassword, signOut }
  from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import { doc, getDoc, setDoc, updateDoc, collection, getDocs, serverTimestamp }
  from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

// A second Firebase instance creates accounts without signing the admin out.
async function createAuthAccount(email, password) {
  const tmp = initializeApp(firebaseConfig, "tmp-" + Date.now());
  try {
    const cred = await createUserWithEmailAndPassword(getAuth(tmp), email, password);
    await signOut(getAuth(tmp));
    return cred.user.uid;
  } finally {
    await deleteApp(tmp);
  }
}

export async function createUser({ username, name, role, password }) {
  username = cleanUsername(username);
  if (!/^[a-z0-9._-]{3,20}$/.test(username)) throw new Error("Username: 3-20 letters, numbers, . _ -");
  if (!name.trim()) throw new Error("Enter the display name");
  if (!ROLES.includes(role)) throw new Error("Choose a level");
  if (!password || password.length < 6) throw new Error("Password must be at least 6 characters");
  if ((await getDoc(doc(db, "usernames", username))).exists()) throw new Error("Username already exists");

  const email = `${username}@${EMAIL_DOMAIN}`;
  const uid = await createAuthAccount(email, password);
  await setDoc(doc(db, "users", uid), {
    username, name: name.trim(), role, active: true, email, createdAt: serverTimestamp()
  });
  await setDoc(doc(db, "usernames", username), { email, uid });
  await logAction("add user", `${username} (${role})`);
}

export async function setActive(user, active) {
  await updateDoc(doc(db, "users", user.uid), { active });
  await logAction(active ? "enable user" : "disable user", user.username);
}

export async function changeRole(user, role) {
  await updateDoc(doc(db, "users", user.uid), { role });
  await logAction("change level", `${user.username}: ${user.role} → ${role}`);
}

// The free plan can't change another account's password, so we retire the
// old account and create a new one behind the same username.
export async function issueNewPassword(user, password) {
  if (!password || password.length < 6) throw new Error("Password must be at least 6 characters");
  const email = `${user.username}.${Date.now().toString(36)}@${EMAIL_DOMAIN}`;
  const uid = await createAuthAccount(email, password);
  await setDoc(doc(db, "users", uid), {
    username: user.username, name: user.name, role: user.role, active: true,
    email, createdAt: serverTimestamp(), replaces: user.uid
  });
  await updateDoc(doc(db, "users", user.uid), { active: false, retired: true });
  await setDoc(doc(db, "usernames", user.username), { email, uid });
  await logAction("new password", user.username);
}

export async function listUsers() {
  const snap = await getDocs(collection(db, "users"));
  return snap.docs.map(d => ({ uid: d.id, ...d.data() }))
    .filter(u => !u.retired)
    .sort((a, b) => a.username.localeCompare(b.username));
}

export function isOnline(u) {
  if (!u.lastSeen || !u.active) return false;
  return Date.now() - u.lastSeen.toDate().getTime() < 2.5 * 60 * 1000;
}
