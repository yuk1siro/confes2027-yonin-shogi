// 通信セッション
//  - HostSession : このブラウザが対局を管理（ローカル対局 / オンラインルームのホスト）
//  - GuestSession: PeerJS (WebRTC P2P) でホストに接続
//  - HttpSession : LAN サーバ (server/server.js) に HTTP で接続
import { Match } from './match.js';

const PEER_PREFIX = 'confes27-yonin-shogi-';
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function getClientId() {
  let id = sessionStorage.getItem('clientId');
  if (!id) { id = 'c' + Math.random().toString(36).slice(2, 10); sessionStorage.setItem('clientId', id); }
  return id;
}
function newCode() {
  let s = '';
  for (let i = 0; i < 5; i++) s += CODE_CHARS[(Math.random() * CODE_CHARS.length) | 0];
  return s;
}

const PEER_OPTS = {
  debug: 1,
  config: {
    iceServers: [
      { urls: 'stun:stun.l.google.com:19302' },
      { urls: 'stun:stun1.l.google.com:19302' },
      { urls: 'stun:stun.cloudflare.com:3478' },
    ],
  },
};

class BaseSession {
  constructor(handlers) {
    this.h = handlers; // {onState(snap, offsetMs), onStatus(text, kind), onError(text), onAiInfo}
    this.clientId = getClientId();
    this.isHost = false;
    this.code = null;
  }
  close() {}
}

export class HostSession extends BaseSession {
  constructor(handlers, { online, name }) {
    super(handlers);
    this.isHost = true;
    this.online = online;
    this.name = name;
    this.match = new Match({ allowAI: true });
    this.match.setClient(this.clientId, name);
    this.conns = new Map();
    this._pending = false;
    this.match.onChange(() => this._schedule());
    this.timer = setInterval(() => this.match.tick(), 200);
    this._initAI();
    // 既定: 南・西 = 自分(人間)、北・東 = AI（ローカル） / オンラインは南=自分、西=空席
    const m = this.match;
    m.handle(this.clientId, { t: 'sit', seat: 0, name }, true);
    if (online) m.handle(this.clientId, { t: 'setSeat', seat: 1, kind: 'open' }, true);
    else m.handle(this.clientId, { t: 'sit', seat: 1, name }, true);
    m.handle(this.clientId, { t: 'setSeat', seat: 2, kind: 'ai' }, true);
    m.handle(this.clientId, { t: 'setSeat', seat: 3, kind: 'ai' }, true);
    if (online) this._openPeer(); else this.h.onStatus('ローカル対局', 'ok');
  }

  send(msg) {
    const err = this.match.handle(this.clientId, msg, true);
    if (err) this.h.onError(err);
  }

  _schedule() {
    if (this._pending) return;
    this._pending = true;
    queueMicrotask(() => {
      this._pending = false;
      const snap = this.match.snapshot();
      this.h.onState(snap, 0);
      for (const conn of this.conns.values()) if (conn.open) conn.send({ t: 'state', snap });
      this._driveAI(snap);
    });
  }

  _openPeer(retry = 0) {
    if (typeof Peer === 'undefined') { this.h.onStatus('PeerJS を読み込めませんでした（ネット接続を確認）', 'err'); return; }
    this.code = newCode();
    this.h.onStatus('ルームを作成中…', 'wait');
    const peer = new Peer(PEER_PREFIX + this.code, PEER_OPTS);
    this.peer = peer;
    peer.on('open', () => this.h.onStatus(`ルーム公開中（コード ${this.code}）`, 'ok', this.code));
    peer.on('error', (e) => {
      if (e.type === 'unavailable-id' && retry < 5) { peer.destroy(); this._openPeer(retry + 1); return; }
      this.h.onStatus('通信エラー: ' + e.type, 'err');
    });
    peer.on('disconnected', () => {
      this.h.onStatus('シグナリングサーバから切断。再接続中…', 'wait');
      setTimeout(() => { if (!peer.destroyed) peer.reconnect(); }, 1500);
    });
    peer.on('connection', (conn) => {
      conn.on('data', (msg) => {
        if (!msg || typeof msg !== 'object') return;
        if (msg.t === 'hello') {
          conn.cid = String(msg.clientId || conn.peer).slice(0, 40);
          const old = this.conns.get(conn.cid);
          if (old && old !== conn) old.close();
          this.conns.set(conn.cid, conn);
          this.match.setClient(conn.cid, String(msg.name || 'ゲスト').slice(0, 20), true);
          conn.send({ t: 'state', snap: this.match.snapshot() });
          return;
        }
        if (!conn.cid) return;
        if (msg.name) msg.name = String(msg.name).slice(0, 20);
        const err = this.match.handle(conn.cid, msg, false);
        if (err) conn.send({ t: 'error', msg: err });
      });
      conn.on('close', () => {
        if (conn.cid && this.conns.get(conn.cid) === conn) {
          this.conns.delete(conn.cid);
          this.match.setClient(conn.cid, undefined, false);
        }
      });
    });
  }

  // ---- ホスト側 AI ----
  _initAI() {
    this.worker = new Worker(new URL('./ai-worker.js', import.meta.url), { type: 'module' });
    this.aiBusy = null;
    this.reqId = 0;
    this.worker.onmessage = (e) => {
      const { id, move, depth, score, nodes } = e.data;
      const job = this.aiBusy;
      this.aiBusy = null;
      if (!job || job.id !== id) return;
      this.h.onAiInfo?.({ seat: job.seat, depth, score, nodes });
      if (move !== null && this.match.clock?.startAt === job.startAt) {
        this.match.handle(this.clientId, { t: 'move', seat: job.seat, move, ply: job.ply, passOnIllegal: true }, true);
      }
      this._schedule();
    };
  }

  _driveAI(snap) {
    if (snap.phase !== 'playing' || !snap.game || this.aiBusy) return;
    const seat = snap.game.pos.turn;
    if (snap.seats[seat].kind !== 'ai') return;
    const c = snap.config;
    let t = c.aiThinkMs;
    if (c.timed) t = Math.min(t, c.aiMoveMs - 700);
    const id = ++this.reqId;
    this.aiBusy = { id, seat, ply: snap.game.ply, startAt: snap.clock?.startAt };
    this.worker.postMessage({ id, pos: snap.game.pos, timeMs: Math.max(100, t) });
  }

  close() {
    clearInterval(this.timer);
    this.worker?.terminate();
    this.peer?.destroy();
  }
}

export class GuestSession extends BaseSession {
  constructor(handlers, { code, name }) {
    super(handlers);
    this.code = code.toUpperCase();
    this.name = name;
    this.closed = false;
    if (typeof Peer === 'undefined') { this.h.onStatus('PeerJS を読み込めませんでした（ネット接続を確認）', 'err'); return; }
    this.peer = new Peer(PEER_OPTS);
    this.peer.on('open', () => this._connect());
    this.peer.on('error', (e) => {
      if (e.type === 'peer-unavailable') this.h.onStatus(`ルーム ${this.code} が見つかりません（コードを確認 / ホストが開いているか確認）`, 'err');
      else this.h.onStatus('通信エラー: ' + e.type, 'err');
    });
    this.peer.on('disconnected', () => { if (!this.closed) setTimeout(() => !this.peer.destroyed && this.peer.reconnect(), 1500); });
  }

  _connect() {
    this.h.onStatus(`ルーム ${this.code} に接続中…`, 'wait');
    const conn = this.peer.connect(PEER_PREFIX + this.code, { reliable: true });
    this.conn = conn;
    conn.on('open', () => {
      this.h.onStatus(`ルーム ${this.code} に接続しました`, 'ok', this.code);
      conn.send({ t: 'hello', clientId: this.clientId, name: this.name });
    });
    conn.on('data', (msg) => {
      if (msg.t === 'state') this.h.onState(msg.snap, Date.now() - msg.snap.now);
      else if (msg.t === 'error') this.h.onError(msg.msg);
    });
    conn.on('close', () => {
      if (this.closed) return;
      this.h.onStatus('ホストとの接続が切れました。再接続を試みています…', 'err');
      setTimeout(() => { if (!this.closed && this.peer && !this.peer.destroyed) this._connect(); }, 3000);
    });
  }

  send(msg) {
    if (this.conn?.open) this.conn.send({ ...msg, name: msg.name ?? this.name });
    else this.h.onError('未接続です');
  }
  close() { this.closed = true; this.peer?.destroy(); }
}

export class HttpSession extends BaseSession {
  constructor(handlers, { base = '', name }) {
    super(handlers);
    this.base = base;
    this.name = name;
    this.isHost = true; // LAN サーバでは全員が管理操作可能
    this.lastV = -1;
    this.post({ t: 'hello', name });
    this.h.onStatus('LAN サーバに接続', 'ok');
    this.timer = setInterval(() => this.poll(), 400);
    this.poll();
  }
  async poll() {
    try {
      const r = await fetch(this.base + '/api/state?clientId=' + this.clientId, { cache: 'no-store' });
      const snap = await r.json();
      if (snap.v !== this.lastV) { this.lastV = snap.v; this.h.onState(snap, Date.now() - snap.now); }
    } catch { this.h.onStatus('LAN サーバに接続できません', 'err'); }
  }
  async post(msg) {
    try {
      const r = await fetch(this.base + '/api/cmd', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clientId: this.clientId, msg: { ...msg, name: msg.name ?? this.name } }),
      });
      const j = await r.json();
      if (j.error) this.h.onError(j.error);
      this.poll();
    } catch { this.h.onError('送信に失敗しました'); }
  }
  send(msg) { this.queue = (this.queue || Promise.resolve()).then(() => this.post(msg)); }
  close() { clearInterval(this.timer); }
}
