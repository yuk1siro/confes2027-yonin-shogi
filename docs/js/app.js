// UI
import {
  Position, SEAT_NAMES, TEAM_NAMES, PIECE_NAMES, HAND_TYPES, rot, team,
  mFrom, mTo, mPromo, mDrop, isDrop, sqFile, KING,
} from './engine.js';
import { HostSession, GuestSession, HttpSession } from './net.js?v=4';
import { AutoPlayer, buildRequest, callHttpAI } from './player-ai.js';

const $ = (id) => document.getElementById(id);
const ANG = [0, 90, 180, 270];
const KAN = ['', '一', '二', '三', '四', '五', '六', '七', '八', '九'];
const ROLE = (s) => (s < 2 ? '人間' : 'アルゴリズム');
const SLOT = ['bottom', 'left', 'top', 'right'];

let session = null;
let snap = null;
let offset = 0;
let pos = Position.initial();
let sel = null;
let legal = [];
let aiInfo = {};
let roomCode = null;

// ---------- 自分のAI設定（北・東の席に座ったときに使う） ----------
const aiCfg = Object.assign({ type: 'builtin', thinkMs: 3000, url: 'http://localhost:8787/move' }, JSON.parse(localStorage.getItem('aiCfg') || '{}'));
const saveAiCfg = () => localStorage.setItem('aiCfg', JSON.stringify(aiCfg));
const ENGINE_LABEL = { builtin: '内蔵ソルバー', http: '自作AI', manual: '手動' };
let myAuto = null;
function myEngines() {
  const m = new Map();
  if (aiCfg.type === 'manual') return m;
  for (const seat of mySeats()) if (seat >= 2) m.set(seat, aiCfg.type === 'http' ? { type: 'http', url: aiCfg.url } : { type: 'builtin', thinkMs: aiCfg.thinkMs });
  return m;
}
function driveMyAI() {
  if (!session || !snap) return;
  if (!myAuto) myAuto = new AutoPlayer((msg) => session.send(msg), (info) => { aiInfo[info.seat] = info; renderAiInfo(); });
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

const handlers = {
  onState(s, off) { snap = s; offset = off; onSnapshot(); },
  onStatus(text, kind, code) {
    const el = $('status');
    el.textContent = text; el.className = 'status ' + (kind || '');
    if (code) setRoomCode(code);
  },
  onError(t) { toast(t); },
  onAiInfo(i) { aiInfo[i.seat] = i; renderAiInfo(); },
};

$('btnHost').onclick = () => enterRoom(new HostSession(handlers, { online: true, name: playerName() }));
$('btnLocal').onclick = () => enterRoom(new HostSession(handlers, { online: false, name: playerName() }));
$('btnJoin').onclick = () => {
  const code = $('codeInput').value.trim().toUpperCase();
  if (!/^[A-Z0-9]{5}$/.test(code)) { toast('5文字のルームコードを入力してください'); return; }
  enterRoom(new GuestSession(handlers, { code, name: playerName() }));
};
$('codeInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('btnJoin').click(); });
$('btnLan').onclick = () => enterRoom(new HttpSession(handlers, { base: '', name: playerName() }));

// GitHub Pages 以外（LAN サーバ）から配信されているか確認
if (!location.hostname.endsWith('github.io') && location.protocol.startsWith('http')) {
  fetch('api/state', { cache: 'no-store' }).then((r) => r.ok && r.json()).then((j) => { if (j && j.seats) $('lanCard').hidden = false; }).catch(() => {});
}

const params = new URLSearchParams(location.search);
if (params.get('room')) {
  $('codeInput').value = params.get('room').toUpperCase();
  setTimeout(() => $('btnJoin').click(), 50);
}

function enterRoom(s) {
  session?.close();
  session = s;
  myAuto?.close(); myAuto = null;
  snap = null; sel = null; aiInfo = {}; roomCode = null;
  $('roomCodeBox').hidden = true;
  $('home').hidden = true;
  $('room').hidden = false;
  buildBoard();
  render();
}

function setRoomCode(code) {
  roomCode = code;
  $('roomCode').textContent = code;
  $('roomCodeBox').hidden = false;
  const url = new URL(location.href); url.search = '?room=' + code;
  history.replaceState(null, '', url);
}

$('btnCopy').onclick = async () => {
  const url = location.origin + location.pathname + '?room=' + roomCode;
  try { await navigator.clipboard.writeText(url); toast('招待リンクをコピーしました'); } catch { prompt('このリンクを送ってください', url); }
};
$('btnLeave').onclick = () => {
  if (snap?.phase === 'playing' && !confirm('対局を離れますか？' + (session.isHost && !(session instanceof HttpSession) ? '（ホストが離れるとルームは閉じます）' : ''))) return;
  session?.close(); session = null; snap = null;
  myAuto?.close(); myAuto = null;
  const url = new URL(location.href); url.search = ''; history.replaceState(null, '', url);
  $('room').hidden = true; $('home').hidden = false;
  $('status').textContent = ''; $('status').className = 'status';
};
$('btnResign').onclick = () => {
  const seats = mySeats();
  if (!seats.length) return;
  const turn = snap.game.pos.turn;
  const seat = seats.includes(turn) ? turn : seats[0];
  if (confirm(`${SEAT_NAMES[seat]}の席で投了しますか？（チームの負けになります）`)) session.send({ t: 'resign', seat });
};
$('viewSelect').onchange = () => render();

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
  const t = snap.game.pos.turn;
  if (!mySeats().includes(t)) return false;
  // アルゴリズム席は AI が指す（「手動」設定のときだけ練習用に手で指せる）
  return t < 2 || aiCfg.type === 'manual';
}

let lastPly = -1;
function onSnapshot() {
  pos = snap.game ? Position.fromJSON(snap.game.pos) : Position.initial();
  const ply = snap.game ? snap.game.ply : -1;
  if (ply !== lastPly) { sel = null; lastPly = ply; }
  legal = canAct() ? pos.legalMoves(pos.turn) : [];
  render();
  driveMyAI();
}

// ---------- 盤 ----------
const boardEl = $('board');
const cells = [];
function buildBoard() {
  if (cells.length) return;
  for (let i = 0; i < 81; i++) {
    const d = document.createElement('div');
    d.className = 'cell';
    d.addEventListener('click', () => onCellClick(Number(d.dataset.sq)));
    boardEl.appendChild(d);
    cells.push(d);
  }
}
const mapSq = (v, cx, cy) => { const [bx, by] = rot(v, cx - 4, cy - 4); return (by + 4) * 9 + (bx + 4); };

function pieceEl(owner, t, angle) {
  const p = document.createElement('div');
  p.className = 'piece t' + team(owner) + (t >= 6 ? ' promoted' : '') + (t === 7 ? ' small' : '');
  if (angle) p.style.transform = `rotate(${angle}deg)`;
  const s = document.createElement('span');
  s.textContent = PIECE_NAMES[t];
  p.appendChild(s);
  return p;
}

function targetsOf() {
  if (!sel) return [];
  return legal.filter((m) => (sel.from != null ? !isDrop(m) && mFrom(m) === sel.from : isDrop(m) && mDrop(m) === sel.drop));
}

function render() {
  if (!session) return;
  const v = viewSeat();
  const b = pos.board;
  const tg = new Set(targetsOf().map(mTo));
  const last = snap?.game?.lastMove;
  const checked = new Set();
  if (snap?.phase === 'playing' || snap?.phase === 'ended') for (let p = 0; p < 4; p++) if (pos.inCheck(p)) checked.add(pos.kings[p]);

  for (let cy = 0; cy < 9; cy++) {
    for (let cx = 0; cx < 9; cx++) {
      const sq = mapSq(v, cx, cy);
      const el = cells[cy * 9 + cx];
      el.dataset.sq = sq;
      el.className = 'cell';
      if (last && (last.to === sq || last.from === sq)) el.classList.add('last');
      if (sel && sel.from === sq) el.classList.add('sel');
      if (tg.has(sq)) { el.classList.add('target'); if (b[sq]) el.classList.add('cap'); }
      if (checked.has(sq) && (b[sq] & 15) === KING) el.classList.add('check');
      el.replaceChildren();
      const c = b[sq];
      if (c) el.appendChild(pieceEl(c >> 4, c & 15, ANG[c >> 4] - ANG[v]));
      el.title = `${sqFile(sq)}${KAN[((sq / 9) | 0) + 1]}`;
    }
  }
  // 座標ラベル
  const top = $('labelsTop'), right = $('labelsRight');
  top.replaceChildren(); right.replaceChildren();
  for (let i = 0; i < 9; i++) {
    const a = document.createElement('div'), r = document.createElement('div');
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

function renderHands(v) {
  const turn = snap?.phase === 'playing' ? pos.turn : -1;
  for (let seat = 0; seat < 4; seat++) {
    const k = (seat - v + 4) % 4;
    const slot = $('slot-' + SLOT[k]);
    const h = document.createElement('div');
    h.className = 'hand' + (k % 2 === 1 ? ' vertical' : '') + (seat === turn ? ' active' : '');
    const s = snap?.seats[seat];
    const who = document.createElement('div');
    who.className = 'who';
    const occupant = !s ? '' : s.kind === 'ai' ? 'AI' : s.kind === 'open' ? '空席' : s.name;
    who.innerHTML = `<b>${SEAT_NAMES[seat]}</b>${TEAM_NAMES[team(seat)]}・${ROLE(seat)}<br>`;
    const occ = document.createElement('span');
    if (s && s.kind === 'human' && s.online !== null) occ.innerHTML = `<i class="dot ${s.online ? 'on' : 'off'}"></i>`;
    occ.append(occupant + (s && s.owner === session.clientId ? '（あなた）' : ''));
    who.appendChild(occ);
    h.appendChild(who);
    const clock = document.createElement('div');
    clock.className = 'clock'; clock.id = 'clock' + seat;
    h.appendChild(clock);
    const pieces = document.createElement('div');
    pieces.className = 'pieces';
    for (const t of HAND_TYPES) {
      const n = pos.hands[seat * 5 + t];
      if (!n) continue;
      const hp = document.createElement('div');
      hp.className = 'hpiece' + (sel && sel.drop === t && seat === pos.turn ? ' sel' : '');
      hp.appendChild(pieceEl(seat, t, 0));
      if (n > 1) { const c = document.createElement('span'); c.className = 'cnt'; c.textContent = n; hp.appendChild(c); }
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
  if (!snap) ti.textContent = '接続中…';
  else if (snap.phase === 'lobby') ti.textContent = '対局開始待ち';
  else if (snap.phase === 'ended' && g?.result) ti.textContent = `${TEAM_NAMES[g.result.winnerTeam]}チームの勝ち（${g.result.reason}）`;
  else if (g) {
    const t = pos.turn;
    ti.textContent = `${SEAT_NAMES[t]}（${TEAM_NAMES[team(t)]}・${ROLE(t)}）の手番` + (canAct() ? ' ― あなたの番です' : (snap.seats[t].kind === 'ai' || (t >= 2 && snap.seats[t].kind === 'human')) ? ' ― AI 思考中…' : '');
  }
  $('scores').innerHTML = `<span>先手(南北) <b>${pos.teamScore(0)}</b>点</span><span>後手(西東) <b>${pos.teamScore(1)}</b>点</span>`;

  // 座席
  const seatsEl = $('seats');
  seatsEl.replaceChildren();
  const lobby = snap && snap.phase !== 'playing';
  for (let i = 0; i < 4; i++) {
    const s = snap?.seats[i];
    const row = document.createElement('div');
    row.className = 'seat' + (snap?.phase === 'playing' && pos.turn === i ? ' turn' : '');
    row.innerHTML = `<div class="sname">${SEAT_NAMES[i]}<small>${TEAM_NAMES[team(i)]}・${ROLE(i)}</small></div>`;
    const mid = document.createElement('div');
    if (s) {
      if (s.kind === 'human') mid.innerHTML = (s.online !== null ? `<i class="dot ${s.online ? 'on' : 'off'}"></i>` : '');
      mid.append(s.kind === 'ai' ? '内蔵AI（ホストが実行）' : s.kind === 'open' ? '空席' : (i >= 2 ? `${s.name}のAI` + (s.engine ? `（${s.engine}）` : '') : s.name) + (s.owner === session.clientId ? '（あなた）' : ''));
    }
    row.appendChild(mid);
    const ctl = document.createElement('div');
    if (s && lobby) {
      if (session.isHost) {
        const selEl = document.createElement('select');
        const opts = [['open', '空席'], ['me', i >= 2 ? '自分のAI' : '自分']];
        if (snap.allowAI) opts.push(['ai', '内蔵AI（ホスト）']);
        if (s.kind === 'human' && s.owner !== session.clientId) opts.push(['other', s.name]);
        for (const [val, label] of opts) { const o = document.createElement('option'); o.value = val; o.textContent = label; selEl.appendChild(o); }
        selEl.value = s.kind === 'human' ? (s.owner === session.clientId ? 'me' : 'other') : s.kind;
        selEl.onchange = () => {
          const val = selEl.value;
          if (val === 'me') session.send({ t: 'setSeat', seat: i, kind: 'human', owner: session.clientId, name: playerName(), engine: i >= 2 ? ENGINE_LABEL[aiCfg.type] : '' });
          else if (val === 'ai' || val === 'open') session.send({ t: 'setSeat', seat: i, kind: val });
        };
        ctl.appendChild(selEl);
      } else if (s.kind === 'open') {
        const bt = document.createElement('button'); bt.className = 'small primary'; bt.textContent = i >= 2 ? '自分のAIで座る' : '座る';
        bt.onclick = () => session.send({ t: 'sit', seat: i, name: playerName(), engine: i >= 2 ? ENGINE_LABEL[aiCfg.type] : '' });
        ctl.appendChild(bt);
      } else if (s.owner === session.clientId) {
        const bt = document.createElement('button'); bt.className = 'small'; bt.textContent = '立つ';
        bt.onclick = () => session.send({ t: 'leave', seat: i });
        ctl.appendChild(bt);
      }
    }
    row.appendChild(ctl);
    seatsEl.appendChild(row);
  }

  // ロビー操作
  const lc = $('lobbyCtl');
  lc.replaceChildren();
  if (snap && lobby) {
    if (session.isHost) {
      const c = snap.config;
      const timed = document.createElement('label');
      timed.innerHTML = `<input type="checkbox" ${c.timed ? 'checked' : ''}> 持ち時間あり（人間10分+5秒 / AI 1手10秒 / 25分で点数判定）`;
      timed.querySelector('input').onchange = (e) => session.send({ t: 'config', config: { timed: e.target.checked } });
      lc.appendChild(timed);
      if (snap.allowAI) {
        const ai = document.createElement('label');
        ai.innerHTML = 'AI の思考時間 <select><option value="500">0.5秒</option><option value="1500">1.5秒</option><option value="3000">3秒</option><option value="6000">6秒</option><option value="9000">9秒</option></select>';
        const s = ai.querySelector('select'); s.value = String(c.aiThinkMs);
        s.onchange = () => session.send({ t: 'config', config: { aiThinkMs: Number(s.value) } });
        lc.appendChild(ai);
      }
      const row = document.createElement('div'); row.className = 'row gap';
      if (snap.phase === 'ended') {
        const again = document.createElement('button'); again.className = 'primary'; again.textContent = '同じ席で再戦';
        again.onclick = () => { session.send({ t: 'reset' }); session.send({ t: 'start' }); };
        const back = document.createElement('button'); back.textContent = '席を変える';
        back.onclick = () => session.send({ t: 'reset' });
        row.append(again, back);
      } else {
        const st = document.createElement('button'); st.className = 'primary'; st.textContent = '対局開始';
        st.onclick = () => session.send({ t: 'start' });
        row.append(st);
      }
      lc.appendChild(row);
      if (session instanceof HostSession && session.online) {
        const note = document.createElement('div'); note.className = 'ai-info';
        note.textContent = '相手にルームコードか招待リンクを送ってください。参加者は空席に「座る」ことができます。';
        lc.appendChild(note);
      }
    } else {
      lc.textContent = snap.phase === 'ended' ? 'ホストが再戦を準備中です' : '空席に座って、ホストの開始を待ってください';
    }
  }

  // 棋譜
  const log = $('log');
  const items = g?.log || [];
  if (log.childElementCount !== items.length || !items.length) {
    log.replaceChildren();
    let n = 0;
    for (const t of items) {
      const li = document.createElement('li');
      const sys = /パス|終局/.test(t);
      if (sys) li.className = 'sys'; else n++;
      li.value = n;
      li.textContent = t;
      log.appendChild(li);
    }
    log.scrollTop = log.scrollHeight;
  }
  $('btnResign').hidden = !(snap?.phase === 'playing' && mySeats().length);
}

function renderOverlay() {
  const ov = $('overlay');
  const g = snap?.game;
  if (snap?.phase === 'ended' && g?.result) {
    const r = g.result;
    const mine = mySeats();
    const myTeam = mine.length ? team(mine[0]) : -1;
    ov.innerHTML = `<div class="big">${myTeam < 0 ? '' : myTeam === r.winnerTeam ? '勝ち！ ' : '負け… '}${TEAM_NAMES[r.winnerTeam]}チームの勝ち</div>`
      + `<div>${r.reason}</div><div>点数 先手 ${r.scores?.[0] ?? '-'} / 後手 ${r.scores?.[1] ?? '-'}</div>`;
    const close = document.createElement('button'); close.className = 'small'; close.textContent = '盤面を見る';
    close.onclick = () => { ov.hidden = true; };
    ov.appendChild(close);
    if (ov.dataset.ply !== String(g.ply)) { ov.hidden = false; ov.dataset.ply = String(g.ply); }
  } else { ov.hidden = true; ov.dataset.ply = ''; }
}

function renderAiInfo() {
  const el = $('aiInfo');
  // 大会ルール: 人間がAIの評価を参考にしないよう、評価値は表示しない
  el.textContent = Object.entries(aiInfo).map(([s, i]) => {
    const who = `${SEAT_NAMES[s]}AI`;
    if (i.thinking) return `${who}: 思考中…`;
    if (i.error) return `${who}: ${i.error}`;
    if (i.engine === 'http') return `${who}: 応答 ${(i.ms / 1000).toFixed(1)}秒`;
    return `${who}: 深さ${i.depth ?? '-'} ${(i.ms / 1000).toFixed(1)}秒`;
  }).join(' / ');
}

// ---------- 自分のAI 設定パネル ----------
function setupAiPanel() {
  const type = $('aiType'), think = $('aiThink'), url = $('aiUrl');
  type.value = aiCfg.type; think.value = String(aiCfg.thinkMs); url.value = aiCfg.url;
  const sync = () => {
    $('aiThinkRow').hidden = aiCfg.type !== 'builtin';
    $('aiHttpRow').hidden = aiCfg.type !== 'http';
  };
  sync();
  const changed = () => {
    aiCfg.type = type.value; aiCfg.thinkMs = Number(think.value); aiCfg.url = url.value.trim();
    saveAiCfg(); sync();
    // 着席中のアルゴリズム席の表示を更新
    for (const seat of mySeats()) if (seat >= 2 && snap?.phase !== 'playing') session.send({ t: 'sit', seat, name: playerName(), engine: ENGINE_LABEL[aiCfg.type] });
    onSnapshotSafe();
  };
  type.onchange = changed; think.onchange = changed; url.onchange = changed;
  $('aiTest').onclick = async () => {
    const res = $('aiTestResult');
    res.textContent = '問い合わせ中…';
    const g = { pos: Position.initial().toJSON(), ply: 0 };
    g.pos.turn = 2;
    const t0 = Date.now();
    const r = await callHttpAI(url.value.trim(), buildRequest(g, 2, 9000), 10000);
    res.textContent = r.move !== null ? `OK: 指し手を受信（${Date.now() - t0}ms）` : `NG: ${r.error || 'パスが返りました'}`;
  };
}
function onSnapshotSafe() { if (snap) onSnapshot(); else render(); }
setupAiPanel();

const fmt = (ms) => {
  ms = Math.max(0, ms);
  const s = Math.ceil(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};
function renderClocks() {
  if (!snap) return;
  const ck = snap.clock, c = snap.config;
  const now = Date.now() - offset;
  for (let seat = 0; seat < 4; seat++) {
    const el = $('clock' + seat);
    if (!el) continue;
    el.classList.remove('low');
    if (!c.timed) { el.textContent = ''; continue; }
    const active = snap.phase === 'playing' && ck && pos.turn === seat;
    if (seat < 2) {
      let bank = ck ? ck.bank[seat] : c.humanBankMs;
      if (active) bank -= now - ck.turnStart;
      if (bank > 0) el.textContent = fmt(bank);
      else {
        const rem = active ? ck.deadline - now : c.humanByoMs;
        el.textContent = '秒読み ' + Math.max(0, rem / 1000).toFixed(1);
        el.classList.add('low');
      }
    } else {
      if (active) { const rem = ck.deadline - now; el.textContent = Math.max(0, rem / 1000).toFixed(1) + '秒'; if (rem < 3000) el.classList.add('low'); }
      else el.textContent = '1手' + c.aiMoveMs / 1000 + '秒';
    }
  }
  const gc = $('gameClock');
  if (c.timed && ck?.gameDeadline && snap.phase === 'playing') gc.textContent = '対局残り ' + fmt(ck.gameDeadline - now) + '（0で点数判定）';
  else gc.textContent = c.timed ? '25分で点数判定' : '持ち時間なし';
}
setInterval(renderClocks, 200);

// ---------- 操作 ----------
function onCellClick(sq) {
  if (!canAct()) return;
  const tgs = targetsOf().filter((m) => mTo(m) === sq);
  if (tgs.length) { doMove(tgs); return; }
  const c = pos.board[sq];
  if (c && (c >> 4) === pos.turn && !(sel && sel.from === sq)) sel = { from: sq };
  else sel = null;
  render();
}
function onHandClick(seat, t) {
  if (!canAct() || seat !== pos.turn) return;
  sel = sel && sel.drop === t ? null : { drop: t };
  render();
}
async function doMove(cands) {
  let m = cands[0];
  if (cands.length > 1) {
    const promo = await askPromote();
    if (promo === null) return;
    m = cands.find((x) => !!mPromo(x) === promo) ?? cands[0];
  }
  const turn = pos.turn;
  sel = null;
  session.send({ t: 'move', seat: turn, move: m, ply: snap.game.ply });
}
function askPromote() {
  const d = $('promoDialog');
  return new Promise((resolve) => {
    let done = false;
    const fin = (v) => { if (done) return; done = true; d.close(); resolve(v); };
    $('promoYes').onclick = () => fin(true);
    $('promoNo').onclick = () => fin(false);
    d.onclose = () => fin(null);
    d.showModal();
  });
}

let toastTimer = null;
function toast(t) {
  const el = $('toast');
  el.textContent = t; el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 3000);
}
