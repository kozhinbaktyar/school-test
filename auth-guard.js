// =====================================================================
//  auth-guard.js  —  پاسەوانی چوونەژوورەوە (وەشانی نوێ)
//
//  سێ شێوازی چوونەژوورەوە:
//   1) بەڕێوەبەر / ستاف / مامۆستا: ئیمەیڵ + پاسۆرد (Firebase Auth)  -> staff/{uid}
//   2) ئامێری سکانەر بە کارتی RFID: Anonymous Auth + sessions/{uid}   -> staff_cards/{cardId}
//
//  سەرنج: ئاسایشی ڕاستەقینە لە Rulesی Realtime Databaseـە (database.rules.json).
// =====================================================================
import { app } from "./firebase-config.js";
import {
    getAuth, onAuthStateChanged, signOut, signInAnonymously
} from "https://www.gstatic.com/firebasejs/10.8.0/firebase-auth.js";
import {
    getDatabase, ref, get, set, remove, onValue
} from "https://www.gstatic.com/firebasejs/10.8.0/firebase-database.js";

const auth = getAuth(app);
const db = getDatabase(app);

// ماوەی کارکردنی دانیشتنی کارت (دەبێت <= ١٢ کاتژمێر بێت، چونکە Rules وا دەپشکنن)
export const CARD_SESSION_MS = 10 * 60 * 60 * 1000;

// مامۆستایان بە ناوی بەکارهێنەر دەچنە ژوورەوە؛ لە پشتەوە دەگۆڕدرێت بۆ ئیمەیڵ
export const TEACHER_EMAIL_DOMAIN = "teachers.school";
export function usernameToEmail(input) {
    const v = String(input || "").trim().toLowerCase();
    return v.includes("@") ? v : `${v}@${TEACHER_EMAIL_DOMAIN}`;
}

// ===== کاتی سێرڤەر (بۆ ئەوەی کاتژمێری ئامێرەکە کێشە دروست نەکات) =====
let serverOffset = 0;
const offsetReady = new Promise((resolve) => {
    let done = false;
    const finish = () => { if (!done) { done = true; resolve(); } };
    onValue(ref(db, ".info/serverTimeOffset"), (s) => { serverOffset = s.val() || 0; finish(); }, finish);
    setTimeout(finish, 3000);
});
export function serverNow() { return Date.now() + serverOffset; }

// ===== یاریدەدەر =====
function waitForAuthReady() {
    return new Promise((resolve) => {
        const unsub = onAuthStateChanged(auth, (u) => { unsub(); resolve(u); });
    });
}

async function getStaffRecord(uid) {
    try {
        const snap = await get(ref(db, `staff/${uid}`));
        return snap.exists() ? snap.val() : null;
    } catch (e) {
        console.warn("نەتوانرا staff بخوێنرێتەوە:", e);
        return null;
    }
}

function currentPage() {
    const page = location.pathname.split("/").pop() || "home.html";
    return page + location.search;
}

function goto(url) {
    location.href = url;
    return new Promise(() => {});   // لاپەڕە لێرە دەوەستێت تا گواستنەوەکە تەواو دەبێت
}

// =====================================================================
//  بۆ لاپەڕەکانی ستاف / بەڕێوەبەر / مامۆستا
//  options: { requireAdmin: bool, allowRoles: ['teacher','admin'] }
// =====================================================================
export async function requireStaffAuth(options = {}) {
    const { requireAdmin = false, allowRoles = null } = options;

    const user = await waitForAuthReady();
    if (!user || user.isAnonymous) {
        return goto(`index.html?redirect=${encodeURIComponent(currentPage())}`);
    }

    const rec = await getStaffRecord(user.uid);
    if (!rec) {
        await signOut(auth);
        return goto("index.html?reason=not-staff");
    }

    const staff = { uid: user.uid, email: user.email, ...rec, role: rec.role || "staff" };

    if (requireAdmin && staff.role !== "admin") return goto("home.html");
    if (allowRoles && !allowRoles.includes(staff.role)) return goto("home.html");

    return staff;
}

export async function logout() {
    try { await signOut(auth); } catch (e) { console.warn(e); }
    location.href = "index.html";
}

// =====================================================================
//  بۆ لاپەڕەی سکانەر
// =====================================================================

// ئەنجام: { kind: 'account', staff }  ئەگەر بە ئیمەیڵ چووبێتە ژوورەوە
//         { kind: 'card-device', uid } ئەگەر پێویستی بە کارت هەبێت
export async function getScannerIdentity() {
    const user = await waitForAuthReady();

    if (user && !user.isAnonymous) {
        const rec = await getStaffRecord(user.uid);
        if (rec && rec.role === "teacher") return goto("teacher.html");
        if (rec) return { kind: "account", staff: { uid: user.uid, email: user.email, ...rec, role: rec.role || "staff" } };
        await signOut(auth);   // هەژمارەکە ستاف نییە
    }

    const anon = auth.currentUser && auth.currentUser.isAnonymous
        ? auth.currentUser
        : (await signInAnonymously(auth)).user;
    return { kind: "card-device", uid: anon.uid };
}

// ئایا ئەم ئامێرە پێشتر بە کارت کراوەتەوە و هێشتا بەسەرنەچووە؟
export async function resumeCardSession() {
    const uid = auth.currentUser && auth.currentUser.uid;
    if (!uid) return null;
    await offsetReady;
    try {
        const snap = await get(ref(db, `sessions/${uid}`));
        if (!snap.exists()) return null;
        const s = snap.val();
        if (!s || typeof s.expires !== "number" || s.expires <= serverNow()) {
            await remove(ref(db, `sessions/${uid}`)).catch(() => {});
            return null;
        }
        const nameSnap = await get(ref(db, `staff_cards/${s.cardId}/name`));
        if (!nameSnap.exists()) {   // کارتەکە لەلایەن بەڕێوەبەرەوە سڕاوەتەوە
            await remove(ref(db, `sessions/${uid}`)).catch(() => {});
            return null;
        }
        return { name: nameSnap.val() || "ستاف", expires: s.expires, cardId: s.cardId };
    } catch (e) {
        console.warn("resumeCardSession:", e);
        return null;
    }
}

// کردنەوە بە کارت. ئەگەر کارتەکە لە staff_cards نەبێت، Rules ڕێگە نادەن و هەڵە دەگەڕێنێتەوە
export async function unlockWithCard(cardId) {
    const uid = auth.currentUser && auth.currentUser.uid;
    if (!uid) throw Object.assign(new Error("no-auth"), { code: "no-auth" });

    // کاراکتەرە قەدەغەکراوەکانی کلیلی Firebase
    if (!cardId || /[.#$\[\]\/]/.test(cardId) || cardId.length > 100) {
        throw Object.assign(new Error("card-denied"), { code: "card-denied" });
    }

    await offsetReady;
    const expires = serverNow() + CARD_SESSION_MS;

    try {
        await set(ref(db, `sessions/${uid}`), { cardId, expires });
    } catch (e) {
        if (/permission[_ ]denied/i.test(String(e && (e.code || e.message)))) {
            throw Object.assign(new Error("card-denied"), { code: "card-denied" });
        }
        throw e;
    }

    let name = "ستاف";
    try {
        const nameSnap = await get(ref(db, `staff_cards/${cardId}/name`));
        if (nameSnap.exists()) name = nameSnap.val();
    } catch (e) { /* ناوەکە گرنگ نییە بۆ کردنەوە */ }

    return { name, expires, cardId };
}

export async function lockCardSession() {
    const uid = auth.currentUser && auth.currentUser.uid;
    if (!uid) return;
    try { await remove(ref(db, `sessions/${uid}`)); } catch (e) { console.warn(e); }
}
