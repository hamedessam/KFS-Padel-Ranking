// Shared helpers: password hashing (SHA-256 + per-user salt) and code/password generation

export function randomSalt(len = 16) {
  const bytes = crypto.getRandomValues(new Uint8Array(len));
  return Array.from(bytes).map(b => b.toString(16).padStart(2, "0")).join("");
}

export async function hashPassword(password, salt) {
  const enc = new TextEncoder();
  const data = enc.encode(salt + ":" + password);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, "0")).join("");
}

// Generates a readable random password like "PDL-7K2M9Q" style but without ambiguous chars (0/O, 1/I/L)
export function generatePassword(len = 8) {
  const chars = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  let out = "";
  const bytes = crypto.getRandomValues(new Uint8Array(len));
  for (let i = 0; i < len; i++) out += chars[bytes[i] % chars.length];
  return out;
}

// Generates a player code like PX-461 given a running sequence number
export function playerCodeFromSeq(seq) {
  return `PX-${String(seq).padStart(3, "0")}`;
}

import { getLang } from "./i18n.js";

// Tier is always derived from points — never chosen manually — so nobody
// can dispute "why did you put me in Silver". The math decides, not a person.
//
// 5 ranks of 500 points each, every rank starting on a multiple of 500:
// Bronze 0-499, Silver 500-999, Gold 1000-1499, Diamond 1500-1999 (so exactly
// 1000 is Gold 1), each split into 3 tiers of ~167 points. A HIGHER number is a
// HIGHER tier (Gold 3 is above Gold 1). Elite is 2000+ with no ceiling and no
// sub-tiers.
//
// `min` = the first point of the tier (this is what decides the tier).
// `start` = where a player is PLACED when the admin gives them that tier: the
// middle of the tier, so one lost match can't demote them straight away.
// (Elite has no ceiling, so it gets a small cushion above 2000.)
const TIER_THRESHOLDS = [
  { min: 2000, tier: "elite", start: 2050 },
  { min: 1834, tier: "diamond_3", start: 1917 },
  { min: 1667, tier: "diamond_2", start: 1750 },
  { min: 1500, tier: "diamond_1", start: 1583 },
  { min: 1334, tier: "gold_3", start: 1417 },
  { min: 1167, tier: "gold_2", start: 1250 },
  { min: 1000, tier: "gold_1", start: 1083 },
  { min: 834, tier: "silver_3", start: 917 },
  { min: 667, tier: "silver_2", start: 750 },
  { min: 500, tier: "silver_1", start: 583 },
  { min: 334, tier: "bronze_3", start: 417 },
  { min: 167, tier: "bronze_2", start: 250 },
  { min: -Infinity, tier: "bronze_1", start: 83 }
];

export function tierFromPoints(points) {
  const p = Math.round(points ?? 0);
  for (const t of TIER_THRESHOLDS) {
    if (p >= t.min) return t.tier;
  }
  return "bronze_1";
}

// A player with no rating yet (ratingPoints null/absent) is "unranked".
export function isRanked(player) {
  return player.ratingPoints !== null && player.ratingPoints !== undefined;
}

// Every tier (lowest -> highest) with its real range and its starting points,
// read straight from TIER_THRESHOLDS so it can never drift from the real
// boundaries. `max` is null for Elite (no ceiling).
export function tierStartOptions() {
  const asc = [...TIER_THRESHOLDS].reverse();
  return asc.map((t, i) => ({
    tier: t.tier,
    points: t.start,
    min: Number.isFinite(t.min) ? t.min : 0,
    max: i + 1 < asc.length ? asc[i + 1].min - 1 : null
  }));
}

const FAMILY_NAMES = {
  ar: { bronze: "برونزي", silver: "فضي", gold: "ذهبي", diamond: "دايموند", elite: "إيليت" },
  en: { bronze: "Bronze", silver: "Silver", gold: "Gold", diamond: "Diamond", elite: "Elite" }
};

// "silver" -> "Silver" / "فضي" (no tier number) — for tournament rank badges
export function rankFamilyLabel(family) {
  const names = FAMILY_NAMES[getLang()] || FAMILY_NAMES.en;
  return names[family] || family;
}

export function tierMeta(tierId) {
  // tierId format: "silver_3", "gold_1", "diamond_2" etc. — or just "elite"
  // (no sub-tiers).
  const [family, level] = (tierId || "bronze_1").split("_");
  const familyNames = FAMILY_NAMES[getLang()] || FAMILY_NAMES.en;
  return {
    family,
    level: level || "E", // text shown inside the shield badge
    displayName: `${familyNames[family] || family} ${level || ""}`.trim(),
    cssClass: family
  };
}

// How far a player is through their current tier, and what the next one is.
// Used by the rank card (progress bar). Reads TIER_THRESHOLDS so it can never
// drift from the real boundaries. next = null at the top (Elite).
export function tierProgress(points) {
  const p = Math.max(0, Math.round(points ?? 0));
  const asc = [...TIER_THRESHOLDS].reverse(); // lowest -> highest
  const tier = tierFromPoints(p);
  const i = Math.max(0, asc.findIndex((t) => t.tier === tier));
  const from = Number.isFinite(asc[i].min) ? asc[i].min : 0;
  const nextT = asc[i + 1] || null;
  if (!nextT) return { tier, next: null, from, to: null, pct: 100, remaining: 0 };
  const to = nextT.min;
  const pct = Math.max(0, Math.min(100, ((p - from) / (to - from)) * 100));
  return { tier, next: nextT.tier, from, to, pct, remaining: Math.max(0, to - p) };
}

// One hand-drawn emblem per rank family (flat layered shapes, no gradients, so it
// renders the same wherever it sits). Bronze/Silver/Gold = shield (Gold has a small
// crown), Diamond = faceted gem, Elite = purple shield with a crown.
// `level` is the tier number shown inside (1-3); small sizes skip the details.
const EMBLEM_COLORS = {
  bronze: { main: "#b98a5a", dark: "#6f4d2c", light: "#e0b588" },
  silver: { main: "#b9c2c8", dark: "#6f797f", light: "#eef2f4" },
  gold: { main: "#e3b74e", dark: "#8f6a16", light: "#fae9a8" },
  elite: { main: "#b98cff", dark: "#5f3aa6", light: "#efe3ff" }
};
export function rankEmblemSvg(family, level, size = 60, hollow = false) {
  const w = Math.round(size * 0.9);
  if (hollow) { // outline only (used for inactive players)
    const col = family === "diamond" ? "#7fd6f5" : (EMBLEM_COLORS[family] || EMBLEM_COLORS.bronze).main;
    const pts = family === "diamond" ? "28,18 72,18 94,42 50,102 6,42" : "50,6 92,22 92,64 50,104 8,64 8,22";
    return `<svg width="${w}" height="${size}" viewBox="0 0 100 112" aria-hidden="true" focusable="false"><polygon points="${pts}" fill="none" stroke="${col}" stroke-width="9" stroke-linejoin="round"/></svg>`;
  }
  const small = size < 28;
  const num = (y, fs, fill) => (small || !level || level === "E") ? "" :
    `<text x="50" y="${y}" text-anchor="middle" font-size="${fs}" font-weight="700" fill="${fill}" font-family="'Space Mono', monospace">${level}</text>`;
  let body;
  if (family === "diamond") {
    body = `<polygon points="26,14 74,14 98,42 50,106 2,42" fill="#7fd6f5"/>
      <polygon points="26,14 38,42 2,42" fill="#b8ecfb"/><polygon points="74,14 62,42 98,42" fill="#5fb9d8"/>
      <polygon points="26,14 74,14 62,42 38,42" fill="#d8f5fd"/><polygon points="2,42 38,42 50,106" fill="#6cc7e6"/>
      <polygon points="98,42 62,42 50,106" fill="#4fa9c8"/><polygon points="38,42 62,42 50,106" fill="#8fdcf5"/>${num(37, 22, "#0b3140")}`;
  } else {
    const c = EMBLEM_COLORS[family] || EMBLEM_COLORS.bronze;
    let detail = "";
    if (!small) {
      detail = `<polygon points="50,14 85,28 85,63 50,97 15,63 15,28" fill="${c.dark}"/>`;
      if (family === "gold") detail += `<polygon points="32,46 36,30 44,38 50,28 56,38 64,30 68,46" fill="${c.light}"/>${num(82, 32, "#fff8e0")}`;
      else if (family === "elite") detail += `<polygon points="28,44 38,66 50,36 62,66 72,44 70,76 30,76" fill="${c.light}"/>`;
      else detail += num(68, 40, "#f5f3ea");
    } else if (family === "elite") {
      detail = `<polygon points="30,42 38,62 50,34 62,62 70,42 68,72 32,72" fill="${c.light}"/>`;
    }
    body = `<polygon points="50,2 96,20 96,66 50,110 4,66 4,20" fill="${c.main}"/>
      <polygon points="50,2 4,20 4,66 50,110" fill="#fff" opacity=".18"/>${detail}`;
  }
  return `<svg width="${w}" height="${size}" viewBox="0 0 100 112" aria-hidden="true" focusable="false">${body}</svg>`;
}

// ---------------- tournament rank rules ----------------
// A tournament can be limited to one rank (bronze / silver / gold / diamond /
// elite). No rank on the tournament = open to everyone (how every older
// tournament behaves).
//   - registering a team of your own: players OF that rank only
//   - being picked as a partner / sending a join request: players of that
//     rank, or of the rank directly below it (Bronze is the bottom: Bronze
//     tournaments are Bronze only)
// Players with no rank yet can't take part in a ranked tournament.
export const RANK_FAMILIES = ["bronze", "silver", "gold", "diamond", "elite"];

export function playerRankFamily(player) {
  if (!isRanked(player)) return null;
  return tierFromPoints(player.ratingPoints).split("_")[0];
}

export function rankBelow(family) {
  const i = RANK_FAMILIES.indexOf(family);
  return i > 0 ? RANK_FAMILIES[i - 1] : null;
}

// The ranks a tournament is open to, as an array in ladder order. New
// tournaments store `ranks: [...]`; older ones only have a single `rank`
// string (still understood). Empty array = open to everyone.
export function tournamentRanks(tournament) {
  if (!tournament) return [];
  const list = Array.isArray(tournament.ranks)
    ? tournament.ranks
    : (tournament.rank ? [tournament.rank] : []);
  return RANK_FAMILIES.filter((f) => list.includes(f));
}

// Founding a team and being a partner follow the same rule now: the player's
// rank must be one of the tournament's selected ranks (no "one rank below"
// extra any more). Open tournaments (no ranks) = everyone.
export function canFoundTeam(player, tournament) {
  const ranks = tournamentRanks(tournament);
  if (ranks.length === 0) return true;
  const f = playerRankFamily(player);
  return f !== null && ranks.includes(f);
}

export function canBePartner(player, tournament) {
  return canFoundTeam(player, tournament);
}

// ---------------- activity ("inactive" players) ----------------
// A ranked player becomes INACTIVE after missing INACTIVE_AFTER tournaments in a row
// that were open for their (current) rank. Their points are never touched — they only
// leave the numbered ranking / podium until they play again.
//  - counts only tournaments that are finished (status Completed) and were created
//    after the player joined
//  - "played" = if the tournament's points were calculated (Results tab), the players
//    who actually received points; otherwise the registered list (with a team, not just
//    the waiting list) at the moment the admin marks it Completed — so removing no-shows
//    before marking it Completed is what confirms who really played
//  - registering for an upcoming tournament does NOT bring anyone back; it is only
//    reported (`registered`) so the app can tell an inactive player they're signed up
// Needs no stored field: it is worked out from the tournaments list.
export const INACTIVE_AFTER = 3;

export function activityStatus(player, tournaments, limit = INACTIVE_AFTER) {
  const none = { inactive: false, missed: 0, registered: false };
  if (!isRanked(player) || !Array.isArray(tournaments)) return none;
  const ms = (ts) => (ts && ts.toDate ? ts.toDate().getTime() : 0);
  const joined = ms(player.createdAt);
  const isCurrent = (t) => ["upcoming", "live"].includes(t.status || "upcoming");
  const played = (t) => {
    if (t.pointsApplied && t.appliedSummary && typeof t.appliedSummary === "object") {
      return Object.prototype.hasOwnProperty.call(t.appliedSummary, player.id);
    }
    return (t.participantIds || []).includes(player.id) && !(t.waitingList || []).includes(player.id);
  };
  const eligible = tournaments.filter((t) => canFoundTeam(player, t) && !(joined && ms(t.createdAt) && ms(t.createdAt) < joined));
  const registered = eligible.some((t) => isCurrent(t) && played(t));
  const done = eligible.filter((t) => !isCurrent(t)).sort((a, b) => ms(b.createdAt) - ms(a.createdAt));
  let missed = 0;
  for (const t of done) {
    if (played(t)) break;
    missed++;
  }
  return { inactive: missed >= limit, missed, registered };
}

// Renders inner content for an avatar container (a div/span already carrying
// the .avatar or .lb-avatar class): either the player's uploaded photo or a
// fallback initial letter. Caller just does `container.innerHTML = avatarHtml(player)`.
export function avatarHtml(player) {
  if (player.avatarUrl) {
    return `<img src="${player.avatarUrl}" alt="">`;
  }
  return (player.name || "?").trim().charAt(0).toUpperCase();
}

// First 20 registered players (by sequential player code) are Founding Members.
export function isFoundingMember(player) {
  const codeNum = parseInt((player.playerCode || "").replace(/\D/g, ""), 10);
  return Boolean(codeNum) && codeNum <= 20;
}

// ---------------- rating engine (ELO + margin-of-victory) ----------------
// K-factor: faster movement for provisional players (<20 rated matches) so
// tiers separate quickly; steadier for established players so one match
// against a newcomer doesn't swing them wildly.
export function kFactorFor(matchesPlayed) {
  return (matchesPlayed ?? 0) < 20 ? 40 : 20;
}

// 6-0 (blowout) hits harder than 7-6 (tiebreak squeaker). Capped so a freak
// scoreline (like a 10-2 super-tiebreak) can't blow the multiplier out.
export function marginMultiplier(gamesA, gamesB) {
  const diff = Math.abs(gamesA - gamesB);
  return Math.min(0.5 + diff / 6, 1.6);
}

function avgRating(players) {
  return players.reduce((sum, p) => sum + (p.ratingPoints ?? 1000), 0) / players.length;
}

// team1/team2: arrays of exactly 2 player objects {id, ratingPoints, matchesPlayed}.
// Returns one result per player (4 total), each computed individually against
// the OPPONENT TEAM AVERAGE — so a weaker player on the winning team gains more
// than their stronger teammate, and vice versa on a loss.
export function computeMatchPointChanges(team1, team2, team1Games, team2Games) {
  const team1Avg = avgRating(team1);
  const team2Avg = avgRating(team2);
  const team1Won = team1Games > team2Games;
  const multiplier = marginMultiplier(team1Games, team2Games);

  const entries = [
    ...team1.map((p) => ({ player: p, opponentAvg: team2Avg, won: team1Won })),
    ...team2.map((p) => ({ player: p, opponentAvg: team1Avg, won: !team1Won }))
  ];

  return entries.map(({ player, opponentAvg, won }) => {
    const ratingBefore = player.ratingPoints ?? 1000;
    const expectedScore = 1 / (1 + Math.pow(10, (opponentAvg - ratingBefore) / 400));
    const actualResult = won ? 1 : 0;
    const k = kFactorFor(player.matchesPlayed);
    // Ratings never go below 0 (Bronze starts at 0), so a loss can't push
    // anyone negative — and pointsChange reflects what was really applied.
    const ratingAfter = Math.max(0, ratingBefore + k * multiplier * (actualResult - expectedScore));
    const pointsChange = ratingAfter - ratingBefore;
    return {
      playerId: player.id,
      ratingBefore,
      ratingAfter,
      opponentAvg,
      expectedScore,
      actualResult,
      marginMultiplier: multiplier,
      kFactor: k,
      pointsChange,
      won
    };
  });
}

// ---------------------------------------------------------------- head to head / rivals (pure functions, no Firestore)
// A "match" doc: { team1:[id,id], team2:[id,id], team1Games, team2Games, round, tournamentId, createdAt }.
// normalizeMatches turns docs ({id, ...data}) into a simple shape and drops anything without a clear winner.
export function normalizeMatches(docs) {
  const ms = (m) => (m.createdAt && m.createdAt.toDate ? m.createdAt.toDate().getTime() : (typeof m.createdAt === "number" ? m.createdAt : 0));
  return docs
    .filter((m) => Array.isArray(m.team1) && Array.isArray(m.team2) && Number.isFinite(m.team1Games) && Number.isFinite(m.team2Games) && m.team1Games !== m.team2Games)
    .map((m) => ({ id: m.id, t1: m.team1, t2: m.team2, g1: m.team1Games, g2: m.team2Games, round: m.round || "", tid: m.tournamentId || "", at: ms(m) }));
}

// chance (0..1) that a player rated `a` beats one rated `b` (same expected-score formula the rating uses)
export function winChance(a, b) { return 1 / (1 + Math.pow(10, (b - a) / 400)); }

// all matches where `myId` and `otherId` met (opposite teams) or played together (same team), newest first
export function h2hBetween(myId, otherId, matches) {
  const against = [], together = [];
  matches.forEach((m) => {
    const mine1 = m.t1.includes(myId), mine2 = m.t2.includes(myId);
    if (!mine1 && !mine2) return;
    const myTeam = mine1 ? m.t1 : m.t2, theirTeam = mine1 ? m.t2 : m.t1;
    const mineG = mine1 ? m.g1 : m.g2, theirG = mine1 ? m.g2 : m.g1;
    const row = { id: m.id, at: m.at, tid: m.tid, round: m.round, myTeam, theirTeam, mine: mineG, theirs: theirG, won: mineG > theirG };
    if (theirTeam.includes(otherId)) against.push(row);
    else if (myTeam.includes(otherId)) together.push(row);
  });
  const newest = (a, b) => b.at - a.at;
  return { against: against.sort(newest), together: together.sort(newest) };
}

// the four "rivals" of one player: toughest opponent, favourite opponent, most faced, best partner.
// Only people met / teamed with at least `minMeet` times count; null where nobody qualifies.
export function rivalsOf(myId, matches, minMeet = 2) {
  const opp = new Map(), par = new Map();
  const bump = (map, id, won, at) => {
    const r = map.get(id) || { id, played: 0, wins: 0, losses: 0, last: 0 };
    r.played++; if (won) r.wins++; else r.losses++; r.last = Math.max(r.last, at);
    map.set(id, r);
  };
  matches.forEach((m) => {
    const mine1 = m.t1.includes(myId), mine2 = m.t2.includes(myId);
    if (!mine1 && !mine2) return;
    const myTeam = mine1 ? m.t1 : m.t2, theirTeam = mine1 ? m.t2 : m.t1;
    const won = (mine1 ? m.g1 : m.g2) > (mine1 ? m.g2 : m.g1);
    theirTeam.forEach((id) => bump(opp, id, won, m.at));
    myTeam.filter((id) => id !== myId).forEach((id) => bump(par, id, won, m.at));
  });
  const pick = (map, better) => [...map.values()].filter((r) => r.played >= minMeet).sort(better)[0] || null;
  const rate = (r) => r.wins / r.played;
  const byRateAsc = (a, b) => rate(a) - rate(b) || b.losses - a.losses || b.last - a.last;
  const byRateDesc = (a, b) => rate(b) - rate(a) || b.wins - a.wins || b.last - a.last;
  const nemesis = pick(opp, byRateAsc), victim = pick(opp, byRateDesc), partner = pick(par, byRateDesc);
  return {
    nemesis: nemesis && rate(nemesis) < 0.5 ? nemesis : null,
    victim: victim && rate(victim) > 0.5 ? victim : null,
    mostFaced: pick(opp, (a, b) => b.played - a.played || b.last - a.last),
    bestPartner: partner && rate(partner) >= 0.5 ? partner : null
  };
}

// titles from the Final matches: Map(playerId -> { champ, runner }); each tournament counts once
export function titleCounts(finals) {
  const map = new Map(), seen = new Set();
  const add = (id, key) => { const r = map.get(id) || { champ: 0, runner: 0 }; r[key]++; map.set(id, r); };
  finals.forEach((m) => {
    if (m.tid && seen.has(m.tid)) return;
    seen.add(m.tid);
    const winners = m.g1 > m.g2 ? m.t1 : m.t2, losers = m.g1 > m.g2 ? m.t2 : m.t1;
    winners.forEach((id) => add(id, "champ")); losers.forEach((id) => add(id, "runner"));
  });
  return map;
}

// ---------------- usage statistics (tracker.js writes, admin Stats tab reads) ----------------
// "YYYY-MM-DD" in Egypt time, so one tracked day = one Egyptian day on every device.
const CAIRO_DAY = new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Cairo", year: "numeric", month: "2-digit", day: "2-digit" });
export function cairoDay(d = new Date()) { return CAIRO_DAY.format(d); }

// docs = the usageStats documents' data (one per player per day). Pure function.
// Returns everything the Stats tab shows, already summed.
export function aggregateUsage(docs) {
  const num = (v) => (typeof v === "number" && isFinite(v) ? v : 0);
  const players = new Map(), dayPlayers = new Map(), hours = new Array(24).fill(0);
  const pages = {}, profiles = new Map(), events = {};
  docs.forEach((d) => {
    if (!d || !d.playerId || !d.day) return;
    const p = players.get(d.playerId) || { id: d.playerId, sec: 0, opens: 0, days: new Set(), lastDay: "", device: "", pwa: false, lang: "" };
    p.sec += num(d.activeSec); p.opens += num(d.opens); p.days.add(d.day);
    if (d.day >= p.lastDay) { p.lastDay = d.day; p.device = d.device || p.device; p.lang = d.lang || p.lang; }
    if (d.pwa) p.pwa = true;
    players.set(d.playerId, p);
    if (num(d.activeSec) > 0 || num(d.opens) > 0) {
      if (!dayPlayers.has(d.day)) dayPlayers.set(d.day, new Set());
      dayPlayers.get(d.day).add(d.playerId);
    }
    Object.entries(d.pages || {}).forEach(([k, v]) => { (pages[k] ||= { sec: 0, views: 0 }).sec += num(v); });
    Object.entries(d.pageViews || {}).forEach(([k, v]) => { (pages[k] ||= { sec: 0, views: 0 }).views += num(v); });
    Object.entries(d.hours || {}).forEach(([h, v]) => { if (h >= 0 && h < 24) hours[Number(h)] += num(v); });
    Object.entries(d.events || {}).forEach(([k, v]) => { events[k] = (events[k] || 0) + num(v); });
    Object.entries(d.profiles || {}).forEach(([id, v]) => {
      const r = profiles.get(id) || { id, views: 0, viewers: new Set() };
      r.views += num(v); r.viewers.add(d.playerId); profiles.set(id, r);
    });
  });
  const list = Array.from(players.values()).map((p) => ({ ...p, days: p.days.size }));
  const count = (key) => list.reduce((o, p) => { const k = p[key] || "unknown"; o[k] = (o[k] || 0) + 1; return o; }, {});
  return {
    players: list,
    days: Array.from(dayPlayers.entries()).map(([day, s]) => ({ day, players: s.size })).sort((a, b) => a.day.localeCompare(b.day)),
    pages: Object.entries(pages).map(([page, v]) => ({ page, ...v })).sort((a, b) => b.sec - a.sec),
    profiles: Array.from(profiles.values()).map((r) => ({ id: r.id, views: r.views, viewers: r.viewers.size })).sort((a, b) => b.views - a.views),
    hours, events,
    devices: count("device"), langs: count("lang"),
    installed: list.filter((p) => p.pwa).length
  };
}

// one row per tournament, newest first: winning pair, runners-up and the Final score (finals = normalizeMatches output)
export function finalsHistory(finals) {
  const seen = new Set(), out = [];
  finals.forEach((m) => {
    if (m.tid && seen.has(m.tid)) return; // same rule as titleCounts: each tournament counts once
    seen.add(m.tid);
    const w = m.g1 > m.g2;
    out.push({ tid: m.tid, at: m.at, win: w ? m.t1 : m.t2, lose: w ? m.t2 : m.t1, score: w ? [m.g1, m.g2] : [m.g2, m.g1] });
  });
  return out.sort((a, b) => b.at - a.at);
}

// players with at least one title, most titles first (runner-ups break ties): [{ id, champ, runner }]
export function titleBoard(map) {
  return Array.from(map, ([id, v]) => ({ id, champ: v.champ, runner: v.runner }))
    .filter((x) => x.champ > 0)
    .sort((a, b) => b.champ - a.champ || b.runner - a.runner);
}

// champions of the most recent tournament: the winning pair of the newest "Final" (finals = normalizeMatches output)
export function latestChampions(finals) {
  let best = null;
  finals.forEach((m) => { if (!best || m.at > best.at) best = m; });
  if (!best) return null;
  const w = best.g1 > best.g2;
  return { tid: best.tid, at: best.at, ids: w ? best.t1 : best.t2, score: w ? [best.g1, best.g2] : [best.g2, best.g1] };
}

// ---------------- achievements ----------------
// Each one is "metric >= target". Metrics come from numbers the app already has: wins / matchesPlayed on the player,
// and the player's Finals (reached / won) from the cached Final matches. Which ones a player has completed (and when)
// is stored on the player doc as `achievements: { id: completedAtMs }`.
// `v` = the version that introduced it. Players already past a newer achievement when it appears get it recorded silently (see ACH_VERSION).
export const ACH_VERSION = 2;
export const ACHIEVEMENTS = [
  { id: "first_win", group: "wins", metric: "wins", target: 1, v: 1 },
  { id: "winner", group: "wins", metric: "wins", target: 5, v: 1 },
  { id: "on_a_roll", group: "wins", metric: "wins", target: 10, v: 1 },
  { id: "dominator", group: "wins", metric: "wins", target: 25, v: 1 },
  { id: "unstoppable", group: "wins", metric: "wins", target: 50, v: 2 },
  { id: "legend", group: "wins", metric: "wins", target: 100, v: 2 },
  { id: "starter", group: "played", metric: "played", target: 5, v: 1 },
  { id: "hooked", group: "played", metric: "played", target: 15, v: 1 },
  { id: "committed", group: "played", metric: "played", target: 30, v: 2 },
  { id: "seasoned", group: "played", metric: "played", target: 50, v: 1 },
  { id: "centurion", group: "played", metric: "played", target: 100, v: 1 },
  { id: "marathon", group: "played", metric: "played", target: 200, v: 2 },
  { id: "champion", group: "titles", metric: "titles", target: 1, v: 1 },
  { id: "double_champ", group: "titles", metric: "titles", target: 2, v: 1 },
  { id: "hat_trick", group: "titles", metric: "titles", target: 3, v: 1 },
  { id: "dynasty", group: "titles", metric: "titles", target: 5, v: 2 },
  { id: "hall_of_famer", group: "titles", metric: "titles", target: 10, v: 2 },
  { id: "first_final", group: "finals", metric: "finals", target: 1, v: 1 },
  { id: "finals_3", group: "finals", metric: "finals", target: 3, v: 2 },
  { id: "finals_5", group: "finals", metric: "finals", target: 5, v: 2 }
];

// current value of every metric for one player; `history` = finalsHistory rows (newest first)
export function achievementMetrics(player, history) {
  const mine = (history || []).filter((r) => r.win.includes(player.id) || r.lose.includes(player.id));
  return { wins: player.wins ?? 0, played: player.matchesPlayed ?? 0, finals: mine.length, titles: mine.filter((r) => r.win.includes(player.id)).length };
}

// ids the player currently meets
export function achievementsMet(metrics) {
  return ACHIEVEMENTS.filter((a) => (metrics[a.metric] ?? 0) >= a.target).map((a) => a.id);
}

// when each of `ids` was completed: the date of the match / Final that reached the target.
// `matches` = normalizeMatches output, `history` = finalsHistory rows. Anything that can't be placed on a real match
// (e.g. numbers older than the stored matches) gets `fallback`.
export function achievementDates(ids, playerId, matches, history, fallback) {
  const mine = (matches || []).filter((m) => m.t1.includes(playerId) || m.t2.includes(playerId)).sort((a, b) => a.at - b.at);
  const wonIt = (m) => (m.t1.includes(playerId) ? m.g1 > m.g2 : m.g2 > m.g1);
  const wins = mine.filter(wonIt);
  const fin = (history || []).filter((r) => r.win.includes(playerId) || r.lose.includes(playerId)).sort((a, b) => a.at - b.at);
  const titles = fin.filter((r) => r.win.includes(playerId));
  const out = {};
  ids.forEach((id) => {
    const a = ACHIEVEMENTS.find((x) => x.id === id);
    if (!a) return;
    const list = a.metric === "wins" ? wins : a.metric === "played" ? mine : a.metric === "finals" ? fin : titles;
    const row = list[a.target - 1];
    out[id] = row && row.at > 0 ? row.at : fallback;
  });
  return out;
}

// ---------------- tags (derived from the achievements, never stored) ----------------
// One tag per family; the level is how many of that family's achievements the player has reached. The names stay English in both languages.
export const TAG_FAMILIES = [
  { id: "dominator", name: "Dominator", metric: "wins", achs: ["on_a_roll", "dominator", "unstoppable", "legend"] },
  { id: "grinder", name: "Grinder", metric: "played", achs: ["committed", "seasoned", "centurion", "marathon"] },
  { id: "champion", name: "Champion", metric: "titles", achs: ["champion", "double_champ", "hat_trick", "dynasty", "hall_of_famer"] },
  { id: "finalist", name: "Finalist", metric: "finals", achs: ["finals_3", "finals_5"] }
];
const achTarget = (id) => ACHIEVEMENTS.find((a) => a.id === id).target;

// tags the player holds right now: [{ id, name, level, max }]
export function playerTags(player, history) {
  const m = achievementMetrics(player, history);
  return TAG_FAMILIES.map((f) => ({ id: f.id, name: f.name, level: f.achs.filter((id) => (m[f.metric] ?? 0) >= achTarget(id)).length, max: f.achs.length })).filter((x) => x.level > 0);
}

// the tag an achievement grants, or null: { id, name, level, max }
export function tagOfAchievement(achId) {
  for (const f of TAG_FAMILIES) {
    const i = f.achs.indexOf(achId);
    if (i >= 0) return { id: f.id, name: f.name, level: i + 1, max: f.achs.length };
  }
  return null;
}
