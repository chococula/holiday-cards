// Firebase 연결. 이 설정값은 공개되어도 되는 값이며, 접근은 Firestore 규칙(허용한 이메일만)이 막는다.
import { initializeApp } from "./vendor/firebase-app.js";
import { getAuth, GoogleAuthProvider, onAuthStateChanged, signInWithPopup, signOut } from "./vendor/firebase-auth.js";
import { getFirestore } from "./vendor/firebase-firestore.js";

const app = initializeApp({
  apiKey: "AIzaSyAESpUozCgNgU0Z7pAey54Fz4tedHgPC50",
  authDomain: "holiday-cards-f80b2.firebaseapp.com",
  projectId: "holiday-cards-f80b2",
  storageBucket: "holiday-cards-f80b2.firebasestorage.app",
  messagingSenderId: "755281018002",
  appId: "1:755281018002:web:ea5eb10722fad5c90d7a4b",
});
const auth = getAuth(app);
auth.languageCode = "ko";

export const db = getFirestore(app);
export const onUser = callback => onAuthStateChanged(auth, callback);
export const logout = () => signOut(auth);
export function login() {
  const provider = new GoogleAuthProvider();
  provider.setCustomParameters({ prompt: "select_account" });
  return signInWithPopup(auth, provider);
}
