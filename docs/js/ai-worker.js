// ブラウザ用 AI ワーカー
import { Position } from './engine.js';
import { Solver } from './ai.js';

const solver = new Solver(20);
self.onmessage = (e) => {
  const { id, pos, timeMs } = e.data;
  const p = Position.fromJSON(pos);
  const r = solver.search(p, { timeMs });
  self.postMessage({ id, move: r.move, score: r.score, depth: r.depth, nodes: r.nodes });
};
