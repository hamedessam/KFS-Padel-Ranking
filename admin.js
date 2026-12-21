import {
  db, collection, doc, getDoc, getDocs, setDoc, addDoc, updateDoc, deleteDoc,
  query, orderBy, where, runTransaction, writeBatch, increment, arrayUnion, serverTimestamp, Timestamp,
  auth, signInWithEmailAndPassword, createUserWithEmailAndPassword, signOut, onAuthStateChanged
} from "./firebase-config.js";
import { hashPassword, randomSalt, generatePassword, playerCodeFromSeq, tierMeta, tierFromPoints, isFoundingMember, computeMatchPointChanges, isRanked, activityStatus, tierStartOptions, RANK_FAMILIES, tournamentRanks, playerRankFamily, rankEmblemSvg, cairoDay, aggregateUsage } from "./utils.js";
import { monthRange, computeMonthly, drawDesign } from "./designs.js";
import { fetchTeams, assignToSlot, removeFromTeam, unregisterPlayer, setTeamGroup, setTeamGroups } from "./teams.js";
import {
  checkReadiness, generateGroupFixtures, deriveBracket, groupCountOf, computeTournamentPoints, fixturePlayerIds, balanceGroups,
  fetchFixtures, createFixtures, saveFixtureScore, deleteFixtures, saveOverrides,
  applyTournamentPoints, verifyApplied, revertTournamentPoints
} from "./bracket.js";

const $ = (id) => document.getElementById(id);

const viewGate = $("view-gate");
const viewAdmin = $("view-admin");
const gateForm = $("gate-form");
const gateTitle = viewGate.querySelector("h1");
const gateSub = viewGate.querySelector("p.sub");

const ADMIN_SESSION_KEY = "padelx_admin_session";
const ADMIN_CONFIG_REF = doc(db, "config", "admin");
const COUNTERS_REF = doc(db, "config", "counters");

let isSetupMode = false;

// ---------------- rank picker helpers (tier list -> starting points) ----------------
const TIER_START = tierStartOptions(); // lowest -> highest, from utils.js TIER_THRESHOLDS
const TIER_START_POINTS = Object.fromEntries(TIER_START.map((o) => [o.tier, o.points]));
const SIDE_LABELS = { right: "Right", left: "Left", both: "Both" };
function sideLabel(v) { return SIDE_LABELS[v] || "—"; }
function tierLabel(id) {
  const [family, level] = id.split("_");
  return `${family.charAt(0).toUpperCase()}${family.slice(1)}${level ? " " + level : ""}`;
}
function fillRankSelect(sel, leadingOptions) {
  sel.innerHTML =
    leadingOptions.map((o) => `<option value="${o.value}">${o.label}</option>`).join("") +
    TIER_START.map((o) => `<option value="${o.tier}">${tierLabel(o.tier)} · ${o.max === null ? o.min + "+" : o.min + "–" + o.max} · starts at ${o.points}</option>`).join("") +
    '<option value="custom">Custom points…</option>';
}
fillRankSelect($("ap-rank"), [{ value: "", label: "No rank yet (unranked)" }]);
function syncRankPointsField() {
  $("ap-points-field").classList.toggle("hidden", $("ap-rank").value !== "custom");
}
$("ap-rank").addEventListener("change", syncRankPointsField);

// ---------------- tournament rank checkboxes (shared by Add + Edit tournament) ----------------
function renderRankChecks(containerId, selected) {
  const sel = new Set(selected || []);
  $(containerId).innerHTML = RANK_FAMILIES.map((f) => `
    <label style="display:flex; align-items:center; gap:6px; font-size:13px; color:var(--text);">
      <input type="checkbox" value="${f}" ${sel.has(f) ? "checked" : ""} style="width:auto;">
      ${f.charAt(0).toUpperCase() + f.slice(1)}
    </label>`).join("");
}
function readRankChecks(containerId) {
  const on = Array.from($(containerId).querySelectorAll('input[type="checkbox"]:checked')).map((cb) => cb.value);
  return RANK_FAMILIES.filter((f) => on.includes(f));
}
// Saved as `ranks` (array). `rank` keeps the first one so older cached copies
// of the player app still restrict the tournament instead of treating it as open.
function rankFields(ranks) {
  return { ranks, rank: ranks[0] || null };
}
renderRankChecks("tr-ranks", []);
renderRankChecks("et-ranks", []);

function showMsg(el, text) {
  el.textContent = text;
  el.classList.add("show");
}
function hideMsg(el) {
  el.classList.remove("show");
  el.textContent = "";
}

// ---------------- gate ----------------
async function initGate() {
  const snap = await getDoc(ADMIN_CONFIG_REF);
  if (!snap.exists()) {
    isSetupMode = true;
    gateTitle.textContent = "First time? Set the admin password";
    gateSub.textContent = "You'll use this password every time you open this page — keep it safe.";
    $("gate-email-field").classList.remove("hidden");
    return;
  }

  const data = snap.data();
  if (!data.authUid) {
    // Not migrated to real Firebase Auth yet — needs the email once.
    $("gate-email-field").classList.remove("hidden");
  }

  onAuthStateChanged(auth, (user) => {
    // Only the real admin account opens the panel. A player who is signed in to the app in this
    // same browser shares the same Firebase session, but is NOT the admin — every admin action
    // would be refused — so they must see the password form and sign in as the admin instead.
    if (user && (!data.authUid || user.uid === data.authUid)) {
      enterAdmin();
      return;
    }
    if (user) {
      gateSub.textContent = "This browser is signed in as a player. Enter the admin password to continue — it will sign that player out of the app here.";
      return;
    }
    // Fallback for the transition period only: already signed in via the
    // old localStorage flag before this update, and hasn't migrated yet.
    if (!data.authUid && localStorage.getItem(ADMIN_SESSION_KEY) === "ok") {
      enterAdmin();
    }
  });
}

gateForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const errEl = $("gate-error");
  hideMsg(errEl);
  const pass = $("gate-pass").value.trim();
  const email = $("gate-email").value.trim();

  try {
    if (isSetupMode) {
      if (pass.length < 6) {
        showMsg(errEl, "Password must be at least 6 characters.");
        return;
      }
      if (!email) {
        showMsg(errEl, "Enter your email.");
        return;
      }
      const salt = randomSalt();
      const hash = await hashPassword(pass, salt);
      const cred = await createUserWithEmailAndPassword(auth, email, pass);
      await setDoc(ADMIN_CONFIG_REF, {
        passwordSalt: salt, passwordHash: hash,
        authUid: cred.user.uid, email,
        createdAt: serverTimestamp()
      });
      enterAdmin();
      return;
    }

    const snap = await getDoc(ADMIN_CONFIG_REF);
    const data = snap.data();

    if (!data.authUid) {
      // Not migrated yet — verify the legacy way, then create the real
      // Firebase Auth account now using the email just entered.
      const computed = await hashPassword(pass, data.passwordSalt);
      if (computed !== data.passwordHash) {
        showMsg(errEl, "Wrong password.");
        return;
      }
      if (!email) {
        showMsg(errEl, "Enter your email to finish setting up secure sign-in.");
        return;
      }
      const cred = await createUserWithEmailAndPassword(auth, email, pass);
      await setDoc(ADMIN_CONFIG_REF, { authUid: cred.user.uid, email }, { merge: true });
      enterAdmin();
      return;
    }

    // Already migrated — sign in for real.
    try {
      await signInWithEmailAndPassword(auth, data.email, pass);
    } catch (authErr) {
      showMsg(errEl, "Wrong password.");
      return;
    }
    enterAdmin();
  } catch (err) {
    console.error(err);
    showMsg(errEl, "Something went wrong. Try again.");
  }
});

function enterAdmin() {
  viewGate.classList.add("hidden");
  viewAdmin.classList.remove("hidden");
  loadPlayers();
  loadAnnouncementForm();
  loadTournaments();
  loadTiersToggle();
  loadMatchFormOptions();
  loadTMTournamentSelect();
  initCoinParticipationTab();
  initCoinAdvancementTab();
  initCoinPlacementTab();
  initCoinLogTab();
  initJoinRequestsTab();
  loadAvailableCodes();
  initMarketItemsTab();
  initStoreOrdersTab();
  initResultsTab();
  initRulesTab();
}

// ---------------- admin tab switcher ----------------
document.querySelectorAll(".admin-tab-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".admin-tab-btn").forEach((b) => b.classList.toggle("active", b === btn));
    document.querySelectorAll(".admin-tab-panel").forEach((panel) => {
      panel.classList.toggle("hidden", panel.id !== `admin-tab-${btn.dataset.adminTab}`);
    });
  });
});

// ---------------- Stats tab (usage statistics written by tracker.js) ----------------
// Loaded only when the tab is opened / refreshed, so it never costs reads otherwise.
const stDur = (sec) => {
  sec = Math.round(sec);
  if (sec < 60) return `${sec}s`;
  const m = Math.round(sec / 60);
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${m % 60}m`;
};
const stBar = (v, max) => `<div style="min-width:90px;"><div style="background:var(--ball); height:8px; border-radius:4px; width:${max > 0 ? Math.max(2, Math.round((v / max) * 100)) : 0}%;"></div></div>`;
const stBox = (num, lbl) => `<div class="stat-box"><div class="num">${num}</div><div class="lbl">${lbl}</div></div>`;
const stTable = (head, rows) => rows.length
  ? `<table class="players"><thead><tr>${head.map((h) => `<th>${h}</th>`).join("")}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`).join("")}</tbody></table>`
  : '<div style="font-size:13px; color:var(--text-soft); margin-top:8px;">No data yet.</div>';
const stH = (txt) => `<h2 style="font-size:15px; margin:22px 0 4px;">${txt}</h2>`;

async function loadStats() {
  hideMsg($("st-error"));
  $("st-loading").classList.remove("hidden");
  $("st-body").innerHTML = "";
  try {
    const n = Number($("st-range").value) || 7;
    const from = cairoDay(new Date(Date.now() - (n - 1) * 864e5));
    const [statSnap, playerSnap] = await Promise.all([
      getDocs(query(collection(db, "usageStats"), where("day", ">=", from))),
      getDocs(collection(db, "players"))
    ]);
    const names = new Map();
    playerSnap.forEach((d) => names.set(d.id, d.data()));
    const nm = (id) => { const p = names.get(id); return p ? `${escapeHtml(p.name || "—")} <span style="color:var(--text-soft); font-size:11px;">${escapeHtml(p.playerCode || "")}</span>` : `<span style="color:var(--text-soft);">Deleted player</span>`; };
    const docs = []; statSnap.forEach((d) => docs.push(d.data()));
    const a = aggregateUsage(docs);
    const totalSec = a.players.reduce((x, p) => x + p.sec, 0);
    const today = cairoDay();
    const activeToday = (a.days.find((d) => d.day === today) || { players: 0 }).players;
    const top = (arr, f, k = 10) => arr.slice().sort(f).slice(0, k);
    const hMax = Math.max(0, ...a.hours), dMax = Math.max(0, ...a.days.map((d) => d.players));
    const pMax = Math.max(0, ...a.pages.map((p) => p.sec));
    const label = { home: "Home", tournaments: "Tournaments", marketplace: "Market", leaderboard: "Leaderboard", profile: "My profile", player: "Other player's profile", rules: "Rules page", settings: "Settings", product: "Market item" };
    let html = `<div class="stat-row stat-grid-4" style="margin-top:16px;">`
      + stBox(a.players.length, `Active players (of ${playerSnap.size})`)
      + stBox(activeToday, "Active today")
      + stBox(stDur(totalSec), "Total time in app")
      + stBox(a.players.length ? stDur(totalSec / a.players.length) : "—", "Avg time per active player")
      + `</div>`;
    html += stH("Top players by time in the app")
      + stTable(["Player", "Time", "Days", "Opens"], top(a.players, (x, y) => y.sec - x.sec).map((p) => [nm(p.id), stDur(p.sec), p.days, p.opens]));
    html += stH("Top players by visits (days active, then opens)")
      + stTable(["Player", "Days", "Opens", "Last seen"], top(a.players, (x, y) => y.days - x.days || y.opens - x.opens).map((p) => [nm(p.id), p.days, p.opens, p.lastDay]));
    html += stH("Most visited pages")
      + stTable(["Page", "Time", "Views", ""], a.pages.map((p) => [escapeHtml(label[p.page] || p.page), stDur(p.sec), p.views, stBar(p.sec, pMax)]));
    html += stH("Profiles opened most")
      + stTable(["Player", "Opens", "By players"], a.profiles.slice(0, 10).map((r) => [nm(r.id), r.views, r.viewers]));
    html += stH("Active players per day")
      + stTable(["Day", "Players", ""], a.days.slice().reverse().map((d) => [d.day, d.players, stBar(d.players, dMax)]));
    html += stH("Busy hours (Egypt time)")
      + stTable(["Hour", "Time spent", ""], a.hours.map((v, h) => [`${String(h).padStart(2, "0")}:00`, stDur(v), stBar(v, hMax)]).filter((r, h) => a.hours[h] > 0));
    const kv = (o) => Object.entries(o).sort((x, y) => y[1] - x[1]).map(([k, v]) => `${escapeHtml(k)}: <b>${v}</b>`).join(" &nbsp;·&nbsp; ") || "—";
    html += stH("Devices & language")
      + `<div style="font-size:13px; line-height:1.9;">Devices: ${kv(a.devices)}<br>Language: ${kv(a.langs)}<br>Installed on home screen: <b>${a.installed}</b> · In browser: <b>${a.players.length - a.installed}</b>`
      + (Object.keys(a.events).length ? `<br>Actions: ${kv(a.events)}` : "") + `</div>`;
    $("st-body").innerHTML = html;
  } catch (err) {
    console.error(err);
    showMsg($("st-error"), "Couldn't load the stats. If this is the first time, make sure the updated Firestore rules were published (they now include usageStats).");
  } finally {
    $("st-loading").classList.add("hidden");
  }
}
$("st-refresh").addEventListener("click", loadStats);
$("st-range").addEventListener("change", loadStats);
document.querySelector('[data-admin-tab="stats"]').addEventListener("click", () => {
  if (!$("st-body").innerHTML) loadStats();
});

// ---------------- Player View tab (read-only look at one player) ----------------
// Reads happen only when "Show" is pressed: one players list (cached), plus that player's history / coins / orders.
let pvwPlayers = null;
async function pvwLoadPlayers() {
  if (pvwPlayers) return;
  const snap = await getDocs(collection(db, "players"));
  pvwPlayers = snap.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => (a.name || "").localeCompare(b.name || ""));
  $("pvw-player-list").innerHTML = pvwPlayers.map((p) => `<option value="${escapeHtml(`${p.name || "—"} (${p.playerCode || "—"})`)}"></option>`).join("");
}
const pvwDate = (ts) => (ts && ts.toDate ? fmtReportDate(ts.toDate()) : "—");
const pvwSecs = (ts) => (ts && ts.toDate ? ts.toDate().getTime() : 0);

async function pvwBuild(playerId) {
  const [pSnap, hSnap, cSnap, oSnap, lateSnap] = await Promise.all([
    getDoc(doc(db, "players", playerId)),
    getDocs(query(collection(db, "ratingHistory"), where("playerId", "==", playerId))),
    getDocs(query(collection(db, "coinTransactions"), where("playerId", "==", playerId))),
    getDocs(query(collection(db, "storeOrders"), where("playerId", "==", playerId))),
    getDocs(query(collection(db, "tournaments"), where("noShowIds", "array-contains", playerId))).catch(() => null) // late no-shows (tournaments where this player didn't arrive in time)
  ]);
  if (!pSnap.exists()) throw new Error("PLAYER_GONE");
  const p = { id: pSnap.id, ...pSnap.data() };
  const ranked = isRanked(p);
  const pos = ranked ? 1 + pvwPlayers.filter((o) => o.id !== p.id && isRanked(o) && o.ratingPoints > p.ratingPoints).length : null;
  const rankedCount = pvwPlayers.filter(isRanked).length;
  const newest = (snap) => snap.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => pvwSecs(b.createdAt) - pvwSecs(a.createdAt));
  const hist = newest(hSnap), coins = newest(cSnap), orders = newest(oSnap);
  const stat = (label, value) => `<div style="flex:1; min-width:110px; background:var(--panel); border:1px solid var(--border); border-radius:12px; padding:10px 12px;"><div style="font-size:11px; color:var(--text-soft);">${label}</div><div style="font-size:17px; font-weight:800; margin-top:2px;">${value}</div></div>`;
  const table = (heads, rows, empty) => rows.length
    ? `<table class="players"><thead><tr>${heads.map((h) => `<th>${h}</th>`).join("")}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`).join("")}</tbody></table>`
    : `<div class="hint">${empty}</div>`;
  const signed = (n) => `<span style="color:${n >= 0 ? "var(--ball)" : "var(--danger)"}; font-weight:700;">${n > 0 ? "+" : ""}${Math.round(n * 10) / 10}</span>`;
  const since = p.createdAt && p.createdAt.toDate ? p.createdAt.toDate().toLocaleDateString("en-US", { day: "numeric", month: "short", year: "numeric" }) : "—";
  const spent = coins.reduce((s, x) => s + (x.type === "purchase" ? -x.amount : x.type === "refund" ? -x.amount : 0), 0);
  return `
    <div style="display:flex; gap:12px; align-items:center; margin-bottom:12px;">
      ${p.avatarUrl ? `<img src="${escapeHtml(p.avatarUrl)}" alt="" style="width:56px;height:56px;border-radius:50%;object-fit:cover;">` : ""}
      <div>
        <div style="font-size:18px; font-weight:800;">${escapeHtml(p.name || "—")} <span style="font-size:12px; color:var(--text-soft); font-weight:600;">${escapeHtml(p.playerCode || "—")}</span></div>
        <div style="font-size:12px; color:var(--text-soft);">Member since ${since} · Side: ${sideLabel(p.playingSide)} · ${p.authUid ? "Has logged in" : "Never logged in"}</div>
      </div>
    </div>
    <div style="display:flex; flex-wrap:wrap; gap:8px; margin-bottom:16px;">
      ${stat("Rank", ranked ? tierLabel(tierFromPoints(p.ratingPoints)) : "Unranked")}
      ${stat("Points", ranked ? Math.round(p.ratingPoints) : "—")}
      ${stat("Position", ranked ? `#${pos} of ${rankedCount}` : "—")}
      ${stat("Coins", p.coinsBalance ?? 0)}
      ${stat("Late no-shows", lateSnap ? lateSnap.size : "—")}
      ${stat("Matches", `${p.matchesPlayed ?? 0} <span style="font-size:12px; font-weight:600; color:var(--text-soft);">(${p.wins ?? 0}W · ${p.losses ?? 0}L)</span>`)}
    </div>
    ${lateSnap && lateSnap.size ? `<h2 style="font-size:14px; margin:14px 0 6px;">Late no-shows</h2>${table(["Tournament", "Date"], lateSnap.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => pvwSecs(b.createdAt) - pvwSecs(a.createdAt)).map((tt) => [escapeHtml(tt.name || "—"), pvwDate(tt.createdAt)]), "")}` : ""}
    <h2 style="font-size:14px; margin:14px 0 6px;">Recent matches (last 10)</h2>
    ${table(["Date", "Result", "Points", "Rating after"], hist.slice(0, 10).map((h) => [pvwDate(h.createdAt), h.actualResult >= 0.5 ? "Win" : "Loss", signed(h.pointsChange ?? 0), Math.round(h.ratingAfter ?? 0)]), "No rated matches yet.")}
    <h2 style="font-size:14px; margin:14px 0 6px;">Coin history (last 15) · spent in the Market: ${spent}</h2>
    ${table(["Date", "What", "Coins", "Balance after"], coins.slice(0, 15).map((x) => [pvwDate(x.createdAt), escapeHtml(coinReportDetail(x, "")), signed(x.amount ?? 0), x.balanceAfter ?? "—"]), "No coin activity yet.")}
    <h2 style="font-size:14px; margin:14px 0 6px;">Market orders (last 10)</h2>
    ${table(["Date", "Item", "Qty", "Coins", "Status"], orders.slice(0, 10).map((o) => [pvwDate(o.createdAt), escapeHtml(o.itemName || "—"), o.quantity ?? 1, o.totalCoins ?? o.priceCoins ?? 0, o.cancelled ? (o.returned ? "Returned · refunded" : "Deleted · refunded") : (o.fulfilled ? `Fulfilled${o.fulfilledBy ? " by " + escapeHtml(o.fulfilledBy) : ""}` : "Not fulfilled yet")]), "No orders yet.")}
  `;
}

async function pvwShow() {
  const errEl = $("pvw-error"), btn = $("pvw-btn"), body = $("pvw-body");
  hideMsg(errEl);
  btn.disabled = true;
  try {
    await pvwLoadPlayers();
    const typed = $("pvw-player").value.trim().toLowerCase();
    const p = pvwPlayers.find((x) => `${x.name || "—"} (${x.playerCode || "—"})`.toLowerCase() === typed)
      || pvwPlayers.find((x) => (x.playerCode || "").toLowerCase() === typed);
    if (!p) { showMsg(errEl, "Pick a player from the list."); return; }
    body.innerHTML = `<span class="spinner"></span> Loading...`;
    body.innerHTML = await pvwBuild(p.id);
  } catch (err) {
    console.error(err);
    body.innerHTML = "";
    showMsg(errEl, err.message === "PLAYER_GONE" ? "This player no longer exists." : "Couldn't load this player. Try again.");
  } finally {
    btn.disabled = false;
  }
}
$("pvw-btn").addEventListener("click", pvwShow);
$("pvw-player").addEventListener("focus", () => { pvwLoadPlayers().catch((e) => console.error(e)); });
$("pvw-player").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); pvwShow(); } });

// ---------------- Designs tab (monthly pictures, made by designs.js) ----------------
// Reads one month of matches / rating history only when "Load month" is pressed (a few hundred reads).
const ds = { result: null, ym: "" };
const dsPhotos = {}; // optional better photos picked from this device for a design ("<designId>:<index>" -> blob url). Only used to draw the picture; never saved anywhere.
$("ds-month").value = cairoDay().slice(0, 7);

async function loadDesignsMonth() {
  hideMsg($("ds-error"));
  Object.keys(dsPhotos).forEach((k) => { URL.revokeObjectURL(dsPhotos[k]); delete dsPhotos[k]; });
  const ym = $("ds-month").value;
  if (!/^\d{4}-\d{2}$/.test(ym)) { showMsg($("ds-error"), "Pick a month first."); return; }
  $("ds-loading").classList.remove("hidden");
  $("ds-list").innerHTML = ""; $("ds-out").innerHTML = ""; $("ds-info").textContent = "";
  try {
    const { start, end } = monthRange(ym);
    const inRange = (col) => getDocs(query(collection(db, col), where("createdAt", ">=", Timestamp.fromMillis(start)), where("createdAt", "<", Timestamp.fromMillis(end))));
    const [mSnap, hSnap, pSnap, tSnap, cfg] = await Promise.all([inRange("matches"), inRange("ratingHistory"), getDocs(collection(db, "players")), getDocs(collection(db, "tournaments")), getDoc(APP_SETTINGS_REF)]);
    const plain = (snap, pick) => { const out = []; snap.forEach((d) => out.push(pick ? pick(d) : { id: d.id, ...d.data() })); return out; };
    ds.result = computeMonthly({
      ym,
      // isActive / inactive: same rules as the app's leaderboard, so the leaderboard picture shows the same numbers players see
      players: plain(pSnap, (d) => { const x = d.data(); return { id: d.id, name: x.name, ratingPoints: x.ratingPoints ?? null, avatarUrl: x.avatarUrl || "", isActive: x.isActive !== false, inactive: activityStatus({ id: d.id, ...x }, plain(tSnap)).inactive }; }),
      matches: plain(mSnap), history: plain(hSnap),
      tournaments: plain(tSnap, (d) => { const x = d.data(); return { id: d.id, name: x.name, pointsApplied: x.pointsApplied, appliedSummary: x.appliedSummary }; }),
      tiersEnabled: cfg.exists() ? !!cfg.data().tiersEnabled : false
    });
    ds.ym = ym;
    const c = ds.result.counts;
    $("ds-info").textContent = `${ds.result.label}: ${c.matches} matches, ${c.history} rating records, ${c.players} players.`;
    renderDesignsList();
  } catch (err) {
    console.error(err);
    showMsg($("ds-error"), "Couldn't load the month. Check your connection and try again.");
  } finally {
    $("ds-loading").classList.add("hidden");
  }
}

function renderDesignsList() {
  const groups = [];
  ds.result.designs.forEach((d) => { let g = groups.find((x) => x.name === d.group); if (!g) { g = { name: d.group, items: [] }; groups.push(g); } g.items.push(d); });
  $("ds-list").innerHTML = groups.map((g) => `<h2 style="font-size:15px; margin:22px 0 4px;">${escapeHtml(g.name)}</h2>` + g.items.map((d) => `
    <div style="display:flex; align-items:center; gap:10px; padding:10px 0; border-bottom:1px solid var(--border); ${d.available ? "" : "opacity:.5;"}">
      <div style="flex:1; min-width:0;">
        <div style="font-weight:700; font-size:14px;">${escapeHtml(d.title)}</div>
        <div style="font-size:12px; color:var(--text-soft); overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${escapeHtml(d.available ? d.preview || "" : d.note || "")}</div>
      </div>
      ${d.available ? `<button class="btn btn-ghost btn-sm" data-ds-make="${escapeHtml(d.id)}" data-ds-format="post" type="button">Post</button><button class="btn btn-ghost btn-sm" data-ds-make="${escapeHtml(d.id)}" data-ds-format="story" type="button">Story</button>` : ""}
    </div>${d.available && d.kind === "duo" ? `<div style="padding:8px 0 12px; border-bottom:1px solid var(--border);">
      <div style="font-size:12px; color:var(--text-soft); margin-bottom:6px;">Optional: pick a sharper photo for the picture (from this device). It is only used to draw the image and is not saved anywhere. Without one, the saved profile photo is used.</div>
      ${d.entries.map((en, i) => `<label style="display:flex; align-items:center; gap:8px; font-size:13px; margin:4px 0;"><span style="min-width:120px;">${escapeHtml(en.name)}</span><input type="file" accept="image/*" data-ds-photo="${escapeHtml(d.id)}:${i}"><span id="ds-photo-ok-${escapeHtml(d.id)}-${i}" style="color:var(--ball);"></span></label>`).join("")}
    </div>` : ""}`).join("")).join("");
}

async function makeDesign(id, format) {
  const out = $("ds-out"), d = ds.result && ds.result.designs.find((x) => x.id === id);
  if (!d || !d.available) return;
  out.innerHTML = '<span class="spinner"></span> Creating the image...';
  try {
    const canvas = document.createElement("canvas");
    // a sharper photo picked for this design (if any) replaces the saved one for this picture only
    const drawn = d.kind === "duo" ? { ...d, entries: d.entries.map((en, i) => ({ ...en, avatarUrl: dsPhotos[`${id}:${i}`] || en.avatarUrl })) } : d;
    await drawDesign(canvas, drawn, format);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
    const url = URL.createObjectURL(blob), fileName = `padel-x-${id}-${ds.ym}-${format}.png`;
    out.innerHTML = `<img src="${url}" alt="${escapeHtml(d.title)}" style="width:100%; max-width:440px; border-radius:14px; border:1px solid var(--border); display:block;">
      <div style="display:flex; gap:8px; flex-wrap:wrap; margin-top:10px;">
        <a class="btn btn-primary btn-sm" href="${url}" download="${fileName}">Download image</a>
        <button class="btn btn-ghost btn-sm" id="ds-share" type="button">Share…</button>
      </div>
      <div class="hint" style="margin-top:6px;">${format === "story" ? "1080×1920 — made for an Instagram story." : "1080×1350 — made for an Instagram post."}</div>`;
    out.scrollIntoView({ behavior: "smooth", block: "nearest" });
    $("ds-share").addEventListener("click", async () => {
      const file = new File([blob], fileName, { type: "image/png" });
      if (navigator.share && navigator.canShare && navigator.canShare({ files: [file] })) {
        try { await navigator.share({ files: [file], title: d.title }); } catch (e) { /* cancelled */ }
      } else {
        showMsg($("ds-error"), "Sharing isn't available in this browser — use Download image.");
      }
    });
  } catch (err) {
    console.error(err);
    out.innerHTML = '<div class="msg error show">Something went wrong creating the image. Try again.</div>';
  }
}
$("ds-load").addEventListener("click", loadDesignsMonth);
$("ds-list").addEventListener("click", (e) => {
  const b = e.target.closest("[data-ds-make]");
  if (b) { hideMsg($("ds-error")); makeDesign(b.dataset.dsMake, b.dataset.dsFormat); }
});
$("ds-list").addEventListener("change", (e) => {
  const inp = e.target.closest("[data-ds-photo]");
  if (!inp) return;
  const key = inp.dataset.dsPhoto, ok = document.getElementById("ds-photo-ok-" + key.replace(":", "-"));
  if (dsPhotos[key]) { URL.revokeObjectURL(dsPhotos[key]); delete dsPhotos[key]; }
  const file = inp.files && inp.files[0];
  if (file && /^image\//.test(file.type)) { dsPhotos[key] = URL.createObjectURL(file); if (ok) ok.textContent = "✓ will be used"; }
  else { inp.value = ""; if (ok) ok.textContent = ""; }
});

$("admin-logout").addEventListener("click", async () => {
  localStorage.removeItem(ADMIN_SESSION_KEY);
  try { await signOut(auth); } catch (err) { console.error(err); }
  location.reload();
});

// ---------------- add player ----------------
$("add-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const errEl = $("add-error");
  const okEl = $("add-success");
  hideMsg(errEl);
  hideMsg(okEl);

  const name = $("ap-name").value.trim();
  const phone = $("ap-phone").value.trim();
  const customCodeRaw = $("ap-code").value.trim();
  const rankChoice = $("ap-rank").value;
  const playingSide = $("ap-side").value;
  let startingPoints = null; // null = no rank yet
  if (rankChoice === "custom") {
    startingPoints = parseInt($("ap-points").value, 10);
    if (Number.isNaN(startingPoints) || startingPoints < 0) {
      showMsg(errEl, "Enter valid custom starting points.");
      return;
    }
  } else if (rankChoice) {
    startingPoints = TIER_START_POINTS[rankChoice];
  }
  const btn = $("add-btn");

  if (!name || !phone) return;

  btn.disabled = true;
  btn.textContent = "Adding...";

  try {
    let playerCode;

    if (customCodeRaw) {
      // Reusing a specific (presumably freed) code instead of the next one
      // in sequence — validate it's a real, already-issued, currently-free number.
      const num = parseInt(customCodeRaw.replace(/\D/g, ""), 10);
      const counterSnap = await getDoc(COUNTERS_REF);
      const maxSeq = counterSnap.exists() ? (counterSnap.data().playerSeq || 0) : 0;

      if (!num || num < 1) {
        showMsg(errEl, "That custom code doesn't look valid.");
        btn.disabled = false;
        btn.textContent = "Add player & generate code";
        return;
      }
      if (num > maxSeq) {
        showMsg(errEl, `That code hasn't been issued yet — only codes up to PX-${String(maxSeq).padStart(3, "0")} can be reused.`);
        btn.disabled = false;
        btn.textContent = "Add player & generate code";
        return;
      }
      const candidateCode = playerCodeFromSeq(num);
      const dupSnap = await getDocs(query(collection(db, "players"), where("playerCode", "==", candidateCode)));
      if (!dupSnap.empty) {
        showMsg(errEl, `${candidateCode} is already in use by another player.`);
        btn.disabled = false;
        btn.textContent = "Add player & generate code";
        return;
      }
      playerCode = candidateCode;
    } else {
      // atomic counter for sequential player codes: PX-001, PX-002, ...
      const seq = await runTransaction(db, async (tx) => {
        const counterSnap = await tx.get(COUNTERS_REF);
        const current = counterSnap.exists() ? (counterSnap.data().playerSeq || 0) : 0;
        const next = current + 1;
        tx.set(COUNTERS_REF, { playerSeq: next }, { merge: true });
        return next;
      });
      playerCode = playerCodeFromSeq(seq);
    }

    const password = generatePassword(8);
    const salt = randomSalt();
    const passwordHash = await hashPassword(password, salt);

    const newPlayerRef = doc(collection(db, "players"));
    await setDoc(newPlayerRef, {
      name,
      phone,
      playerCode,
      passwordSalt: salt,
      passwordHash,
      avatarUrl: "",
      ratingPoints: startingPoints,
      playingSide,
      matchesPlayed: 0,
      wins: 0,
      losses: 0,
      isActive: true,
      createdAt: serverTimestamp()
    });

    $("new-code").textContent = playerCode;
    $("new-pass").textContent = password;
    $("credentials-card").classList.remove("hidden");
    $("copy-creds").onclick = () => {
      const msg = `Hey ${name}! Here are your login details for Padel X:\nCode: ${playerCode}\nPassword: ${password}\nWebsite: padelx.me`;
      navigator.clipboard.writeText(msg);
      $("copy-creds").textContent = "Copied ✓";
      setTimeout(() => { $("copy-creds").textContent = "Copy WhatsApp-ready message"; }, 1800);
    };

    showMsg(okEl, `${name} added successfully. Assign them to a team in the Tournament Manager tab whenever you're ready.`);
    $("add-form").reset();
    syncRankPointsField();
    await markPendingRequestApproved(phone);
    loadPlayers();
    loadMatchFormOptions();
    initCoinLogTab();
    loadAvailableCodes();
  } catch (err) {
    console.error(err);
    showMsg(errEl, "Something went wrong while adding the player. Try again.");
  } finally {
    btn.disabled = false;
    btn.textContent = "Add player & generate code";
  }
});

// ---------------- players list ----------------
async function loadPlayers() {
  const loadingEl = $("players-loading");
  const tableEl = $("players-table");
  const tbody = $("players-tbody");
  loadingEl.classList.remove("hidden");
  tableEl.classList.add("hidden");

  try {
    const q = query(collection(db, "players"), orderBy("createdAt", "desc"));
    const snap = await getDocs(q);
    tbody.innerHTML = "";
    snap.forEach((d) => {
      const p = d.data();
      const ranked = isRanked(p);
      const meta = tierMeta(tierFromPoints(p.ratingPoints));
      const tr = document.createElement("tr");
      const avatarCell = p.avatarUrl
        ? `<img src="${p.avatarUrl}" alt="" style="width:28px;height:28px;border-radius:50%;object-fit:cover;display:block;">`
        : `<div style="width:28px;height:28px;border-radius:50%;background:var(--panel-alt);color:var(--ball);display:flex;align-items:center;justify-content:center;font-family:var(--font-display);font-weight:800;font-size:11px;">${(p.name || "?").trim().charAt(0)}</div>`;
      tr.innerHTML = `
        <td>${avatarCell}</td>
        <td>${isFoundingMember(p) ? "🌟 " : ""}${escapeHtml(p.name || "—")}${p.teamMember ? ' <span class="badge-pill team">TEAM</span>' : ""}</td>
        <td class="code">${escapeHtml(p.playerCode || "—")}</td>
        <td>${ranked ? `<span class="badge-pill ${meta.cssClass}">${meta.displayName}</span>` : '<span class="badge-pill" style="opacity:.6;">Unranked</span>'}</td>
        <td>${ranked ? Math.round(p.ratingPoints) : "—"}</td>
        <td>${p.matchesPlayed ?? 0}</td>
        <td>${sideLabel(p.playingSide)}</td>
        <td style="white-space:nowrap;">
          <button class="link-btn" data-edit-player="${d.id}" data-player-name="${escapeHtml(p.name || "—")}" data-player-side="${p.playingSide || ""}" data-player-points="${ranked ? Math.round(p.ratingPoints) : ""}" data-player-team="${p.teamMember ? "1" : ""}" type="button" style="font-size:12px;">Edit rank/side</button>
          <button class="link-btn" data-edit-name="${d.id}" data-player-name="${escapeHtml(p.name || "—")}" type="button" style="font-size:12px;">Edit name</button>
          <button class="link-btn" data-edit-code="${d.id}" data-player-code="${escapeHtml(p.playerCode || "—")}" type="button" style="font-size:12px;">Edit code</button>
          <button class="link-btn" data-reset-player="${d.id}" data-player-name="${escapeHtml(p.name || "—")}" type="button" style="font-size:12px;">Reset password</button>
          <button class="link-btn" data-delete-player="${d.id}" data-player-name="${escapeHtml(p.name || "—")}" type="button" style="font-size:12px; color:var(--danger);">Delete</button>
        </td>
      `;
      tbody.appendChild(tr);
    });
    loadingEl.classList.add("hidden");
    tableEl.classList.remove("hidden");

    tbody.querySelectorAll("[data-edit-player]").forEach((btn) => {
      btn.addEventListener("click", () => openEditPlayerCard(btn.dataset.editPlayer, btn.dataset.playerName, btn.dataset.playerSide, btn.dataset.playerPoints, btn.dataset.playerTeam === "1"));
    });
    tbody.querySelectorAll("[data-edit-name]").forEach((btn) => {
      btn.addEventListener("click", () => openEditNameCard(btn.dataset.editName, btn.dataset.playerName));
    });
    tbody.querySelectorAll("[data-edit-code]").forEach((btn) => {
      btn.addEventListener("click", () => openEditCodeCard(btn.dataset.editCode, btn.dataset.playerCode));
    });
    tbody.querySelectorAll("[data-reset-player]").forEach((btn) => {
      btn.addEventListener("click", () => resetPlayerPassword(btn.dataset.resetPlayer, btn.dataset.playerName, btn));
    });
    tbody.querySelectorAll("[data-delete-player]").forEach((btn) => {
      btn.addEventListener("click", () => deletePlayerCompletely(btn.dataset.deletePlayer, btn.dataset.playerName, btn));
    });
  } catch (err) {
    console.error(err);
    loadingEl.textContent = "Couldn't load the players.";
  }
}

// ---------------- permanently delete a player ----------------
// Hard delete: removes their profile and login entirely — they can never sign
// in again with that code. Not reversible. Their name may still appear in old
// match/rating history records (those aren't touched), but the account itself
// is gone. Also pulls them out of any tournament team slots first.
async function deletePlayerCompletely(playerId, playerName, btn) {
  const confirmed = confirm(
    `Permanently delete ${playerName}?\n\nThis removes their profile and login completely — their code and password will stop working immediately, and this CANNOT be undone.\n\nAre you sure?`
  );
  if (!confirmed) return;

  btn.disabled = true;
  btn.textContent = "Deleting...";

  try {
    const tournamentsSnap = await getDocs(collection(db, "tournaments"));
    for (const tDoc of tournamentsSnap.docs) {
      await unregisterPlayer(tDoc.id, playerId);
    }
    await deleteDoc(doc(db, "players", playerId));
    loadPlayers();
    loadMatchFormOptions();
    loadTMTournamentSelect();
    initCoinLogTab();
    loadAvailableCodes();
  } catch (err) {
    console.error(err);
    alert(`Something went wrong deleting ${playerName}. Try again.`);
    btn.disabled = false;
    btn.textContent = "Delete";
  }
}

// ---------------- reset player password ----------------
async function resetPlayerPassword(playerId, playerName, btn) {
  const confirmed = confirm(`Reset the password for ${playerName}? Their old password will stop working immediately.`);
  if (!confirmed) return;

  btn.disabled = true;
  btn.textContent = "Resetting...";

  try {
    const newPassword = generatePassword(8);
    const salt = randomSalt();
    const passwordHash = await hashPassword(newPassword, salt);
    // Clear authUid AND bump authEmailGen: if this player had already
    // migrated to real Firebase Auth, their old fake email
    // (id@padelx.local) is permanently claimed by that old Auth account —
    // client code can't delete someone else's Auth account, so simply
    // clearing authUid isn't enough, the next migration attempt would hit
    // "email-already-in-use" and silently fail (a real bug that locked a
    // player out). Bumping authEmailGen gives them a brand-new, never-used
    // fake email (id-g2@padelx.local, etc.) so the next login always
    // succeeds in creating a fresh Auth account, no matter how many times
    // the password has been reset before.
    await updateDoc(doc(db, "players", playerId), {
      passwordSalt: salt,
      passwordHash,
      authUid: null,
      authEmailGen: increment(1)
    });

    $("reset-name").textContent = playerName;
    $("reset-pass").textContent = newPassword;
    $("reset-credentials-card").classList.remove("hidden");
    $("reset-credentials-card").scrollIntoView({ behavior: "smooth", block: "center" });
    $("copy-reset-creds").onclick = () => {
      const msg = `Hey ${playerName}! Your Padel X password was reset:\nPassword: ${newPassword}`;
      navigator.clipboard.writeText(msg);
      $("copy-reset-creds").textContent = "Copied ✓";
      setTimeout(() => { $("copy-reset-creds").textContent = "Copy WhatsApp-ready message"; }, 1800);
    };
  } catch (err) {
    console.error(err);
    alert("Something went wrong resetting the password. Try again.");
  } finally {
    btn.disabled = false;
    btn.textContent = "Reset password";
  }
}

function escapeHtml(str) {
  const div = document.createElement("div");
  div.textContent = str;
  return div.innerHTML;
}

// ---------------- announcement ----------------
const ANNOUNCEMENT_REF = doc(db, "config", "announcement");

async function loadAnnouncementForm() {
  try {
    const snap = await getDoc(ANNOUNCEMENT_REF);
    if (snap.exists()) {
      const d = snap.data();
      $("ann-text").value = d.text || "";
      $("ann-active").checked = !!d.active;
    }
  } catch (err) {
    console.error(err);
  }
}

$("announcement-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const okEl = $("ann-success");
  hideMsg(okEl);
  const btn = $("ann-btn");
  btn.disabled = true;
  btn.textContent = "Saving...";
  try {
    await setDoc(ANNOUNCEMENT_REF, {
      text: $("ann-text").value.trim(),
      active: $("ann-active").checked,
      updatedAt: serverTimestamp()
    });
    showMsg(okEl, "Announcement saved.");
  } catch (err) {
    console.error(err);
  } finally {
    btn.disabled = false;
    btn.textContent = "Save announcement";
  }
});

initGate();

// ---------------- tiers visibility ----------------
const APP_SETTINGS_REF = doc(db, "config", "appSettings");

async function loadTiersToggle() {
  try {
    const snap = await getDoc(APP_SETTINGS_REF);
    $("tiers-enabled-toggle").checked = snap.exists() ? !!snap.data().tiersEnabled : false;
  } catch (err) {
    console.error(err);
  }
}

$("tiers-enabled-toggle").addEventListener("change", async (e) => {
  const okEl = $("tiers-success");
  hideMsg(okEl);
  try {
    await setDoc(APP_SETTINGS_REF, { tiersEnabled: e.target.checked }, { merge: true });
    showMsg(okEl, e.target.checked ? "Tier badges are now visible to players." : "Tier badges are now hidden from players.");
  } catch (err) {
    console.error(err);
    e.target.checked = !e.target.checked; // revert on failure
  }
});

// ---------------- tournaments ----------------
$("tournament-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const errEl = $("tr-error");
  const okEl = $("tr-success");
  hideMsg(errEl);
  hideMsg(okEl);

  const name = $("tr-name").value.trim();
  const location = $("tr-location").value.trim();
  const dateLabel = $("tr-date").value.trim();
  const status = $("tr-status").value;
  const totalTeams = parseInt($("tr-total-teams").value, 10) || 12;
  const deadlineRaw = $("tr-deadline").value;
  const championName = $("tr-champion").value.trim();
  const feeRaw = $("tr-fee").value;
  const fee = feeRaw === "" ? null : Math.max(0, Number(feeRaw));
  const btn = $("tr-btn");

  if (!name) return;

  btn.disabled = true;
  btn.textContent = "Adding...";

  try {
    await addDoc(collection(db, "tournaments"), {
      name,
      location,
      dateLabel,
      status,
      totalTeams,
      ...rankFields(readRankChecks("tr-ranks")),
      fee,
      registrationDeadline: deadlineRaw ? new Date(deadlineRaw) : null,
      championName: status === "completed" ? championName : "",
      participantIds: [],
      createdAt: serverTimestamp()
    });
    showMsg(okEl, `${name} added.`);
    $("tournament-form").reset();
    renderRankChecks("tr-ranks", []);
    $("tr-status").value = "upcoming";
    $("tr-total-teams").value = "12";
    loadTournaments();
    loadTMTournamentSelect();
    initCoinParticipationTab();
    initCoinAdvancementTab();
    initCoinPlacementTab();
  } catch (err) {
    console.error(err);
    showMsg(errEl, "Something went wrong while adding the tournament. Try again.");
  } finally {
    btn.disabled = false;
    btn.textContent = "Add tournament";
  }
});

async function loadTournaments() {
  const loadingEl = $("tournaments-loading");
  const tableEl = $("tournaments-table");
  const tbody = $("tournaments-tbody");
  loadingEl.classList.remove("hidden");
  tableEl.classList.add("hidden");

  try {
    const q = query(collection(db, "tournaments"), orderBy("createdAt", "desc"));
    const snap = await getDocs(q);
    tbody.innerHTML = "";
    snap.forEach((d) => {
      const t = d.data();
      const tr = document.createElement("tr");
      const statusClass = t.status === "live" ? "gold" : t.status === "upcoming" ? "silver" : "bronze";
      tr.innerHTML = `
        <td>${escapeHtml(t.name || "—")}</td>
        <td><span class="badge-pill ${statusClass}">${t.status || "upcoming"}</span></td>
        <td>${tournamentRanks(t).length ? tournamentRanks(t).map((r) => escapeHtml(r.charAt(0).toUpperCase() + r.slice(1))).join(", ") : "Open"}</td>
        <td>${escapeHtml(t.dateLabel || "—")}</td>
        <td>${(t.participantIds || []).length}</td>
        <td>${t.fee ? escapeHtml(String(t.fee)) + " EGP" : "—"}</td>
        <td style="white-space:nowrap;"><button class="link-btn" data-edit-tournament="${d.id}" type="button" style="font-size:12px;">Edit</button> <button class="link-btn" data-delete-tournament="${d.id}" type="button" style="font-size:12px; color:var(--danger);">Delete</button></td>
      `;
      tbody.appendChild(tr);
    });
    loadingEl.classList.add("hidden");
    tableEl.classList.remove("hidden");
    tbody.querySelectorAll("[data-edit-tournament]").forEach((btn) => {
      btn.addEventListener("click", () => openEditTournamentCard(btn.dataset.editTournament));
    });
    tbody.querySelectorAll("[data-delete-tournament]").forEach((btn) => {
      btn.addEventListener("click", () => deleteTournamentCompletely(btn.dataset.deleteTournament, btn.closest("tr").children[0].textContent, btn));
    });
  } catch (err) {
    console.error(err);
    loadingEl.textContent = "Couldn't load tournaments.";
  }
}

// ---------------- record match result (rating engine) ----------------
let activePlayersCache = [];

async function loadMatchFormOptions() {
  try {
    const [tournamentsSnap, playersSnap] = await Promise.all([
      getDocs(query(collection(db, "tournaments"), orderBy("createdAt", "desc"))),
      getDocs(query(collection(db, "players"), orderBy("name")))
    ]);

    const tournamentSelect = $("mt-tournament");
    tournamentSelect.innerHTML = "";
    tournamentsSnap.forEach((d) => {
      const t = d.data();
      const opt = document.createElement("option");
      opt.value = d.id;
      opt.textContent = `${t.name || "Untitled"} (${t.status || "upcoming"})`;
      tournamentSelect.appendChild(opt);
    });
    if (tournamentsSnap.empty) {
      tournamentSelect.innerHTML = '<option value="">Add a tournament first</option>';
    }

    activePlayersCache = playersSnap.docs
      .map((d) => ({ id: d.id, ...d.data() }))
      .filter((p) => p.isActive !== false);

    const playerSelects = [$("mt-t1p1"), $("mt-t1p2"), $("mt-t2p1"), $("mt-t2p2")];
    playerSelects.forEach((sel) => {
      sel.innerHTML = '<option value="">Select player</option>';
      activePlayersCache.forEach((p) => {
        const opt = document.createElement("option");
        opt.value = p.id;
        opt.textContent = `${p.name || "—"} (${p.playerCode || "—"}) — ${isRanked(p) ? Math.round(p.ratingPoints) + " pts" : "no rank yet"}`;
        sel.appendChild(opt);
      });
    });
  } catch (err) {
    console.error(err);
  }
}

$("match-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const errEl = $("match-error");
  const okEl = $("match-success");
  hideMsg(errEl);
  hideMsg(okEl);
  $("match-result-summary").classList.add("hidden");

  const tournamentId = $("mt-tournament").value;
  const round = $("mt-round").value.trim();
  const ids = [$("mt-t1p1").value, $("mt-t1p2").value, $("mt-t2p1").value, $("mt-t2p2").value];
  const score1 = parseInt($("mt-score1").value, 10);
  const score2 = parseInt($("mt-score2").value, 10);
  const btn = $("match-btn");

  if (!tournamentId) {
    showMsg(errEl, "Pick a tournament first.");
    return;
  }
  if (ids.some((id) => !id)) {
    showMsg(errEl, "Pick all 4 players.");
    return;
  }
  if (new Set(ids).size !== 4) {
    showMsg(errEl, "A player can't appear twice in the same match.");
    return;
  }
  if (Number.isNaN(score1) || Number.isNaN(score2) || score1 < 0 || score2 < 0) {
    showMsg(errEl, "Enter valid game scores for both teams.");
    return;
  }
  if (score1 === score2) {
    showMsg(errEl, "Scores can't be tied — one team has to have won.");
    return;
  }

  btn.disabled = true;
  btn.textContent = "Calculating...";

  try {
    // fetch fresh player docs right before computing, so back-to-back matches
    // in the same session always use up-to-date ratings, not stale cache
    const freshDocs = await Promise.all(ids.map((id) => getDoc(doc(db, "players", id))));
    if (freshDocs.some((d) => !d.exists())) {
      showMsg(errEl, "One of the selected players no longer exists.");
      return;
    }
    const players = freshDocs.map((d) => ({ id: d.id, ...d.data() }));
    const unranked = players.filter((p) => !isRanked(p));
    if (unranked.length > 0) {
      showMsg(errEl, `${unranked.map((p) => p.name || "—").join(", ")} ${unranked.length > 1 ? "have" : "has"} no rank yet — give them a rank first (Overview → All players → Edit rank/side).`);
      return;
    }
    const team1 = [players[0], players[1]];
    const team2 = [players[2], players[3]];

    const results = computeMatchPointChanges(team1, team2, score1, score2);

    const batch = writeBatch(db);
    const matchRef = doc(collection(db, "matches"));
    batch.set(matchRef, {
      tournamentId,
      round: round || "",
      team1: [team1[0].id, team1[1].id],
      team2: [team2[0].id, team2[1].id],
      team1Games: score1,
      team2Games: score2,
      createdAt: serverTimestamp()
    });

    results.forEach((r) => {
      batch.update(doc(db, "players", r.playerId), {
        ratingPoints: r.ratingAfter,
        matchesPlayed: increment(1),
        wins: increment(r.won ? 1 : 0),
        losses: increment(r.won ? 0 : 1)
      });
      const historyRef = doc(collection(db, "ratingHistory"));
      batch.set(historyRef, {
        playerId: r.playerId,
        matchId: matchRef.id,
        tournamentId,
        ratingBefore: r.ratingBefore,
        opponentAvgRating: r.opponentAvg,
        expectedScore: r.expectedScore,
        actualResult: r.actualResult,
        marginMultiplier: r.marginMultiplier,
        kFactor: r.kFactor,
        pointsChange: r.pointsChange,
        ratingAfter: r.ratingAfter,
        createdAt: serverTimestamp()
      });
    });

    await batch.commit();

    const summaryEl = $("match-result-summary");
    summaryEl.innerHTML = results.map((r) => {
      const p = players.find((pl) => pl.id === r.playerId);
      const sign = r.pointsChange >= 0 ? "+" : "";
      const color = r.pointsChange >= 0 ? "var(--live)" : "var(--danger)";
      return `<div style="display:flex; justify-content:space-between; padding:8px 0; border-bottom:1px solid var(--border); font-size:13px;">
        <span>${escapeHtml(p.name || "—")}</span>
        <span style="color:${color}; font-family:var(--font-mono); font-weight:700;">${sign}${r.pointsChange.toFixed(1)} → ${Math.round(r.ratingAfter)}</span>
      </div>`;
    }).join("");
    summaryEl.classList.remove("hidden");

    showMsg(okEl, "Match recorded and ratings updated.");
    $("mt-t1p1").value = "";
    $("mt-t1p2").value = "";
    $("mt-t2p1").value = "";
    $("mt-t2p2").value = "";
    $("mt-score1").value = "";
    $("mt-score2").value = "";
    loadMatchFormOptions(); // refresh point totals shown in the dropdowns
    loadPlayers(); // refresh the roster table too
  } catch (err) {
    console.error(err);
    showMsg(errEl, "Something went wrong recording the match. Try again.");
  } finally {
    btn.disabled = false;
    btn.textContent = "Record match & update ratings";
  }
});

// ---------------- tournament team management (numbered slot grid) ----------------
$("tm-tournament").addEventListener("change", (e) => {
  if (e.target.value) loadTeamGrid(e.target.value);
});

async function loadTMTournamentSelect() {
  try {
    const snap = await getDocs(query(collection(db, "tournaments"), orderBy("createdAt", "desc")));
    const tournaments = snap.docs.map((d) => ({ id: d.id, ...d.data() }));

    const tmSelect = $("tm-tournament");
    tmSelect.innerHTML = "";
    tournaments.forEach((t) => {
      const opt = document.createElement("option");
      opt.value = t.id;
      opt.textContent = `${t.name || "Untitled"} (${t.status || "upcoming"})`;
      tmSelect.appendChild(opt);
    });

    if (tournaments.length === 0) {
      $("tm-loading").textContent = "Add a tournament first.";
      return;
    }
    const upcoming = tournaments.find((t) => t.status === "upcoming");
    tmSelect.value = upcoming ? upcoming.id : tournaments[0].id;
    loadTeamGrid(tmSelect.value);
  } catch (err) {
    console.error(err);
  }
}

async function loadTeamGrid(tournamentId) {
  const loadingEl = $("tm-loading");
  const gridEl = $("tm-grid");
  const errEl = $("tm-error");
  loadingEl.classList.remove("hidden");
  gridEl.classList.add("hidden");
  hideMsg(errEl);

  try {
    const [tSnap, teams, allPlayersSnap] = await Promise.all([
      getDoc(doc(db, "tournaments", tournamentId)),
      fetchTeams(tournamentId),
      getDocs(query(collection(db, "players"), orderBy("name")))
    ]);
    if (!tSnap.exists()) return;
    const totalTeams = tSnap.data().totalTeams || 12;

    const allPlayers = allPlayersSnap.docs
      .map((d) => ({ id: d.id, ...d.data() }))
      .filter((p) => p.isActive !== false);
    const nameById = new Map(allPlayers.map((p) => [p.id, `${p.name || "—"} (${p.playerCode || "—"})`]));

    // everyone is pickable; choosing someone who is already on a team asks for confirmation first
    const availablePlayers = allPlayers;
    const assignedIds = new Set();
    teams.forEach((tm) => { if (tm.player1Id) assignedIds.add(tm.player1Id); if (tm.player2Id) assignedIds.add(tm.player2Id); });

    const teamByNumber = new Map(teams.map((tm) => [tm.teamNumber, tm]));

    let html = "";

    for (let n = 1; n <= totalTeams; n++) {
      const team = teamByNumber.get(n);
      const playerCell = (playerId, slot) => {
        if (playerId) {
          return `
            <div class="team-slot-player">
              <span class="team-slot-player-name">${escapeHtml(nameById.get(playerId) || "Unknown player")}</span>
              <button class="team-slot-remove-btn" data-remove-player="${playerId}" data-remove-team="${team ? team.id : ""}" data-tournament="${tournamentId}" title="Remove from this tournament — they'll need to register again if they want back in">×</button>
            </div>`;
        }
        return `
          <div class="team-slot-player">
            <div class="pp" data-pp data-assign-team="${n}" data-assign-slot="${slot}" style="position:relative;">
              <button type="button" class="pp-trigger" data-pp-trigger>
                <span class="pp-trigger-label">+ Add player</span><span class="pp-caret">▾</span>
              </button>
              <div class="pp-panel hidden">
                <input type="text" class="pp-search" placeholder="Search by name or code" autocomplete="off">
                <div class="pp-chips hidden"></div>
                <div class="pp-list"></div>
              </div>
            </div>
          </div>`;
      };

      const groupOptions = Array.from({ length: groupCountOf(totalTeams) }, (_, i) => i + 1).map((g) =>
        `<option value="${g}" ${team?.group === g ? "selected" : ""}>Group ${g}</option>`
      ).join("");
      const groupSelect = team
        ? `<select class="team-slot-group-select" data-set-group="${team.id}" data-tournament="${tournamentId}"><option value="">Group —</option>${groupOptions}</select>`
        : `<select class="team-slot-group-select" disabled><option>Group —</option></select>`;

      const regAt = team?.registeredAt?.toDate ? team.registeredAt.toDate() : null;
      const regAtHtml = regAt
        ? `<span style="display:block; font-size:11px; color:var(--text-soft); margin-top:2px;">Registered ${escapeHtml(regAt.toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" }))}</span>`
        : "";
      html += `
        <div class="team-slot-row">
          <div class="team-slot-row-head">
            <div><span class="team-slot-number">Team ${n}</span>${regAtHtml}</div>
            ${groupSelect}
          </div>
          <div class="team-slot-players">
            ${playerCell(team?.player1Id, "player1")}
            ${playerCell(team?.player2Id, "player2")}
          </div>
        </div>
      `;
    }

    const waitingList = tSnap.data().waitingList || [];
    const waitlistEl = $("tm-waitlist");
    if (waitingList.length > 0) {
      const names = waitingList.map((id) => nameById.get(id) || "Unknown player").join(", ");
      waitlistEl.textContent = `Waiting list (${waitingList.length}): ${names}`;
      waitlistEl.classList.remove("hidden");
    } else {
      waitlistEl.classList.add("hidden");
    }

    // Registered (counted in "Registered") but not on any team and not on the
    // waiting list: they look registered to themselves yet are missing from the
    // bracket — usually an interrupted registration. Show them so they can be fixed.
    const ghostEl = $("tm-ghosts");
    const ghostIds = (tSnap.data().participantIds || []).filter((id) => !assignedIds.has(id) && !waitingList.includes(id));
    if (ghostIds.length > 0) {
      ghostEl.innerHTML = `<div class="msg error show" style="margin-bottom:0;">
        <strong>${ghostIds.length} registered player(s) are not on any team.</strong> They see themselves as registered but aren't in the bracket. Remove their registration so they can register again (or put them on a team below).
        ${ghostIds.map((id) => `<div style="display:flex; justify-content:space-between; align-items:center; gap:10px; margin-top:8px;">
          <span>${escapeHtml(nameById.get(id) || "Unknown player (" + id + ")")}</span>
          <button class="btn btn-ghost btn-sm" data-fix-ghost="${id}" type="button">Remove registration</button></div>`).join("")}
      </div>`;
      ghostEl.classList.remove("hidden");
      ghostEl.querySelectorAll("[data-fix-ghost]").forEach((b) => {
        b.addEventListener("click", async () => {
          b.disabled = true;
          try {
            await unregisterPlayer(tournamentId, b.dataset.fixGhost);
            loadTeamGrid(tournamentId);
          } catch (err) {
            console.error(err);
            showMsg(errEl, "Something went wrong removing that registration.");
            b.disabled = false;
          }
        });
      });
    } else {
      ghostEl.classList.add("hidden");
      ghostEl.innerHTML = "";
    }

    gridEl.innerHTML = html;

    setupAdminPickers(gridEl, availablePlayers, async (pp, player) => {
      const trigger = pp.querySelector("[data-pp-trigger]");
      trigger.disabled = true;
      try {
        const targetNo = parseInt(pp.dataset.assignTeam, 10);
        const others = teams.filter((tm) => tm.teamNumber !== targetNo && (tm.player1Id === player.id || tm.player2Id === player.id));
        const sameTeam = teams.find((tm) => tm.teamNumber === targetNo && (tm.player1Id === player.id || tm.player2Id === player.id));
        if (sameTeam) {
          showMsg(errEl, `${player.name || "That player"} is already on this team.`);
          trigger.disabled = false;
          return;
        }
        if (others.length) {
          const list = others.map((tm) => `Team ${tm.teamNumber}`).join(", ");
          const ok = window.confirm(`${player.name || "This player"} is already on ${list} in this tournament.\n\nPutting them on Team ${targetNo} too means they will play for two teams.\nOnly do this for a past or external tournament, never for a normal one.\n\nAdd them to Team ${targetNo} as well?`);
          if (!ok) { trigger.disabled = false; return; }
        }
        await assignToSlot(tournamentId, targetNo, pp.dataset.assignSlot, player.id, { allowSecondTeam: others.length > 0 });
        loadTeamGrid(tournamentId);
      } catch (err) {
        console.error(err);
        showMsg(errEl, "Something went wrong assigning that player.");
        trigger.disabled = false;
      }
    });

    gridEl.querySelectorAll("[data-remove-player]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        btn.disabled = true;
        try {
          const pid = btn.dataset.removePlayer;
          const onTeams = teams.filter((tm) => tm.player1Id === pid || tm.player2Id === pid);
          if (onTeams.length > 1 && btn.dataset.removeTeam) await removeFromTeam(tournamentId, btn.dataset.removeTeam, pid); // only this team
          else await unregisterPlayer(tournamentId, pid);
          loadTeamGrid(tournamentId);
        } catch (err) {
          console.error(err);
          showMsg(errEl, "Something went wrong removing that player.");
          btn.disabled = false;
        }
      });
    });

    gridEl.querySelectorAll("[data-set-group]").forEach((sel) => {
      sel.addEventListener("change", async () => {
        sel.disabled = true;
        try {
          await setTeamGroup(tournamentId, sel.dataset.setGroup, sel.value ? Number(sel.value) : null);
        } catch (err) {
          console.error(err);
        } finally {
          sel.disabled = false;
        }
      });
    });

    loadingEl.classList.add("hidden");
    gridEl.classList.remove("hidden");
  } catch (err) {
    console.error(err);
    loadingEl.textContent = "Couldn't load tournament data.";
  }
}

// =========================================================================
// ---------------- Coins system (fully manual — no automatic awards) ----------------
// Every award goes through one atomic batch write that: (1) increments the
// player's coinsBalance, (2) writes an audit-trail entry to coinTransactions,
// and (3) marks the tournament so the same player can never be double-awarded
// the same coin type again. This is the ONLY place coinsBalance ever changes.
// =========================================================================

const COIN_AMOUNTS = {
  participation: 10,
  advancement: 20,
  placement: { 1: 150, 2: 100, 3: 75 }
};

// ---------------- searchable player picker (Tournament Manager "+ Add player") ----------------
// Same look and behaviour as the partner picker in the player app: a search box and rank
// filter chips inside the dropdown. English-only here. (Kept in this file on purpose: the
// player app's copy lives in app.js and isn't shared.)
function ppNormSearch(s) {
  return String(s || "").toLowerCase()
    .replace(/[\u064B-\u0652\u0640]/g, "")
    .replace(/[أإآ]/g, "ا").replace(/ى/g, "ي").replace(/ة/g, "ه")
    .replace(/[\s\-_]/g, "");
}
let adminPpBound = false;
function closeAdminPp(pp) {
  pp.classList.remove("open");
  pp.querySelector(".pp-panel").classList.add("hidden");
}

function setupAdminPickers(container, candidates, onPick) {
  if (!adminPpBound) {
    document.addEventListener("click", (e) => {
      document.querySelectorAll(".pp.open").forEach((pp) => { if (!pp.contains(e.target)) closeAdminPp(pp); });
    });
    adminPpBound = true;
  }
  const cap = (f) => f.charAt(0).toUpperCase() + f.slice(1);
  const famOf = (p) => (isRanked(p) ? playerRankFamily(p) : null);
  const families = RANK_FAMILIES.filter((f) => candidates.some((p) => famOf(p) === f));
  const chipKeys = ["all", ...families, ...(candidates.some((p) => !famOf(p)) ? ["none"] : [])];
  const chipText = (k) => (k === "all" ? "All" : k === "none" ? "No rank" : cap(k));

  container.querySelectorAll("[data-pp]").forEach((pp) => {
    const trigger = pp.querySelector("[data-pp-trigger]");
    const panel = pp.querySelector(".pp-panel");
    const search = pp.querySelector(".pp-search");
    const chipsEl = pp.querySelector(".pp-chips");
    const listEl = pp.querySelector(".pp-list");
    let q = "";
    let rank = "all";

    function renderChips() {
      if (chipKeys.length < 3) { chipsEl.classList.add("hidden"); return; } // nothing worth filtering
      chipsEl.classList.remove("hidden");
      chipsEl.innerHTML = "";
      chipKeys.forEach((k) => {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "pp-chip" + (k === rank ? " active" : "");
        b.textContent = chipText(k);
        b.addEventListener("click", () => { rank = k; renderChips(); renderList(); });
        chipsEl.appendChild(b);
      });
    }

    function renderList() {
      const matches = candidates.filter((p) => {
        const f = famOf(p) || "none";
        if (rank !== "all" && f !== rank) return false;
        return !q || ppNormSearch(p.name).includes(q) || ppNormSearch(p.playerCode).includes(q);
      });
      listEl.innerHTML = "";
      if (matches.length === 0) {
        const empty = document.createElement("div");
        empty.className = "pp-empty";
        empty.textContent = "No matching players";
        listEl.appendChild(empty);
        return;
      }
      matches.forEach((p) => {
        const item = document.createElement("button");
        item.type = "button";
        item.className = "pp-item";
        const nameEl = document.createElement("span");
        nameEl.className = "pp-item-name";
        nameEl.textContent = `${p.name || "—"} (${p.playerCode || "—"})`;
        item.appendChild(nameEl);
        const f = famOf(p);
        const pill = document.createElement("span");
        pill.className = `badge-pill ${f || ""}`;
        pill.textContent = f ? `${tierLabel(tierFromPoints(p.ratingPoints))} · ${Math.round(p.ratingPoints)}` : "No rank";
        item.appendChild(pill);
        item.addEventListener("click", () => { closeAdminPp(pp); onPick(pp, p); });
        listEl.appendChild(item);
      });
    }

    trigger.addEventListener("click", () => {
      if (pp.classList.contains("open")) { closeAdminPp(pp); return; }
      document.querySelectorAll(".pp.open").forEach(closeAdminPp);
      pp.classList.add("open");
      panel.classList.remove("hidden");
      renderChips();
      renderList();
      search.focus();
    });
    search.addEventListener("input", () => { q = ppNormSearch(search.value); renderList(); });
  });
}

// ---------------- Groups image (for Instagram / WhatsApp) ----------------
// Draws the saved groups as a 1080x1350 picture in the Padel X look: each team with both
// players' names and their rank, and the rank mix of every group, so everybody can see who
// they will be playing against. Made in the browser (canvas) — nothing is uploaded anywhere.
const RANK_COLORS = { bronze: "#b98a5a", silver: "#b9c2c8", gold: "#e3b74e", diamond: "#7fd6f5", elite: "#b98cff" };

function groupsImageData(tournament, groupedTeams, playersById) {
  const famOf = (p) => (isRanked(p) ? playerRankFamily(p) : null);
  return {
    name: tournament.name || "",
    meta: [tournament.dateLabel, tournament.location].filter(Boolean).join("  ·  "),
    groups: groupedTeams.map((g) => g.map((tm) => ({
      teamNumber: tm.teamNumber,
      players: [tm.player1Id, tm.player2Id].map((id) => {
        const p = playersById.get(id);
        if (!p) return { name: "—", family: null, tier: "" };
        return { name: p.name || "—", family: famOf(p), tier: isRanked(p) ? tierLabel(tierFromPoints(p.ratingPoints)) : "No rank" };
      })
    })))
  };
}

function svgToImage(svg) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = reject;
    // browsers only draw an SVG picture that declares its namespace
    const withNs = svg.includes("xmlns=") ? svg : svg.replace("<svg ", '<svg xmlns="http://www.w3.org/2000/svg" ');
    img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(withNs);
  });
}

async function drawGroupsImage(canvas, data) {
  if (typeof document !== "undefined" && document.fonts && document.fonts.load) {
    await Promise.all(["900 40px Cairo", "700 24px Cairo", "600 24px Cairo", "700 22px 'Space Mono'"].map((f) => document.fonts.load(f).catch(() => null)));
  }
  // 3 groups keep the usual 1080x1350 picture; 2 groups are shorter, 4 groups taller
  const W = 1080, H = data.groups.length === 3 ? 1350 : 276 + data.groups.length * 334 + 72;
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext("2d");
  const LIME = "#c9f24c", TEXT = "#f5f3ea", SOFT = "rgba(245,243,234,0.58)", FAINT = "rgba(245,243,234,0.38)";
  const round = (x, y, w, h, r) => {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  };
  const fit = (text, maxW) => {
    if (ctx.measureText(text).width <= maxW) return text;
    let s = text;
    while (s.length > 1 && ctx.measureText(s + "…").width > maxW) s = s.slice(0, -1);
    return s.trimEnd() + "…";
  };
  const cap = (f) => f.charAt(0).toUpperCase() + f.slice(1);

  // background: black with a soft lime glow at the top and a faint court outline
  ctx.fillStyle = "#000";
  ctx.fillRect(0, 0, W, H);
  const glow = ctx.createRadialGradient(W / 2, -60, 40, W / 2, -60, 780);
  glow.addColorStop(0, "rgba(201,242,76,0.17)");
  glow.addColorStop(1, "rgba(201,242,76,0)");
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, W, H);
  ctx.strokeStyle = "rgba(245,243,234,0.07)";
  ctx.lineWidth = 2;
  round(22, 22, W - 44, H - 44, 38);
  ctx.stroke();

  // header
  ctx.direction = "ltr";
  ctx.textAlign = "left";
  ctx.font = "900 58px Cairo, sans-serif";
  ctx.fillStyle = TEXT;
  ctx.fillText("PADEL", 64, 114);
  const pw = ctx.measureText("PADEL").width;
  ctx.fillStyle = LIME;
  ctx.fillText("X", 64 + pw + 4, 114);
  ctx.textAlign = "right";
  ctx.font = "700 24px 'Space Mono', monospace";
  ctx.fillStyle = LIME;
  ctx.fillText("GROUP DRAW", W - 64, 100);
  ctx.textAlign = "left";
  let size = 52;
  ctx.font = `900 ${size}px Cairo, sans-serif`;
  while (size > 30 && ctx.measureText(data.name).width > W - 128) { size -= 2; ctx.font = `900 ${size}px Cairo, sans-serif`; }
  ctx.fillStyle = TEXT;
  ctx.fillText(data.name, 64, 196);
  if (data.meta) {
    ctx.font = "600 26px Cairo, sans-serif";
    ctx.fillStyle = SOFT;
    ctx.fillText(fit(data.meta, W - 128), 64, 238);
  }

  // rank emblems (small, flat) — reused from the app so the colours match everywhere
  const emblem = {};
  for (const f of RANK_FAMILIES) emblem[f] = await svgToImage(rankEmblemSvg(f, "", 26));

  // the three group cards
  const X = 48, CW = W - 96, CH = 316, GAP = 18, TOP = 276;
  for (let gi = 0; gi < data.groups.length; gi++) {
    const teams = data.groups[gi];
    const y = TOP + gi * (CH + GAP);
    ctx.fillStyle = "#141414";
    round(X, y, CW, CH, 28);
    ctx.fill();
    ctx.strokeStyle = "rgba(245,243,234,0.09)";
    ctx.lineWidth = 2;
    ctx.stroke();

    ctx.textAlign = "left";
    ctx.font = "700 26px 'Space Mono', monospace";
    ctx.fillStyle = LIME;
    ctx.fillText(`GROUP ${gi + 1}`, X + 30, y + 46);

    // rank mix of the group (players per rank), right-aligned in the header
    const counts = {};
    teams.forEach((tm) => tm.players.forEach((p) => { if (p.family) counts[p.family] = (counts[p.family] || 0) + 1; }));
    ctx.font = "600 20px Cairo, sans-serif";
    let rx = X + CW - 30;
    [...RANK_FAMILIES].reverse().forEach((f) => {
      if (!counts[f]) return;
      const label = `${counts[f]} ${cap(f)}`;
      const tw = ctx.measureText(label).width;
      ctx.textAlign = "right";
      ctx.fillStyle = RANK_COLORS[f];
      ctx.fillText(label, rx, y + 44);
      ctx.beginPath();
      ctx.arc(rx - tw - 14, y + 37, 6, 0, Math.PI * 2);
      ctx.fill();
      rx -= tw + 14 + 6 + 20;
    });

    // team rows
    const top = y + 70;
    const rowH = Math.min(60, (CH - 70 - 14) / Math.max(teams.length, 1));
    teams.forEach((tm, ti) => {
      const ry = top + ti * rowH;
      if (ti > 0) {
        ctx.strokeStyle = "rgba(245,243,234,0.07)";
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(X + 28, ry - 3);
        ctx.lineTo(X + CW - 28, ry - 3);
        ctx.stroke();
      }
      ctx.textAlign = "left";
      ctx.font = "700 20px 'Space Mono', monospace";
      ctx.fillStyle = FAINT;
      ctx.fillText(`T${tm.teamNumber}`, X + 30, ry + rowH / 2 + 7);
      tm.players.forEach((p, pi) => {
        const px = X + 100 + pi * 450;
        if (p.family) ctx.drawImage(emblem[p.family], px, ry + rowH / 2 - 15, 23, 26);
        const tx = px + 40;
        ctx.textAlign = "left";
        ctx.font = "700 26px Cairo, sans-serif";
        ctx.fillStyle = TEXT;
        ctx.fillText(fit(p.name, 340), tx, ry + rowH / 2 - 5);
        ctx.font = "600 18px Cairo, sans-serif";
        ctx.fillStyle = p.family ? RANK_COLORS[p.family] : FAINT;
        ctx.fillText(p.tier, tx, ry + rowH / 2 + 21);
      });
    });
  }

  // footer
  ctx.textAlign = "center";
  ctx.font = "700 24px 'Space Mono', monospace";
  ctx.fillStyle = SOFT;
  ctx.fillText("padelx.me", W / 2, H - 34);
  return canvas;
}

async function makeGroupsImage(tid) {
  const out = $("tm-image-out");
  out.innerHTML = '<span class="spinner"></span> Creating the image...';
  try {
    const [tSnap, teams] = await Promise.all([getDoc(doc(db, "tournaments", tid)), fetchTeams(tid)]);
    if (!tSnap.exists()) { out.innerHTML = ""; return; }
    const used = teams.filter((tm) => tm.player1Id || tm.player2Id);
    const gList = Array.from({ length: groupCountOf(tSnap.data().totalTeams) }, (_, i) => i + 1);
    const grouped = gList.map((g) => used.filter((tm) => tm.group === g).sort((a, b) => a.teamNumber - b.teamNumber));
    const noGroup = used.filter((tm) => !gList.includes(tm.group)).length;
    if (noGroup > 0 || grouped.some((g) => g.length === 0)) {
      out.innerHTML = `<div class="msg error show">Every team needs a group first (${noGroup} team(s) have none yet). Use Auto-balance groups, or the group menus in the grid below.</div>`;
      return;
    }
    const players = await fetchPlayersByIds([...new Set(used.flatMap((tm) => [tm.player1Id, tm.player2Id].filter(Boolean)))]);
    const data = groupsImageData(tSnap.data(), grouped, new Map(players.map((p) => [p.id, p])));
    const canvas = document.createElement("canvas");
    await drawGroupsImage(canvas, data);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
    const url = URL.createObjectURL(blob);
    const fileName = `padel-x-groups-${new Date().toISOString().slice(0, 10)}.png`;
    out.innerHTML = `<img src="${url}" alt="Groups" style="width:100%; max-width:440px; border-radius:14px; border:1px solid var(--border); display:block;">
      <div style="display:flex; gap:8px; flex-wrap:wrap; margin-top:10px;">
        <a class="btn btn-primary btn-sm" href="${url}" download="${fileName}">Download image</a>
        <button class="btn btn-ghost btn-sm" id="tm-image-share" type="button">Share…</button>
      </div>
      <div class="hint" style="margin-top:6px;">1080×1350 — made for an Instagram post, and fine to send on WhatsApp.</div>`;
    $("tm-image-share").addEventListener("click", async () => {
      const file = new File([blob], fileName, { type: "image/png" });
      if (navigator.share && navigator.canShare && navigator.canShare({ files: [file] })) {
        try { await navigator.share({ files: [file], title: "Padel X groups" }); } catch (e) { /* cancelled */ }
      } else {
        showMsg($("tm-error"), "Sharing isn't available in this browser — use Download image.");
      }
    });
  } catch (err) {
    console.error(err);
    out.innerHTML = '<div class="msg error show">Something went wrong creating the image. Try again.</div>';
  }
}

$("tm-image-btn").addEventListener("click", () => { const tid = $("tm-tournament").value; if (tid) makeGroupsImage(tid); });

// ---------------- Tournament Manager: auto-balance the groups ----------------
// Preview first (several options to cycle through); only "Apply" writes anything.
const bal = { tid: null, gc: 3, teams: [], names: new Map(), options: [], i: 0, playersById: new Map(), priority: "mix" };

async function runBalance() {
  const tid = $("tm-tournament").value;
  const out = $("tm-balance-out");
  if (!tid) return;
  out.innerHTML = '<span class="spinner"></span> Calculating...';
  try {
    const [teams, fixtures, tSnap] = await Promise.all([fetchTeams(tid), fetchFixtures(tid), getDoc(doc(db, "tournaments", tid))]);
    const gc = groupCountOf(tSnap.exists() ? tSnap.data().totalTeams : 12);
    if (fixtures.length > 0) {
      out.innerHTML = '<div class="msg error show">Matches were already generated for this tournament. Reset them in the Results tab first, then balance the groups again.</div>';
      return;
    }
    const used = teams.filter((tm) => tm.player1Id || tm.player2Id);
    const players = await fetchPlayersByIds([...new Set(used.flatMap((tm) => [tm.player1Id, tm.player2Id].filter(Boolean)))]);
    const playersById = new Map(players.map((p) => [p.id, p]));
    const res = balanceGroups(used, playersById, 6, "mix", gc);
    if (!res.ok) {
      out.innerHTML = `<div class="msg error show" style="white-space:pre-line;">Can't balance the groups yet:\n${res.errors.map(escapeHtml).join("\n")}</div>`;
      return;
    }
    Object.assign(bal, { tid, gc, teams: used, playersById, priority: "mix", names: new Map(players.map((p) => [p.id, p.name || "—"])), options: res.options, i: 0, bestGap: res.bestGap });
    renderBalance();
  } catch (err) {
    console.error(err);
    out.innerHTML = '<div class="msg error show">Something went wrong. Try again.</div>';
  }
}

function renderBalance() {
  const o = bal.options[bal.i];
  const teamLine = (tm) => `<div style="display:flex; justify-content:space-between; gap:8px; padding:5px 0; font-size:13px;">
    <span><span style="font-family:var(--font-mono); font-size:11px; color:var(--text-soft);">T${tm.teamNumber}</span> ${tm.players.map((id) => escapeHtml(bal.names.get(id) || "—")).join(" &amp; ")}</span>
    <span style="font-family:var(--font-mono); color:var(--text-soft);">${tm.strength}</span></div>`;
  const boxes = o.groups.map((g, gi) => `<div style="background:var(--panel); border:1px solid var(--border); border-radius:var(--radius-sm); padding:10px 14px; margin-bottom:8px;">
    <div style="display:flex; justify-content:space-between; font-weight:700; font-size:13.5px; margin-bottom:2px;"><span>Group ${gi + 1}</span><span style="font-family:var(--font-mono); color:var(--ball);">${o.totals[gi]}</span></div>
    ${g.map(teamLine).join("")}
    <div style="font-size:11px; color:var(--text-soft); margin-top:4px;">Players: ${RANK_FAMILIES.filter((f) => o.mixes[gi][f]).map((f) => `${o.mixes[gi][f]} ${f.charAt(0).toUpperCase() + f.slice(1)}`).join(" · ")}</div>
    <div style="font-size:11px; color:var(--text-soft); margin-top:2px;">Strongest vs weakest team in this group: ${o.spreads[gi]} pts</div></div>`).join("");
  $("tm-balance-out").innerHTML = `<div class="msg info show">
      <strong>Option ${bal.i + 1} of ${bal.options.length}</strong><br>
      ${bal.priority === "mix"
        ? "Priority: an <strong>even rank mix</strong> in every group (players counted by their own rank), then equal totals."
        : "Priority: <strong>equal total strength</strong>. The rank mix is shown under each group but not enforced."}<br>
      Gap between the strongest and weakest group: <strong>${o.gap}</strong> pts (the smallest possible in this mode is ${bal.bestGap}).
      <div style="display:flex; gap:6px; margin-top:8px;">
        <button class="btn btn-sm ${bal.priority === "mix" ? "btn-primary" : "btn-ghost"}" data-bal-mode="mix" type="button">Even rank mix first</button>
        <button class="btn btn-sm ${bal.priority === "total" ? "btn-primary" : "btn-ghost"}" data-bal-mode="total" type="button">Equal totals first</button>
      </div>
      Biggest difference between two teams of the same group: ${o.maxSpread} pts.
    </div>${boxes}
    <div style="display:flex; gap:8px; flex-wrap:wrap; margin-top:8px;">
      <button class="btn btn-primary btn-sm" data-bal-apply type="button">Apply these groups</button>
      ${bal.options.length > 1 ? '<button class="btn btn-ghost btn-sm" data-bal-next type="button">Try another</button>' : ""}
      <button class="btn btn-ghost btn-sm" data-bal-cancel type="button">Cancel</button>
    </div>`;
}

$("tm-balance-btn").addEventListener("click", runBalance);
$("tm-balance-out").addEventListener("click", async (e) => {
  const modeBtn = e.target.closest("[data-bal-mode]");
  if (modeBtn) {
    if (modeBtn.dataset.balMode === bal.priority) return;
    const res = balanceGroups(bal.teams, bal.playersById, 6, modeBtn.dataset.balMode, bal.gc);
    if (!res.ok) return;
    Object.assign(bal, { priority: modeBtn.dataset.balMode, options: res.options, i: 0, bestGap: res.bestGap });
    renderBalance();
    return;
  }
  if (e.target.closest("[data-bal-next]")) { bal.i = (bal.i + 1) % bal.options.length; renderBalance(); return; }
  if (e.target.closest("[data-bal-cancel]")) { $("tm-balance-out").innerHTML = ""; return; }
  const apply = e.target.closest("[data-bal-apply]");
  if (!apply) return;
  if (bal.teams.some((tm) => tm.group) && !confirm("This replaces the groups that are already set for these teams. Continue?")) return;
  apply.disabled = true;
  try {
    const o = bal.options[bal.i];
    const assignments = o.groups.flatMap((g, gi) => g.map((tm) => ({ teamId: tm.teamId, group: gi + 1 })));
    await setTeamGroups(bal.tid, assignments);
    $("tm-balance-out").innerHTML = '<div class="msg success show">Groups saved. The image below is ready to post; check the groups in the grid, then go to the Results tab to generate the matches.</div>';
    loadTeamGrid(bal.tid);
    makeGroupsImage(bal.tid);
  } catch (err) {
    console.error(err);
    $("tm-balance-out").innerHTML = '<div class="msg error show">Something went wrong, so nothing was changed. Try again.</div>';
  }
});
$("tm-tournament").addEventListener("change", () => { $("tm-balance-out").innerHTML = ""; $("tm-image-out").innerHTML = ""; });

// =========================================================================
// ---------------- Tournament rules (the page players read in the app) ----------------
// Stored as ONE document, config/tournamentRules: { sections: [{ id, title, rules: [{ id, title, body,
// createdAt, updatedAt }] }] } (times are plain milliseconds). Players only ever read it.
// Rules are written in Arabic. Numbering runs through the whole page (1, 2, 3 ...) so a rule can be
// quoted as "rule 12" — the same numbers the players see.
// =========================================================================
const RULES_REF = doc(db, "config", "tournamentRules");
const RULES_LINK = "padelx.me/#rules";
const RULES_PATH = "(البطولات ← قواعد البطولات)";
const rulesAdmin = { sections: [], editing: null };
const rulesNewId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

async function initRulesTab() {
  $("rules-loading").classList.remove("hidden");
  $("rules-editor").classList.add("hidden");
  try {
    const snap = await getDoc(RULES_REF);
    const d = snap.exists() ? snap.data() : {};
    rulesAdmin.sections = Array.isArray(d.sections) ? d.sections : [];
    rulesAdmin.sections.forEach((s) => { if (!Array.isArray(s.rules)) s.rules = []; });
    renderRulesAdmin();
    $("rules-loading").classList.add("hidden");
    $("rules-editor").classList.remove("hidden");
  } catch (err) {
    console.error(err);
    $("rules-loading").textContent = "Couldn't load the rules.";
  }
}

async function rulesCommit(okMsg) {
  hideMsg($("rules-error"));
  hideMsg($("rules-success"));
  try {
    await setDoc(RULES_REF, { sections: rulesAdmin.sections, updatedAt: serverTimestamp() });
    renderRulesAdmin();
    if (okMsg) showMsg($("rules-success"), okMsg);
    return true;
  } catch (err) {
    console.error(err);
    showMsg($("rules-error"), "Something went wrong saving, so nothing was changed. Try again.");
    await initRulesTab(); // go back to what is really saved
    return false;
  }
}

function rulesNumbering() {
  const nums = new Map();
  let n = 0;
  rulesAdmin.sections.forEach((s) => (s.rules || []).forEach((r) => nums.set(r.id, ++n)));
  return nums;
}

function renderRulesAdmin() {
  const nums = rulesNumbering();
  const secs = rulesAdmin.sections;
  $("rules-empty").classList.toggle("hidden", secs.length > 0);
  $("rules-list").innerHTML = secs.map((s, si) => `
    <div style="background:var(--panel); border:1px solid var(--border); border-radius:var(--radius-sm); padding:10px 14px; margin-bottom:12px;">
      <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; margin-bottom:4px;">
        <strong dir="rtl" style="font-size:14px;">${escapeHtml(s.title || "—")}</strong>
        <span style="white-space:nowrap;">
          <button class="link-btn" data-sec-rename="${s.id}" type="button" style="font-size:12px;">Rename</button>
          <button class="link-btn" data-sec-up="${s.id}" type="button" ${si === 0 ? "disabled" : ""} style="font-size:12px;">↑</button>
          <button class="link-btn" data-sec-down="${s.id}" type="button" ${si === secs.length - 1 ? "disabled" : ""} style="font-size:12px;">↓</button>
          <button class="link-btn" data-sec-del="${s.id}" type="button" style="font-size:12px; color:var(--danger);">Delete</button>
        </span>
      </div>
      ${(s.rules || []).length === 0 ? '<div class="hint">No rules in this section yet.</div>' : (s.rules || []).map((r, ri) => `
        <div style="display:flex; gap:10px; align-items:flex-start; padding:9px 0; border-top:1px solid var(--border);">
          <input type="checkbox" data-pick="${r.id}" style="width:auto; margin-top:5px;">
          <span style="font-family:var(--font-mono); font-size:12px; color:var(--text-soft); min-width:22px; padding-top:2px;">${nums.get(r.id)}</span>
          <div style="flex:1; min-width:0;">
            <div dir="rtl" style="font-size:13.5px; line-height:1.7;">${escapeHtml(r.title || "—")}${r.body ? ' <span style="color:var(--text-soft); font-size:11px;">· details</span>' : ""}</div>
            <div style="margin-top:4px;">
              <button class="link-btn" data-rule-wa="${s.id}|${r.id}" type="button" style="font-size:12px;">WhatsApp</button>
              <button class="link-btn" data-rule-edit="${s.id}|${r.id}" type="button" style="font-size:12px;">Edit</button>
              <button class="link-btn" data-rule-up="${s.id}|${r.id}" type="button" ${ri === 0 ? "disabled" : ""} style="font-size:12px;">↑</button>
              <button class="link-btn" data-rule-down="${s.id}|${r.id}" type="button" ${ri === (s.rules || []).length - 1 ? "disabled" : ""} style="font-size:12px;">↓</button>
              <button class="link-btn" data-rule-del="${s.id}|${r.id}" type="button" style="font-size:12px; color:var(--danger);">Delete</button>
            </div>
          </div>
        </div>`).join("")}
    </div>`).join("");

  const sel = $("rules-f-section");
  const keep = sel.value;
  sel.innerHTML = secs.length
    ? secs.map((s) => `<option value="${s.id}">${escapeHtml(s.title || "—")}</option>`).join("")
    : '<option value="">Add a section first</option>';
  if (keep && secs.some((s) => s.id === keep)) sel.value = keep;
  $("rules-f-btn").disabled = secs.length === 0;
}

function rulesResetForm() {
  rulesAdmin.editing = null;
  $("rules-form").reset();
  $("rules-form-title").textContent = "Add a rule";
  $("rules-f-btn").textContent = "Add rule";
  $("rules-f-cancel").classList.add("hidden");
  $("rules-f-real-wrap").style.display = "none";
}

const rulesFind = (ref) => {
  const [secId, ruleId] = ref.split("|");
  const sec = rulesAdmin.sections.find((s) => s.id === secId);
  const rule = sec && (sec.rules || []).find((r) => r.id === ruleId);
  return { sec, rule };
};
const rulesMove = (arr, i, d) => { const j = i + d; if (j < 0 || j >= arr.length) return false; [arr[i], arr[j]] = [arr[j], arr[i]]; return true; };

function rulesCopy(text, okMsg) {
  hideMsg($("rules-error"));
  navigator.clipboard.writeText(text)
    .then(() => showMsg($("rules-success"), okMsg))
    .catch(() => showMsg($("rules-error"), "Couldn't copy. Try again."));
}

$("rules-section-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const title = $("rules-section-name").value.trim();
  if (!title) return;
  rulesAdmin.sections.push({ id: rulesNewId(), title, rules: [] });
  if (await rulesCommit("Section added.")) $("rules-section-name").value = "";
});

$("rules-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const title = $("rules-f-title").value.trim();
  const body = $("rules-f-body").value.trim();
  if (!title) return;
  const now = Date.now();
  if (rulesAdmin.editing) {
    const { rule } = rulesFind(`${rulesAdmin.editing.secId}|${rulesAdmin.editing.ruleId}`);
    if (!rule) { rulesResetForm(); return; }
    rule.title = title;
    rule.body = body;
    if ($("rules-f-real").checked) rule.updatedAt = now;
    rulesResetForm();
    await rulesCommit("Rule updated.");
    return;
  }
  const sec = rulesAdmin.sections.find((s) => s.id === $("rules-f-section").value);
  if (!sec) return;
  sec.rules.push({ id: rulesNewId(), title, body, createdAt: now, updatedAt: now });
  if (await rulesCommit("Rule added. Players see it as New.")) { $("rules-f-title").value = ""; $("rules-f-body").value = ""; }
});

$("rules-f-cancel").addEventListener("click", rulesResetForm);

$("rules-list").addEventListener("click", async (e) => {
  const t = e.target;
  let el;
  if ((el = t.closest("[data-sec-rename]"))) {
    const s = rulesAdmin.sections.find((x) => x.id === el.dataset.secRename);
    const name = s && prompt("Section name (Arabic):", s.title || "");
    if (name && name.trim()) { s.title = name.trim(); await rulesCommit("Section renamed."); }
  } else if ((el = t.closest("[data-sec-up]"))) {
    const i = rulesAdmin.sections.findIndex((x) => x.id === el.dataset.secUp);
    if (rulesMove(rulesAdmin.sections, i, -1)) await rulesCommit();
  } else if ((el = t.closest("[data-sec-down]"))) {
    const i = rulesAdmin.sections.findIndex((x) => x.id === el.dataset.secDown);
    if (rulesMove(rulesAdmin.sections, i, 1)) await rulesCommit();
  } else if ((el = t.closest("[data-sec-del]"))) {
    const i = rulesAdmin.sections.findIndex((x) => x.id === el.dataset.secDel);
    const s = rulesAdmin.sections[i];
    if (s && confirm(`Delete the section "${s.title}"${(s.rules || []).length ? ` and its ${s.rules.length} rule(s)` : ""}? This can't be undone.`)) {
      rulesAdmin.sections.splice(i, 1);
      if (rulesAdmin.editing && rulesAdmin.editing.secId === s.id) rulesResetForm();
      await rulesCommit("Section deleted.");
    }
  } else if ((el = t.closest("[data-rule-edit]"))) {
    const { sec, rule } = rulesFind(el.dataset.ruleEdit);
    if (!rule) return;
    rulesAdmin.editing = { secId: sec.id, ruleId: rule.id };
    $("rules-f-section").value = sec.id;
    $("rules-f-title").value = rule.title || "";
    $("rules-f-body").value = rule.body || "";
    $("rules-f-real").checked = true;
    $("rules-form-title").textContent = "Edit rule";
    $("rules-f-btn").textContent = "Save changes";
    $("rules-f-cancel").classList.remove("hidden");
    $("rules-f-real-wrap").style.display = "flex";
    $("rules-form").scrollIntoView({ behavior: "smooth", block: "center" });
  } else if ((el = t.closest("[data-rule-up]")) || (el = t.closest("[data-rule-down]"))) {
    const up = el.hasAttribute("data-rule-up");
    const { sec, rule } = rulesFind(up ? el.dataset.ruleUp : el.dataset.ruleDown);
    if (rule && rulesMove(sec.rules, sec.rules.indexOf(rule), up ? -1 : 1)) await rulesCommit();
  } else if ((el = t.closest("[data-rule-del]"))) {
    const { sec, rule } = rulesFind(el.dataset.ruleDel);
    if (rule && confirm(`Delete this rule?\n\n${rule.title}\n\nThis can't be undone.`)) {
      sec.rules.splice(sec.rules.indexOf(rule), 1);
      if (rulesAdmin.editing && rulesAdmin.editing.ruleId === rule.id) rulesResetForm();
      await rulesCommit("Rule deleted.");
    }
  } else if ((el = t.closest("[data-rule-wa]"))) {
    const { rule } = rulesFind(el.dataset.ruleWa);
    if (!rule) return;
    const body = (rule.body || "").trim();
    const short = body.length > 220 ? body.slice(0, 220).trim() + "…" : body;
    rulesCopy(`📢 تحديث في قواعد بطولات Padel X\n\n${rule.title}${short ? `\n${short}` : ""}\n\nالقواعد كاملة في التطبيق:\n${RULES_LINK}\n${RULES_PATH}`, "WhatsApp message copied ✓");
  }
});

$("rules-copy-pin").addEventListener("click", () => {
  rulesCopy(`📌 قواعد بطولات Padel X\n\nكل قواعد البطولات في مكان واحد، وبتتحدّث أول بأول:\n${RULES_LINK}\n${RULES_PATH}`, "Pinned message copied ✓");
});

$("rules-copy-picked").addEventListener("click", () => {
  const picked = new Set(Array.from($("rules-list").querySelectorAll("[data-pick]:checked")).map((c) => c.dataset.pick));
  if (picked.size === 0) { hideMsg($("rules-success")); showMsg($("rules-error"), "Tick at least one rule in the list first."); return; }
  const nums = rulesNumbering();
  const lines = [];
  rulesAdmin.sections.forEach((s) => (s.rules || []).forEach((r) => { if (picked.has(r.id)) lines.push(`${nums.get(r.id)}) ${r.title}`); }));
  rulesCopy(`📌 قواعد مهمة قبل البطولة\n\n${lines.join("\n\n")}\n\nكل القواعد في التطبيق:\n${RULES_LINK}\n${RULES_PATH}`, "Message copied ✓");
});

async function loadCoinTournamentSelect(selectId) {
  const snap = await getDocs(query(collection(db, "tournaments"), orderBy("createdAt", "desc")));
  const select = $(selectId);
  select.innerHTML = "";
  if (snap.empty) {
    select.innerHTML = '<option value="">Add a tournament first</option>';
    return [];
  }
  const tournaments = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
  tournaments.forEach((t) => {
    const opt = document.createElement("option");
    opt.value = t.id;
    opt.textContent = `${t.name || "Untitled"} (${t.status || "upcoming"})`;
    select.appendChild(opt);
  });
  return tournaments;
}

async function fetchPlayersByIds(ids) {
  const docs = await Promise.all(ids.map((id) => getDoc(doc(db, "players", id))));
  return docs.filter((d) => d.exists()).map((d) => ({ id: d.id, ...d.data() }));
}

function coinPlayerRowHtml(p, awarded) {
  return `
    <label style="display:flex; align-items:center; gap:10px; padding:9px 0; border-bottom:1px solid var(--border); font-size:13.5px; ${awarded ? "opacity:.5;" : ""}">
      <input type="checkbox" value="${p.id}" ${awarded ? "disabled" : ""} style="width:auto;">
      <span style="flex:1;">${escapeHtml(p.name || "—")} <span style="color:var(--text-soft); font-family:var(--font-mono); font-size:11px;">${escapeHtml(p.playerCode || "")}</span></span>
      ${awarded ? '<span class="badge-pill gold">✓ Awarded</span>' : ""}
    </label>
  `;
}

// ---------------- 1. Participation (+10) ----------------

async function initCoinParticipationTab() {
  const tournaments = await loadCoinTournamentSelect("coin-p-tournament");
  if (tournaments.length > 0) loadCoinParticipationList(tournaments[0].id);
}

$("coin-p-tournament").addEventListener("change", (e) => {
  if (e.target.value) loadCoinParticipationList(e.target.value);
});

async function loadCoinParticipationList(tournamentId) {
  const loadingEl = $("coin-p-loading");
  const wrapEl = $("coin-p-list-wrap");
  loadingEl.classList.remove("hidden");
  wrapEl.classList.add("hidden");
  hideMsg($("coin-p-error"));
  hideMsg($("coin-p-success"));
  $("coin-p-summary").classList.add("hidden");

  try {
    const tSnap = await getDoc(doc(db, "tournaments", tournamentId));
    if (!tSnap.exists()) return;
    const t = tSnap.data();
    const alreadyAwarded = new Set((t.coinsAwarded && t.coinsAwarded.participation) || []);
    const players = await fetchPlayersByIds(t.participantIds || []);
    players.sort((a, b) => (a.name || "").localeCompare(b.name || ""));

    $("coin-p-list").innerHTML = players.map((p) => coinPlayerRowHtml(p, alreadyAwarded.has(p.id))).join("")
      || '<div class="hint">No registered players in this tournament yet.</div>';

    loadingEl.classList.add("hidden");
    wrapEl.classList.remove("hidden");
  } catch (err) {
    console.error(err);
    loadingEl.textContent = "Couldn't load the participant list.";
  }
}

$("coin-p-select-all-btn").addEventListener("click", () => {
  $("coin-p-list").querySelectorAll('input[type="checkbox"]:not([disabled])').forEach((cb) => { cb.checked = true; });
});

// the amount is typed by the admin now (default 10); the button text follows it
function participationAmount() {
  const n = parseInt($("coin-p-amount").value, 10);
  return Number.isInteger(n) && n >= 1 && n <= 100000 ? n : null;
}
$("coin-p-amount").addEventListener("input", () => {
  const n = participationAmount();
  $("coin-p-btn").textContent = n ? `Award ${n} coins to selected players` : "Award coins to selected players";
});

$("coin-p-btn").addEventListener("click", () => {
  const amount = participationAmount();
  if (!amount) {
    hideMsg($("coin-p-success"));
    showMsg($("coin-p-error"), "Enter a number of coins per player between 1 and 100000.");
    return;
  }
  awardTournamentCoins({
  tournamentId: $("coin-p-tournament").value,
  listElId: "coin-p-list",
  errorElId: "coin-p-error",
  successElId: "coin-p-success",
  summaryElId: "coin-p-summary",
  type: "participation",
  amount,
  note: "Tournament participation",
  reload: () => loadCoinParticipationList($("coin-p-tournament").value)
  });
});

// ---------------- 2. Group-stage advancement (+20) ----------------

async function initCoinAdvancementTab() {
  const tournaments = await loadCoinTournamentSelect("coin-a-tournament");
  if (tournaments.length > 0) loadCoinAdvancementList(tournaments[0].id);
}

$("coin-a-tournament").addEventListener("change", (e) => {
  if (e.target.value) loadCoinAdvancementList(e.target.value);
});

async function loadCoinAdvancementList(tournamentId) {
  const loadingEl = $("coin-a-loading");
  const wrapEl = $("coin-a-list-wrap");
  loadingEl.classList.remove("hidden");
  wrapEl.classList.add("hidden");
  hideMsg($("coin-a-error"));
  hideMsg($("coin-a-success"));
  $("coin-a-summary").classList.add("hidden");

  try {
    const tSnap = await getDoc(doc(db, "tournaments", tournamentId));
    if (!tSnap.exists()) return;
    const t = tSnap.data();
    const alreadyAwarded = new Set((t.coinsAwarded && t.coinsAwarded.advancement) || []);
    const players = await fetchPlayersByIds(t.participantIds || []);
    players.sort((a, b) => (a.name || "").localeCompare(b.name || ""));

    $("coin-a-list").innerHTML = players.map((p) => coinPlayerRowHtml(p, alreadyAwarded.has(p.id))).join("")
      || '<div class="hint">No registered players in this tournament yet.</div>';

    loadingEl.classList.add("hidden");
    wrapEl.classList.remove("hidden");
  } catch (err) {
    console.error(err);
    loadingEl.textContent = "Couldn't load the participant list.";
  }
}

$("coin-a-select-all-btn").addEventListener("click", () => {
  $("coin-a-list").querySelectorAll('input[type="checkbox"]:not([disabled])').forEach((cb) => { cb.checked = true; });
});

$("coin-a-btn").addEventListener("click", () => awardTournamentCoins({
  tournamentId: $("coin-a-tournament").value,
  listElId: "coin-a-list",
  errorElId: "coin-a-error",
  successElId: "coin-a-success",
  summaryElId: "coin-a-summary",
  type: "advancement",
  amount: COIN_AMOUNTS.advancement,
  note: "Group-stage advancement",
  reload: () => loadCoinAdvancementList($("coin-a-tournament").value)
}));

// Shared awarding routine for participation/advancement — a flat amount to a
// set of individually-selected players, in one atomic batch write.
async function awardTournamentCoins({ tournamentId, listElId, errorElId, successElId, summaryElId, type, amount, note, reload }) {
  const errEl = $(errorElId);
  const okEl = $(successElId);
  hideMsg(errEl);
  hideMsg(okEl);

  if (!tournamentId) {
    showMsg(errEl, "Pick a tournament first.");
    return;
  }

  const checked = Array.from($(listElId).querySelectorAll('input[type="checkbox"]:checked:not([disabled])')).map((cb) => cb.value);
  if (checked.length === 0) {
    showMsg(errEl, "Select at least one player.");
    return;
  }

  const confirmed = confirm(`Award ${amount} coins each to ${checked.length} player(s)? This can't be undone from here.`);
  if (!confirmed) return;

  try {
    const players = await fetchPlayersByIds(checked);
    const batch = writeBatch(db);

    players.forEach((p) => {
      batch.update(doc(db, "players", p.id), { coinsBalance: increment(amount) });
      const txRef = doc(collection(db, "coinTransactions"));
      batch.set(txRef, {
        playerId: p.id,
        amount,
        type,
        tournamentId,
        note,
        balanceAfter: (p.coinsBalance ?? 0) + amount,
        createdAt: serverTimestamp()
      });
    });

    batch.update(doc(db, "tournaments", tournamentId), {
      [`coinsAwarded.${type}`]: arrayUnion(...checked)
    });

    await batch.commit();

    const summaryEl = $(summaryElId);
    summaryEl.innerHTML = players.map((p) => `
      <div style="display:flex; justify-content:space-between; padding:8px 0; border-bottom:1px solid var(--border); font-size:13px;">
        <span>${escapeHtml(p.name || "—")}</span>
        <span style="color:var(--live); font-family:var(--font-mono); font-weight:700;">+${amount} → ${(p.coinsBalance ?? 0) + amount}</span>
      </div>
    `).join("");
    summaryEl.classList.remove("hidden");

    showMsg(okEl, `${amount} coins awarded to ${players.length} player(s).`);
    reload();
  } catch (err) {
    console.error(err);
    showMsg(errEl, "Something went wrong awarding coins. No coins were given — try again.");
  }
}

// ---------------- 3. Final placement (150 / 100 / 75) ----------------

async function initCoinPlacementTab() {
  const tournaments = await loadCoinTournamentSelect("coin-pl-tournament");
  if (tournaments.length > 0) loadCoinPlacementList(tournaments[0].id);
}

$("coin-pl-tournament").addEventListener("change", (e) => {
  if (e.target.value) loadCoinPlacementList(e.target.value);
});

async function loadCoinPlacementList(tournamentId) {
  const loadingEl = $("coin-pl-loading");
  const listEl = $("coin-pl-list");
  const btn = $("coin-pl-btn");
  loadingEl.classList.remove("hidden");
  listEl.classList.add("hidden");
  btn.classList.add("hidden");
  hideMsg($("coin-pl-error"));
  hideMsg($("coin-pl-success"));
  $("coin-pl-summary").classList.add("hidden");

  try {
    const [tSnap, teams] = await Promise.all([
      getDoc(doc(db, "tournaments", tournamentId)),
      fetchTeams(tournamentId)
    ]);
    if (!tSnap.exists()) return;
    const t = tSnap.data();
    const alreadyAwarded = new Set((t.coinsAwarded && t.coinsAwarded.placement) || []);

    const fullTeams = teams.filter((tm) => tm.player1Id && tm.player2Id);
    const players = await fetchPlayersByIds(fullTeams.flatMap((tm) => [tm.player1Id, tm.player2Id]));
    const playerById = new Map(players.map((p) => [p.id, p]));

    if (fullTeams.length === 0) {
      listEl.innerHTML = '<div class="hint">No complete teams (both players assigned) in this tournament yet.</div>';
    } else {
      listEl.innerHTML = fullTeams.map((tm) => {
        const p1 = playerById.get(tm.player1Id);
        const p2 = playerById.get(tm.player2Id);
        const awarded = alreadyAwarded.has(tm.player1Id) && alreadyAwarded.has(tm.player2Id);
        return `
          <div style="background:var(--panel); border:1px solid var(--border); border-radius:var(--radius-sm); padding:12px 14px; display:flex; justify-content:space-between; align-items:center; gap:10px;">
            <div>
              <div style="font-family:var(--font-mono); font-size:11.5px; color:var(--text-soft); margin-bottom:2px;">Team ${tm.teamNumber}</div>
              <div style="font-size:13.5px;">${escapeHtml(p1?.name || "—")} &amp; ${escapeHtml(p2?.name || "—")}</div>
            </div>
            ${awarded
              ? '<span class="badge-pill gold">✓ Awarded</span>'
              : `<select class="team-slot-group-select" data-team-position data-p1="${tm.player1Id}" data-p2="${tm.player2Id}" style="width:130px;">
                  <option value="">No placement</option>
                  <option value="1">🥇 1st (150)</option>
                  <option value="2">🥈 2nd (100)</option>
                  <option value="3">🥉 3rd (75)</option>
                </select>`
            }
          </div>
        `;
      }).join("");
    }

    loadingEl.classList.add("hidden");
    listEl.classList.remove("hidden");
    btn.classList.remove("hidden");
  } catch (err) {
    console.error(err);
    loadingEl.textContent = "Couldn't load the teams.";
  }
}

$("coin-pl-btn").addEventListener("click", async () => {
  const tournamentId = $("coin-pl-tournament").value;
  const errEl = $("coin-pl-error");
  const okEl = $("coin-pl-success");
  hideMsg(errEl);
  hideMsg(okEl);

  const selects = Array.from($("coin-pl-list").querySelectorAll("[data-team-position]")).filter((sel) => sel.value);
  if (selects.length === 0) {
    showMsg(errEl, "Pick a placement for at least one team.");
    return;
  }

  const lines = selects.map((sel) => {
    const pos = Number(sel.value);
    const label = pos === 1 ? "1st" : pos === 2 ? "2nd" : "3rd";
    return `${label} place — ${COIN_AMOUNTS.placement[pos]} coins each`;
  });
  const confirmed = confirm(`Award placement coins for ${selects.length} team(s)?\n\n${lines.join("\n")}\n\nThis can't be undone from here.`);
  if (!confirmed) return;

  try {
    const allIds = [];
    selects.forEach((sel) => { allIds.push(sel.dataset.p1, sel.dataset.p2); });
    const players = await fetchPlayersByIds(allIds);
    const playerById = new Map(players.map((p) => [p.id, p]));

    const batch = writeBatch(db);
    const summaryRows = [];
    const awardedIds = [];

    selects.forEach((sel) => {
      const pos = Number(sel.value);
      const amount = COIN_AMOUNTS.placement[pos];
      const label = pos === 1 ? "1st place" : pos === 2 ? "2nd place" : "3rd place";
      [sel.dataset.p1, sel.dataset.p2].forEach((pid) => {
        const p = playerById.get(pid);
        if (!p) return;
        const newBalance = (p.coinsBalance ?? 0) + amount;
        batch.update(doc(db, "players", pid), { coinsBalance: increment(amount) });
        const txRef = doc(collection(db, "coinTransactions"));
        batch.set(txRef, {
          playerId: pid,
          amount,
          type: "placement",
          position: pos,
          tournamentId,
          note: label,
          balanceAfter: newBalance,
          createdAt: serverTimestamp()
        });
        summaryRows.push({ name: p.name || "—", amount, newBalance });
        awardedIds.push(pid);
      });
    });

    batch.update(doc(db, "tournaments", tournamentId), {
      "coinsAwarded.placement": arrayUnion(...awardedIds)
    });

    await batch.commit();

    const summaryEl = $("coin-pl-summary");
    summaryEl.innerHTML = summaryRows.map((r) => `
      <div style="display:flex; justify-content:space-between; padding:8px 0; border-bottom:1px solid var(--border); font-size:13px;">
        <span>${escapeHtml(r.name)}</span>
        <span style="color:var(--live); font-family:var(--font-mono); font-weight:700;">+${r.amount} → ${r.newBalance}</span>
      </div>
    `).join("");
    summaryEl.classList.remove("hidden");

    showMsg(okEl, `Placement coins awarded for ${selects.length} team(s).`);
    loadCoinPlacementList(tournamentId);
  } catch (err) {
    console.error(err);
    showMsg(errEl, "Something went wrong awarding placement coins. No coins were given — try again.");
  }
});

// ---------------- 4. Player coin log (audit trail) ----------------

async function initCoinLogTab() {
  try {
    const snap = await getDocs(query(collection(db, "players"), orderBy("name")));
    // the same player list feeds the coin log and the manual-coins form
    ["coin-log-player", "coin-m-player", "coin-m-to"].forEach((selId) => {
      const select = $(selId);
      const previousValue = select.value;
      select.innerHTML = '<option value="">Select a player</option>';
      snap.forEach((d) => {
        const p = d.data();
        const opt = document.createElement("option");
        opt.value = d.id;
        opt.textContent = `${p.name || "—"} (${p.playerCode || "—"})`;
        select.appendChild(opt);
      });
      if (previousValue && snap.docs.some((d) => d.id === previousValue)) select.value = previousValue;
    });
  } catch (err) {
    console.error(err);
  }
}

$("coin-log-player").addEventListener("change", (e) => {
  if (e.target.value) loadCoinLog(e.target.value);
  else $("coin-log-body").classList.add("hidden");
});

async function loadCoinLog(playerId) {
  const loadingEl = $("coin-log-loading");
  const bodyEl = $("coin-log-body");
  loadingEl.classList.remove("hidden");
  bodyEl.classList.add("hidden");

  try {
    const [pSnap, txSnap] = await Promise.all([
      getDoc(doc(db, "players", playerId)),
      getDocs(query(collection(db, "coinTransactions"), where("playerId", "==", playerId)))
    ]);
    if (!pSnap.exists()) return;
    const p = pSnap.data();

    $("coin-log-balance").textContent = `${Math.round(p.coinsBalance ?? 0)} coins — current balance for ${p.name || "—"}`;

    // Sorted client-side (not via Firestore orderBy) to avoid requiring a
    // composite index for a simple single-player equality + date query.
    const transactions = txSnap.docs
      .map((d) => d.data())
      .sort((a, b) => {
        const at = a.createdAt?.toDate ? a.createdAt.toDate().getTime() : 0;
        const bt = b.createdAt?.toDate ? b.createdAt.toDate().getTime() : 0;
        return bt - at;
      });

    const listEl = $("coin-log-list");
    const emptyEl = $("coin-log-empty");
    if (transactions.length === 0) {
      listEl.innerHTML = "";
      emptyEl.classList.remove("hidden");
    } else {
      emptyEl.classList.add("hidden");
      listEl.innerHTML = transactions.map((tx) => {
        const date = tx.createdAt?.toDate
          ? tx.createdAt.toDate().toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" })
          : "—";
        const sign = tx.amount >= 0 ? "+" : "";
        const color = tx.amount >= 0 ? "var(--live)" : "var(--danger)";
        return `
          <div style="display:flex; justify-content:space-between; align-items:center; padding:10px 0; border-bottom:1px solid var(--border); font-size:13px;">
            <div>
              <div>${escapeHtml(coinManualLabel(tx) || tx.note || tx.type || "—")}</div>
              <div style="font-size:11px; color:var(--text-soft); margin-top:2px;">${date}</div>
            </div>
            <span style="color:${color}; font-family:var(--font-mono); font-weight:700;">${sign}${tx.amount} → ${tx.balanceAfter ?? "—"}</span>
          </div>
        `;
      }).join("");
    }

    loadingEl.classList.add("hidden");
    bodyEl.classList.remove("hidden");
  } catch (err) {
    console.error(err);
    loadingEl.textContent = "Couldn't load the coin log.";
  }
}


// ---------------- 4. Add / deduct / transfer coins ----------------
// Readable one-line description of a manual / transfer transaction (admin side).
function coinManualLabel(x) {
  const reason = x.note ? `: ${x.note}` : "";
  if (x.type === "transfer") return (x.amount < 0 ? `Transfer to ${x.counterpartyName || "—"}` : `Transfer from ${x.counterpartyName || "—"}`) + reason;
  if (x.type === "manual") return (x.amount < 0 ? "Deducted by admin" : "Added by admin") + reason;
  if (x.type === "refund") return `Refund: ${x.itemName || x.note || "order"}${(x.quantity ?? 1) > 1 ? " ×" + x.quantity : ""}`;
  return null;
}

function syncManualCoinsForm() {
  const action = $("coin-m-action").value;
  $("coin-m-to-field").classList.toggle("hidden", action !== "transfer");
  $("coin-m-to").required = action === "transfer";
  $("coin-m-player-label").textContent = action === "transfer" ? "From player" : "Player";
  $("coin-m-btn").textContent = action === "add" ? "Add coins" : action === "deduct" ? "Deduct coins" : "Transfer coins";
}
$("coin-m-action").addEventListener("change", syncManualCoinsForm);

$("coin-manual-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const errEl = $("coin-m-error");
  const okEl = $("coin-m-success");
  hideMsg(errEl);
  hideMsg(okEl);

  const action = $("coin-m-action").value;
  const playerId = $("coin-m-player").value;
  const toId = $("coin-m-to").value;
  const amount = parseInt($("coin-m-amount").value, 10);
  const reason = $("coin-m-reason").value.trim();
  const playerLabel = $("coin-m-player").selectedOptions[0]?.textContent || "this player";
  const toLabel = $("coin-m-to").selectedOptions[0]?.textContent || "that player";

  if (!playerId) { showMsg(errEl, action === "transfer" ? "Pick the player the coins come from." : "Pick a player first."); return; }
  if (action === "transfer") {
    if (!toId) { showMsg(errEl, "Pick the player who receives the coins."); return; }
    if (toId === playerId) { showMsg(errEl, "Pick two different players."); return; }
  }
  if (!Number.isInteger(amount) || amount < 1 || amount > 100000) { showMsg(errEl, "Enter a number of coins between 1 and 100000."); return; }
  if (!reason) { showMsg(errEl, "Write the reason — the player will see it."); return; }

  const summary = action === "add" ? `Add ${amount} coins to ${playerLabel}?`
    : action === "deduct" ? `Deduct ${amount} coins from ${playerLabel}?`
    : `Transfer ${amount} coins from ${playerLabel} to ${toLabel}?`;
  if (!confirm(`${summary}\n\nReason: ${reason}\n\nThis can't be undone from here.`)) return;

  const btn = $("coin-m-btn");
  btn.disabled = true;
  btn.textContent = "Saving...";
  try {
    let result = "";
    await runTransaction(db, async (tx) => {
      const pRef = doc(db, "players", playerId);
      const pSnap = await tx.get(pRef);
      if (!pSnap.exists()) throw new Error("PLAYER_GONE");
      const p = pSnap.data();
      const bal = p.coinsBalance ?? 0;

      if (action === "add") {
        const nb = bal + amount;
        tx.update(pRef, { coinsBalance: nb });
        tx.set(doc(collection(db, "coinTransactions")), { playerId, amount, type: "manual", note: reason, balanceAfter: nb, createdAt: serverTimestamp() });
        result = `${amount} coins added to ${playerLabel}. Their balance is now ${nb}.`;
        return;
      }

      if (bal < amount) { const err = new Error("INSUFFICIENT"); err.balance = bal; throw err; }

      if (action === "deduct") {
        const nb = bal - amount;
        tx.update(pRef, { coinsBalance: nb });
        tx.set(doc(collection(db, "coinTransactions")), { playerId, amount: -amount, type: "manual", note: reason, balanceAfter: nb, createdAt: serverTimestamp() });
        result = `${amount} coins deducted from ${playerLabel}. Their balance is now ${nb}.`;
        return;
      }

      // transfer: both players are read before anything is written
      const tRef = doc(db, "players", toId);
      const tSnap = await tx.get(tRef);
      if (!tSnap.exists()) throw new Error("PLAYER_GONE");
      const to = tSnap.data();
      const fromNb = bal - amount;
      const toNb = (to.coinsBalance ?? 0) + amount;
      const transferId = `tr-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
      tx.update(pRef, { coinsBalance: fromNb });
      tx.update(tRef, { coinsBalance: toNb });
      tx.set(doc(collection(db, "coinTransactions")), {
        playerId, amount: -amount, type: "transfer", transferId, counterpartyId: toId, counterpartyName: to.name || "",
        note: reason, balanceAfter: fromNb, createdAt: serverTimestamp()
      });
      tx.set(doc(collection(db, "coinTransactions")), {
        playerId: toId, amount, type: "transfer", transferId, counterpartyId: playerId, counterpartyName: p.name || "",
        note: reason, balanceAfter: toNb, createdAt: serverTimestamp()
      });
      result = `${amount} coins moved from ${playerLabel} (now ${fromNb}) to ${toLabel} (now ${toNb}).`;
    });
    showMsg(okEl, result);
    $("coin-m-amount").value = "";
    $("coin-m-reason").value = "";
    const logged = $("coin-log-player").value;
    if (logged === playerId || (action === "transfer" && logged === toId)) loadCoinLog(logged);
  } catch (err) {
    console.error(err);
    if (err.message === "PLAYER_GONE") showMsg(errEl, "One of those players no longer exists.");
    else if (err.message === "INSUFFICIENT") showMsg(errEl, `${playerLabel} only has ${err.balance} coins — can't take ${amount}. Nothing was changed.`);
    else showMsg(errEl, "Something went wrong. Nothing was changed — try again.");
  } finally {
    btn.disabled = false;
    syncManualCoinsForm();
  }
});

// ---------------- 6. Coins report ----------------
let coinReport = null; // last generated report (used by the CSV export)

const COIN_TYPE_LABELS = { participation: "Participation", advancement: "Advancement", placement: "Placement", purchase: "Purchase", refund: "Refund", manual: "Manual", transfer: "Transfer" };

function coinReportDetail(x, tournamentName) {
  const inTournament = tournamentName ? ` — ${tournamentName}` : "";
  if (x.type === "participation") return `Tournament participation${inTournament}`;
  if (x.type === "advancement") return `Group-stage advancement${inTournament}`;
  if (x.type === "placement") return `${x.note || "Placement"}${inTournament}`;
  if (x.type === "purchase") return `Bought ${x.itemName || x.note || "an item"}${(x.quantity ?? 1) > 1 ? " ×" + x.quantity : ""}`;
  return coinManualLabel(x) || x.note || x.type || "—";
}

function fmtReportDate(d) {
  return d ? d.toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" }) : "—";
}

async function generateCoinReport() {
  const errEl = $("coin-r-error");
  hideMsg(errEl);
  const btn = $("coin-r-btn");
  btn.disabled = true;
  btn.textContent = "Generating...";
  try {
    const [txSnap, playersSnap, trSnap] = await Promise.all([
      getDocs(collection(db, "coinTransactions")),
      getDocs(collection(db, "players")),
      getDocs(collection(db, "tournaments"))
    ]);
    const players = new Map(playersSnap.docs.map((d) => [d.id, { id: d.id, ...d.data() }]));
    const tournaments = new Map(trSnap.docs.map((d) => [d.id, d.data().name || ""]));

    // oldest first: from the very first coin ever added until the latest
    const rows = txSnap.docs.map((d) => {
      const x = d.data();
      const p = players.get(x.playerId);
      const amount = Number(x.amount) || 0;
      return {
        date: x.createdAt?.toDate ? x.createdAt.toDate() : null,
        playerId: x.playerId,
        name: p ? (p.name || "—") : "Deleted player",
        code: p ? (p.playerCode || "—") : "—",
        rawType: x.type,
        type: x.type === "manual" && amount < 0 ? "Deduction" : (COIN_TYPE_LABELS[x.type] || x.type || "—"),
        detail: coinReportDetail({ ...x, amount }, tournaments.get(x.tournamentId)),
        amount
      };
    }).sort((a, b) => (a.date ? a.date.getTime() : 0) - (b.date ? b.date.getTime() : 0));

    // Transfers only move coins between players, so they are kept out of the
    // added / spent totals and shown on their own.
    const perPlayer = new Map();
    rows.forEach((r) => {
      if (!perPlayer.has(r.playerId)) {
        const p = players.get(r.playerId);
        perPlayer.set(r.playerId, { name: r.name, code: r.code, added: 0, spent: 0, transfers: 0, balance: p ? (p.coinsBalance ?? 0) : 0 });
      }
      const s = perPlayer.get(r.playerId);
      if (r.rawType === "transfer") s.transfers += r.amount;
      else if (r.rawType === "refund") s.spent -= r.amount; // a refund undoes a purchase; it isn't new coins
      else if (r.amount >= 0) s.added += r.amount;
      else s.spent += -r.amount;
    });
    const summary = [...perPlayer.values()].sort((a, b) => a.name.localeCompare(b.name));

    const totalAdded = rows.reduce((sum, r) => sum + (r.rawType !== "transfer" && r.rawType !== "refund" && r.amount > 0 ? r.amount : 0), 0);
    const totalSpent = rows.reduce((sum, r) => sum + (r.rawType === "purchase" && r.amount < 0 ? -r.amount : r.rawType === "refund" ? -r.amount : 0), 0);
    const totalDeducted = rows.reduce((sum, r) => sum + (r.rawType !== "transfer" && r.rawType !== "purchase" && r.amount < 0 ? -r.amount : 0), 0);
    const totalMoved = rows.reduce((sum, r) => sum + (r.rawType === "transfer" && r.amount > 0 ? r.amount : 0), 0);
    const net = totalAdded - totalSpent - totalDeducted;
    const currentTotal = [...players.values()].reduce((sum, p) => sum + (p.coinsBalance ?? 0), 0);

    coinReport = { rows, summary, totalAdded, totalSpent, totalDeducted, totalMoved, net, currentTotal };
    renderCoinReport();
    $("coin-r-export").classList.remove("hidden");
  } catch (err) {
    console.error(err);
    showMsg(errEl, "Something went wrong generating the report. Try again.");
  } finally {
    btn.disabled = false;
    btn.textContent = "Generate report";
  }
}

function renderCoinReport() {
  const r = coinReport;
  const body = $("coin-r-body");
  if (!r || r.rows.length === 0) {
    body.innerHTML = '<div class="hint">No coin transactions yet.</div>';
    body.classList.remove("hidden");
    return;
  }
  const amt = (n) => `<span style="color:${n >= 0 ? "var(--live)" : "var(--danger)"}; font-family:var(--font-mono); font-weight:700;">${n >= 0 ? "+" : ""}${n}</span>`;
  const totalRow = (label, value, color) => `<div style="display:flex; justify-content:space-between; padding:9px 0; border-bottom:1px solid var(--border); font-size:13.5px;"><span>${label}</span><strong style="font-family:var(--font-mono); ${color ? "color:" + color + ";" : ""}">${value}</strong></div>`;
  const mismatch = r.net !== r.currentTotal
    ? `<div class="msg info show" style="margin-top:10px;">The totals differ by ${Math.abs(r.net - r.currentTotal)} coins: coins were changed outside the app, or a deleted player's coins are counted on one side only.</div>`
    : "";

  body.innerHTML = `
    <h2 style="font-family:var(--font-display); font-weight:800; font-size:15px; margin:0 0 6px;">All transactions (${r.rows.length})</h2>
    <div style="overflow-x:auto;">
      <table class="players">
        <thead><tr><th>Date</th><th>Player</th><th>Code</th><th>Type</th><th>Details</th><th>Coins</th></tr></thead>
        <tbody>${r.rows.map((x) => `<tr>
          <td style="white-space:nowrap;">${fmtReportDate(x.date)}</td>
          <td>${escapeHtml(x.name)}</td>
          <td class="code">${escapeHtml(x.code)}</td>
          <td>${escapeHtml(x.type)}</td>
          <td>${escapeHtml(x.detail)}</td>
          <td>${amt(x.amount)}</td></tr>`).join("")}</tbody>
      </table>
    </div>

    <h2 style="font-family:var(--font-display); font-weight:800; font-size:15px; margin:22px 0 6px;">Per player</h2>
    <div style="overflow-x:auto;">
      <table class="players">
        <thead><tr><th>Player</th><th>Code</th><th>Added</th><th>Spent / deducted</th><th>Transfers (net)</th><th>Balance now</th></tr></thead>
        <tbody>${r.summary.map((s) => `<tr>
          <td>${escapeHtml(s.name)}</td><td class="code">${escapeHtml(s.code)}</td>
          <td>${amt(s.added)}</td><td>${s.spent ? amt(-s.spent) : "0"}</td><td>${s.transfers ? amt(s.transfers) : "0"}</td><td>${s.balance}</td></tr>`).join("")}</tbody>
      </table>
    </div>

    <h2 style="font-family:var(--font-display); font-weight:800; font-size:15px; margin:22px 0 4px;">Totals</h2>
    ${totalRow("Total coins added", `+${r.totalAdded}`, "var(--live)")}
    ${totalRow("Total coins spent (purchases)", `−${r.totalSpent}`, "var(--danger)")}
    ${totalRow("Total coins deducted by admin", `−${r.totalDeducted}`, "var(--danger)")}
    ${totalRow("Added − spent − deducted", r.net, "var(--ball)")}
    ${totalRow("Current total (all players' balances)", r.currentTotal, "var(--ball)")}
    ${totalRow("Moved between players (not counted above)", r.totalMoved)}
    ${mismatch}
  `;
  body.classList.remove("hidden");
}

$("coin-r-btn").addEventListener("click", generateCoinReport);

$("coin-r-export").addEventListener("click", () => {
  if (!coinReport) return;
  const r = coinReport;
  const rows = [["Date", "Player", "Code", "Type", "Details", "Coins"]];
  r.rows.forEach((x) => rows.push([x.date ? x.date.toISOString() : "", x.name, x.code, x.type, x.detail, x.amount]));
  rows.push([]);
  rows.push(["Per player"]);
  rows.push(["Player", "Code", "Added", "Spent / deducted", "Transfers (net)", "Balance now"]);
  r.summary.forEach((s) => rows.push([s.name, s.code, s.added, s.spent, s.transfers, s.balance]));
  rows.push([]);
  rows.push(["Total coins added", r.totalAdded]);
  rows.push(["Total coins spent (purchases)", r.totalSpent]);
  rows.push(["Total coins deducted by admin", r.totalDeducted]);
  rows.push(["Added - spent - deducted", r.net]);
  rows.push(["Current total (all players' balances)", r.currentTotal]);
  rows.push(["Moved between players (not counted above)", r.totalMoved]);

  const csv = rows.map((row) => row.map(csvEscape).join(",")).join("\n");
  const blob = new Blob(["\uFEFF" + csv], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `padel-x-coins-report-${new Date().toISOString().slice(0, 10)}.csv`;
  link.click();
  URL.revokeObjectURL(url);
});

// ---------- every player's coin balance, in one list (reads only the players, not the transactions) ----------
let coinBalances = null;

$("coin-b-btn").addEventListener("click", async () => {
  const errEl = $("coin-r-error");
  hideMsg(errEl);
  const btn = $("coin-b-btn");
  btn.disabled = true;
  btn.textContent = "Loading...";
  try {
    const snap = await getDocs(collection(db, "players"));
    const list = snap.docs.map((d) => {
      const p = d.data();
      return { name: p.name || "—", code: p.playerCode || "—", balance: Number(p.coinsBalance) || 0 };
    }).sort((a, b) => b.balance - a.balance || a.name.localeCompare(b.name));
    const total = list.reduce((sum, p) => sum + p.balance, 0);
    coinBalances = { list, total };
    $("coin-b-body").innerHTML = `
      <h2 style="font-family:var(--font-display); font-weight:800; font-size:15px; margin:0 0 6px;">All players' balances (${list.length})</h2>
      <div style="overflow-x:auto;">
        <table class="players">
          <thead><tr><th>#</th><th>Player</th><th>Code</th><th>Coins</th></tr></thead>
          <tbody>${list.map((p, i) => `<tr><td>${i + 1}</td><td>${escapeHtml(p.name)}</td><td class="code">${escapeHtml(p.code)}</td><td><strong>${p.balance}</strong></td></tr>`).join("")}</tbody>
        </table>
      </div>
      <div style="display:flex; justify-content:space-between; padding:9px 0; font-size:13.5px;"><span>Total coins held by all players</span><strong style="font-family:var(--font-mono); color:var(--ball);">${total}</strong></div>`;
    $("coin-b-body").classList.remove("hidden");
    $("coin-b-export").classList.remove("hidden");
  } catch (err) {
    console.error(err);
    showMsg(errEl, "Couldn't load the balances. Try again.");
  } finally {
    btn.disabled = false;
    btn.textContent = "All players' balances";
  }
});

$("coin-b-export").addEventListener("click", () => {
  if (!coinBalances) return;
  const rows = [["Player", "Code", "Coins"], ...coinBalances.list.map((p) => [p.name, p.code, p.balance]), [], ["Total", "", coinBalances.total]];
  const csv = rows.map((row) => row.map(csvEscape).join(",")).join("\n");
  const url = URL.createObjectURL(new Blob(["\uFEFF" + csv], { type: "text/csv;charset=utf-8;" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = `padel-x-coin-balances-${new Date().toISOString().slice(0, 10)}.csv`;
  link.click();
  URL.revokeObjectURL(url);
});

// =========================================================================
// ---------------- Join requests (from the login screen) ----------------
// One shared read powers both the pending list and the full history table,
// avoiding a composite Firestore index (status + createdAt would need one).
// =========================================================================

let joinRequestsCache = [];
let pendingApprovalRequestId = null; // request whose Add Player form is pre-filled but not yet submitted

async function markPendingRequestApproved(submittedPhone) {
  if (!pendingApprovalRequestId) return;
  const req = joinRequestsCache.find((r) => r.id === pendingApprovalRequestId);
  const clean = (v) => (v || "").replace(/\s+/g, "");
  if (!req || clean(req.phone) !== clean(submittedPhone)) return; // unrelated player, leave the request pending
  try {
    await updateDoc(doc(db, "joinRequests", pendingApprovalRequestId), {
      status: "approved",
      reviewedAt: serverTimestamp()
    });
    pendingApprovalRequestId = null;
    initJoinRequestsTab();
  } catch (err) {
    console.error(err);
  }
}

async function initJoinRequestsTab() {
  const loadingP = $("jr-pending-loading");
  const loadingH = $("jr-history-loading");
  loadingP.classList.remove("hidden");
  loadingH.classList.remove("hidden");
  $("jr-pending-list").classList.add("hidden");
  $("jr-pending-empty").classList.add("hidden");
  $("jr-history-table").classList.add("hidden");
  $("jr-history-empty").classList.add("hidden");

  try {
    const snap = await getDocs(query(collection(db, "joinRequests"), orderBy("createdAt", "asc")));
    joinRequestsCache = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    renderPendingRequests();
    renderRequestsHistory();
  } catch (err) {
    console.error(err);
    loadingP.textContent = "Couldn't load requests.";
    loadingH.textContent = "Couldn't load history.";
  }
}

function renderPendingRequests() {
  const loadingEl = $("jr-pending-loading");
  const listEl = $("jr-pending-list");
  const emptyEl = $("jr-pending-empty");
  const pending = joinRequestsCache.filter((r) => (r.status || "pending") === "pending");

  loadingEl.classList.add("hidden");

  if (pending.length === 0) {
    emptyEl.classList.remove("hidden");
    listEl.classList.add("hidden");
    return;
  }

  listEl.innerHTML = pending.map((r) => {
    const date = r.createdAt?.toDate ? r.createdAt.toDate().toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "—";
    return `
      <div style="background:var(--panel); border:1px solid var(--border); border-radius:var(--radius-sm); padding:14px 16px; margin-bottom:10px;">
        <div style="display:flex; justify-content:space-between; align-items:flex-start; gap:10px;">
          <div>
            <div style="font-weight:700; font-size:14px;">${escapeHtml(r.name || "—")}</div>
            <div style="font-size:12.5px; color:var(--text-soft); margin-top:2px;">${escapeHtml(r.phone || "—")} · ${date}${r.playingSide ? " · " + sideLabel(r.playingSide) : ""}</div>
          </div>
          <div style="display:flex; gap:8px; flex-shrink:0;">
            <button class="btn btn-primary btn-sm" data-approve-request="${r.id}" type="button">Approve</button>
            <button class="btn btn-ghost btn-sm" data-reject-request="${r.id}" type="button">Reject</button>
          </div>
        </div>
      </div>
    `;
  }).join("");
  listEl.classList.remove("hidden");

  listEl.querySelectorAll("[data-approve-request]").forEach((btn) => {
    btn.addEventListener("click", () => approveJoinRequest(btn.dataset.approveRequest));
  });
  listEl.querySelectorAll("[data-reject-request]").forEach((btn) => {
    btn.addEventListener("click", () => rejectJoinRequest(btn.dataset.rejectRequest));
  });
}

function renderRequestsHistory() {
  const loadingEl = $("jr-history-loading");
  const tableEl = $("jr-history-table");
  const emptyEl = $("jr-history-empty");
  const tbody = $("jr-history-tbody");

  loadingEl.classList.add("hidden");

  if (joinRequestsCache.length === 0) {
    emptyEl.classList.remove("hidden");
    tableEl.classList.add("hidden");
    return;
  }

  tbody.innerHTML = "";
  joinRequestsCache.forEach((r) => {
    const date = r.createdAt?.toDate ? r.createdAt.toDate().toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" }) : "—";
    const status = r.status || "pending";
    const statusClass = status === "approved" ? "gold" : status === "rejected" ? "bronze" : "silver";
    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td>${escapeHtml(r.name || "—")}</td>
      <td>${escapeHtml(r.phone || "—")}</td>
      <td><span class="badge-pill ${statusClass}">${status}</span></td>
      <td>${date}</td>
    `;
    tbody.appendChild(tr);
  });
  tableEl.classList.remove("hidden");
}

async function approveJoinRequest(requestId) {
  try {
    const request = joinRequestsCache.find((r) => r.id === requestId);
    if (!request) return;

    const similar = await findSimilarNamedPlayers(request.name);
    if (similar.length > 0) {
      const list = similar.map((p) => `- ${p.name || "—"} (${p.playerCode || "—"})`).join("\n");
      const proceed = confirm(
        `Found existing player(s) with a similar name:\n\n${list}\n\nContinue approving "${request.name}" anyway? (You can still adjust the name before submitting the Add Player form.)`
      );
      if (!proceed) return;
    }

    // Not marked "approved" yet — only once the player is actually created
    // (see markPendingRequestApproved), so leaving the form doesn't lose it.
    pendingApprovalRequestId = requestId;

    // Jump to Overview and pre-fill the existing Add Player form — reuses
    // the exact same account-creation flow/logic, nothing duplicated here.
    document.querySelector('[data-admin-tab="overview"]').click();
    $("ap-name").value = request.name || "";
    $("ap-phone").value = request.phone || "";
    $("ap-side").value = request.playingSide || "";
    $("ap-name").scrollIntoView({ behavior: "smooth", block: "center" });

    initJoinRequestsTab();
  } catch (err) {
    console.error(err);
    alert("Something went wrong approving that request. Try again.");
  }
}

async function rejectJoinRequest(requestId) {
  const confirmed = confirm("Reject this request? They won't be added as a player.");
  if (!confirmed) return;
  try {
    await updateDoc(doc(db, "joinRequests", requestId), {
      status: "rejected",
      reviewedAt: serverTimestamp()
    });
    initJoinRequestsTab();
  } catch (err) {
    console.error(err);
    alert("Something went wrong rejecting that request. Try again.");
  }
}

// ---------------- CSV export ----------------
function csvEscape(value) {
  const str = String(value ?? "");
  if (/[",\n]/.test(str)) return `"${str.replace(/"/g, '""')}"`;
  return str;
}

$("jr-export-btn").addEventListener("click", () => {
  if (joinRequestsCache.length === 0) return;

  const rows = [["Name", "Phone", "Plays on", "Status", "Requested at"]];
  joinRequestsCache.forEach((r) => {
    const dateStr = r.createdAt?.toDate ? r.createdAt.toDate().toISOString() : "";
    rows.push([r.name || "", r.phone || "", r.playingSide ? sideLabel(r.playingSide) : "", r.status || "pending", dateStr]);
  });

  const csv = rows.map((row) => row.map(csvEscape).join(",")).join("\n");
  const blob = new Blob(["\uFEFF" + csv], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `padel-x-join-requests-${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  URL.revokeObjectURL(url);
});

// =========================================================================
// ---------------- Edit player name ----------------
// =========================================================================

let editingPlayerId = null;

function openEditNameCard(playerId, currentName) {
  editingPlayerId = playerId;
  hideMsg($("edit-name-error"));
  $("en-name").value = currentName === "—" ? "" : currentName;
  const card = $("edit-name-card");
  card.classList.remove("hidden");
  card.scrollIntoView({ behavior: "smooth", block: "center" });
  $("en-name").focus();
}

$("edit-name-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const errEl = $("edit-name-error");
  hideMsg(errEl);

  const newName = $("en-name").value.trim();
  if (!newName || !editingPlayerId) return;

  const btn = $("en-btn");
  btn.disabled = true;
  btn.textContent = "Saving...";

  try {
    await updateDoc(doc(db, "players", editingPlayerId), { name: newName });
    $("edit-name-card").classList.add("hidden");
    editingPlayerId = null;
    loadPlayers();
    loadMatchFormOptions();
    initCoinLogTab();
  } catch (err) {
    console.error(err);
    showMsg(errEl, "Something went wrong saving the name. Try again.");
  } finally {
    btn.disabled = false;
    btn.textContent = "Save name";
  }
});

// =========================================================================
// ---------------- Edit player code ----------------
// =========================================================================

let editingCodePlayerId = null;

function openEditCodeCard(playerId, currentCode) {
  editingCodePlayerId = playerId;
  hideMsg($("edit-code-error"));
  $("ec-code").value = currentCode === "—" ? "" : currentCode;
  const card = $("edit-code-card");
  card.classList.remove("hidden");
  card.scrollIntoView({ behavior: "smooth", block: "center" });
  $("ec-code").focus();
}

$("edit-code-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const errEl = $("edit-code-error");
  hideMsg(errEl);

  const raw = $("ec-code").value.trim();
  const num = parseInt(raw.replace(/\D/g, ""), 10);
  if (!num || num < 1 || !editingCodePlayerId) {
    showMsg(errEl, "Enter a valid code number.");
    return;
  }
  const newCode = playerCodeFromSeq(num);

  const btn = $("ec-btn");
  btn.disabled = true;
  btn.textContent = "Saving...";

  try {
    const counterSnap = await getDoc(COUNTERS_REF);
    const maxSeq = counterSnap.exists() ? (counterSnap.data().playerSeq || 0) : 0;
    if (num > maxSeq) {
      showMsg(errEl, `That code hasn't been issued yet — only codes up to PX-${String(maxSeq).padStart(3, "0")} can be reused.`);
      return;
    }

    const dupSnap = await getDocs(query(collection(db, "players"), where("playerCode", "==", newCode)));
    const conflict = dupSnap.docs.find((d) => d.id !== editingCodePlayerId);
    if (conflict) {
      showMsg(errEl, `${newCode} is already in use by another player.`);
      return;
    }

    await updateDoc(doc(db, "players", editingCodePlayerId), { playerCode: newCode });
    $("edit-code-card").classList.add("hidden");
    editingCodePlayerId = null;
    loadPlayers();
    loadMatchFormOptions();
    initCoinLogTab();
    loadAvailableCodes();
  } catch (err) {
    console.error(err);
    showMsg(errEl, "Something went wrong saving the code. Try again.");
  } finally {
    btn.disabled = false;
    btn.textContent = "Save code";
  }
});

// =========================================================================
// ---------------- Duplicate-name check (used before approving a request) ----------------
// =========================================================================

// Deliberately loose on purpose: exact match, or same first name — enough to
// prompt a human decision (per Hamed's own judgment call), not to block
// anything automatically. Nicknames/stage names are fully legitimate and
// should never be flagged as a "conflict" against a real full name.
function namesLikelySimilar(a, b) {
  const na = (a || "").trim().toLowerCase();
  const nb = (b || "").trim().toLowerCase();
  if (!na || !nb) return false;
  if (na === nb) return true;
  const firstA = na.split(/\s+/)[0];
  const firstB = nb.split(/\s+/)[0];
  return Boolean(firstA) && firstA === firstB;
}

async function findSimilarNamedPlayers(name) {
  try {
    const snap = await getDocs(collection(db, "players"));
    return snap.docs
      .map((d) => ({ id: d.id, ...d.data() }))
      .filter((p) => namesLikelySimilar(name, p.name));
  } catch (err) {
    console.error(err);
    return [];
  }
}

// =========================================================================
// ---------------- Available codes (gaps left by deleted players) ----------------
// The sequence itself never rewinds or reuses numbers automatically — this
// is purely a reference list so gaps left by deletions aren't invisible.
// =========================================================================

async function loadAvailableCodes() {
  const loadingEl = $("available-codes-loading");
  const listEl = $("available-codes-list");
  const emptyEl = $("available-codes-empty");
  loadingEl.classList.remove("hidden");
  listEl.classList.add("hidden");
  emptyEl.classList.add("hidden");

  try {
    const [counterSnap, playersSnap] = await Promise.all([
      getDoc(COUNTERS_REF),
      getDocs(collection(db, "players"))
    ]);

    const maxSeq = counterSnap.exists() ? (counterSnap.data().playerSeq || 0) : 0;
    const usedSeqs = new Set();
    playersSnap.forEach((d) => {
      const num = parseInt((d.data().playerCode || "").replace(/\D/g, ""), 10);
      if (num) usedSeqs.add(num);
    });

    const gaps = [];
    for (let n = 1; n <= maxSeq; n++) {
      if (!usedSeqs.has(n)) gaps.push(n);
    }

    loadingEl.classList.add("hidden");

    if (gaps.length === 0) {
      emptyEl.classList.remove("hidden");
      return;
    }

    listEl.innerHTML = gaps.map((n) => `<button type="button" class="badge-pill silver" data-fill-code="${playerCodeFromSeq(n)}" style="margin:3px; display:inline-block; cursor:pointer; border:none;">${playerCodeFromSeq(n)}</button>`).join("");
    listEl.classList.remove("hidden");

    listEl.querySelectorAll("[data-fill-code]").forEach((btn) => {
      btn.addEventListener("click", () => {
        $("ap-code").value = btn.dataset.fillCode;
        $("ap-name").scrollIntoView({ behavior: "smooth", block: "center" });
        $("ap-name").focus();
      });
    });
  } catch (err) {
    console.error(err);
    loadingEl.textContent = "Couldn't load available codes.";
  }
}

// =========================================================================
// ---------------- Market: store items + orders ----------------
// Items are simple (name, description, price in coins, one photo). A
// player buying one is handled entirely client-side (app.js) via a
// Firestore transaction that decrements their own coinsBalance and writes
// both a coinTransactions audit entry and a storeOrders receipt — nothing
// here in admin.js touches coins directly. This section only manages the
// item catalog and lets the admin see/track what's been ordered.
// =========================================================================

function resizeItemImageToDataUrl(file, maxDim) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const reader = new FileReader();
    reader.onload = () => { img.src = reader.result; };
    reader.onerror = reject;
    img.onload = () => {
      let w = img.width, h = img.height;
      if (w >= h && w > maxDim) { h = Math.round((h * maxDim) / w); w = maxDim; }
      else if (h > maxDim) { w = Math.round((w * maxDim) / h); h = maxDim; }
      const canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      canvas.getContext("2d").drawImage(img, 0, 0, w, h);
      resolve(canvas.toDataURL("image/jpeg", 0.78));
    };
    img.onerror = reject;
    reader.readAsDataURL(file);
  });
}

$("market-item-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const errEl = $("mi-error");
  const okEl = $("mi-success");
  hideMsg(errEl);
  hideMsg(okEl);

  const name = $("mi-name").value.trim();
  const description = $("mi-desc").value.trim();
  const priceCoins = parseInt($("mi-price").value, 10);
  const file = $("mi-image").files[0];
  const btn = $("mi-btn");

  if (!name || !priceCoins || priceCoins < 1) return;
  if (!file) {
    showMsg(errEl, "Add a photo for the item.");
    return;
  }

  btn.disabled = true;
  btn.textContent = "Adding...";

  try {
    const filterIds = Array.from($("mi-filters").querySelectorAll('input[name="mi-filter-checkbox"]:checked')).map((cb) => cb.value);
    const imageUrl = await resizeItemImageToDataUrl(file, 640);
    await addDoc(collection(db, "marketItems"), {
      name,
      description,
      priceCoins,
      imageUrl,
      filterIds,
      outOfStock: false,
      createdAt: serverTimestamp()
    });
    showMsg(okEl, `${name} added to the Market.`);
    $("market-item-form").reset();
    renderItemFilterCheckboxes();
    loadMarketItems();
  } catch (err) {
    console.error(err);
    showMsg(errEl, "Something went wrong adding the item. Try again.");
  } finally {
    btn.disabled = false;
    btn.textContent = "Add item";
  }
});

let marketFiltersCache = [];

async function loadMarketFilters() {
  const loadingEl = $("mf-loading");
  const listEl = $("mf-list");
  const emptyEl = $("mf-empty");
  loadingEl.classList.remove("hidden");
  listEl.classList.add("hidden");
  emptyEl.classList.add("hidden");

  try {
    const snap = await getDocs(query(collection(db, "marketFilters"), orderBy("createdAt", "asc")));
    marketFiltersCache = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    loadingEl.classList.add("hidden");

    if (marketFiltersCache.length === 0) {
      emptyEl.classList.remove("hidden");
    } else {
      listEl.innerHTML = marketFiltersCache.map((f) => `
        <span class="badge-pill silver" style="display:inline-flex; align-items:center; gap:6px;">
          ${escapeHtml(f.name || "—")}${f.nameAr ? " · " + escapeHtml(f.nameAr) : ""}
          <button type="button" data-edit-filter="${f.id}" data-filter-name="${escapeHtml(f.name || "").replace(/"/g, "&quot;")}" data-filter-name-ar="${escapeHtml(f.nameAr || "").replace(/"/g, "&quot;")}" title="Edit names" style="background:none; border:none; color:inherit; cursor:pointer; font-size:12px; padding:0;">✎</button>
          <button type="button" data-delete-filter="${f.id}" data-filter-name="${escapeHtml(f.name || "—").replace(/"/g, "&quot;")}" style="background:none; border:none; color:inherit; cursor:pointer; font-size:12px; padding:0;">×</button>
        </span>
      `).join("");
      listEl.classList.remove("hidden");
      listEl.querySelectorAll("[data-edit-filter]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const newName = prompt("Filter name (English):", btn.dataset.filterName || "");
          if (newName === null || !newName.trim()) return;
          const newAr = prompt("Arabic name (leave empty to show the English name to Arabic users):", btn.dataset.filterNameAr || "");
          if (newAr === null) return;
          try {
            await updateDoc(doc(db, "marketFilters", btn.dataset.editFilter), { name: newName.trim(), nameAr: newAr.trim() });
            await loadMarketFilters();
          } catch (err) {
            console.error(err);
            alert("Something went wrong saving the filter. Try again.");
          }
        });
      });
      listEl.querySelectorAll("[data-delete-filter]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          if (!confirm(`Delete the "${btn.dataset.filterName}" filter? Items keep their data, they just won't be filterable by it anymore.`)) return;
          try {
            await deleteDoc(doc(db, "marketFilters", btn.dataset.deleteFilter));
            await loadMarketFilters();
            renderItemFilterCheckboxes();
          } catch (err) {
            console.error(err);
          }
        });
      });
    }
  } catch (err) {
    console.error(err);
    loadingEl.textContent = "Couldn't load filters.";
  }
  renderItemFilterCheckboxes();
}

$("market-filter-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const errEl = $("mf-error");
  hideMsg(errEl);
  const name = $("mf-name").value.trim();
  const nameAr = $("mf-name-ar").value.trim();
  if (!name) return;
  const btn = $("mf-btn");
  btn.disabled = true;
  try {
    await addDoc(collection(db, "marketFilters"), { name, nameAr, createdAt: serverTimestamp() });
    $("market-filter-form").reset();
    await loadMarketFilters();
  } catch (err) {
    console.error(err);
    showMsg(errEl, "Something went wrong adding the filter. Try again.");
  } finally {
    btn.disabled = false;
  }
});

// Renders the "which filters does this item belong to" checkbox row —
// shared markup builder used by both the Add Item form and the per-item
// Edit Filters card.
function filterCheckboxesHtml(name, checkedIds) {
  if (marketFiltersCache.length === 0) return '<div class="hint">No filters created yet — add one above first.</div>';
  const checked = new Set(checkedIds || []);
  return marketFiltersCache.map((f) => `
    <label style="display:flex; align-items:center; gap:6px; font-size:12.5px; color:var(--text-soft);">
      <input type="checkbox" name="${name}" value="${f.id}" ${checked.has(f.id) ? "checked" : ""} style="width:auto;">
      ${escapeHtml(f.name || "—")}
    </label>
  `).join("");
}

function renderItemFilterCheckboxes() {
  $("mi-filters").innerHTML = filterCheckboxesHtml("mi-filter-checkbox", []);
}

async function initMarketItemsTab() {
  await loadMarketFilters();
  await loadMarketItems();
}

async function loadMarketItems() {
  const loadingEl = $("mi-list-loading");
  const listEl = $("mi-list");
  const emptyEl = $("mi-list-empty");
  loadingEl.classList.remove("hidden");
  listEl.classList.add("hidden");
  emptyEl.classList.add("hidden");

  try {
    const snap = await getDocs(query(collection(db, "marketItems"), orderBy("createdAt", "desc")));
    loadingEl.classList.add("hidden");

    if (snap.empty) {
      emptyEl.classList.remove("hidden");
      return;
    }

    listEl.innerHTML = snap.docs.map((d) => {
      const it = d.data();
      return `
        <div style="display:flex; gap:12px; align-items:center; padding:12px 0; border-bottom:1px solid var(--border);">
          <img src="${it.imageUrl}" alt="" style="width:56px;height:56px;border-radius:10px;object-fit:cover;flex-shrink:0;">
          <div style="flex:1; min-width:0;">
            <div style="font-weight:700; font-size:13.5px; ${it.outOfStock ? "opacity:.5;" : ""}">${escapeHtml(it.name || "—")}</div>
            <div style="font-size:12px; color:var(--text-soft); margin-top:2px;">${escapeHtml(String(it.priceCoins ?? 0))} coins${it.outOfStock ? " · Out of stock" : ""}</div>
          </div>
          <label style="display:flex; align-items:center; gap:6px; font-size:12px; color:var(--text-soft); flex-shrink:0;">
            <input type="checkbox" data-toggle-stock="${d.id}" ${it.outOfStock ? "checked" : ""} style="width:auto;">
            Out of stock
          </label>
          <button class="link-btn" data-edit-item-filters="${d.id}" data-item-name="${escapeHtml(it.name || "—")}" data-item-filters="${(it.filterIds || []).join(",")}" type="button" style="font-size:12px;">Filters</button>
          <button class="link-btn" data-delete-item="${d.id}" data-item-name="${escapeHtml(it.name || "—")}" type="button" style="font-size:12px; color:var(--danger);">Delete</button>
        </div>
      `;
    }).join("");
    listEl.classList.remove("hidden");

    listEl.querySelectorAll("[data-edit-item-filters]").forEach((btn) => {
      btn.addEventListener("click", () => openEditItemFiltersCard(btn.dataset.editItemFilters, btn.dataset.itemName, btn.dataset.itemFilters ? btn.dataset.itemFilters.split(",") : []));
    });

    listEl.querySelectorAll("[data-toggle-stock]").forEach((cb) => {
      cb.addEventListener("change", async () => {
        cb.disabled = true;
        try {
          await updateDoc(doc(db, "marketItems", cb.dataset.toggleStock), { outOfStock: cb.checked });
          loadMarketItems();
        } catch (err) {
          console.error(err);
          cb.checked = !cb.checked;
          cb.disabled = false;
        }
      });
    });

    listEl.querySelectorAll("[data-delete-item]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const confirmed = confirm(`Delete "${btn.dataset.itemName}" from the Market? This can't be undone (past orders for it are unaffected).`);
        if (!confirmed) return;
        btn.disabled = true;
        try {
          await deleteDoc(doc(db, "marketItems", btn.dataset.deleteItem));
          loadMarketItems();
        } catch (err) {
          console.error(err);
          btn.disabled = false;
        }
      });
    });
  } catch (err) {
    console.error(err);
    loadingEl.textContent = "Couldn't load store items.";
  }
}

// Who handed the item over (picked per order in the Orders table).
const ORDER_FULFILLERS = ["Hamed", "Zizo Shop"];
const orderRefundAmount = (o) => Number(o.totalCoins ?? (o.priceCoins ?? 0) * (o.quantity ?? 1)) || 0;

// Deleting an order = cancel it and give the coins back, in ONE transaction: the player's balance, a "refund" line in
// their coin history and the order itself change together or not at all. The order document is kept (marked
// cancelled) so there is a record, and so a second tap can never refund twice.
async function deleteStoreOrder(o, returned = false) {
  const who = o.playerName || "the player";
  const what = `${o.itemName || "item"}${(o.quantity ?? 1) > 1 ? " ×" + o.quantity : ""}`;
  const shown = orderRefundAmount(o);
  const verb = returned ? "Mark as returned" : "Delete this order";
  if (!confirm(`${verb}?\n\n${who} — ${what}\n${shown} coins will be refunded to ${who} and show in their coin history.`)) return false;
  if (!confirm(`Last check: refund ${shown} coins to ${who} and ${returned ? "mark the item as returned" : "delete the order"} for "${what}"?\n\nThis can't be undone.`)) return false;
  let result = null;
  await runTransaction(db, async (tx) => {
    const oRef = doc(db, "storeOrders", o.id);
    const oSnap = await tx.get(oRef);
    if (!oSnap.exists()) throw new Error("ORDER_GONE");
    const od = oSnap.data();
    if (od.cancelled) throw new Error("ALREADY");
    if (!od.playerId) throw new Error("NO_PLAYER");
    const pRef = doc(db, "players", od.playerId);
    const pSnap = await tx.get(pRef);
    if (!pSnap.exists()) throw new Error("PLAYER_GONE");
    const amount = orderRefundAmount(od);
    const nb = (pSnap.data().coinsBalance ?? 0) + amount;
    tx.update(pRef, { coinsBalance: nb });
    tx.set(doc(collection(db, "coinTransactions")), {
      playerId: od.playerId, amount, type: "refund", itemId: od.itemId || "", itemName: od.itemName || "",
      quantity: od.quantity ?? 1, note: od.itemName || "", orderId: o.id, balanceAfter: nb, createdAt: serverTimestamp()
    });
    tx.update(oRef, { cancelled: true, cancelledAt: serverTimestamp(), refundedCoins: amount, ...(returned ? { returned: true } : {}) });
    result = { amount, nb };
  });
  alert(`${returned ? "Item marked as returned" : "Order deleted"}. ${result.amount} coins refunded to ${who} (balance now ${result.nb}).`);
  return true;
}

// ---- Create an order on a player's behalf (same effect as the player buying it in the app) ----
let coPlayers = null; // [{id, name, playerCode, coinsBalance}] loaded once, on first use
let coItems = null;   // [{id, name, priceCoins, outOfStock}]
async function loadCreateOrderLists() {
  if (coPlayers && coItems) return;
  const [pSnap, iSnap] = await Promise.all([getDocs(collection(db, "players")), getDocs(collection(db, "marketItems"))]);
  coPlayers = pSnap.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => (a.name || "").localeCompare(b.name || ""));
  coItems = iSnap.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => (a.name || "").localeCompare(b.name || ""));
  $("co-player-list").innerHTML = coPlayers.map((p) => `<option value="${escapeHtml(`${p.name || "—"} (${p.playerCode || "—"})`)}"></option>`).join("");
  $("co-item").innerHTML = `<option value="">Select an item…</option>` + coItems.map((i) =>
    `<option value="${escapeHtml(i.id)}">${escapeHtml(i.name || "—")} — ${i.priceCoins ?? 0} coins${i.outOfStock ? " (out of stock)" : ""}</option>`).join("");
}

async function createOrderForPlayer(playerId, itemId, qty) {
  let out = null;
  await runTransaction(db, async (tx) => {
    const pRef = doc(db, "players", playerId);
    const iRef = doc(db, "marketItems", itemId);
    const [pSnap, iSnap] = await Promise.all([tx.get(pRef), tx.get(iRef)]);
    if (!pSnap.exists()) throw new Error("PLAYER_GONE");
    if (!iSnap.exists()) throw new Error("ITEM_GONE");
    const p = pSnap.data(), it = iSnap.data();
    if (it.outOfStock) throw new Error("OUT_OF_STOCK");
    const balance = p.coinsBalance ?? 0;
    const unit = it.priceCoins ?? 0;
    const total = unit * qty;
    if (balance < total) { const e = new Error("INSUFFICIENT"); e.balance = balance; e.total = total; throw e; }
    const nb = balance - total;
    tx.update(pRef, { coinsBalance: nb });
    tx.set(doc(collection(db, "coinTransactions")), {
      playerId, amount: -total, type: "purchase", itemId, itemName: it.name || "", quantity: qty,
      note: it.name || "", balanceAfter: nb, createdAt: serverTimestamp()
    });
    tx.set(doc(collection(db, "storeOrders")), {
      playerId, playerName: p.name || "—", itemId, itemName: it.name || "", quantity: qty,
      priceCoins: unit, totalCoins: total, fulfilled: false, createdByAdmin: true, createdAt: serverTimestamp()
    });
    out = { name: p.name || "—", item: it.name || "", total, nb };
  });
  return out;
}

function initCreateOrderForm() {
  const btn = $("co-btn");
  if (!btn || btn.dataset.ready) return;
  btn.dataset.ready = "1";
  const errEl = $("co-error"), okEl = $("co-success");
  const warm = () => loadCreateOrderLists().catch((e) => console.error(e));
  $("co-player").addEventListener("focus", warm);
  $("co-item").addEventListener("focus", warm);
  warm();
  btn.addEventListener("click", async () => {
    hideMsg(errEl); hideMsg(okEl);
    btn.disabled = true;
    try {
      await loadCreateOrderLists();
      const typed = $("co-player").value.trim().toLowerCase();
      const player = coPlayers.find((p) => `${p.name || "—"} (${p.playerCode || "—"})`.toLowerCase() === typed)
        || coPlayers.find((p) => (p.playerCode || "").toLowerCase() === typed);
      if (!player) return showMsg(errEl, "Pick a player from the list.");
      const item = coItems.find((i) => i.id === $("co-item").value);
      if (!item) return showMsg(errEl, "Pick an item.");
      const qty = Math.floor(Number($("co-qty").value));
      if (!(qty >= 1 && qty <= 99)) return showMsg(errEl, "Quantity must be between 1 and 99.");
      if (!confirm(`Create this order?\n\n${player.name} — ${item.name || "item"}${qty > 1 ? " ×" + qty : ""}\n${(item.priceCoins ?? 0) * qty} coins will be taken from ${player.name}.`)) return;
      const r = await createOrderForPlayer(player.id, item.id, qty);
      showMsg(okEl, `Order created for ${r.name}: ${r.item}${qty > 1 ? " ×" + qty : ""}. ${r.total} coins taken, balance now ${r.nb}.`);
      $("co-player").value = ""; $("co-item").value = ""; $("co-qty").value = "1";
      initStoreOrdersTab();
    } catch (err) {
      console.error(err);
      if (err.message === "INSUFFICIENT") showMsg(errEl, `Not enough coins. The player has ${err.balance} coins and this order costs ${err.total}. Nothing was changed.`);
      else if (err.message === "OUT_OF_STOCK") showMsg(errEl, "This item is marked out of stock. Nothing was changed.");
      else if (err.message === "ITEM_GONE") showMsg(errEl, "This item no longer exists. Nothing was changed.");
      else if (err.message === "PLAYER_GONE") showMsg(errEl, "This player no longer exists. Nothing was changed.");
      else showMsg(errEl, "Couldn't create the order. Nothing was changed. Try again.");
    } finally {
      btn.disabled = false;
    }
  });
}

async function initStoreOrdersTab() {
  initCreateOrderForm();
  const loadingEl = $("so-loading");
  const tableEl = $("so-table");
  const tbody = $("so-tbody");
  const emptyEl = $("so-empty");
  loadingEl.classList.remove("hidden");
  tableEl.classList.add("hidden");
  emptyEl.classList.add("hidden");

  try {
    // Sorted client-side (not via Firestore orderBy) — same reasoning as the
    // coin log and join requests: avoids needing a composite index.
    const snap = await getDocs(collection(db, "storeOrders"));
    const orders = snap.docs
      .map((d) => ({ id: d.id, ...d.data() }))
      .sort((a, b) => {
        const at = a.createdAt?.toDate ? a.createdAt.toDate().getTime() : 0;
        const bt = b.createdAt?.toDate ? b.createdAt.toDate().getTime() : 0;
        return bt - at;
      });

    loadingEl.classList.add("hidden");

    if (orders.length === 0) {
      emptyEl.classList.remove("hidden");
      return;
    }

    tbody.innerHTML = "";
    orders.forEach((o) => {
      const date = o.createdAt?.toDate
        ? o.createdAt.toDate().toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" })
        : "—";
      const tr = document.createElement("tr");
      if (o.cancelled) {
        tr.style.opacity = "0.55";
        tr.innerHTML = `
        <td>${escapeHtml(o.playerName || "—")}</td>
        <td><s>${escapeHtml(o.itemName || "—")}</s>${o.createdByAdmin ? ` <span style="font-size:11px; color:var(--text-soft);">· by admin</span>` : ""}</td>
        <td>${o.quantity ?? 1}</td>
        <td>${o.totalCoins ?? o.priceCoins ?? 0}</td>
        <td>${date}</td>
        <td>—</td>
        <td>—</td>
        <td style="font-size:12px;">${o.returned ? "Returned" : "Deleted"} · ${o.refundedCoins ?? orderRefundAmount(o)} coins refunded</td>
      `;
        tbody.appendChild(tr);
        return;
      }
      const by = o.fulfilledBy || "";
      const byOptions = (ORDER_FULFILLERS.includes(by) || !by ? ORDER_FULFILLERS : [...ORDER_FULFILLERS, by])
        .map((n) => `<option value="${escapeHtml(n)}" ${n === by ? "selected" : ""}>${escapeHtml(n)}</option>`).join("");
      tr.innerHTML = `
        <td>${escapeHtml(o.playerName || "—")}</td>
        <td>${escapeHtml(o.itemName || "—")}${o.createdByAdmin ? ` <span style="font-size:11px; color:var(--ball);">· created by admin</span>` : ""}</td>
        <td>${o.quantity ?? 1}</td>
        <td>${o.totalCoins ?? o.priceCoins ?? 0}</td>
        <td>${date}</td>
        <td><input type="checkbox" data-toggle-fulfilled="${o.id}" ${o.fulfilled ? "checked" : ""} style="width:auto;"></td>
        <td><select data-fulfilled-by="${o.id}" data-prev="${escapeHtml(by)}" style="width:auto; padding:6px 8px; font-size:12.5px;"><option value="">—</option>${byOptions}</select></td>
        <td style="white-space:nowrap;"><button class="btn btn-ghost btn-sm" data-return-order="${o.id}" type="button">Returned</button> <button class="btn btn-danger btn-sm" data-delete-order="${o.id}" type="button">Delete</button></td>
      `;
      tbody.appendChild(tr);
    });
    tableEl.classList.remove("hidden");

    tbody.querySelectorAll("[data-toggle-fulfilled]").forEach((cb) => {
      cb.addEventListener("change", async () => {
        cb.disabled = true;
        try {
          await updateDoc(doc(db, "storeOrders", cb.dataset.toggleFulfilled), { fulfilled: cb.checked });
        } catch (err) {
          console.error(err);
          cb.checked = !cb.checked;
        } finally {
          cb.disabled = false;
        }
      });
    });

    // Picking who fulfilled it also marks the order fulfilled; picking "—" only clears the name.
    tbody.querySelectorAll("[data-fulfilled-by]").forEach((sel) => {
      sel.addEventListener("change", async () => {
        sel.disabled = true;
        try {
          const upd = { fulfilledBy: sel.value };
          if (sel.value) upd.fulfilled = true;
          await updateDoc(doc(db, "storeOrders", sel.dataset.fulfilledBy), upd);
          sel.dataset.prev = sel.value;
          if (sel.value) { const cb = sel.closest("tr").querySelector("[data-toggle-fulfilled]"); if (cb) cb.checked = true; }
        } catch (err) {
          console.error(err);
          sel.value = sel.dataset.prev;
        } finally {
          sel.disabled = false;
        }
      });
    });

    tbody.querySelectorAll("[data-delete-order],[data-return-order]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const returned = btn.hasAttribute("data-return-order");
        const o = orders.find((x) => x.id === (btn.dataset.deleteOrder || btn.dataset.returnOrder));
        if (!o) return;
        btn.disabled = true;
        try {
          if (await deleteStoreOrder(o, returned)) { initStoreOrdersTab(); return; }
        } catch (err) {
          console.error(err);
          const m = { ALREADY: "This order was already deleted.", ORDER_GONE: "This order no longer exists.", PLAYER_GONE: "This player no longer exists, so the coins can't be refunded. Nothing was changed.", NO_PLAYER: "This order has no player on it, so the coins can't be refunded. Nothing was changed." }[err.message];
          alert(m || "Couldn't refund the order. Nothing was changed. Try again.");
          if (err.message === "ALREADY" || err.message === "ORDER_GONE") { initStoreOrdersTab(); return; }
        }
        btn.disabled = false;
      });
    });
  } catch (err) {
    console.error(err);
    loadingEl.textContent = "Couldn't load orders.";
  }
}

// =========================================================================
// ---------------- Edit rank & playing side (existing players) ----------------
// Lets the admin set the playing side for players added before that field
// existed, give a player a tier from the list, or remove their rank so they
// show up as "not ranked yet" like a brand-new player. Stats/history are kept.
// =========================================================================

let editingRankPlayer = null; // { id, name, points (number|null) }

fillRankSelect($("ep-rank"), [
  { value: "keep", label: "Keep as is" },
  { value: "none", label: "Remove rank (unranked)" }
]);
$("ep-rank").addEventListener("change", () => {
  $("ep-points-field").classList.toggle("hidden", $("ep-rank").value !== "custom");
});

function openEditPlayerCard(playerId, name, side, points, team) {
  editingRankPlayer = { id: playerId, name, points: points === "" ? null : Number(points) };
  hideMsg($("edit-player-error"));
  $("ep-sub").textContent = `${name} — current rank: ${editingRankPlayer.points === null ? "not ranked yet" : editingRankPlayer.points + " pts"}`;
  $("ep-side").value = side || "";
  $("ep-team").checked = !!team;
  $("ep-rank").value = "keep";
  $("ep-points-field").classList.add("hidden");
  const card = $("edit-player-card");
  card.classList.remove("hidden");
  card.scrollIntoView({ behavior: "smooth", block: "center" });
}

$("edit-player-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const errEl = $("edit-player-error");
  hideMsg(errEl);
  if (!editingRankPlayer) return;

  const { id, name, points: currentPoints } = editingRankPlayer;
  const rankChoice = $("ep-rank").value;
  const update = { playingSide: $("ep-side").value, teamMember: $("ep-team").checked };

  if (rankChoice !== "keep") {
    let newPoints = null;
    if (rankChoice === "custom") {
      newPoints = parseInt($("ep-points").value, 10);
      if (Number.isNaN(newPoints) || newPoints < 0) {
        showMsg(errEl, "Enter valid custom points.");
        return;
      }
    } else if (rankChoice !== "none") {
      newPoints = TIER_START_POINTS[rankChoice];
    }
    if (newPoints !== currentPoints) {
      const msg = newPoints === null
        ? `Remove ${name}'s rank? They'll show as "not ranked yet" and disappear from the leaderboard. Their matches and history are kept.`
        : `Set ${name}'s rating to ${newPoints} (currently ${currentPoints === null ? "not ranked" : currentPoints})?`;
      if (!confirm(msg)) return;
      update.ratingPoints = newPoints;
    }
  }

  const btn = $("ep-btn");
  btn.disabled = true;
  btn.textContent = "Saving...";
  try {
    await updateDoc(doc(db, "players", id), update);
    $("edit-player-card").classList.add("hidden");
    editingRankPlayer = null;
    loadPlayers();
    loadMatchFormOptions();
  } catch (err) {
    console.error(err);
    showMsg(errEl, "Something went wrong saving. Try again.");
  } finally {
    btn.disabled = false;
    btn.textContent = "Save";
  }
});

// =========================================================================
// ---------------- Delete a tournament ----------------
// Removes the tournament and its teams. Recorded matches, rating history and
// coin transactions are NOT touched — points/coins already given stay.
// =========================================================================
async function deleteTournamentCompletely(tournamentId, name, btn) {
  let matchCount = 0;
  try {
    const snap = await getDocs(query(collection(db, "matches"), where("tournamentId", "==", tournamentId)));
    matchCount = snap.size;
  } catch (err) {
    console.error(err);
  }
  const warn = matchCount > 0
    ? `\n\nHeads up: ${matchCount} recorded match(es) belong to this tournament. Deleting it does NOT undo the points players already got from them, and coins already awarded stay too.`
    : "";
  if (!confirm(`Permanently delete "${name}"?\n\nThis removes the tournament, its teams and registrations. This CANNOT be undone.${warn}`)) return;

  btn.disabled = true;
  btn.textContent = "Deleting...";
  try {
    const teams = await fetchTeams(tournamentId);
    for (const tm of teams) {
      await deleteDoc(doc(db, "tournaments", tournamentId, "teams", tm.id));
    }
    const fixtures = await fetchFixtures(tournamentId);
    await deleteFixtures(tournamentId, fixtures.map((f) => f.id));
    await deleteDoc(doc(db, "tournaments", tournamentId));
    loadTournaments();
    loadTMTournamentSelect();
    loadMatchFormOptions();
    initCoinParticipationTab();
    initCoinAdvancementTab();
    initCoinPlacementTab();
  } catch (err) {
    console.error(err);
    alert(`Something went wrong deleting "${name}". Try again.`);
    btn.disabled = false;
    btn.textContent = "Delete";
  }
}

// =========================================================================
// ---------------- Edit an existing item's filters ----------------
// =========================================================================

let editingItemFiltersId = null;

function openEditItemFiltersCard(itemId, itemName, currentFilterIds) {
  editingItemFiltersId = itemId;
  hideMsg($("eif-error"));
  $("eif-sub").textContent = `Which filters should "${itemName}" show under?`;
  $("eif-list").innerHTML = filterCheckboxesHtml("eif-filter-checkbox", currentFilterIds);
  const card = $("edit-item-filters-card");
  card.classList.remove("hidden");
  card.scrollIntoView({ behavior: "smooth", block: "center" });
}

$("eif-btn").addEventListener("click", async () => {
  const errEl = $("eif-error");
  hideMsg(errEl);
  if (!editingItemFiltersId) return;

  const filterIds = Array.from($("eif-list").querySelectorAll('input[name="eif-filter-checkbox"]:checked')).map((cb) => cb.value);
  const btn = $("eif-btn");
  btn.disabled = true;
  btn.textContent = "Saving...";
  try {
    await updateDoc(doc(db, "marketItems", editingItemFiltersId), { filterIds });
    $("edit-item-filters-card").classList.add("hidden");
    editingItemFiltersId = null;
    loadMarketItems();
  } catch (err) {
    console.error(err);
    showMsg(errEl, "Something went wrong saving the filters. Try again.");
  } finally {
    btn.disabled = false;
    btn.textContent = "Save filters";
  }
});

// =========================================================================
// ---------------- Results: groups -> knockout -> points for everyone ----------------
// Scores are entered match by match; NO points move while doing that. Points
// are only written when the admin confirms at the end, for all players at once
// (all-or-nothing), then double-checked. See bracket.js for the logic.
// =========================================================================

const rsGc = () => groupCountOf(rs.tournament ? rs.tournament.totalTeams : 12); // 8 teams = 2 groups, 12 = 3, 16 = 4
const rs = { editingDraw: false, editingSemi: false, tid: null, tournament: null, teams: [], fixtures: [], playersById: new Map(), bracket: null, calc: null, busy: false };

const rsOk = (msg) => showMsg($("rs-success"), msg);
const rsErr = (msg) => showMsg($("rs-error"), msg);
const rsClear = () => { hideMsg($("rs-error")); hideMsg($("rs-success")); };
const rsPlayerName = (id) => (rs.playersById.get(id) || {}).name || "Unknown";
const rsName = (id) => escapeHtml(rsPlayerName(id));
const rsTeam = (players, number) =>
  `<span style="font-family:var(--font-mono); font-size:11px; color:var(--text-soft);">T${number}</span> ${players.map(rsName).join(" &amp; ")}`;
const rsTeamPlain = (t) => `T${t.teamNumber} — ${[t.player1Id, t.player2Id].map(rsPlayerName).join(" & ")}`;

async function initResultsTab() {
  const tournaments = await loadCoinTournamentSelect("rs-tournament");
  if (tournaments.length > 0) loadResults(tournaments[0].id);
}

$("rs-tournament").addEventListener("change", (e) => {
  if (e.target.value) loadResults(e.target.value);
});

async function loadResults(tid) {
  rs.tid = tid;
  rs.editingDraw = false;
  rs.editingSemi = false;
  rs.calc = null;
  rsClear();
  $("rs-loading").classList.remove("hidden");
  $("rs-body").classList.add("hidden");
  try {
    const [tSnap, teams, fixtures] = await Promise.all([
      getDoc(doc(db, "tournaments", tid)),
      fetchTeams(tid),
      fetchFixtures(tid)
    ]);
    if (!tSnap.exists()) { $("rs-loading").textContent = "Tournament not found."; return; }
    rs.tournament = { id: tid, ...tSnap.data() };
    rs.teams = teams;
    rs.fixtures = fixtures;
    // players who were a late no-show in this tournament, kept on the tournament so the Player View can count them cheaply (only written when it differs)
    const lateIds = [...new Set(fixtures.filter((f) => f.noShow === 1 || f.noShow === 2).flatMap((f) => (f.noShow === 1 ? f.team1Players : f.team2Players) || []).filter(Boolean))].sort();
    const savedLate = [...(rs.tournament.noShowIds || [])].sort();
    if (lateIds.join("|") !== savedLate.join("|")) {
      try { await updateDoc(doc(db, "tournaments", tid), { noShowIds: lateIds }); rs.tournament.noShowIds = lateIds; } catch (e) { console.error(e); }
    }
    const ids = new Set(fixturePlayerIds(fixtures));
    teams.forEach((tm) => { if (tm.player1Id) ids.add(tm.player1Id); if (tm.player2Id) ids.add(tm.player2Id); });
    const players = await fetchPlayersByIds([...ids]);
    rs.playersById = new Map(players.map((p) => [p.id, p]));
    renderResults();
    $("rs-loading").classList.add("hidden");
    $("rs-body").classList.remove("hidden");
  } catch (err) {
    console.error(err);
    $("rs-loading").classList.remove("hidden");
    $("rs-loading").textContent = "Couldn't load this tournament's results.";
  }
}

function rsFixtureRow(f, locked) {
  const dis = locked ? "disabled" : "";
  const input = (n, val) => `<input type="number" min="0" max="20" value="${val}" data-score="${n}" ${dis} style="width:58px; flex-shrink:0; padding:8px 6px; text-align:center; border-radius:8px; border:1.5px solid var(--border); background:var(--panel); color:var(--text); font-family:var(--font-mono); font-size:14px;">`;
  const line = (team, n, val) => `
    <div style="display:flex; align-items:center; gap:8px; margin-top:6px;">
      <div style="flex:1; min-width:0; font-size:13px;">${team}</div>
      ${input(n, val)}
    </div>`;
  return `
    <div data-fx-row="${f.id}" style="padding:12px 0; border-bottom:1px solid var(--border);">
      <div style="display:flex; justify-content:space-between; align-items:center;">
        <span style="font-family:var(--font-mono); font-size:11px; color:var(--text-soft);">#${f.order} · ${escapeHtml(f.label)}</span>
        ${f.done
          ? (f.kind === "walkover"
            ? (f.noShow
              ? `<span class="badge-pill bronze">✓ No-show (T${f.noShow === 1 ? f.team1Number : f.team2Number} late) · no points</span>`
              : '<span class="badge-pill silver">✓ Excused walkover · no points</span>')
            : f.forfeit || f.retired
              ? `<span class="badge-pill bronze">✓ Forfeit (T${(f.forfeit || f.retired) === 1 ? f.team1Number : f.team2Number})</span>`
              : '<span class="badge-pill gold">✓ Done</span>')
          : '<span class="badge-pill silver">To play</span>'}
      </div>
      ${line(rsTeam(f.team1Players, f.team1Number), 1, f.done ? f.score1 : "")}
      ${line(rsTeam(f.team2Players, f.team2Number), 2, f.done ? f.score2 : "")}
      ${locked ? "" : `<div style="display:flex; gap:12px; align-items:center; flex-wrap:wrap; margin-top:8px;">
        <button class="btn btn-ghost btn-sm" data-save-fx="${f.id}" type="button">Save result</button>
        <button class="link-btn" data-more-fx="${f.id}" type="button" style="font-size:12px;">Forfeit / walkover…</button>
      </div>
      <div class="hidden" data-more-block="${f.id}" style="margin-top:8px; padding:10px 12px; background:var(--panel-alt); border:1px solid var(--border); border-radius:var(--radius-sm);">
        <div style="font-size:12px; color:var(--text-soft); line-height:1.6; margin-bottom:8px;"><strong>Forfeit</strong> = a team didn't show up, left, or stopped mid-match without an accepted excuse: it's recorded as a 3-6 loss for that team and points apply like any played match.<br><strong>Excused walkover</strong> = an excuse you accept (injury, emergency): the other team wins 6-0 in the standings and nobody gets or loses points.<br><strong>No-show (late)</strong> = a team didn't arrive in time: same effect as an excused walkover (they lose the match in the standings, nobody gets or loses rating points) but it is recorded as a late no-show for those players.</div>
        <div style="display:flex; gap:8px; flex-wrap:wrap;">
          <button class="btn btn-ghost btn-sm" data-special-fx="${f.id}" data-mode="ff1" type="button">T${f.team1Number} forfeits</button>
          <button class="btn btn-ghost btn-sm" data-special-fx="${f.id}" data-mode="ff2" type="button">T${f.team2Number} forfeits</button>
          <button class="btn btn-ghost btn-sm" data-special-fx="${f.id}" data-mode="wo1" type="button">Excused: T${f.team1Number} wins</button>
          <button class="btn btn-ghost btn-sm" data-special-fx="${f.id}" data-mode="wo2" type="button">Excused: T${f.team2Number} wins</button>
          <button class="btn btn-ghost btn-sm" data-special-fx="${f.id}" data-mode="ns1" type="button">T${f.team1Number} no-show (late)</button>
          <button class="btn btn-ghost btn-sm" data-special-fx="${f.id}" data-mode="ns2" type="button">T${f.team2Number} no-show (late)</button>
        </div>
      </div>`}
    </div>`;
}

function rsStandingsTable(s) {
  const rows = s.rows.map((r, i) => {
    const q = s.complete && !s.unresolved && i < 2;
    return `<tr${q ? ' style="color:var(--ball);"' : ""}>
      <td>${i + 1}</td><td style="white-space:normal;">${rsTeam(r.players, r.teamNumber)}</td>
      <td>${r.played}</td><td>${r.wins}</td><td>${r.diff > 0 ? "+" : ""}${r.diff}</td></tr>`;
  }).join("");
  return `<table class="players"><thead><tr><th>#</th><th>Team</th><th>P</th><th>W</th><th>+/-</th></tr></thead><tbody>${rows}</tbody></table>`;
}

function rsGroupBlock(g, s, groupFixtures, locked) {
  const note = s.complete && !s.unresolved ? ' <span style="color:var(--ball); font-size:12px;">· top 2 qualify</span>' : "";
  return `<div style="margin-top:22px;">
    <h2 style="font-family:var(--font-display); font-weight:800; font-size:16px; margin:0 0 2px;">Group ${g}${note}</h2>
    ${rsStandingsTable(s)}
    ${groupFixtures.map((f) => rsFixtureRow(f, locked)).join("")}
  </div>`;
}

function rsDecisionsHtml(needs, eight) {
  return needs.map((n) => {
    if (n.type === "group") {
      const opts = n.rows.map((r) => `<option value="${r.teamId}">${escapeHtml(rsTeamPlain({ teamNumber: r.teamNumber, player1Id: r.players[0], player2Id: r.players[1] }))}</option>`).join("");
      return `<div class="msg info show" style="margin-top:14px;">
        <strong>Group ${n.group}: tie for the qualifying spots.</strong> The teams are level on wins, game difference and games won. Pick who finishes ${eight ? "1st, 2nd and 3rd" : "1st and 2nd"}.
        <div style="display:flex; gap:8px; flex-wrap:wrap; margin-top:10px;">
          <select class="team-slot-add-select" data-ov-first="${n.group}"><option value="">1st place…</option>${opts}</select>
          <select class="team-slot-add-select" data-ov-second="${n.group}"><option value="">2nd place…</option>${opts}</select>
          ${eight ? `<select class="team-slot-add-select" data-ov-third="${n.group}"><option value="">3rd place…</option>${opts}</select>` : ""}
          <button class="btn btn-primary btn-sm" data-save-group-ov="${n.group}" type="button">Save</button>
        </div></div>`;
    }
    if (n.type === "cross") {
      const labels = n.count === 3 ? ["Best", "Middle", "Weakest"] : ["Best", "2nd best"];
      const catName = { firsts: "group winners (1st place)", seconds: "2nd-place teams", thirds: "3rd-place teams" }[n.cat];
      const copts = n.rows.map((r) => `<option value="${r.teamId}">${escapeHtml(rsTeamPlain({ teamNumber: r.teamNumber, player1Id: r.players[0], player2Id: r.players[1] }))} · ${escapeHtml(rsTag(rs.bracket, r))}</option>`).join("");
      return `<div class="msg info show" style="margin-top:14px;">
        <strong>Tie between the ${catName}.</strong> They're level on wins, game difference and games won, so the order can't be decided automatically. Order them from best to weakest${n.cat === "thirds" ? " (only the best two advance)" : ""}.
        <div style="display:flex; gap:8px; flex-wrap:wrap; margin-top:10px;">
          ${labels.map((lb, i) => `<select class="team-slot-add-select" data-cross-sel="${n.cat}" data-pos="${i}"><option value="">${lb}…</option>${copts}</select>`).join("")}
          <button class="btn btn-primary btn-sm" data-save-cross="${n.cat}" type="button">Save</button>
        </div></div>`;
    }
    const opts = n.candidates.map((c) => `<option value="${c.id}">${escapeHtml(rsTeamPlain(c))}</option>`).join("");
    return `<div class="msg info show" style="margin-top:14px;">
      <strong>Knockout: tie for the best result.</strong> The winning margins are identical. Pick which team goes straight to the final.
      <div style="display:flex; gap:8px; flex-wrap:wrap; margin-top:10px;">
        <select class="team-slot-add-select" data-ov-bye><option value="">Choose…</option>${opts}</select>
        <button class="btn btn-primary btn-sm" data-save-bye-ov type="button">Save</button>
      </div></div>`;
  }).join("");
}

// Warn if teams were edited in Tournament Manager after the matches were generated.
function rsTeamsChanged() {
  const current = new Map(rs.teams.map((tm) => [tm.id, tm]));
  const key = (a, b) => [a, b].sort().join("|");
  return rs.fixtures.some((f) => [[f.team1Id, f.team1Players], [f.team2Id, f.team2Players]].some(([id, players]) => {
    const tm = current.get(id);
    if (!tm) return true;
    if (f.stage === "group" && tm.group !== f.group) return true;
    return key(tm.player1Id, tm.player2Id) !== key(players[0], players[1]);
  }));
}

// Knockout draw card: shows the pairings (default, or the hand-made draw) and lets the
// admin enter the draw made in another app. Only shown once all 3 groups are finished.
// Works for both 6 qualifiers (3 matches) and 8 qualifiers (4 quarter-finals).
const rsPosLabel = (br, r) => {
  const i = br.standings[r.group].rows.findIndex((x) => x.teamId === r.teamId);
  return `G${r.group} ${["1st", "2nd", "3rd", "4th"][i] || ""}`;
};
const rsTag = (br, r) => `${rsPosLabel(br, r)} · ${r.wins}W ${r.diff > 0 ? "+" : ""}${r.diff}`;

function rsDrawHtml(br) {
  if (!br.qualified || !br.koPlan) return "";
  const eight = br.qualifiers === 8 || br.groupCount === 2;
  const rowOf = (id) => br.qualified.find((r) => r.teamId === id);
  const tg = (id) => (eight && rowOf(id) ? ` <span style="font-size:11px; color:var(--text-soft);">(${escapeHtml(rsTag(br, rowOf(id)))})</span>` : "");
  const pairLine = (f, i) => `<div style="margin-top:8px; font-size:13px;">${i + 1}. ${rsTeam(f.team1Players, f.team1Number)}${tg(f.team1Id)} <span style="color:var(--text-soft);">vs</span> ${rsTeam(f.team2Players, f.team2Number)}${tg(f.team2Id)}</div>`;

  if (!rs.editingDraw) {
    return `<div class="msg info show" style="margin-top:14px;">
      <strong>Knockout draw</strong> <span style="color:var(--text-soft);">· ${br.customDraw ? "entered by hand" : (eight ? "default (by group results)" : "default (1st/2nd crossing)")}</span>
      ${br.koPlan.map(pairLine).join("")}
      <div style="display:flex; gap:8px; flex-wrap:wrap; margin-top:12px;">
        <button class="btn btn-ghost btn-sm" data-edit-draw type="button">Edit draw</button>
        ${br.customDraw ? '<button class="btn btn-ghost btn-sm" data-reset-draw type="button">Back to default draw</button>' : ""}
      </div></div>`;
  }

  const opts = [...br.qualified]
    .sort((a, b) => a.group - b.group || br.standings[a.group].rows.findIndex((x) => x.teamId === a.teamId) - br.standings[b.group].rows.findIndex((x) => x.teamId === b.teamId))
    .map((r) => ({ id: r.teamId, text: `${rsPosLabel(br, r)} · T${r.teamNumber} — ${r.players.map(rsPlayerName).join(" & ")}` }));
  const select = (attr, i, selected) => `<select class="team-slot-add-select" ${attr}="${i}" style="width:100%; margin-top:6px;">
    ${opts.map((o) => `<option value="${o.id}" ${o.id === selected ? "selected" : ""}>${escapeHtml(o.text)}</option>`).join("")}</select>`;
  return `<div class="msg info show" style="margin-top:14px;">
    <strong>Edit knockout draw</strong>
    <div style="font-size:12.5px; color:var(--text-soft); margin-top:4px;">Pair the ${br.qualified.length} qualified teams the way your draw came out — each team exactly once.${rs.fixtures.some((f) => f.stage !== "group") ? " The knockout matches already created (and their results) will be deleted so they can be generated again." : ""}</div>
    ${br.koPlan.map((f, i) => `<div style="margin-top:12px;"><span style="font-size:12px; color:var(--text-soft);">Match ${i + 1}</span>
      ${select("data-draw-a", i, f.team1Id)}${select("data-draw-b", i, f.team2Id)}</div>`).join("")}
    <div style="display:flex; gap:8px; flex-wrap:wrap; margin-top:14px;">
      <button class="btn btn-primary btn-sm" data-save-draw type="button">Save draw</button>
      <button class="btn btn-ghost btn-sm" data-cancel-draw type="button">Cancel</button>
    </div></div>`;
}

// "How many teams qualify?" — shown once the 3 groups are finished.
function rsQualifiersHtml(br, needChoice) {
  const eight = br.qualifiers === 8;
  const six = !eight && !needChoice;
  const btn = (n, on) => `<button class="btn btn-sm ${on ? "btn-primary" : "btn-ghost"}" data-set-qual="${n}" type="button">${n} teams</button>`;
  return `<div class="msg info show" style="margin-top:14px;">
    <strong>How many teams qualify for the knockout?</strong>${needChoice ? ' <span style="color:var(--ball);">Choose to continue.</span>' : ""}
    <div style="font-size:12.5px; color:var(--text-soft); margin-top:4px;">6 teams = the top 2 of each group (3 knockout matches, then semi-final and final). 8 teams = the top 2 of each group + the best two 3rd-place teams (4 quarter-finals, 2 semi-finals, final). Changing it later deletes the knockout matches already created.</div>
    <div style="display:flex; gap:8px; margin-top:10px;">${btn(6, six)}${btn(8, eight)}</div></div>`;
}

// Semi-final draw card (8-team flow): shows the planned semi-finals and lets the admin
// pair the 4 quarter-final winners by hand, like the quarter-final draw.
function rsSemiDrawHtml(br) {
  if (!br.semiPlan || !br.semiWinners) return "";
  const pairLine = (f, i) => `<div style="margin-top:8px; font-size:13px;">${i + 1}. ${rsTeam(f.team1Players, f.team1Number)} <span style="color:var(--text-soft);">vs</span> ${rsTeam(f.team2Players, f.team2Number)}</div>`;
  const hasSemis = rs.fixtures.some((f) => ["sf-1", "sf-2", "final", "third"].includes(f.id));
  const semiRule = br.groupCount === 4 ? "QF1 winner v QF2 winner, QF3 winner v QF4 winner" : "QF1 winner v QF4 winner, QF2 winner v QF3 winner";

  if (!rs.editingSemi) {
    return `<div class="msg info show" style="margin-top:14px;">
      <strong>Semi-final draw</strong> <span style="color:var(--text-soft);">· ${br.customSemi ? "entered by hand" : "default (${semiRule})"}</span>
      ${br.semiPlan.map(pairLine).join("")}
      <div style="display:flex; gap:8px; flex-wrap:wrap; margin-top:12px;">
        <button class="btn btn-ghost btn-sm" data-edit-semi type="button">Edit draw</button>
        ${br.customSemi ? '<button class="btn btn-ghost btn-sm" data-reset-semi type="button">Back to default draw</button>' : ""}
      </div></div>`;
  }

  const opts = br.semiWinners.map((tm) => ({ id: tm.id, text: rsTeamPlain(tm) }));
  const select = (attr, i, selected) => `<select class="team-slot-add-select" ${attr}="${i}" style="width:100%; margin-top:6px;">
    ${opts.map((o) => `<option value="${o.id}" ${o.id === selected ? "selected" : ""}>${escapeHtml(o.text)}</option>`).join("")}</select>`;
  return `<div class="msg info show" style="margin-top:14px;">
    <strong>Edit semi-final draw</strong>
    <div style="font-size:12.5px; color:var(--text-soft); margin-top:4px;">Pair the 4 quarter-final winners the way the semi-finals are really played — each team exactly once.${hasSemis ? " The semi-final matches already created (and the final / 3rd place match, with their results) will be deleted so they can be generated again." : ""}</div>
    ${br.semiPlan.map((f, i) => `<div style="margin-top:12px;"><span style="font-size:12px; color:var(--text-soft);">Semi-final ${i + 1}</span>
      ${select("data-semi-a", i, f.team1Id)}${select("data-semi-b", i, f.team2Id)}</div>`).join("")}
    <div style="display:flex; gap:8px; flex-wrap:wrap; margin-top:14px;">
      <button class="btn btn-primary btn-sm" data-save-semi type="button">Save draw</button>
      <button class="btn btn-ghost btn-sm" data-cancel-semi type="button">Cancel</button>
    </div></div>`;
}

function renderResults() {
  const t = rs.tournament;
  const applied = !!t.pointsApplied;
  const overrides = t.bracketOverrides || {};
  const fixtures = rs.fixtures;
  let html = "";

  if (applied) {
    const when = t.appliedAt && t.appliedAt.toDate ? t.appliedAt.toDate().toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" }) : "—";
    html += `<div class="msg success show">Points for this tournament were calculated and saved (${escapeHtml(when)}). The results are locked.</div>
      <div style="display:flex; gap:8px; flex-wrap:wrap; margin-bottom:12px;">
        <button class="btn btn-ghost btn-sm" id="rs-verify-btn" type="button">Verify saved points</button>
        <button class="btn btn-danger btn-sm" id="rs-undo-btn" type="button">Undo tournament points</button>
      </div>
      <div id="rs-verify-out"></div>
      <h2 style="font-family:var(--font-display); font-weight:800; font-size:16px; margin:16px 0 0;">Results image</h2>
      <p class="sub" style="margin:2px 0 0;">The podium and every player's points, for Instagram.</p>
      ${rsImageButtonsHtml()}`;
  }

  if (fixtures.length === 0) {
    const gc = rsGc();
    const { blocking, warnings } = checkReadiness(rs.teams, rs.playersById, gc);
    html += `<p class="sub" style="margin-bottom:10px;">No matches yet. They're created from the teams and groups set in Tournament Manager.</p>
      ${blocking.length ? `<div class="msg error show" style="white-space:pre-line;">${blocking.map(escapeHtml).join("\n")}</div>` : `<div class="msg success show">All ${gc * 4} teams are in place — ready to create the group matches.</div>`}
      ${warnings.length ? `<div class="msg info show" style="white-space:pre-line;">${warnings.map(escapeHtml).join("\n")}</div>` : ""}
      <button class="btn btn-primary" id="rs-generate-groups" type="button" ${blocking.length ? "disabled" : ""}>Generate group matches (${gc * 6})</button>`;
  } else {
    const gc = rsGc();
    const groupNums = Array.from({ length: gc }, (_, i) => i + 1);
    const br = deriveBracket(fixtures, overrides, gc);
    rs.bracket = br;
    if (!applied && rsTeamsChanged()) {
      html += '<div class="msg error show">The teams or groups were changed after these matches were generated. Use "Reset all matches" and generate them again so the matches match the teams.</div>';
    }
    if (!applied) {
      const groupsDone = groupNums.every((g) => br.standings[g].complete);
      const needChoice = gc === 3 && groupsDone && overrides.qualifiers === undefined && !fixtures.some((f) => f.stage !== "group");
      const label = br.next ? { ko: "knockout matches (3)", semi: "semi-final", final: br.hasThirdFlow ? "final + 3rd place match" : "final", qf: "quarter-finals (4)", sf: "semi-finals (2)" }[br.next.stage] : null;
      if (groupsDone && gc === 3) html += rsQualifiersHtml(br, needChoice);
      html += `<div style="display:flex; gap:8px; flex-wrap:wrap; margin:6px 0 4px;">
        ${label ? `<button class="btn btn-primary btn-sm" id="rs-generate-next" type="button" ${needChoice ? "disabled" : ""}>Generate ${label}</button>` : ""}
        <button class="btn btn-ghost btn-sm" id="rs-reset" type="button" style="color:var(--danger);">Reset all matches</button>
      </div>`;
      html += rsDecisionsHtml(br.needs, gc === 3 && br.qualifiers === 8);
      html += rsDrawHtml(br);
      html += rsSemiDrawHtml(br);
    }
    groupNums.forEach((g) => {
      html += rsGroupBlock(g, br.standings[g], fixtures.filter((f) => f.stage === "group" && f.group === g), applied);
    });
    const later = fixtures.filter((f) => f.stage !== "group");
    if (later.length) {
      html += `<div style="margin-top:22px;"><h2 style="font-family:var(--font-display); font-weight:800; font-size:16px; margin:0;">Knockout</h2>${later.map((f) => rsFixtureRow(f, applied)).join("")}</div>`;
    }
    if (!applied && br.hasThirdFlow) {
      if (br.thirdPlan) {
        html += `<div style="margin-top:14px;"><button class="btn btn-ghost btn-sm" id="rs-add-third" type="button">Add 3rd place match</button>
          <div class="hint" style="margin-top:6px;">The 3rd place match is part of the tournament (played before the final). Add it back if you removed it. A team that doesn't show up forfeits it.</div></div>`;
      } else if (br.hasThird) {
        html += `<div style="margin-top:14px;"><button class="btn btn-ghost btn-sm" id="rs-remove-third" type="button" style="color:var(--danger);">Remove 3rd place match</button>
          <div class="hint" style="margin-top:6px;">Can't be played? Remove it — both semi-final losers then share 3rd place and it doesn't count for points.</div></div>`;
      }
    }
    if (br.placement) {
      const p = br.placement;
      const line = (icon, team) => `<br>${icon} ${escapeHtml(rsTeamPlain(team))}`;
      html += `<div class="msg success show" style="margin-top:18px;"><strong>Final result</strong>
        ${line("🥇", p.champion)}${line("🥈", p.runnerUp)}${p.third ? line("🥉", p.third) : ""}${p.fourth ? line("4th", p.fourth) : ""}${p.jointThird ? p.jointThird.map((x) => line("🥉", x)).join("") + '<br><span style="font-size:12px; color:var(--text-soft);">(no 3rd place match — shared 3rd place)</span>' : ""}</div>`;
    }
    if (!applied) {
      const expectedTotal = gc * 6 + (gc === 3 ? (br.qualifiers === 8 ? 7 : 5) : br.knockoutCount) + (br.hasThirdFlow && br.hasThird ? 1 : 0);
      const allDone = fixtures.length === expectedTotal && fixtures.every((f) => f.done);
      html += `<div style="margin-top:26px; padding-top:18px; border-top:1px solid var(--border);">
        <h2 style="font-family:var(--font-display); font-weight:800; font-size:16px; margin:0 0 4px;">Calculate points</h2>
        <p class="sub" style="margin-bottom:12px;">You'll see a preview first. Nothing is saved to the players until you confirm.${allDone ? "" : ` Available once all ${expectedTotal} matches have a result.${br.hasThird ? " (Not playing the 3rd place match? Remove it above.)" : ""}`}</p>
        <button class="btn btn-primary" id="rs-preview-btn" type="button" ${allDone ? "" : "disabled"}>Calculate points (preview)</button>
        <div id="rs-preview" style="margin-top:14px;"></div>
      </div>`;
    }
  }
  $("rs-body").innerHTML = html;
}

// One click handler for the whole tab (set up once, so re-rendering never stacks listeners)
$("rs-body").addEventListener("click", (e) => {
  const t = e.target;
  if (rs.busy) return;
  let el;
  if ((el = t.closest("[data-save-fx]"))) rsSaveFixture(el.dataset.saveFx);
  else if ((el = t.closest("[data-more-fx]"))) { const b = document.querySelector(`[data-more-block="${el.dataset.moreFx}"]`); if (b) b.classList.toggle("hidden"); }
  else if ((el = t.closest("[data-special-fx]"))) rsSaveSpecial(el.dataset.specialFx, el.dataset.mode);
  else if (t.closest("#rs-generate-groups")) rsGenerateGroups();
  else if (t.closest("#rs-generate-next")) rsGenerateNext();
  else if (t.closest("#rs-reset")) rsResetAll();
  else if ((el = t.closest("[data-save-group-ov]"))) rsSaveGroupOverride(el.dataset.saveGroupOv);
  else if (t.closest("[data-save-bye-ov]")) rsSaveByeOverride();
  else if ((el = t.closest("[data-save-cross]"))) rsSaveCross(el.dataset.saveCross);
  else if ((el = t.closest("[data-set-qual]"))) rsSetQualifiers(Number(el.dataset.setQual));
  else if (t.closest("#rs-add-third")) rsAddThird();
  else if (t.closest("#rs-remove-third")) rsRemoveThird();
  else if (t.closest("[data-edit-draw]")) { rs.editingDraw = true; renderResults(); }
  else if (t.closest("[data-cancel-draw]")) { rs.editingDraw = false; renderResults(); }
  else if (t.closest("[data-save-draw]")) rsSaveDraw();
  else if (t.closest("[data-reset-draw]")) rsResetDraw();
  else if (t.closest("[data-edit-semi]")) { rs.editingSemi = true; renderResults(); }
  else if (t.closest("[data-cancel-semi]")) { rs.editingSemi = false; renderResults(); }
  else if (t.closest("[data-save-semi]")) rsSaveSemiDraw();
  else if (t.closest("[data-reset-semi]")) rsResetSemiDraw();
  else if ((el = t.closest("[data-rs-image]"))) makeResultsImage(el.dataset.rsImage);
  else if (t.closest("#rs-preview-btn")) rsPreview();
  else if (t.closest("#rs-apply-btn")) rsApply();
  else if (t.closest("#rs-verify-btn")) rsVerify();
  else if (t.closest("#rs-undo-btn")) rsUndo();
});

async function rsRun(fn) {
  rs.busy = true;
  try { await fn(); } finally { rs.busy = false; }
}

async function rsGenerateGroups() {
  rsClear();
  const gc = rsGc();
  const { blocking } = checkReadiness(rs.teams, rs.playersById, gc);
  if (blocking.length) { rsErr(blocking.join("\n")); return; }
  if (!confirm(`Create the ${gc * 6} group matches now?\n\nMake sure the teams and groups are final — if you change a team later you'll need to reset the matches and generate them again.`)) return;
  await rsRun(async () => {
    try {
      await createFixtures(rs.tid, generateGroupFixtures(rs.teams, gc));
      await loadResults(rs.tid);
      rsOk("Group matches created. Enter each result as it's played.");
    } catch (err) {
      console.error(err);
      rsErr("Something went wrong creating the matches. Try again.");
    }
  });
}

async function rsGenerateNext() {
  rsClear();
  const br = rs.bracket;
  if (!br || !br.next) return;
  await rsRun(async () => {
    try {
      await createFixtures(rs.tid, br.next.fixtures);
      await loadResults(rs.tid);
      rsOk("Matches created.");
    } catch (err) {
      console.error(err);
      rsErr("Something went wrong creating the matches. Try again.");
    }
  });
}

async function rsResetAll() {
  rsClear();
  if (!confirm("Delete ALL generated matches and their results for this tournament?\n\nPlayers' points are not affected (they're only added at the very end).")) return;
  await rsRun(async () => {
    try {
      await deleteFixtures(rs.tid, rs.fixtures.map((f) => f.id));
      await saveOverrides(rs.tid, null);
      await loadResults(rs.tid);
      rsOk("All matches were deleted.");
    } catch (err) {
      console.error(err);
      rsErr("Something went wrong resetting the matches. Try again.");
    }
  });
}

// Deleting later rounds is only needed when an earlier change alters who plays in them.
function rsConfirmStale(staleIds) {
  const names = staleIds.map((id) => (rs.fixtures.find((f) => f.id === id) || {}).label || id).join(", ");
  return confirm(`This changes who plays in the later rounds. These matches (and their results) will be deleted so you can generate them again:\n\n${names}\n\nContinue?`);
}

async function rsSaveFixture(fxId) {
  rsClear();
  const row = document.querySelector(`[data-fx-row="${fxId}"]`);
  if (!row) return;
  const s1 = parseInt(row.querySelector('[data-score="1"]').value, 10);
  const s2 = parseInt(row.querySelector('[data-score="2"]').value, 10);
  if (Number.isNaN(s1) || Number.isNaN(s2) || s1 < 0 || s2 < 0) { rsErr("Enter both scores as numbers."); return; }
  if (s1 === s2) { rsErr("A set can't end in a tie — one team has to win."); return; }
  const hi = Math.max(s1, s2), lo = Math.min(s1, s2);
  const usual = (hi === 6 && lo <= 4) || (hi === 7 && (lo === 5 || lo === 6));
  if (!usual && !confirm(`${s1}-${s2} isn't a usual score for one set (first to 6). Save it anyway?`)) return;

  const updated = rs.fixtures.map((f) => (f.id === fxId ? { ...f, score1: s1, score2: s2, done: true } : f));
  const br = deriveBracket(updated, rs.tournament.bracketOverrides || {}, rsGc());
  if (br.staleIds.length && !rsConfirmStale(br.staleIds)) return;

  await rsRun(async () => {
    try {
      await saveFixtureScore(rs.tid, fxId, s1, s2);
      if (br.staleIds.length) await deleteFixtures(rs.tid, br.staleIds);
      await loadResults(rs.tid);
      rsOk("Result saved.");
    } catch (err) {
      console.error(err);
      rsErr("Something went wrong saving that result. Try again.");
    }
  });
}

// Forfeit / excused walkover (the normal "Save result" is unchanged).
//  ff1 / ff2 : that team didn't show up, left, or stopped mid-match without an accepted excuse
//              -> recorded as a 3-6 loss for it; points apply like any played match
//  wo1 / wo2 : an excuse you accept (injury, emergency): the team named in the button wins
//              6-0 in the standings / bracket and NOBODY gets or loses points
//  ns1 / ns2 : that team didn't arrive in time -> same as a walkover (the other team wins 6-0,
//              no points for anyone) and recorded as a late no-show for that team's players
async function rsSaveSpecial(fxId, mode) {
  rsClear();
  const f = rs.fixtures.find((x) => x.id === fxId);
  if (!f) return;
  const tn = (side) => `T${side === 1 ? f.team1Number : f.team2Number}`;
  let s1, s2, extra;

  if (mode === "ff1" || mode === "ff2") {
    const l = mode === "ff1" ? 1 : 2;
    const w = l === 1 ? 2 : 1;
    if (!confirm(`${tn(l)} forfeits (didn't show up / left / stopped without an accepted excuse).\n\nRecorded as a 3-6 loss for ${tn(l)} and a win for ${tn(w)}. Points apply like any played match.\n\nSave?`)) return;
    s1 = l === 1 ? 3 : 6; s2 = l === 1 ? 6 : 3;
    extra = { forfeit: l };
  } else if (mode === "ns1" || mode === "ns2") {
    const l = mode === "ns1" ? 1 : 2;
    const w = l === 1 ? 2 : 1;
    if (!confirm(`${tn(l)} didn't arrive in time (late no-show).\n\n${tn(w)} wins 6-0 in the standings and the bracket, but NO points are given or taken for anyone. The match counts as a late no-show for the players of ${tn(l)}.\n\nSave?`)) return;
    s1 = w === 1 ? 6 : 0; s2 = w === 1 ? 0 : 6;
    extra = { kind: "walkover", noShow: l };
  } else {
    const w = mode === "wo1" ? 1 : 2;
    if (!confirm(`Excused walkover: ${tn(w)} wins without a real match (the other team has an excuse you accept, e.g. injury).\n\nIn the standings and the bracket it counts as a 6-0 win, but NO points are given or taken for anyone.\n\nSave?`)) return;
    s1 = w === 1 ? 6 : 0; s2 = w === 1 ? 0 : 6;
    extra = { kind: "walkover" };
  }

  const updated = rs.fixtures.map((x) => (x.id === fxId ? { ...x, score1: s1, score2: s2, done: true, kind: extra.kind ?? null, forfeit: extra.forfeit ?? null, noShow: extra.noShow ?? null } : x));
  const br = deriveBracket(updated, rs.tournament.bracketOverrides || {}, rsGc());
  if (br.staleIds.length && !rsConfirmStale(br.staleIds)) return;

  await rsRun(async () => {
    try {
      await saveFixtureScore(rs.tid, fxId, s1, s2, extra);
      if (br.staleIds.length) await deleteFixtures(rs.tid, br.staleIds);
      await loadResults(rs.tid);
      rsOk(extra.noShow ? "No-show saved — no points for this match; the late team is recorded." : extra.kind === "walkover" ? "Excused walkover saved — no points for this match." : "Forfeit saved.");
    } catch (err) {
      console.error(err);
      rsErr("Something went wrong saving that result. Try again.");
    }
  });
}

async function rsSaveOverrides(overrides) {
  const br = deriveBracket(rs.fixtures, overrides, rsGc());
  if (br.staleIds.length && !rsConfirmStale(br.staleIds)) return;
  await rsRun(async () => {
    try {
      await saveOverrides(rs.tid, overrides);
      if (br.staleIds.length) await deleteFixtures(rs.tid, br.staleIds);
      await loadResults(rs.tid);
      rsOk("Saved.");
    } catch (err) {
      console.error(err);
      rsErr("Something went wrong saving that choice. Try again.");
    }
  });
}

async function rsSaveDraw() {
  rsClear();
  const n = rs.bracket.koPlan.length;
  const picks = Array.from({ length: n }, (_, i) => ({
    a: document.querySelector(`[data-draw-a="${i}"]`).value,
    b: document.querySelector(`[data-draw-b="${i}"]`).value
  }));
  const ids = picks.flatMap((p) => [p.a, p.b]);
  if (ids.some((id) => !id) || new Set(ids).size !== n * 2) { rsErr(`Pair all ${n * 2} qualified teams, each one exactly once.`); return; }
  await rsSaveOverrides({ ...(rs.tournament.bracketOverrides || {}), ko: picks });
}

async function rsResetDraw() {
  rsClear();
  const ov = { ...(rs.tournament.bracketOverrides || {}) };
  delete ov.ko;
  await rsSaveOverrides(ov);
}

async function rsSaveGroupOverride(g) {
  rsClear();
  const first = document.querySelector(`[data-ov-first="${g}"]`).value;
  const second = document.querySelector(`[data-ov-second="${g}"]`).value;
  const thirdEl = document.querySelector(`[data-ov-third="${g}"]`);
  const picks = thirdEl ? [first, second, thirdEl.value] : [first, second];
  if (picks.some((x) => !x) || new Set(picks).size !== picks.length) { rsErr(thirdEl ? "Pick three different teams for 1st, 2nd and 3rd." : "Pick two different teams for 1st and 2nd."); return; }
  const ov = { ...(rs.tournament.bracketOverrides || {}) };
  ov.groups = { ...(ov.groups || {}), [g]: picks };
  await rsSaveOverrides(ov);
}

async function rsSaveByeOverride() {
  rsClear();
  const id = document.querySelector("[data-ov-bye]").value;
  if (!id) { rsErr("Pick a team."); return; }
  await rsSaveOverrides({ ...(rs.tournament.bracketOverrides || {}), bye: id });
}

async function rsSaveSemiDraw() {
  rsClear();
  const picks = [0, 1].map((i) => ({
    a: document.querySelector(`[data-semi-a="${i}"]`).value,
    b: document.querySelector(`[data-semi-b="${i}"]`).value
  }));
  const ids = picks.flatMap((p) => [p.a, p.b]);
  if (ids.some((id) => !id) || new Set(ids).size !== 4) { rsErr("Pair the 4 quarter-final winners, each one exactly once."); return; }
  await rsSaveOverrides({ ...(rs.tournament.bracketOverrides || {}), sf: picks });
}

async function rsResetSemiDraw() {
  rsClear();
  const ov = { ...(rs.tournament.bracketOverrides || {}) };
  delete ov.sf;
  await rsSaveOverrides(ov);
}

async function rsSaveCross(cat) {
  rsClear();
  const ids = Array.from(document.querySelectorAll(`[data-cross-sel="${cat}"]`)).map((s) => s.value);
  if (ids.some((x) => !x) || new Set(ids).size !== ids.length) { rsErr("Pick a different team for each position."); return; }
  const ov = { ...(rs.tournament.bracketOverrides || {}) };
  ov.cross = { ...(ov.cross || {}), [cat]: ids };
  await rsSaveOverrides(ov);
}

// 6 or 8 qualifying teams. Switching deletes the knockout matches already created
// (the group matches and their results are never touched).
async function rsSetQualifiers(n) {
  rsClear();
  const ov0 = rs.tournament.bracketOverrides || {};
  const cur = ov0.qualifiers === 8 ? 8 : 6;
  const changed = n !== cur;
  if (!changed && ov0.qualifiers !== undefined) return;
  const later = rs.fixtures.filter((f) => f.stage !== "group");
  if (changed && later.length && !confirm(`Switch to ${n} qualifying teams?\n\nThe knockout matches already created (and their results) will be deleted so they can be generated again:\n\n${later.map((f) => f.label).join(", ")}\n\nThe group matches are not touched.`)) return;
  const ov = { ...ov0, qualifiers: n };
  if (changed) { delete ov.ko; delete ov.bye; delete ov.sf; }
  await rsRun(async () => {
    try {
      await saveOverrides(rs.tid, ov);
      if (changed && later.length) await deleteFixtures(rs.tid, later.map((f) => f.id));
      await loadResults(rs.tid);
      rsOk(`${n} teams qualify.`);
    } catch (err) {
      console.error(err);
      rsErr("Something went wrong saving that choice. Try again.");
    }
  });
}

async function rsAddThird() {
  rsClear();
  const br = rs.bracket;
  if (!br || !br.thirdPlan) return;
  await rsRun(async () => {
    try {
      await createFixtures(rs.tid, [br.thirdPlan]);
      await loadResults(rs.tid);
      rsOk("3rd place match added. Enter its result, or remove it if you don't play it.");
    } catch (err) {
      console.error(err);
      rsErr("Something went wrong adding the match. Try again.");
    }
  });
}

async function rsRemoveThird() {
  rsClear();
  const f = rs.fixtures.find((x) => x.id === "third");
  if (!f) return;
  if (!confirm("Remove the 3rd place match?" + (f.done ? "\n\nIts result will be deleted too." : "") + "\n\nIt won't count for points.")) return;
  await rsRun(async () => {
    try {
      await deleteFixtures(rs.tid, ["third"]);
      await loadResults(rs.tid);
      rsOk("3rd place match removed.");
    } catch (err) {
      console.error(err);
      rsErr("Something went wrong removing the match. Try again.");
    }
  });
}

// ---------------- Results image (Instagram post / story) ----------------
// Same look as the groups picture: the podium (champions, runner-up, 3rd place) and every player's
// points after the tournament. Made in the browser (canvas) — nothing is uploaded anywhere.
function resultsImageData(placement, rows) {
  const teamNames = (tm) => [tm.player1Id, tm.player2Id].filter(Boolean).map(rsPlayerName).join(" & ");
  const podium = [];
  if (placement) {
    podium.push({ place: 1, label: "CHAMPIONS", teams: [teamNames(placement.champion)] });
    podium.push({ place: 2, label: "RUNNER-UP", teams: [teamNames(placement.runnerUp)] });
    const thirds = placement.third ? [placement.third] : (placement.jointThird || []);
    if (thirds.length) podium.push({ place: 3, label: thirds.length > 1 ? "SHARED 3RD PLACE" : "THIRD PLACE", teams: thirds.map(teamNames) });
  }
  // position of a tier on the ladder (bronze_1 ... elite) so a promotion / drop can be told apart
  const tierPos = (pts) => { const [f, l] = tierFromPoints(pts).split("_"); return RANK_FAMILIES.indexOf(f) * 10 + (Number(l) || 0); };
  const players = rows.map((r) => ({
    name: r.name || "—",
    family: playerRankFamily({ ratingPoints: r.after }),
    tier: tierLabel(tierFromPoints(r.after)),
    move: Math.sign(tierPos(r.after) - tierPos(r.before)), // 1 = moved up a tier, -1 = dropped, 0 = same tier
    before: Math.round(r.before),
    after: Math.round(r.after),
    delta: r.after - r.before,
    protection: r.protection || 0 // part of the change that came from the protection top-up
  })).sort((x, y) => y.delta - x.delta);
  players.promoted = players.filter((p) => p.move > 0).length;
  players.dropped = players.filter((p) => p.move < 0).length;
  return { name: rs.tournament.name || "", meta: [rs.tournament.dateLabel, rs.tournament.location].filter(Boolean).join("  ·  "), podium, players };
}

async function drawResultsImage(canvas, data, format) {
  if (typeof document !== "undefined" && document.fonts && document.fonts.load) {
    await Promise.all(["900 40px Cairo", "700 24px Cairo", "600 24px Cairo", "700 22px 'Space Mono'"].map((f) => document.fonts.load(f).catch(() => null)));
  }
  const story = format === "story";
  const W = 1080, H = story ? 1920 : 1350;
  const SHIFT = story ? 190 : 0; // stories: keep the content away from Instagram's top and bottom bars
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext("2d");
  const LIME = "#c9f24c", TEXT = "#f5f3ea", SOFT = "rgba(245,243,234,0.58)", FAINT = "rgba(245,243,234,0.38)", GOLD = "#e3b74e", SILVER = "#b9c2c8", BRONZE = "#b98a5a", RED = "#e0654f";
  const PLACE_COLOR = { 1: GOLD, 2: SILVER, 3: BRONZE };
  const round = (x, y, w, h, r) => {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  };
  const fit = (text, maxW) => {
    if (ctx.measureText(text).width <= maxW) return text;
    let s = text;
    while (s.length > 1 && ctx.measureText(s + "…").width > maxW) s = s.slice(0, -1);
    return s.trimEnd() + "…";
  };

  // background: black with a soft lime glow at the top and a faint court outline (same as the groups picture)
  ctx.fillStyle = "#000";
  ctx.fillRect(0, 0, W, H);
  const glow = ctx.createRadialGradient(W / 2, -60, 40, W / 2, -60, 780);
  glow.addColorStop(0, "rgba(201,242,76,0.17)");
  glow.addColorStop(1, "rgba(201,242,76,0)");
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, W, H);
  ctx.strokeStyle = "rgba(245,243,234,0.07)";
  ctx.lineWidth = 2;
  round(22, 22, W - 44, H - 44, 38);
  ctx.stroke();

  // header
  ctx.direction = "ltr";
  ctx.textAlign = "left";
  ctx.font = "900 58px Cairo, sans-serif";
  ctx.fillStyle = TEXT;
  ctx.fillText("PADEL", 64, 114 + SHIFT);
  const pw = ctx.measureText("PADEL").width;
  ctx.fillStyle = LIME;
  ctx.fillText("X", 64 + pw + 4, 114 + SHIFT);
  ctx.textAlign = "right";
  ctx.font = "700 24px 'Space Mono', monospace";
  ctx.fillStyle = LIME;
  ctx.fillText("FINAL RESULTS", W - 64, 100 + SHIFT);
  ctx.textAlign = "left";
  let size = 52;
  ctx.font = `900 ${size}px Cairo, sans-serif`;
  while (size > 30 && ctx.measureText(data.name).width > W - 128) { size -= 2; ctx.font = `900 ${size}px Cairo, sans-serif`; }
  ctx.fillStyle = TEXT;
  ctx.fillText(data.name, 64, 196 + SHIFT);
  if (data.meta) {
    ctx.font = "600 26px Cairo, sans-serif";
    ctx.fillStyle = SOFT;
    ctx.fillText(fit(data.meta, W - 128), 64, 238 + SHIFT);
  }

  const X = 48, CW = W - 96;
  let y = 276 + SHIFT;

  // podium: champions (wide card), then runner-up and 3rd place side by side
  const medal = (cx, cy, r, place) => {
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.fillStyle = PLACE_COLOR[place];
    ctx.fill();
    ctx.fillStyle = "#000";
    ctx.textAlign = "center";
    ctx.font = `900 ${Math.round(r * 1.15)}px Cairo, sans-serif`;
    ctx.fillText(String(place), cx, cy + r * 0.42);
  };
  const champ = data.podium.find((p) => p.place === 1);
  if (champ) {
    const h = story ? 176 : 150;
    ctx.fillStyle = "#141414";
    round(X, y, CW, h, 28);
    ctx.fill();
    ctx.strokeStyle = "rgba(227,183,78,0.65)";
    ctx.lineWidth = 3;
    ctx.stroke();
    medal(X + 70, y + h / 2, 34, 1);
    ctx.textAlign = "left";
    ctx.font = "700 22px 'Space Mono', monospace";
    ctx.fillStyle = GOLD;
    ctx.fillText(champ.label, X + 128, y + 46);
    let fs = 46;
    ctx.font = `900 ${fs}px Cairo, sans-serif`;
    while (fs > 26 && ctx.measureText(champ.teams[0]).width > CW - 128 - 36) { fs -= 2; ctx.font = `900 ${fs}px Cairo, sans-serif`; }
    ctx.fillStyle = TEXT;
    ctx.fillText(champ.teams[0], X + 128, y + h / 2 + 34);
    y += h + 14;
  }
  const rest = data.podium.filter((p) => p.place !== 1);
  if (rest.length) {
    const h = story ? 140 : 118;
    const w = rest.length === 1 ? CW : (CW - 14) / 2;
    rest.forEach((p, i) => {
      const x = X + i * (w + 14);
      ctx.fillStyle = "#141414";
      round(x, y, w, h, 24);
      ctx.fill();
      ctx.strokeStyle = "rgba(245,243,234,0.09)";
      ctx.lineWidth = 2;
      ctx.stroke();
      medal(x + 44, y + 40, 22, p.place);
      ctx.textAlign = "left";
      ctx.font = "700 18px 'Space Mono', monospace";
      ctx.fillStyle = PLACE_COLOR[p.place];
      ctx.fillText(p.label, x + 82, y + 47);
      ctx.font = "700 24px Cairo, sans-serif";
      ctx.fillStyle = TEXT;
      p.teams.slice(0, 2).forEach((tn, ti) => ctx.fillText(fit(tn, w - 56), x + 28, y + 84 + ti * 30));
    });
    y += h + 20;
  }

  // points list: two columns, filled top to bottom (biggest gain first)
  const players = data.players;
  const listBottom = H - (story ? 250 : 78);
  const panelH = listBottom - y;
  ctx.fillStyle = "#141414";
  round(X, y, CW, panelH, 28);
  ctx.fill();
  ctx.strokeStyle = "rgba(245,243,234,0.09)";
  ctx.lineWidth = 2;
  ctx.stroke();
  ctx.textAlign = "left";
  ctx.font = "700 24px 'Space Mono', monospace";
  ctx.fillStyle = LIME;
  ctx.fillText("RATING POINTS", X + 30, y + 46);
  ctx.textAlign = "right";
  ctx.font = "600 20px Cairo, sans-serif";
  ctx.fillStyle = FAINT;
  const moves = [players.promoted ? `▲ ${players.promoted} promoted` : "", players.dropped ? `▼ ${players.dropped} dropped` : "", players.some((x) => x.protection > 0) ? "prot = protection" : ""].filter(Boolean).join("   ");
  ctx.fillText(moves || `${players.length} players`, X + CW - 30, y + 44);

  // points list grouped by rank (highest first): a header per rank, players below it by points; two columns, filled top to bottom
  const FAM_NAME = { elite: "ELITE", diamond: "DIAMOND", gold: "GOLD", silver: "SILVER", bronze: "BRONZE" };
  const items = [];
  const sorted = [...players].sort((a, b) => b.after - a.after || a.name.localeCompare(b.name));
  sorted.forEach((p) => {
    const lastHeader = items.slice().reverse().find((it) => it.header);
    if (!lastHeader || lastHeader.header !== p.tier) items.push({ header: p.tier, fam: p.family, count: sorted.filter((q) => q.tier === p.tier).length });
    items.push({ p });
  });
  const HU = 1.0; // header height in row units
  const units = (it) => (it.header ? HU : 1);
  const totalU = items.reduce((s, it) => s + units(it), 0);
  let split = items.length, run = 0;
  for (let i = 0; i < items.length; i++) { run += units(items[i]); if (run >= totalU / 2) { split = i + 1; break; } }
  if (split > 1 && items[split - 1].header) split -= 1; // never leave a header alone at the bottom of a column
  const cols = [items.slice(0, split), items.slice(split)];
  const colU = Math.max(...cols.map((c) => c.reduce((s, it) => s + units(it), 0)), 1);
  const listTop = y + 68;
  const rowH = Math.min(story ? 74 : 64, (panelH - 68 - 18) / colU);
  const colW = (CW - 60) / 2;
  const tri = (x, ty, up, color, s) => {
    ctx.beginPath();
    if (up) { ctx.moveTo(x, ty + s); ctx.lineTo(x + s * 1.1, ty + s); ctx.lineTo(x + s * 0.55, ty); }
    else { ctx.moveTo(x, ty); ctx.lineTo(x + s * 1.1, ty); ctx.lineTo(x + s * 0.55, ty + s); }
    ctx.closePath();
    ctx.fillStyle = color;
    ctx.fill();
  };
  const emblem = {};
  for (const it of items) if (it.header && !emblem[it.header]) emblem[it.header] = await svgToImage(rankEmblemSvg(it.fam, "", 26));
  cols.forEach((col, ci) => {
    const cx = X + 30 + ci * colW;
    const rightX = cx + colW - 24;
    let ry = listTop;
    col.forEach((it) => {
      if (it.header) {
        const hh = rowH * HU, hc = ry + hh - rowH * 0.5, col2 = RANK_COLORS[it.fam] || SOFT;
        if (emblem[it.header]) ctx.drawImage(emblem[it.header], cx, hc - 15, 23, 26);
        ctx.textAlign = "left";
        ctx.font = "700 22px 'Space Mono', monospace";
        ctx.fillStyle = col2;
        ctx.fillText(it.header.toUpperCase(), cx + 34, hc + 8);
        ctx.textAlign = "right";
        ctx.font = "600 18px 'Space Mono', monospace";
        ctx.fillStyle = FAINT;
        ctx.fillText(String(it.count), rightX, hc + 7);
        ctx.strokeStyle = col2;
        ctx.globalAlpha = 0.55;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(cx, ry + hh - 2);
        ctx.lineTo(rightX, ry + hh - 2);
        ctx.stroke();
        ctx.globalAlpha = 1;
        ry += hh;
        return;
      }
      const p = it.p, mid = ry + rowH / 2, fs = Math.min(22, Math.max(17, rowH * 0.36));
      ctx.strokeStyle = "rgba(245,243,234,0.07)";
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(cx, ry + rowH);
      ctx.lineTo(rightX, ry + rowH);
      ctx.stroke();
      // change (right): ▲ lime / ▼ red / flat; points before it
      const flat = Math.abs(p.delta) < 0.05;
      const dText = Math.abs(p.delta).toFixed(1);
      ctx.textAlign = "right";
      ctx.font = `700 ${fs}px 'Space Mono', monospace`;
      ctx.fillStyle = flat ? FAINT : p.delta > 0 ? LIME : RED;
      ctx.fillText(dText, rightX, mid + fs * 0.33);
      const dw = ctx.measureText(dText).width;
      if (!flat) tri(rightX - dw - 20, mid - 8, p.delta > 0, p.delta > 0 ? LIME : RED, 12);
      ctx.font = `600 ${fs}px 'Space Mono', monospace`;
      ctx.fillStyle = TEXT;
      const ptsRight = rightX - dw - 36;
      ctx.fillText(String(p.after), ptsRight, mid + fs * 0.33);
      const pw2 = ctx.measureText(String(p.after)).width;
      // name (+ gold protection note right after it)
      ctx.textAlign = "left";
      const nameX = cx + 4;
      const chip = p.protection > 0 ? `prot +${p.protection.toFixed(1)}` : "";
      ctx.font = "600 15px 'Space Mono', monospace";
      const chipW = chip ? ctx.measureText(chip).width + 10 : 0;
      ctx.font = `700 ${fs}px Cairo, sans-serif`;
      const nameMax = ptsRight - pw2 - 14 - nameX - chipW;
      const shown = fit(p.name, nameMax - (p.move > 0 ? 18 : 0));
      ctx.fillStyle = TEXT;
      ctx.fillText(shown, nameX, mid + fs * 0.33);
      let afterName = nameX + ctx.measureText(shown).width;
      if (p.move > 0) { tri(afterName + 8, mid - 6, true, LIME, 11); afterName += 18; }
      if (chip) {
        ctx.font = "600 15px 'Space Mono', monospace";
        ctx.fillStyle = GOLD;
        ctx.fillText(chip, afterName + 10, mid + 5);
      }
      ry += rowH;
    });
  });

  // footer
  ctx.textAlign = "center";
  ctx.font = "700 24px 'Space Mono', monospace";
  ctx.fillStyle = SOFT;
  ctx.fillText("padelx.me", W / 2, listBottom + (story ? 56 : 46));
  return canvas;
}

// Builds the picture from the saved calculation (after confirming) or from the preview (before).
async function makeResultsImage(format) {
  const out = $("rs-image-out");
  if (!out) return;
  out.innerHTML = '<span class="spinner"></span> Creating the image...';
  try {
    const t = rs.tournament;
    let rows = null;
    if (t.pointsApplied && t.appliedSummary) {
      rows = Object.values(t.appliedSummary).map((p) => ({ name: p.name, before: p.before.rating, after: p.after.rating, protection: p.protection }));
    } else if (rs.calc) {
      rows = rs.calc.players.map((p) => ({ name: p.name, before: p.before.rating, after: p.after.rating, protection: p.protection }));
    }
    if (!rows || !rows.length) { out.innerHTML = '<div class="msg error show">Calculate the points first.</div>'; return; }
    const data = resultsImageData(rs.bracket ? rs.bracket.placement : null, rows);
    const canvas = document.createElement("canvas");
    await drawResultsImage(canvas, data, format);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
    const url = URL.createObjectURL(blob);
    const fileName = `padel-x-results-${format}-${new Date().toISOString().slice(0, 10)}.png`;
    out.innerHTML = `<img src="${url}" alt="Results" style="width:100%; max-width:440px; border-radius:14px; border:1px solid var(--border); display:block;">
      <div style="display:flex; gap:8px; flex-wrap:wrap; margin-top:10px;">
        <a class="btn btn-primary btn-sm" href="${url}" download="${fileName}">Download image</a>
        <button class="btn btn-ghost btn-sm" id="rs-image-share" type="button">Share…</button>
      </div>
      <div class="hint" style="margin-top:6px;">${format === "story" ? "1080×1920 — made for an Instagram story." : "1080×1350 — made for an Instagram post."}</div>`;
    $("rs-image-share").addEventListener("click", async () => {
      const file = new File([blob], fileName, { type: "image/png" });
      if (navigator.share && navigator.canShare && navigator.canShare({ files: [file] })) {
        try { await navigator.share({ files: [file], title: "Padel X results" }); } catch (e) { /* cancelled */ }
      } else {
        showMsg($("rs-error"), "Sharing isn't available in this browser — use Download image.");
      }
    });
  } catch (err) {
    console.error(err);
    out.innerHTML = '<div class="msg error show">Something went wrong creating the image. Try again.</div>';
  }
}

const rsImageButtonsHtml = () => `<div style="display:flex; gap:8px; flex-wrap:wrap; margin-top:12px;">
    <button class="btn btn-ghost btn-sm" data-rs-image="post" type="button">Create image · Post</button>
    <button class="btn btn-ghost btn-sm" data-rs-image="story" type="button">Create image · Story</button>
  </div><div id="rs-image-out" style="margin-top:12px;"></div>`;

async function rsPreview() {
  rsClear();
  const out = $("rs-preview");
  out.innerHTML = '<span class="spinner"></span> Calculating...';
  await rsRun(async () => {
    try {
      const players = await fetchPlayersByIds(fixturePlayerIds(rs.fixtures));
      rs.playersById = new Map(players.map((p) => [p.id, p]));
      const calc = computeTournamentPoints(rs.fixtures, rs.playersById);
      if (!calc.ok) {
        out.innerHTML = `<div class="msg error show" style="white-space:pre-line;">Can't calculate yet:\n${calc.errors.map(escapeHtml).join("\n")}</div>`;
        return;
      }
      rs.calc = calc;
      const rows = [...calc.players]
        .sort((a, b) => (b.after.rating - b.before.rating) - (a.after.rating - a.before.rating))
        .map((p) => {
          const d = p.after.rating - p.before.rating;
          return `<tr><td>${escapeHtml(p.name)}</td><td>${Math.round(p.before.rating)} → ${Math.round(p.after.rating)}</td>
            <td style="color:${d >= 0 ? "var(--live)" : "var(--danger)"}; font-family:var(--font-mono); font-weight:700;">${d >= 0 ? "+" : ""}${d.toFixed(1)}</td>
            <td>${p.after.matchesPlayed - p.before.matchesPlayed}</td>
            <td style="font-family:var(--font-mono); font-weight:700;">${p.protection > 0 ? "+" + p.protection.toFixed(1) : "—"}</td></tr>`;
        }).join("");
      out.innerHTML = `<p class="sub" style="margin-bottom:6px;">Preview: ${calc.players.length} players, ${calc.matches.length} matches${calc.walkovers ? ` (${calc.walkovers} walkover${calc.walkovers > 1 ? "s" : ""} give no points)` : ""}. Nothing has been saved yet.</p>
        <table class="players"><thead><tr><th>Player</th><th>Points</th><th>Change</th><th>Matches</th><th>Protection</th></tr></thead><tbody>${rows}</tbody></table>
        <button class="btn btn-primary" id="rs-apply-btn" type="button" style="margin-top:14px;">Confirm &amp; add points to all ${calc.players.length} players</button>
        <div class="hint" style="margin-top:8px;">Protection (last column) is already included in Points and Change: champions finish at least +20, the runner-up +10 and third place 0. Confirming also marks the tournament completed and sets its Champion.</div>
        ${rsImageButtonsHtml()}`;
    } catch (err) {
      console.error(err);
      out.innerHTML = '<div class="msg error show">Something went wrong calculating the preview. Try again.</div>';
    }
  });
}

async function rsApply() {
  rsClear();
  if (!rs.calc) return;
  const n = rs.calc.players.length;
  if (!confirm(`Add the points to all ${n} players now?\n\nIt's all-or-nothing: either every player is updated, or nobody is.`)) return;
  const btn = $("rs-apply-btn");
  btn.disabled = true;
  btn.textContent = "Saving...";
  await rsRun(async () => {
    try {
      // the winners of the final become the tournament's Champion, and it is marked completed in the same save
      const champTeam = rs.bracket && rs.bracket.placement ? rs.bracket.placement.champion : null;
      const championName = champTeam ? [champTeam.player1Id, champTeam.player2Id].filter(Boolean).map(rsPlayerName).join(" & ") : "";
      const res = await applyTournamentPoints(rs.tid, rs.fixtures, { status: "completed", championName });
      const v = await verifyApplied(rs.tid);
      await loadResults(rs.tid);
      ["mt-tournament", "tm-tournament", "coin-p-tournament", "coin-a-tournament", "coin-pl-tournament", "rs-tournament"].forEach((selId) => {
        const sel = $(selId);
        const opt = sel && [...sel.options].find((o) => o.value === rs.tid);
        if (opt) opt.textContent = `${rs.tournament.name || "Untitled"} (completed)`;
      });
      loadTournaments();
      if (v.ok) rsOk(`Done ✓ Points were added for ${res.players.length} of ${n} players. ${v.matchCount} matches and ${v.historyCount} history entries were saved and double-checked. The tournament is now completed${championName ? ` — Champion: ${championName}` : ""}.`);
      else rsErr("The points were saved, but the double-check found differences:\n" + v.mismatches.join("\n"));
    } catch (err) {
      console.error(err);
      if (err.code === "validation") rsErr("Nothing was changed. Problems found:\n" + err.errors.join("\n"));
      else rsErr("Something went wrong, so NOTHING was changed (the save is all-or-nothing). Try again.\n" + (err.message || ""));
      btn.disabled = false;
      btn.textContent = `Confirm & add points to all ${n} players`;
    }
  });
}

async function rsVerify() {
  rsClear();
  const out = $("rs-verify-out");
  out.innerHTML = '<span class="spinner"></span> Checking...';
  await rsRun(async () => {
    try {
      const v = await verifyApplied(rs.tid);
      out.innerHTML = v.ok
        ? `<div class="msg success show">✓ All ${v.total} players match the saved calculation. ${v.matchCount} matches and ${v.historyCount} history entries found.</div>`
        : `<div class="msg error show" style="white-space:pre-line;">Differences found:\n${v.mismatches.map(escapeHtml).join("\n")}\n\n(If players have played other matches since, their numbers will naturally differ.)</div>`;
    } catch (err) {
      console.error(err);
      out.innerHTML = '<div class="msg error show">Couldn\'t run the check. Try again.</div>';
    }
  });
}

async function rsUndo() {
  rsClear();
  if (!confirm("Undo this tournament's points?\n\nEvery player goes back to their exact numbers from before the calculation, and the matches/history entries it created are removed. The scores you entered stay, so you can fix them and calculate again.")) return;
  await rsRun(async () => {
    try {
      const res = await revertTournamentPoints(rs.tid);
      await loadResults(rs.tid);
      rsOk(`Undone ✓ ${res.restored} players were restored to their previous points.`);
    } catch (err) {
      console.error(err);
      if (err.code === "validation") rsErr("Nothing was changed — it can't be undone safely:\n" + err.errors.join("\n"));
      else rsErr("Something went wrong, so nothing was changed. " + (err.message || ""));
    }
  });
}

// =========================================================================
// ---------------- Edit an existing tournament ----------------
// Status / champion / deadline / fee / name can be changed after creation.
// (The number of teams is deliberately NOT editable — teams are already numbered.)
// =========================================================================

let editingTournamentId = null;

function toLocalInputValue(ts) {
  if (!ts || !ts.toDate) return "";
  const d = ts.toDate();
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}

async function openEditTournamentCard(tournamentId) {
  hideMsg($("edit-tournament-error"));
  try {
    const snap = await getDoc(doc(db, "tournaments", tournamentId));
    if (!snap.exists()) return;
    const t = snap.data();
    editingTournamentId = tournamentId;
    $("et-name").value = t.name || "";
    $("et-location").value = t.location || "";
    $("et-date").value = t.dateLabel || "";
    $("et-status").value = t.status || "upcoming";
    renderRankChecks("et-ranks", tournamentRanks(t));
    $("et-fee").value = t.fee ?? "";
    $("et-deadline").value = toLocalInputValue(t.registrationDeadline);
    $("et-champion").value = t.championName || "";
    const card = $("edit-tournament-card");
    card.classList.remove("hidden");
    card.scrollIntoView({ behavior: "smooth", block: "center" });
  } catch (err) {
    console.error(err);
    alert("Couldn't open that tournament. Try again.");
  }
}

$("et-cancel").addEventListener("click", () => {
  $("edit-tournament-card").classList.add("hidden");
  editingTournamentId = null;
});

$("edit-tournament-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const errEl = $("edit-tournament-error");
  hideMsg(errEl);
  if (!editingTournamentId) return;

  const name = $("et-name").value.trim();
  if (!name) { showMsg(errEl, "Enter a name."); return; }
  const status = $("et-status").value;
  const feeRaw = $("et-fee").value;
  const deadlineRaw = $("et-deadline").value;
  const update = {
    name,
    location: $("et-location").value.trim(),
    dateLabel: $("et-date").value.trim(),
    status,
    ...rankFields(readRankChecks("et-ranks")),
    fee: feeRaw === "" ? null : Math.max(0, Number(feeRaw)),
    registrationDeadline: deadlineRaw ? new Date(deadlineRaw) : null,
    championName: status === "completed" ? $("et-champion").value.trim() : ""
  };

  const btn = $("et-btn");
  btn.disabled = true;
  btn.textContent = "Saving...";
  try {
    await updateDoc(doc(db, "tournaments", editingTournamentId), update);
    // keep every tournament dropdown in the admin page in sync without re-reading Firestore
    ["mt-tournament", "tm-tournament", "coin-p-tournament", "coin-a-tournament", "coin-pl-tournament", "rs-tournament"].forEach((selId) => {
      const sel = $(selId);
      const opt = sel && [...sel.options].find((o) => o.value === editingTournamentId);
      if (opt) opt.textContent = `${name} (${status})`;
    });
    $("edit-tournament-card").classList.add("hidden");
    editingTournamentId = null;
    loadTournaments();
  } catch (err) {
    console.error(err);
    showMsg(errEl, "Something went wrong saving the tournament. Try again.");
  } finally {
    btn.disabled = false;
    btn.textContent = "Save changes";
  }
});
