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
    if (online) this._openOnline(); else this.h.onStatus('ローカル対局', 'ok');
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

  // ---- オンライン（P2P と中継を併用） ----
  _openOnline() {
    this.code = newCode();
    this.h.onStatus('ルームを作成中…', 'wait');
    this.channelsUp = new Set();
    ensureLibs().then(() => {
      if (typeof Peer === 'undefined' && typeof mqtt === 'undefined') { this.h.onStatus('通信ライブラリを読み込めませんでした（ネット接続を確認）', 'err'); return; }
      this._openPeer();
      this._openRelays();
    });
    // 中継経由の参加者は ping が途絶えたらオフライン扱い
    this.aliveTimer = setInterval(() => {
      const now = Date.now();
      for (const [cid, conn] of this.conns) {
        if (conn.kind === 'relay' && now - conn.lastSeen > 15000) {
          this.conns.delete(cid);
          this.match.setClient(cid, undefined, false);
        }
      }
    }, 5000);
  }

  _channelUp(name, up) {
    if (up) this.channelsUp.add(name); else this.channelsUp.delete(name);
    if (this.channelsUp.size) this.h.onStatus(`ルーム公開中（コード ${this.code}）`, 'ok', this.code);
    else this.h.onStatus('通信サーバに接続できません。再接続中…', 'err');
  }

  /** 参加者からのメッセージ（経路に関係なく共通） */
  _onClientData(conn, msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.t === 'hello') conn.cid = String(msg.clientId || '').slice(0, 40);
    if (!conn.cid) return;
    conn.lastSeen = Date.now();
    const cur = this.conns.get(conn.cid);
    if (cur !== conn) {
      if (cur && cur.kind === 'p2p' && conn.kind === 'p2p') cur.close();
      this.conns.set(conn.cid, conn);
      if (msg.t !== 'hello') this.match.setClient(conn.cid, undefined, true);
    }
    if (msg.t === 'hello') {
      this.match.setClient(conn.cid, String(msg.name || 'ゲスト').slice(0, 20), true);
      conn.send({ t: 'state', snap: this.match.snapshot() });
      return;
    }
    if (msg.t === 'ping') return;
    if (msg.name) msg.name = String(msg.name).slice(0, 20);
    const err = this.match.handle(conn.cid, msg, false);
    if (err) conn.send({ t: 'error', msg: err });
  }

  _openPeer() {
    if (typeof Peer === 'undefined') return;
    const peer = new Peer(PEER_PREFIX + this.code, PEER_OPTS);
    this.peer = peer;
    peer.on('open', () => this._channelUp('p2p', true));
    peer.on('error', (e) => { if (e.type === 'unavailable-id') peer.destroy(); console.warn('peer', e.type); });
    peer.on('disconnected', () => {
      this._channelUp('p2p', false);
      setTimeout(() => { if (!peer.destroyed) peer.reconnect(); }, 2000);
    });
    peer.on('connection', (conn) => {
      conn.kind = 'p2p';
      conn.on('data', (msg) => this._onClientData(conn, msg));
      conn.on('close', () => {
        if (conn.cid && this.conns.get(conn.cid) === conn) {
          this.conns.delete(conn.cid);
          this.match.setClient(conn.cid, undefined, false);
        }
      });
    });
  }

  _openRelays() {
    if (typeof mqtt === 'undefined') return;
    this.relays = RELAYS.map((r, i) => {
      const client = mqtt.connect(r.url, { ...r.opts, clientId: 'h' + this.clientId + i + Math.random().toString(36).slice(2, 6), reconnectPeriod: 3000, connectTimeout: 8000 });
      const base = RELAY_TOPIC + this.code;
      client.on('connect', () => { client.subscribe(base + '/h', { qos: 1 }); this._channelUp('relay' + i, true); });
      client.on('close', () => this._channelUp('relay' + i, false));
      client.on('error', (e) => console.warn('relay', r.url, e.message));
      client.on('message', (topic, payload) => {
        let d;
        try { d = JSON.parse(payload.toString()); } catch { return; }
        if (!d || !d.from || !d.msg) return;
        const cid = String(d.from).slice(0, 40);
        const key = 'relay' + i + ':' + cid;
        this.relayConns ??= new Map();
        let conn = this.relayConns.get(key);
        if (!conn) {
          conn = {
            kind: 'relay', open: true, cid,
            send: (obj) => client.publish(base + '/c/' + cid, JSON.stringify(obj), { qos: 1 }),
            close() {},
          };
          this.relayConns.set(key, conn);
        }
        if (d.msg.t === 'hello') d.msg.clientId = cid;
        this._onClientData(conn, d.msg);
      });
      return client;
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
    clearInterval(this.aliveTimer);
    this.worker?.terminate();
    this.peer?.destroy();
    this.relays?.forEach((c) => c.end(true));
  }
}

export class GuestSession extends BaseSession {
  constructor(handlers, { code, name }) {
    super(handlers);
    this.code = code.toUpperCase();
    this.name = name;
    this.closed = false;
    this.active = null; // 実際に使う経路 {kind, send}
    this.gotState = false;
    this.h.onStatus(`ルーム ${this.code} に接続中…`, 'wait');
    ensureLibs().then(() => { if (this.closed) return; this._startP2P(); this._startRelays(); });
    this.notFoundTimer = setTimeout(() => {
      if (!this.gotState && !this.closed) this.h.onStatus(`ルーム ${this.code} に接続できません（コードが正しいか、ホストがページを開いたままか確認してください）`, 'err');
    }, 15000);
    this.pingTimer = setInterval(() => { if (this.active?.kind === 'relay') this.active.send({ t: 'ping' }); }, 5000);
  }

  _onIncoming(ch, msg) {
    if (this.closed || !msg) return;
    if (!this.active) {
      if (msg.t !== 'state') return;
      this.active = ch;
      // 選ばれた経路でホストに知らせる（ホストはこの経路で返信するようになる）
      ch.send({ t: 'ping' });
      this.h.onStatus(`ルーム ${this.code} に接続しました（${ch.kind === 'p2p' ? 'P2P' : '中継サーバ経由'}）`, 'ok', this.code);
    }
    if (ch !== this.active) return;
    if (msg.t === 'state') { this.gotState = true; this.h.onState(msg.snap, Date.now() - msg.snap.now); }
    else if (msg.t === 'error') this.h.onError(msg.msg);
  }

  _lost(ch) {
    if (this.closed || this.active !== ch) return;
    this.active = null;
    this.h.onStatus('ホストとの接続が切れました。再接続中…', 'err');
    // 生きている経路で改めて hello
    for (const c of this.channels()) if (c !== ch) c.hello();
  }

  channels() { return [this.p2p, ...(this.relayChs || [])].filter(Boolean); }

  _startP2P() {
    if (typeof Peer === 'undefined') return;
    const peer = new Peer(PEER_OPTS);
    this.peer = peer;
    const ch = { kind: 'p2p', conn: null };
    ch.send = (m) => { if (ch.conn?.open) ch.conn.send(m); };
    ch.hello = () => {
      if (this.closed || peer.destroyed) return;
      const conn = peer.connect(PEER_PREFIX + this.code, { reliable: true });
      ch.conn = conn;
      conn.on('open', () => conn.send({ t: 'hello', clientId: this.clientId, name: this.name }));
      conn.on('data', (msg) => this._onIncoming(ch, msg));
      conn.on('close', () => {
        this._lost(ch);
        setTimeout(() => { if (!this.closed && (!this.active || this.active === ch)) ch.hello(); }, 3000);
      });
    };
    this.p2p = ch;
    peer.on('open', () => ch.hello());
    peer.on('error', (e) => console.warn('peer', e.type));
    peer.on('disconnected', () => { if (!this.closed) setTimeout(() => !peer.destroyed && peer.reconnect(), 2000); });
  }

  _startRelays() {
    if (typeof mqtt === 'undefined') return;
    const base = RELAY_TOPIC + this.code;
    this.relayChs = RELAYS.map((r, i) => {
      const client = mqtt.connect(r.url, { ...r.opts, clientId: 'g' + this.clientId + i + Math.random().toString(36).slice(2, 6), reconnectPeriod: 3000, connectTimeout: 8000 });
      const ch = { kind: 'relay', client };
      ch.send = (m) => client.publish(base + '/h', JSON.stringify({ from: this.clientId, msg: m }), { qos: 1 });
      ch.hello = () => { if (client.connected) ch.send({ t: 'hello', clientId: this.clientId, name: this.name }); };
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
    if (this.active) this.active.send({ ...msg, name: msg.name ?? this.name });
    else this.h.onError('未接続です');
  }
  close() {
    this.closed = true;
    clearTimeout(this.notFoundTimer); clearInterval(this.pingTimer);
    this.peer?.destroy();
    this.relayChs?.forEach((c) => c.client.end(true));
  }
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
