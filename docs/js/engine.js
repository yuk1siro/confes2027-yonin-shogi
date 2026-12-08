// 四人将棋（ダブルス） ゲームエンジン
// 中国地区高専コンピュータフェスティバル2027 競技部門ルール準拠
//
// 座標: sq = y*9 + x。x=0 が 9筋(左)、y=0 が 一段目(上=北)。
// 対局者: 0=南(先手・人間) 1=西(後手・人間) 2=北(先手・アルゴリズム) 3=東(後手・アルゴリズム)
// 手番は 南→西→北→東 (0→1→2→3) の時計回り。チーム = p & 1 (0:先手 南北 / 1:後手 西東)

export const SEAT_NAMES = ['南', '西', '北', '東'];
export const TEAM_NAMES = ['先手', '後手'];

export const EMPTY = 0, PAWN = 1, SILVER = 2, GOLD = 3, ROOK = 4, KING = 5, TOKIN = 6, NSILVER = 7, DRAGON = 8;
export const PIECE_NAMES = ['', '歩', '銀', '金', '飛', '王', 'と', '成銀', '竜'];
export const PIECE_LETTERS = ['', 'P', 'S', 'G', 'R', 'K', '+P', '+S', '+R'];
export const PROMOTE_OF = [0, TOKIN, NSILVER, 0, DRAGON, 0, 0, 0, 0];
export const UNPROMOTE_OF = [0, PAWN, SILVER, GOLD, ROOK, KING, PAWN, SILVER, ROOK];
/** 25分終了時の点数 */
export const SCORE_VALUE = [0, 1, 5, 6, 10, 0, 6, 6, 12];
export const HAND_TYPES = [PAWN, SILVER, GOLD, ROOK];

export const team = (p) => p & 1;
export const ownerOf = (c) => c >> 4;
export const typeOf = (c) => c & 15;
export const mkCell = (p, t) => (p << 4) | t;

// 8方向 (dx,dy)
export const DIRS = [[0, -1], [1, -1], [1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1]];
const ORTHO = [0, 2, 4, 6];

/** 対局者 p から見た局所座標 (前 = (0,-1)) を盤座標へ */
export function rot(p, lx, ly) {
  switch (p) {
    case 0: return [lx, ly];
    case 1: return [-ly, lx];   // 西: 前方 = 東
    case 2: return [-lx, -ly];  // 北: 前方 = 南
    default: return [ly, -lx];  // 東: 前方 = 西
  }
}

const GOLD_STEPS = [[-1, -1], [0, -1], [1, -1], [-1, 0], [1, 0], [0, 1]];
const LOCAL_STEPS = {
  [PAWN]: [[0, -1]],
  [SILVER]: [[-1, -1], [0, -1], [1, -1], [-1, 1], [1, 1]],
  [GOLD]: GOLD_STEPS,
  [TOKIN]: GOLD_STEPS,
  [NSILVER]: GOLD_STEPS,
  [KING]: [[-1, -1], [0, -1], [1, -1], [-1, 0], [1, 0], [-1, 1], [0, 1], [1, 1]],
  [ROOK]: [],
  [DRAGON]: [[-1, -1], [1, -1], [-1, 1], [1, 1]],
};
export const isSlider = (t) => t === ROOK || t === DRAGON;

const dirIndex = (dx, dy) => DIRS.findIndex((d) => d[0] === dx && d[1] === dy);

/** STEP_DIRS[p][type] = 1マス移動できる方向インデックス */
export const STEP_DIRS = [];
/** ATTACK_MASK[p][type] = 1マス移動方向のビットマスク */
export const ATTACK_MASK = [];
for (let p = 0; p < 4; p++) {
  STEP_DIRS.push([]);
  ATTACK_MASK.push(new Int32Array(9));
  for (let t = 0; t <= 8; t++) {
    const steps = LOCAL_STEPS[t] || [];
    const ds = steps.map(([lx, ly]) => { const [dx, dy] = rot(p, lx, ly); return dirIndex(dx, dy); });
    STEP_DIRS[p].push(ds);
    ATTACK_MASK[p][t] = ds.reduce((m, d) => m | (1 << d), 0);
  }
}

/** NB[sq*8+d] = 隣接マス or -1 */
export const NB = new Int8Array(81 * 8);
for (let sq = 0; sq < 81; sq++) {
  const x = sq % 9, y = (sq / 9) | 0;
  for (let d = 0; d < 8; d++) {
    const nx = x + DIRS[d][0], ny = y + DIRS[d][1];
    NB[sq * 8 + d] = nx >= 0 && nx < 9 && ny >= 0 && ny < 9 ? ny * 9 + nx : -1;
  }
}

/** 自分から見て奥3段 */
export function inZone(p, sq) {
  const x = sq % 9, y = (sq / 9) | 0;
  switch (p) {
    case 0: return y <= 2;
    case 1: return x >= 6;
    case 2: return y >= 6;
    default: return x <= 2;
  }
}
/** 自分から見て一番奥の段 */
export function isLastRank(p, sq) {
  const x = sq % 9, y = (sq / 9) | 0;
  switch (p) {
    case 0: return y === 0;
    case 1: return x === 8;
    case 2: return y === 8;
    default: return x === 0;
  }
}
/** 対局者から見た「縦の列」(二歩判定用) */
export const lineOf = (p, sq) => ((p & 1) === 0 ? sq % 9 : (sq / 9) | 0);

// ---- 指し手のエンコード ----
// bit0-6 from (127=打) / bit7-13 to / bit14 成 / bit15-18 打つ駒
export const DROP_FROM = 127;
export const mkMove = (from, to, promo) => from | (to << 7) | (promo ? 1 << 14 : 0);
export const mkDrop = (type, to) => DROP_FROM | (to << 7) | (type << 15);
export const mFrom = (m) => m & 127;
export const mTo = (m) => (m >> 7) & 127;
export const mPromo = (m) => (m >> 14) & 1;
export const mDrop = (m) => (m >> 15) & 15;
export const isDrop = (m) => (m & 127) === DROP_FROM;

// ---- Zobrist ハッシュ ----
let seed = 0x9e3779b9;
function rnd32() { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return seed | 0; }
const Z_SQ_LO = new Int32Array(81 * 64), Z_SQ_HI = new Int32Array(81 * 64);
const Z_HAND_LO = new Int32Array(20 * 20), Z_HAND_HI = new Int32Array(20 * 20);
const Z_TURN_LO = new Int32Array(4), Z_TURN_HI = new Int32Array(4);
for (let i = 0; i < Z_SQ_LO.length; i++) { Z_SQ_LO[i] = rnd32(); Z_SQ_HI[i] = rnd32(); }
for (let i = 0; i < Z_HAND_LO.length; i++) { Z_HAND_LO[i] = rnd32(); Z_HAND_HI[i] = rnd32(); }
for (let i = 0; i < 4; i++) { Z_TURN_LO[i] = rnd32(); Z_TURN_HI[i] = rnd32(); }

const UNDO_SIZE = 5;

export class Position {
  constructor() {
    this.board = new Uint8Array(81);
    this.hands = new Uint8Array(20); // p*5 + type
    this.kings = new Int8Array(4);
    this.turn = 0;
    this.out = 0; // 脱落した対局者のビット（サバイバルモード）
    this.hlo = 0; this.hhi = 0;
    this.stack = new Int32Array(UNDO_SIZE * 512);
    this.sp = 0;
  }

  static initial() {
    const pos = new Position();
    // 南 (先手・人間) から見た配置を各対局者に回転して置く
    const layout = [
      // [局所x(-4..4), 局所y(=4が自陣最下段), type]
      [-2, 4, SILVER], [-1, 4, GOLD], [0, 4, KING], [1, 4, GOLD], [2, 4, SILVER],
      [-1, 3, PAWN], [0, 3, ROOK], [1, 3, PAWN],
      [0, 2, PAWN],
    ];
    for (let p = 0; p < 4; p++) {
      for (const [lx, ly, t] of layout) {
        const [dx, dy] = rot(p, lx, ly);
        const sq = (dy + 4) * 9 + (dx + 4);
        pos.board[sq] = mkCell(p, t);
        if (t === KING) pos.kings[p] = sq;
      }
    }
    pos.turn = 0;
    pos.rehash();
    return pos;
  }

  clone() {
    const p = new Position();
    p.board.set(this.board); p.hands.set(this.hands); p.kings.set(this.kings);
    p.turn = this.turn; p.out = this.out; p.hlo = this.hlo; p.hhi = this.hhi;
    return p;
  }

  rehash() {
    let lo = 0, hi = 0;
    for (let sq = 0; sq < 81; sq++) {
      const c = this.board[sq];
      if (c) { lo ^= Z_SQ_LO[sq * 64 + c]; hi ^= Z_SQ_HI[sq * 64 + c]; }
    }
    for (let i = 0; i < 20; i++) {
      const n = this.hands[i];
      if (n) { lo ^= Z_HAND_LO[i * 20 + n]; hi ^= Z_HAND_HI[i * 20 + n]; }
    }
    lo ^= Z_TURN_LO[this.turn]; hi ^= Z_TURN_HI[this.turn];
    this.hlo = lo; this.hhi = hi;
  }

  _setCell(sq, c) {
    const old = this.board[sq];
    if (old) { this.hlo ^= Z_SQ_LO[sq * 64 + old]; this.hhi ^= Z_SQ_HI[sq * 64 + old]; }
    this.board[sq] = c;
    if (c) { this.hlo ^= Z_SQ_LO[sq * 64 + c]; this.hhi ^= Z_SQ_HI[sq * 64 + c]; }
  }
  _addHand(i, delta) {
    const n = this.hands[i];
    if (n) { this.hlo ^= Z_HAND_LO[i * 20 + n]; this.hhi ^= Z_HAND_HI[i * 20 + n]; }
    const nn = n + delta;
    this.hands[i] = nn;
    if (nn) { this.hlo ^= Z_HAND_LO[i * 20 + nn]; this.hhi ^= Z_HAND_HI[i * 20 + nn]; }
  }
  setTurn(t) {
    this.hlo ^= Z_TURN_LO[this.turn] ^ Z_TURN_LO[t];
    this.hhi ^= Z_TURN_HI[this.turn] ^ Z_TURN_HI[t];
    this.turn = t;
  }

  /** 手番の対局者が指す。手番は変更しない（呼び出し側で setTurn）。 */
  make(m) {
    const p = this.turn;
    const s = this.sp; this.sp += UNDO_SIZE;
    const st = this.stack;
    st[s] = m; st[s + 2] = this.turn; st[s + 3] = this.hlo; st[s + 4] = this.hhi;
    const to = mTo(m);
    if (isDrop(m)) {
      const t = mDrop(m);
      st[s + 1] = 0;
      this._setCell(to, mkCell(p, t));
      this._addHand(p * 5 + t, -1);
    } else {
      const from = mFrom(m);
      const c = this.board[from];
      const cap = this.board[to];
      st[s + 1] = cap;
      if (cap) {
        const ct = typeOf(cap);
        if (ct !== KING) this._addHand(p * 5 + UNPROMOTE_OF[ct], 1);
      }
      let t = typeOf(c);
      if (mPromo(m)) t = PROMOTE_OF[t];
      this._setCell(from, 0);
      this._setCell(to, mkCell(p, t));
      if (t === KING) this.kings[p] = to;
    }
  }

  unmake() {
    this.sp -= UNDO_SIZE;
    const s = this.sp, st = this.stack;
    const m = st[s], cap = st[s + 1], prevTurn = st[s + 2];
    const to = mTo(m);
    const p = prevTurn;
    if (isDrop(m)) {
      this.board[to] = 0;
      this.hands[p * 5 + mDrop(m)]++;
    } else {
      const from = mFrom(m);
      const c = this.board[to];
      let t = typeOf(c);
      if (mPromo(m)) t = UNPROMOTE_OF[t];
      this.board[from] = mkCell(p, t);
      this.board[to] = cap;
      if (cap) {
        const ct = typeOf(cap);
        if (ct !== KING) this.hands[p * 5 + UNPROMOTE_OF[ct]]--;
      }
      if (t === KING) this.kings[p] = from;
    }
    this.turn = prevTurn; this.hlo = st[s + 3]; this.hhi = st[s + 4];
  }

  /** sq がチーム byTeam の駒に利かされているか */
  attacked(sq, byTeam) {
    const b = this.board;
    const base = sq * 8;
    for (let d = 0; d < 8; d++) {
      const n = NB[base + d];
      if (n < 0) continue;
      const c = b[n];
      if (!c) continue;
      const o = c >> 4;
      if ((o & 1) !== byTeam) continue;
      if ((ATTACK_MASK[o][c & 15] >> ((d + 4) & 7)) & 1) return true;
    }
    for (let i = 0; i < 4; i++) {
      const d = ORTHO[i];
      let n = sq;
      for (;;) {
        n = NB[n * 8 + d];
        if (n < 0) break;
        const c = b[n];
        if (c) {
          const t = c & 15;
          if (((c >> 4) & 1) === byTeam && (t === ROOK || t === DRAGON)) return true;
          break;
        }
      }
    }
    return false;
  }

  inCheck(p) { return !((this.out >> p) & 1) && this.attacked(this.kings[p], 1 - (p & 1)); }
  isOut(p) { return ((this.out >> p) & 1) === 1; }
  outCount() { let n = 0; for (let p = 0; p < 4; p++) n += (this.out >> p) & 1; return n; }

  /** 対局者 p を脱落させる（盤上の駒と持ち駒を取り除く）。サバイバルモード用 */
  eliminate(p) {
    for (let sq = 0; sq < 81; sq++) if (this.board[sq] && (this.board[sq] >> 4) === p) this.board[sq] = 0;
    for (const t of HAND_TYPES) this.hands[p * 5 + t] = 0;
    this.out |= 1 << p;
    this.rehash();
  }

  /** 擬似合法手を out に書き込み、個数を返す */
  genPseudo(p, out, capturesOnly = false) {
    const b = this.board;
    const tm = p & 1;
    let n = 0;
    for (let sq = 0; sq < 81; sq++) {
      const c = b[sq];
      if (!c || (c >> 4) !== p) continue;
      const t = c & 15;
      const sd = STEP_DIRS[p][t];
      for (let i = 0; i < sd.length; i++) {
        const to = NB[sq * 8 + sd[i]];
        if (to < 0) continue;
        const tc = b[to];
        if (tc) { if (((tc >> 4) & 1) === tm) continue; }
        else if (capturesOnly) continue;
        n = this._addBoardMove(p, t, sq, to, out, n);
      }
      if (t === ROOK || t === DRAGON) {
        for (let i = 0; i < 4; i++) {
          const d = ORTHO[i];
          let to = sq;
          for (;;) {
            to = NB[to * 8 + d];
            if (to < 0) break;
            const tc = b[to];
            if (tc) {
              if (((tc >> 4) & 1) !== tm) n = this._addBoardMove(p, t, sq, to, out, n);
              break;
            }
            if (!capturesOnly) n = this._addBoardMove(p, t, sq, to, out, n);
          }
        }
      }
    }
    if (capturesOnly) return n;
    // 打つ手
    const h = p * 5;
    let pawnLines = -1;
    for (let k = 0; k < 4; k++) {
      const t = HAND_TYPES[k];
      if (!this.hands[h + t]) continue;
      if (t === PAWN) {
        pawnLines = 0;
        for (let sq = 0; sq < 81; sq++) if (b[sq] === mkCell(p, PAWN)) pawnLines |= 1 << lineOf(p, sq);
      }
      for (let to = 0; to < 81; to++) {
        if (b[to]) continue;
        if (t === PAWN && (isLastRank(p, to) || ((pawnLines >> lineOf(p, to)) & 1))) continue;
        out[n++] = mkDrop(t, to);
      }
    }
    return n;
  }

  _addBoardMove(p, t, from, to, out, n) {
    if (PROMOTE_OF[t] && (inZone(p, from) || inZone(p, to))) {
      out[n++] = mkMove(from, to, true);
      if (!(t === PAWN && isLastRank(p, to))) out[n++] = mkMove(from, to, false);
    } else {
      out[n++] = mkMove(from, to, false);
    }
    return n;
  }

  /** 手番 p の手 m が自玉に王手をかけたままにならないか（m は p の擬似合法手） */
  isLegalFor(p, m) {
    const saved = this.turn;
    if (saved !== p) this.setTurn(p);
    this.make(m);
    const ok = !this.attacked(this.kings[p], 1 - (p & 1));
    this.unmake();
    if (saved !== p) this.setTurn(saved);
    return ok;
  }

  legalMoves(p = this.turn) {
    const buf = new Int32Array(1024);
    const n = this.genPseudo(p, buf);
    const res = [];
    for (let i = 0; i < n; i++) if (this.isLegalFor(p, buf[i])) res.push(buf[i]);
    return res;
  }

  hasLegalMove(p) {
    const buf = new Int32Array(1024);
    const n = this.genPseudo(p, buf);
    for (let i = 0; i < n; i++) if (this.isLegalFor(p, buf[i])) return true;
    return false;
  }

  /** mover が指した直後の手番候補（王手優先、なければ時計回り次）。パス判定は含まない。 */
  nextTurnAfter(mover) {
    for (let i = 1; i <= 3; i++) {
      const q = (mover + i) & 3;
      if (this.inCheck(q)) return q;
    }
    return (mover + 1) & 3;
  }

  teamScore(tm) {
    let s = 0;
    for (let sq = 0; sq < 81; sq++) {
      const c = this.board[sq];
      if (c && ((c >> 4) & 1) === tm) s += SCORE_VALUE[c & 15];
    }
    for (let p = tm; p < 4; p += 2) for (const t of HAND_TYPES) s += this.hands[p * 5 + t] * SCORE_VALUE[t];
    return s;
  }

  toJSON() {
    const hands = [];
    for (let p = 0; p < 4; p++) hands.push(HAND_TYPES.map((t) => this.hands[p * 5 + t]));
    const j = { board: Array.from(this.board), hands, turn: this.turn };
    if (this.out) j.out = this.out;
    return j;
  }

  static fromJSON(j) {
    const pos = new Position();
    pos.board.set(j.board);
    for (let p = 0; p < 4; p++) HAND_TYPES.forEach((t, i) => { pos.hands[p * 5 + t] = j.hands[p][i]; });
    for (let sq = 0; sq < 81; sq++) {
      const c = pos.board[sq];
      if (c && (c & 15) === KING) pos.kings[c >> 4] = sq;
    }
    pos.turn = j.turn;
    pos.out = (j.out | 0) & 15;
    pos.rehash();
    return pos;
  }
}

// ---- 表記 ----
const ZEN = ['０', '１', '２', '３', '４', '５', '６', '７', '８', '９'];
const KAN = ['', '一', '二', '三', '四', '五', '六', '七', '八', '九'];
export const sqFile = (sq) => 9 - (sq % 9);
export const sqRank = (sq) => ((sq / 9) | 0) + 1;
export const sqName = (sq) => ZEN[sqFile(sq)] + KAN[sqRank(sq)];

export function moveToString(pos, m, p = pos.turn) {
  const to = mTo(m);
  let s = SEAT_NAMES[p] + ' ' + sqName(to);
  if (isDrop(m)) return s + PIECE_NAMES[mDrop(m)] + '打';
  const from = mFrom(m);
  const t = typeOf(pos.board[from]);
  s += PIECE_NAMES[t];
  if (mPromo(m)) s += '成';
  else if (PROMOTE_OF[t] && (inZone(p, from) || inZone(p, to))) s += '不成';
  return s + `(${sqFile(from)}${sqRank(from)})`;
}

/** API 用 JSON 形式 {from:{x,y}|null, to:{x,y}, drop:'P'|'S'|'G'|'R'|null, promote:bool} */
export function moveToJSON(m) {
  const to = mTo(m);
  const j = { from: null, to: { x: to % 9, y: (to / 9) | 0 }, drop: null, promote: !!mPromo(m) };
  if (isDrop(m)) j.drop = PIECE_LETTERS[mDrop(m)];
  else { const f = mFrom(m); j.from = { x: f % 9, y: (f / 9) | 0 }; }
  return j;
}
export function moveFromJSON(j) {
  if (typeof j === 'number') return j;
  const to = j.to.y * 9 + j.to.x;
  if (j.drop) return mkDrop(PIECE_LETTERS.indexOf(j.drop), to);
  return mkMove(j.from.y * 9 + j.from.x, to, !!j.promote);
}

// ---- 対局進行（ルール判定込み） ----
export class Game {
  /** @param opts.survival サバイバル: 詰んだ人は脱落して続行、ペアが2人とも脱落したチームの負け */
  /** @param opts.absent 不在の席（2〜3人で遊ぶとき）。駒を置かず手番も飛ばす */
  constructor(pos = Position.initial(), opts = {}) {
    this.pos = pos;
    this.survival = !!opts.survival;
    this.ply = 0;
    this.over = false;
    this.result = null; // {loserSeat, winnerTeam, reason}
    this.log = [];
    this.lastMove = null; // {from,to,seat}
    const absent = (opts.absent || []).filter((p) => p >= 0 && p < 4 && !pos.isOut(p));
    if (absent.length) {
      for (const p of absent) pos.eliminate(p);
      this.log.push(`不在: ${absent.map((p) => SEAT_NAMES[p]).join('・')}（${4 - pos.outCount()}人で対局）`);
      let t = pos.turn;
      while (pos.isOut(t)) t = (t + 1) & 3;
      pos.setTurn(t);
    }
  }

  static fromJSON(j) {
    const g = new Game(Position.fromJSON(j.pos), { survival: j.survival });
    g.ply = j.ply; g.over = j.over; g.result = j.result; g.log = j.log || []; g.lastMove = j.lastMove || null;
    return g;
  }
  toJSON() {
    const j = { pos: this.pos.toJSON(), ply: this.ply, over: this.over, result: this.result, log: this.log, lastMove: this.lastMove };
    if (this.survival) j.survival = true;
    return j;
  }

  get turn() { return this.pos.turn; }

  /** 合法なら適用して true */
  play(m) {
    if (this.over) return false;
    const pos = this.pos, p = pos.turn;
    const legal = pos.legalMoves(p);
    if (!legal.includes(m)) return false;
    const text = moveToString(pos, m, p);
    const captured = isDrop(m) ? 0 : pos.board[mTo(m)];
    pos.make(m);
    pos.sp = 0; // 履歴は保持しない
    this.ply++;
    this.lastMove = { from: isDrop(m) ? -1 : mFrom(m), to: mTo(m), seat: p };
    this.log.push(text);
    if (captured && typeOf(captured) === KING) {
      if (!this.survival) { this._end(ownerOf(captured), '王を取られた'); return true; }
      if (this._knockOut(ownerOf(captured), '王を取られた')) return true;
    }
    this._advance(p, false);
    return true;
  }

  /** 現在の手番をパス（時間切れ等） */
  pass(reason = 'パス') {
    if (this.over) return;
    const p = this.pos.turn;
    this.log.push(`${SEAT_NAMES[p]} パス（${reason}）`);
    this.ply++;
    this._advance(p, true);
  }

  _advance(mover, passed) {
    const pos = this.pos;
    // 詰み判定（指した直後、王手がかかっている全員）
    if (!passed) {
      for (let i = 1; i <= 4; i++) {
        const q = (mover + i) & 3;
        if (pos.inCheck(q) && !pos.hasLegalMove(q)) {
          if (!this.survival) { this._end(q, '詰み'); return; }
          if (this._knockOut(q, '詰み')) return;
          // 駒が消えて王手の状況が変わるので最初から確認し直す
          i = 0;
        }
      }
    }
    // 王手がかかっている対局者を優先
    for (let i = 1; i <= 3; i++) {
      const q = (mover + i) & 3;
      if (pos.inCheck(q)) { pos.setTurn(q); return; }
    }
    // 時計回り。合法手がなければパス
    for (let i = 1; i <= 4; i++) {
      const q = (mover + i) & 3;
      if (pos.isOut(q)) continue; // 脱落した人は飛ばす
      if (pos.hasLegalMove(q)) { pos.setTurn(q); return; }
      this.log.push(`${SEAT_NAMES[q]} パス（合法手なし）`);
    }
    this._end(-1, '全員合法手なし');
  }

  /** サバイバル: q を脱落させる。ペアも脱落済みならそのチームの負けで終局して true */
  _knockOut(q, reason) {
    this.pos.eliminate(q);
    const partner = (q + 2) & 3;
    if (this.pos.isOut(partner)) {
      this._end(q, `${reason}（${TEAM_NAMES[team(q)]}チーム全員脱落）`);
      return true;
    }
    this.log.push(`${SEAT_NAMES[q]} ${reason} → 脱落`);
    return false;
  }

  /** 時間切れ（25分）で点数判定 */
  endByScore() {
    if (this.over) return;
    const s0 = this.pos.teamScore(0), s1 = this.pos.teamScore(1);
    this.over = true;
    this.result = { loserSeat: -1, winnerTeam: s0 > s1 ? 0 : 1, reason: `25分経過・点数判定 (先手${s0} - 後手${s1})`, scores: [s0, s1] };
    this.log.push('終局: ' + this.result.reason);
  }

  _end(loserSeat, reason) {
    this.over = true;
    let winnerTeam;
    if (loserSeat < 0) {
      const s0 = this.pos.teamScore(0), s1 = this.pos.teamScore(1);
      winnerTeam = s0 > s1 ? 0 : 1;
    } else winnerTeam = 1 - team(loserSeat);
    this.result = {
      loserSeat, winnerTeam,
      reason: loserSeat >= 0 ? `${SEAT_NAMES[loserSeat]}が${reason}` : reason,
      scores: [this.pos.teamScore(0), this.pos.teamScore(1)],
    };
    this.log.push(`終局: ${this.result.reason} → ${TEAM_NAMES[winnerTeam]}チームの勝ち`);
  }
}
