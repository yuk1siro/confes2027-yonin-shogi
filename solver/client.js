// ソルバー HTTP クライアント（LAN サーバ server/server.js に接続してアルゴリズム席を担当）
//   node solver/client.js --server http://192.168.0.10:8080 --seat 2 --time 8000 [--name MyAI]
// seat: 0=南 1=西 2=北(先手アルゴリズム) 3=東(後手アルゴリズム)
// 本番の競技サーバ仕様が配布されたら、fetchState / sendMove をその仕様に合わせて書き換える。
import { Position, moveToJSON, moveToString, SEAT_NAMES } from '../docs/js/engine.js';
import { Solver } from '../docs/js/ai.js';

const arg = (k, d) => { const i = process.argv.indexOf('--' + k); return i >= 0 ? process.argv[i + 1] : d; };
const SERVER = arg('server', 'http://localhost:8080').replace(/\/$/, '');
const SEAT = Number(arg('seat', 2));
const TIME = Number(arg('time', 8000)); // 1手10秒制限に対して通信の余裕を持たせる
const NAME = arg('name', 'Solver-' + SEAT_NAMES[SEAT]);
const clientId = 'solver-' + SEAT + '-' + Math.random().toString(36).slice(2, 7);

const solver = new Solver(22);

async function fetchState() {
  const r = await fetch(`${SERVER}/api/state?clientId=${clientId}`);
  return r.json();
}
async function cmd(msg) {
  const r = await fetch(`${SERVER}/api/cmd`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ clientId, msg }) });
  return r.json();
}
async function sendMove(seat, ply, move) {
  const r = await fetch(`${SERVER}/api/move`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ clientId, seat, ply, move, final: true }) });
  return r.json();
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  console.log(`接続先 ${SERVER} / 座席 ${SEAT_NAMES[SEAT]} / 思考 ${TIME}ms`);
  let lastPly = -1;
  for (;;) {
    let snap;
    try { snap = await fetchState(); } catch (e) { console.log('接続できません。再試行…'); await sleep(2000); continue; }
    const seat = snap.seats[SEAT];
    if (snap.phase !== 'playing' && !(seat.kind === 'human' && seat.owner === clientId)) {
      if (seat.kind === 'open') {
        const r = await cmd({ t: 'sit', seat: SEAT, name: NAME });
        if (r.ok) console.log('着席しました');
      }
    }
    if (snap.phase === 'playing' && snap.game.pos.turn === SEAT && snap.game.ply !== lastPly && seat.owner === clientId) {
      lastPly = snap.game.ply;
      const pos = Position.fromJSON(snap.game.pos);
      const res = solver.search(pos, { timeMs: TIME });
      if (res.move !== null) {
        const text = moveToString(pos, res.move, SEAT);
        const r = await sendMove(SEAT, snap.game.ply, moveToJSON(res.move));
        console.log(`${snap.game.ply}: ${text}  深さ${res.depth} 評価${res.score} ${res.nodes}局面 ${r.ok ? '' : '→ ' + r.error}`);
      }
    }
    if (snap.phase === 'ended' && snap.game && lastPly !== -2) { console.log('終局:', snap.game.result.reason); lastPly = -2; }
    await sleep(150);
  }
}
main();
