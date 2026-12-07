// エンジン/ソルバーの動作確認: ランダム対局と AI 同士の自己対局
// node tools/selfplay.js [games] [msPerMove]
import { Game, Position, moveToString, SEAT_NAMES } from '../docs/js/engine.js';
import { Solver } from '../docs/js/ai.js';

const games = Number(process.argv[2] ?? 2);
const ms = Number(process.argv[3] ?? 300);

// 1) ランダム対局で例外・不整合が出ないか
function randomGames(n) {
  let plies = 0, ends = {};
  for (let g = 0; g < n; g++) {
    const game = new Game();
    while (!game.over && game.ply < 600) {
      const moves = game.pos.legalMoves();
      if (!moves.length) { game.pass('合法手なし'); continue; }
      const h0 = game.pos.hlo;
      game.play(moves[(Math.random() * moves.length) | 0]);
      const chk = game.pos.clone(); chk.rehash();
      if (chk.hlo !== game.pos.hlo) throw new Error('hash mismatch');
      plies++;
    }
    const r = game.over ? game.result.reason.replace(/^.+が/, '') : '600手';
    ends[r] = (ends[r] || 0) + 1;
  }
  console.log(`random: ${n} games, ${plies} plies`, ends);
}

// 2) 合法手数の初期局面チェック
const init = Position.initial();
console.log('initial legal moves (南):', init.legalMoves(0).length);

randomGames(200);

// 3) AI 自己対局
const solver = new Solver(18);
for (let g = 0; g < games; g++) {
  const game = new Game();
  let totalNodes = 0, totalDepth = 0, cnt = 0;
  const t0 = Date.now();
  while (!game.over && game.ply < 400) {
    const r = solver.search(game.pos, { timeMs: ms });
    if (r.move === null) { game.pass('合法手なし'); continue; }
    totalNodes += r.nodes; totalDepth += r.depth; cnt++;
    if (!game.play(r.move)) throw new Error('AI returned illegal move');
  }
  const sec = (Date.now() - t0) / 1000;
  console.log(`game ${g + 1}: ${game.ply} plies, ${game.over ? game.result.reason : 'unfinished'}, winner=${game.result ? game.result.winnerTeam : '-'}`
    + ` avgDepth=${(totalDepth / cnt).toFixed(1)} nps=${Math.round(totalNodes / sec)}`);
  console.log('  last moves:', game.log.slice(-6).join(' / '));
}
