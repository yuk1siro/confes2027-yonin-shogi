// 四人将棋ダブルス LAN 対局クライアント — 通信と指し手の送信だけのテンプレート（Node.js 18 以上、依存なし）
//
//   node lan_client.js --server http://192.168.0.10:8080 --seat 2 --name TeamA
//
//   seat: 2=北（先手チームのアルゴリズム） 3=東（後手チームのアルゴリズム）
//
// このファイル1つで動きます。思考部分は think() だけ。今はランダムな合法手（駒を取れる手を優先）を返します。
//
// 流れ
//   1. GET  /api/state                 対局の状態を見て、席が空いていれば POST /api/cmd {t:'sit'} で着席
//   2. GET  /api/turn?seat=..          自分の手番なら局面・持ち駒・合法手・残り時間が返る（100ms ごとに確認）
//   3. POST /api/move {seat, ply, move}  指し手を送る。締切（1手10秒）までなら何度でも送り直せて、最後に送った手が適用される
//
// 局面(req)の形式
//   seat, team(0先手 南北 / 1後手 西東), ply(手数), timeLeftMs(この手の残り時間), turn
//   board  81要素。値 = 対局者*16 + 駒種（0空 1歩 2銀 3金 4飛 5王 6と 7成銀 8竜）、sq = y*9 + x
//          x=0 が9筋（西側）、y=0 が一段目（北側）
//   hands  hands[対局者] = [歩, 銀, 金, 飛]
//   legalMoves  合法手のリスト（下の move と同じ形式）
// 指し手(move)の形式
//   {from: {x, y} | null, to: {x, y}, drop: null | 'P' | 'S' | 'G' | 'R', promote: false}
//   打つ手は from:null で drop に駒の種類

const arg = (k, d) => { const i = process.argv.indexOf('--' + k); return i >= 0 ? process.argv[i + 1] : d; };
const SERVER = arg('server', 'http://localhost:8080').replace(/\/$/, '');
const SEAT = Number(arg('seat', 2));
const NAME = arg('name', 'MyAI');
const SAFETY_MS = 700;        // 締切より少し前に打ち切る（通信の時間を見込む）
const FINAL_AT_END = true;    // 考え終わったら final:true で確定させる（練習用サーバの追加機能。対応しないサーバでは無視されるだけ）
const clientId = 'ai-' + SEAT + '-' + Math.random().toString(36).slice(2, 8);
const SEAT_NAMES = ['南', '西', '北', '東'];

// ───────────────────────── 思考部分（ここを自分のアルゴリズムに置き換える） ─────────────────────────
/**
 * @param req     局面（上の形式）
 * @param submit  async (move, {final}) => 結果。何度呼んでもよく、最後に送った手が採用される
 * @param timeUp  () => boolean  そろそろ打ち切る時間なら true
 *
 * 反復深化なら「深さ1の最善手を submit → 深さ2の最善手を submit → …」とすれば、
 * 時間切れになってもそれまでで一番深く読んだ手が指される。
 * submit は await すること（await しないと、重い計算が終わるまで実際には送信されない）。
 */
async function think(req, submit, timeUp) {
  const moves = req.legalMoves;
  if (moves.length === 0) return null;                    // 指せる手がない → 何も送らない（締切でパス）
  const captures = moves.filter((m) => m.from && req.board[m.to.y * 9 + m.to.x] !== 0);
  const pick = (list) => list[Math.floor(Math.random() * list.length)];

  await submit(pick(moves));                             // まず何か送っておく（保険）
  if (timeUp()) return null;
  return captures.length ? pick(captures) : pick(moves); // 最終的な手を返す（submit 済みなら null でよい）
}
// ──────────────────────────────────────────────────────────────────────────────────

async function api(path, body) {
  const r = await fetch(SERVER + path, body === undefined ? { cache: 'no-store' } : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ clientId, ...body }),
  });
  return r.json();
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 席が空いていれば座る。座っていれば true */
async function ensureSeated() {
  const snap = await api('/api/state?clientId=' + clientId);
  const s = snap.seats[SEAT];
  if (s.owner === clientId) return true;
  const r = await api('/api/cmd', { msg: { t: 'sit', seat: SEAT, name: NAME } });
  if (r.ok) { console.log(`${SEAT_NAMES[SEAT]}に着席しました`); return true; }
  console.log(`着席できません（${r.error}）。待機中…`);
  return false;
}

async function playTurn(req) {
  const startedAt = Date.now();
  const limit = (req.timeLeftMs ?? 10000) - SAFETY_MS;
  const timeUp = () => Date.now() - startedAt >= limit;
  let sent = 0;
  const submit = async (move, opt = {}) => {
    if (Date.now() - startedAt >= limit + SAFETY_MS - 100) return { ok: false, error: '締切後なので送りません' };
    sent++;
    try { return await api('/api/move', { seat: SEAT, ply: req.ply, move, final: !!opt.final }); }
    catch (e) { return { ok: false, error: String(e.message || e) }; }
  };
  let best = null;
  try { best = await think(req, submit, timeUp); } catch (e) { console.error('think でエラー:', e); }
  if (best) await submit(best, { final: FINAL_AT_END }); // null なら何もしない（最後に submit した手が締切で適用される）
  console.log(`${req.ply}手目: 送信${sent}回 ${Date.now() - startedAt}ms`);
}

async function main() {
  console.log(`接続先 ${SERVER} / ${SEAT_NAMES[SEAT]} / ${NAME}`);
  let seated = false, lastPly = -1, lastPhase = '';
  for (;;) {
    try {
      if (!seated) { seated = await ensureSeated(); if (!seated) { await sleep(1000); continue; } }
      const t = await api(`/api/turn?clientId=${clientId}&seat=${SEAT}`);
      if (t.myTurn) {
        if (t.ply !== lastPly) { lastPly = t.ply; await playTurn(t); }
      } else {
        if (!t.seatOwner) seated = false;              // 席を外された・サーバが再起動した → 座り直す
        if (t.phase !== lastPhase) {
          if (t.phase === 'playing') { console.log('対局開始'); lastPly = -1; }
          if (t.phase === 'ended') console.log('終局:', t.result?.reason ?? '');
          lastPhase = t.phase;
        }
      }
    } catch (e) {
      console.log('サーバに接続できません。再試行…', e.message);
      seated = false;
      await sleep(1000);
    }
    await sleep(100);
  }
}
main();
