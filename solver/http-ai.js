// 内蔵ソルバーを「自作AI（HTTP）」として動かすサンプル
//   node solver/http-ai.js [--port 8787] [--time 8000]
// サイトの「自分のAI」で 自作AI（HTTP）を選び、URL に http://localhost:8787/move を入れる。
// 自分のアルゴリズムに差し替えるときは decide() の中身を書き換える。
import http from 'node:http';
import { Position, moveToJSON, moveToString } from '../docs/js/engine.js';
import { Solver } from '../docs/js/ai.js';

const arg = (k, d) => { const i = process.argv.indexOf('--' + k); return i >= 0 ? process.argv[i + 1] : d; };
const PORT = Number(arg('port', 8787));
const MAX_TIME = Number(arg('time', 8000));
const solver = new Solver(22);

/** リクエスト → 指し手(JSON) or null(パス) */
function decide(req) {
  const pos = Position.fromJSON({ board: req.board, hands: req.hands, turn: req.seat });
  const timeMs = Math.min(MAX_TIME, Math.max(200, (req.timeLimitMs ?? 9000) - 500));
  const r = solver.search(pos, { timeMs });
  if (r.move === null) return null;
  console.log(`ply ${req.ply} ${moveToString(pos, r.move, req.seat)}  深さ${r.depth} ${r.nodes}局面`);
  return moveToJSON(r.move);
}

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  // https のサイトから localhost へアクセスするとき（Chrome の Private Network Access）に必要
  'Access-Control-Allow-Private-Network': 'true',
};

http.createServer((req, res) => {
  if (req.method === 'OPTIONS') { res.writeHead(204, CORS); return res.end(); }
  if (req.method !== 'POST') { res.writeHead(200, { ...CORS, 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('四人将棋 自作AI サーバ: POST /move'); }
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    let out;
    try {
      const move = decide(JSON.parse(body));
      out = move ? { move } : { pass: true };
    } catch (e) {
      console.error(e);
      out = { pass: true, error: String(e.message || e) };
    }
    res.writeHead(200, { ...CORS, 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(out));
  });
}).listen(PORT, () => console.log(`自作AI サーバ起動: http://localhost:${PORT}/move`));
