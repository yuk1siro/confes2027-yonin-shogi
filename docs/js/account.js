// Googleログイン（Firebase Authentication）と、対局結果の報告・レートの読み込み（Firestore）。
// Firebase の SDK は CDN から必要になったときだけ読み込む（依存パッケージなし）。
import { firebaseConfig } from './firebase-config.js?v=12';
import { computeRatings } from './rating.js?v=12';

const SDK = 'https://www.gstatic.com/firebasejs/10.12.2/';
const CACHE_KEY = 'reportsCache';

let fb = null;      // {auth, db, mod: {...}}
let user = null;    // {uid, name, photo}
const listeners = new Set();
const verified = new Map(); // `${uid}|${clientId}` -> {ok, at}

export const accountEnabled = !!firebaseConfig;
export const currentUser = () => user;
export function onUserChange(fn) { listeners.add(fn); return () => listeners.delete(fn); }

async function load() {
  if (fb || !firebaseConfig) return fb;
  const [app, auth, fs] = await Promise.all([
    import(SDK + 'firebase-app.js'), import(SDK + 'firebase-auth.js'), import(SDK + 'firebase-firestore.js'),
  ]);
  const a = app.initializeApp(firebaseConfig);
  fb = { auth: auth.getAuth(a), db: fs.getFirestore(a), A: auth, F: fs };
  return fb;
}

/** 起動時に呼ぶ。ログイン状態が変わると onUserChange のリスナーが呼ばれる */
export async function initAccount() {
  if (!firebaseConfig) return;
  try {
    const { auth, A } = await load();
    A.onAuthStateChanged(auth, (u) => {
      user = u ? { uid: u.uid, name: u.displayName || '', photo: u.photoURL || '' } : null;
      for (const fn of listeners) fn(user);
    });
  } catch (e) { console.warn('firebase', e); }
}

export async function signIn() {
  const { auth, A } = await load();
  await A.signInWithPopup(auth, new A.GoogleAuthProvider());
}
export async function signOut() {
  const { auth, A } = await load();
  await A.signOut(auth);
}

/**
 * この端末（clientId）が自分のアカウントであることを登録する。
 * ルームの他の参加者は bindings/{uid} を読んで、名乗った uid が本物か確認する
 */
export async function bindClient(clientId, name) {
  if (!user) return;
  const { db, F } = await load();
  await F.setDoc(F.doc(db, 'bindings', user.uid), { clientId, name: String(name || '').slice(0, 20), at: F.serverTimestamp() });
}

/** ルームで uid を名乗っている参加者（clientId）が本人か。ログインしていないと確認できない（null） */
export async function verifyClient(uid, clientId) {
  if (!user || !uid || !clientId) return null;
  const k = uid + '|' + clientId;
  const c = verified.get(k);
  if (c && Date.now() - c.at < 60_000) return c.ok;
  verified.set(k, { ok: c?.ok ?? null, at: Date.now() }); // 同時に何度も読まない
  try {
    const { db, F } = await load();
    const snap = await F.getDoc(F.doc(db, 'bindings', uid));
    const ok = snap.exists() && snap.data().clientId === clientId;
    verified.set(k, { ok, at: Date.now() });
    return ok;
  } catch (e) { console.warn('verify', e); verified.delete(k); return null; }
}

/**
 * 対局結果を自分の分だけ報告する（書き換え・削除はルールで禁止）
 * players: ['uid:team', ...]（本人確認済みのログイン済みプレイヤーのみ）
 */
export async function reportResult({ matchKey, players, winnerTeam }) {
  if (!user) return false;
  const { db, F } = await load();
  const id = matchKey + '_' + user.uid;
  try {
    await F.setDoc(F.doc(db, 'reports', id), { matchKey, uid: user.uid, players, winnerTeam, at: F.serverTimestamp() });
    return true;
  } catch (e) {
    // 既に報告済み（再読込など）は permission-denied になる
    if (e?.code !== 'permission-denied') console.warn('report', e);
    return false;
  }
}

/** 全員の報告を読み（前回からの差分だけ）、レート表を作る */
export async function loadRatings() {
  if (!user) return null;
  const { db, F } = await load();
  let cache;
  try { cache = JSON.parse(localStorage.getItem(CACHE_KEY) || 'null'); } catch { cache = null; }
  if (!cache || cache.project !== firebaseConfig.projectId) cache = { project: firebaseConfig.projectId, lastAt: 0, reports: {} };
  for (;;) {
    const q = F.query(F.collection(db, 'reports'), F.where('at', '>=', F.Timestamp.fromMillis(cache.lastAt)), F.orderBy('at'), F.limit(500));
    const snap = await F.getDocs(q);
    let fresh = 0;
    snap.forEach((d) => {
      const r = d.data();
      const at = r.at?.toMillis?.() ?? 0;
      if (!cache.reports[d.id]) fresh++;
      cache.reports[d.id] = { matchKey: r.matchKey, uid: r.uid, players: r.players, winnerTeam: r.winnerTeam, at };
      if (at > cache.lastAt) cache.lastAt = at;
    });
    if (snap.size < 500 || !fresh) break;
  }
  try { localStorage.setItem(CACHE_KEY, JSON.stringify(cache)); } catch { /* 容量超過は無視（次回は全件読み直し） */ }
  return computeRatings(Object.values(cache.reports));
}

/** uid の表示名（bindings から。戦績の相手表示用） */
export async function displayNames(uids) {
  const out = new Map();
  if (!user) return out;
  const { db, F } = await load();
  await Promise.all([...new Set(uids)].slice(0, 30).map(async (u) => {
    try { const s = await F.getDoc(F.doc(db, 'bindings', u)); if (s.exists()) out.set(u, String(s.data().name || '')); } catch { /* 無視 */ }
  }));
  return out;
}
