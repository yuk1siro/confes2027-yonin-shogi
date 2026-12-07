// 戦績とレーティング（イロレーティングを 2対2 用にしたもの）。
//
// 詐称対策: レートや勝ち数を誰かが「書き込む」ことはない。
//   - 対局が終わると、参加したログイン済みの各プレイヤーが自分のアカウントで結果を報告する
//     （Firestore の reports。ルールで自分の分しか書けず、書き換え・削除もできない）
//   - 両チームにログイン済みのプレイヤーがいて、全員の報告が一致した対局だけを「確定」とする
//   - 確定した対局を時刻順に並べ、誰が計算しても同じ結果になるようにここでレートを計算する
//   - 同じ顔ぶれの対局は 1 日 FARM_CAP 局まで（サブアカウント同士での稼ぎを抑える）

export const INITIAL_RATING = 1500;
export const FARM_CAP = 5;

/** 対局数が少ないうちは大きく動く */
export function kFactor(games) {
  return games < 10 ? 40 : games < 30 ? 24 : 16;
}

/** チームの平均レート a が b に勝つ期待値 */
export function expected(a, b) {
  return 1 / (1 + 10 ** ((b - a) / 400));
}

/** players: ['uid:0', 'uid:1', ...] → {teams: [[uid..], [uid..]], key} または null（不正） */
export function parsePlayers(players) {
  if (!Array.isArray(players) || players.length < 2 || players.length > 4) return null;
  const teams = [[], []];
  const seen = new Set();
  for (const p of players) {
    const m = typeof p === 'string' && p.match(/^([A-Za-z0-9]{1,128}):([01])$/);
    if (!m || seen.has(m[1])) return null; // 同じ人が両チームに入るのは不正
    seen.add(m[1]);
    teams[Number(m[2])].push(m[1]);
  }
  if (!teams[0].length || !teams[1].length) return null; // 相手がいない対局は数えない
  teams[0].sort(); teams[1].sort();
  return { teams, key: teams[0].map((u) => u + ':0').concat(teams[1].map((u) => u + ':1')).join(',') };
}

/**
 * 報告の一覧から、確定した対局を時刻順に返す
 * reports: [{matchKey, uid, players, winnerTeam, at(ms)}]
 */
export function confirmedMatches(reports) {
  const by = new Map();
  for (const r of reports) {
    if (!r || typeof r.matchKey !== 'string' || typeof r.uid !== 'string') continue;
    if (!by.has(r.matchKey)) by.set(r.matchKey, new Map());
    by.get(r.matchKey).set(r.uid, r); // 1人1件（Firestore の文書 ID で保証）
  }
  const out = [];
  for (const [matchKey, rs] of by) {
    const first = rs.values().next().value;
    const parsed = parsePlayers(first.players);
    if (!parsed || (first.winnerTeam !== 0 && first.winnerTeam !== 1)) continue;
    const uids = [...parsed.teams[0], ...parsed.teams[1]];
    // 全員が報告していて、内容がすべて一致していること
    const ok = uids.every((u) => {
      const r = rs.get(u);
      const p = r && parsePlayers(r.players);
      return p && p.key === parsed.key && r.winnerTeam === first.winnerTeam;
    }) && rs.size === uids.length;
    if (!ok) continue;
    const at = Math.max(...[...rs.values()].map((r) => Number(r.at) || 0));
    out.push({ matchKey, teams: parsed.teams, key: parsed.key, winnerTeam: first.winnerTeam, at });
  }
  out.sort((a, b) => a.at - b.at || (a.matchKey < b.matchKey ? -1 : 1));
  return out;
}

/**
 * 確定した対局からレート表を作る
 * 戻り値: Map(uid -> {r, g, w, history: [{matchKey, at, win, delta, r, opp}]})
 */
export function computeRatings(reports, { historyLen = 20 } = {}) {
  const table = new Map();
  const get = (u) => {
    if (!table.has(u)) table.set(u, { r: INITIAL_RATING, g: 0, w: 0, history: [] });
    return table.get(u);
  };
  const farm = new Map();
  for (const m of confirmedMatches(reports)) {
    const day = new Date(m.at).toISOString().slice(0, 10);
    const fk = day + '|' + m.key;
    const n = (farm.get(fk) || 0) + 1;
    farm.set(fk, n);
    if (n > FARM_CAP) continue;
    const avg = (t) => t.reduce((s, u) => s + get(u).r, 0) / t.length;
    const R = [avg(m.teams[0]), avg(m.teams[1])];
    const deltas = [];
    for (const t of [0, 1]) {
      const e = expected(R[t], R[1 - t]);
      const s = m.winnerTeam === t ? 1 : 0;
      for (const u of m.teams[t]) deltas.push([u, t, kFactor(get(u).g) * (s - e)]);
    }
    for (const [u, t, d] of deltas) {
      const p = get(u);
      p.r += d; p.g++;
      const win = m.winnerTeam === t;
      if (win) p.w++;
      p.history.push({ matchKey: m.matchKey, at: m.at, win, delta: d, r: p.r, opp: m.teams[1 - t] });
      if (p.history.length > historyLen) p.history.shift();
    }
  }
  return table;
}
