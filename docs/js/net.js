// 通信セッション
//  - HostSession : このブラウザが対局を管理（ローカル対局 / オンラインルームのホスト）
//  - GuestSession: PeerJS (WebRTC P2P) と MQTT 中継を併用してホストに接続
//  - HttpSession : LAN サーバ (server/server.js) に HTTP で接続
//
// 切断対策
//  - ホスト⇔参加者で 4 秒ごとに ping/pong。12 秒応答がなければ切断とみなし、全経路で再接続
//  - ホストの時計はワーカー上のタイマーで回す（タブが裏に回ってもタイマーが間引かれない）
//  - ホストがページを再読込しても、同じタブなら同じルームコード・同じ局面で再開できる
import { Match, cleanColor, cleanIcon, cleanImage, cleanUid } from './match.js?v=11';
import { AutoPlayer } from './player-ai.js?v=11';

/** 自分の名前の色・アイコン {color, icon}（未設定は ''）。すべての要求に付ける */
const cleanProfile = (p) => ({ color: cleanColor(p?.color), icon: cleanIcon(p?.icon) });
/** hello のときだけ送る情報 {image, uid}（画像は大きいので毎回は送らない） */
const cleanExtra = (e) => ({ image: cleanImage(e?.image), uid: cleanUid(e?.uid) });

const PEER_PREFIX = 'confes27-yonin-shogi-';
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const PING_MS = 4000;
const LOST_MS = 12000;
const HOST_SAVE_KEY = 'hostRoom';

function rand(n) { return Math.random().toString(36).slice(2, 2 + n); }
export function getClientId() {
  let id = sessionStorage.getItem('clientId');
  if (!id) { id = 'c' + rand(8); sessionStorage.setItem('clientId', id); }
  return id;
}
/** なりすまし防止用の秘密鍵（clientId は他の参加者にも見えるため） */
function getClientKey() {
  let k = sessionStorage.getItem('clientKey');
  if (!k) { k = rand(10) + rand(10); sessionStorage.setItem('clientKey', k); }
  return k;
}
function newCode() {
  let s = '';
  for (let i = 0; i < 5; i++) s += CODE_CHARS[(Math.random() * CODE_CHARS.length) | 0];
  return s;
}

/** 保存されたホスト情報（このタブで作ったルーム） */
export function savedHostRoom() {
  try { return JSON.parse(sessionStorage.getItem(HOST_SAVE_KEY) || 'null'); } catch { return null; }
}
export function clearSavedHostRoom() { sessionStorage.removeItem(HOST_SAVE_KEY); }

// P2P が通らない回線（モバイル回線・学校のネットワーク等）向けの中継（公開 MQTT ブローカー）
const RELAY_TOPIC = 'confes27-yonin-shogi/v1/';
const RELAYS = [
  { url: 'wss://broker.emqx.io:8084/mqtt', opts: {} },
  { url: 'wss://public.cloud.shiftr.io', opts: { username: 'public', password: 'public' } }, // 443番ポート
];

/** 外部ライブラリ（キャッシュ等で未読込なら動的に読み込む） */
function loadScript(src) {
  return new Promise((resolve) => {
    const el = document.createElement('script');
    el.src = src; el.onload = resolve; el.onerror = resolve;
    document.head.appendChild(el);
  });
}
async function ensureLibs() {
  const jobs = [];
  if (typeof Peer === 'undefined') jobs.push(loadScript('https://unpkg.com/peerjs@1.5.4/dist/peerjs.min.js'));
  if (typeof mqtt === 'undefined') jobs.push(loadScript('https://unpkg.com/mqtt@5.10.1/dist/mqtt.min.js'));
  await Promise.all(jobs);
}

const PEER_OPTS = {
  debug: 0,
  config: {
    iceServers: [
      { urls: 'stun:stun.l.google.com:19302' },
      { urls: 'stun:stun1.l.google.com:19302' },
      { urls: 'stun:stun.cloudflare.com:3478' },
    ],
  },
};

/**
 * 裏タブでも間引かれにくいタイマー（Worker 内の setInterval で駆動）。
 * Worker が使えなければ通常の setInterval。
 */
function steadyInterval(fn, ms) {
  try {
    const src = `setInterval(() => postMessage(0), ${ms | 0});`;
    const url = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
    const w = new Worker(url);
    URL.revokeObjectURL(url);
    w.onmessage = fn;
    return () => w.terminate();
  } catch {
    const id = setInterval(fn, ms);
    return () => clearInterval(id);
  }
}

class BaseSession {
  constructor(handlers) {
    this.h = handlers; // {onState(snap, offsetMs), onStatus(text, kind, code), onError(text), onAiInfo, onConn(info), onAvatars(map)}
    this.clientId = getClientId();
    this.isHost = false;
    this.code = null;
  }
  close() {}
}

export class HostSession extends BaseSession {
  /**
   * @param online オンラインルームなら true
   * @param resume savedHostRoom() の内容（ページ再読込からの再開）
   */
  constructor(handlers, { online, name, profile = null, extra = null, resume = null }) {
    super(handlers);
    this.profile = cleanProfile(profile);
    this.extra = cleanExtra(extra);
    this.isHost = true;
    this.online = online;
    this.name = name;
    this.conns = new Map();
    this.keys = new Map([[this.clientId, getClientKey()]]); // clientId -> 秘密鍵
    this._pending = false;
    this.closed = false;
    if (resume) {
      this.match = Match.restore(resume.match);
      this.code = resume.code || null;
      for (const [k, v] of resume.keys || []) this.keys.set(k, v);
      this.match.setClient(this.clientId, name, true, { ...this.profile, ...this.extra });
    } else {
      this.match = new Match({ allowAI: true });
      this.match.setClient(this.clientId, name, true, { ...this.profile, ...this.extra });
    }
    this.match.onChange(() => this._schedule());
    this.stopTick = steadyInterval(() => this.match.tick(), 200);
    this._initAI();
    if (!resume) {
      // 既定: 南・西 = 自分(人間)、北・東 = AI（ローカル） / オンラインは南=自分、西=空席
      const m = this.match;
      m.handle(this.clientId, { t: 'sit', seat: 0, name, ...this.profile }, true);
      if (online) m.handle(this.clientId, { t: 'setSeat', seat: 1, kind: 'open' }, true);
      else m.handle(this.clientId, { t: 'sit', seat: 1, name, ...this.profile }, true);
      m.handle(this.clientId, { t: 'setSeat', seat: 2, kind: 'ai' }, true);
      m.handle(this.clientId, { t: 'setSeat', seat: 3, kind: 'ai' }, true);
    }
    if (online) this._openOnline(); else this.h.onStatus('ローカル対局', 'ok');
    this._schedule();
  }

  get peerCount() { return this.conns.size; }

  send(msg) {
    const err = this.match.handle(this.clientId, msg, true);
    if (err) this.h.onError(err);
  }

  /** ログイン状態が変わったとき */
  setExtra(extra) { this.extra = cleanExtra({ ...this.extra, ...extra }); this.send({ t: 'profile', uid: this.extra.uid }); }

  /** 画像（変わったときだけ）→ 状態 の順に送る */
  _sendState(conn, snap = this.match.snapshot()) {
    if (conn.avV !== this.match.avatarV) {
      conn.avV = this.match.avatarV;
      this._sendTo(conn, { t: 'avatars', map: this.match.avatarMap() });
    }
    this._sendTo(conn, { t: 'state', snap });
  }

  _schedule() {
    if (this._pending || this.closed) return;
    this._pending = true;
    queueMicrotask(() => {
      this._pending = false;
      if (this.closed) return;
      const snap = this.match.snapshot();
      this.h.onState(snap, 0);
      if (this._avV !== this.match.avatarV) { this._avV = this.match.avatarV; this.h.onAvatars?.(this.match.avatarMap()); }
      for (const conn of this.conns.values()) this._sendState(conn, snap);
      this._driveAI(snap);
      this._save();
    });
  }

  _sendTo(conn, obj) {
    try { if (conn.open) conn.send(obj); } catch (e) { console.warn('send', e); }
  }

  _save() {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      if (this.closed) return;
      try {
        sessionStorage.setItem(HOST_SAVE_KEY, JSON.stringify({
          online: this.online, code: this.code, savedAt: Date.now(),
          keys: [...this.keys.entries()], match: this.match.serialize(),
        }));
      } catch { /* 容量超過などは無視 */ }
    }, 150);
  }

  // ---- オンライン（P2P と中継を併用） ----
  _openOnline() {
    this.code ||= newCode();
    this.h.onStatus('ルームを準備しています…', 'wait', this.code);
    this.channelsUp = new Set();
    ensureLibs().then(() => {
      if (this.closed) return;
      if (typeof Peer === 'undefined' && typeof mqtt === 'undefined') { this.h.onStatus('通信ライブラリを読み込めませんでした（ネット接続を確認）', 'err'); return; }
      this._openPeer(0);
      this._openRelays();
    });
    // 一定時間 ping が届かない参加者はオフライン扱い。参加者にも定期的に pong を返す
    this.aliveTimer = setInterval(() => {
      const now = Date.now();
      for (const [cid, conn] of this.conns) {
        if (now - conn.lastSeen > LOST_MS + 3000) {
          this.conns.delete(cid);
          if (conn.kind === 'p2p') try { conn.close(); } catch {}
          this.match.setClient(cid, undefined, false);
        }
      }
      // シグナリングサーバとの接続が落ちたままなら再接続
      if (this.peer && !this.peer.destroyed && this.peer.disconnected) try { this.peer.reconnect(); } catch {}
    }, 3000);
  }

  _channelUp(name, up) {
    if (this.closed) return;
    if (up) this.channelsUp.add(name); else this.channelsUp.delete(name);
    if (this.channelsUp.size) this.h.onStatus('オンライン', 'ok', this.code);
    else this.h.onStatus('通信サーバに再接続しています…', 'err', this.code);
  }

  /** 参加者からのメッセージ（経路に関係なく共通） */
  _onClientData(conn, msg, key) {
    if (this.closed || !msg || typeof msg !== 'object' || typeof msg.t !== 'string') return;
    if (msg.t === 'hello') {
      const cid = String(msg.clientId || '').slice(0, 40);
      const k = String(msg.key || key || '');
      if (!cid) return;
      const known = this.keys.get(cid);
      if (known && known !== k) { this._sendTo(conn, { t: 'error', msg: '別の参加者として接続しようとしました' }); return; }
      if (!known) this.keys.set(cid, k);
      conn.cid = cid;
    }
    if (!conn.cid) return;
    if (conn.kind === 'relay' && this.keys.get(conn.cid) !== key) return; // 中継は毎回鍵を確認
    conn.lastSeen = Date.now();
    const cur = this.conns.get(conn.cid);
    if (cur !== conn) {
      if (cur && cur.kind === 'p2p' && conn.kind === 'p2p') try { cur.close(); } catch {}
      this.conns.set(conn.cid, conn);
      if (msg.t !== 'hello') { this.match.setClient(conn.cid, undefined, true); this._sendState(conn); }
    } else if (this.match.clients.get(conn.cid)?.online === false) this.match.setClient(conn.cid, undefined, true);
    if (msg.t === 'hello') {
      // color / icon を送らない古いクライアントは null（既定の色・アイコンなし）。値の検証は Match 側
      const hasProfile = ['color', 'icon', 'image', 'uid'].some((k) => msg[k] !== undefined);
      this.match.setClient(conn.cid, String(msg.name || 'ゲスト').slice(0, 20), true, hasProfile ? { color: msg.color, icon: msg.icon, image: msg.image ?? '', uid: msg.uid ?? '' } : null);
      this._sendState(conn);
      return;
    }
    if (msg.t === 'ping') { this._sendTo(conn, { t: 'pong', v: this.match.version }); return; }
    if (msg.t === 'sync') { this._sendState(conn); return; }
    if (msg.name) msg.name = String(msg.name).slice(0, 20);
    if (msg.engine) msg.engine = String(msg.engine).slice(0, 20);
    let err;
    try { err = this.match.handle(conn.cid, msg, false); } catch (e) { console.warn(e); err = '処理できない要求です'; }
    if (err) this._sendTo(conn, { t: 'error', msg: err });
  }

  _openPeer(attempt) {
    if (typeof Peer === 'undefined' || this.closed) return;
    const peer = new Peer(PEER_PREFIX + this.code, PEER_OPTS);
    this.peer = peer;
    peer.on('open', () => this._channelUp('p2p', true));
    peer.on('error', (e) => {
      console.warn('peer', e.type);
      // 再読込直後は前の接続の ID が残っていることがある → 少し待って取り直す
      if (e.type === 'unavailable-id' && attempt < 8) {
        peer.destroy();
        setTimeout(() => this._openPeer(attempt + 1), 2500);
      }
    });
    peer.on('disconnected', () => this._channelUp('p2p', false));
    peer.on('connection', (conn) => {
      conn.kind = 'p2p';
      conn.lastSeen = Date.now();
      conn.on('data', (msg) => this._onClientData(conn, msg));
      conn.on('close', () => {
        if (conn.cid && this.conns.get(conn.cid) === conn) {
          this.conns.delete(conn.cid);
          this.match.setClient(conn.cid, undefined, false);
        }
      });
      conn.on('error', (e) => console.warn('conn', e));
    });
  }

  _openRelays() {
    if (typeof mqtt === 'undefined' || this.closed) return;
    this.relayConns = new Map();
    const base = RELAY_TOPIC + this.code;
    this.relays = RELAYS.map((r, i) => {
      const client = mqtt.connect(r.url, { ...r.opts, clientId: 'h' + this.clientId + i + rand(4), reconnectPeriod: 3000, connectTimeout: 8000, keepalive: 20 });
      client.on('connect', () => { client.subscribe(base + '/h', { qos: 1 }); this._channelUp('relay' + i, true); });
      client.on('close', () => this._channelUp('relay' + i, false));
      client.on('error', (e) => console.warn('relay', r.url, e.message));
      client.on('message', (topic, payload) => {
        let d;
        try { d = JSON.parse(payload.toString()); } catch { return; }
        if (!d || !d.from || !d.msg || typeof d.msg !== 'object') return;
        const cid = String(d.from).slice(0, 40);
        const key = 'relay' + i + ':' + cid;
        let conn = this.relayConns.get(key);
        if (!conn) {
          conn = {
            kind: 'relay', open: true, cid: null, lastSeen: Date.now(),
            send: (obj) => { if (client.connected) client.publish(base + '/c/' + cid, JSON.stringify(obj), { qos: 1 }); },
            close() {},
          };
          this.relayConns.set(key, conn);
        }
        if (d.msg.t === 'hello') d.msg.clientId = cid;
        this._onClientData(conn, d.msg, String(d.key || ''));
      });
      return client;
    });
  }

  // ---- ホスト側 AI（「AI（ホスト）」席） ----
  _initAI() {
    this.auto = new AutoPlayer(
      (msg) => { const err = this.match.handle(this.clientId, msg, true); if (err) this.h.onError(err); },
      (info) => this.h.onAiInfo?.(info),
    );
  }

  _driveAI(snap) {
    const engines = new Map();
    snap.seats.forEach((s, i) => { if (s.kind === 'ai') engines.set(i, { type: 'builtin', thinkMs: snap.config.aiThinkMs }); });
    this.auto.update(snap, engines);
  }

  close({ keepSaved = false } = {}) {
    this.closed = true;
    clearTimeout(this.saveTimer);
    if (!keepSaved) clearSavedHostRoom();
    this.stopTick?.();
    clearInterval(this.aliveTimer);
    this.auto?.close();
    for (const c of this.conns.values()) this._sendTo(c, { t: 'closed' });
    try { this.peer?.destroy(); } catch {}
    this.relays?.forEach((c) => c.end(true));
  }
}

export class GuestSession extends BaseSession {
  constructor(handlers, { code, name, profile = null, extra = null }) {
    super(handlers);
    this.code = code.toUpperCase();
    this.name = name;
    this.profile = cleanProfile(profile);
    this.extra = cleanExtra(extra);
    this.key = getClientKey();
    this.closed = false;
    this.active = null; // 実際に使う経路 {kind, send, hello}
    this.gotState = false;
    this.lastRecv = 0;
    this.everConnected = false;
    this.h.onStatus(`ルーム ${this.code} に接続しています…`, 'wait');
    ensureLibs().then(() => {
      if (this.closed) return;
      if (typeof Peer === 'undefined' && typeof mqtt === 'undefined') { this.h.onStatus('通信ライブラリを読み込めませんでした（ネット接続を確認）', 'err'); return; }
      this._startP2P(); this._startRelays();
    });
    this.notFoundTimer = setTimeout(() => {
      if (!this.gotState && !this.closed) this.h.onStatus(`ルーム ${this.code} が見つかりません。コードと、ホストがページを開いたままか確認してください`, 'err');
    }, 15000);
    this.pingTimer = setInterval(() => this._heartbeat(), PING_MS);
    this.onVisible = () => { if (document.visibilityState === 'visible') this._heartbeat(true); };
    document.addEventListener('visibilitychange', this.onVisible);
    this.onOnline = () => this._heartbeat(true);
    window.addEventListener('online', this.onOnline);
  }

  _heartbeat(force = false) {
    if (this.closed) return;
    if (this.active) {
      if (Date.now() - this.lastRecv > LOST_MS) { this._lost(this.active, true); return; }
      this.active.send({ t: force ? 'sync' : 'ping' });
    } else {
      for (const c of this.channels()) c.hello();
    }
  }

  _onIncoming(ch, msg) {
    if (this.closed || !msg || typeof msg !== 'object') return;
    if (!this.active) {
      if (msg.t !== 'state' || !validSnap(msg.snap)) return;
      this.active = ch;
      // 選ばれた経路でホストに知らせる（ホストはこの経路で返信するようになる）
      ch.send({ t: 'ping' });
      const again = this.everConnected;
      this.everConnected = true;
      this.h.onStatus(again ? '再接続しました' : 'オンライン', 'ok', this.code);
      this.h.onConn?.({ kind: ch.kind });
    }
    if (ch !== this.active) return;
    this.lastRecv = Date.now();
    if (msg.t === 'state') {
      if (!validSnap(msg.snap)) return;
      this.gotState = true;
      this.h.onState(msg.snap, Date.now() - msg.snap.now);
    } else if (msg.t === 'avatars') { if (msg.map && typeof msg.map === 'object') this.h.onAvatars?.(msg.map); }
    else if (msg.t === 'error') this.h.onError(String(msg.msg || 'エラー').slice(0, 80));
    else if (msg.t === 'pong' && this.lastV != null && msg.v !== this.lastV) ch.send({ t: 'sync' });
    else if (msg.t === 'closed') { this.h.onStatus('ホストがルームを閉じました', 'err'); }
    if (msg.t === 'state') this.lastV = msg.snap.v;
  }

  _lost(ch, timeout = false) {
    if (this.closed || this.active !== ch) return;
    this.active = null;
    this.h.onStatus(timeout ? 'ホストから応答がありません。再接続しています…' : 'ホストとの接続が切れました。再接続しています…', 'err');
    // 生きている経路で改めて hello（P2P は張り直す）
    for (const c of this.channels()) c.hello(true);
  }

  channels() { return [this.p2p, ...(this.relayChs || [])].filter(Boolean); }

  _startP2P() {
    if (typeof Peer === 'undefined') return;
    const peer = new Peer(PEER_OPTS);
    this.peer = peer;
    const ch = { kind: 'p2p', conn: null };
    ch.send = (m) => { try { if (ch.conn?.open) ch.conn.send(m); } catch (e) { console.warn(e); } };
    ch.hello = (fresh = false) => {
      if (this.closed || peer.destroyed || peer.disconnected || !peer.open) return;
      if (ch.conn && !fresh && (ch.conn.open || Date.now() - ch.connAt < 8000)) {
        if (ch.conn.open) ch.conn.send({ t: 'hello', clientId: this.clientId, key: this.key, name: this.name, ...this.profile, ...this.extra });
        return;
      }
      try { ch.conn?.close(); } catch {}
      const conn = peer.connect(PEER_PREFIX + this.code, { reliable: true });
      ch.conn = conn; ch.connAt = Date.now();
      conn.on('open', () => conn.send({ t: 'hello', clientId: this.clientId, key: this.key, name: this.name, ...this.profile, ...this.extra }));
      conn.on('data', (msg) => { if (ch.conn === conn) this._onIncoming(ch, msg); });
      conn.on('close', () => { if (ch.conn === conn) { ch.conn = null; this._lost(ch); } });
      conn.on('error', (e) => console.warn('conn', e));
    };
    this.p2p = ch;
    peer.on('open', () => { if (!this.active) ch.hello(); });
    peer.on('error', (e) => {
      console.warn('peer', e.type);
      // ホストがまだ/もう P2P に居ない → 少し待って再試行（中継で繋がっていれば不要）
      if (e.type === 'peer-unavailable') { ch.conn = null; setTimeout(() => { if (!this.active) ch.hello(); }, 4000); }
    });
    peer.on('disconnected', () => { if (!this.closed) setTimeout(() => { if (!peer.destroyed && peer.disconnected) try { peer.reconnect(); } catch {} }, 2000); });
  }

  _startRelays() {
    if (typeof mqtt === 'undefined') return;
    const base = RELAY_TOPIC + this.code;
    this.relayChs = RELAYS.map((r, i) => {
      const client = mqtt.connect(r.url, { ...r.opts, clientId: 'g' + this.clientId + i + rand(4), reconnectPeriod: 3000, connectTimeout: 8000, keepalive: 20 });
      const ch = { kind: 'relay', client };
      ch.send = (m) => { if (client.connected) client.publish(base + '/h', JSON.stringify({ from: this.clientId, key: this.key, msg: m }), { qos: 1 }); };
      ch.hello = () => ch.send({ t: 'hello', clientId: this.clientId, key: this.key, name: this.name, ...this.profile, ...this.extra });
      client.on('connect', () => {
        client.subscribe(base + '/c/' + this.clientId, { qos: 1 }, () => {
          if (!this.active || this.active === ch) ch.hello();
        });
      });
      client.on('message', (topic, payload) => {
        let msg;
        try { msg = JSON.parse(payload.toString()); } catch { return; }
        this._onIncoming(ch, msg);
      });
      client.on('close', () => this._lost(ch));
      client.on('error', (e) => console.warn('relay', r.url, e.message));
      return ch;
    });
  }

  send(msg) {
    if (this.active) this.active.send({ ...this.profile, ...msg, name: msg.name ?? this.name });
    else this.h.onError('接続が切れています。再接続を待ってください');
  }
  setExtra(extra) { this.extra = cleanExtra({ ...this.extra, ...extra }); if (this.active) this.send({ t: 'profile', uid: this.extra.uid }); }
  close() {
    this.closed = true;
    clearTimeout(this.notFoundTimer); clearInterval(this.pingTimer);
    document.removeEventListener('visibilitychange', this.onVisible);
    window.removeEventListener('online', this.onOnline);
    try { this.peer?.destroy(); } catch {}
    this.relayChs?.forEach((c) => c.client.end(true));
  }
}

/** 受信したスナップショットの最低限の形チェック（壊れた／偽のデータで落ちないように） */
function validSnap(s) {
  return !!s && typeof s === 'object' && Array.isArray(s.seats) && s.seats.length === 4
    && typeof s.phase === 'string' && typeof s.now === 'number' && s.config && typeof s.config === 'object'
    && (s.game == null || (s.game.pos && Array.isArray(s.game.pos.board) && s.game.pos.board.length === 81 && Array.isArray(s.game.pos.hands)));
}

export class HttpSession extends BaseSession {
  constructor(handlers, { base = '', name, profile = null, extra = null }) {
    super(handlers);
    this.base = base;
    this.name = name;
    this.profile = cleanProfile(profile);
    this.extra = cleanExtra(extra);
    this.avV = -1;
    this.isHost = true; // LAN サーバでは全員が管理操作可能
    this.lastV = -1;
    this.failures = 0;
    this.inFlight = false;
    this.post({ t: 'hello', name, ...this.extra });
    this.h.onStatus('LAN サーバ', 'ok');
    this.timer = setInterval(() => this.poll(), 400);
    this.poll();
  }
  async poll() {
    if (this.inFlight) return;
    this.inFlight = true;
    const ac = new AbortController();
    const to = setTimeout(() => ac.abort(), 4000);
    try {
      const r = await fetch(this.base + '/api/state?clientId=' + encodeURIComponent(this.clientId), { cache: 'no-store', signal: ac.signal });
      const snap = await r.json();
      if (this.failures) { this.failures = 0; this.h.onStatus('LAN サーバ', 'ok'); }
      if (snap.avV != null && snap.avV !== this.avV) this.fetchAvatars(snap.avV);
      if (snap.v !== this.lastV) { this.lastV = snap.v; this.h.onState(snap, Date.now() - snap.now); }
    } catch {
      if (++this.failures === 3) this.h.onStatus('LAN サーバに接続できません。再試行しています…', 'err');
    } finally { clearTimeout(to); this.inFlight = false; }
  }
  async post(msg) {
    try {
      const r = await fetch(this.base + '/api/cmd', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clientId: this.clientId, msg: { ...this.profile, ...msg, name: msg.name ?? this.name } }),
      });
      const j = await r.json();
      if (j.error) this.h.onError(j.error);
      this.inFlight = false;
      this.poll();
    } catch { this.h.onError('送信に失敗しました'); }
  }
  async fetchAvatars(v) {
    if (this.avFetching) return;
    this.avFetching = true;
    try {
      const r = await fetch(this.base + '/api/avatars', { cache: 'no-store' });
      const map = await r.json();
      this.avV = v;
      if (map && typeof map === 'object') this.h.onAvatars?.(map);
    } catch { /* 次のポーリングで再試行 */ } finally { this.avFetching = false; }
  }
  send(msg) { this.queue = (this.queue || Promise.resolve()).then(() => this.post(msg)); }
  setExtra(extra) { this.extra = cleanExtra({ ...this.extra, ...extra }); this.send({ t: 'profile', uid: this.extra.uid }); }
  close() { clearInterval(this.timer); }
}
