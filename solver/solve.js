// 局面 JSON を標準入力から受け取り、最善手を JSON で出力する単体ソルバー
//   echo '{"board":[...81],"hands":[[P,S,G,R]x4],"turn":2}' | node solver/solve.js --time 8000
//   入力を省略（空）すると初期局面で南の手を探索
// board の各値 = 対局者番号*16 + 駒種（0空 1歩 2銀 3金 4飛 5王 6と 7成銀 8竜）, sq = y*9+x
import { Position, moveToJSON, moveToString } from '../docs/js/engine.js';
import { Solver } from '../docs/js/ai.js';

const i = process.argv.indexOf('--time');
const time = i >= 0 ? Number(process.argv[i + 1]) : 5000;

let input = '';
process.stdin.on('data', (d) => { input += d; });
process.stdin.on('end', () => {
  const pos = input.trim() ? Position.fromJSON(JSON.parse(input)) : Position.initial();
  const r = new Solver(22).search(pos, { timeMs: time, onInfo: (info) => console.error(`depth ${info.depth} score ${info.score} nodes ${info.nodes} ${info.timeMs}ms`) });
  console.log(JSON.stringify({
    move: r.move === null ? null : moveToJSON(r.move),
    text: r.move === null ? 'パス' : moveToString(pos, r.move),
    score: r.score, depth: r.depth, nodes: r.nodes,
  }));
});
