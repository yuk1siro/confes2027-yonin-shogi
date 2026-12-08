// アルゴリズム席を自動で指すための実行部
//  - builtin: 内蔵ソルバー（Web Worker）
//  - http   : 各チームの自作プログラム（HTTP で局面を POST → 指し手を返す）
import { Position, moveToJSON, moveFromJSON, SEAT_NAMES, team } from './engine.js';

/** 自作 AI へ送るリクエスト本文 */
export function buildRequest(gameJSON, seat, timeLimitMs) {
  const pos = Position.fromJSON(gameJSON.pos);
  return {
    seat,                       // 0南 1西 2北 3東（自分の席）
    seatName: SEAT_NAMES[seat],
    team: team(seat),           // 0先手(南北) 1後手(西東)
    ply: gameJSON.ply,
    timeLimitMs,                // この時間内に返答する（超えるとパス）
    board: gameJSON.pos.board,  // 81要素。値 = 対局者*16 + 駒種、sq = y*9 + x
    hands: gameJSON.pos.hands,  // hands[対局者] = [歩,銀,金,飛]
    turn: gameJSON.pos.turn,
    legalMoves: pos.legalMoves(seat).map(moveToJSON),
    mode: gameJSON.survival ? 'survival' : 'normal', // survival: 詰んだ人は脱落して続行
    eliminated: [0, 1, 2, 3].filter((p) => pos.isOut(p)), // 脱落した対局者（駒は盤から消える）
  };
}

/** 自作 AI を呼ぶ。返り値 {move:int|null, pass:boolean, error?:string} */
export async function callHttpAI(url, body, timeoutMs) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const r = await fetch(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body), signal: ac.signal,
    });
    if (!r.ok) return { move: null, pass: true, error: 'HTTP ' + r.status };
    const j = await r.json();
    if (!j || j.pass || !j.move) return { move: null, pass: true, error: j && j.pass ? null : '指し手がありません' };
    try { return { move: moveFromJSON(j.move), pass: false }; } catch { return { move: null, pass: true, error: '指し手の形式が不正' }; }
  } catch (e) {
    return { move: null, pass: true, error: e.name === 'AbortError' ? '時間切れ' : '接続できません（' + e.message + '）' };
  } finally { clearTimeout(timer); }
}

/**
 * 担当する席の手番が来たら自動で指す。
 * send(msg) で {t:'move'|'pass', seat, ply, ...} を送る。
 */
export class AutoPlayer {
  constructor(send, onInfo) {
    this.send = send;
    this.onInfo = onInfo || (() => {});
    this.worker = null;
    this.busyKey = null;
    this.reqId = 0;
    this.lastArgs = null;
  }

  _ensureWorker() {
    if (this.worker) return;
    this.worker = new Worker(new URL('./ai-worker.js?v=11', import.meta.url), { type: 'module' });
    this.worker.onmessage = (e) => this._resolve?.(e.data);
    // ワーカーが落ちたら作り直し、その手はエラー扱いにする
    this.worker.onerror = (e) => { console.warn('AI worker', e.message); this._killWorker(); this._resolve?.({ id: this.reqId, move: null, error: 'AI の内部エラー' }); };
  }
  _killWorker() { try { this.worker?.terminate(); } catch {} this.worker = null; }

  /** @param snap スナップショット  @param engines Map<seat, {type:'builtin',thinkMs}|{type:'http',url}> */
  update(snap, engines) {
    if (this.closed) return;
    this.lastArgs = [snap, engines];
    if (!snap || snap.phase !== 'playing' || !snap.game || snap.game.over) return;
    const seat = snap.game.pos.turn;
    const eng = engines.get(seat);
    if (!eng || eng.type === 'manual') return;
    const key = `${snap.clock?.startAt}:${snap.game.ply}`;
    if (this.busyKey) return;          // 実行中（終わったら再確認）
    if (this.doneKey === key) return;  // この局面は処理済み
    this.busyKey = key;
    const c = snap.config;
    // 人間の席（南・西）を AI に任せたときは、その席の持ち時間（残り＋秒読み、最大60秒）で考える
    const limit = !c.timed ? 60000
      : seat < 2 ? Math.max(c.humanByoMs || 5000, Math.min(60000, (snap.clock?.bank?.[seat] ?? 0) + (c.humanByoMs || 5000)))
        : c.aiMoveMs;
    const ply = snap.game.ply;
    const t0 = Date.now();
    const finish = (msg, info) => {
      this.busyKey = null;
      this.doneKey = key;
      const cur = this.lastArgs?.[0];
      // まだ同じ局面なら送る
      if (this.closed) return;
      if (cur && cur.game && `${cur.clock?.startAt}:${cur.game.ply}` === key) this.send(msg);
      this.onInfo({ seat, ...info, ms: Date.now() - t0 });
      if (this.lastArgs) this.update(...this.lastArgs);
    };
    if (eng.type === 'http') {
      const body = buildRequest(snap.game, seat, limit - 1000);
      this.onInfo({ seat, thinking: true, engine: 'http' });
      callHttpAI(eng.url, body, Math.max(500, limit - 800)).then((r) => {
        if (r.move !== null) finish({ t: 'move', seat, ply, move: r.move, passOnIllegal: true, final: true }, { engine: 'http', error: r.error });
        else finish({ t: 'pass', seat, ply, reason: r.error || 'パス' }, { engine: 'http', error: r.error || 'パスを返しました' });
      });
    } else {
      this._ensureWorker();
      const id = ++this.reqId;
      const thinkMs = Math.max(100, Math.min(eng.thinkMs || 3000, limit - 800));
      this.onInfo({ seat, thinking: true, engine: 'builtin' });
      // 応答が来なければ（ワーカーが固まった等）作り直してパス扱い
      const watchdog = setTimeout(() => {
        this._killWorker();
        this._resolve?.({ id, move: null, error: '応答なし' });
      }, thinkMs + 4000);
      this._resolve = (d) => {
        if (d.id !== id) return;
        this._resolve = null;
        clearTimeout(watchdog);
        if (d.move != null) finish({ t: 'move', seat, ply, move: d.move, passOnIllegal: true, final: true }, { engine: 'builtin', depth: d.depth, nodes: d.nodes });
        else finish({ t: 'pass', seat, ply, reason: d.error || '合法手なし' }, { engine: 'builtin', error: d.error });
      };
      try { this.worker.postMessage({ id, pos: snap.game.pos, timeMs: thinkMs }); } catch (e) { this._resolve({ id, move: null, error: 'AI を起動できません' }); }
    }
  }

  close() { this._killWorker(); this._resolve = null; this.lastArgs = null; this.closed = true; }
}
