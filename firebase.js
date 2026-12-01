// Firebase connection. This config is public by design; security lives in firestore.rules.
import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import { getAuth } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import { getFirestore } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

export const firebaseConfig = {
  apiKey: "AIzaSyBtKQFEpGkWSKYUJXaXIbJbxuhEQB-L8Mc",
  authDomain: "pgi-system-834c6.firebaseapp.com",
  projectId: "pgi-system-834c6",
  storageBucket: "pgi-system-834c6.firebasestorage.app",
  messagingSenderId: "1078589580487",
  appId: "1:1078589580487:web:1a11a2e781e7a427834ae2"
};

export const app = initializeApp(firebaseConfig);
export const auth = getAuth(app);
export const db = getFirestore(app);

// Usernames are turned into internal emails. Nobody needs a real mailbox.
export const EMAIL_DOMAIN = "pgi.local";
export const BOOTSTRAP_ADMIN_UID = "TrCcHOcMNBQJxuOLnoflBkWQgXG3";
export const IDLE_LOGOUT_MINUTES = 30;
export const ROLES = ["admin", "weighbridge", "shipping", "stevedore", "visitor"];
