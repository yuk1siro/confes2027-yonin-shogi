// 対局ルーム（座席・持ち時間・進行）。ブラウザのホストと Node の LAN サーバの両方で使う。
import { Game, SEAT_NAMES, moveFromJSON } from './engine.js';

export const DEFAULT_CONFIG = {
  timed: true,
  humanBankMs: 10 * 60 * 1000, // 人間: 1局10分
  humanByoMs: 5 * 1000,        // 使い切ったら1手5秒
  aiMoveMs: 10 * 1000,         // アルゴリズム: 1手10秒
  gameMs: 25 * 60 * 1000,      // 25分で点数判定
  aiThinkMs: 3000,             // ホストのAIが実際に考える時間
};

// ---- 名前の色・アイコン（外から来る値は必ずここを通す） ----
/** 選べる色（どれも中くらいの明るさ。表示時に CSS でテーマに合わせて明るさを調整する） */
export const NAME_COLORS = ['#c0392b', '#d35400', '#b7950b', '#27ae60', '#16a085', '#2980b9', '#3949ab', '#8e44ad', '#c2185b', '#6d4c41'];
/** 選べるアイコン */
export const NAME_ICONS = ['🐱', '🐶', '🦊', '🐼', '🐸', '🐧', '🦉', '🐉', '🌸', '🍀', '⭐', '🔥', '⚡', '🌙', '🎯', '👑', '🤖', '🍣', '🍙', '♟️'];
/** 色: '#rrggbb' のみ（パレットもこの形式）。それ以外は ''（既定の色） */
export function cleanColor(c) {
  return typeof c === 'string' && /^#[0-9a-fA-F]{6}$/.test(c) ? c.toLowerCase() : '';
}
/** アイコン: プリセット、または制御文字・空白・HTML 記号を含まない短い文字列（1文字=1書記素）のみ。それ以外は '' */
export function cleanIcon(c) {
  if (typeof c !== 'string' || !c) return '';
  if (NAME_ICONS.includes(c)) return c;
  if (c.length > 16 || !/^(?:[^\s\p{Cc}\p{Cf}<>&"'`\\]|\u200d)+$/u.test(c)) return '';
  if (typeof Intl !== 'undefined' && Intl.Segmenter) {
    const n = [...new Intl.Segmenter().segment(c)].length;
    if (n !== 1) return '';
  } else if ([...c].length > 2) return '';
  return c;
}
/** msg などから {color, icon} を取り出す。どちらも無ければ null（＝既存の値を使う） */
function profileOf(msg) {
  if (!msg || (msg.color === undefined && msg.icon === undefined)) return null;
  return { color: cleanColor(msg.color), icon: cleanIcon(msg.icon) };
}

// 座席の種類: 'open'(空席) / 'human'(誰かが着席) / 'ai'(ホストが動かすAI)
export class Match {
  constructor(opts = {}) {
    this.config = { ...DEFAULT_CONFIG, ...(opts.config || {}) };
    this.allowAI = opts.allowAI ?? true;
    // true: アルゴリズムの指し手は締切（1手10秒）まで何度でも送り直せ、最後に送った手が適用される（大会要項どおり）
    //       msg.final=true の手はその場で確定する（練習用の追加機能）
    this.lastMoveWins = opts.lastMoveWins ?? false;
    this.pending = null; // {seat, ply, move, count}
    // true: 接続が切れた人の席に別の人（再起動したクライアント等）が座れる（LAN サーバ用）
    this.takeOfflineSeats = opts.takeOfflineSeats ?? false;
    this.seats = [0, 1, 2, 3].map((i) => ({ kind: 'open', name: '', color: '', icon: '', owner: null, role: i >= 2 ? 'アルゴリズム' : '人間' }));
    this.clients = new Map(); // clientId -> {name, color, icon, online}
    this.phase = 'lobby';
    this.game = null;
    this.version = 0;
    this.clock = null;
    this.listeners = new Set();
    this.message = '';
  }

  onChange(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  _changed() { this.version++; for (const fn of this.listeners) fn(this); }

  /** profile = {color, icon}。省略（undefined/null）なら今の値のまま */
  setClient(id, name, online = true, profile = null) {
    const c = this.clients.get(id) || {};
    const p = profile ? { color: cleanColor(profile.color), icon: cleanIcon(profile.icon) } : { color: c.color || '', icon: c.icon || '' };
    this.clients.set(id, { name: name ?? c.name ?? '', ...p, online });
    this._changed();
  }

  /** 着席する人の色・アイコン（要求に含まれていればそれ、無ければ参加者情報から） */
  _seatProfile(owner, msg) {
    const p = profileOf(msg);
    if (p) return p;
    const c = this.clients.get(owner);
    return { color: cleanColor(c?.color), icon: cleanIcon(c?.icon) };
  }

  /** 要求の処理。admin = ホスト権限。エラー文字列 or null を返す */
  handle(clientId, msg, admin = false) {
    const now = Date.now();
    switch (msg.t) {
      case 'hello':
        this.setClient(clientId, msg.name || 'ゲスト', true, profileOf(msg));
        return null;
      case 'sit': {
        const s = this.seats[msg.seat];
        if (!s) return '座席が不正です';
        const offline = this.takeOfflineSeats && s.kind === 'human' && this.clients.get(s.owner)?.online === false;
        if (s.kind !== 'open' && !offline && !(s.kind === 'human' && s.owner === clientId)) return 'その席は埋まっています';
        this.seats[msg.seat] = { ...s, kind: 'human', owner: clientId, name: msg.name || this.clients.get(clientId)?.name || 'プレイヤー', ...this._seatProfile(clientId, msg), engine: String(msg.engine || '').slice(0, 20) };
        this._changed();
        return null;
      }
      case 'leave': {
        const s = this.seats[msg.seat];
        if (!s) return '座席が不正です';
        if (!admin && s.owner !== clientId) return '自分の席ではありません';
        this.seats[msg.seat] = { ...s, kind: 'open', owner: null, name: '', color: '', icon: '' };
        this._changed();
        return null;
      }
      case 'setSeat': {
        if (!admin) return '権限がありません';
        const s = this.seats[msg.seat];
        if (!s) return '座席が不正です';
        if (msg.kind === 'ai') {
          if (!this.allowAI) return 'このサーバではAI席は使えません（solver クライアントを接続してください）';
          this.seats[msg.seat] = { ...s, kind: 'ai', owner: null, name: 'AI', color: '', icon: '' };
        } else if (msg.kind === 'open') this.seats[msg.seat] = { ...s, kind: 'open', owner: null, name: '', color: '', icon: '' };
        else if (msg.kind === 'human') this.seats[msg.seat] = { ...s, kind: 'human', owner: msg.owner ?? clientId, name: msg.name || this.clients.get(msg.owner ?? clientId)?.name || 'プレイヤー', ...this._seatProfile(msg.owner ?? clientId, msg), engine: String(msg.engine || '').slice(0, 20) };
        this._changed();
        return null;
      }
      case 'config':
        if (!admin) return '権限がありません';
        if (this.phase === 'playing') return '対局中は変更できません';
        this.config = { ...this.config, ...msg.config };
        this._changed();
        return null;
      case 'start':
        if (!admin) return '権限がありません';
        if (this.seats.some((s) => s.kind === 'open')) return '空席があります（AI を割り当てるか着席してください）';
        this.start(now);
        return null;
      case 'reset':
        if (!admin) return '権限がありません';
        this.phase = 'lobby'; this.game = null; this.clock = null; this.message = ''; this.pending = null;
        this._changed();
        return null;
      case 'resign': {
        if (this.phase !== 'playing') return '対局中ではありません';
        const s = this.seats[msg.seat];
        if (!s || (s.owner !== clientId && !admin)) return '自分の席ではありません';
        this.game._end(msg.seat, '投了');
        this._finish();
        return null;
      }
      case 'move': {
        if (this.phase !== 'playing') return '対局中ではありません';
        const seat = msg.seat;
        const s = this.seats[seat];
        if (!s) return '座席が不正です';
        const isAiSeat = s.kind === 'ai' && admin;
        if (!isAiSeat && !(s.kind === 'human' && s.owner === clientId)) return '自分の席ではありません';
        if (this.game.turn !== seat) return '手番ではありません';
        if (msg.ply != null && msg.ply !== this.game.ply) return '局面が更新されています';
        let m;
        try { m = moveFromJSON(msg.move); } catch { m = null; }
        if (this.lastMoveWins && !this._isHumanSeat(seat) && this.config.timed) {
          // 締切までは保留して上書き。適用は tick()（締切）か final のとき
          if (this.clock.deadline && now >= this.clock.deadline) return '時間切れです';
          this.pending = { seat, ply: this.game.ply, move: m, count: (this.pending?.count || 0) + 1 };
          if (msg.final) this._applyPending(now);
          else this._changed();
          return null;
        }
        if (m === null) return '指し手の形式が不正です';
        const ok = this.game.play(m);
        if (!ok) {
          // ルール: アルゴリズムが指せない手を返した場合はパス
          if (s.kind === 'ai' || (msg.passOnIllegal && !this._isHumanSeat(seat))) { this._passCurrent('不正な手', now); return `${SEAT_NAMES[seat]}のAIが不正な手を返したためパスになりました`; }
          return '指せない手です';
        }
        this._afterTurn(seat, now);
        return null;
      }
      case 'pass': {
        // アルゴリズム席のみ（通信エラー・応答なし等をルールどおりパスとして扱う）
        if (this.phase !== 'playing') return '対局中ではありません';
        const seat = msg.seat;
        const s = this.seats[seat];
        if (!s || this._isHumanSeat(seat)) return 'パスできません';
        if (!((s.kind === 'ai' && admin) || (s.kind === 'human' && s.owner === clientId))) return '自分の席ではありません';
        if (this.game.turn !== seat) return '手番ではありません';
        if (msg.ply != null && msg.ply !== this.game.ply) return '局面が更新されています';
        this._passCurrent(String(msg.reason || 'パス').slice(0, 30), now);
        return null;
      }
      default:
        return '不明な要求です';
    }
  }

  start(now = Date.now()) {
    this.game = new Game();
    this.phase = 'playing';
    this.message = '';
    const c = this.config;
    this.clock = {
      startAt: now,
      gameDeadline: c.timed ? now + c.gameMs : null,
      bank: [c.humanBankMs, c.humanBankMs, c.humanBankMs, c.humanBankMs],
      turnStart: now,
      deadline: null,
    };
    this._setDeadline(now);
    this._changed();
  }

  _isHumanSeat(seat) { return this.seats[seat].role === '人間'; }

  /** 保留中の指し手を適用（指せない手・形式不正ならパス） */
  _applyPending(now) {
    const p = this.pending;
    this.pending = null;
    if (!p || p.seat !== this.game.turn || p.ply !== this.game.ply) return false;
    if (p.move === null || !this.game.play(p.move)) { this._passCurrent('不正な手', now); return true; }
    this._afterTurn(p.seat, now);
    return true;
  }

  _setDeadline(now) {
    this.pending = null;
    const ck = this.clock, c = this.config;
    ck.turnStart = now;
    if (!c.timed || this.game.over) { ck.deadline = null; return; }
    const seat = this.game.turn;
    ck.deadline = this._isHumanSeat(seat) ? now + ck.bank[seat] + c.humanByoMs : now + c.aiMoveMs;
  }

  _consume(seat, now) {
    if (!this.config.timed) return;
    if (this._isHumanSeat(seat)) {
      const used = now - this.clock.turnStart;
      this.clock.bank[seat] = Math.max(0, this.clock.bank[seat] - used);
    }
  }

  _afterTurn(seat, now) {
    this._consume(seat, now);
    if (this.game.over) { this._finish(); return; }
    this._setDeadline(now);
    this._changed();
  }

  _passCurrent(reason, now) {
    const seat = this.game.turn;
    this.game.pass(reason);
    this._afterTurn(seat, now);
  }

  _finish() {
    this.phase = 'ended';
    if (this.clock) this.clock.deadline = null;
    this._changed();
  }

  /** 定期的に呼ぶ（時間切れ判定） */
  tick(now = Date.now()) {
    if (this.phase !== 'playing' || !this.config.timed) return;
    const ck = this.clock;
    if (ck.gameDeadline && now >= ck.gameDeadline) {
      this.game.endByScore();
      this._finish();
      return;
    }
    if (ck.deadline && now >= ck.deadline) {
      if (this.pending && this._applyPending(now)) return;
      const seat = this.game.turn;
      if (this._isHumanSeat(seat)) this.clock.bank[seat] = 0;
      this.game.pass('時間切れ');
      if (this.game.over) { this._finish(); return; }
      this._setDeadline(now);
      this._changed();
    }
  }

  /** ホストのページ再読込で対局を引き継ぐための保存用データ */
  serialize() {
    return {
      config: this.config, allowAI: this.allowAI, seats: this.seats, phase: this.phase,
      clients: [...this.clients.entries()], game: this.game ? this.game.toJSON() : null,
      clock: this.clock, version: this.version,
    };
  }

  static restore(d) {
    const m = new Match({ allowAI: d.allowAI, config: d.config });
    m.seats = d.seats.map((s) => ({ ...s }));
    for (const [id, c] of d.clients || []) m.clients.set(id, { ...c, online: false });
    m.phase = d.phase;
    m.game = d.game ? Game.fromJSON(d.game) : null;
    if (m.phase !== 'lobby' && !m.game) m.phase = 'lobby';
    m.clock = d.clock;
    m.version = (d.version || 0) + 1;
    return m;
  }

  snapshot() {
    return {
      v: this.version,
      now: Date.now(),
      phase: this.phase,
      config: this.config,
      allowAI: this.allowAI,
      seats: this.seats.map((s) => ({ ...s, online: s.owner ? this.clients.get(s.owner)?.online ?? false : null })),
      clients: [...this.clients.entries()].map(([id, c]) => ({ id, ...c })),
      game: this.game ? this.game.toJSON() : null,
      clock: this.clock,
      // 送り直しの回数だけ公開（指し手の中身は締切まで秘密）
      pending: this.pending ? { seat: this.pending.seat, count: this.pending.count } : null,
      message: this.message,
    };
  }
}

export { SEAT_NAMES };
