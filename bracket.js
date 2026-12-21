// Tournament results: group stage -> knockout -> "calculate points for everyone".
//
// Two halves:
//   1. Pure functions (no Firestore): build the fixtures, work out standings and
//      who plays whom next, and compute every player's point changes.
//   2. Small Firestore helpers: save fixtures / scores, then apply (or undo) the
//      points for the WHOLE tournament in one all-or-nothing transaction.
//
// Points are never touched while scores are being entered. They're only written
// when the admin confirms "Calculate points", and only if every player and every
// match checks out — otherwise nothing is written at all.

import {
  db, collection, doc, getDoc, getDocs, updateDoc, query, where,
  runTransaction, writeBatch, serverTimestamp, Timestamp, increment
} from "./firebase-config.js";
import { computeMatchPointChanges, isRanked, tierFromPoints } from "./utils.js";

// Protection: a player who reaches the last rounds never ends a tournament in the red. After the match points are
// worked out, anyone whose total for the tournament is below the floor for their finish is topped up to the floor
// (champions at least +20, runner-up +10, third place 0). A fourth place (lost the third-place match) and everyone
// who went out earlier get nothing. It is stored apart in players.bonusPoints so it can always be told apart / removed.
export const PROTECTION_FLOORS = { 1: 20, 2: 10, 3: 0 };

const GROUPS = [1, 2, 3];
// 8 teams = 2 groups, 12 teams = 3 groups (the original format), 16 teams = 4 groups. Everything else is treated as 3 groups.
export const groupCountOf = (totalTeams) => (totalTeams === 8 ? 2 : totalTeams === 16 ? 4 : 3);
const groupList = (n) => Array.from({ length: n }, (_, i) => i + 1);
const EXPECTED_FIXTURES = { group: 18, ko: 3, semi: 1, final: 1 };
const EXPECTED_FIXTURES_2 = { group: 12, sf: 2, final: 1 }; // 8 teams / 2 groups (+ an optional third-place match)
const EXPECTED_FIXTURES_4 = { group: 24, qf: 4, sf: 2, final: 1 }; // 16 teams / 4 groups (+ an optional third-place match)
const EXPECTED_FIXTURES_8 = { group: 18, qf: 4, sf: 2, final: 1 }; // (+ an optional third-place match)

// ---------------------------------------------------------------- helpers
function makeFixture({ id, stage, group = null, round = null, order, label, a, b }) {
  return {
    id, stage, group, round, order, label,
    team1Id: a.id, team2Id: b.id,
    team1Number: a.teamNumber, team2Number: b.teamNumber,
    team1Players: [a.player1Id, a.player2Id],
    team2Players: [b.player1Id, b.player2Id],
    score1: null, score2: null, done: false
  };
}
const teamFromRow = (r) => ({ id: r.teamId, teamNumber: r.teamNumber, player1Id: r.players[0], player2Id: r.players[1] });
const teamFromSide = (f, side) => side === 1
  ? { id: f.team1Id, teamNumber: f.team1Number, player1Id: f.team1Players[0], player2Id: f.team1Players[1] }
  : { id: f.team2Id, teamNumber: f.team2Number, player1Id: f.team2Players[0], player2Id: f.team2Players[1] };
export const winnerSide = (f) => (f.score1 > f.score2 ? 1 : 2);
const samePair = (a, b) =>
  (a.team1Id === b.team1Id && a.team2Id === b.team2Id) || (a.team1Id === b.team2Id && a.team2Id === b.team1Id);

export function fixturePlayerIds(fixtures) {
  const ids = new Set();
  fixtures.forEach((f) => [...f.team1Players, ...f.team2Players].forEach((id) => id && ids.add(id)));
  return [...ids];
}

// ------------------------------------------------------------- readiness
export function checkReadiness(teams, playersById, groupCount = 3) {
  const blocking = [];
  const warnings = [];
  const byGroup = {};
  groupList(groupCount).forEach((g) => { byGroup[g] = []; });
  let ungrouped = 0;
  teams.forEach((tm) => { if (byGroup[tm.group]) byGroup[tm.group].push(tm); else ungrouped++; });
  groupList(groupCount).forEach((g) => {
    if (byGroup[g].length !== 4) blocking.push(`Group ${g} has ${byGroup[g].length} team(s) — it needs exactly 4 (set groups in Tournament Manager).`);
  });
  if (ungrouped > 0) blocking.push(`${ungrouped} team(s) have no group yet.`);
  teams.forEach((tm) => {
    if (byGroup[tm.group] && (!tm.player1Id || !tm.player2Id)) blocking.push(`Team ${tm.teamNumber} doesn't have 2 players yet.`);
  });
  // the same player on two teams is allowed (past / external tournaments), but never on two teams of the SAME group:
  // those teams would have to play each other
  groupList(groupCount).forEach((g) => {
    const seen = new Map();
    byGroup[g].forEach((tm) => [tm.player1Id, tm.player2Id].filter(Boolean).forEach((id) => {
      if (seen.has(id) && seen.get(id) !== tm.teamNumber) {
        const p = playersById.get(id);
        blocking.push(`${(p && p.name) || "A player"} is on Team ${seen.get(id)} and Team ${tm.teamNumber}, which are both in Group ${g} — they would have to play each other. Move one of those teams to another group.`);
      } else seen.set(id, tm.teamNumber);
    }));
  });
  teams.forEach((tm) => [tm.player1Id, tm.player2Id].filter(Boolean).forEach((id) => {
    const p = playersById.get(id);
    if (!p) { blocking.push(`A player on Team ${tm.teamNumber} no longer exists.`); return; }
    if (!isRanked(p)) warnings.push(`${p.name || "—"} (Team ${tm.teamNumber}) has no rank yet — give them a rank before calculating points.`);
  }));
  return { blocking, warnings };
}

// ----------------------------------------------------------- balanced groups
// Splits the teams into groups of 4 (2, 3 or 4 groups) that are as equal in strength as possible.
// Team strength = rating of player 1 + rating of player 2.
//  1. every way of splitting the 12 teams is tried (only 5775 of them);
//  2. the groups must be as equal as possible (gap between the strongest and weakest
//     group total, with a small tolerance);
//  0. FIRST the ranks must be spread evenly: every player is counted by his own rank
//     (so a Bronze + Silver team or a Gold + Diamond team counts as one of each), and for
//     every rank the number of players per group may differ as little as possible. This stops
//     e.g. one Bronze team from landing with three Gold teams when the other groups could
//     have had a fairer mix. Only the groupings with the best mix go on to steps 1-3.
//  3. among those, the grouping whose WORST group has the smallest difference between
//     its strongest and weakest team wins (then the smallest total of differences between
//     teams of the same group). This stops one group from collecting the two strongest AND
//     the two weakest teams while the others are tight: every group gets a similar mix.
// Returns the best few options so the admin can try another one.
export function teamStrength(team, playersById) {
  const a = playersById.get(team.player1Id), b = playersById.get(team.player2Id);
  if (!a || !b || !isRanked(a) || !isRanked(b)) return null;
  return a.ratingPoints + b.ratingPoints;
}

// priority "mix" (default): even rank mix first, then equal totals. priority "total": equal totals first
// (the rank mix is still reported, but not enforced).
export function balanceGroups(teams, playersById, limit = 6, priority = "mix", groupCount = 3) {
  const errors = [];
  const need = groupCount * 4;
  if (teams.length !== need) errors.push(`The tournament needs exactly ${need} teams (found ${teams.length}).`);
  const items = [];
  const fam = (id) => tierFromPoints(playersById.get(id).ratingPoints).split("_")[0];
  teams.forEach((tm) => {
    if (!tm.player1Id || !tm.player2Id) { errors.push(`Team ${tm.teamNumber} doesn't have 2 players yet.`); return; }
    const s = teamStrength(tm, playersById);
    if (s === null) { errors.push(`Team ${tm.teamNumber} has a player with no rank yet (or a player that no longer exists).`); return; }
    items.push({ teamId: tm.id, teamNumber: tm.teamNumber, strength: s, players: [tm.player1Id, tm.player2Id], fams: [fam(tm.player1Id), fam(tm.player2Id)] });
  });
  if (errors.length) return { ok: false, errors };
  items.sort((a, b) => a.teamNumber - b.teamNumber);

  const combos = (arr, k) => {
    const res = [];
    const rec = (start, acc) => {
      if (acc.length === k) { res.push(acc.slice()); return; }
      for (let i = start; i < arr.length; i++) { acc.push(arr[i]); rec(i + 1, acc); acc.pop(); }
    };
    rec(0, []);
    return res;
  };
  const idx = items.map((_, i) => i);
  const famList = [...new Set(items.flatMap((it) => it.fams))];
  const evalGroups = (groups) => {
    const totals = groups.map((g) => g.reduce((s, i) => s + items[i].strength, 0));
    const spreads = groups.map((g) => { const v = g.map((i) => items[i].strength); return Math.max(...v) - Math.min(...v); });
    const pairSum = groups.reduce((s, g) => {
      let t = 0;
      for (let x = 0; x < g.length; x++) for (let y = x + 1; y < g.length; y++) t += Math.abs(items[g[x]].strength - items[g[y]].strength);
      return s + t;
    }, 0);
    // players per rank in each group, and how uneven that is (0 = perfectly even)
    const mixes = groups.map((g) => {
      const m = {};
      g.forEach((i) => items[i].fams.forEach((f) => { m[f] = (m[f] || 0) + 1; }));
      return m;
    });
    const imbalance = famList.reduce((sum, f) => {
      const c = mixes.map((m) => m[f] || 0);
      return sum + (Math.max(...c) - Math.min(...c));
    }, 0);
    return { groups, totals, spreads, pairSum, mixes, imbalance, maxSpread: Math.max(...spreads), gap: Math.max(...totals) - Math.min(...totals), within: spreads.reduce((s, x) => s + x, 0) };
  };

  const all = [];
  if (groupCount <= 3) {
    // every way of splitting the teams is tried (35 for 8 teams, 5775 for 12 teams)
    const rec = (remaining, acc) => {
      if (remaining.length === 4) { all.push(evalGroups([...acc, remaining])); return; }
      for (const c of combos(remaining.slice(1), 3)) {
        const g = [remaining[0], ...c];
        rec(remaining.filter((i) => !g.includes(i)), [...acc, g]);
      }
    };
    rec(idx, []);
  } else {
    // 16 teams: 2.6 million splits is too many for a phone, so many random starting splits are each improved
    // by swapping two teams between groups while that helps (same rules as below); every split seen is a candidate.
    let seed = 12345;
    const rnd = () => { seed = (seed * 1664525 + 1013904223) % 4294967296; return seed / 4294967296; };
    const key = (e) => [e.imbalance, e.gap, e.maxSpread, e.pairSum];
    const better = (x, y) => { const a = key(x), b = key(y); for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] < b[i]; return false; };
    const seen = new Set();
    const canon = (groups) => groups.map((g) => g.slice().sort((a, b) => a - b).join(",")).sort().join("|");
    const keep = (e) => { const k = canon(e.groups); if (!seen.has(k)) { seen.add(k); all.push(e); } };
    for (let start = 0; start < 40; start++) {
      const order = idx.slice();
      for (let i = order.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [order[i], order[j]] = [order[j], order[i]]; }
      let groups = Array.from({ length: groupCount }, (_, g) => order.slice(g * 4, g * 4 + 4));
      let cur = evalGroups(groups);
      keep(cur);
      for (let guard = 0; guard < 60; guard++) {
        let best = null;
        for (let ga = 0; ga < groupCount; ga++) for (let gb = ga + 1; gb < groupCount; gb++) {
          for (let x = 0; x < 4; x++) for (let y = 0; y < 4; y++) {
            const ng = groups.map((g) => g.slice());
            [ng[ga][x], ng[gb][y]] = [ng[gb][y], ng[ga][x]];
            const e = evalGroups(ng);
            keep(e);
            if (better(e, best || cur)) best = e;
          }
        }
        if (!best) break;
        cur = best; groups = best.groups;
      }
    }
  }
  const bestImbalance = Math.min(...all.map((o) => o.imbalance));
  const pool = priority === "total" ? all : all.filter((o) => o.imbalance === bestImbalance); // "mix": only the fairest rank mixes continue
  const bestGap = Math.min(...pool.map((o) => o.gap));
  const avgTotal = all[0].totals.reduce((s, x) => s + x, 0) / groupCount;
  const tolerance = Math.max(30, avgTotal * 0.005);
  const options = pool
    .filter((o) => o.gap <= bestGap + tolerance)
    .sort((x, y) => x.maxSpread - y.maxSpread || x.pairSum - y.pairSum || x.gap - y.gap)
    .slice(0, limit)
    .map((o) => ({
      groups: o.groups.map((g) => g.map((i) => items[i])), // [[team,...] x groupCount], group number = position + 1
      totals: o.totals, spreads: o.spreads, gap: o.gap, within: o.within, maxSpread: o.maxSpread, pairSum: o.pairSum, mixes: o.mixes, imbalance: o.imbalance
    }));
  return { ok: true, errors: [], options, bestGap, bestImbalance, tolerance, checked: all.length, mixPool: pool.length, priority };
}

// -------------------------------------------------------- group fixtures
// 3 groups x 4 teams, everyone plays everyone: 6 matches per group, 18 total.
// Order goes round by round across the groups (G1,G2,G3 round 1, then round 2...).
export function generateGroupFixtures(teams, groupCount = 3) {
  const byGroup = {};
  teams.forEach((tm) => { (byGroup[tm.group] = byGroup[tm.group] || []).push(tm); });
  const ROUNDS = [[[0, 1], [2, 3]], [[0, 2], [1, 3]], [[0, 3], [1, 2]]];
  const out = [];
  let order = 0;
  for (let r = 0; r < ROUNDS.length; r++) {
    for (const g of groupList(groupCount)) {
      const gt = (byGroup[g] || []).slice().sort((x, y) => x.teamNumber - y.teamNumber);
      ROUNDS[r].forEach(([i, j], k) => {
        out.push(makeFixture({
          id: `g${g}-r${r + 1}-m${k + 1}`, stage: "group", group: g, round: r + 1, order: ++order,
          label: `Group ${g} · Round ${r + 1}`, a: gt[i], b: gt[j]
        }));
      });
    }
  }
  return out;
}

// ------------------------------------------------------------- standings
// Order: wins, then game difference, then games won, then head-to-head (for a
// 2-team tie). If a tie that matters (for 1st/2nd/qualifying) is still
// unresolved the admin has to pick — overrides.groups[g] = [firstId, secondId].
export function computeStandings(fixtures, overrides = {}, groupCount = 3) {
  const res = {};
  for (const g of groupList(groupCount)) {
    const fx = fixtures.filter((f) => f.stage === "group" && f.group === g);
    const rows = new Map();
    const touch = (id, num, players) => {
      if (!rows.has(id)) rows.set(id, { teamId: id, group: g, teamNumber: num, players, played: 0, wins: 0, losses: 0, gf: 0, ga: 0, diff: 0 });
    };
    fx.forEach((f) => { touch(f.team1Id, f.team1Number, f.team1Players); touch(f.team2Id, f.team2Number, f.team2Players); });
    fx.filter((f) => f.done).forEach((f) => {
      const a = rows.get(f.team1Id), b = rows.get(f.team2Id);
      a.played++; b.played++;
      a.gf += f.score1; a.ga += f.score2; b.gf += f.score2; b.ga += f.score1;
      if (f.score1 > f.score2) { a.wins++; b.losses++; } else { b.wins++; a.losses++; }
    });
    rows.forEach((r) => { r.diff = r.gf - r.ga; });

    const list = [...rows.values()].sort((x, y) => y.wins - x.wins || y.diff - x.diff || y.gf - x.gf || x.teamNumber - y.teamNumber);
    const complete = fx.length > 0 && fx.every((f) => f.done);
    const sameKey = (x, y) => x.wins === y.wins && x.diff === y.diff && x.gf === y.gf;
    const tieWithNext = list.map(() => false);
    let i = 0;
    while (i < list.length) {
      let j = i;
      while (j + 1 < list.length && sameKey(list[i], list[j + 1])) j++;
      const size = j - i + 1;
      if (size === 2) {
        const a = list[i], b = list[j];
        const h = fx.find((f) => f.done && ((f.team1Id === a.teamId && f.team2Id === b.teamId) || (f.team1Id === b.teamId && f.team2Id === a.teamId)));
        if (h) {
          const w = h.score1 > h.score2 ? h.team1Id : h.team2Id;
          if (w === b.teamId) { list[i] = b; list[j] = a; }
        }
      } else if (size >= 3) {
        for (let k = i; k < j; k++) tieWithNext[k] = true;
      }
      i = j + 1;
    }

    let ordered = list;
    let overridden = false;
    const ov = overrides && overrides.groups && overrides.groups[g];
    // 6 qualifiers need the top 2; with 8 qualifiers the 3rd place of each group matters too
    const eight = !!(overrides && overrides.qualifiers === 8);
    const validOv = complete && Array.isArray(ov) && (ov.length === 2 || ov.length === 3)
      && new Set(ov).size === ov.length && ov.every((id) => rows.has(id));
    if (validOv) {
      ordered = [...ov.map((id) => rows.get(id)), ...list.filter((r) => !ov.includes(r.teamId))];
      overridden = true;
    }
    let unresolved = complete && !overridden && (tieWithNext[0] || tieWithNext[1]);
    if (eight && complete && tieWithNext[2] && !(validOv && ov.length === 3)) unresolved = true;
    res[g] = { rows: ordered, complete, unresolved, overridden };
  }
  return res;
}

// -------------------------------------------------------------- knockout
// 1st of G1 v 2nd of G3, 2nd of G1 v 1st of G2, 1st of G3 v 2nd of G2.
// The 6 teams that qualify (top 2 of each group), or null until all 3 groups are done.
export function qualifiedFromStandings(standings, overrides = {}) {
  if (overrides && overrides.qualifiers === 8) return rankQualified8(standings, overrides).qualified;
  if (!GROUPS.every((g) => standings[g].complete && !standings[g].unresolved)) return null;
  return GROUPS.flatMap((g) => [standings[g].rows[0], standings[g].rows[1]]);
}

// A hand-made draw (bracketOverrides.ko = [{a,b},{a,b},{a,b}] of team ids) is only
// used when it pairs exactly the 6 qualified teams, each one once. Otherwise the
// default pairings below are used. (Stored as a list of {a,b} maps because
// Firestore doesn't allow arrays inside arrays.)
export function validKoOverride(ov, standings, overrides = {}) {
  const q = qualifiedFromStandings(standings, overrides);
  if (!q || !Array.isArray(ov) || ov.length !== q.length / 2) return false;
  const ids = ov.flatMap((p) => [p && p.a, p && p.b]);
  const allowed = new Set(q.map((r) => r.teamId));
  return ids.every((id) => typeof id === "string" && allowed.has(id)) && new Set(ids).size === q.length;
}

// Default draw: 1st of G1 v 2nd of G3, 2nd of G1 v 1st of G2, 1st of G3 v 2nd of G2
// — unless the admin entered the draw by hand.
export function deriveKnockout(standings, overrides = {}) {
  const q6 = qualifiedFromStandings(standings);
  if (!q6) return null;
  const q = (g, p) => standings[g].rows[p - 1];
  let pairs = [[q(1, 1), q(3, 2)], [q(1, 2), q(2, 1)], [q(3, 1), q(2, 2)]];
  const ov = overrides && overrides.ko;
  if (validKoOverride(ov, standings, overrides)) {
    const byId = new Map(q6.map((r) => [r.teamId, r]));
    pairs = ov.map((p) => [byId.get(p.a), byId.get(p.b)]);
  }
  return pairs.map(([a, b], i) => makeFixture({
    id: `ko-${i + 1}`, stage: "ko", order: 19 + i, label: `Knockout ${i + 1}`, a: teamFromRow(a), b: teamFromRow(b)
  }));
}

// The knockout winner with the best result (biggest game margin, then most
// games won) goes straight to the final; the other two meet in the semi-final.
export function deriveSemiAndBye(koFixtures, overrides = {}) {
  if (koFixtures.length !== 3 || !koFixtures.every((f) => f.done)) return null;
  const info = koFixtures.map((f) => ({
    ...teamFromSide(f, winnerSide(f)),
    // a walkover (nobody really played) can't be the "best result" that earns the bye
    margin: f.kind === "walkover" ? 0 : Math.abs(f.score1 - f.score2),
    gamesWon: f.kind === "walkover" ? 0 : Math.max(f.score1, f.score2)
  }));
  const sorted = [...info].sort((a, b) => b.margin - a.margin || b.gamesWon - a.gamesWon);
  const top = sorted[0];
  const tied = info.filter((x) => x.margin === top.margin && x.gamesWon === top.gamesWon);
  let bye = top;
  let needsDecision = tied.length > 1;
  const ovId = overrides && overrides.bye;
  if (ovId) {
    const f = info.find((x) => x.id === ovId);
    if (f) { bye = f; needsDecision = false; }
  }
  if (needsDecision) return { needsDecision: true, candidates: tied };
  const others = info.filter((x) => x.id !== bye.id);
  const semi = makeFixture({ id: "semi", stage: "semi", order: 22, label: "Semi-final", a: others[0], b: others[1] });
  return { needsDecision: false, bye, semi };
}

export function deriveFinal(semiFixture, bye) {
  if (!semiFixture || !semiFixture.done) return null;
  const winner = teamFromSide(semiFixture, winnerSide(semiFixture));
  return makeFixture({ id: "final", stage: "final", order: 23, label: "Final", a: bye, b: winner });
}

// ---------------------------------------------------------- 8-team knockout
// Option "8 teams qualify": the top 2 of every group (6 teams) + the best two
// 3rd-place teams -> 4 quarter-finals -> 2 semi-finals -> final
// (+ an OPTIONAL 3rd-place match between the two semi-final losers).
// Teams from different groups are compared by wins, then game difference, then
// games won. A tie that still can't be separated is left to the admin
// (overrides.cross[cat] = ordered team ids).
const crossCmp = (a, b) => b.wins - a.wins || b.diff - a.diff || b.gf - a.gf;
const crossSame = (a, b) => a.wins === b.wins && a.diff === b.diff && a.gf === b.gf;
const loserSide = (f) => (winnerSide(f) === 1 ? 2 : 1);

function rankQualified8(standings, overrides = {}) {
  const empty = { qualified: null, needs: [], firsts: null, seconds: null, thirds: null };
  if (!GROUPS.every((g) => standings[g].complete && !standings[g].unresolved)) return empty;
  const cats = {
    firsts: GROUPS.map((g) => standings[g].rows[0]),
    seconds: GROUPS.map((g) => standings[g].rows[1]),
    thirds: GROUPS.map((g) => standings[g].rows[2])
  };
  const take = { firsts: 3, seconds: 3, thirds: 2 };
  const out = { needs: [] };
  for (const cat of ["firsts", "seconds", "thirds"]) {
    const pool = cats[cat];
    if (pool.some((r) => !r)) return empty;
    const sorted = [...pool].sort((a, b) => crossCmp(a, b) || a.teamNumber - b.teamNumber);
    let tie = false;
    for (let i = 0; i + 1 < sorted.length; i++) if (crossSame(sorted[i], sorted[i + 1])) tie = true;
    let ordered = sorted;
    if (tie) {
      const ov = overrides && overrides.cross && overrides.cross[cat];
      const byId = new Map(pool.map((r) => [r.teamId, r]));
      if (Array.isArray(ov) && ov.length === take[cat] && new Set(ov).size === ov.length && ov.every((id) => byId.has(id))) {
        ordered = [...ov.map((id) => byId.get(id)), ...sorted.filter((r) => !ov.includes(r.teamId))];
      } else {
        out.needs.push({ type: "cross", cat, count: take[cat], rows: sorted });
      }
    }
    out[cat] = ordered.slice(0, take[cat]);
  }
  out.qualified = out.needs.length ? null : [...out.firsts, ...out.seconds, ...out.thirds];
  return out;
}

// QF1: weaker qualifying 3rd v best 1st      QF2: best 3rd v 2nd-best 1st
// QF3: weakest 1st v weakest 2nd             QF4: middle 2nd v best 2nd
function deriveQuarterFinals(standings, overrides = {}) {
  const r = rankQualified8(standings, overrides);
  if (!r.qualified) return null;
  const F = r.firsts, S = r.seconds, T = r.thirds;
  let pairs = [[T[1], F[0]], [T[0], F[1]], [F[2], S[2]], [S[1], S[0]]];
  const ov = overrides && overrides.ko;
  if (validKoOverride(ov, standings, overrides)) {
    const byId = new Map(r.qualified.map((x) => [x.teamId, x]));
    pairs = ov.map((p) => [byId.get(p.a), byId.get(p.b)]);
  }
  return pairs.map(([a, b], i) => makeFixture({
    id: `qf-${i + 1}`, stage: "qf", order: 19 + i, label: `Quarter-final ${i + 1}`, a: teamFromRow(a), b: teamFromRow(b)
  }));
}

// Semi-finals: winner QF1 v winner QF4, winner QF2 v winner QF3. Third place (order 25, played
// BEFORE the final, part of the tournament by default but removable if it can't be played):
// the two semi losers. Final (order 26): the two semi winners.
function deriveBracket8(fixtures, overrides, standings) {
  const byId = new Map(fixtures.map((f) => [f.id, f]));
  const existingQf = ["qf-1", "qf-2", "qf-3", "qf-4"].map((id) => byId.get(id)).filter(Boolean);
  const exFinal = byId.get("final") || null;
  const exThird = byId.get("third") || null;
  const laterIds = ["sf-1", "sf-2", "final", "third"].filter((id) => byId.has(id));
  const ranked = rankQualified8(standings, overrides);
  const expectedQf = deriveQuarterFinals(standings, overrides);
  const qfValid = !!expectedQf && existingQf.length === 4 && expectedQf.every((e, i) => samePair(e, existingQf[i]));

  const staleIds = [];
  ["ko-1", "ko-2", "ko-3", "semi"].forEach((id) => { if (byId.has(id)) staleIds.push(id); }); // left over from the 6-team flow

  let expSf = null, expFinal = null, expThird = null, semiWinners = null, customSemi = false;
  let semisValid = false, finalValid = false, thirdValid = false, sfBad = false;
  if (existingQf.length > 0 && !qfValid) {
    existingQf.forEach((f) => staleIds.push(f.id));
    laterIds.forEach((id) => staleIds.push(id));
  } else if (qfValid) {
    if (existingQf.every((f) => f.done)) {
      semiWinners = existingQf.map((f) => teamFromSide(f, winnerSide(f)));
      // default: winner QF1 v winner QF4, winner QF2 v winner QF3 — unless the admin
      // entered the semi-final draw by hand (overrides.sf = [{a,b},{a,b}] of the 4 winners)
      let pairs = [[semiWinners[0], semiWinners[3]], [semiWinners[1], semiWinners[2]]];
      const ovSf = overrides && overrides.sf;
      const winnerById = new Map(semiWinners.map((x) => [x.id, x]));
      if (Array.isArray(ovSf) && ovSf.length === 2) {
        const ids = ovSf.flatMap((p) => [p && p.a, p && p.b]);
        if (ids.every((id) => typeof id === "string" && winnerById.has(id)) && new Set(ids).size === 4) {
          pairs = ovSf.map((p) => [winnerById.get(p.a), winnerById.get(p.b)]);
          customSemi = true;
        }
      }
      expSf = pairs.map(([a, b], i) => makeFixture({ id: `sf-${i + 1}`, stage: "sf", order: 23 + i, label: `Semi-final ${i + 1}`, a, b }));
    }
    const sfOk = ["sf-1", "sf-2"].map((id, i) => { const ex = byId.get(id); return !!expSf && !!ex && samePair(expSf[i], ex); });
    ["sf-1", "sf-2"].forEach((id, i) => { if (byId.has(id) && !sfOk[i]) { staleIds.push(id); sfBad = true; } });
    semisValid = sfOk[0] && sfOk[1];
    if (!semisValid) {
      if (exFinal) staleIds.push("final");
      if (exThird) staleIds.push("third");
    } else {
      const s1 = byId.get("sf-1"), s2 = byId.get("sf-2");
      if (s1.done && s2.done) {
        expFinal = makeFixture({ id: "final", stage: "final", order: 26, label: "Final", a: teamFromSide(s1, winnerSide(s1)), b: teamFromSide(s2, winnerSide(s2)) });
        expThird = makeFixture({ id: "third", stage: "third", order: 25, label: "Third place", a: teamFromSide(s1, loserSide(s1)), b: teamFromSide(s2, loserSide(s2)) });
      }
      finalValid = !!expFinal && !!exFinal && samePair(expFinal, exFinal);
      thirdValid = !!expThird && !!exThird && samePair(expThird, exThird);
      if (exFinal && !finalValid) staleIds.push("final");
      if (exThird && !thirdValid) staleIds.push("third");
    }
  } else {
    laterIds.forEach((id) => staleIds.push(id));
  }

  let next = null;
  if (existingQf.length === 0 && expectedQf) next = { stage: "qf", fixtures: expectedQf };
  else if (qfValid && expSf && !sfBad && expSf.some((e) => !byId.has(e.id))) next = { stage: "sf", fixtures: expSf.filter((e) => !byId.has(e.id)) };
  else if (semisValid && expFinal && !exFinal) next = { stage: "final", fixtures: exThird || !expThird ? [expFinal] : [expThird, expFinal] };

  const needs = [];
  GROUPS.forEach((g) => { if (standings[g].unresolved) needs.push({ type: "group", group: g, rows: standings[g].rows }); });
  ranked.needs.forEach((n) => needs.push(n));

  let placement = null;
  if (finalValid && exFinal.done) {
    const s1 = byId.get("sf-1"), s2 = byId.get("sf-2");
    const w = winnerSide(exFinal);
    placement = { champion: teamFromSide(exFinal, w), runnerUp: teamFromSide(exFinal, w === 1 ? 2 : 1) };
    if (thirdValid && exThird.done) {
      const tw = winnerSide(exThird);
      placement.third = teamFromSide(exThird, tw);
      placement.fourth = teamFromSide(exThird, tw === 1 ? 2 : 1);
    } else if (!exThird) {
      placement.jointThird = [teamFromSide(s1, loserSide(s1)), teamFromSide(s2, loserSide(s2))];
    }
  }
  return {
    standings, next, staleIds, needs, placement, bye: null, qualifiers: 8, hasThirdFlow: true,
    qualified: ranked.qualified,
    koPlan: expectedQf,
    customDraw: validKoOverride(overrides && overrides.ko, standings, overrides),
    thirdPlan: (!exThird && semisValid && expThird) ? expThird : null,
    hasThird: !!exThird,
    semiPlan: expSf, semiWinners, customSemi
  };
}

// ------------------------------------------------- 2-group and 4-group tournaments
// 8 teams (2 groups):  top 2 of each group -> semi-finals 1A v 2B and 1B v 2A -> final.
// 16 teams (4 groups): top 2 of each group -> quarter-finals 1A v 2B, 1C v 2D, 1B v 2A, 1D v 2C
//                      -> semi-finals (winner QF1 v winner QF2, winner QF3 v winner QF4) -> final.
// Both: a 3rd-place match between the two semi-final losers is part of the tournament (played before
// the final) but can be removed. The draws can be edited by hand exactly like the 12-team flow
// (overrides.ko = the first knockout round, overrides.sf = the semi-finals of the 16-team flow).
function deriveBracketGrouped(fixtures, overrides, standings, n) {
  const G = groupList(n);
  const byId = new Map(fixtures.map((f) => [f.id, f]));
  const firstStage = n === 2 ? "sf" : "qf";
  const firstIds = n === 2 ? ["sf-1", "sf-2"] : ["qf-1", "qf-2", "qf-3", "qf-4"];
  const chain = n === 2 ? [firstIds] : [firstIds, ["sf-1", "sf-2"]];
  const stageOfRound = n === 2 ? ["sf"] : ["qf", "sf"];
  const orderBase = n * 6 + 1;
  const sfBase = n === 2 ? orderBase : orderBase + 4;
  const labelOf = (stage, i) => (stage === "qf" ? `Quarter-final ${i + 1}` : `Semi-final ${i + 1}`);

  const allDone = G.every((g) => standings[g].complete && !standings[g].unresolved);
  const q = (g, p) => standings[g].rows[p - 1];
  const qualified = allDone ? G.flatMap((g) => [q(g, 1), q(g, 2)]) : null;
  let pairs = null;
  if (qualified) {
    pairs = n === 2
      ? [[q(1, 1), q(2, 2)], [q(2, 1), q(1, 2)]]
      : [[q(1, 1), q(2, 2)], [q(3, 1), q(4, 2)], [q(2, 1), q(1, 2)], [q(4, 1), q(3, 2)]];
  }
  let customDraw = false;
  const ovKo = overrides && overrides.ko;
  if (qualified && Array.isArray(ovKo) && ovKo.length === pairs.length) {
    const ids = ovKo.flatMap((p) => [p && p.a, p && p.b]);
    const allowed = new Set(qualified.map((r) => r.teamId));
    if (ids.every((id) => typeof id === "string" && allowed.has(id)) && new Set(ids).size === qualified.length) {
      const m = new Map(qualified.map((r) => [r.teamId, r]));
      pairs = ovKo.map((p) => [m.get(p.a), m.get(p.b)]);
      customDraw = true;
    }
  }
  const koPlan = pairs ? pairs.map(([a, b], i) => makeFixture({
    id: firstIds[i], stage: firstStage, order: orderBase + i, label: labelOf(firstStage, i), a: teamFromRow(a), b: teamFromRow(b)
  })) : null;

  const staleIds = [];
  let next = null;
  let expected = koPlan;
  let staleRest = false;
  let lastOk = null;
  let semiPlan = null, semiWinners = null, customSemi = false;
  for (let r = 0; r < chain.length; r++) {
    const ids = chain[r];
    const ex = ids.map((id) => byId.get(id)).filter(Boolean);
    if (staleRest) { ex.forEach((f) => staleIds.push(f.id)); expected = null; continue; }
    const ok = !!expected && ex.length === ids.length && expected.every((e, i) => samePair(e, byId.get(ids[i])));
    if (ex.length > 0 && !ok) { ex.forEach((f) => staleIds.push(f.id)); staleRest = true; expected = null; continue; }
    if (!ok) { // nothing created yet for this round
      if (expected && !next) next = { stage: stageOfRound[r], fixtures: expected };
      staleRest = true; expected = null; continue;
    }
    if (r === chain.length - 1) { lastOk = ex; continue; }
    // quarter-finals are valid: once all are played, plan the semi-finals from the winners
    if (ex.every((f) => f.done)) {
      semiWinners = ex.map((f) => teamFromSide(f, winnerSide(f)));
      let sp = [[semiWinners[0], semiWinners[1]], [semiWinners[2], semiWinners[3]]];
      const ovSf = overrides && overrides.sf;
      const wById = new Map(semiWinners.map((x) => [x.id, x]));
      if (Array.isArray(ovSf) && ovSf.length === 2) {
        const sids = ovSf.flatMap((p) => [p && p.a, p && p.b]);
        if (sids.every((id) => typeof id === "string" && wById.has(id)) && new Set(sids).size === 4) {
          sp = ovSf.map((p) => [wById.get(p.a), wById.get(p.b)]);
          customSemi = true;
        }
      }
      expected = sp.map(([a, b], i) => makeFixture({ id: `sf-${i + 1}`, stage: "sf", order: sfBase + i, label: labelOf("sf", i), a, b }));
      semiPlan = expected;
    } else expected = null;
  }

  const exFinal = byId.get("final") || null;
  const exThird = byId.get("third") || null;
  let expFinal = null, expThird = null, finalValid = false, thirdValid = false;
  if (!lastOk) {
    if (exFinal) staleIds.push("final");
    if (exThird) staleIds.push("third");
  } else {
    if (lastOk.every((f) => f.done)) {
      const [s1, s2] = lastOk;
      expFinal = makeFixture({ id: "final", stage: "final", order: sfBase + 3, label: "Final", a: teamFromSide(s1, winnerSide(s1)), b: teamFromSide(s2, winnerSide(s2)) });
      expThird = makeFixture({ id: "third", stage: "third", order: sfBase + 2, label: "Third place", a: teamFromSide(s1, loserSide(s1)), b: teamFromSide(s2, loserSide(s2)) });
    }
    finalValid = !!expFinal && !!exFinal && samePair(expFinal, exFinal);
    thirdValid = !!expThird && !!exThird && samePair(expThird, exThird);
    if (exFinal && !finalValid) staleIds.push("final");
    if (exThird && !thirdValid) staleIds.push("third");
    if (!next && expFinal && !exFinal) next = { stage: "final", fixtures: exThird || !expThird ? [expFinal] : [expThird, expFinal] };
  }
  // left over from the other formats
  const foreign = n === 2 ? ["qf-1", "qf-2", "qf-3", "qf-4", "ko-1", "ko-2", "ko-3", "semi"] : ["ko-1", "ko-2", "ko-3", "semi"];
  foreign.forEach((id) => { if (byId.has(id) && !staleIds.includes(id)) staleIds.push(id); });

  const needs = [];
  G.forEach((g) => { if (standings[g].unresolved) needs.push({ type: "group", group: g, rows: standings[g].rows }); });

  let placement = null;
  if (finalValid && exFinal.done && lastOk) {
    const w = winnerSide(exFinal);
    placement = { champion: teamFromSide(exFinal, w), runnerUp: teamFromSide(exFinal, w === 1 ? 2 : 1) };
    if (thirdValid && exThird.done) {
      const tw = winnerSide(exThird);
      placement.third = teamFromSide(exThird, tw);
      placement.fourth = teamFromSide(exThird, tw === 1 ? 2 : 1);
    } else if (!exThird) {
      placement.jointThird = lastOk.map((f) => teamFromSide(f, loserSide(f)));
    }
  }
  return {
    standings, next, staleIds, needs, placement, bye: null, qualifiers: n * 2, groupCount: n, hasThirdFlow: true,
    qualified, koPlan, customDraw,
    thirdPlan: (!exThird && lastOk && expThird) ? expThird : null,
    hasThird: !!exThird,
    semiPlan, semiWinners, customSemi,
    knockoutCount: n === 2 ? 3 : 7 // matches in the knockout without the optional 3rd-place match
  };
}

// One call that answers: what's the standing, what can be generated next,
// which already-generated later matches are now stale (because an earlier
// score changed who plays), and which decisions only the admin can make.
export function deriveBracket(fixtures, overrides = {}, groupCount = 3) {
  const standings = computeStandings(fixtures, overrides, groupCount);
  if (groupCount === 2 || groupCount === 4) return deriveBracketGrouped(fixtures, overrides, standings, groupCount);
  if (overrides && overrides.qualifiers === 8) return deriveBracket8(fixtures, overrides, standings);
  const byId = new Map(fixtures.map((f) => [f.id, f]));
  const existingKo = ["ko-1", "ko-2", "ko-3"].map((id) => byId.get(id)).filter(Boolean);
  const existingSemi = byId.get("semi") || null;
  const existingFinal = byId.get("final") || null;
  const expectedKo = deriveKnockout(standings, overrides);
  const koValid = !!expectedKo && existingKo.length === 3 && expectedKo.every((e, i) => samePair(e, existingKo[i]));

  const staleIds = [];
  let semiInfo = null, expectedSemi = null, expectedFinal = null;
  let semiValid = false, finalValid = false;

  if (existingKo.length > 0 && !koValid) {
    existingKo.forEach((f) => staleIds.push(f.id));
    if (existingSemi) staleIds.push("semi");
    if (existingFinal) staleIds.push("final");
  } else if (koValid) {
    semiInfo = deriveSemiAndBye(existingKo, overrides);
    expectedSemi = semiInfo && !semiInfo.needsDecision ? semiInfo.semi : null;
    semiValid = !!expectedSemi && !!existingSemi && samePair(expectedSemi, existingSemi);
    if (existingSemi && !semiValid) {
      staleIds.push("semi");
      if (existingFinal) staleIds.push("final");
    } else if (semiValid) {
      expectedFinal = deriveFinal(existingSemi, semiInfo.bye);
      finalValid = !!expectedFinal && !!existingFinal && samePair(expectedFinal, existingFinal);
      if (existingFinal && !finalValid) staleIds.push("final");
    }
  } else {
    if (existingSemi) staleIds.push("semi");
    if (existingFinal) staleIds.push("final");
  }

  // left over from the 8-team flow (can't happen unless the option was changed without clearing)
  ["qf-1", "qf-2", "qf-3", "qf-4", "sf-1", "sf-2", "third"].forEach((id) => { if (byId.has(id) && !staleIds.includes(id)) staleIds.push(id); });

  let next = null;
  if (existingKo.length === 0 && expectedKo) next = { stage: "ko", fixtures: expectedKo };
  else if (koValid && !existingSemi && expectedSemi) next = { stage: "semi", fixtures: [expectedSemi] };
  else if (semiValid && !existingFinal && expectedFinal) next = { stage: "final", fixtures: [expectedFinal] };

  const needs = [];
  GROUPS.forEach((g) => { if (standings[g].unresolved) needs.push({ type: "group", group: g, rows: standings[g].rows }); });
  if (koValid && semiInfo && semiInfo.needsDecision) needs.push({ type: "bye", candidates: semiInfo.candidates });

  let placement = null;
  if (finalValid && existingFinal.done) {
    const w = winnerSide(existingFinal);
    const sw = winnerSide(existingSemi);
    placement = {
      champion: teamFromSide(existingFinal, w),
      runnerUp: teamFromSide(existingFinal, w === 1 ? 2 : 1),
      third: teamFromSide(existingSemi, sw === 1 ? 2 : 1)
    };
  }
  return {
    standings, next, staleIds, needs, placement, bye: semiInfo && semiInfo.bye ? semiInfo.bye : null, qualifiers: 6,
    // for the "Knockout draw" card: the 6 qualified teams, the planned pairings, and whether a hand-made draw is in use
    qualified: qualifiedFromStandings(standings),
    koPlan: expectedKo,
    customDraw: validKoOverride(overrides && overrides.ko, standings, overrides)
  };
}

// ------------------------------------------------------- points (pure part)
// Plays every match in order, each one using the ratings left by the previous
// one (exactly how recording matches one by one works today).
export function computeTournamentPoints(fixtures, playersById) {
  const errors = [];
  const ordered = [...fixtures].sort((a, b) => a.order - b.order);
  const groupNums = new Set(ordered.filter((f) => f.stage === "group").map((f) => f.group));
  const gc = groupNums.size === 2 ? 2 : groupNums.size === 4 ? 4 : 3;
  const eight = gc === 3 && ordered.some((f) => f.stage === "qf");
  const expected = gc === 2 ? EXPECTED_FIXTURES_2 : gc === 4 ? EXPECTED_FIXTURES_4 : eight ? EXPECTED_FIXTURES_8 : EXPECTED_FIXTURES;
  const counts = { group: 0, ko: 0, semi: 0, qf: 0, sf: 0, third: 0, final: 0 };
  ordered.forEach((f) => { if (counts[f.stage] !== undefined) counts[f.stage]++; });
  Object.keys(expected).forEach((s) => {
    if (counts[s] !== expected[s]) errors.push(`The bracket isn't complete yet (${s}: ${counts[s]} of ${expected[s]} matches generated).`);
  });
  Object.keys(counts).forEach((s) => {
    if (!(s in expected) && s !== "third" && counts[s] > 0) errors.push(`Unexpected ${s} matches found — reset the knockout matches and generate them again.`);
  });
  if (counts.third > 1 || (counts.third > 0 && !eight && gc === 3)) errors.push("Unexpected third-place match.");
  ordered.forEach((f) => {
    const ok = f.done && Number.isInteger(f.score1) && Number.isInteger(f.score2) && f.score1 >= 0 && f.score2 >= 0 && f.score1 !== f.score2;
    if (!ok) errors.push(`${f.label} (#${f.order}) doesn't have a valid result yet.`);
  });
  const ids = fixturePlayerIds(ordered);
  // a player may be on two teams of the same tournament, so count teams (not players); a match can never have the same player on both sides
  const teamIds = new Set(ordered.flatMap((f) => [f.team1Id, f.team2Id]));
  if (teamIds.size !== gc * 4) errors.push(`Expected ${gc * 4} teams but found ${teamIds.size}.`);
  ordered.forEach((f) => {
    const four = [...f.team1Players, ...f.team2Players];
    if (new Set(four).size !== 4) errors.push(`${f.label} (#${f.order}): the same player is on both sides of this match.`);
  });
  // Walkovers (a team didn't play) count in the standings / bracket as a 6-0 win but give
  // NO points and no match to anyone. Players who only appear in walkovers get nothing.
  const countedFixtures = ordered.filter((f) => f.kind !== "walkover");
  const playedIds = new Set(fixturePlayerIds(countedFixtures));
  const state = new Map();
  ids.forEach((id) => {
    const p = playersById.get(id);
    if (!p) { errors.push(`A player in this tournament no longer exists (${id}).`); return; }
    if (!playedIds.has(id)) return;
    if (!isRanked(p)) { errors.push(`${p.name || id} has no rank yet — give them a rank first.`); return; }
    state.set(id, {
      id, name: p.name || "—",
      rating: p.ratingPoints, matches: p.matchesPlayed ?? 0, wins: p.wins ?? 0, losses: p.losses ?? 0,
      start: { rating: p.ratingPoints, matchesPlayed: p.matchesPlayed ?? 0, wins: p.wins ?? 0, losses: p.losses ?? 0 }
    });
  });
  if (errors.length) return { ok: false, errors };

  const history = [];
  for (const f of countedFixtures) {
    const toPlayer = (id) => { const s = state.get(id); return { id: s.id, ratingPoints: s.rating, matchesPlayed: s.matches }; };
    const results = computeMatchPointChanges(f.team1Players.map(toPlayer), f.team2Players.map(toPlayer), f.score1, f.score2);
    results.forEach((r) => {
      const s = state.get(r.playerId);
      history.push({ fixtureId: f.id, order: f.order, ...r });
      s.rating = r.ratingAfter; s.matches += 1;
      if (r.won) s.wins += 1; else s.losses += 1;
    });
  }
  // finishing place of every player (1 champion, 2 runner-up, 3 third) — a player on two teams counts with their best team
  const place = new Map();
  const setPlace = (ids2, n) => ids2.forEach((id) => { if (!place.has(id) || place.get(id) > n) place.set(id, n); });
  const winnersOf = (f) => (f.score1 > f.score2 ? f.team1Players : f.team2Players);
  const losersOf = (f) => (f.score1 > f.score2 ? f.team2Players : f.team1Players);
  const finalFx = ordered.find((f) => f.stage === "final");
  const thirdFx = ordered.find((f) => f.stage === "third");
  if (finalFx) { setPlace(winnersOf(finalFx), 1); setPlace(losersOf(finalFx), 2); }
  if (thirdFx) setPlace(winnersOf(thirdFx), 3);
  else ordered.filter((f) => f.stage === "sf" || f.stage === "semi").forEach((f) => setPlace(losersOf(f), 3));
  const players = [...state.values()].map((s) => {
    const pl = place.get(s.id) || null;
    const floor = pl ? PROTECTION_FLOORS[pl] : undefined;
    const protection = floor === undefined ? 0 : Math.max(0, floor - (s.rating - s.start.rating));
    return {
      id: s.id, name: s.name, before: s.start, place: pl, protection,
      after: { rating: s.rating + protection, matchesPlayed: s.matches, wins: s.wins, losses: s.losses }
    };
  });
  return { ok: true, errors: [], players, history, matches: countedFixtures, walkovers: ordered.length - countedFixtures.length };
}

// -------------------------------------------------------- Firestore helpers
const fixturesCol = (tid) => collection(db, "tournaments", tid, "fixtures");

export async function fetchFixtures(tid) {
  const snap = await getDocs(fixturesCol(tid));
  return snap.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => a.order - b.order);
}

export async function createFixtures(tid, fixtures) {
  const batch = writeBatch(db);
  fixtures.forEach((f) => {
    const { id, ...data } = f;
    batch.set(doc(db, "tournaments", tid, "fixtures", id), { ...data, createdAt: serverTimestamp() });
  });
  await batch.commit();
}

// extra.kind = "walkover" (an excused walkover: no points) | null ;
// extra.forfeit = 1 | 2 (that team forfeited: recorded as a 3-6 loss, points DO apply) | null.
// extra.noShow = 1 | 2 (together with kind "walkover": that team didn't arrive on time — same as an
// excused walkover for points/standings, but recorded as a late no-show) | null.
// A normal save resets all of them, so editing a result back to a normal one works.
export async function saveFixtureScore(tid, fixtureId, score1, score2, extra = {}) {
  await updateDoc(doc(db, "tournaments", tid, "fixtures", fixtureId), {
    score1, score2, done: true, kind: extra.kind ?? null, forfeit: extra.forfeit ?? null, retired: null, noShow: extra.noShow ?? null
  });
}

export async function deleteFixtures(tid, ids) {
  if (!ids.length) return;
  const batch = writeBatch(db);
  ids.forEach((id) => batch.delete(doc(db, "tournaments", tid, "fixtures", id)));
  await batch.commit();
}

export async function saveOverrides(tid, overrides) {
  await updateDoc(doc(db, "tournaments", tid), { bracketOverrides: overrides });
}

const near = (a, b) => typeof a === "number" && typeof b === "number" && Math.abs(a - b) < 1e-6;

// Writes the points for the WHOLE tournament in one transaction: either every
// player, match and history entry is saved, or nothing is. The players are
// re-read inside the transaction, so it can never use stale ratings.
// extra (optional): extra fields to save on the tournament in the SAME transaction (used to mark it completed + set the champion).
export async function applyTournamentPoints(tid, fixtures, extra = null) {
  const tRef = doc(db, "tournaments", tid);
  const ids = fixturePlayerIds(fixtures);
  const finalizeId = `fin-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const baseMs = Date.now();

  return runTransaction(db, async (tx) => {
    const tSnap = await tx.get(tRef);
    if (!tSnap.exists()) throw new Error("Tournament not found.");
    if (tSnap.data().pointsApplied) throw new Error("Points were already calculated for this tournament.");
    const snaps = await Promise.all(ids.map((id) => tx.get(doc(db, "players", id))));
    const playersById = new Map();
    snaps.forEach((s, i) => { if (s.exists()) playersById.set(ids[i], { id: ids[i], ...s.data() }); });

    const calc = computeTournamentPoints(fixtures, playersById);
    if (!calc.ok) throw Object.assign(new Error(calc.errors.join("\n")), { code: "validation", errors: calc.errors });

    const matchIds = [];
    const historyIds = [];
    const matchRefByFixture = new Map();
    calc.matches.forEach((f) => {
      const ref = doc(collection(db, "matches"));
      matchRefByFixture.set(f.id, ref);
      matchIds.push(ref.id);
      tx.set(ref, {
        tournamentId: tid, round: f.label, team1: f.team1Players, team2: f.team2Players,
        team1Games: f.score1, team2Games: f.score2, fixtureId: f.id, finalizeId,
        createdAt: Timestamp.fromMillis(baseMs + f.order * 1000)
      });
    });
    calc.history.forEach((h) => {
      const ref = doc(collection(db, "ratingHistory"));
      historyIds.push(ref.id);
      tx.set(ref, {
        playerId: h.playerId, matchId: matchRefByFixture.get(h.fixtureId).id, tournamentId: tid, finalizeId,
        ratingBefore: h.ratingBefore, opponentAvgRating: h.opponentAvg, expectedScore: h.expectedScore,
        actualResult: h.actualResult, marginMultiplier: h.marginMultiplier, kFactor: h.kFactor,
        pointsChange: h.pointsChange, ratingAfter: h.ratingAfter,
        createdAt: Timestamp.fromMillis(baseMs + h.order * 1000)
      });
    });
    const summaryPlayers = {};
    calc.players.forEach((p) => {
      tx.update(doc(db, "players", p.id), {
        ratingPoints: p.after.rating, matchesPlayed: p.after.matchesPlayed, wins: p.after.wins, losses: p.after.losses,
        ...(p.protection > 0 ? { bonusPoints: increment(p.protection) } : {})
      });
      summaryPlayers[p.id] = { name: p.name, before: p.before, after: p.after, protection: p.protection };
    });
    const completion = extra && extra.status
      ? { status: extra.status, championName: extra.championName || "", completedByPoints: true, statusBeforePoints: tSnap.data().status || "upcoming", championBeforePoints: tSnap.data().championName || "" }
      : {};
    tx.update(tRef, {
      pointsApplied: true, appliedFinalizeId: finalizeId, appliedAt: serverTimestamp(),
      appliedMatchIds: matchIds, appliedHistoryIds: historyIds, appliedSummary: summaryPlayers,
      ...completion
    });
    return { finalizeId, players: calc.players, matchCount: matchIds.length, historyCount: historyIds.length };
  });
}

// Re-reads everything the calculation wrote and compares it to what was
// supposed to be written.
export async function verifyApplied(tid) {
  const tSnap = await getDoc(doc(db, "tournaments", tid));
  const t = tSnap.exists() ? tSnap.data() : null;
  if (!t || !t.pointsApplied) return { ok: false, notApplied: true, mismatches: [], checked: 0, total: 0 };
  const entries = Object.entries(t.appliedSummary || {});
  const mismatches = [];
  for (const [id, s] of entries) {
    const snap = await getDoc(doc(db, "players", id));
    if (!snap.exists()) { mismatches.push(`${s.name}: player not found`); continue; }
    const d = snap.data();
    const a = s.after;
    if (!near(d.ratingPoints, a.rating) || d.matchesPlayed !== a.matchesPlayed || d.wins !== a.wins || d.losses !== a.losses) {
      mismatches.push(`${s.name}: expected ${Math.round(a.rating)} pts / ${a.matchesPlayed} matches, found ${Math.round(d.ratingPoints ?? 0)} pts / ${d.matchesPlayed ?? 0} matches`);
    }
  }
  const [hSnap, mSnap] = await Promise.all([
    getDocs(query(collection(db, "ratingHistory"), where("finalizeId", "==", t.appliedFinalizeId))),
    getDocs(query(collection(db, "matches"), where("finalizeId", "==", t.appliedFinalizeId)))
  ]);
  const expectedHistory = (t.appliedHistoryIds || []).length;
  const expectedMatches = (t.appliedMatchIds || []).length;
  if (hSnap.size !== expectedHistory) mismatches.push(`History entries: expected ${expectedHistory}, found ${hSnap.size}`);
  if (mSnap.size !== expectedMatches) mismatches.push(`Matches: expected ${expectedMatches}, found ${mSnap.size}`);
  return {
    ok: mismatches.length === 0, checked: entries.length - mismatches.filter((m) => !m.startsWith("History") && !m.startsWith("Matches")).length,
    total: entries.length, mismatches, historyCount: hSnap.size, matchCount: mSnap.size
  };
}

// Undoes a calculation — only if nobody's numbers changed since (no later
// matches, no manual rank edit), otherwise it refuses and changes nothing.
export async function revertTournamentPoints(tid) {
  const tRef = doc(db, "tournaments", tid);
  return runTransaction(db, async (tx) => {
    const tSnap = await tx.get(tRef);
    const t = tSnap.exists() ? tSnap.data() : null;
    if (!t || !t.pointsApplied) throw new Error("There are no calculated points to undo for this tournament.");
    const entries = Object.entries(t.appliedSummary || {});
    const snaps = await Promise.all(entries.map(([id]) => tx.get(doc(db, "players", id))));
    const problems = [];
    entries.forEach(([id, s], i) => {
      const snap = snaps[i];
      if (!snap.exists()) { problems.push(`${s.name}: the player was deleted`); return; }
      const d = snap.data();
      const a = s.after;
      if (!near(d.ratingPoints, a.rating) || d.matchesPlayed !== a.matchesPlayed || d.wins !== a.wins || d.losses !== a.losses) {
        problems.push(`${s.name}: points or matches changed after the calculation, so it can't be undone safely`);
      }
    });
    if (problems.length) throw Object.assign(new Error(problems.join("\n")), { code: "validation", errors: problems });

    entries.forEach(([id, s]) => {
      tx.update(doc(db, "players", id), {
        ratingPoints: s.before.rating, matchesPlayed: s.before.matchesPlayed, wins: s.before.wins, losses: s.before.losses,
        ...(s.protection > 0 ? { bonusPoints: increment(-s.protection) } : {})
      });
    });
    (t.appliedMatchIds || []).forEach((mid) => tx.delete(doc(db, "matches", mid)));
    (t.appliedHistoryIds || []).forEach((hid) => tx.delete(doc(db, "ratingHistory", hid)));
    // if the points calculation marked the tournament completed, put its status and champion back
    const undoCompletion = t.completedByPoints
      ? { status: t.statusBeforePoints || "upcoming", championName: t.championBeforePoints || "", completedByPoints: null, statusBeforePoints: null, championBeforePoints: null }
      : {};
    tx.update(tRef, {
      pointsApplied: false, appliedFinalizeId: null, appliedAt: null,
      appliedMatchIds: null, appliedHistoryIds: null, appliedSummary: null,
      ...undoCompletion
    });
    return { restored: entries.length };
  });
}

