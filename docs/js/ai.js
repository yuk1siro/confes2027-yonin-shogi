// 四人将棋ダブルス ソルバー
// 2チーム対戦なので「自チーム=max / 相手チーム=min」の αβ 探索で扱う。
// 手番は王手優先ルールで動的に決まるため、各ノードで次手番を計算する。
// 反復深化 + 置換表 + キラー/ヒストリ + 静止探索（取る手 / 王手回避）。

import {
  Position, NB, KING, PAWN, SILVER, GOLD, ROOK, TOKIN, NSILVER, DRAGON, HAND_TYPES,
  mTo, mFrom, isDrop, mPromo, mDrop, typeOf, PROMOTE_OF,
} from './engine.js';

const INF = 1 << 29;
export const MATE = 1 << 26;
const MATE_BOUND = MATE - 1000;

// 評価値（点数ルール×100 を基準に微調整）
const PV = [0, 100, 520, 620, 1050, 0, 640, 620, 1300];
const HV = [0, 115, 560, 660, 1150, 0, 0, 0, 0]; // 持ち駒
const ORDER_V = [0, 1, 5, 6, 10, 50, 6, 6, 12];

class Abort extends Error {}

const EXACT = 0, LOWER = 1, UPPER = 2;

export class Solver {
  constructor(ttBits = 20) {
    this.ttMask = (1 << ttBits) - 1;
    const n = 1 << ttBits;
    this.ttKey = new Int32Array(n);
    this.ttMove = new Int32Array(n);
    this.ttVal = new Int32Array(n);
    this.ttDepth = new Int8Array(n).fill(-1);
    this.ttFlag = new Int8Array(n);
    this.moveBuf = [];
    this.scoreBuf = [];
    for (let i = 0; i < 128; i++) { this.moveBuf.push(new Int32Array(1024)); this.scoreBuf.push(new Int32Array(1024)); }
    this.killers = new Int32Array(128 * 2);
    this.history = new Int32Array(4 * 128 * 81);
  }

  /**
   * @param {Position} pos 手番 pos.turn の局面
   * @param {{timeMs?:number, maxDepth?:number, onInfo?:Function}} opt
   * @returns {{move:number|null, score:number, depth:number, nodes:number, pv:number[]}}
   */
  search(pos, opt = {}) {
    const timeMs = opt.timeMs ?? 3000;
    const maxDepth = opt.maxDepth ?? 64;
    this.pos = pos.clone();
    this.pos.sp = 0;
    this.nodes = 0;
    this.start = Date.now();
    this.deadline = this.start + timeMs;
    this.killers.fill(0);
    for (let i = 0; i < this.history.length; i++) this.history[i] >>= 2;

    const me = this.pos.turn;
    const root = this.pos.legalMoves(me);
    if (root.length === 0) return { move: null, score: 0, depth: 0, nodes: 0, pv: [] };
    if (root.length === 1) return { move: root[0], score: 0, depth: 0, nodes: 0, pv: [root[0]] };

    const maxing = (me & 1) === 0;
    let rootMoves = root.map((m) => ({ m, v: 0 }));
    // 初期オーダリング
    rootMoves.forEach((r) => { r.v = this._orderScore(r.m, 0, 0, me); });
    rootMoves.sort((a, b) => b.v - a.v);

    let best = { move: rootMoves[0].m, score: 0, depth: 0 };
    for (let depth = 1; depth <= maxDepth; depth++) {
      let alpha = -INF, beta = INF;
      let iterBest = null, iterScore = maxing ? -INF : INF;
      let completed = 0;
      try {
        for (const r of rootMoves) {
          const m = r.m;
          const pos2 = this.pos;
          const cap = isDrop(m) ? 0 : pos2.board[mTo(m)];
          let v;
          if (cap && typeOf(cap) === KING) v = maxing ? MATE : -MATE;
          else {
            pos2.make(m);
            pos2.setTurn(pos2.nextTurnAfter(me));
            v = this._ab(depth - 1, alpha, beta, 1);
            pos2.unmake();
          }
          r.v = v;
          completed++;
          if (maxing ? v > iterScore : v < iterScore) { iterScore = v; iterBest = m; }
          if (maxing) { if (v > alpha) alpha = v; } else if (v < beta) beta = v;
        }
      } catch (e) {
        if (!(e instanceof Abort)) throw e;
        // 途中打ち切り: 前回の最善手が今回探索済みで、それより良い手が見つかっていれば採用
        if (iterBest !== null && completed > 0) {
          if (iterBest === best.move || (maxing ? iterScore > best.score : iterScore < best.score)) {
            best = { move: iterBest, score: iterScore, depth: best.depth };
          }
        }
        break;
      }
      best = { move: iterBest, score: iterScore, depth };
      // 次反復のため並べ替え（未探索手は後ろ）
      rootMoves.sort((a, b) => (maxing ? b.v - a.v : a.v - b.v));
      if (opt.onInfo) opt.onInfo({ depth, score: this._teamScore(iterScore, me), nodes: this.nodes, timeMs: Date.now() - this.start, move: iterBest });
      if (Math.abs(iterScore) >= MATE_BOUND) break; // 詰みを発見
      if (Date.now() - this.start > timeMs * 0.45) break; // 次の反復は終わらない見込み
    }
    return { move: best.move, score: this._teamScore(best.score, me), depth: best.depth, nodes: this.nodes, pv: [best.move] };
  }

  /** 先手チーム視点の値を手番チーム視点へ */
  _teamScore(v, p) { return (p & 1) === 0 ? v : -v; }

  _checkTime() {
    if ((++this.nodes & 2047) === 0 && Date.now() > this.deadline) throw new Abort();
  }

  _orderScore(m, ttMove, ply, p) {
    if (m === ttMove) return 1 << 28;
    const pos = this.pos;
    let s = 0;
    if (!isDrop(m)) {
      const cap = pos.board[mTo(m)];
      const mover = typeOf(pos.board[mFrom(m)]);
      if (cap) s += (1 << 24) + ORDER_V[typeOf(cap)] * 1024 - ORDER_V[mover];
      if (mPromo(m)) s += 1 << 22;
    }
    if (m === this.killers[ply * 2]) s += 1 << 21;
    else if (m === this.killers[ply * 2 + 1]) s += 1 << 20;
    s += this.history[this._hIdx(m, p)];
    return s;
  }
  _hIdx(m, p) { return (p * 128 + (isDrop(m) ? 81 + mDrop(m) : mFrom(m))) * 81 + mTo(m); }

  _ab(depth, alpha, beta, ply) {
    this._checkTime();
    const pos = this.pos;
    const p = pos.turn;
    const maxing = (p & 1) === 0;
    if (depth <= 0 || ply >= 100) return this._qs(alpha, beta, ply, 0);

    // 置換表
    const idx = pos.hlo & this.ttMask;
    let ttMove = 0;
    if (this.ttKey[idx] === pos.hhi && this.ttDepth[idx] >= 0) {
      ttMove = this.ttMove[idx];
      if (this.ttDepth[idx] >= depth) {
        let v = this.ttVal[idx];
        if (v >= MATE_BOUND) v -= ply; else if (v <= -MATE_BOUND) v += ply;
        const f = this.ttFlag[idx];
        if (f === EXACT) return v;
        if (f === LOWER && v >= beta) return v;
        if (f === UPPER && v <= alpha) return v;
      }
    }

    const moves = this.moveBuf[ply], scores = this.scoreBuf[ply];
    const n = pos.genPseudo(p, moves);
    for (let i = 0; i < n; i++) scores[i] = this._orderScore(moves[i], ttMove, ply, p);

    const a0 = alpha, b0 = beta;
    let best = maxing ? -INF : INF, bestMove = 0, legal = 0;
    const myTeamEnemy = 1 - (p & 1);
    for (let i = 0; i < n; i++) {
      // 選択ソート
      let bi = i;
      for (let j = i + 1; j < n; j++) if (scores[j] > scores[bi]) bi = j;
      const m = moves[bi]; moves[bi] = moves[i]; moves[i] = m;
      const sc = scores[bi]; scores[bi] = scores[i]; scores[i] = sc;

      if (!isDrop(m)) {
        const cap = pos.board[mTo(m)];
        if (cap && typeOf(cap) === KING) return maxing ? MATE - ply : -(MATE - ply);
      }
      pos.make(m);
      if (pos.attacked(pos.kings[p], myTeamEnemy)) { pos.unmake(); continue; }
      legal++;
      pos.setTurn(pos.nextTurnAfter(p));
      const v = this._ab(depth - 1, alpha, beta, ply + 1);
      pos.unmake();
      if (maxing) {
        if (v > best) { best = v; bestMove = m; }
        if (v > alpha) alpha = v;
      } else {
        if (v < best) { best = v; bestMove = m; }
        if (v < beta) beta = v;
      }
      if (alpha >= beta) {
        const isCap = !isDrop(m) && sc >= (1 << 24) && sc < (1 << 28);
        if (!isCap) {
          if (this.killers[ply * 2] !== m) { this.killers[ply * 2 + 1] = this.killers[ply * 2]; this.killers[ply * 2] = m; }
          const h = this._hIdx(m, p);
          this.history[h] = Math.min(this.history[h] + depth * depth, 1 << 19);
        }
        break;
      }
    }

    if (legal === 0) {
      if (pos.inCheck(p)) return maxing ? -(MATE - ply) : MATE - ply; // 詰み
      // パス
      const saved = p;
      pos.setTurn((p + 1) & 3);
      const v = this._ab(depth - 1, alpha, beta, ply + 1);
      pos.setTurn(saved);
      return v;
    }

    // 保存
    let sv = best;
    if (sv >= MATE_BOUND) sv += ply; else if (sv <= -MATE_BOUND) sv -= ply;
    if (this.ttDepth[idx] <= depth || this.ttKey[idx] !== pos.hhi) {
      this.ttKey[idx] = pos.hhi;
      this.ttMove[idx] = bestMove;
      this.ttVal[idx] = sv;
      this.ttDepth[idx] = depth;
      this.ttFlag[idx] = best <= a0 ? UPPER : best >= b0 ? LOWER : EXACT;
    }
    return best;
  }

  _qs(alpha, beta, ply, qd) {
    this._checkTime();
    const pos = this.pos;
    const p = pos.turn;
    const maxing = (p & 1) === 0;
    const inChk = qd < 4 && pos.inCheck(p);
    let best;
    if (!inChk) {
      const stand = evaluate(pos);
      if (qd >= 6 || ply >= 120) return stand;
      if (maxing) { if (stand >= beta) return stand; if (stand > alpha) alpha = stand; }
      else { if (stand <= alpha) return stand; if (stand < beta) beta = stand; }
      best = stand;
    } else best = maxing ? -INF : INF;

    const moves = this.moveBuf[ply], scores = this.scoreBuf[ply];
    const n = pos.genPseudo(p, moves, !inChk);
    for (let i = 0; i < n; i++) scores[i] = this._orderScore(moves[i], 0, ply, p);
    let legal = 0;
    const enemy = 1 - (p & 1);
    for (let i = 0; i < n; i++) {
      let bi = i;
      for (let j = i + 1; j < n; j++) if (scores[j] > scores[bi]) bi = j;
      const m = moves[bi]; moves[bi] = moves[i]; moves[i] = m;
      const sc = scores[bi]; scores[bi] = scores[i]; scores[i] = sc;
      if (!isDrop(m)) {
        const cap = pos.board[mTo(m)];
        if (cap && typeOf(cap) === KING) return maxing ? MATE - ply : -(MATE - ply);
      }
      pos.make(m);
      if (pos.attacked(pos.kings[p], enemy)) { pos.unmake(); continue; }
      legal++;
      pos.setTurn(pos.nextTurnAfter(p));
      const v = this._qs(alpha, beta, ply + 1, qd + 1);
      pos.unmake();
      if (maxing) { if (v > best) best = v; if (v > alpha) alpha = v; }
      else { if (v < best) best = v; if (v < beta) beta = v; }
      if (alpha >= beta) break;
    }
    if (inChk && legal === 0) return maxing ? -(MATE - ply) : MATE - ply;
    return best;
  }
}

/** 静的評価（先手チーム=南北 視点、正が先手有利） */
export function evaluate(pos) {
  const b = pos.board;
  let s = 0;
  // 駒割り
  for (let sq = 0; sq < 81; sq++) {
    const c = b[sq];
    if (!c) continue;
    const v = PV[c & 15];
    s += ((c >> 4) & 1) ? -v : v;
  }
  const handCnt = [0, 0];
  for (let p = 0; p < 4; p++) {
    let hv = 0;
    for (let k = 0; k < 4; k++) {
      const t = HAND_TYPES[k];
      const n = pos.hands[p * 5 + t];
      hv += n * HV[t];
      handCnt[p & 1] += n * (t === PAWN ? 1 : 2);
    }
    s += (p & 1) ? -hv : hv;
  }
  // 玉の安全度
  const danger = [0, 0, 0, 0];
  for (let p = 0; p < 4; p++) {
    if ((pos.out >> p) & 1) continue; // 脱落した対局者（サバイバル）
    const k = pos.kings[p];
    const tm = p & 1, en = 1 - tm;
    let attackedN = 0, escapes = 0, defenders = 0, near = 0;
    for (let d = 0; d < 8; d++) {
      const n = NB[k * 8 + d];
      if (n < 0) continue;
      const c = b[n];
      const att = pos.attacked(n, en);
      if (att) attackedN++;
      if (c && ((c >> 4) & 1) === tm) defenders++;
      else if (!att) escapes++;
    }
    const kx = k % 9, ky = (k / 9) | 0;
    for (let y = Math.max(0, ky - 2); y <= Math.min(8, ky + 2); y++) {
      for (let x = Math.max(0, kx - 2); x <= Math.min(8, kx + 2); x++) {
        const c = b[y * 9 + x];
        if (c && ((c >> 4) & 1) === en) near += (c & 15) === ROOK || (c & 15) === DRAGON ? 2 : 1;
      }
    }
    let dg = attackedN * 45 + near * 28 - defenders * 12;
    if (escapes === 0) dg += 140; else if (escapes === 1) dg += 60;
    if (pos.inCheck(p)) dg += 80;
    dg = Math.max(0, dg) * (1 + handCnt[en] * 0.06);
    danger[p] = dg;
  }
  const t0 = danger[0] + danger[2] + 0.6 * Math.max(danger[0], danger[2]);
  const t1 = danger[1] + danger[3] + 0.6 * Math.max(danger[1], danger[3]);
  s += t1 - t0;
  return s | 0;
}

export { Position };
