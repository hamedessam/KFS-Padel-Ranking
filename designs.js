// Padel X — monthly designs (admin "Designs" tab).
// computeMonthly(): turns one month of matches / rating history into the numbers each design shows (pure, no Firebase).
// drawDesign(): paints one design on a canvas as an Instagram post (1080×1350) or story (1080×1920),
// in the same look as the results picture. Everything happens in the browser — nothing is uploaded.
import { tierFromPoints, playerRankFamily, isRanked, winChance, rankEmblemSvg, RANK_FAMILIES, cairoDay } from "./utils.js";

const MONTHS = ["JANUARY", "FEBRUARY", "MARCH", "APRIL", "MAY", "JUNE", "JULY", "AUGUST", "SEPTEMBER", "OCTOBER", "NOVEMBER", "DECEMBER"];
const cap = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : "");
const tierText = (pts) => { const [f, l] = tierFromPoints(pts).split("_"); return `${cap(f)}${l ? " " + l : ""}`; };
const famOf = (pts) => (pts === null || pts === undefined ? null : tierFromPoints(pts).split("_")[0]);
const fmt = (n) => Math.round(n).toLocaleString("en-US");
const msOf = (ts) => (ts && typeof ts.toMillis === "function" ? ts.toMillis() : ts && typeof ts.ms === "number" ? ts.ms : ts && typeof ts.seconds === "number" ? ts.seconds * 1000 : null);

// "2026-12" -> { start, end } in ms; one month = one Egyptian calendar month (handles Egypt's summer time)
export function monthRange(ym) {
  const [y, m] = ym.split("-").map(Number);
  const edge = (yy, mm) => {
    const want = `${yy}-${String(mm).padStart(2, "0")}-01`;
    for (const off of [2, 3]) {
      const ms = Date.UTC(yy, mm - 1, 1) - off * 3600e3;
      if (cairoDay(new Date(ms)) === want && cairoDay(new Date(ms - 1)) !== want) return ms;
    }
    return Date.UTC(yy, mm - 1, 1) - 2 * 3600e3;
  };
  return { start: edge(y, m), end: m === 12 ? edge(y + 1, 1) : edge(y, m + 1), label: `${MONTHS[m - 1]} ${y}` };
}

// players: [{id,name,ratingPoints}]  matches: [{id,tournamentId,round,team1,team2,team1Games,team2Games,createdAt}]
// history: ratingHistory docs  tournaments: [{id,name,pointsApplied,appliedSummary}]
export function computeMonthly({ ym, players, matches, history, tournaments, tiersEnabled }) {
  const { start, end, label } = monthRange(ym);
  const inMonth = (d) => { const t = msOf(d.createdAt); return t !== null && t >= start && t < end; };
  matches = matches.filter(inMonth);
  history = history.filter(inMonth);
  const P = new Map(players.map((p) => [p.id, p]));
  const nameOf = (id) => (P.get(id) || {}).name || "Unknown";
  const tById = new Map(tournaments.map((t) => [t.id, t]));
  const tids = new Set(matches.map((m) => m.tournamentId).filter(Boolean));

  // ---- points gained in the month: match changes + the protection top-up of tournaments confirmed this month ----
  const G = new Map();
  const g = (id) => { if (!G.has(id)) G.set(id, { id, gain: 0, start: null, startAt: Infinity }); return G.get(id); };
  history.forEach((h) => {
    const r = g(h.playerId);
    r.gain += Number(h.pointsChange) || 0;
    const at = msOf(h.createdAt);
    if (at < r.startAt) { r.startAt = at; r.start = Number(h.ratingBefore); }
  });
  tids.forEach((tid) => {
    const t = tById.get(tid);
    if (!t || !t.pointsApplied || !t.appliedSummary) return;
    Object.entries(t.appliedSummary).forEach(([pid, s]) => { if (s && s.protection > 0) g(pid).gain += s.protection; });
  });
  const gainers = Array.from(G.values()).map((r) => ({ ...r, endM: r.start === null ? null : r.start + r.gain, name: nameOf(r.id) }));

  const designs = [];
  const add = (d) => designs.push({ available: true, ...d });
  const none = (id, group, title, note) => designs.push({ id, group, title, available: false, note });
  const M = label;

  // 1) top 5 risers
  const risers = gainers.filter((r) => r.gain > 0).sort((a, b) => b.gain - a.gain);
  if (risers.length) {
    add({ id: "top5", group: "Month summary", title: "Top 5 risers", kind: "list", tag: "TOP 5 RISERS", month: M, sub: "Most rating points gained this month",
      rows: risers.slice(0, 5).map((r, i) => ({ place: i + 1, name: r.name, family: famOf(r.endM), value: `+${r.gain.toFixed(1)}`, sub: `${fmt(r.start)} → ${fmt(r.endM)}  ·  ${tierText(r.endM)}` })),
      preview: risers.slice(0, 5).map((r) => `${r.name} +${r.gain.toFixed(1)}`).join(", ") });
  } else none("top5", "Month summary", "Top 5 risers", "Nobody gained points this month.");

  // 2) player of the month
  if (risers.length) {
    // partners who won a tournament together gain exactly the same: show them together
    const tied = risers.filter((r) => risers[0].gain - r.gain < 0.05), w = risers[0], one = tied.length === 1;
    const sameFam = tied.every((r) => famOf(r.endM) === famOf(w.endM));
    add({ id: "potm", group: "Month summary", title: "Player of the month", kind: "hero", tag: one ? "PLAYER OF THE MONTH" : "PLAYERS OF THE MONTH", month: M, sub: "Most rating points gained this month", accent: "gold",
      name: tied.map((r) => r.name).join(" & "), family: sameFam ? famOf(w.endM) : null, tier: one ? tierText(w.endM) : sameFam ? cap(famOf(w.endM)) : "", value: `+${w.gain.toFixed(1)}`, unit: one ? "RATING POINTS GAINED" : "POINTS GAINED EACH",
      lines: one ? [`${fmt(w.start)} → ${fmt(w.endM)}`] : [],
      runnersTitle: "NEXT BEST", runners: risers.slice(tied.length, tied.length + 3).map((r, i) => ({ place: tied.length + i + 1, name: r.name, value: `+${r.gain.toFixed(1)}`, family: famOf(r.endM) })),
      preview: `${tied.map((r) => r.name).join(" & ")} +${w.gain.toFixed(1)}` });
  } else none("potm", "Month summary", "Player of the month", "Nobody gained points this month.");

  // 3) heavy scores: best average winning margin (min 3 wins)
  const W = new Map();
  let bigGame = null;
  matches.forEach((m) => {
    const a = Number(m.team1Games), b = Number(m.team2Games);
    if (!isFinite(a) || !isFinite(b) || a === b) return;
    const win = a > b ? m.team1 : m.team2, margin = Math.abs(a - b);
    (win || []).forEach((id) => { const r = W.get(id) || { id, wins: 0, sum: 0, best: 0 }; r.wins++; r.sum += margin; r.best = Math.max(r.best, margin); W.set(id, r); });
    if (!bigGame || margin > bigGame.margin) bigGame = { margin };
  });
  const heavy = Array.from(W.values()).filter((r) => r.wins >= 3).map((r) => ({ ...r, avg: r.sum / r.wins, name: nameOf(r.id) })).sort((x, y) => y.avg - x.avg || y.wins - x.wins);
  if (heavy.length) {
    const w = heavy[0], pl = P.get(w.id);
    add({ id: "heavy", group: "Month summary", title: "Heavy scores king", kind: "hero", tag: "HEAVY SCORES KING", month: M, sub: "Biggest average winning margin (3+ wins)", accent: "lime",
      name: w.name, family: pl && isRanked(pl) ? playerRankFamily(pl) : null, tier: pl && isRanked(pl) ? tierText(pl.ratingPoints) : "",
      value: `+${w.avg.toFixed(1)}`, unit: "AVG GAMES MARGIN PER WIN", lines: [`${w.wins} wins  ·  best margin +${w.best}`],
      runnersTitle: "NEXT BEST", runners: heavy.slice(1, 4).map((r, i) => ({ place: i + 2, name: r.name, value: `+${r.avg.toFixed(1)}`, family: (() => { const q = P.get(r.id); return q && isRanked(q) ? playerRankFamily(q) : null; })() })),
      preview: `${w.name} +${w.avg.toFixed(1)} per win` });
  } else none("heavy", "Month summary", "Heavy scores king", "Nobody has 3 or more wins this month.");

  // 4) leaderboards: #1 and top 3 (current points), overall + one per rank when ranks are on
  const ranked = players.filter(isRanked).sort((a, b) => b.ratingPoints - a.ratingPoints || String(a.name).localeCompare(String(b.name)));
  const boards = [{ key: "all", label: "OVERALL", list: ranked }];
  if (tiersEnabled) RANK_FAMILIES.forEach((f) => { const l = ranked.filter((p) => playerRankFamily(p) === f); if (l.length) boards.push({ key: f, label: `${f.toUpperCase()} LEADERBOARD`, list: l }); });
  // the leaderboard as players see it in the app (shared numbers on equal points, inactive players left out)
  {
    const lb = ranked.filter((p) => p.isActive !== false && !p.inactive);
    if (lb.length >= 4) {
      let prevPts = null, prevRank = 0;
      const entries = lb.slice(0, 15).map((p, i) => {
        const rank = i > 0 && p.ratingPoints === prevPts ? prevRank : i + 1;
        prevPts = p.ratingPoints; prevRank = rank;
        return { rank, name: p.name, avatarUrl: p.avatarUrl || "", family: playerRankFamily(p), tier: tierText(p.ratingPoints), value: fmt(p.ratingPoints) };
      });
      add({ id: "board-all", group: "Leaderboard look", title: "Leaderboard · top players (like the app)", kind: "board", tag: "LEADERBOARD", month: M, sub: "Top players by rating points", accent: "lime",
        entries, preview: entries.slice(0, 4).map((e) => `${e.rank}. ${e.name}`).join(" · ") });
    } else none("board-all", "Leaderboard look", "Leaderboard · top players (like the app)", "Needs at least 4 active ranked players.");
  }
  boards.forEach((b) => {
    const t1 = b.list[0], name = b.key === "all" ? "Overall" : cap(b.key);
    if (t1) {
      const lead = b.list[1] ? t1.ratingPoints - b.list[1].ratingPoints : null;
      add({ id: `first-${b.key}`, group: "End of month · #1", title: `#1 · ${name}`, kind: "hero", tag: b.key === "all" ? "NUMBER ONE · OVERALL" : `NUMBER ONE · ${b.key.toUpperCase()}`, month: M, sub: `Top of the ${b.key === "all" ? "overall" : cap(b.key)} leaderboard`, accent: "gold",
        name: t1.name, family: playerRankFamily(t1), tier: tierText(t1.ratingPoints), value: fmt(t1.ratingPoints), unit: "RATING POINTS",
        lines: lead !== null ? [`${fmt(lead)} points ahead of #2`] : [], runners: [], preview: `${t1.name} · ${fmt(t1.ratingPoints)}` });
    }
    const tops = t1 ? b.list.filter((p) => p.ratingPoints === t1.ratingPoints).slice(0, 3) : [];
    if (tops.length >= 2) {
      add({ id: `first-${b.key}-shared`, group: "End of month · #1", title: `#1 shared · ${name}`, kind: "duo", tag: b.key === "all" ? "SHARED NUMBER ONE" : `SHARED NUMBER ONE · ${b.key.toUpperCase()}`, month: M,
        sub: `${tops.length} players on exactly the same points`, accent: "gold",
        entries: tops.map((p) => ({ name: p.name, avatarUrl: p.avatarUrl || "", family: playerRankFamily(p), tier: tierText(p.ratingPoints) })),
        value: fmt(t1.ratingPoints), unit: "RATING POINTS", lines: [], preview: `${tops.map((p) => p.name).join(" & ")} · ${fmt(t1.ratingPoints)}` });
    }
    if (b.list.length >= 3) {
      add({ id: `top3-${b.key}`, group: "End of month · Top 3", title: `Top 3 · ${name}`, kind: "podium", tag: "TOP 3", month: M, sub: b.key === "all" ? "Overall leaderboard" : `${cap(b.key)} leaderboard`,
        entries: b.list.slice(0, 3).map((p, i) => ({ place: i + 1, name: p.name, value: fmt(p.ratingPoints), family: playerRankFamily(p), tier: tierText(p.ratingPoints) })),
        preview: b.list.slice(0, 3).map((p) => p.name).join(" · ") });
    } else none(`top3-${b.key}`, "End of month · Top 3", `Top 3 · ${name}`, "Needs at least 3 ranked players.");
  });

  // 5) upset of the month: a win against a team rated much higher (team average before the match)
  const byMatch = new Map();
  history.forEach((h) => { if (!byMatch.has(h.matchId)) byMatch.set(h.matchId, new Map()); byMatch.get(h.matchId).set(h.playerId, Number(h.ratingBefore)); });
  let upset = null;
  matches.forEach((m) => {
    const a = Number(m.team1Games), b = Number(m.team2Games);
    if (!isFinite(a) || !isFinite(b) || a === b) return;
    const r = byMatch.get(m.id);
    if (!r) return;
    const avg = (ids) => { const v = (ids || []).map((id) => r.get(id)).filter((x) => x !== undefined); return v.length === (ids || []).length && v.length ? v.reduce((s, x) => s + x, 0) / v.length : null; };
    const w = a > b ? m.team1 : m.team2, l = a > b ? m.team2 : m.team1, wa = avg(w), la = avg(l);
    if (wa === null || la === null) return;
    const gap = la - wa;
    if (gap >= 100 && (!upset || gap > upset.gap)) upset = { gap, wa, la, w, l, score: a > b ? [a, b] : [b, a], round: m.round, tid: m.tournamentId, chance: winChance(wa, la) * 100 };
  });
  if (upset) {
    const tn = (tById.get(upset.tid) || {}).name || "";
    add({ id: "upset", group: "Month summary", title: "Upset of the month", kind: "upset", tag: "UPSET OF THE MONTH", month: M, sub: [upset.round, tn].filter(Boolean).join("  ·  ") || "Biggest win against a stronger team",
      winners: upset.w.map(nameOf), losers: upset.l.map(nameOf), winAvg: upset.wa, loseAvg: upset.la, score: upset.score, chance: upset.chance,
      preview: `${upset.w.map(nameOf).join(" & ")} beat ${upset.l.map(nameOf).join(" & ")} (${Math.round(upset.gap)} points stronger)` });
  } else none("upset", "Month summary", "Upset of the month", "No win against a team rated 100+ points higher.");

  // 6) promotions: moved up to a higher rank (Bronze → Silver → …), compared with the start of the month
  const promos = gainers.filter((r) => r.start !== null).map((r) => ({ ...r, from: famOf(r.start), to: famOf(r.endM) }))
    .filter((r) => RANK_FAMILIES.indexOf(r.to) > RANK_FAMILIES.indexOf(r.from))
    .sort((a, b) => RANK_FAMILIES.indexOf(b.to) - RANK_FAMILIES.indexOf(a.to) || b.endM - a.endM);
  if (promos.length) add({ id: "promos", group: "Month summary", title: "Promotions of the month", kind: "promos", tag: "PROMOTIONS", month: M, sub: `${promos.length} player${promos.length > 1 ? "s" : ""} moved up a rank`,
    rows: promos.map((r) => ({ name: r.name, from: r.from, to: r.to, value: fmt(r.endM) })), preview: promos.slice(0, 4).map((r) => `${r.name}: ${cap(r.from)} → ${cap(r.to)}`).join(", ") });
  else none("promos", "Month summary", "Promotions of the month", "Nobody moved up a rank this month.");

  // 7) Padel X in numbers
  const active = new Set();
  matches.forEach((m) => [...(m.team1 || []), ...(m.team2 || [])].forEach((id) => active.add(id)));
  if (matches.length) add({ id: "numbers", group: "Month summary", title: "Padel X in numbers", kind: "numbers", tag: "IN NUMBERS", month: M, sub: "Padel X this month",
    tiles: [{ value: String(matches.length), label: "MATCHES PLAYED" }, { value: String(tids.size), label: tids.size === 1 ? "TOURNAMENT" : "TOURNAMENTS" }, { value: String(active.size), label: "ACTIVE PLAYERS" }],
    preview: `${matches.length} matches · ${tids.size} tournaments · ${active.size} players` });
  else none("numbers", "Month summary", "Padel X in numbers", "No matches recorded this month.");

  // 8) best partnership: best win rate as a pair (min 3 matches together, else 2)
  const PR = new Map();
  matches.forEach((m) => {
    const a = Number(m.team1Games), b = Number(m.team2Games);
    if (!isFinite(a) || !isFinite(b) || a === b) return;
    [[m.team1, a - b], [m.team2, b - a]].forEach(([team, diff]) => {
      if (!team || team.length !== 2) return;
      const key = [...team].sort().join("|"), r = PR.get(key) || { ids: [...team].sort(), played: 0, won: 0, diff: 0 };
      r.played++; if (diff > 0) r.won++; r.diff += diff; PR.set(key, r);
    });
  });
  const pairs = (min) => Array.from(PR.values()).filter((r) => r.played >= min).sort((x, y) => y.won / y.played - x.won / x.played || y.played - x.played || y.diff / y.played - x.diff / x.played);
  const pl = pairs(3).length ? pairs(3) : pairs(2);
  if (pl.length) {
    const p = pl[0], q = p.ids.map((id) => P.get(id));
    add({ id: "pair", group: "Month summary", title: "Best partnership", kind: "pair", tag: "BEST PARTNERSHIP", month: M, sub: "Strongest pair this month",
      names: p.ids.map(nameOf), families: q.map((x) => (x && isRanked(x) ? playerRankFamily(x) : null)), played: p.played, won: p.won, lost: p.played - p.won, winPct: Math.round((p.won / p.played) * 100), margin: p.diff / p.played,
      preview: `${p.ids.map(nameOf).join(" & ")} · ${p.won}-${p.played - p.won}` });
  } else none("pair", "Month summary", "Best partnership", "No pair played 2 or more matches together.");

  return { label, designs, counts: { matches: matches.length, history: history.length, players: players.length } };
}

// ======================= drawing =======================
const COL = { LIME: "#c9f24c", TEXT: "#f5f3ea", SOFT: "rgba(245,243,234,0.58)", FAINT: "rgba(245,243,234,0.38)", GOLD: "#e3b74e", SILVER: "#b9c2c8", BRONZE: "#b98a5a", RED: "#e0654f", PANEL: "#141414", LINE: "rgba(245,243,234,0.09)" };
const RANK_COLORS = { bronze: "#b98a5a", silver: "#b9c2c8", gold: "#e3b74e", diamond: "#7fd6f5", elite: "#b98cff" };
const PLACE_COLOR = { 1: COL.GOLD, 2: COL.SILVER, 3: COL.BRONZE };

function svgToImage(svg) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = reject;
    const withNs = svg.includes("xmlns=") ? svg : svg.replace("<svg ", '<svg xmlns="http://www.w3.org/2000/svg" ');
    img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(withNs);
  });
}

export async function drawDesign(canvas, d, format) {
  if (typeof document !== "undefined" && document.fonts && document.fonts.load) {
    await Promise.all(["900 40px Cairo", "700 24px Cairo", "600 24px Cairo", "700 22px 'Space Mono'"].map((f) => document.fonts.load(f).catch(() => null)));
  }
  const story = format === "story";
  const W = 1080, H = story ? 1920 : 1350, SHIFT = story ? 190 : 0;
  canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext("2d");
  const { LIME, TEXT, SOFT, FAINT, GOLD, RED, PANEL, LINE } = COL;
  const X = 48, CW = W - 96, top = 270 + SHIFT, bottom = H - (story ? 250 : 92), area = bottom - top;

  const round = (x, y, w, h, r) => { ctx.beginPath(); ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r); ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath(); };
  const fit = (text, maxW) => { if (ctx.measureText(text).width <= maxW) return text; let s = text; while (s.length > 1 && ctx.measureText(s + "…").width > maxW) s = s.slice(0, -1); return s.trimEnd() + "…"; };
  const setFont = (weight, size, fam) => { ctx.font = `${weight} ${Math.round(size)}px ${fam === "mono" ? "'Space Mono', monospace" : "Cairo, sans-serif"}`; };
  // text that shrinks until it fits one line
  const fitText = (text, x, y, maxW, weight, size, minSize, fam, color, align) => {
    let s = size; setFont(weight, s, fam);
    while (s > minSize && ctx.measureText(text).width > maxW) { s -= 2; setFont(weight, s, fam); }
    ctx.textAlign = align || "left"; ctx.fillStyle = color || TEXT; ctx.fillText(fit(text, maxW), x, y);
  };
  const panel = (x, y, w, h, r, stroke, lw) => { ctx.fillStyle = PANEL; round(x, y, w, h, r); ctx.fill(); ctx.strokeStyle = stroke || LINE; ctx.lineWidth = lw || 2; ctx.stroke(); };
  const eCache = new Map();
  const emblem = async (fam, size) => { const k = fam + size; if (!eCache.has(k)) eCache.set(k, await svgToImage(rankEmblemSvg(fam, "", size))); return eCache.get(k); };
  const drawEmblem = async (fam, cx, cy, h) => { if (!fam) return; const img = await emblem(fam, Math.round(h)); const w = (h * 23) / 26; ctx.drawImage(img, cx - w / 2, cy - h / 2, w, h); };
  const medal = (cx, cy, r, place) => { ctx.beginPath(); ctx.arc(cx, cy, r, 0, Math.PI * 2); ctx.fillStyle = PLACE_COLOR[place] || FAINT; ctx.fill(); ctx.fillStyle = "#000"; ctx.textAlign = "center"; setFont(900, r * 1.15); ctx.fillText(String(place), cx, cy + r * 0.42); };

  // ---- frame: black, lime glow, court outline, header, footer (same as the results picture) ----
  ctx.fillStyle = "#000"; ctx.fillRect(0, 0, W, H);
  const glow = ctx.createRadialGradient(W / 2, -60, 40, W / 2, -60, 780);
  glow.addColorStop(0, "rgba(201,242,76,0.17)"); glow.addColorStop(1, "rgba(201,242,76,0)");
  ctx.fillStyle = glow; ctx.fillRect(0, 0, W, H);
  ctx.strokeStyle = "rgba(245,243,234,0.07)"; ctx.lineWidth = 2; round(22, 22, W - 44, H - 44, 38); ctx.stroke();
  ctx.direction = "ltr"; ctx.textAlign = "left";
  setFont(900, 58); ctx.fillStyle = TEXT; ctx.fillText("PADEL", 64, 114 + SHIFT);
  const pw = ctx.measureText("PADEL").width; ctx.fillStyle = LIME; ctx.fillText("X", 64 + pw + 4, 114 + SHIFT);
  ctx.textAlign = "right"; setFont(700, 24, "mono"); ctx.fillStyle = LIME; ctx.fillText(d.tag, W - 64, 100 + SHIFT);
  fitText(d.month, 64, 196 + SHIFT, W - 128, 900, 52, 30, "cairo", TEXT);
  if (d.sub) fitText(d.sub, 64, 238 + SHIFT, W - 128, 600, 26, 18, "cairo", SOFT);

  const accent = d.accent === "lime" ? LIME : GOLD;

  // ---- hero: one player, one big number ----
  const hero = async () => {
    const runners = d.runners || [], lines = d.lines || [];
    const nat = 170 + 110 + (d.tier ? 52 : 0) + 190 + 54 + lines.length * 44 + (runners.length ? 90 + runners.length * 66 : 0);
    const f = Math.max(0.7, Math.min(1.12, (area - 60) / nat));
    panel(X, top, CW, area, 32, accent === GOLD ? "rgba(227,183,78,0.55)" : "rgba(201,242,76,0.5)", 3);
    let y = top + (area - nat * f) / 2;
    if (d.family) await drawEmblem(d.family, W / 2, y + 75 * f, 150 * f);
    y += 170 * f;
    fitText(d.name, W / 2, y + 74 * f, CW - 90, 900, 84 * f, 38, "cairo", TEXT, "center"); y += 110 * f;
    if (d.tier) { fitText(d.tier, W / 2, y + 28 * f, CW - 90, 700, 32 * f, 20, "cairo", d.family ? RANK_COLORS[d.family] : SOFT, "center"); y += 52 * f; }
    fitText(d.value, W / 2, y + 140 * f, CW - 90, 700, 150 * f, 60, "mono", LIME, "center"); y += 190 * f;
    fitText(d.unit, W / 2, y + 20 * f, CW - 90, 700, 24 * f, 16, "mono", SOFT, "center"); y += 54 * f;
    lines.forEach((ln) => { fitText(ln, W / 2, y + 26 * f, CW - 90, 600, 30 * f, 18, "cairo", TEXT, "center"); y += 44 * f; });
    if (runners.length) {
      y += 24 * f;
      ctx.strokeStyle = LINE; ctx.lineWidth = 2; ctx.beginPath(); ctx.moveTo(X + 40, y); ctx.lineTo(X + CW - 40, y); ctx.stroke();
      fitText(d.runnersTitle || "NEXT BEST", X + 44, y + 34 * f, 300, 700, 20 * f, 14, "mono", FAINT, "left"); y += 46 * f;
      for (const r of runners) {
        medal(X + 66, y + 22 * f, 17 * f, r.place);
        await drawEmblem(r.family, X + 118, y + 22 * f, 28 * f);
        ctx.textAlign = "right"; setFont(700, 26 * f, "mono"); const vw = ctx.measureText(r.value).width; ctx.fillStyle = LIME; ctx.fillText(r.value, X + CW - 44, y + 31 * f);
        fitText(r.name, X + 150, y + 31 * f, CW - 150 - 44 - vw - 24, 700, 28 * f, 18, "cairo", TEXT, "left");
        y += 66 * f;
      }
    }
  };

  // ---- podium: 2nd | 1st | 3rd ----
  const podium = async () => {
    const colW = (CW - 2 * 24) / 3, base = area * 0.5;
    const h = { 1: base, 2: base * 0.78, 3: base * 0.62 }, xOf = { 2: X, 1: X + colW + 24, 3: X + 2 * (colW + 24) };
    const floor = bottom - 10;
    for (const e of d.entries) {
      const x = xOf[e.place], by = floor - h[e.place], c = PLACE_COLOR[e.place];
      ctx.fillStyle = PANEL; round(x, by, colW, h[e.place], 26); ctx.fill();
      ctx.strokeStyle = e.place === 1 ? "rgba(227,183,78,0.65)" : LINE; ctx.lineWidth = e.place === 1 ? 3 : 2; ctx.stroke();
      medal(x + colW / 2, by + 62, 38, e.place);
      // above the block, going up: tier, points, name (2 lines), emblem
      let y = by - 18;
      fitText(e.tier, x + colW / 2, y, colW - 10, 700, 24, 15, "cairo", e.family ? RANK_COLORS[e.family] : SOFT, "center"); y -= 46;
      fitText(e.value, x + colW / 2, y, colW - 10, 700, 44, 24, "mono", LIME, "center"); y -= 22;
      setFont(900, 32); const words = e.name.split(/\s+/); let l1 = e.name, l2 = "";
      if (ctx.measureText(e.name).width > colW - 10 && words.length > 1) { l1 = words.slice(0, Math.ceil(words.length / 2)).join(" "); l2 = words.slice(Math.ceil(words.length / 2)).join(" "); }
      if (l2) { fitText(l2, x + colW / 2, y, colW - 10, 900, 32, 18, "cairo", TEXT, "center"); y -= 38; }
      fitText(l1, x + colW / 2, y, colW - 10, 900, 32, 18, "cairo", TEXT, "center"); y -= 30;
      await drawEmblem(e.family, x + colW / 2, y - 42, 84);
      void c;
    }
  };

  // ---- list: top 5 risers ----
  const list = async () => {
    const n = d.rows.length, rowH = Math.min(168, (area - 40) / n), ph = rowH * n + 40;
    panel(X, top, CW, ph, 32);
    for (let i = 0; i < n; i++) {
      const r = d.rows[i], ry = top + 20 + i * rowH, mid = ry + rowH / 2;
      if (i > 0) { ctx.strokeStyle = LINE; ctx.lineWidth = 1.5; ctx.beginPath(); ctx.moveTo(X + 34, ry); ctx.lineTo(X + CW - 34, ry); ctx.stroke(); }
      medal(X + 76, mid, 30, r.place);
      await drawEmblem(r.family, X + 148, mid, 46);
      ctx.textAlign = "right"; setFont(700, 46, "mono"); const vw = ctx.measureText(r.value).width; ctx.fillStyle = LIME; ctx.fillText(r.value, X + CW - 40, mid + 16);
      fitText(r.name, X + 190, mid - 6, CW - 190 - 40 - vw - 24, 900, 38, 22, "cairo", TEXT, "left");
      fitText(r.sub, X + 190, mid + 32, CW - 190 - 40 - vw - 24, 600, 21, 14, "mono", r.family ? RANK_COLORS[r.family] : SOFT, "left");
    }
  };

  // ---- promotions: from rank → to rank ----
  const promos = async () => {
    const MAXR = 8, rows = d.rows.slice(0, MAXR), more = d.rows.length - rows.length, n = rows.length;
    const rowH = Math.min(150, (area - 40 - (more > 0 ? 44 : 0)) / n), ph = rowH * n + 40 + (more > 0 ? 44 : 0);
    panel(X, top, CW, ph, 32);
    for (let i = 0; i < n; i++) {
      const r = rows[i], ry = top + 20 + i * rowH, mid = ry + rowH / 2;
      if (i > 0) { ctx.strokeStyle = LINE; ctx.lineWidth = 1.5; ctx.beginPath(); ctx.moveTo(X + 34, ry); ctx.lineTo(X + CW - 34, ry); ctx.stroke(); }
      ctx.textAlign = "right"; setFont(700, 34, "mono"); const vw = ctx.measureText(r.value).width; ctx.fillStyle = SOFT; ctx.fillText(r.value, X + CW - 40, mid + 12);
      fitText(r.name, X + 44, mid - 8, CW - 88 - vw - 24, 900, 38, 22, "cairo", TEXT, "left");
      // emblem(from) FROM  ▲  emblem(to) TO
      const sy = mid + 34, es = Math.min(34, rowH * 0.3);
      await drawEmblem(r.from, X + 62, sy - 4, es);
      setFont(700, 24, "mono"); ctx.textAlign = "left"; ctx.fillStyle = RANK_COLORS[r.from]; ctx.fillText(r.from.toUpperCase(), X + 62 + es * 0.6 + 8, sy + 4);
      const fx = X + 62 + es * 0.6 + 8 + ctx.measureText(r.from.toUpperCase()).width + 22;
      ctx.beginPath(); ctx.moveTo(fx, sy + 6); ctx.lineTo(fx + 22, sy + 6); ctx.lineTo(fx + 11, sy - 12); ctx.closePath(); ctx.fillStyle = LIME; ctx.fill();
      await drawEmblem(r.to, fx + 44 + es * 0.3, sy - 4, es);
      ctx.textAlign = "left"; setFont(700, 24, "mono"); ctx.fillStyle = RANK_COLORS[r.to]; ctx.fillText(r.to.toUpperCase(), fx + 44 + es * 0.6 + 8, sy + 4);
    }
    if (more > 0) { ctx.textAlign = "center"; setFont(600, 24); ctx.fillStyle = FAINT; ctx.fillText(`+ ${more} more`, W / 2, top + ph - 24); }
  };

  // ---- upset: two teams and the score ----
  const upset = () => {
    const gap = 16, scoreH = 250, infoH = 120, ph = (area - scoreH - infoH - gap * 2) / 2;
    const team = (y, names, avg, label, color, stroke) => {
      panel(X, y, CW, ph, 30, stroke, 3);
      ctx.textAlign = "left"; setFont(700, 22, "mono"); ctx.fillStyle = color; ctx.fillText(label, X + 36, y + 50);
      ctx.textAlign = "right"; setFont(700, 26, "mono"); ctx.fillStyle = SOFT; ctx.fillText(`AVG ${fmt(avg)}`, X + CW - 36, y + 50);
      const lh = Math.min(76, (ph - 90) / Math.max(2, names.length));
      names.forEach((nm, i) => fitText(nm, X + 36, y + 110 + i * lh, CW - 72, 900, Math.min(58, lh * 0.8), 24, "cairo", TEXT, "left"));
    };
    team(top, d.winners, d.winAvg, "WINNERS", LIME, "rgba(201,242,76,0.55)");
    const sy = top + ph + gap;
    fitText(`${d.score[0]} – ${d.score[1]}`, W / 2, sy + 150, CW, 700, 150, 70, "mono", TEXT, "center");
    fitText("BEAT A TEAM RATED HIGHER", W / 2, sy + 210, CW, 700, 24, 15, "mono", SOFT, "center");
    team(sy + scoreH + gap, d.losers, d.loseAvg, "LOSERS", RED, "rgba(224,101,79,0.4)");
    const iy = top + area - infoH + 22;
    ctx.fillStyle = "rgba(201,242,76,0.12)"; round(W / 2 - 300, iy, 600, 64, 32); ctx.fill();
    fitText(`ONLY A ${Math.max(1, Math.round(d.chance))}% CHANCE TO WIN`, W / 2, iy + 42, 560, 700, 26, 16, "mono", LIME, "center");
  };

  // ---- numbers: three big tiles ----
  const numbers = () => {
    const gap = 20, th = (area - gap * 2) / 3;
    d.tiles.forEach((t, i) => {
      const y = top + i * (th + gap);
      panel(X, y, CW, th, 30);
      fitText(t.value, W / 2, y + th * 0.62, CW - 80, 700, Math.min(190, th * 0.6), 60, "mono", LIME, "center");
      fitText(t.label, W / 2, y + th * 0.62 + Math.min(52, th * 0.2), CW - 80, 700, 28, 16, "mono", TEXT, "center");
    });
  };

  // ---- pair: two players, one record ----
  const pair = async () => {
    panel(X, top, CW, area, 32, "rgba(201,242,76,0.5)", 3);
    const f = Math.max(0.7, Math.min(1.1, area / 900));
    let y = top + 70 * f;
    for (let i = 0; i < 2; i++) {
      await drawEmblem(d.families[i], W / 2, y + 40 * f, 80 * f);
      fitText(d.names[i], W / 2, y + 150 * f, CW - 90, 900, 72 * f, 34, "cairo", TEXT, "center");
      y += 190 * f;
      if (i === 0) { fitText("&", W / 2, y + 30 * f, 200, 900, 64 * f, 40, "cairo", LIME, "center"); y += 70 * f; }
    }
    y += 20 * f;
    const bw = (CW - 80 - 2 * 18) / 3, bh = 150 * f, stats = [[`${d.won}–${d.lost}`, "RECORD"], [`${d.winPct}%`, "WIN RATE"], [`${d.margin >= 0 ? "+" : ""}${d.margin.toFixed(1)}`, "AVG GAMES MARGIN"]];
    stats.forEach((s, i) => {
      const x = X + 40 + i * (bw + 18);
      ctx.fillStyle = "#0b0b0b"; round(x, y, bw, bh, 22); ctx.fill(); ctx.strokeStyle = LINE; ctx.lineWidth = 2; ctx.stroke();
      fitText(s[0], x + bw / 2, y + bh * 0.55, bw - 16, 700, 54 * f, 26, "mono", LIME, "center");
      fitText(s[1], x + bw / 2, y + bh * 0.85, bw - 16, 700, 17, 11, "mono", SOFT, "center");
    });
    y += bh + 40 * f;
    fitText(`${d.played} MATCHES TOGETHER`, W / 2, y + 10, CW - 90, 700, 26 * f, 16, "mono", SOFT, "center");
  };

  // ---- duo: shared number one — a big photo card per player and the shared points underneath ----
  const loadPhoto = (src) => new Promise((resolve) => { if (!src) return resolve(null); const img = new Image(); img.onload = () => resolve(img); img.onerror = () => resolve(null); img.src = src; });
  const duo = async () => {
    const es = d.entries || [], n = Math.max(1, es.length), gap = 24;
    const bannerH = story ? 300 : 250, ch = area - bannerH - 28, cw = (CW - gap * (n - 1)) / n, infoH = 168, photoH = ch - infoH;
    for (let i = 0; i < es.length; i++) {
      const e = es[i], x = X + i * (cw + gap), y = top;
      ctx.fillStyle = PANEL; round(x, y, cw, ch, 30); ctx.fill();
      // photo (cover-cropped, rounded on top) or the first letter when there is no photo yet
      ctx.save();
      ctx.beginPath(); ctx.moveTo(x + 30, y); ctx.arcTo(x + cw, y, x + cw, y + photoH, 30); ctx.lineTo(x + cw, y + photoH); ctx.lineTo(x, y + photoH); ctx.arcTo(x, y, x + cw, y, 30); ctx.closePath(); ctx.clip();
      ctx.fillStyle = "#1c1c1c"; ctx.fillRect(x, y, cw, photoH);
      const img = await loadPhoto(e.avatarUrl);
      ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = "high";
      if (img && img.width && img.height) {
        const sc = Math.max(cw / img.width, photoH / img.height), dw = img.width * sc, dh = img.height * sc;
        ctx.drawImage(img, x + (cw - dw) / 2, y + (photoH - dh) / 2, dw, dh);
      } else {
        ctx.textAlign = "center"; setFont(900, 220); ctx.fillStyle = FAINT; ctx.fillText((e.name || "?").trim().charAt(0).toUpperCase(), x + cw / 2, y + photoH / 2 + 78);
      }
      ctx.restore();
      ctx.strokeStyle = "rgba(227,183,78,0.55)"; ctx.lineWidth = 3; round(x, y, cw, ch, 30); ctx.stroke();
      ctx.strokeStyle = "rgba(227,183,78,0.35)"; ctx.lineWidth = 2; ctx.beginPath(); ctx.moveTo(x, y + photoH); ctx.lineTo(x + cw, y + photoH); ctx.stroke();
      // info strip
      fitText("#1", x + cw / 2, y + photoH + 44, cw - 40, 700, 30, 20, "mono", GOLD, "center");
      fitText(e.name, x + cw / 2, y + photoH + 100, cw - 40, 900, 46, 24, "cairo", TEXT, "center");
      if (e.tier) fitText(e.tier, x + cw / 2, y + photoH + 142, cw - 40, 700, 26, 16, "cairo", e.family ? RANK_COLORS[e.family] : SOFT, "center");
    }
    // shared points banner
    const by = top + ch + 28;
    panel(X, by, CW, bannerH, 28, "rgba(201,242,76,0.5)", 3);
    fitText(d.value, W / 2, by + bannerH / 2 + 28, CW - 90, 700, 130, 60, "mono", LIME, "center");
    fitText(d.unit, W / 2, by + bannerH / 2 + 78, CW - 90, 700, 24, 16, "mono", SOFT, "center");
  };

  // ---- board: the app's leaderboard look — podium (shared numbers allowed) then rows ----
  const board = async () => {
    const es = d.entries || [];
    const photos = await Promise.all(es.map((e) => loadPhoto(e.avatarUrl)));
    const avatar = (cx, cy, r, i, ring) => {
      const e = es[i], img = photos[i];
      ctx.save(); ctx.beginPath(); ctx.arc(cx, cy, r, 0, Math.PI * 2); ctx.clip();
      ctx.fillStyle = "#1c1c1c"; ctx.fillRect(cx - r, cy - r, r * 2, r * 2);
      if (img && img.width && img.height) {
        ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = "high";
        const sc = Math.max((r * 2) / img.width, (r * 2) / img.height), dw = img.width * sc, dh = img.height * sc;
        ctx.drawImage(img, cx - dw / 2, cy - dh / 2, dw, dh);
      } else { ctx.textAlign = "center"; setFont(900, r * 1.0); ctx.fillStyle = ring; ctx.fillText((e.name || "?").trim().charAt(0).toUpperCase(), cx, cy + r * 0.36); }
      ctx.restore();
      ctx.beginPath(); ctx.arc(cx, cy, r + 3, 0, Math.PI * 2); ctx.strokeStyle = ring; ctx.lineWidth = 5; ctx.stroke();
    };
    const crownAt = (cx, y) => { ctx.fillStyle = LIME; ctx.beginPath(); const s = 1.5; [[2, 16], [0, 4], [7, 9], [13, 1], [19, 9], [26, 4], [24, 16]].forEach(([px, py], k) => { const X2 = cx - 13 * s + px * s, Y2 = y + py * s; k ? ctx.lineTo(X2, Y2) : ctx.moveTo(X2, Y2); }); ctx.closePath(); ctx.fill(); };
    const tied = es[1] && es[0].rank === es[1].rank;
    const order = tied ? [0, 1, 2] : [1, 0, 2];
    const colW = (CW - 2 * 20) / 3, barH = { 1: 118, 2: 82, 3: 58 };
    const podH = story ? 520 : 440, floor = top + podH;
    order.forEach((idx, slot) => {
      const e = es[idx]; if (!e) return;
      const pos = Math.min(e.rank, 3), x0 = X + slot * (colW + 20), cx = x0 + colW / 2, ring = RANK_COLORS[e.family] || SOFT;
      const r = pos === 1 ? 74 : 60, bh = barH[pos], by = floor - bh;
      const first = pos === 1;
      // stacked upwards from the bar: points, tier, name, avatar, crown
      let y = by - 14;
      fitText(e.value, cx, y, colW - 10, 700, first ? 32 : 28, 20, "mono", TEXT, "center"); y -= first ? 44 : 40;
      fitText(e.tier, cx, y, colW - 40, 700, 24, 16, "cairo", ring, "center"); y -= 36;
      fitText(e.name, cx, y, colW - 10, 900, first ? 34 : 30, 18, "cairo", TEXT, "center"); y -= first ? 40 : 36;
      avatar(cx, y - r, r, idx, ring); y -= r * 2 + 10;
      if (first) crownAt(cx, y - 32);
      ctx.fillStyle = first ? "rgba(201,242,76,0.08)" : PANEL; round(x0, by, colW, bh, 20); ctx.fill();
      ctx.strokeStyle = first ? "rgba(201,242,76,0.5)" : LINE; ctx.lineWidth = 2; ctx.stroke();
      fitText(String(e.rank), cx, by + bh / 2 + (first ? 16 : 12), colW - 20, 700, first ? 46 : 38, 20, "mono", first ? LIME : SOFT, "center");
    });
    // rows after the podium
    const gap = 9, rowsTop = floor + 22;
    const fitRows = Math.max(1, Math.floor((bottom - rowsTop + gap) / (70 + gap)));
    const rest = es.slice(3, 3 + fitRows);
    const rowH = Math.min(92, (bottom - rowsTop + gap) / Math.max(1, rest.length) - gap); // spread the rows so the list reaches the bottom
    for (let k = 0; k < rest.length; k++) {
      const i = k + 3, e = es[i], ry = rowsTop + k * (rowH + gap), ring = RANK_COLORS[e.family] || SOFT;
      ctx.fillStyle = PANEL; round(X, ry, CW, rowH, 22); ctx.fill();
      ctx.strokeStyle = ring; ctx.globalAlpha = 0.45; ctx.lineWidth = 2; ctx.stroke(); ctx.globalAlpha = 1;
      ctx.textAlign = "center"; setFont(700, 30, "mono"); ctx.fillStyle = SOFT; ctx.fillText(String(e.rank), X + 44, ry + rowH / 2 + 11);
      avatar(X + 120, ry + rowH / 2, 28, i, ring);
      const vx = X + CW - 34; ctx.textAlign = "right"; setFont(700, 34, "mono"); const vw = ctx.measureText(e.value).width; ctx.fillStyle = TEXT; ctx.fillText(e.value, vx, ry + rowH / 2 + 12);
      fitText(e.name, X + 168, ry + 34, CW - 168 - 34 - vw - 20, 700, 30, 18, "cairo", TEXT, "left");
      await drawEmblem(e.family, X + 180, ry + 55, 24);
      fitText(e.tier, X + 202, ry + 62, 300, 600, 21, 14, "cairo", ring, "left");
    }
  };

  await ({ hero, podium, list, promos, upset, numbers, pair, duo, board }[d.kind])();

  ctx.textAlign = "center"; setFont(700, 24, "mono"); ctx.fillStyle = SOFT; ctx.fillText("padelx.me", W / 2, bottom + (story ? 56 : 46));
  return canvas;
}
