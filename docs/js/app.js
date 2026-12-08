// UI
import {
  Position, SEAT_NAMES, TEAM_NAMES, PIECE_NAMES, HAND_TYPES, rot, team,
  mFrom, mTo, mPromo, mDrop, isDrop, sqFile, KING,
} from './engine.js';
import { HostSession, GuestSession, HttpSession, savedHostRoom, clearSavedHostRoom, getClientId } from './net.js?v=11';
import { AutoPlayer, buildRequest, callHttpAI } from './player-ai.js?v=11';
import { NAME_COLORS, NAME_ICONS, cleanColor, cleanIcon, cleanImage, cleanAvatarId, cleanUid, CTRL_LABEL, MODE_LABEL } from './match.js?v=11';
import { accountEnabled, currentUser, onUserChange, initAccount, signIn, signOut, bindClient, verifyClient, reportResult, loadRatings } from './account.js?v=11';
import { INITIAL_RATING } from './rating.js?v=11';

const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const ANG = [0, 90, 180, 270];
const KAN = ['', '一', '二', '三', '四', '五', '六', '七', '八', '九'];
const ROLE = (s) => (s < 2 ? '人間' : 'アルゴリズム');
const SLOT = ['bottom', 'left', 'top', 'right'];
const BASE_TITLE = document.title;

let session = null;
let snap = null;
let offset = 0;
let pos = Position.initial();
let sel = null;
let legal = [];
let aiInfo = {};
let roomCode = null;
let pendingPly = -1;   // 指し手を送信済みで、ホストの反映待ちの手数

// ---------- 自分のAI設定（自作AI・内蔵AIで座った席に使う） ----------
const aiCfg = Object.assign({ type: 'builtin', thinkMs: 3000, url: 'http://localhost:8787/move' }, readJSON('aiCfg'));
// 座るときの既定の指し方（人間の席 / アルゴリズム席）。古い設定の type から引き継ぐ
if (!CTRL_LABEL[aiCfg.ctrlH]) aiCfg.ctrlH = 'self';
if (!CTRL_LABEL[aiCfg.ctrlA]) aiCfg.ctrlA = aiCfg.type === 'http' ? 'http' : aiCfg.type === 'manual' ? 'self' : 'builtin';
const saveAiCfg = () => localStorage.setItem('aiCfg', JSON.stringify(aiCfg));
const defaultCtrl = (seat) => (seat < 2 ? aiCfg.ctrlH : aiCfg.ctrlA);
const rememberCtrl = (seat, ctrl) => { if (seat < 2) aiCfg.ctrlH = ctrl; else aiCfg.ctrlA = ctrl; saveAiCfg(); };
/** 席の指し方（ctrl を持たない古い状態は、人間の席=自分・アルゴリズム席=AI） */
const ctrlOf = (s, seat) => (s && CTRL_LABEL[s.ctrl] ? s.ctrl : s?.kind === 'ai' || seat >= 2 ? 'builtin' : 'self');
let myAuto = null;
function readJSON(k) { try { return JSON.parse(localStorage.getItem(k) || '{}') || {}; } catch { return {}; } }
function myEngines() {
  const m = new Map();
  for (const seat of mySeats()) {
    const c = ctrlOf(snap.seats[seat], seat);
    if (c === 'http') m.set(seat, { type: 'http', url: aiCfg.url });
    else if (c === 'builtin') m.set(seat, { type: 'builtin', thinkMs: aiCfg.thinkMs });
  }
  return m;
}
/** 自分が席に座る（または指し方を変える） */
function sitAs(seat, ctrl) {
  rememberCtrl(seat, ctrl);
  session.send({ t: 'sit', seat, name: playerName(), ...playerProfile(), ctrl });
}
/** いま自分のどれかの席を AI が指しているか */
const myAiSeats = () => mySeats().filter((i) => ctrlOf(snap.seats[i], i) !== 'self');
function driveMyAI() {
  if (!session || !snap) return;
  if (!myAuto) myAuto = new AutoPlayer((msg) => session?.send(msg), (info) => { aiInfo[info.seat] = info; renderAiInfo(); });
  myAuto.update(snap, myEngines());
}

// ---------- ホーム ----------
const nameInput = $('nameInput');
nameInput.value = localStorage.getItem('playerName') || '';
const playerName = () => {
  const n = nameInput.value.trim().slice(0, 20) || 'ゲスト';
  localStorage.setItem('playerName', nameInput.value.trim());
  return n;
};

// ---------- 名前の色・アイコン・画像 ----------
const style = (() => {
  const j = readJSON('playerStyle');
  return { color: cleanColor(j.color), icon: cleanIcon(j.icon), image: cleanImage(j.image) };
})();
/** すべての要求に付ける情報 */
const playerProfile = () => ({ color: style.color, icon: style.icon });
/** 入室時（hello）だけ送る情報 */
const playerExtra = () => ({ image: style.image, uid: currentUser()?.uid || '' });
const COLOR_NAMES = ['赤', '橙', '黄', '緑', '青緑', '青', '藍', '紫', '桃', '茶'];
const avatarCache = new Map(); // 画像 ID -> data URL（ルームの参加者のもの）

/** ルームから届いた画像一覧。ID と画像の形式を検証してから保持する */
function setAvatars(map) {
  avatarCache.clear();
  for (const [id, img] of Object.entries(map || {})) {
    if (cleanAvatarId(id) && cleanImage(img)) avatarCache.set(id, img);
  }
  if (snap) onSnapshot();
}

/**
 * 丸いアバター。画像 > 絵文字アイコン > 名前の1文字目。
 * 値は他の参加者から届くので、ここでも検証してから textContent・img の data URL・CSS 変数だけで表示する
 * p = {name, color, icon, avatar(画像 ID) | image(data URL)}、size = 's' | 'm' | 'l'
 */
function avatarEl(p, size = 'm') {
  const a = el('span', 'avatar av-' + size);
  a.setAttribute('aria-hidden', 'true');
  const c = cleanColor(p.color);
  if (c) a.style.setProperty('--nc', c);
  const img = p.image ? cleanImage(p.image) : avatarCache.get(cleanAvatarId(p.avatar));
  const ic = cleanIcon(p.icon);
  if (img) {
    const im = el('img');
    im.src = img; im.alt = ''; im.decoding = 'async';
    a.appendChild(im);
    a.classList.add('has-img');
    if (ic) a.appendChild(el('span', 'av-badge', ic));
  } else if (ic) {
    a.appendChild(el('span', 'av-emoji', ic));
    a.classList.add('emoji');
  } else {
    a.appendChild(el('span', 'av-initial', [...String(p.name || '?').trim()][0] || '?'));
    a.classList.add('initial');
  }
  return a;
}

/** 名前（アバター付き） */
function nameEl(p, size = 's') {
  const w = el('span', 'pname');
  w.appendChild(avatarEl(p, size));
  const t = el('span', 'ptext', String(p.name ?? ''));
  const c = cleanColor(p.color);
  if (c) { t.classList.add('colored'); t.style.setProperty('--nc', c); }
  w.appendChild(t);
  return w;
}

/** 選んだ画像を 96px 四方に切り抜き・縮小して data URL にする */
async function resizeImage(file) {
  if (!file || !/^image\//.test(file.type)) throw new Error('画像ファイルを選んでください');
  if (file.size > 15e6) throw new Error('画像が大きすぎます（15MBまで）');
  const bmp = await createImageBitmap(file);
  const S = 96;
  const cv = document.createElement('canvas');
  cv.width = cv.height = S;
  const ctx = cv.getContext('2d');
  const m = Math.min(bmp.width, bmp.height);
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bmp, (bmp.width - m) / 2, (bmp.height - m) / 2, m, m, 0, 0, S, S);
  bmp.close?.();
  for (const q of [0.85, 0.7, 0.55, 0.4]) {
    let url = cv.toDataURL('image/webp', q);
    if (!url.startsWith('data:image/webp')) {
      // webp を作れないブラウザは jpeg（透明部分は白）
      const c2 = document.createElement('canvas');
      c2.width = c2.height = S;
      const x = c2.getContext('2d');
      x.fillStyle = '#ffffff'; x.fillRect(0, 0, S, S); x.drawImage(cv, 0, 0);
      url = c2.toDataURL('image/jpeg', q);
    }
    if (cleanImage(url)) return url;
  }
  throw new Error('画像を小さくできませんでした');
}

function setupStylePicker() {
  const cp = $('colorPicker'), ip = $('iconPicker');
  const save = () => {
    try { localStorage.setItem('playerStyle', JSON.stringify(style)); } catch { toast('設定を保存できませんでした'); }
    sync();
  };
  const colorBtns = [];
  const mkColor = (c, label) => {
    const b = el('button', 'swatch' + (c ? '' : ' none'));
    b.type = 'button'; b.title = label; b.setAttribute('aria-label', label);
    if (c) b.style.setProperty('--sw', c);
    b.onclick = () => { style.color = c; save(); };
    b.dataset.color = c;
    colorBtns.push(b); cp.appendChild(b);
  };
  mkColor('', '既定の色');
  NAME_COLORS.forEach((c, i) => mkColor(c, COLOR_NAMES[i] || c));
  // パレット以外の色（#rrggbb）
  const custom = el('label', 'swatch custom');
  custom.title = 'ほかの色を選ぶ';
  const ci = el('input'); ci.type = 'color'; ci.setAttribute('aria-label', 'ほかの色を選ぶ');
  ci.oninput = () => { style.color = cleanColor(ci.value); save(); };
  custom.appendChild(ci); cp.appendChild(custom);

  const iconBtns = [];
  const mkIcon = (ic) => {
    const b = el('button', 'icon-btn', ic || 'なし');
    b.type = 'button'; b.dataset.icon = ic;
    if (!ic) b.classList.add('none');
    b.setAttribute('aria-label', ic ? 'アイコン ' + ic : 'アイコンなし');
    b.onclick = () => { style.icon = ic; save(); };
    iconBtns.push(b); ip.appendChild(b);
  };
  mkIcon('');
  NAME_ICONS.forEach(mkIcon);

  // 画像のアップロード（端末の中で縮小し、ルームには小さな画像だけを送る）
  const file = $('imageInput');
  file.onchange = async () => {
    const f = file.files?.[0];
    file.value = '';
    if (!f) return;
    try { style.image = await resizeImage(f); save(); toast('アイコン画像を設定しました'); } catch (e) { toast(e.message || '画像を読み込めませんでした'); }
  };
  $('btnImageClear').onclick = () => { style.image = ''; save(); };

  function sync() {
    const inPalette = !style.color || NAME_COLORS.includes(style.color);
    for (const b of colorBtns) b.setAttribute('aria-pressed', String(b.dataset.color === style.color));
    custom.classList.toggle('on', !inPalette);
    custom.style.setProperty('--sw', inPalette ? 'transparent' : style.color);
    ci.value = style.color || '#888888';
    for (const b of iconBtns) b.setAttribute('aria-pressed', String(b.dataset.icon === style.icon));
    $('btnImageClear').hidden = !style.image;
    $('imagePick').textContent = style.image ? '画像を変える' : '画像を選ぶ';
    $('namePreview').replaceChildren(nameEl({ name: nameInput.value.trim() || 'ゲスト', ...style }, 'l'));
  }
  nameInput.addEventListener('input', sync);
  sync();
}
setupStylePicker();

// ---------- Googleログイン・戦績・レーティング ----------
const LOCAL_KEY = 'localRecord';
let ratingTable = null;   // Map(uid -> {r, g, w, history})
const verifyState = new Map(); // `${uid}|${clientId}` -> true / false / 'pending'

function localRecord() {
  const j = readJSON(LOCAL_KEY);
  return { g: j.g | 0, w: j.w | 0, history: Array.isArray(j.history) ? j.history : [], keys: Array.isArray(j.keys) ? j.keys : [] };
}

/** 対局が終わったとき（相手チームに他のプレイヤーがいた対局だけ） */
function maybeRecord() {
  const sn = snap;
  if (!sn || sn.phase !== 'ended' || !sn.game?.result || !sn.clock?.startAt || !session) return;
  const mine = mySeats();
  if (!mine.length) return;
  if (new Set(mine.map(team)).size !== 1) return; // 両チームを自分で持っている対局は数えない
  const myTeam = team(mine[0]);
  const hasOpponent = sn.seats.some((s, i) => team(i) !== myTeam && s.kind === 'human' && s.owner && s.owner !== session.clientId);
  if (!hasOpponent) return; // 自分だけ・内蔵AI相手だけの対局は数えない
  const room = session instanceof HttpSession ? 'lan' : (roomCode || 'room');
  const matchKey = (room + '-' + sn.clock.startAt).replace(/[^A-Za-z0-9-]/g, '').slice(0, 60);
  const rec = localRecord();
  if (rec.keys.includes(matchKey)) return;
  const win = sn.game.result.winnerTeam === myTeam;
  rec.keys = rec.keys.concat(matchKey).slice(-200);
  rec.g++; if (win) rec.w++;
  rec.history = rec.history.concat({ at: Date.now(), win }).slice(-20);
  try { localStorage.setItem(LOCAL_KEY, JSON.stringify(rec)); } catch { /* 無視 */ }
  if (currentUser()) reportCloud(sn, matchKey, myTeam);
  renderRecord();
}

/** 本人確認できたログイン済みプレイヤーだけで結果を報告する */
async function reportCloud(sn, matchKey, myTeam) {
  const me = currentUser();
  const players = new Map([[me.uid, myTeam]]);
  const bad = new Set();
  for (let i = 0; i < 4; i++) {
    const s = sn.seats[i];
    if (s.kind !== 'human' || !s.owner || s.owner === session?.clientId) continue;
    const c = (sn.clients || []).find((x) => x && x.id === s.owner);
    const uid = cleanUid(c?.uid);
    if (!uid || uid === me.uid) continue;
    if (await verifyClient(uid, s.owner) !== true) continue;
    if (players.has(uid) && players.get(uid) !== team(i)) bad.add(uid);
    players.set(uid, team(i));
  }
  for (const u of bad) players.delete(u);
  if (![...players.values()].some((t) => t !== myTeam)) return; // ログイン済みの相手がいない → レート対象外
  const ok = await reportResult({ matchKey, players: [...players].map(([u, t]) => u + ':' + t).sort(), winnerTeam: sn.game.result.winnerTeam });
  if (ok) { toast('対局結果を送りました（相手の報告と一致するとレートに反映されます）'); setTimeout(refreshRatings, 4000); }
}

async function refreshRatings() {
  if (!currentUser()) { ratingTable = null; renderRecord(); return; }
  try { ratingTable = await loadRatings(); } catch (e) { console.warn('ratings', e); }
  renderRecord();
  if (snap) renderSide();
}

/** ルームの参加者のレート（本人確認できた人だけ）。確認中は null */
function verifiedRating(c) {
  const uid = cleanUid(c?.uid);
  if (!uid || !currentUser() || !ratingTable) return null;
  const k = uid + '|' + c.id;
  const st = verifyState.get(k);
  if (st === undefined) {
    verifyState.set(k, 'pending');
    verifyClient(uid, c.id).then((ok) => { verifyState.set(k, ok === true); if (snap) renderSide(); });
    return null;
  }
  if (st !== true) return null;
  return ratingTable.get(uid) || { r: INITIAL_RATING, g: 0, w: 0, history: [] };
}

const pct = (w, g) => (g ? Math.round((w / g) * 100) + '%' : '-');

function statCell(label, value, cls = '') {
  const d = el('div', 'stat ' + cls);
  d.append(el('b', '', value), el('span', '', label));
  return d;
}

function renderRecord() {
  const box = $('recordBody');
  if (!box) return;
  const user = currentUser();
  const acct = $('accountBox');
  acct.replaceChildren();
  if (!accountEnabled) {
    acct.appendChild(el('span', 'muted small-note', 'Googleログインは未設定です（README 参照）'));
  } else if (user) {
    const who = el('span', 'acct-user');
    who.append(nameEl({ name: user.name || 'ログイン中', ...style }, 's'));
    const out = el('button', 'ghost small', 'ログアウト');
    out.onclick = () => signOut().catch((e) => toast('ログアウトできませんでした: ' + e.message));
    acct.append(who, out);
  } else {
    const b = el('button', 'small primary', 'Googleでログイン');
    b.onclick = () => signIn().catch((e) => { if (e?.code !== 'auth/popup-closed-by-user') toast('ログインできませんでした: ' + (e.code || e.message)); });
    acct.appendChild(b);
  }

  box.replaceChildren();
  const grid = el('div', 'stats');
  let hist = [];
  if (user) {
    const me = ratingTable?.get(user.uid) || { r: INITIAL_RATING, g: 0, w: 0, history: [] };
    grid.append(
      statCell('レーティング', ratingTable ? String(Math.round(me.r)) : '…', 'big'),
      statCell('対局', String(me.g)), statCell('勝ち', String(me.w)), statCell('負け', String(me.g - me.w)), statCell('勝率', pct(me.w, me.g)),
    );
    hist = me.history.slice().reverse().map((h) => ({ at: h.at, win: h.win, delta: h.delta, r: h.r }));
    box.appendChild(grid);
    box.appendChild(el('p', 'hint', '確定した対局（相手チームのログイン済みプレイヤーと結果の報告が一致したもの）から計算しています。'));
  } else {
    const rec = localRecord();
    grid.append(statCell('対局', String(rec.g)), statCell('勝ち', String(rec.w)), statCell('負け', String(rec.g - rec.w)), statCell('勝率', pct(rec.w, rec.g)));
    hist = rec.history.slice().reverse();
    box.appendChild(grid);
    box.appendChild(el('p', 'hint', accountEnabled
      ? 'この端末だけの記録です。Googleでログインすると、相手と結果を照らし合わせたレーティングが付きます。'
      : 'この端末だけの記録です。'));
  }
  if (hist.length) {
    const ul = el('ul', 'recent');
    for (const h of hist.slice(0, 10)) {
      const li = el('li', h.win ? 'win' : 'loss');
      li.appendChild(el('b', '', h.win ? '勝ち' : '負け'));
      li.appendChild(el('span', 'when', new Date(h.at).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })));
      if (h.delta != null) li.appendChild(el('span', 'delta', (h.delta >= 0 ? '+' : '') + Math.round(h.delta) + ' → ' + Math.round(h.r)));
      ul.appendChild(li);
    }
    box.appendChild(ul);
  } else box.appendChild(el('p', 'muted small-note', 'まだ記録がありません。相手チームに他のプレイヤーがいる対局だけを数えます。'));
}

onUserChange((u) => {
  verifyState.clear();
  if (u) bindClient(getClientId(), playerName()).catch((e) => console.warn('bind', e));
  session?.setExtra?.({ uid: u?.uid || '' });
  refreshRatings();
});
initAccount();
renderRecord();

const handlers = {
  onState(s, off) { if (!session) return; snap = s; offset = off; onSnapshot(); },
  onStatus(text, kind, code) {
    const st = $('status');
    st.textContent = text; st.className = 'status ' + (kind || '');
    if (code) setRoomCode(code);
  },
  onError(t) { pendingPly = -1; toast(t); if (snap) onSnapshot(); },
  onAiInfo(i) { aiInfo[i.seat] = i; renderAiInfo(); },
  onAvatars(map) { setAvatars(map); },
};

$('btnHost').onclick = () => enterRoom(new HostSession(handlers, { online: true, name: playerName(), profile: playerProfile(), extra: playerExtra() }));
$('btnLocal').onclick = () => enterRoom(new HostSession(handlers, { online: false, name: playerName(), profile: playerProfile(), extra: playerExtra() }));
$('joinForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const code = parseCode($('codeInput').value);
  if (!code) { toast('5文字のルームコード（または招待リンク）を入力してください'); $('codeInput').focus(); return; }
  $('codeInput').value = code;
  enterRoom(new GuestSession(handlers, { code, name: playerName(), profile: playerProfile(), extra: playerExtra() }));
});
$('btnLan').onclick = () => enterRoom(new HttpSession(handlers, { base: '', name: playerName(), profile: playerProfile(), extra: playerExtra() }));

/** コード or 招待リンクからルームコードを取り出す */
function parseCode(text) {
  text = String(text || '').trim();
  const m = text.match(/[?&]room=([A-Za-z0-9]{5})/);
  const c = (m ? m[1] : text).toUpperCase().replace(/[^A-Z0-9]/g, '');
  return /^[A-Z0-9]{5}$/.test(c) ? c : null;
}

// GitHub Pages 以外（LAN サーバ）から配信されているか確認
if (!location.hostname.endsWith('github.io') && location.protocol.startsWith('http')) {
  fetch('api/state', { cache: 'no-store' }).then((r) => r.ok && r.json()).then((j) => { if (j && j.seats) $('lanCard').hidden = false; }).catch(() => {});
}

// ---------- 起動時：招待リンク / 前回の対局の再開 ----------
function boot() {
const params = new URLSearchParams(location.search);
const saved = savedHostRoom();
const urlCode = params.get('room') ? parseCode(params.get('room')) : null;
if (urlCode && saved?.online && saved.code === urlCode) {
  // 自分が作ったルームを再読込した → ホストとして再開
  resumeHost(saved);
} else if (urlCode) {
  $('codeInput').value = urlCode;
  setTimeout(() => $('joinForm').requestSubmit(), 50);
} else if (saved && saved.match && Date.now() - (saved.savedAt || 0) < 6 * 3600e3) {
  const playing = saved.match.phase === 'playing';
  $('resumeTitle').textContent = saved.online ? `ルーム ${saved.code} が残っています` : '前回のローカル対局が残っています';
  $('resumeDesc').textContent = (playing ? `対局中（${saved.match.game?.ply ?? 0}手目）` : '対局開始前') + (saved.online ? '・参加者は自動で再接続されます' : '');
  $('resumeBox').hidden = false;
  $('btnResume').onclick = () => resumeHost(saved);
  $('btnResumeDiscard').onclick = () => { clearSavedHostRoom(); $('resumeBox').hidden = true; };
}
}
function resumeHost(data) {
  enterRoom(new HostSession(handlers, { online: !!data.online, name: playerName(), profile: playerProfile(), extra: playerExtra(), resume: data }));
  toast('対局を再開しました');
}

function enterRoom(s) {
  session?.close({ keepSaved: true });
  myAuto?.close(); myAuto = null;
  snap = null; sel = null; aiInfo = {}; roomCode = null; pendingPly = -1; lastPly = -1;
  avatarCache.clear();
  if (currentUser()) bindClient(s.clientId, playerName()).catch((e) => console.warn('bind', e));
  $('roomCodeBox').hidden = true;
  $('resumeBox').hidden = true;
  $('home').hidden = true;
  $('room').hidden = false;
  session = s;
  buildBoard();
  render();
  window.scrollTo(0, 0);
}

function setRoomCode(code) {
  if (roomCode === code) return;
  roomCode = code;
  $('roomCode').textContent = code;
  $('roomCodeBox').hidden = false;
  const url = new URL(location.href); url.search = '?room=' + code;
  history.replaceState(null, '', url);
}

const inviteUrl = () => location.origin + location.pathname + '?room=' + roomCode;
async function copyText(text, done) {
  try { await navigator.clipboard.writeText(text); toast(done); } catch { window.prompt('コピーしてください', text); }
}
$('btnCopy').onclick = async () => {
  const url = inviteUrl();
  if (navigator.share && matchMedia('(pointer: coarse)').matches) {
    try { await navigator.share({ title: '四人将棋ダブルス', text: `ルームコード ${roomCode}`, url }); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  copyText(url, '招待リンクをコピーしました');
};
$('btnCopyCode').onclick = () => copyText(roomCode, 'ルームコードをコピーしました');

$('btnLeave').onclick = async () => {
  const isOnlineHost = session instanceof HostSession && session.online;
  let msg = null;
  if (snap?.phase === 'playing') msg = '対局を離れますか？';
  if (isOnlineHost && (snap?.phase === 'playing' || session.peerCount > 0)) msg = 'ルームを閉じますか？参加者との対局は終了します。';
  if (msg && !(await ask(msg))) return;
  session?.close(); session = null; snap = null;
  myAuto?.close(); myAuto = null;
  const url = new URL(location.href); url.search = ''; history.replaceState(null, '', url);
  $('room').hidden = true; $('home').hidden = false;
  renderRecord();
  $('status').textContent = ''; $('status').className = 'status';
  document.title = BASE_TITLE;
};
$('btnResign').onclick = async () => {
  const seats = mySeats();
  if (!seats.length) return;
  const turn = snap.game.pos.turn;
  const seat = seats.includes(turn) ? turn : seats[0];
  if (await ask(`${SEAT_NAMES[seat]}の席で投了しますか？（チームの負けになります）`)) session.send({ t: 'resign', seat });
};
$('viewSelect').onchange = () => render();

// 対局中にうっかりタブを閉じない
// （ホストは同じタブで再読込すれば再開できるので、確認は参加者の対局中だけ）
window.addEventListener('beforeunload', (e) => {
  if (snap?.phase === 'playing' && session && !(session instanceof HostSession) && mySeats().length) { e.preventDefault(); e.returnValue = ''; }
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && sel) { sel = null; render(); }
});
document.addEventListener('visibilitychange', () => { if (!document.hidden) document.title = BASE_TITLE; });

// ---------- 状態 ----------
function mySeats() {
  if (!snap || !session) return [];
  const r = [];
  snap.seats.forEach((s, i) => { if (s.kind === 'human' && s.owner === session.clientId) r.push(i); });
  return r;
}
function viewSeat() {
  const v = $('viewSelect').value;
  if (v !== 'auto') return Number(v);
  const mine = mySeats();
  return mine.length ? mine[0] : 0;
}
function canAct() {
  if (!(snap && snap.phase === 'playing' && snap.game && !snap.game.over)) return false;
  if (pendingPly === snap.game.ply) return false;
  const t = snap.game.pos.turn;
  if (!mySeats().includes(t)) return false;
  // 「自分」で座った席だけ手で指す（自作AI・内蔵AIの席は AI が指す）
  return ctrlOf(snap.seats[t], t) === 'self';
}

let lastPly = -1;
let wasMyTurn = false;
function onSnapshot() {
  let p;
  try { p = snap.game ? Position.fromJSON(snap.game.pos) : Position.initial(); } catch (e) { console.warn('bad state', e); return; }
  pos = p;
  const ply = snap.game ? snap.game.ply : -1;
  const plyChanged = ply !== lastPly;
  if (plyChanged) {
    sel = null;
    if (lastPly >= 0 && ply > lastPly && snap.game?.lastMove) playClack();
    lastPly = ply;
  }
  if (pendingPly >= 0 && pendingPly !== ply) pendingPly = -1;
  legal = canAct() ? pos.legalMoves(pos.turn) : [];
  const myTurn = legal.length > 0;
  if (myTurn && !wasMyTurn && document.hidden) document.title = '● あなたの番 ― ' + BASE_TITLE;
  wasMyTurn = myTurn;
  render(plyChanged);
  driveMyAI();
  if (snap.phase === 'ended') maybeRecord();
}

// ---------- 盤 ----------
const boardEl = $('board');
const cells = [];
function buildBoard() {
  if (cells.length) return;
  for (let i = 0; i < 81; i++) {
    const d = el('div', 'cell');
    d.setAttribute('role', 'gridcell');
    d.addEventListener('click', () => onCellClick(Number(d.dataset.sq)));
    boardEl.appendChild(d);
    cells.push(d);
  }
}
const mapSq = (v, cx, cy) => { const [bx, by] = rot(v, cx - 4, cy - 4); return (by + 4) * 9 + (bx + 4); };

function pieceEl(owner, t, angle) {
  const p = el('div', 'piece t' + team(owner) + (t >= 6 ? ' promoted' : '') + (t === 7 ? ' small' : ''));
  if (angle) { p.style.transform = `rotate(${angle}deg)`; p.style.setProperty('--rot', `rotate(${angle}deg)`); }
  p.appendChild(el('span', '', PIECE_NAMES[t]));
  return p;
}

function targetsOf() {
  if (!sel) return [];
  return legal.filter((m) => (sel.from != null ? !isDrop(m) && mFrom(m) === sel.from : isDrop(m) && mDrop(m) === sel.drop));
}

function render(animate = false) {
  if (!session) return;
  const v = viewSeat();
  const b = pos.board;
  const tg = new Set(targetsOf().map(mTo));
  const last = snap?.game?.lastMove;
  const checked = new Set();
  if (snap?.phase === 'playing' || snap?.phase === 'ended') for (let p = 0; p < 4; p++) if (pos.inCheck(p)) checked.add(pos.kings[p]);
  boardEl.classList.toggle('can-act', legal.length > 0);

  for (let cy = 0; cy < 9; cy++) {
    for (let cx = 0; cx < 9; cx++) {
      const sq = mapSq(v, cx, cy);
      const c = cells[cy * 9 + cx];
      c.dataset.sq = sq;
      c.className = 'cell';
      if (last && (last.to === sq || last.from === sq)) c.classList.add('last');
      if (animate && last && last.to === sq) c.classList.add('moved');
      if (sel && sel.from === sq) c.classList.add('sel');
      if (tg.has(sq)) { c.classList.add('target'); if (b[sq]) c.classList.add('cap'); }
      if (checked.has(sq) && (b[sq] & 15) === KING) c.classList.add('check');
      c.replaceChildren();
      const pc = b[sq];
      if (pc) c.appendChild(pieceEl(pc >> 4, pc & 15, ANG[pc >> 4] - ANG[v]));
      c.title = `${sqFile(sq)}${KAN[((sq / 9) | 0) + 1]}`;
    }
  }
  // 座標ラベル
  const top = $('labelsTop'), right = $('labelsRight');
  top.replaceChildren(); right.replaceChildren();
  for (let i = 0; i < 9; i++) {
    const a = el('div'), r = el('div');
    const sqT = mapSq(v, i, 0), sqR = mapSq(v, 8, i);
    if (v % 2 === 0) { a.textContent = sqFile(sqT); r.textContent = KAN[((sqR / 9) | 0) + 1]; }
    else { a.textContent = KAN[((sqT / 9) | 0) + 1]; r.textContent = sqFile(sqR); }
    top.appendChild(a); right.appendChild(r);
  }
  renderHands(v);
  renderSide();
  renderOverlay();
  renderClocks();
}

/** 座っている人の表示（色・アイコン付きの名前。AI に任せた席は「○○の自作AI」など） */
function occupantNodes(s, seat, aiLabel = '内蔵AI', size = 's') {
  if (!s) return [];
  if (s.kind === 'ai') return [aiLabel];
  if (s.kind === 'open') return ['空席'];
  if (s.kind === 'none') return ['なし'];
  const nodes = [nameEl(s, size)];
  const c = ctrlOf(s, seat);
  if (c !== 'self') nodes.push('の' + CTRL_LABEL[c]);
  return nodes;
}

function renderHands(v) {
  const turn = snap?.phase === 'playing' ? pos.turn : -1;
  const act = legal.length > 0;
  for (let seat = 0; seat < 4; seat++) {
    const k = (seat - v + 4) % 4;
    const slot = $('slot-' + SLOT[k]);
    const h = el('div', 'hand' + (k % 2 === 1 ? ' vertical' : '') + (seat === turn ? ' active' : ''));
    const s = snap?.seats[seat];
    const who = el('div', 'who');
    const nm = el('b', '', SEAT_NAMES[seat]);
    who.append(nm, el('i', 'team-chip t' + team(seat)), document.createTextNode(TEAM_NAMES[team(seat)]));
    const occ = el('span', 'occ');
    if (s && s.kind === 'human' && s.online !== null) occ.appendChild(el('i', `dot ${s.online ? 'on' : 'off'}`));
    occ.append(...occupantNodes(s, seat), s && s.owner === session.clientId ? '（あなた）' : '');
    occ.title = occ.textContent;
    who.appendChild(occ);
    h.appendChild(who);
    const isOut = pos.isOut(seat);
    if (isOut) { h.classList.add('out'); who.appendChild(el('span', 'out-tag', s?.kind === 'none' ? '不在' : '脱落')); }
    const clock = el('div', 'clock'); clock.id = 'clock' + seat;
    h.appendChild(clock);
    const pieces = el('div', 'pieces');
    for (const t of HAND_TYPES) {
      const n = pos.hands[seat * 5 + t];
      if (!n) continue;
      const mine = act && seat === pos.turn;
      const hp = el('div', 'hpiece' + (mine ? ' can' : '') + (sel && sel.drop === t && seat === pos.turn ? ' sel' : ''));
      hp.title = `${PIECE_NAMES[t]} ×${n}`;
      hp.appendChild(pieceEl(seat, t, 0));
      if (n > 1) hp.appendChild(el('span', 'cnt', String(n)));
      hp.addEventListener('click', () => onHandClick(seat, t));
      pieces.appendChild(hp);
    }
    h.appendChild(pieces);
    slot.replaceChildren(h);
  }
}

function renderSide() {
  const g = snap?.game;
  const ti = $('turnInfo');
  const banner = $('turnBanner');
  banner.className = 'turn-banner';
  ti.replaceChildren();
  let bannerText = '';
  if (!snap) ti.textContent = '接続しています…';
  else if (snap.phase === 'lobby') {
    ti.append('対局開始待ち');
    ti.appendChild(el('span', 'sub', session.isHost ? '座席を決めて「対局開始」を押してください' : '空席に座って、ホストの開始を待ってください'));
  } else if (snap.phase === 'ended' && g?.result) {
    ti.append(`${TEAM_NAMES[g.result.winnerTeam]}チームの勝ち`);
    ti.appendChild(el('span', 'sub', g.result.reason));
  } else if (g) {
    const t = pos.turn;
    const s = snap.seats[t];
    ti.append(`${SEAT_NAMES[t]}の手番`);
    let sub = `${TEAM_NAMES[team(t)]}・${ROLE(t)}`;
    if (canAct()) { sub += ' ― あなたの番です'; bannerText = sel ? '移動先を選んでください' + (matchMedia('(hover: hover)').matches ? '（Esc で取り消し）' : '') : 'あなたの番です。動かす駒を選んでください'; banner.classList.add('mine'); }
    else if (pendingPly === g.ply) bannerText = '送信中…';
    else if (s.kind === 'ai' || (s.kind === 'human' && ctrlOf(s, t) !== 'self')) { sub += ' ― AI 思考中…'; bannerText = `${SEAT_NAMES[t]}のAIが考えています`; }
    else bannerText = [nameEl({ ...s, name: s.name || SEAT_NAMES[t] }, 's'), 'さんの手番です'];
    ti.appendChild(el('span', 'sub', sub));
  }
  if (Array.isArray(bannerText)) banner.replaceChildren(...bannerText); else banner.textContent = bannerText;
  // ロビーでは盤のすぐ下に開始ボタン（サイドパネルまでスクロールしなくて済むように）
  if (snap && snap.phase === 'lobby' && session.isHost) {
    const open = snap.seats.filter((s) => s.kind === 'open').length;
    const noTeam = [0, 1].some((tm) => snap.seats[tm].kind === 'none' && snap.seats[tm + 2].kind === 'none');
    if (open) banner.textContent = `空席が${open}つあります。参加者を待つか、座席を内蔵AIか「なし」にしてください`;
    else if (noTeam) banner.textContent = 'どちらのチームにも1人以上必要です';
    else {
      const st = el('button', 'primary', '対局開始');
      st.onclick = () => session.send({ t: 'start' });
      banner.replaceChildren(st);
    }
  }
  const sc = $('scores');
  sc.replaceChildren();
  for (const tm of [0, 1]) {
    const sp = el('span');
    sp.append(el('i', 'team-chip t' + tm), `${TEAM_NAMES[tm]} `, el('b', '', String(pos.teamScore(tm))), '点');
    sc.appendChild(sp);
  }

  // 座席
  const seatsEl = $('seats');
  seatsEl.replaceChildren();
  const lobby = snap && snap.phase !== 'playing';
  for (let i = 0; i < 4; i++) {
    const s = snap?.seats[i];
    const row = el('div', 'seat' + (snap?.phase === 'playing' && pos.turn === i ? ' turn' : ''));
    const nm = el('div', 'sname', SEAT_NAMES[i]);
    const small = el('small');
    small.append(el('i', 'team-chip t' + team(i)), `${TEAM_NAMES[team(i)]}・${ROLE(i)}`);
    nm.appendChild(small);
    row.appendChild(nm);
    const mid = el('div', 'occ');
    if (s) {
      if (s.kind === 'human' && s.online !== null) mid.appendChild(el('i', `dot ${s.online ? 'on' : 'off'}`));
      mid.append(...occupantNodes(s, i, '内蔵AI（ホストが実行）', 'm'));
      if (s.owner === session.clientId) mid.appendChild(el('span', 'you', 'あなた'));
      mid.title = mid.textContent;
    }
    row.appendChild(mid);
    const ctl = el('div');
    if (s && lobby) {
      if (session.isHost) {
        const selEl = el('select');
        selEl.setAttribute('aria-label', `${SEAT_NAMES[i]}の席`);
        // どの方角でも「自分」「自作AI」「内蔵AI」を選べる。内蔵AI はホストのブラウザで動かす
        const opts = [['open', '空席'], ['self', '自分'], ['http', '自作AI'], ['builtin', '内蔵AI'], ['none', 'なし（不在）']];
        if (s.kind === 'human' && s.owner !== session.clientId) opts.push(['other', (cleanIcon(s.icon) ? cleanIcon(s.icon) + ' ' : '') + s.name]);
        for (const [val, label] of opts) { const o = el('option', '', label); o.value = val; selEl.appendChild(o); }
        selEl.value = s.kind === 'human' ? (s.owner === session.clientId ? ctrlOf(s, i) : 'other') : s.kind === 'ai' ? 'builtin' : s.kind;
        selEl.onchange = () => {
          const val = selEl.value;
          if (val === 'open' || val === 'none') session.send({ t: 'setSeat', seat: i, kind: val });
          else if (val === 'builtin' && snap.allowAI) session.send({ t: 'setSeat', seat: i, kind: 'ai' });
          else if (val !== 'other') { rememberCtrl(i, val); session.send({ t: 'setSeat', seat: i, kind: 'human', owner: session.clientId, name: playerName(), ...playerProfile(), ctrl: val }); }
        };
        ctl.appendChild(selEl);
      } else if (s.kind === 'open' || s.owner === session.clientId) {
        // 参加者: 指し方を選んで座る／座ったあとも変えられる
        const mine = s.owner === session.clientId;
        const selEl = el('select');
        selEl.setAttribute('aria-label', `${SEAT_NAMES[i]}の席の指し方`);
        for (const c of ['self', 'http', 'builtin']) { const o = el('option', '', mine ? CTRL_LABEL[c] : `${CTRL_LABEL[c]}で`); o.value = c; selEl.appendChild(o); }
        selEl.value = mine ? ctrlOf(s, i) : defaultCtrl(i);
        const box = el('div', 'seat-ctl');
        if (mine) {
          selEl.onchange = () => sitAs(i, selEl.value);
          const bt = el('button', 'small ghost', '立つ');
          bt.onclick = () => session.send({ t: 'leave', seat: i });
          box.append(selEl, bt);
        } else {
          selEl.onchange = () => rememberCtrl(i, selEl.value);
          const bt = el('button', 'small primary', '座る');
          bt.onclick = () => sitAs(i, selEl.value);
          box.append(selEl, bt);
        }
        ctl.appendChild(box);
      }
    }
    row.appendChild(ctl);
    seatsEl.appendChild(row);
  }

  renderPeople();

  // ロビー操作
  const lc = $('lobbyCtl');
  lc.replaceChildren();
  if (snap && lobby) {
    if (session.isHost) {
      const c = snap.config;
      const timed = el('label');
      const cb = el('input'); cb.type = 'checkbox'; cb.checked = !!c.timed;
      cb.onchange = (e) => session.send({ t: 'config', config: { timed: e.target.checked } });
      timed.append(cb, '持ち時間あり（大会ルール）');
      const mode = el('label', '', 'モード');
      const ms = el('select');
      for (const [v, t] of Object.entries(MODE_LABEL)) { const o = el('option', '', t); o.value = v; ms.appendChild(o); }
      ms.value = MODE_LABEL[c.mode] ? c.mode : 'normal';
      ms.onchange = () => session.send({ t: 'config', config: { mode: ms.value } });
      mode.appendChild(ms);
      lc.append(mode, timed);
      if (c.mode === 'survival') lc.appendChild(el('div', 'note', '詰んだ人は駒が盤から消えて脱落し、残りで続けます。ペアが2人とも脱落したチームの負け。25分の点数判定はありません。'));
      if (snap.allowAI && snap.seats.some((s) => s.kind === 'ai')) {
        const ai = el('label', '', '内蔵AIの思考時間');
        const s = el('select');
        for (const [v, t] of [[500, '0.5秒'], [1500, '1.5秒'], [3000, '3秒'], [6000, '6秒'], [9000, '9秒']]) { const o = el('option', '', t); o.value = String(v); s.appendChild(o); }
        s.value = String(c.aiThinkMs);
        s.onchange = () => session.send({ t: 'config', config: { aiThinkMs: Number(s.value) } });
        ai.appendChild(s);
        lc.appendChild(ai);
      }
      const row = el('div', 'row gap start-row');
      const openSeats = snap.seats.filter((s) => s.kind === 'open').length;
      if (snap.phase === 'ended') {
        const again = el('button', 'primary', '同じ席で再戦');
        again.onclick = () => { session.send({ t: 'reset' }); session.send({ t: 'start' }); };
        const back = el('button', '', '席を変える');
        back.onclick = () => session.send({ t: 'reset' });
        row.append(again, back);
      } else {
        const noTeam = [0, 1].some((tm) => snap.seats[tm].kind === 'none' && snap.seats[tm + 2].kind === 'none');
        const st = el('button', 'primary', openSeats ? `空席が${openSeats}つあります` : noTeam ? '各チーム1人以上必要' : '対局開始');
        st.disabled = openSeats > 0 || noTeam;
        st.onclick = () => session.send({ t: 'start' });
        row.append(st);
      }
      lc.appendChild(row);
      if (session instanceof HostSession && session.online) {
        lc.appendChild(el('div', 'note', openSeats
          ? '相手にルームコードか招待リンクを送ってください。参加者は空席に「座る」ことができます。空席を内蔵AIにするか、「なし」にして2〜3人で始めることもできます。'
          : '参加者が揃いました。'));
      }
    } else {
      lc.appendChild(el('div', 'note', `モード: ${MODE_LABEL[snap.config.mode] || MODE_LABEL.normal}`));
      lc.appendChild(el('div', 'note', snap.phase === 'ended' ? 'ホストが再戦を準備しています' : '空席に座って、ホストの開始を待ってください'));
    }
  }

  // 棋譜
  const log = $('log');
  const items = g?.log || [];
  if (log.childElementCount !== items.length || !items.length) {
    log.replaceChildren();
    let n = 0;
    for (const t of items) {
      const li = el('li', '', t);
      if (/パス|終局/.test(t)) li.className = 'sys'; else n++;
      li.value = n;
      log.appendChild(li);
    }
    log.scrollTop = log.scrollHeight;
  }
  $('btnResign').hidden = !(snap?.phase === 'playing' && mySeats().length);
  // 対局中は自分のAI設定を変更できない
  const locked = snap?.phase === 'playing' && myAiSeats().length > 0;
  for (const id of ['aiThink', 'aiUrl', 'aiTest']) $(id).disabled = locked;
}

/** 参加者（観戦者を含む）の一覧 */
function renderPeople() {
  const list = Array.isArray(snap?.clients) ? snap.clients.filter((c) => c && typeof c === 'object') : [];
  // ローカル対局（自分ひとり）では出さない
  $('peoplePanel').hidden = !snap || (list.length <= 1 && !(session instanceof HttpSession) && !(session?.online));
  const ul = $('people');
  ul.replaceChildren();
  let online = 0;
  for (const c of list) {
    if (c.online) online++;
    const seats = snap.seats.map((s, i) => (s.kind === 'human' && s.owner === c.id ? i : -1)).filter((i) => i >= 0);
    const li = el('li', c.online ? '' : 'offline');
    li.appendChild(el('i', `dot ${c.online ? 'on' : 'off'}`));
    li.appendChild(nameEl({ ...c, name: c.name || 'ゲスト' }, 'm'));
    const rt = verifiedRating(c);
    if (rt) { const b = el('span', 'rating', 'R' + Math.round(rt.r)); b.title = `レーティング ${Math.round(rt.r)}（${rt.w}勝${rt.g - rt.w}敗・本人確認済み）`; li.appendChild(b); }
    if (c.id === session.clientId) li.appendChild(el('span', 'you', 'あなた'));
    li.appendChild(el('span', 'role', seats.length ? seats.map((i) => SEAT_NAMES[i]).join('・') : '観戦'));
    ul.appendChild(li);
  }
  $('peopleCount').textContent = list.length ? `${online}/${list.length}人` : '';
}

function renderOverlay() {
  const ov = $('overlay');
  const g = snap?.game;
  if (snap?.phase === 'ended' && g?.result) {
    if (ov.dataset.ply === String(g.ply)) return;
    ov.dataset.ply = String(g.ply);
    const r = g.result;
    const mine = mySeats();
    const myTeam = mine.length ? team(mine[0]) : -1;
    const card = el('div', 'result-card' + (myTeam === r.winnerTeam ? ' win' : ''));
    if (myTeam >= 0) card.appendChild(el('p', 'verdict', myTeam === r.winnerTeam ? '勝ち' : '負け'));
    card.appendChild(el('p', 'winner', `${TEAM_NAMES[r.winnerTeam]}チームの勝ち`));
    card.appendChild(el('p', 'reason', r.reason));
    card.appendChild(el('p', 'reason', `点数 ${TEAM_NAMES[0]} ${r.scores?.[0] ?? '-'} ／ ${TEAM_NAMES[1]} ${r.scores?.[1] ?? '-'}`));
    const row = el('div', 'row gap');
    const close = el('button', 'small', '盤面を見る');
    close.onclick = () => { ov.hidden = true; };
    row.appendChild(close);
    if (session?.isHost) {
      const again = el('button', 'small primary', '同じ席で再戦');
      again.onclick = () => { session.send({ t: 'reset' }); session.send({ t: 'start' }); };
      row.appendChild(again);
    }
    card.appendChild(row);
    ov.replaceChildren(card);
    ov.hidden = false;
  } else { ov.hidden = true; ov.dataset.ply = ''; }
}

function renderAiInfo() {
  // 大会ルール: 人間がAIの評価を参考にしないよう、評価値は表示しない
  $('aiInfo').textContent = Object.entries(aiInfo).map(([s, i]) => {
    const who = `${SEAT_NAMES[s]}AI`;
    if (i.thinking) return `${who}: 思考中…`;
    if (i.error) return `${who}: ${i.error}`;
    if (i.engine === 'http') return `${who}: 応答 ${(i.ms / 1000).toFixed(1)}秒`;
    return `${who}: 深さ${i.depth ?? '-'} ${(i.ms / 1000).toFixed(1)}秒`;
  }).join(' / ');
}

// ---------- 自分のAI 設定パネル ----------
function setupAiPanel() {
  const think = $('aiThink'), url = $('aiUrl');
  think.value = String(aiCfg.thinkMs); url.value = aiCfg.url;
  const sync = () => { $('aiSummary').textContent = `内蔵AI ${aiCfg.thinkMs / 1000}秒`; };
  sync();
  if (aiCfg.ctrlA === 'http' || aiCfg.ctrlH === 'http') $('aiPanel').open = true;
  const changed = () => {
    aiCfg.thinkMs = Number(think.value); aiCfg.url = url.value.trim();
    saveAiCfg(); sync();
    if (snap) onSnapshot(); else render();
  };
  think.onchange = changed; url.onchange = changed;
  $('aiTest').onclick = async () => {
    const res = $('aiTestResult');
    res.textContent = '問い合わせ中…';
    const g = { pos: Position.initial().toJSON(), ply: 0 };
    g.pos.turn = 2;
    const t0 = Date.now();
    const r = await callHttpAI(url.value.trim(), buildRequest(g, 2, 9000), 10000);
    res.textContent = r.move !== null ? `OK：指し手を受信（${Date.now() - t0}ms）` : `NG：${r.error || 'パスが返りました'}`;
  };
}
setupAiPanel();

const fmt = (ms) => {
  ms = Math.max(0, ms);
  const s = Math.ceil(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};
function renderClocks() {
  if (!snap || !session) return;
  const ck = snap.clock, c = snap.config;
  const now = Date.now() - offset;
  for (let seat = 0; seat < 4; seat++) {
    const ce = $('clock' + seat);
    if (!ce) continue;
    ce.classList.remove('low');
    if (!c.timed) { ce.textContent = ''; continue; }
    const active = snap.phase === 'playing' && ck && pos.turn === seat;
    if (seat < 2) {
      let bank = ck ? ck.bank[seat] : c.humanBankMs;
      if (active) bank -= now - ck.turnStart;
      if (bank > 0) { ce.textContent = fmt(bank); if (active && bank < 60000) ce.classList.add('low'); }
      else {
        const rem = active ? ck.deadline - now : c.humanByoMs;
        ce.textContent = '秒読み ' + Math.max(0, rem / 1000).toFixed(1);
        ce.classList.add('low');
      }
    } else if (active) {
      const rem = ck.deadline - now;
      ce.textContent = Math.max(0, rem / 1000).toFixed(1) + '秒';
      if (rem < 3000) ce.classList.add('low');
    } else ce.textContent = '1手' + c.aiMoveMs / 1000 + '秒';
  }
  const gc = $('gameClock');
  const survival = snap.game ? !!snap.game.survival : c.mode === 'survival';
  if (c.timed && ck?.gameDeadline && snap.phase === 'playing') gc.textContent = '残り ' + fmt(ck.gameDeadline - now);
  else if (survival) gc.textContent = 'サバイバル・最後の1チームまで';
  else gc.textContent = c.timed ? '25分で点数判定' : '持ち時間なし';
}
setInterval(renderClocks, 200);

// ---------- 操作 ----------
function onCellClick(sq) {
  if (!canAct()) return;
  const tgs = targetsOf().filter((m) => mTo(m) === sq);
  if (tgs.length) { doMove(tgs); return; }
  const c = pos.board[sq];
  if (c && (c >> 4) === pos.turn && !(sel && sel.from === sq)) {
    sel = { from: sq };
    if (!targetsOf().length) toast('その駒は動かせません');
  } else sel = null;
  render();
}
function onHandClick(seat, t) {
  if (!canAct() || seat !== pos.turn) return;
  sel = sel && sel.drop === t ? null : { drop: t };
  render();
}
async function doMove(cands) {
  let m = cands[0];
  const ply = snap.game.ply;
  if (cands.length > 1) {
    const promo = await askPromote();
    if (promo === null || !snap?.game || snap.game.ply !== ply) return;
    m = cands.find((x) => !!mPromo(x) === promo) ?? cands[0];
  }
  const turn = pos.turn;
  sel = null;
  pendingPly = ply;   // 反映されるまで二重送信しない
  legal = [];
  render();
  session.send({ t: 'move', seat: turn, move: m, ply });
  // 応答が来ないまま固まらないように
  setTimeout(() => { if (pendingPly === ply && snap?.game?.ply === ply) { pendingPly = -1; onSnapshot(); } }, 6000);
}
function askPromote() {
  const d = $('promoDialog');
  return new Promise((resolve) => {
    let done = false;
    const fin = (v) => { if (done) return; done = true; if (d.open) d.close(); resolve(v); };
    $('promoYes').onclick = () => fin(true);
    $('promoNo').onclick = () => fin(false);
    d.onclose = () => fin(null);
    d.showModal();
    $('promoYes').focus();
  });
}
function ask(text) {
  const d = $('confirmDialog');
  $('confirmText').textContent = text;
  return new Promise((resolve) => {
    let done = false;
    const fin = (v) => { if (done) return; done = true; if (d.open) d.close(); resolve(v); };
    $('confirmYes').onclick = () => fin(true);
    $('confirmNo').onclick = () => fin(false);
    d.onclose = () => fin(false);
    d.showModal();
    $('confirmNo').focus();
  });
}

// ---------- 駒音（WebAudio で短い木の音） ----------
let soundOn = localStorage.getItem('sound') !== 'off';
let actx = null;
const btnSound = $('btnSound');
const syncSound = () => { btnSound.textContent = soundOn ? '音 オン' : '音 オフ'; btnSound.setAttribute('aria-pressed', String(soundOn)); };
syncSound();
btnSound.onclick = () => { soundOn = !soundOn; localStorage.setItem('sound', soundOn ? 'on' : 'off'); syncSound(); if (soundOn) playClack(); };
function playClack() {
  if (!soundOn) return;
  try {
    actx ||= new (window.AudioContext || window.webkitAudioContext)();
    if (actx.state === 'suspended') actx.resume();
    const t = actx.currentTime;
    const len = Math.floor(actx.sampleRate * 0.06);
    const buf = actx.createBuffer(1, len, actx.sampleRate);
    const d = buf.getChannelData(0);
    for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, 4);
    const src = actx.createBufferSource(); src.buffer = buf;
    const bp = actx.createBiquadFilter(); bp.type = 'bandpass'; bp.frequency.value = 1700; bp.Q.value = 2.5;
    const g = actx.createGain(); g.gain.setValueAtTime(0.5, t); g.gain.exponentialRampToValueAtTime(0.001, t + 0.08);
    src.connect(bp).connect(g).connect(actx.destination);
    src.start(t);
  } catch { /* 音が出せない環境は無視 */ }
}

let toastTimer = null;
function toast(t) {
  const te = $('toast');
  te.textContent = t; te.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { te.hidden = true; }, 3200);
}

boot();
