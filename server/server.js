// LAN 用対局サーバ（依存パッケージなし）
//   node server/server.js [--port 8080]
// - docs/ の対局サイトを配信（ブラウザで http://<このPCのIP>:8080/ を開き「LAN 対局に参加」）
// - HTTP API でソルバー等の外部プログラムが着席・着手できる（本番の競技サーバを想定した練習用）
//
// API（すべて JSON）
//   GET  /api/state[?clientId=..]        → 対局のスナップショット
//   POST /api/cmd   {clientId, msg}       → msg = {t:'sit',seat,name} / {t:'leave',seat} / {t:'setSeat',seat,kind}
//                                           / {t:'config',config} / {t:'start'} / {t:'reset'} / {t:'resign',seat}
//                                           / {t:'move',seat,ply,move}
//   GET  /api/avatars                   → 参加者のアイコン画像 {ID: data URL}（state の avV が変わったら取り直す）
//   GET  /api/turn?clientId=..&seat=N    → 自分の手番なら {myTurn:true, seat, ply, timeLeftMs, board, hands, legalMoves, ...}
//                                           （サイトの「自作AI（HTTP）」に POST される本文と同じ形）、違えば {myTurn:false, phase}
//   POST /api/move  {clientId, seat, ply, move, final?}  （cmd の move の省略形）
//   move = {from:{x,y}|null, to:{x,y}, drop:'P'|'S'|'G'|'R'|null, promote:bool}
//          x=0 が9筋（西側）、y=0 が一段目（北側）
//
// アルゴリズム席（北・東）の指し手は大会要項どおり「1手10秒の締切までなら何度でも送り直せて、最後に送った手が適用」。
// 締切の時点で適用されるので、送った後もすぐには手番が進まない。
// final:true を付けた手はその場で確定する（練習を早く回すための追加機能。本番の競技サーバにあるとは限らない）。
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { Match } from '../docs/js/match.js';
import { buildRequest } from '../docs/js/player-ai.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../docs');
const argPort = process.argv.indexOf('--port');
const PORT = Number(argPort >= 0 ? process.argv[argPort + 1] : process.env.PORT || 8080);

const match = new Match({ allowAI: false, lastMoveWins: true, takeOfflineSeats: true });
const lastSeen = new Map();
setInterval(() => {
  match.tick();
  const now = Date.now();
  for (const [id, t] of lastSeen) {
    const c = match.clients.get(id);
    if (c && c.online && now - t > 5000) match.setClient(id, c.name, false);
  }
}, 100);

function touch(clientId, name) {
  if (!clientId) return;
  lastSeen.set(clientId, Date.now());
  const c = match.clients.get(clientId);
  if (!c || !c.online || (name && c.name !== name)) match.setClient(clientId, name || c?.name || 'client', true);
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.md': 'text/plain; charset=utf-8' };

function send(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 1e5) { reject(new Error('too large')); req.destroy(); } });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch (e) { reject(e); } });
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (req.method === 'OPTIONS') {
    res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Allow-Methods': 'GET,POST' });
    return res.end();
  }
  try {
    if (url.pathname === '/api/state') {
      touch(url.searchParams.get('clientId'));
      return send(res, 200, match.snapshot());
    }
    if (url.pathname === '/api/avatars') {
      // 参加者のアイコン画像（ID -> data URL）。/api/state の avV が変わったら取り直す
      return send(res, 200, match.avatarMap());
    }
    if (url.pathname === '/api/turn') {
      const clientId = url.searchParams.get('clientId');
      touch(clientId);
      const seat = Number(url.searchParams.get('seat'));
      const s = match.seats[seat];
      if (!s) return send(res, 400, { error: 'seat は 0〜3' });
      const myTurn = match.phase === 'playing' && !match.game.over && match.game.turn === seat && s.owner === clientId;
      if (!myTurn) return send(res, 200, { myTurn: false, phase: match.phase, seatOwner: s.owner === clientId, result: match.phase === 'ended' ? match.game.result : null });
      const deadline = match.clock?.deadline;
      const timeLeftMs = deadline ? Math.max(0, deadline - Date.now()) : null;
      return send(res, 200, { myTurn: true, timeLeftMs, sent: match.pending?.seat === seat ? match.pending.count : 0, ...buildRequest(match.game.toJSON(), seat, timeLeftMs ?? 60000) });
    }
    if (url.pathname === '/api/cmd' && req.method === 'POST') {
      const body = await readBody(req);
      const clientId = String(body.clientId || '').slice(0, 40);
      if (!clientId || !body.msg) return send(res, 400, { error: 'clientId と msg が必要です' });
      touch(clientId, body.msg.name);
      const error = match.handle(clientId, body.msg, true);
      return send(res, 200, { ok: !error, error, v: match.version });
    }
    if (url.pathname === '/api/move' && req.method === 'POST') {
      const body = await readBody(req);
      const clientId = String(body.clientId || '').slice(0, 40);
      touch(clientId);
      const error = match.handle(clientId, { t: 'move', seat: body.seat, ply: body.ply, move: body.move, final: !!body.final, passOnIllegal: true }, true);
      return send(res, 200, { ok: !error, error, v: match.version });
    }
    // 静的ファイル
    let p = decodeURIComponent(url.pathname);
    if (p.endsWith('/')) p += 'index.html';
    const file = path.resolve(ROOT, '.' + p);
    if (!file.startsWith(ROOT)) { res.writeHead(403); return res.end(); }
    fs.readFile(file, (err, buf) => {
      if (err) { res.writeHead(404); return res.end('not found'); }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
      res.end(buf);
    });
  } catch (e) {
    send(res, 400, { error: String(e.message || e) });
  }
});

server.listen(PORT, () => {
  console.log(`四人将棋 LAN サーバ起動: port ${PORT}`);
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) if (a.family === 'IPv4' && !a.internal) console.log(`  http://${a.address}:${PORT}/`);
  }
  console.log(`  http://localhost:${PORT}/`);
});
