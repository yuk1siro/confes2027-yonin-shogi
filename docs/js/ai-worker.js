// ブラウザ用 AI ワーカー
import { Position } from './engine.js';
import { Solver } from './ai.js';

let solver = null;
self.onmessage = (e) => {
  const { id, pos, timeMs } = e.data;
  try {
    solver ||= new Solver(20);
    const p = Position.fromJSON(pos);
    const r = solver.search(p, { timeMs });
    self.postMessage({ id, move: r.move ?? null, depth: r.depth, nodes: r.nodes });
  } catch (err) {
    // 探索中の例外で探索器の状態が壊れている可能性があるので作り直す
    solver = null;
    self.postMessage({ id, move: null, error: 'AI の内部エラー' });
  }
};
