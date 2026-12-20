import {
  db, enableNetwork, disableNetwork, collection, doc, getDoc, getDocs, addDoc, updateDoc, query, where, limit, orderBy, onSnapshot, serverTimestamp, runTransaction,
  auth, signInWithEmailAndPassword, createUserWithEmailAndPassword, signOut, onAuthStateChanged, updatePassword, EmailAuthProvider, reauthenticateWithCredential
} from "./firebase-config.js";
import { registerPlayer, unregisterPlayer, addPartner, fetchTeams, findTeamOf, requestToJoinTeam, cancelJoinRequest, acceptJoinRequest, declineJoinRequest, getOpenTeams, myPendingRequestTeams, myIncomingRequests } from "./teams.js";
import { hashPassword, randomSalt, tierMeta, tierFromPoints, avatarHtml, isFoundingMember, isRanked, rankFamilyLabel, canFoundTeam, canBePartner, tournamentRanks, playerRankFamily, RANK_FAMILIES, tierProgress, rankEmblemSvg, activityStatus, normalizeMatches, h2hBetween, rivalsOf, titleCounts, winChance, latestChampions, finalsHistory, titleBoard, ACHIEVEMENTS, achievementMetrics, achievementsMet, achievementDates, ACH_VERSION, playerTags, tagOfAchievement } from "./utils.js";
import { t, getLang, setLang, applyStaticTranslations } from "./i18n.js";
import { trackStart, trackStop, trackProfile, trackEvent } from "./tracker.js";

const $ = (id) => document.getElementById(id);

// ---------------- slow-connection safety net ----------------
// A list must never spin forever. Every important load is given a time limit;
// if it stalls, the connection to Firestore is reset once and the load is
// retried automatically, and if that also fails a "Try again" button appears.
function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout")), ms);
    promise.then((v) => { clearTimeout(timer); resolve(v); }, (e) => { clearTimeout(timer); reject(e); });
  });
}

// One reset at a time, and none right after another: several screens timing out together used to reset the
// connection over and over, which cut off the other screens' queries that were still running.
let resetting = null, lastResetAt = 0;
function resetConnection() {
  if (resetting) return resetting;
  if (Date.now() - lastResetAt < 8000) return Promise.resolve();
  resetting = resetConnectionNow().finally(() => { lastResetAt = Date.now(); resetting = null; });
  return resetting;
}
async function resetConnectionNow() {
  try {
    await withTimeout(disableNetwork(db), 4000);
    await withTimeout(enableNetwork(db), 4000);
  } catch (e) { console.error(e); }
}

async function withRecovery(fn, ms = 12000) {
  try {
    return await withTimeout(fn(), ms);
  } catch (err) {
    if (!err || err.message !== "timeout") throw err;
    await resetConnection();
    return await withTimeout(fn(), ms);
  }
}

function showRetry(el, retryFn) {
  el.classList.remove("hidden");
  el.innerHTML = `${t("load_slow_err")} <button class="link-btn" type="button">${t("try_again")}</button>`;
  el.querySelector("button").addEventListener("click", retryFn);
}

// Fetches each tournament's teams at most once per screen load (the register
// buttons and the Requests badge used to fetch the same teams separately).
function makeTeamsMemo() {
  const memo = new Map();
  return (id) => {
    if (!memo.has(id)) memo.set(id, fetchTeams(id).catch((e) => { memo.delete(id); throw e; }));
    return memo.get(id);
  };
}

const viewLogin = $("view-login");
const viewApp = $("view-app");
const viewSettings = $("view-settings");
const tabbar = $("tabbar");
const settingsBtn = $("settings-btn");
const settingsBackBtn = $("settings-back-btn");
const viewProduct = $("view-product");
let productOverlayOpen = false;
const viewPlayer = $("view-player");
let playerOverlayOpen = false;
let viewedPlayer = null;
let playerOverlayScroll = 0;
const pvFormCache = new Map();
const viewRules = $("view-rules");
let rulesOverlayOpen = false;
let rulesOverlayScroll = 0;
const viewHall = $("view-hall");
let hallOpen = false;
let hallScroll = 0;

let currentPlayer = null; // { id, ...data }
let lastTabBeforeSettings = "home";

// ---------------- Firebase Auth email mapping ----------------
// Firebase Auth needs a real-looking email even though there isn't one.
// Built from the player's Firestore document ID (never changes) rather than
// their playerCode (which the admin can now edit) — so editing someone's
// code later can never orphan their login.
function authEmailForPlayer(playerId, gen) {
  const suffix = gen ? `-g${gen}` : "";
  return `${playerId.toLowerCase()}${suffix}@padelx.local`;
}

// ---------------- session ----------------
// Alongside the player ID, we also remember the passwordHash that was valid
// at login time. This lets us detect — even after fully closing and
// reopening the app — that the password was changed elsewhere while this
// device was away, and refuse to silently re-authenticate.
function saveSession(playerId, passwordHash) {
  localStorage.setItem("padelx_player_id", playerId);
  localStorage.setItem("padelx_password_hash", passwordHash || "");
}
function clearSession() {
  localStorage.removeItem("padelx_player_id");
  localStorage.removeItem("padelx_password_hash");
}
function getSession() {
  return localStorage.getItem("padelx_player_id");
}
function getSessionPasswordHash() {
  return localStorage.getItem("padelx_password_hash");
}

// ---------------- forced logout (security) ----------------
// Live-watches the current player's own document. If the password changes
// (self-service change, or admin reset) or the account is deleted while
// this tab is open, the session is force-ended immediately — no action
// needed from the person using this device.
let sessionUnsub = null;
let expectedPasswordHash = null;

function startSessionWatch(player) {
  expectedPasswordHash = player.passwordHash;
  stopSessionWatch();
  sessionUnsub = onSnapshot(doc(db, "players", player.id), (snap) => {
    if (!snap.exists()) {
      // A snapshot answered only from the local cache (connection stalled, or reset by resetConnection()) says "not found"
      // for a document that simply hasn't been downloaded yet. Only a server answer can mean the account was really removed.
      if (snap.metadata && snap.metadata.fromCache) return;
      forceLogout("forced_logout_deleted");
      return;
    }
    const data = snap.data();
    if (data.passwordHash !== expectedPasswordHash) {
      forceLogout("forced_logout_password_changed");
      return;
    }
    syncCurrentPlayerFromSnapshot(data);
  }, (err) => console.error(err));
}

// The same live listener also keeps the player's own numbers fresh: when the
// admin records matches, awards coins or changes the rank while the app is
// open, points / matches / wins / losses / coins update on screen without
// needing to close and reopen the app. Only reacts when one of those numbers
// actually differs, so the player's own writes (avatar, purchases, rank
// snapshot) can't cause a loop.
function syncCurrentPlayerFromSnapshot(data) {
  if (!currentPlayer) return;
  const fields = ["ratingPoints", "matchesPlayed", "wins", "losses", "coinsBalance", "teamMember"];
  const changed = fields.some((f) => (data[f] ?? null) !== (currentPlayer[f] ?? null));
  if (!changed) return;
  fields.forEach((f) => { currentPlayer[f] = data[f]; });
  refreshProfileDisplay(currentPlayer);
  checkAchievements();
  $("mk-balance-value").innerHTML = `${Math.round(currentPlayer.coinsBalance ?? 0)}${COIN_SVG}`;
  leaderboardCache = null; // rank may have moved — next view reloads it
  loadHome();
}

function stopSessionWatch() {
  if (sessionUnsub) { sessionUnsub(); sessionUnsub = null; }
}

function forceLogout(messageKey) {
  trackStop();
  stopSessionWatch();
  clearSession();
  currentPlayer = null;
  leaderboardCache = null;
  tournamentsCache = null;
  h2hCache.mine = null; h2hCache.finals = null;
  signOut(auth).catch((err) => console.error(err));
  showLogin();
  showMsg($("login-error"), t(messageKey));
}

// ---------------- rendering ----------------
// Pure DOM update — safe to call any time (login, avatar change, language switch)
// without touching which view/tab is currently visible.
function refreshProfileDisplay(player) {
  $("pf-avatar").innerHTML = avatarHtml(player);
  $("pf-avatar").classList.toggle("founding-ring", isFoundingMember(player));
  $("pf-name").textContent = player.name || "—";
  paintChamp("pf", player);
  paintAchievements();
  primeChampions(() => { if (currentPlayer && currentPlayer.id === player.id) paintChamp("pf", player); });
  $("pf-code").textContent = player.playerCode || "—";
  $("pf-team-chip").classList.toggle("hidden", !player.teamMember);

  paintRankCard("pf", player);
  applyRankTheme(player);
  $("pf-side-select").value = player.playingSide || "";

  $("pf-matches").textContent = player.matchesPlayed ?? 0;
  $("pf-wins").textContent = player.wins ?? 0;
  $("pf-losses").textContent = player.losses ?? 0;
  const matches = player.matchesPlayed ?? 0;
  const wins = player.wins ?? 0;
  $("pf-winrate").textContent = matches > 0 ? `${Math.round((wins / matches) * 100)}%` : "—";
  fillProtection("pf", player);

  const memberSince = player.createdAt?.toDate ? player.createdAt.toDate() : null;
  $("pf-member-since").textContent = memberSince
    ? memberSince.toLocaleDateString(getLang() === "ar" ? "ar-EG" : "en-US", { day: "numeric", month: "short", year: "numeric" })
    : "—";

  renderBadges(player);

  // settings mini profile
  $("st-avatar").innerHTML = avatarHtml(player);
  $("st-name").textContent = player.name || "—";
  $("st-code").textContent = player.playerCode || "—";
  $("cp-username").value = player.playerCode || ""; // lets the phone's password manager update the saved password after a change
}

// Protection: players who got a protection top-up get a short line in the rank card (+protection · actual points). ratingPoints is always the total; bonusPoints is the protection part of it.
function fillProtection(pfx, player) {
  const bonus = Math.max(0, player.bonusPoints ?? 0);
  const show = bonus > 0.05 && isRanked(player);
  $(`${pfx}-prot-line`).classList.toggle("hidden", !show);
  if (!show) return;
  const total = player.ratingPoints ?? 0;
  const b = `+${Math.round(bonus)}`;
  const actual = Math.round(total - bonus);
  $(`${pfx}-prot-pill`).textContent = b;
  $(`${pfx}-prot-lineact`).textContent = actual;
}

// Login entry point: updates the display AND navigates into the app.
function renderProfile(player) {
  currentPlayer = player;
  refreshProfileDisplay(player);
  startSessionWatch(player);
  trackStart(player.id);

  viewLogin.classList.add("hidden");
  viewApp.classList.remove("hidden");
  tabbar.classList.remove("hidden");
  settingsBtn.classList.remove("hidden");
  $("login-lang-btn").classList.add("hidden");
  switchTab("home");
  loadHome();
  // padelx.me/#rules (the link in the WhatsApp messages) opens the rules page after sign-in
  if (location.hash === "#rules") {
    history.replaceState(null, "", location.pathname + location.search);
    openRulesView();
  }
}

// ---------------- badges ----------------
function renderBadges(player, elId = "pf-badges") {
  const el = $(elId);
  el.innerHTML = "";

  // "Padel X Team": set by the admin for the people who help run Padel X (not a rank)
  if (player.teamMember) {
    el.innerHTML += '<span class="badge-pill team"><span class="wordmark"><span class="wordmark-primary">PADEL</span><span class="wordmark-accent">X</span></span> TEAM</span>';
  }

  if (isFoundingMember(player)) {
    el.innerHTML += `<span class="badge-pill founding">🌟 ${t("badge_founding")}</span>`;
  }

  // Only newcomers are flagged; after 3 matches the tags / achievements tell the story.
  if ((player.matchesPlayed ?? 0) < 3) el.innerHTML += `<span class="badge-pill activity">${t("badge_new")}</span>`;
}

function showLogin() {
  currentPlayer = null;
  clearRankTheme();
  viewPlayer.classList.add("hidden");
  playerOverlayOpen = false;
  viewedPlayer = null;
  viewRules.classList.add("hidden");
  rulesOverlayOpen = false;
  viewHall.classList.add("hidden");
  hallOpen = false;
  viewApp.classList.add("hidden");
  viewSettings.classList.add("hidden");
  tabbar.classList.add("hidden");
  settingsBtn.classList.add("hidden");
  settingsBackBtn.classList.add("hidden");
  viewLogin.classList.remove("hidden");
  $("login-lang-btn").classList.remove("hidden");
}

// ---------------- settings screen ----------------
settingsBtn.addEventListener("click", () => {
  lastTabBeforeSettings = document.querySelector(".tab-btn.active")?.dataset.tab || "home";
  viewApp.classList.add("hidden");
  viewSettings.classList.remove("hidden");
  tabbar.classList.add("hidden");
  settingsBtn.classList.add("hidden");
  settingsBackBtn.classList.remove("hidden");
  updateLangButtons();
});

settingsBackBtn.addEventListener("click", () => {
  if (productOverlayOpen) {
    closeProductView();
    return;
  }
  if (playerOverlayOpen) {
    closePlayerView();
    return;
  }
  if (rulesOverlayOpen) {
    closeRulesView();
    return;
  }
  if (hallOpen) {
    closeHallView();
    return;
  }
  viewSettings.classList.add("hidden");
  viewApp.classList.remove("hidden");
  tabbar.classList.remove("hidden");
  settingsBtn.classList.remove("hidden");
  settingsBackBtn.classList.add("hidden");
  switchTab(lastTabBeforeSettings);
});

// ---------------- product view (opened by tapping a Market item) ----------------
function openProductView(item) {
  viewApp.classList.add("hidden");
  tabbar.classList.add("hidden");
  settingsBtn.classList.add("hidden");
  settingsBackBtn.classList.remove("hidden");
  viewProduct.classList.remove("hidden");
  productOverlayOpen = true;
  renderProductView(item);
}

function closeProductView() {
  viewProduct.classList.add("hidden");
  viewApp.classList.remove("hidden");
  tabbar.classList.remove("hidden");
  settingsBtn.classList.remove("hidden");
  settingsBackBtn.classList.add("hidden");
  productOverlayOpen = false;
}

function renderProductView(item) {
  $("pd-img").src = item.imageUrl;
  $("pd-name").textContent = item.name || "—";
  const descEl = $("pd-desc");
  if (item.description) {
    descEl.textContent = item.description;
    descEl.classList.remove("hidden");
  } else {
    descEl.classList.add("hidden");
  }
  $("pd-delivery-value").textContent = item.delivery === "unknown" ? t("delivery_unknown") : t("delivery_next_tournament");

  const qtyInput = $("pd-qty");
  qtyInput.value = 1;
  const update = () => updateProductTotal(item);
  qtyInput.oninput = update;
  update();

  $("pd-buy-btn").onclick = () => {
    const qty = Math.max(1, parseInt(qtyInput.value, 10) || 1);
    purchaseItem(item, qty, $("pd-buy-btn"), () => {
      closeProductView();
      loadMarketTab();
    });
  };
}

// Keeps the total price (and the Buy button's enabled state) in sync with
// the quantity field on the product page — same logic as the list view's
// updateBuyButtonForQty, just against a single fixed item instead of a row.
function updateProductTotal(item) {
  const qtyInput = $("pd-qty");
  let qty = parseInt(qtyInput.value, 10);
  if (!qty || qty < 1) qty = 1;
  qtyInput.value = qty;

  const total = (item.priceCoins ?? 0) * qty;
  $("pd-total-value").innerHTML = `${Math.round(total)}${COIN_SVG}`;

  const balance = currentPlayer.coinsBalance ?? 0;
  const btn = $("pd-buy-btn");
  if (item.outOfStock) {
    btn.disabled = true;
    btn.textContent = t("out_of_stock_label");
  } else if (total > balance) {
    btn.disabled = true;
    btn.textContent = t("not_enough_coins_label");
  } else {
    btn.disabled = false;
    btn.textContent = t("buy_btn");
  }
}

// ---------------- another player's profile (opened from the Leaderboard / podium / Home) ----------------
// Shows: photo, name, code, rank card, stats, last 5 results (W/L only), leaderboard
// position, playing side, member since. Deliberately NOT shown: points history,
// opponents, coins, purchases, phone number. Data comes from the already-loaded
// leaderboard (no extra read); only the "last 5" needs one small query (cached 2 min).
function renderPlayerView(p) {
  viewedPlayer = p;
  const av = $("pv-avatar");
  av.innerHTML = avatarHtml(p);
  av.classList.toggle("founding-ring", isFoundingMember(p));
  const fam = lbRankFamily(p);
  if (fam) av.dataset.rank = fam; else delete av.dataset.rank;
  $("pv-name").textContent = p.name || "—";
  paintChamp("pv", p);
  primeChampions(() => { if (viewedPlayer && viewedPlayer.id === p.id) paintChamp("pv", p); });
  $("pv-code").textContent = p.playerCode || "—";
  $("pv-team-chip").classList.toggle("hidden", !p.teamMember);
  renderBadges(p, "pv-badges");
  paintRankCard("pv", p, true);

  const matches = p.matchesPlayed ?? 0;
  const wins = p.wins ?? 0;
  $("pv-matches").textContent = matches;
  $("pv-wins").textContent = wins;
  $("pv-losses").textContent = p.losses ?? 0;
  $("pv-winrate").textContent = matches > 0 ? `${Math.round((wins / matches) * 100)}%` : "—";
  fillProtection("pv", p);
  $("pv-rank-value").textContent = p.inactive ? t("inactive_label") : (isRanked(p) && p.rank ? `#${p.rank} ${t("of")} ${leaderboardActiveCount}` : "—");
  setInactivePill("pv-badges", !!p.inactive);
  $("pv-side").textContent = p.playingSide ? t(`side_${p.playingSide}`) : "—";
  const since = p.createdAt?.toDate ? p.createdAt.toDate() : null;
  $("pv-member-since").textContent = since
    ? since.toLocaleDateString(getLang() === "ar" ? "ar-EG" : "en-US", { day: "numeric", month: "short", year: "numeric" })
    : "—";
  loadPlayerForm(p);
  loadH2H(p);
}

async function loadPlayerForm(p) {
  const el = $("pv-form");
  const dots = (form) => (form.length
    ? form.map((w) => `<span class="pv-dot ${w ? "w" : "l"}">${w ? "W" : "L"}</span>`).join("")
    : `<span class="pv-form-empty">${t("pv_no_matches")}</span>`);
  if ((p.matchesPlayed ?? 0) === 0) { el.innerHTML = dots([]); return; }
  const cached = pvFormCache.get(p.id);
  if (cached && Date.now() - cached.at < 120000) { el.innerHTML = dots(cached.form); return; }
  el.innerHTML = '<span class="spinner"></span>';
  try {
    const snap = await withRecovery(() => getDocs(query(collection(db, "ratingHistory"), where("playerId", "==", p.id))), 12000);
    const form = snap.docs.map((d) => d.data())
      .sort((a, b) => (b.createdAt?.toDate ? b.createdAt.toDate().getTime() : 0) - (a.createdAt?.toDate ? a.createdAt.toDate().getTime() : 0))
      .slice(0, 5)
      .map((x) => x.actualResult === 1);
    pvFormCache.set(p.id, { at: Date.now(), form });
    if (!viewedPlayer || viewedPlayer.id !== p.id) return; // the user already moved on
    el.innerHTML = dots(form);
  } catch (err) {
    console.error(err);
    if (viewedPlayer && viewedPlayer.id === p.id) el.textContent = t("leaderboard_err");
  }
}

async function openPlayerView(playerId) {
  if (playerId === currentPlayer.id) { switchTab("profile"); return; } // your own row -> your own Profile tab
  try {
    const data = leaderboardCache || await ensureLeaderboardData();
    const p = data.find((x) => x.id === playerId);
    if (!p) return;
    trackProfile(playerId);
    const scroller = document.querySelector(".content-scroll");
    playerOverlayScroll = scroller.scrollTop;
    viewApp.classList.add("hidden");
    tabbar.classList.add("hidden");
    settingsBtn.classList.add("hidden");
    settingsBackBtn.classList.remove("hidden");
    viewPlayer.classList.remove("hidden");
    playerOverlayOpen = true;
    scroller.scrollTop = 0;
    renderPlayerView(p);
  } catch (err) {
    console.error(err);
  }
}

function closePlayerView() {
  viewPlayer.classList.add("hidden");
  viewApp.classList.remove("hidden");
  tabbar.classList.remove("hidden");
  settingsBtn.classList.remove("hidden");
  settingsBackBtn.classList.add("hidden");
  playerOverlayOpen = false;
  viewedPlayer = null;
  document.querySelector(".content-scroll").scrollTop = playerOverlayScroll;
}

["lb-list", "lb-podium", "hm-top-players"].forEach((id) => {
  $(id).addEventListener("click", (e) => {
    const el = e.target.closest("[data-player-id]");
    if (el) openPlayerView(el.dataset.playerId);
  });
});

// ---------------- head to head (other player's profile) + rivals (own profile) ----------------
// Everything comes from the matches collection (readable by everyone, never written here): your own matches are
// read once and kept for a few minutes, plus the Final matches of all tournaments (a handful) for the title counts.
const h2hCache = { mine: null, finals: null };
const h2hEsc = (s) => String(s ?? "").replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[ch]));

async function loadMyMatches() {
  const me = currentPlayer.id;
  const c = h2hCache.mine;
  if (c && c.id === me && Date.now() - c.at < 300000) return c.list;
  const [s1, s2] = await withRecovery(() => Promise.all([
    getDocs(query(collection(db, "matches"), where("team1", "array-contains", me))),
    getDocs(query(collection(db, "matches"), where("team2", "array-contains", me)))
  ]), 15000);
  const seen = new Map();
  [...s1.docs, ...s2.docs].forEach((d) => seen.set(d.id, { id: d.id, ...d.data() }));
  const list = normalizeMatches([...seen.values()]);
  h2hCache.mine = { id: me, at: Date.now(), list };
  return list;
}

let finalsInflight = null; // screens that ask at the same moment share one query
async function loadFinalTitles() {
  const c = h2hCache.finals;
  if (c && Date.now() - c.at < 600000) return c.map;
  if (!finalsInflight) {
    finalsInflight = (async () => {
      const snap = await withRecovery(() => getDocs(query(collection(db, "matches"), where("round", "==", "Final"))), 15000);
      const finals = normalizeMatches(snap.docs.map((d) => ({ id: d.id, ...d.data() })));
      const map = titleCounts(finals);
      h2hCache.finals = { at: Date.now(), map, latest: latestChampions(finals), history: finalsHistory(finals) };
      return map;
    })().finally(() => { finalsInflight = null; });
  }
  return finalsInflight;
}

// ---------------- champions: trophy + title count by the name, gold badge on the photo, home banner ----------------
// Everything comes from the "Final" matches (same cached query as the head-to-head titles) — nothing is stored or granted by hand.
const titlesOf = (id) => (h2hCache.finals && h2hCache.finals.map.get(id) ? h2hCache.finals.map.get(id).champ : 0);
const isReigning = (id) => !!(h2hCache.finals && h2hCache.finals.latest && h2hCache.finals.latest.ids.includes(id));
const champTitlesHtml = (id) => { const n = titlesOf(id); return n ? `<span class="champ-titles" dir="ltr">${TROPHY_SVG}&times;${n}</span>` : ""; };
const champClass = (id) => (isReigning(id) ? " champ" : "");
let champFailAt = 0;
// screens draw with whatever is cached; if the finals aren't loaded yet they load once, then `rerender` runs
function primeChampions(rerender) {
  if (h2hCache.finals && Date.now() - h2hCache.finals.at < 600000) return;
  if (Date.now() - champFailAt < 60000) return;
  loadFinalTitles().then(rerender).catch(() => { champFailAt = Date.now(); });
}
function paintChamp(pfx, p) {
  $(`${pfx}-avatar`).classList.toggle("champ", isReigning(p.id));
  const nm = $(`${pfx}-name`);
  nm.querySelectorAll(".champ-titles").forEach((n) => n.remove());
  nm.insertAdjacentHTML("beforeend", champTitlesHtml(p.id));
  paintCabinet(pfx, p);
  paintTags(pfx, p);
}

// ---------------- trophy cabinet (profile) ----------------
// One row per Final the player reached (won or lost), newest first. Same cached Final matches as the titles — nothing extra is read.
let cabNamesAt = 0;
// Partner names: from the leaderboard when it is loaded, otherwise fetched one by one (a few docs, once) —
// the own-profile cabinet is often opened before the leaderboard has been loaded.
const cabNames = new Map(), cabNamesAsked = new Map(); // id -> when it was last asked
const cabPartnerName = (id) => (id === currentPlayer.id ? t("h2h_you") : (playerOf(id)?.name || cabNames.get(id) || ""));
const cabPartnerIds = (id) => ((h2hCache.finals && h2hCache.finals.history) || [])
  .filter((r) => r.win.includes(id) || r.lose.includes(id))
  .map((r) => (r.win.includes(id) ? r.win : r.lose).find((x) => x !== id)).filter(Boolean);
// Collectible trophy card (own Trophies tab). Gradient ids are unique per card so several inline SVGs never share one.
let tcUid = 0;
function tcTrophy(kind) {
  const a = `tca${++tcUid}`, b = `tcb${tcUid}`;
  return `<svg viewBox="0 0 64 64" width="74" height="74" aria-hidden="true"><defs><linearGradient id="${a}" x1="0" y1="0" x2="1" y2="1"><stop offset="0" class="tc-l"/><stop offset=".5" class="tc-m"/><stop offset="1" class="tc-d"/></linearGradient><linearGradient id="${b}" x1="0" y1="0" x2="1" y2="0"><stop offset="0" class="tc-d"/><stop offset=".5" class="tc-m"/><stop offset="1" class="tc-d"/></linearGradient></defs><path d="M16 12H8c0 12 4 18 12 19M48 12h8c0 12-4 18-12 19" fill="none" stroke="url(#${b})" stroke-width="3.5" stroke-linecap="round"/><path d="M16 8h32v16c0 10-7 17-16 17S16 34 16 24z" fill="url(#${a})"/><path d="M21 11h5v14c0 7 2 11 5 13-7-1-10-8-10-15z" fill="#fff" opacity=".28"/><rect x="29" y="40" width="6" height="9" fill="url(#${b})"/><path d="M20 49h24l3 8H17z" fill="url(#${a})"/></svg>`;
}
function cabinetHtml(id, open = false, full = false) {
  const hist = (h2hCache.finals && h2hCache.finals.history) || [];
  const mine = hist.filter((r) => r.win.includes(id) || r.lose.includes(id));
  if (!mine.length) return "";
  const nWin = mine.filter((r) => r.win.includes(id)).length;
  const tName = (tid) => (tournamentsCache || []).find((x) => x.id === tid)?.name || "";
  const rows = mine.map((r, i) => {
    const won = r.win.includes(id);
    const partner = (won ? r.win : r.lose).find((x) => x !== id);
    const sub = [dateLabel(r.at), partner && cabPartnerName(partner) ? t("cab_with").replace("{name}", h2hEsc(cabPartnerName(partner))) : ""].filter(Boolean).join(" · ");
    if (full) { // own Trophies tab: a collectible card per Final (numbered oldest first)
      return `<div class="tc ${won ? "tc-gold" : "tc-silver"}" data-k="${won ? "g" : "s"}"><div class="tc-stage"><span class="tc-no" dir="ltr">No.${String(mine.length - i).padStart(2, "0")}</span><div class="tc-trophy">${tcTrophy()}</div><i class="tc-floor"></i></div>
        <div class="tc-info"><b>${h2hEsc(tName(r.tid) || t("cab_tournament"))}</b><small>${sub}</small><span class="tc-score" dir="ltr">${won ? r.score[0] : r.score[1]} – ${won ? r.score[1] : r.score[0]}</span></div></div>`;
    }
    return `<div class="rv-row cab-row"><span class="rv-ic ${won ? "gold" : "silver"}">${TROPHY_SVG}</span>
      <span class="rv-tx"><b>${h2hEsc(tName(r.tid) || t("cab_tournament"))}</b><small>${sub}</small></span>
      <span class="rv-rec" dir="ltr">${won ? r.score[0] : r.score[1]} – ${won ? r.score[1] : r.score[0]}<small>${t(won ? "cab_champion" : "cab_runner")}</small></span></div>`;
  });
  // Own profile (Trophies tab, full = true) lists everything; another player's profile shows the latest two and the rest behind "Show all".
  const head = `<div class="rv-hd"><span>${TROPHY_SVG} ${t("cab_title")}</span><small>${t("cab_summary").replace("{c}", nWin).replace("{r}", mine.length - nWin)}</small></div>`;
  if (full) {
    // Filter chips only when there is something to filter (both kinds exist); counts shown on each chip.
    const chips = nWin && nWin < mine.length
      ? `<div class="tc-filter">${[["all", mine.length, "cab_f_all"], ["g", nWin, "cab_f_champ"], ["s", mine.length - nWin, "cab_f_runner"]]
          .map(([k, n, key]) => `<button type="button" class="tc-chip${k === "all" ? " active" : ""}" data-f="${k}">${t(key)} <b>${n}</b></button>`).join("")}</div>`
      : "";
    return head + chips + `<div class="tc-grid">${rows.join("")}</div>`;
  }
  if (rows.length <= 2) return head + rows.join("");
  return `${head}${rows.slice(0, 2).join("")}<div class="cab-list${open ? "" : " hidden"}">${rows.slice(2).join("")}</div>
    <button class="h2h-toggle cab-toggle${open ? " open" : ""}" type="button" aria-expanded="${open}"><span>${t(open ? "cab_show_less" : "cab_show_all").replace("{n}", rows.length)}</span><i></i></button>`;
}
function paintCabinet(pfx, p) {
  const box = $(`${pfx}-cabinet`);
  if (!box) return;
  const keepOpen = box.dataset.pid === p.id && box.dataset.open === "1"; // a redraw of the same player keeps it as the user left it
  const keepFilter = box.dataset.pid === p.id ? box.dataset.f || "all" : "all"; // same: the chosen filter survives a redraw
  const html = cabinetHtml(p.id, keepOpen, pfx === "pf");
  box.dataset.pid = p.id; box.dataset.open = keepOpen ? "1" : "0";
  box.classList.toggle("tc-plain", pfx === "pf"); // the cards are the frame on the own Trophies tab
  box.innerHTML = html;
  if (pfx === "pf") { applyCabFilter(box, keepFilter); checkAchievements(); }
  box.classList.toggle("hidden", !html);
  if (pfx === "pf") { // count of titles on the Trophies sub-tab button
    const badge = $("pf-trophy-badge"), n = titlesOf(p.id);
    if (badge) { badge.textContent = n; badge.classList.toggle("hidden", !n); }
  }
  const emptyEl = $(`${pfx}-cabinet-empty`); // the Trophies tab says so when there is nothing yet (only once the Finals have loaded)
  if (emptyEl) emptyEl.classList.toggle("hidden", !!html || !(h2hCache.finals && h2hCache.finals.history));
  const again = () => { const cur = pfx === "pf" ? currentPlayer : viewedPlayer; if (cur && cur.id === p.id) paintCabinet(pfx, p); };
  // an id is asked again only after a minute, so a failing connection can't turn into a request loop
  const missing = [...new Set(cabPartnerIds(p.id))].filter((x) => !cabPartnerName(x) && Date.now() - (cabNamesAsked.get(x) || 0) > 60000);
  if (missing.length) {
    missing.forEach((x) => cabNamesAsked.set(x, Date.now()));
    Promise.all(missing.map(async (x) => {
      try { const d = await getDoc(doc(db, "players", x)); if (d.exists() && d.data().name) { cabNames.set(x, d.data().name); return true; } }
      catch (err) { /* stays without the name; the next draw after a minute tries again */ }
      return false;
    })).then((got) => { if (got.some(Boolean)) again(); });
  }
  // tournament names come from the Tournaments data; load it once if nothing else has
  if (html && !tournamentsCache && Date.now() - cabNamesAt > 60000) {
    cabNamesAt = Date.now();
    ensureTournamentsData().then(again).catch(() => {});
  }
}

// Trophies tab filter: All / Champion / Runner-up. Only hides cards, so nothing is refetched or redrawn.
function applyCabFilter(box, f) {
  if (!box.querySelector(".tc-chip")) f = "all"; // no chips (one kind only) = nothing to filter
  box.dataset.f = f;
  box.querySelectorAll(".tc-chip").forEach((c) => c.classList.toggle("active", c.dataset.f === f));
  box.querySelectorAll(".tc").forEach((c) => c.classList.toggle("hidden", f !== "all" && c.dataset.k !== f));
}
$("pf-cabinet").addEventListener("click", (e) => {
  const chip = e.target.closest(".tc-chip");
  if (chip) applyCabFilter($("pf-cabinet"), chip.dataset.f);
});

["pf", "pv"].forEach((pfx) => $(`${pfx}-cabinet`).addEventListener("click", (e) => {
  const tg = e.target.closest(".cab-toggle");
  if (!tg) return;
  const box = $(`${pfx}-cabinet`), open = !tg.classList.contains("open");
  tg.classList.toggle("open", open);
  tg.setAttribute("aria-expanded", open);
  tg.querySelector("span").textContent = t(open ? "cab_show_less" : "cab_show_all").replace("{n}", box.querySelectorAll(".cab-row").length);
  box.querySelector(".cab-list").classList.toggle("hidden", !open);
  box.dataset.open = open ? "1" : "0";
}));

// ---------------- achievements (own profile) ----------------
// Completed ones are stored on the player doc: achievements = { id: completedAtMs }. The app compares the player's numbers
// with the targets each time they open it; anything newly reached is saved (with the real date of the match / Final that
// reached it) and announced once. A player whose doc has no `achievements` yet is "backfilled" silently with their old ones.
const achStore = (id) => (currentPlayer && currentPlayer.achievements && typeof currentPlayer.achievements === "object" ? currentPlayer.achievements : null);
const achNewKey = (id) => `padelx_ach_new_${id}`; // ids completed but not looked at yet (per device)
const achNewList = (id) => { try { return JSON.parse(localStorage.getItem(achNewKey(id)) || "[]"); } catch (e) { return []; } };
function achMetricsNow(p) { return achievementMetrics(p, (h2hCache.finals && h2hCache.finals.history) || []); }
let achBusy = false;
async function checkAchievements() {
  const p = currentPlayer;
  if (!p || achBusy || !(h2hCache.finals && h2hCache.finals.history)) return; // needs the Finals loaded
  const have = achStore(p);
  const ver = have ? (typeof have._v === "number" ? have._v : 1) : ACH_VERSION; // which list the stored map was made against
  const fresh = achievementsMet(achMetricsNow(p)).filter((id) => !(have && have[id]));
  const needVer = !!have && ver < ACH_VERSION;
  if (have && !fresh.length && !needVer) return; // nothing new: no reads, no writes
  achBusy = true;
  try {
    let dates = {};
    const now = Date.now();
    if (fresh.length) {
      let matches = [];
      try { matches = await loadMyMatches(); } catch (e) { /* no matches: dated today */ }
      dates = achievementDates(fresh, p.id, matches, h2hCache.finals.history, now);
    }
    if (!currentPlayer || currentPlayer.id !== p.id) return;
    const ref = doc(db, "players", p.id);
    if (!have) await updateDoc(ref, { achievements: { ...dates, _v: ACH_VERSION } });
    else await updateDoc(ref, { ...Object.fromEntries(Object.keys(dates).map((id) => [`achievements.${id}`, dates[id]])), ...(needVer ? { "achievements._v": ACH_VERSION } : {}) });
    currentPlayer.achievements = { ...(have || {}), ...dates, _v: ACH_VERSION };
    // announce only what was really reached just now; ones that a newer list added and the player already had are recorded silently
    const loud = have ? fresh.filter((id) => (ACHIEVEMENTS.find((a) => a.id === id).v || 1) <= ver) : [];
    if (loud.length) {
      try { localStorage.setItem(achNewKey(p.id), JSON.stringify([...new Set([...achNewList(p.id), ...loud])])); } catch (e) { /* storage blocked */ }
      showAchievementPopup(loud);
    }
    paintAchievements();
  } catch (err) {
    console.error(err); // not saved this time: the next open tries again
  } finally {
    achBusy = false;
  }
}

// ---- tags: shown on the own profile and on every other player's profile; Finals come from the cached Final matches ----
const tagPillHtml = (tg) => `<span class="badge-pill tg tg-${tg.level}" title="${tg.name} · ${tg.level}/${tg.max}">${tg.name}<b dir="ltr">Lv.${tg.level}</b></span>`;
function paintTags(pfx, p) {
  const el = $(`${pfx}-tags`);
  if (!el) return;
  el.innerHTML = playerTags(p, (h2hCache.finals && h2hCache.finals.history) || []).map(tagPillHtml).join("");
}

function achCardHtml(a, m, store) {
  const done = !!(store && store[a.id]) || (m[a.metric] ?? 0) >= a.target;
  const cur = Math.min(m[a.metric] ?? 0, a.target), pct = Math.round((cur / a.target) * 100);
  const star = `<svg viewBox="0 0 24 24" width="22" height="22" fill="${done ? "currentColor" : "none"}" stroke="currentColor" stroke-width="${done ? 1.5 : 1.8}" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l2.6 5.6 6.1.7-4.5 4.2 1.2 6L12 16.5 6.6 19.5l1.2-6L3.3 9.3l6.1-.7z"/></svg>`;
  const check = done ? `<span class="ach-check"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg></span>` : "";
  const foot = done
    ? `<span class="ach-done">${t("ach_completed")}</span><span class="ach-date" dir="ltr">${dateLabel((store && store[a.id]) || Date.now())}</span>`
    : `<span dir="ltr">${cur} / ${a.target}</span><span dir="ltr">${pct}%</span>`;
  const tg = tagOfAchievement(a.id); // this card gives a tag
  return `<div class="ach${done ? " done" : ""}">${check}<div class="ach-top"><span class="ach-ic">${star}</span><div class="ach-tx"><b>${t(`ach_${a.id}`)}</b><small>${t(`ach_${a.id}_d`)}</small></div></div>
    <div class="ach-bar"><i style="width:${done ? 100 : pct}%"></i></div><div class="ach-foot">${foot}</div>${tg ? `<div class="ach-tag"><span class="badge-pill tg tg-${tg.level}${done ? "" : " off"}">${tg.name}<b dir="ltr">Lv.${tg.level}</b></span></div>` : ""}</div>`;
}
function paintAchievements() {
  const box = $("pf-ach");
  if (!box || !currentPlayer) return;
  const store = achStore(currentPlayer), m = achMetricsNow(currentPlayer);
  const doneN = ACHIEVEMENTS.filter((a) => (store && store[a.id]) || (m[a.metric] ?? 0) >= a.target).length;
  const mine = playerTags(currentPlayer, (h2hCache.finals && h2hCache.finals.history) || []);
  box.innerHTML = `<div class="rv-hd ach-hd"><span>${t("ach_title")}</span><small>${t("ach_summary").replace("{c}", doneN).replace("{n}", ACHIEVEMENTS.length)}</small></div>` +
    `<div class="ach-tags"><small>${t("ach_your_tags")}</small><div class="badge-row">${mine.length ? mine.map(tagPillHtml).join("") : `<span class="ach-notags">${t("ach_no_tags")}</span>`}</div></div><div class="ach-hint">${t("ach_tag_hint")}</div>` +
    ["wins", "played", "titles", "finals"].map((g) => {
      const list = ACHIEVEMENTS.filter((a) => a.group === g);
      const n = list.filter((a) => (store && store[a.id]) || (m[a.metric] ?? 0) >= a.target).length;
      return `<div class="ach-sec"><span>${t(`ach_group_${g}`)}</span><small>${n} / ${list.length}</small></div><div class="ach-grid">${list.map((a) => achCardHtml(a, m, store)).join("")}</div>`;
    }).join("");
  paintAchBadge();
}
function paintAchBadge() {
  const badge = $("pf-ach-badge");
  if (!badge || !currentPlayer) return;
  const n = achNewList(currentPlayer.id).length;
  badge.textContent = n; badge.classList.toggle("hidden", !n);
}
function showAchievementPopup(ids) {
  const old = document.getElementById("ach-pop");
  if (old) old.remove();
  const el = document.createElement("div");
  el.id = "ach-pop"; el.className = "ach-pop";
  const one = ids.length === 1;
  el.innerHTML = `<div class="ach-pop-card" role="dialog" aria-modal="true"><div class="ach-pop-star"><svg viewBox="0 0 24 24" width="40" height="40" fill="currentColor" aria-hidden="true"><path d="M12 3l2.6 5.6 6.1.7-4.5 4.2 1.2 6L12 16.5 6.6 19.5l1.2-6L3.3 9.3l6.1-.7z"/></svg></div>
    <div class="ach-pop-hd">${t(one ? "ach_new_one" : "ach_new_many")}</div>
    <div class="ach-pop-list">${ids.map((id) => `<div><b>${t(`ach_${id}`)}</b><small>${t(`ach_${id}_d`)}</small></div>`).join("")}</div>
    <div class="ach-pop-btns"><button type="button" class="btn btn-primary" data-ach-go>${t("ach_view")}</button><button type="button" class="btn btn-ghost" data-ach-close>${t("ach_close")}</button></div></div>`;
  el.addEventListener("click", (e) => {
    if (e.target.closest("[data-ach-go]")) { el.remove(); document.querySelector('#profile-main-subtab-bar [data-profile-subtab="achievements"]')?.click(); return; }
    if (e.target === el || e.target.closest("[data-ach-close]")) el.remove();
  });
  document.body.appendChild(el);
}

// ---------------- Hall of Fame page (opened from the Leaderboard tab) ----------------
function hallHtml() {
  const f = h2hCache.finals, hist = (f && f.history) || [];
  if (!hist.length) return `<div class="rv-empty">${t("hall_empty")}</div>`;
  const nameOf = (id) => { const p = playerOf(id); return h2hEsc(p ? p.name || "—" : "—"); };
  const avOf = (id) => { const p = playerOf(id); return p ? avatarHtml(p) : "?"; };
  const tName = (tid) => (tournamentsCache || []).find((x) => x.id === tid)?.name || "";
  let rank = 0;
  const board = titleBoard(f.map).map((x, i, a) => {
    rank = i > 0 && a[i - 1].champ === x.champ && a[i - 1].runner === x.runner ? rank : i + 1;
    return `<button class="hall-row" type="button" data-player-id="${h2hEsc(x.id)}">
      <span class="hall-n">${rank}</span><span class="avatar hall-av${champClass(x.id)}">${avOf(x.id)}</span>
      <span class="hall-nm">${nameOf(x.id)}</span>
      ${x.runner ? `<small class="hall-rn">${t("h2h_runner").replace("{n}", x.runner)}</small>` : ""}
      <span class="champ-titles" dir="ltr">${TROPHY_SVG}&times;${x.champ}</span></button>`;
  }).slice(0, 10).join("");
  const cards = hist.map((r) => `<div class="hall-t">
      <div class="hall-t-hd"><b>${TROPHY_SVG}${h2hEsc(tName(r.tid) || t("cab_tournament"))}</b><small>${dateLabel(r.at)}</small></div>
      <div class="champ-pair">${r.win.map((id) => `<button class="champ-p" type="button" data-player-id="${h2hEsc(id)}"><span class="avatar champ-av">${avOf(id)}</span><span class="champ-n">${nameOf(id)}</span></button>`).join("")}</div>
      <div class="hall-score" dir="ltr">${r.score[0]} – ${r.score[1]}</div>
      <div class="hall-ru">${t("hall_runner")}: ${r.lose.map(nameOf).join(" + ")}</div></div>`).join("");
  return `${board ? `<div class="hall-sec">${t("hall_most")}</div>${board}` : ""}<div class="hall-sec">${t("hall_all")}</div>${cards}`;
}
async function renderHall() {
  const body = $("hall-body");
  if (!(h2hCache.finals && h2hCache.finals.history)) body.innerHTML = '<span class="spinner"></span>';
  try {
    await Promise.all([loadFinalTitles(), leaderboardCache ? null : ensureLeaderboardData(), ensureTournamentsData().catch(() => {})]);
    if (hallOpen) body.innerHTML = hallHtml();
  } catch (err) {
    console.error(err);
    if (hallOpen) body.innerHTML = `<div class="rv-empty">${t("leaderboard_err")}</div>`;
  }
}
function openHallView() {
  const scroller = document.querySelector(".content-scroll");
  hallScroll = scroller.scrollTop;
  viewApp.classList.add("hidden");
  tabbar.classList.add("hidden");
  settingsBtn.classList.add("hidden");
  settingsBackBtn.classList.remove("hidden");
  viewHall.classList.remove("hidden");
  hallOpen = true;
  scroller.scrollTop = 0;
  renderHall();
}
function closeHallView() {
  viewHall.classList.add("hidden");
  viewApp.classList.remove("hidden");
  tabbar.classList.remove("hidden");
  settingsBtn.classList.remove("hidden");
  settingsBackBtn.classList.add("hidden");
  hallOpen = false;
  document.querySelector(".content-scroll").scrollTop = hallScroll;
}
$("hall-entry").addEventListener("click", openHallView);
$("hall-body").addEventListener("click", (e) => {
  const el = e.target.closest("[data-player-id]");
  if (!el) return;
  closeHallView(); // back from the profile lands on the Leaderboard, where the page was opened
  openPlayerView(el.dataset.playerId);
});
$("hm-champions").addEventListener("click", (e) => {
  const el = e.target.closest("[data-player-id]");
  if (el) openPlayerView(el.dataset.playerId);
});
async function renderChampBanner(players, tournamentsReady) {
  const box = $("hm-champions");
  try {
    await loadFinalTitles();
    const latest = h2hCache.finals && h2hCache.finals.latest;
    const champs = latest ? latest.ids.map((id) => players.find((p) => p.id === id)).filter(Boolean) : [];
    if (!champs.length) { box.classList.add("hidden"); return; }
    await tournamentsReady;
    const tr = (tournamentsCache || []).find((x) => x.id === latest.tid);
    const sub = [tr && tr.name ? h2hEsc(tr.name) : "", dateLabel(latest.at)].filter(Boolean).join(" · ");
    box.innerHTML = `<div class="champ-label">${TROPHY_SVG}<span data-i18n="champ_banner_label">${t("champ_banner_label")}</span></div>
      ${sub ? `<div class="champ-sub">${sub}</div>` : ""}
      <div class="champ-pair">${champs.map((p) => `<button class="champ-p" type="button" data-player-id="${p.id}"><span class="avatar champ-av">${avatarHtml(p)}</span><span class="champ-n">${h2hEsc(p.name || "—")}</span></button>`).join("")}</div>`;
    box.classList.remove("hidden");
  } catch (err) { box.classList.add("hidden"); }
}

const playerNameOf = (id) => {
  if (id === currentPlayer.id) return t("h2h_you");
  const p = (leaderboardCache || []).find((x) => x.id === id);
  return p ? (p.name || "—") : "—";
};
const playerOf = (id) => (leaderboardCache || []).find((x) => x.id === id) || null;
const dateLabel = (ms) => (ms ? new Date(ms).toLocaleDateString(getLang() === "ar" ? "ar-EG" : "en-US", { day: "numeric", month: "short", year: "numeric" }) : "");
const roundLabel = (r) => {
  if (getLang() !== "ar") return r;
  return r.replace(/^Group (\d+) · Round (\d+)/, "الجروب $1 · جولة $2").replace(/^Quarter-final/, "ربع النهائي")
    .replace(/^Semi-final/, "نصف النهائي").replace(/^Third place/, "المركز الثالث").replace(/^Final/, "النهائي").replace(/^Knockout/, "دور الإقصاء");
};
const TROPHY_SVG = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 4h10v5a5 5 0 0 1-10 0V4z"/><path d="M7 6H4v2a3 3 0 0 0 3 3M17 6h3v2a3 3 0 0 1-3 3M12 14v4M8 20h8"/></svg>';

async function loadH2H(p) {
  const box = $("pv-h2h");
  box.classList.remove("hidden");
  box.innerHTML = '<span class="spinner"></span>';
  try {
    const [mine, titles] = await Promise.all([loadMyMatches(), loadFinalTitles()]);
    try { await ensureTournamentsData(); } catch (e) { console.error(e); } // only for the tournament names
    if (!viewedPlayer || viewedPlayer.id !== p.id) return; // the user already moved on
    box.innerHTML = h2hHtml(p, mine, titles);
    box.querySelector(".h2h-toggle")?.addEventListener("click", () => {
      box.querySelector(".h2h-list").classList.toggle("hidden");
      box.querySelector(".h2h-toggle").classList.toggle("open");
    });
  } catch (err) {
    console.error(err);
    if (viewedPlayer && viewedPlayer.id === p.id) box.innerHTML = `<div class="h2h-err">${t("leaderboard_err")}</div>`;
  }
}

function h2hHtml(p, mine, titles) {
  const me = currentPlayer;
  const { against, together } = h2hBetween(me.id, p.id, mine);
  const myWins = against.filter((m) => m.won).length;
  const theirWins = against.length - myWins;
  const firstName = (p.name || "—").split(" ")[0];
  const tt = (id) => titles.get(id) || { champ: 0, runner: 0 };
  const tile = (label, id) => `<div class="h2h-tile"><b>${TROPHY_SVG}${tt(id).champ}</b><span>${h2hEsc(label)}</span><small>${t("h2h_runner").replace("{n}", tt(id).runner)}</small></div>`;
  const rec = against.length
    ? `<span class="${myWins > theirWins ? "lead" : ""}">${myWins}</span><i>–</i><span class="${theirWins > myWins ? "lead" : ""}">${theirWins}</span>`
    : `<span>0</span><i>–</i><span>0</span>`;
  const sub = against.length ? t("h2h_played").replace("{n}", against.length) : t("h2h_none");
  const tName = (tid) => (tournamentsCache || []).find((x) => x.id === tid)?.name || "";
  const row = (m) => `<div class="h2h-m ${m.won ? "w" : "l"}">
      <div class="h2h-mtop"><span>${dateLabel(m.at)}${tName(m.tid) ? " · " + h2hEsc(tName(m.tid)) : ""}</span><span>${h2hEsc(roundLabel(m.round))}</span></div>
      <div class="h2h-mrow"><span class="tm">${m.myTeam.map((id) => h2hEsc(playerNameOf(id))).join(" + ")}</span><span class="sc">${m.mine} - ${m.theirs}</span><span class="tm end">${m.theirTeam.map((id) => h2hEsc(playerNameOf(id))).join(" + ")}</span></div>
    </div>`;
  const togetherWins = together.filter((m) => m.won).length;
  return `
    <div class="h2h-hd">${t("h2h_title")}</div>
    <div class="h2h-vs">
      <div class="h2h-pl"><div class="avatar h2h-av">${avatarHtml(me)}</div><div class="n">${t("h2h_you")}</div><div class="r">${isRanked(me) ? Math.round(me.ratingPoints) : "—"}</div></div>
      <div class="h2h-rec"><div class="h2h-score">${rec}</div><small>${sub}</small></div>
      <div class="h2h-pl"><div class="avatar h2h-av">${avatarHtml(p)}</div><div class="n">${h2hEsc(firstName)}</div><div class="r">${isRanked(p) ? Math.round(p.ratingPoints) : "—"}</div></div>
    </div>
    <div class="h2h-tiles">${tile(t("h2h_you"), me.id)}${tile(firstName, p.id)}</div>
    ${together.length ? `<div class="h2h-together">${t("h2h_together").replace("{n}", together.length).replace("{w}", togetherWins)}</div>` : ""}
    ${against.length ? `<button class="h2h-toggle" type="button"><span>${t("h2h_details").replace("{n}", against.length)}</span><i></i></button>
    <div class="h2h-list hidden">${against.map(row).join("")}</div>` : ""}`;
}

async function loadRivals() {
  const box = $("pf-rivals");
  if (!box || !currentPlayer) return;
  box.classList.remove("hidden");
  if (!box.dataset.ready) box.innerHTML = '<span class="spinner"></span>';
  try {
    const mine = await loadMyMatches();
    if (!leaderboardCache) await ensureLeaderboardData();
    const r = rivalsOf(currentPlayer.id, mine);
    const rows = [
      ["nemesis", "red", r.nemesis, (x) => t("rv_nemesis_sub").replace("{w}", x.wins).replace("{n}", x.played), (x) => `${x.wins} – ${x.losses}`],
      ["victim", "lime", r.victim, (x) => t("rv_victim_sub").replace("{w}", x.wins).replace("{n}", x.played), (x) => `${x.wins} – ${x.losses}`],
      ["faced", "blue", r.mostFaced, (x) => t("rv_faced_sub").replace("{n}", x.played), (x) => `${x.wins} – ${x.losses}`],
      ["partner", "gold", r.bestPartner, (x) => t("rv_partner_sub").replace("{w}", x.wins).replace("{n}", x.played), (x) => `${x.wins}/${x.played}`]
    ].filter((row) => row[2]);
    const ICON = {
      nemesis: '<path d="M13 2 4 14h7l-1 8 9-12h-7l1-8z"/>',
      victim: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1.2"/>',
      faced: '<path d="M4 4l7 7M20 4l-7 7M4 20l7-7M20 20l-7-7"/>',
      partner: '<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/>'
    };
    box.innerHTML = `<div class="rv-hd"><span>${t("rv_title")}</span><small>${t("rv_sub")}</small></div>` + (rows.length
      ? rows.map(([key, tone, x, subFn, recFn]) => {
          const pl = playerOf(x.id);
          return `<button class="rv-row" type="button" data-player-id="${h2hEsc(x.id)}">
            <span class="rv-ic ${tone}"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON[key]}</svg></span>
            <span class="rv-tx"><small>${t("rv_" + key)}</small><b>${h2hEsc(pl ? pl.name : "—")}</b></span>
            <span class="rv-rec">${recFn(x)}<small>${subFn(x)}</small></span>
          </button>`;
        }).join("")
      : `<div class="rv-empty">${t("rv_empty")}</div>`);
    box.dataset.ready = "1";
  } catch (err) {
    console.error(err);
    box.innerHTML = `<div class="rv-empty">${t("leaderboard_err")}</div>`;
  }
}
$("pf-rivals")?.addEventListener("click", (e) => {
  const el = e.target.closest("[data-player-id]");
  if (el) openPlayerView(el.dataset.playerId);
});

// ---------------- tournament rules page ----------------
// One document, config/tournamentRules, written by the admin (Rules tab). Players only read it.
// Rule numbers run through the whole page so a rule can be quoted as "rule 12". A rule is "new"
// for a player when it was published/changed after the newest rule they had seen when they last
// opened the page (a number saved on this device — no clock comparison between devices).
const RULES_SEEN_KEY = "padelx_rules_seen";
let rulesData = null;
let rulesLoadedAt = 0;

async function loadRules(force = false) {
  if (rulesData && !force && Date.now() - rulesLoadedAt < 300000) return rulesData;
  const snap = await getDoc(doc(db, "config", "tournamentRules"));
  const d = snap.exists() ? (snap.data() || {}) : {};
  rulesData = { sections: Array.isArray(d.sections) ? d.sections : [] };
  rulesLoadedAt = Date.now();
  return rulesData;
}

const rulesStamp = (r) => Math.max(Number(r.updatedAt) || 0, Number(r.createdAt) || 0);
const rulesAll = (d) => d.sections.flatMap((s) => Array.isArray(s.rules) ? s.rules : []);

function newRulesCount(d) {
  const seen = Number(localStorage.getItem(RULES_SEEN_KEY)) || 0;
  return rulesAll(d).filter((r) => rulesStamp(r) > seen).length;
}

// Shows the "Tournament rules" button on the Tournaments tab (only when rules exist) and its "New" mark.
async function refreshRulesEntry() {
  try {
    const d = await loadRules();
    $("rules-entry").classList.toggle("hidden", rulesAll(d).length === 0);
    $("rules-entry-new").classList.toggle("hidden", newRulesCount(d) === 0);
  } catch (err) {
    console.error(err);
  }
}

function renderRules() {
  const body = $("rules-body");
  body.innerHTML = "";
  const sections = ((rulesData && rulesData.sections) || []).filter((s) => Array.isArray(s.rules) && s.rules.length > 0);
  if (sections.length === 0) {
    const empty = document.createElement("div");
    empty.className = "tourney-empty";
    empty.textContent = t("rules_empty");
    body.appendChild(empty);
    $("rules-updated").textContent = "—";
    return;
  }
  const recent = Date.now() - 14 * 24 * 60 * 60 * 1000;
  let n = 0;
  let latest = 0;
  sections.forEach((sec) => {
    const h = document.createElement("h2");
    h.className = "rules-section-title";
    h.textContent = sec.title || "";
    body.appendChild(h);
    sec.rules.forEach((r) => {
      n++;
      const stamp = rulesStamp(r);
      latest = Math.max(latest, stamp);
      const hasBody = !!(r.body && String(r.body).trim());
      const item = document.createElement(hasBody ? "details" : "div");
      item.className = "rule" + (hasBody ? "" : " static");
      const head = document.createElement(hasBody ? "summary" : "div");
      head.className = "rule-head";
      const num = document.createElement("span");
      num.className = "rule-num";
      num.textContent = n;
      const title = document.createElement("span");
      title.className = "rule-title";
      title.textContent = r.title || "";
      head.append(num, title);
      if (stamp > recent) {
        const pill = document.createElement("span");
        pill.className = "rules-new-pill";
        pill.textContent = t("rules_new");
        head.appendChild(pill);
      }
      if (hasBody) {
        const chev = document.createElement("span");
        chev.className = "rule-chev";
        chev.textContent = "▾";
        head.appendChild(chev);
      }
      item.appendChild(head);
      if (hasBody) {
        const det = document.createElement("div");
        det.className = "rule-body";
        det.textContent = r.body;
        item.appendChild(det);
      }
      body.appendChild(item);
    });
  });
  $("rules-updated").textContent = latest
    ? new Date(latest).toLocaleDateString(getLang() === "ar" ? "ar-EG" : "en-US", { day: "numeric", month: "short", year: "numeric" })
    : "—";
}

async function openRulesView() {
  try {
    const d = await loadRules();
    const scroller = document.querySelector(".content-scroll");
    rulesOverlayScroll = scroller.scrollTop;
    viewApp.classList.add("hidden");
    tabbar.classList.add("hidden");
    settingsBtn.classList.add("hidden");
    settingsBackBtn.classList.remove("hidden");
    viewRules.classList.remove("hidden");
    rulesOverlayOpen = true;
    scroller.scrollTop = 0;
    renderRules();
    // remember the newest rule seen, so only later changes show as "New" next time
    const newest = Math.max(0, ...rulesAll(d).map(rulesStamp));
    if (newest > 0) localStorage.setItem(RULES_SEEN_KEY, String(newest));
    $("rules-entry-new").classList.add("hidden");
  } catch (err) {
    console.error(err);
  }
}

function closeRulesView() {
  viewRules.classList.add("hidden");
  viewApp.classList.remove("hidden");
  tabbar.classList.remove("hidden");
  settingsBtn.classList.remove("hidden");
  settingsBackBtn.classList.add("hidden");
  rulesOverlayOpen = false;
  document.querySelector(".content-scroll").scrollTop = rulesOverlayScroll;
}

$("rules-entry").addEventListener("click", openRulesView);

function updateLangButtons() {
  const lang = getLang();
  $("lang-ar-btn").classList.toggle("active", lang === "ar");
  $("lang-en-btn").classList.toggle("active", lang === "en");
}

$("lang-ar-btn").addEventListener("click", () => switchLanguage("ar"));
$("lang-en-btn").addEventListener("click", () => switchLanguage("en"));
$("login-lang-btn").addEventListener("click", () => switchLanguage(getLang() === "ar" ? "en" : "ar"));

function switchLanguage(lang) {
  if (getLang() === lang) return;
  setLang(lang);
  applyStaticTranslations();
  updateLangButtons();
  // re-render dynamic content in place (no navigation) so translated labels refresh
  // even while the Settings screen stays open.
  if (currentPlayer) {
    refreshProfileDisplay(currentPlayer);
    loadHome(); // safe: only updates Home tab content, no view/tab navigation
    if (playerOverlayOpen && viewedPlayer) renderPlayerView(viewedPlayer);
    if (rulesOverlayOpen) renderRules();
    if (hallOpen) renderHall();
  }
}

// ---------------- playing side (player can change it any time) ----------------
$("pf-side-select").addEventListener("change", async (e) => {
  const select = e.target;
  const previous = currentPlayer.playingSide || "";
  select.disabled = true;
  try {
    await updateDoc(doc(db, "players", currentPlayer.id), { playingSide: select.value });
    currentPlayer.playingSide = select.value;
  } catch (err) {
    console.error(err);
    select.value = previous;
  } finally {
    select.disabled = false;
  }
});

// ---------------- avatar upload ----------------
$("avatar-edit-btn").addEventListener("click", () => $("avatar-input").click());
$("change-photo-link").addEventListener("click", () => $("avatar-input").click());

$("avatar-input").addEventListener("change", async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  try {
    const dataUrl = await resizeImageToDataUrl(file, 200);
    await updateDoc(doc(db, "players", currentPlayer.id), { avatarUrl: dataUrl });
    currentPlayer.avatarUrl = dataUrl;
    refreshProfileDisplay(currentPlayer);
    leaderboardCache = null; // photo should show next time leaderboard loads
  } catch (err) {
    console.error(err);
  } finally {
    e.target.value = "";
  }
});

function resizeImageToDataUrl(file, size) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const reader = new FileReader();
    reader.onload = () => { img.src = reader.result; };
    reader.onerror = reject;
    img.onload = () => {
      const canvas = document.createElement("canvas");
      canvas.width = size;
      canvas.height = size;
      const ctx = canvas.getContext("2d");
      const minSide = Math.min(img.width, img.height);
      const sx = (img.width - minSide) / 2;
      const sy = (img.height - minSide) / 2;
      ctx.drawImage(img, sx, sy, minSide, minSide, 0, 0, size, size);
      resolve(canvas.toDataURL("image/jpeg", 0.72));
    };
    img.onerror = reject;
    reader.readAsDataURL(file);
  });
}

// ---------------- tabs ----------------
const tabButtons = document.querySelectorAll(".tab-btn");
const tabPanels = {
  home: $("tab-home"),
  tournaments: $("tab-tournaments"),
  marketplace: $("tab-marketplace"),
  leaderboard: $("tab-leaderboard"),
  profile: $("tab-profile")
};
let leaderboardCache = null; // array of {id, rank, inactive, missed, ...data}, shared between Home + Leaderboard tabs
let leaderboardRaw = null; // the players as loaded (before activity is worked out)
let leaderboardActiveCount = 0;
let tournamentsCache = null; // array of {id, ...data}, shared between Home + Tournaments tabs
let tournamentsFilter = "current"; // Tournaments tab dropdown: "current" (upcoming + live) | "completed" | "all"

function switchTab(target) {
  tabButtons.forEach((b) => b.classList.toggle("active", b.dataset.tab === target));
  Object.entries(tabPanels).forEach(([key, panel]) => {
    panel.classList.toggle("hidden", key !== target);
  });
  if (target === "leaderboard") loadLeaderboard();
  if (target === "tournaments") { loadTournamentsTab(); refreshRulesEntry(); }
  if (target === "marketplace") loadMarketTab();
  if (target === "profile") loadRivals();
}

tabButtons.forEach((btn) => {
  btn.addEventListener("click", () => switchTab(btn.dataset.tab));
});

document.querySelectorAll(".view-all[data-goto]").forEach((btn) => {
  btn.addEventListener("click", () => switchTab(btn.dataset.goto));
});

// ---------------- tournaments sub-tabs (list / requests) ----------------
// Scoped to #tab-tournaments only — otherwise this generic .subtab-btn
// selector would also catch the new Profile/History subtabs below and cause
// cross-talk between the two independent subtab groups.
document.querySelectorAll("#tab-tournaments .subtab-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll("#tab-tournaments .subtab-btn").forEach((b) => b.classList.toggle("active", b === btn));
    $("tournaments-subtab-list").classList.toggle("hidden", btn.dataset.subtab !== "list");
    $("tournaments-subtab-requests").classList.toggle("hidden", btn.dataset.subtab !== "requests");
    if (btn.dataset.subtab === "requests") loadRequestsSubtab();
    // Refresh the tournaments list (and its registered-players counts) whenever
    // coming back from Requests — e.g. right after accepting/declining a
    // request, so the count reflects reality without needing a full page reload.
    if (btn.dataset.subtab === "list") loadTournamentsTab();
  });
});

// ---------------- profile sub-tabs (Profile / History / Trophies) ----------------
document.querySelectorAll("#profile-main-subtab-bar .subtab-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll("#profile-main-subtab-bar .subtab-btn").forEach((b) => b.classList.toggle("active", b === btn));
    $("profile-subtab-main").classList.toggle("hidden", btn.dataset.profileSubtab !== "main");
    $("profile-subtab-history").classList.toggle("hidden", btn.dataset.profileSubtab !== "history");
    $("profile-subtab-trophies").classList.toggle("hidden", btn.dataset.profileSubtab !== "trophies");
    $("profile-subtab-achievements").classList.toggle("hidden", btn.dataset.profileSubtab !== "achievements");
    if (btn.dataset.profileSubtab === "achievements") {
      paintAchievements();
      primeChampions(() => { paintAchievements(); checkAchievements(); });
      try { localStorage.removeItem(achNewKey(currentPlayer.id)); } catch (e) { /* storage blocked */ }
      paintAchBadge();
    }
    if (btn.dataset.profileSubtab === "trophies") {
      paintCabinet("pf", currentPlayer);
      primeChampions(() => paintCabinet("pf", currentPlayer));
    }
    if (btn.dataset.profileSubtab === "history") {
      const activeInner = $("history-inner-subtab-bar").querySelector(".subtab-btn.active");
      if (!activeInner || activeInner.dataset.historySubtab === "points") loadPointsHistory();
      else loadCoinsHistoryTab();
    }
  });
});

// ---------------- history sub-tabs (Points / Coins) ----------------
document.querySelectorAll("#history-inner-subtab-bar .subtab-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll("#history-inner-subtab-bar .subtab-btn").forEach((b) => b.classList.toggle("active", b === btn));
    $("history-subtab-points").classList.toggle("hidden", btn.dataset.historySubtab !== "points");
    $("history-subtab-coins").classList.toggle("hidden", btn.dataset.historySubtab !== "coins");
    if (btn.dataset.historySubtab === "points") loadPointsHistory();
    else loadCoinsHistoryTab();
  });
});

async function loadRequestsSubtab(getTeams = fetchTeams) {
  const loadingEl = $("requests-loading");
  const listEl = $("requests-list");
  const emptyEl = $("requests-empty");
  loadingEl.classList.remove("hidden");
  listEl.classList.add("hidden");
  emptyEl.classList.add("hidden");

  try {
    const tournaments = await ensureTournamentsData();
    const relevant = tournaments.filter((tr) => tr.status !== "completed");

    const incomingByTournament = await Promise.all(
      relevant.map(async (tr) => {
        const teams = await getTeams(tr.id);
        return myIncomingRequests(teams, currentPlayer.id).map((team) => ({ tournamentId: tr.id, team }));
      })
    );
    const allIncoming = incomingByTournament.flat();

    loadingEl.classList.add("hidden");

    const totalRequests = allIncoming.reduce((sum, x) => sum + (x.team.joinRequests || []).length, 0);
    const badge = $("requests-badge");
    if (totalRequests > 0) {
      badge.textContent = totalRequests;
      badge.classList.remove("hidden");
    } else {
      badge.classList.add("hidden");
    }

    if (allIncoming.length === 0) {
      emptyEl.classList.remove("hidden");
      return;
    }

    listEl.innerHTML = "";
    for (const { tournamentId, team } of allIncoming) {
      for (const requesterId of team.joinRequests || []) {
        const card = await buildRequestCard(tournamentId, team, requesterId);
        listEl.appendChild(card);
      }
    }
    listEl.classList.remove("hidden");
  } catch (err) {
    console.error(err);
    loadingEl.textContent = t("leaderboard_err");
  }
}

async function buildRequestCard(tournamentId, team, requesterId) {
  const pDoc = await getDoc(doc(db, "players", requesterId));
  const p = pDoc.exists() ? { id: requesterId, ...pDoc.data() } : { id: requesterId, name: "—" };

  const matches = p.matchesPlayed ?? 0;
  const wins = p.wins ?? 0;
  const winRate = matches > 0 ? `${Math.round((wins / matches) * 100)}%` : "—";
  const meta = tierMeta(tierFromPoints(p.ratingPoints));

  const card = document.createElement("div");
  card.className = "request-card";
  card.innerHTML = `
    <div class="request-card-head" data-toggle-stats>
      <div class="avatar" style="width:44px;height:44px;font-size:16px;">${avatarHtml(p)}</div>
      <div>
        <div class="request-card-name">${p.name || "—"}</div>
        <div class="request-card-sub">#${team.teamNumber} · ${t("wants_to_join_your_team")}${tiersEnabled && isRanked(p) ? ` · ${meta.displayName}` : ""}</div>
      </div>
    </div>
    <div class="request-card-stats">
      <div class="stat-box"><div class="num">${Math.round(p.ratingPoints ?? 0)}</div><div class="lbl">${t("pts")}</div></div>
      <div class="stat-box"><div class="num">${matches}</div><div class="lbl">${t("profile_matches")}</div></div>
      <div class="stat-box"><div class="num">${winRate}</div><div class="lbl">${t("profile_winrate")}</div></div>
    </div>
    <div class="request-card-actions">
      <button class="btn btn-primary btn-sm" data-accept type="button">${t("accept_btn")}</button>
      <button class="btn btn-ghost btn-sm" data-decline type="button">${t("decline_btn")}</button>
    </div>
  `;

  card.querySelector("[data-toggle-stats]").addEventListener("click", () => {
    card.querySelector(".request-card-stats").classList.toggle("show");
  });
  card.querySelector("[data-accept]").addEventListener("click", async (e) => {
    e.target.disabled = true;
    e.target.textContent = t("accepting");
    try {
      await acceptJoinRequest(tournamentId, team.id, requesterId);
      leaderboardCache = null; // roster changed
      loadRequestsSubtab();
    } catch (err) {
      console.error(err);
      e.target.disabled = false;
      e.target.textContent = t("accept_btn");
    }
  });
  card.querySelector("[data-decline]").addEventListener("click", async (e) => {
    e.target.disabled = true;
    e.target.textContent = t("declining");
    try {
      await declineJoinRequest(tournamentId, team.id, requesterId);
      loadRequestsSubtab();
    } catch (err) {
      console.error(err);
      e.target.disabled = false;
      e.target.textContent = t("decline_btn");
    }
  });

  return card;
}

// ---------------- shared leaderboard data ----------------
async function ensureLeaderboardData(forceRefresh = false) {
  if (leaderboardCache && !forceRefresh) return leaderboardCache;
  const q = query(
    collection(db, "players"),
    where("isActive", "==", true),
    orderBy("ratingPoints", "desc")
  );
  const snap = await getDocs(q);
  // Unranked players (ratingPoints null) count as 0, so they sit at the end.
  leaderboardRaw = snap.docs
    .map((d) => ({ id: d.id, ...d.data() }))
    .sort((a, b) => (b.ratingPoints ?? 0) - (a.ratingPoints ?? 0) || String(a.name || "").localeCompare(String(b.name || ""))); // equal points: A-Z, only for the display order
  let tournaments = [];
  try { tournaments = await ensureTournamentsData(); } catch (err) { console.error(err); } // without it everybody counts as active
  rebuildLeaderboard(tournaments);
  return leaderboardCache;
}

// Numbers a list that is already sorted by points. Players on exactly the same points share
// a number (1, 1, 3 ...) — the next number skips, like in sports tables.
function withSharedRanks(list) {
  let prevPts = null, prevRank = 0;
  return list.map((p, i) => {
    const pts = p.ratingPoints ?? 0;
    const rank = i > 0 && pts === prevPts ? prevRank : i + 1;
    prevPts = pts; prevRank = rank;
    return { ...p, rank };
  });
}

// Works out who is active / inactive (see activityStatus in utils.js) and numbers the
// active players 1..N by points (ties share a number); inactive players come after them with no number.
function rebuildLeaderboard(tournaments) {
  const withActivity = leaderboardRaw.map((p) => ({ ...p, ...activityStatus(p, tournaments) }));
  const active = withSharedRanks(withActivity.filter((p) => !p.inactive));
  const inactive = withActivity.filter((p) => p.inactive).map((p) => ({ ...p, rank: null }));
  leaderboardActiveCount = active.length;
  leaderboardCache = [...active, ...inactive];
}

// After the player registers / unregisters the list can change who is active — recompute
// from what's already loaded (no extra reads).
function refreshLeaderboardActivity() {
  if (leaderboardRaw && leaderboardCache) rebuildLeaderboard(tournamentsCache || []);
}

function setInactivePill(elId, inactive) {
  const el = $(elId);
  el.querySelectorAll(".badge-pill.inactive").forEach((n) => n.remove());
  if (inactive) el.insertAdjacentHTML("beforeend", `<span class="badge-pill inactive">${t("inactive_label")}</span>`);
}

// ---------------- home tab ----------------
async function loadHome() {
  $("home-greeting").textContent = `${t("home_greeting_prefix")} ${(currentPlayer.name || "").split(" ")[0] || ""} 👋`;
  $("hm-code").textContent = currentPlayer.playerCode || "—";

  paintRankCard("hm", currentPlayer);

  loadAnnouncement();
  const tournamentsReady = Promise.resolve(loadHomeTournaments()).catch(() => {});

  try {
    const data = await ensureLeaderboardData();
    renderChampBanner(data, tournamentsReady);
    const mine = data.find((p) => p.id === currentPlayer.id);
    const isInactive = !!(mine && mine.inactive);
    $("hm-rank-value").textContent = mine ? (isInactive ? t("inactive_label") : `#${mine.rank} ${t("of")} ${leaderboardActiveCount}`) : "—";
    renderTopPlayers(data.filter((p) => isRanked(p) && !p.inactive).slice(0, 3));
    if (mine && !isInactive) updateRankTrend(mine.rank); else $("hm-rank-trend").classList.add("hidden");
    const note = $("hm-inactive-note");
    if (isInactive) {
      note.textContent = t(mine.registered ? "inactive_note_registered" : "inactive_note").replace("{n}", mine.missed) + " ";
      const go = document.createElement("button");
      go.className = "link-btn";
      go.type = "button";
      go.textContent = t("see_tournaments");
      go.addEventListener("click", () => switchTab("tournaments"));
      note.appendChild(go);
      note.classList.add("show");
    }
    else { note.classList.remove("show"); note.textContent = ""; }
    setInactivePill("pf-badges", isInactive);
  } catch (err) {
    console.error(err);
    $("hm-rank-value").textContent = "—";
  }
}

// ---------------- rank trend (weekly snapshot, purely client-driven) ----------------
async function updateRankTrend(currentRank) {
  const trendEl = $("hm-rank-trend");
  const snapshot = currentPlayer.rankSnapshot;
  const now = Date.now();
  const snapshotDate = snapshot?.capturedAt?.toDate ? snapshot.capturedAt.toDate().getTime() : null;
  const weekMs = 7 * 24 * 60 * 60 * 1000;

  if (snapshot && typeof snapshot.rank === "number") {
    const diff = snapshot.rank - currentRank; // positive = moved up (better)
    trendEl.classList.remove("hidden", "up", "down", "flat");
    if (diff > 0) {
      trendEl.textContent = `▲${diff}`;
      trendEl.classList.add("up");
    } else if (diff < 0) {
      trendEl.textContent = `▼${Math.abs(diff)}`;
      trendEl.classList.add("down");
    } else {
      trendEl.textContent = t("rank_no_change");
      trendEl.classList.add("flat");
    }
  } else {
    trendEl.classList.add("hidden");
  }

  // refresh the snapshot once a week so the next login shows a fresh comparison
  if (!snapshotDate || (now - snapshotDate) > weekMs) {
    try {
      await updateDoc(doc(db, "players", currentPlayer.id), {
        rankSnapshot: { rank: currentRank, capturedAt: new Date() }
      });
      currentPlayer.rankSnapshot = { rank: currentRank, capturedAt: { toDate: () => new Date() } };
    } catch (err) {
      console.error(err);
    }
  }
}

// Top 3 of Padel X as a podium (2 - 1 - 3). Used on Home and at the top of the
// Leaderboard "All" view. Lime = "best in Padel X" (the app's own colour), so it
// never gets mixed up with the rank colours (bronze/silver/gold/...), which stay
// on each player's avatar ring and small emblem.
function podiumHtml(players) {
  if (!players.length) return "";
  const crown = '<svg class="podium-crown" width="26" height="18" viewBox="0 0 26 18" aria-hidden="true"><polygon points="2,16 0,4 7,9 13,1 19,9 26,4 24,16" fill="#c9f24c"/></svg>';
  const col = (p, posFallback) => {
    if (!p) return "";
    const rk = typeof p.rank === "number" ? p.rank : posFallback; // shared places: two players can both be 1
    const pos = Math.min(rk, 3);
    const fam = lbRankFamily(p);
    const attr = fam ? ` data-rank="${fam}"` : "";
    const me = p.id === currentPlayer.id;
    const tier = fam ? `${rankEmblemSvg(fam, tierMeta(tierFromPoints(p.ratingPoints)).level, 14)}<span>${tierLabelFor(p)}</span>` : "";
    return `<div class="podium-col pos${pos}${me ? " me" : ""}"${attr} data-player-id="${p.id}">
      ${pos === 1 ? crown : ""}
      <div class="podium-avatar${isFoundingMember(p) ? " founding-ring" : ""}${champClass(p.id)}"${attr}>${avatarHtml(p)}</div>
      <div class="podium-name">${teamMiniHtml(p)}<span class="podium-name-text">${p.name || "—"}</span></div>
      <div class="podium-tier">${tier}</div>
      <div class="podium-pts">${Math.round(p.ratingPoints ?? 0)}</div>
      <div class="podium-bar">${rk}</div>
    </div>`;
  };
  // normal: 2nd on the left, 1st in the middle, 3rd on the right. Tie for 1st: both firsts side by side, then 3rd.
  const tiedFirst = players[1] && typeof players[0].rank === "number" && players[0].rank === players[1].rank;
  return tiedFirst
    ? `<div class="podium">${col(players[0], 1)}${col(players[1], 1)}${col(players[2], 3)}</div>`
    : `<div class="podium">${col(players[1], 2)}${col(players[0], 1)}${col(players[2], 3)}</div>`;
}

function renderTopPlayers(list) {
  primeChampions(() => renderTopPlayers(list));
  $("hm-top-players").innerHTML = podiumHtml(list);
}

async function loadAnnouncement() {
  try {
    const snap = await getDoc(doc(db, "config", "announcement"));
    const bar = $("announcement-bar");
    if (snap.exists() && snap.data().active && snap.data().text) {
      $("announcement-text").textContent = snap.data().text;
      bar.classList.remove("hidden");
    } else {
      bar.classList.add("hidden");
    }
  } catch (err) {
    console.error(err);
  }
}

// ---------------- tournaments (shared data) ----------------
const PIN_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 21s-7-6.5-7-11a7 7 0 0 1 14 0c0 4.5-7 11-7 11Z"></path><circle cx="12" cy="10" r="2.5"></circle></svg>';
const CAL_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="16" rx="2"></rect><path d="M8 3v4M16 3v4M3 10h18"></path></svg>';

function statusLabel(status) {
  if (status === "live") return t("status_live");
  if (status === "upcoming") return t("status_upcoming");
  return t("status_completed");
}

// Screens that ask at the same moment share one query. If that query has been hanging for more than 5 s a new
// one is sent instead of waiting on the stuck one (so opening the tab again really tries again).
let tournamentsInflight = null, tournamentsInflightAt = 0;
async function ensureTournamentsData(forceRefresh = false) {
  if (tournamentsCache && !forceRefresh) return tournamentsCache;
  if (!tournamentsInflight || Date.now() - tournamentsInflightAt > 5000) {
    const q = query(collection(db, "tournaments"), orderBy("createdAt", "desc"));
    const mine = (async () => {
      const snap = await getDocs(q);
      tournamentsCache = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
      return tournamentsCache;
    })();
    tournamentsInflight = mine; tournamentsInflightAt = Date.now();
    const done = () => { if (tournamentsInflight === mine) tournamentsInflight = null; };
    mine.then(done, done);
  }
  return tournamentsInflight;
}

// One small rank pill per rank the tournament is open to (nothing for open ones)
function rankBadgeHtml(tr) {
  return tournamentRanks(tr).map((r) => `<span class="badge-pill ${r}">${rankFamilyLabel(r)}</span>`).join("");
}

// Status pill + rank pills in one flex row so they always line up the same way
function tourneyBadgesHtml(tr) {
  const statusDot = tr.status === "live" ? '<span class="dot-live"></span>' : "";
  return `<div class="tourney-badges"><span class="tourney-status ${tr.status || "upcoming"}">${statusDot}${statusLabel(tr.status)}</span>${rankBadgeHtml(tr)}</div>`;
}

function tourneyCardHtml(tr) {
  return `
    ${tourneyBadgesHtml(tr)}
    <div class="tourney-name">${tr.name || "—"}</div>
    ${tr.location ? `<div class="tourney-meta">${PIN_SVG}${tr.location}</div>` : ""}
    ${tr.dateLabel ? `<div class="tourney-meta">${CAL_SVG}${tr.dateLabel}</div>` : ""}
  `;
}

async function loadHomeTournaments() {
  const loadingEl = $("hm-tourney-loading");
  const scrollEl = $("hm-tourney-scroll");
  const emptyEl = $("hm-tourney-empty");
  loadingEl.classList.remove("hidden");
  scrollEl.classList.add("hidden");
  emptyEl.classList.add("hidden");

  try {
    const data = await ensureTournamentsData();
    loadingEl.classList.add("hidden");
    if (data.length === 0) {
      emptyEl.classList.remove("hidden");
      return;
    }
    scrollEl.innerHTML = "";
    data.slice(0, 8).forEach((tr) => {
      const card = document.createElement("div");
      card.className = "tourney-card";
      card.innerHTML = tourneyCardHtml(tr);
      card.addEventListener("click", () => switchTab("tournaments"));
      scrollEl.appendChild(card);
    });
    scrollEl.classList.remove("hidden");
  } catch (err) {
    console.error(err);
    loadingEl.textContent = t("leaderboard_err");
  }
}

// What changes what the list shows (used to skip a pointless redraw after the background refresh)
const tourSig = (list) => (list || []).map((x) => [x.id, x.name, x.status, x.championName, (x.participantIds || []).length, (x.waitingList || []).length, x.registrationDeadline?.seconds].join("|")).join(",");
let tourSeq = 0; // each time the tab is opened; a slower, older load never overrides the newest one
async function loadTournamentsTab(useCache = false) {
  let mySeq = tourSeq;
  if (!useCache) {
    mySeq = ++tourSeq;
    if (tournamentsCache) {
      // We already have the list: draw it right now, then refresh behind it. If the connection stalls nothing
      // visible happens (no endless "Loading..."); if the data changed the list is redrawn once.
      const before = tourSig(tournamentsCache);
      loadTournamentsTab(true);
      withRecovery(() => ensureTournamentsData(true)).then(() => {
        if (mySeq === tourSeq && !$("tab-tournaments").classList.contains("hidden") && tourSig(tournamentsCache) !== before) loadTournamentsTab(true);
      }).catch((err) => console.error(err));
      return;
    }
  }
  const loadingEl = $("tr-loading");
  const listEl = $("tr-list");
  const emptyEl = $("tr-empty");
  if (!loadingEl.querySelector(".spinner")) loadingEl.innerHTML = `<span class="spinner"></span> <span data-i18n="loading">${t("loading")}</span>`; // after a "Try again" message
  loadingEl.classList.remove("hidden");
  listEl.classList.add("hidden");
  emptyEl.classList.add("hidden");

  const getTeams = makeTeamsMemo();
  try {
    const all = await withRecovery(() => ensureTournamentsData(!useCache));
    if (mySeq !== tourSeq) return; // the tab was opened again meanwhile — that newer load draws the list
    loadingEl.classList.add("hidden");
    if (all.length === 0) {
      emptyEl.classList.remove("hidden");
      return;
    }
    // "Current" = upcoming + live. Anything the admin marks Completed moves to
    // the Completed list (same rule the status label already uses).
    const isCurrent = (tr) => ["upcoming", "live"].includes(tr.status || "upcoming");
    const data = all.filter((tr) => tournamentsFilter === "all" || (tournamentsFilter === "completed" ? !isCurrent(tr) : isCurrent(tr)));
    listEl.innerHTML = "";
    if (data.length === 0) {
      listEl.innerHTML = `<div class="tourney-empty">${t(tournamentsFilter === "completed" ? "tr_filter_empty_completed" : "tr_filter_empty_current")}</div>`;
      listEl.classList.remove("hidden");
      loadRequestsSubtab(getTeams); // keeps the "Requests" badge fresh
      return;
    }
    data.forEach((tr) => {
      const row = document.createElement("div");
      row.className = "tourney-row";
      const isRegistered = (tr.participantIds || []).includes(currentPlayer.id);
      const deadline = tr.registrationDeadline?.toDate ? tr.registrationDeadline.toDate() : null;
      const isPastDeadline = deadline ? deadline.getTime() < Date.now() : false;

      let actionHtml = "";
      if (tr.status === "upcoming") {
        if (isRegistered) {
          // Waiting-list players are also in participantIds, so they used to get
          // a plain "Unregister" button and never saw they were on the list.
          const waitPos = (tr.waitingList || []).indexOf(currentPlayer.id);
          if (waitPos !== -1) {
            actionHtml = `<button class="btn btn-ghost btn-sm" disabled>${t("waiting_list_label")} #${waitPos + 1}</button>`
              + (isPastDeadline ? "" : `<button class="link-btn" data-unregister="${tr.id}" type="button" style="font-size:12px;">${t("leave_waitlist_btn")}</button>`);
          } else {
            actionHtml = isPastDeadline
              ? `<button class="btn btn-ghost btn-sm" disabled>${t("registered_btn")}</button>`
              : `<button class="btn btn-ghost btn-sm" data-unregister="${tr.id}">${t("unregister_btn")}</button>`;
          }
        } else if (isPastDeadline) {
          actionHtml = `<span class="hint">${t("registration_closed")}</span>`;
        } else {
          actionHtml = `<span class="spinner"></span>`; // resolved async right after render
        }
      }
      const viewParticipantsHtml = `<button class="btn btn-ghost btn-sm" data-view-participants="${tr.id}" type="button">${t("view_players_btn")} (${(tr.participantIds || []).length})</button>`;

      row.innerHTML = `
        <div class="tourney-row-top">
          <div>
            ${tourneyBadgesHtml(tr)}
            <div class="tourney-name">${tr.name || "—"}</div>
          </div>
        </div>
        ${tr.location ? `<div class="tourney-meta">${PIN_SVG}${tr.location}</div>` : ""}
        ${tr.dateLabel ? `<div class="tourney-meta">${CAL_SVG}${tr.dateLabel}</div>` : ""}
        ${deadline ? `<div class="tourney-meta">${CAL_SVG}${t("deadline_label")}: ${deadline.toLocaleString(getLang() === "ar" ? "ar-EG" : "en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}</div>` : ""}
        ${tr.fee > 0 ? `<div class="tourney-meta">${t("fee_label")}: ${tr.fee} ${t("fee_currency")}</div>` : ""}
        ${tr.championName ? `<div class="tourney-champion">🏆 ${t("champion_label")}: ${tr.championName}</div>` : ""}
        <div class="tourney-actions">
          ${viewParticipantsHtml}
          <span id="actions-${tr.id}" style="display:contents;">${actionHtml}</span>
        </div>
        ${isPastDeadline && isRegistered ? `<div class="hint" style="margin-top:6px;">${t("registration_locked_hint")}</div>` : ""}
        <div class="tourney-participants hidden" id="participants-${tr.id}"></div>
      `;
      listEl.appendChild(row);
    });
    listEl.classList.remove("hidden");

    listEl.querySelectorAll("[data-unregister]").forEach((btn) => {
      btn.addEventListener("click", () => unregisterFromTournament(btn.dataset.unregister, btn));
    });
    listEl.querySelectorAll("[data-view-participants]").forEach((btn) => {
      btn.addEventListener("click", () => toggleTeamGridView(btn.dataset.viewParticipants));
    });

    // resolve the register/join/pending state for each open, unregistered tournament
    data.forEach((tr) => {
      const isRegistered = (tr.participantIds || []).includes(currentPlayer.id);
      const deadline = tr.registrationDeadline?.toDate ? tr.registrationDeadline.toDate() : null;
      const isPastDeadline = deadline ? deadline.getTime() < Date.now() : false;
      if (tr.status === "upcoming" && !isRegistered && !isPastDeadline) {
        resolveRegisterActions(tr.id, getTeams);
      }
    });

    loadRequestsSubtab(getTeams); // keeps the "Requests" badge fresh in the background
  } catch (err) {
    console.error(err);
    if (mySeq !== tourSeq) return;
    showRetry(loadingEl, () => loadTournamentsTab(useCache));
  }
}

$("tr-filter").addEventListener("change", (e) => {
  tournamentsFilter = e.target.value;
  loadTournamentsTab(true); // just re-filter the already-loaded list
});

// ---------------- register / join-a-team / pending-request states ----------------
async function resolveRegisterActions(tournamentId, getTeams = fetchTeams) {
  const el = $(`actions-${tournamentId}`);
  if (!el) return;

  try {
    // If the first try stalls (a hung connection, most often after the app was in the background), try again
    // by itself with a fresh query — what the "Try again" button used to do — before showing that button.
    const [teams, tSnap] = await withTimeout(Promise.all([
      getTeams(tournamentId),
      getDoc(doc(db, "tournaments", tournamentId))
    ]), 6000).catch(async (err) => {
      if (!err || err.message !== "timeout") throw err;
      await resetConnection();
      return withTimeout(Promise.all([
        fetchTeams(tournamentId),
        getDoc(doc(db, "tournaments", tournamentId))
      ]), 8000);
    });

    const waitingList = tSnap.exists() ? (tSnap.data().waitingList || []) : [];
    const myWaitPos = waitingList.indexOf(currentPlayer.id);

    if (myWaitPos !== -1) {
      el.innerHTML = `
        <button class="btn btn-ghost btn-sm" disabled>${t("waiting_list_label")} #${myWaitPos + 1}</button>
        <button class="link-btn" data-leave-waitlist type="button" style="font-size:12px;">${t("leave_waitlist_btn")}</button>
      `;
      el.querySelector("[data-leave-waitlist]").addEventListener("click", (e) => unregisterFromTournament(tournamentId, e.target));
      return;
    }

    const pending = myPendingRequestTeams(teams, currentPlayer.id);

    if (pending.length > 0) {
      el.innerHTML = `
        <button class="btn btn-ghost btn-sm" disabled>${t("request_sent_label")}</button>
        <button class="link-btn" data-cancel-request type="button" style="font-size:12px;">${t("cancel_request_btn")}</button>
      `;
      el.querySelector("[data-cancel-request]").addEventListener("click", async (e) => {
        e.target.disabled = true;
        try {
          await cancelJoinRequest(tournamentId, pending[0].id, currentPlayer.id);
          resolveRegisterActions(tournamentId);
        } catch (err) {
          console.error(err);
          e.target.disabled = false;
        }
      });
      return;
    }

    // Show Register/Join immediately — previously these were hidden until
    // the player tapped "View registered players" first, but that made it
    // unclear people could even register at all. Show them right away now.
    // What this player may do depends on the tournament's ranks (if it has any):
    // a player whose rank is one of them can register a team or join one;
    // anyone else (or no rank yet) -> closed.
    const tourney = tSnap.exists() ? tSnap.data() : {};
    if (!canBePartner(currentPlayer, tourney)) {
      el.innerHTML = `<span class="hint">${t("tr_not_eligible")}</span>`;
      return;
    }
    const mayRegister = canFoundTeam(currentPlayer, tourney);
    el.innerHTML = `
      ${mayRegister ? `<button class="btn btn-primary btn-sm" data-register type="button">${t("register_own_team_btn")}</button>` : ""}
      <button class="btn btn-ghost btn-sm" data-join type="button">${t("join_team_btn")}</button>
      ${mayRegister ? "" : `<div class="hint" style="width:100%;">${t("tr_join_only_hint")}</div>`}
    `;
    const regBtn = el.querySelector("[data-register]");
    if (regBtn) regBtn.addEventListener("click", (e) => registerForTournament(tournamentId, e.target));
    el.querySelector("[data-join]").addEventListener("click", () => toggleJoinTeamPicker(tournamentId, teams));
  } catch (err) {
    console.error(err);
    el.innerHTML = `<button class="link-btn" type="button" data-retry-actions>${t("try_again")}</button>`;
    el.querySelector("[data-retry-actions]").addEventListener("click", () => {
      el.innerHTML = '<span class="spinner"></span>';
      resolveRegisterActions(tournamentId);
    });
  }
}

function toggleJoinTeamPicker(tournamentId, teams) {
  const containerId = `jointeams-${tournamentId}`;
  const existing = document.getElementById(containerId);
  if (existing) {
    existing.remove();
    return;
  }

  const actionsEl = $(`actions-${tournamentId}`);
  const div = document.createElement("div");
  div.id = containerId;
  div.style.marginTop = "12px";

  const openTeams = getOpenTeams(teams).filter((tm) => tm.player1Id !== currentPlayer.id && tm.player2Id !== currentPlayer.id);

  if (openTeams.length === 0) {
    div.innerHTML = `<div class="hint">${t("no_open_teams")}</div>`;
  } else {
    div.innerHTML = `
      <div class="section-head" style="margin:0 0 8px;"><h2 style="font-size:13px;">${t("open_teams_title")}</h2></div>
      ${openTeams.map((tm) => `
        <div class="open-team-row" data-team-row="${tm.id}">
          <span data-team-name="${tm.id}">…</span>
          <button class="btn btn-primary btn-sm" data-send-request="${tm.id}" type="button">${t("send_request_btn")}</button>
        </div>
      `).join("")}
    `;
  }

  actionsEl.insertAdjacentElement("afterend", div);

  openTeams.forEach(async (tm) => {
    const existingId = tm.player1Id || tm.player2Id;
    try {
      const pDoc = await getDoc(doc(db, "players", existingId));
      const nameEl = div.querySelector(`[data-team-name="${tm.id}"]`);
      if (nameEl && pDoc.exists()) nameEl.textContent = `#${tm.teamNumber} — ${pDoc.data().name || "—"}`;
    } catch (err) {
      console.error(err);
    }
  });

  div.querySelectorAll("[data-send-request]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      btn.disabled = true;
      btn.textContent = t("sending_request");
      try {
        await requestToJoinTeam(tournamentId, btn.dataset.sendRequest, currentPlayer.id);
        div.remove();
        resolveRegisterActions(tournamentId);
      } catch (err) {
        console.error(err);
        btn.disabled = false;
        btn.textContent = t("send_request_btn");
      }
    });
  });
}

async function registerForTournament(tournamentId, btn) {
  btn.disabled = true;
  btn.textContent = t("registering");
  try {
    const tr = tournamentsCache?.find((x) => x.id === tournamentId);
    if (tr && !canFoundTeam(currentPlayer, tr)) {
      btn.disabled = false;
      btn.textContent = t("register_own_team_btn");
      alert(t("tr_not_eligible"));
      return;
    }
    await registerPlayer(tournamentId, currentPlayer.id, tr?.totalTeams || 12);
    trackEvent("register");
    if (tr) tr.participantIds = [...(tr.participantIds || []), currentPlayer.id];
    refreshLeaderboardActivity();
    loadTournamentsTab();
  } catch (err) {
    console.error(err);
    btn.disabled = false;
    btn.textContent = t("register_own_team_btn");
    alert(t("register_err_generic"));
  }
}

async function unregisterFromTournament(tournamentId, btn) {
  try {
    const teams = await fetchTeams(tournamentId);
    const myTeam = findTeamOf(teams, currentPlayer.id);

    // founder with a partner: ambiguous, needs an explicit choice instead of a plain confirm
    if (myTeam && myTeam.player1Id === currentPlayer.id && myTeam.player2Id) {
      showFounderLeaveChoice(tournamentId, myTeam, btn);
      return;
    }

    if (!confirm(t("unregister_confirm"))) return;
    await performUnregister(tournamentId, btn);
  } catch (err) {
    console.error(err);
  }
}

async function performUnregister(tournamentId, btn, founderChoice) {
  btn.disabled = true;
  btn.textContent = t("unregistering");
  try {
    await unregisterPlayer(tournamentId, currentPlayer.id, founderChoice);
    trackEvent("unregister");
    const cached = tournamentsCache?.find((tr) => tr.id === tournamentId);
    if (cached) cached.participantIds = (cached.participantIds || []).filter((id) => id !== currentPlayer.id);
    refreshLeaderboardActivity();
    loadTournamentsTab();
  } catch (err) {
    console.error(err);
    btn.disabled = false;
    btn.textContent = t("unregister_btn");
  }
}

async function showFounderLeaveChoice(tournamentId, myTeam, btn) {
  const containerId = `founder-choice-${tournamentId}`;
  if (document.getElementById(containerId)) return; // already open

  let partnerName = "—";
  try {
    const pDoc = await getDoc(doc(db, "players", myTeam.player2Id));
    if (pDoc.exists()) partnerName = pDoc.data().name || "—";
  } catch (err) {
    console.error(err);
  }

  const div = document.createElement("div");
  div.id = containerId;
  div.style.marginTop = "10px";
  div.innerHTML = `
    <div class="hint" style="margin-bottom:8px;">${t("founder_leave_prompt").replace("{name}", partnerName)}</div>
    <div style="display:flex; flex-direction:column; gap:8px;">
      <button class="btn btn-ghost btn-sm" data-choice="promote-partner" type="button">${t("leave_to_partner_btn").replace("{name}", partnerName)}</button>
      <button class="btn btn-ghost btn-sm" data-choice="fill-from-waitlist" type="button">${t("fill_from_waitlist_btn")}</button>
      <button class="link-btn" data-choice="cancel" type="button" style="font-size:12px;">${t("cancel_btn")}</button>
    </div>
  `;
  btn.insertAdjacentElement("afterend", div);

  div.querySelectorAll("[data-choice]").forEach((choiceBtn) => {
    choiceBtn.addEventListener("click", () => {
      const choice = choiceBtn.dataset.choice;
      div.remove();
      if (choice === "cancel") return;
      performUnregister(tournamentId, btn, choice);
    });
  });
}

// ---------------- full team grid (read-only for everyone, except your own open slot) ----------------
async function toggleTeamGridView(tournamentId) {
  const container = $(`participants-${tournamentId}`);
  if (!container.classList.contains("hidden")) {
    container.classList.add("hidden");
    return;
  }
  container.classList.remove("hidden");
  await renderTeamGrid(tournamentId, container);
}

// Loose matching for the partner search: ignores case, spaces/dashes, Arabic
// diacritics and the common alef / ya / ta-marbuta spelling variants.
function normSearch(s) {
  return String(s || "").toLowerCase()
    .replace(/[\u064B-\u0652\u0640]/g, "")
    .replace(/[أإآ]/g, "ا").replace(/ى/g, "ي").replace(/ة/g, "ه")
    .replace(/[\s\-_]/g, "");
}

// ---------------- partner picker: search + rank filter live INSIDE the list ----------------
let ppOutsideBound = false;
function closePartnerPicker(pp) {
  pp.classList.remove("open");
  pp.querySelector(".pp-panel").classList.add("hidden");
}

function setupPartnerPickers(container, candidates) {
  if (!ppOutsideBound) {
    document.addEventListener("click", (e) => {
      document.querySelectorAll(".pp.open").forEach((pp) => { if (!pp.contains(e.target)) closePartnerPicker(pp); });
    });
    ppOutsideBound = true;
  }
  // Rank names/filters follow the same rule as the rest of the app: only
  // shown while the admin has tiers visible to players.
  const showRanks = tiersEnabled;
  const famOf = (pd) => (isRanked(pd) ? playerRankFamily(pd) : null);
  const families = showRanks ? RANK_FAMILIES.filter((f) => candidates.some((pd) => famOf(pd) === f)) : [];
  const hasUnranked = showRanks && candidates.some((pd) => !famOf(pd));
  const chipKeys = ["all", ...families, ...(hasUnranked ? ["none"] : [])];

  container.querySelectorAll("[data-pp]").forEach((pp) => {
    const hidden = pp.querySelector('input[type="hidden"]');
    const trigger = pp.querySelector("[data-pp-trigger]");
    const label = pp.querySelector(".pp-trigger-label");
    const panel = pp.querySelector(".pp-panel");
    const search = pp.querySelector(".pp-search");
    const chipsEl = pp.querySelector(".pp-chips");
    const listEl = pp.querySelector(".pp-list");
    let q = "";
    let rank = "all";

    const chipText = (k) => (k === "all" ? t("filter_all") : k === "none" ? t("partner_filter_unranked") : rankFamilyLabel(k));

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
      const matches = candidates.filter((pd) => {
        const f = famOf(pd) || "none";
        if (rank !== "all" && f !== rank) return false;
        return !q || normSearch(pd.name).includes(q) || normSearch(pd.playerCode).includes(q);
      });
      listEl.innerHTML = "";
      if (matches.length === 0) {
        const empty = document.createElement("div");
        empty.className = "pp-empty";
        empty.textContent = t("partner_search_empty");
        listEl.appendChild(empty);
        return;
      }
      matches.forEach((pd) => {
        const item = document.createElement("button");
        item.type = "button";
        item.className = "pp-item" + (hidden.value === pd.id ? " selected" : "");
        const nameEl = document.createElement("span");
        nameEl.className = "pp-item-name";
        nameEl.textContent = `${pd.name || "—"} (${pd.playerCode || "—"})`;
        item.appendChild(nameEl);
        const f = famOf(pd);
        if (showRanks && f) {
          const pill = document.createElement("span");
          pill.className = `badge-pill ${f}`;
          pill.textContent = rankFamilyLabel(f);
          item.appendChild(pill);
        }
        item.addEventListener("click", () => {
          hidden.value = pd.id;
          label.textContent = `${pd.name || "—"} (${pd.playerCode || "—"})`;
          trigger.classList.add("has-value");
          closePartnerPicker(pp);
        });
        listEl.appendChild(item);
      });
    }

    trigger.addEventListener("click", () => {
      if (pp.classList.contains("open")) { closePartnerPicker(pp); return; }
      document.querySelectorAll(".pp.open").forEach(closePartnerPicker);
      pp.classList.add("open");
      panel.classList.remove("hidden");
      renderChips();
      renderList();
      search.focus();
    });
    search.addEventListener("input", () => { q = normSearch(search.value); renderList(); });
  });
}

async function renderTeamGrid(tournamentId, container) {
  container.innerHTML = `<span class="spinner"></span> ${t("loading")}`;
  try {
    await withRecovery(() => renderTeamGridInner(tournamentId, container), 15000);
  } catch (err) {
    console.error(err);
    showRetry(container, () => renderTeamGrid(tournamentId, container));
  }
}

async function renderTeamGridInner(tournamentId, container) {

  try {
    const tr = tournamentsCache?.find((x) => x.id === tournamentId);
    const totalTeams = tr?.totalTeams || 12;
    const teams = await fetchTeams(tournamentId);

    const assignedIds = new Set();
    teams.forEach((tm) => { if (tm.player1Id) assignedIds.add(tm.player1Id); if (tm.player2Id) assignedIds.add(tm.player2Id); });

    // fresh waiting list (the cached tournament doc can be stale)
    const freshTourney = await getDoc(doc(db, "tournaments", tournamentId));
    const waitingList = freshTourney.exists() ? (freshTourney.data().waitingList || []) : [];

    // Only a player with an open slot of their own ever sees the partner
    // picker, so only then do we need the whole player list. Everyone else
    // just needs names for who's on a team / the waiting list — taken from the
    // already-loaded leaderboard cache where possible, to save Firestore reads.
    const hasMyOpenSlot = teams.some((tm) =>
      (tm.player1Id === currentPlayer.id && !tm.player2Id) || (tm.player2Id === currentPlayer.id && !tm.player1Id));
    const fmtName = (pd) => `${pd.name || "—"} (${pd.playerCode || "—"})`;
    const nameById = new Map();
    let candidateList = [];
    if (hasMyOpenSlot) {
      const allSnap = await getDocs(query(collection(db, "players"), orderBy("name")));
      const allPlayers = allSnap.docs.map((d) => ({ id: d.id, ...d.data() }));
      allPlayers.forEach((pd) => nameById.set(pd.id, fmtName(pd)));
      candidateList = allPlayers
        .filter((pd) => pd.isActive !== false && !assignedIds.has(pd.id) && pd.id !== currentPlayer.id && canBePartner(pd, tr || {}));
    } else {
      (leaderboardCache || []).forEach((pd) => nameById.set(pd.id, fmtName(pd)));
    }
    const missingIds = [...new Set([...assignedIds, ...waitingList])].filter((id) => !nameById.has(id));
    const missingDocs = await Promise.all(missingIds.map((id) => getDoc(doc(db, "players", id))));
    missingDocs.forEach((d) => { if (d.exists()) nameById.set(d.id, fmtName(d.data())); });

    const teamByNumber = new Map(teams.map((tm) => [tm.teamNumber, tm]));

    let html = "";

    for (let n = 1; n <= totalTeams; n++) {
      const team = teamByNumber.get(n);
      const cellHtml = (playerId, otherId) => {
        if (playerId) {
          return `<div class="team-slot-player"><span class="team-slot-player-name">${nameById.get(playerId) || "—"}</span></div>`;
        }
        const isMyOpenSlot = team && otherId === currentPlayer.id;
        if (isMyOpenSlot) {
          return `
            <div class="team-slot-player my-team-picker partner-picker-col">
              <div class="partner-picker-row">
                <div class="pp" data-pp>
                  <input type="hidden" id="grid-partner-select-${tournamentId}-${n}" value="">
                  <button type="button" class="pp-trigger" data-pp-trigger>
                    <span class="pp-trigger-label">${t("choose_partner_placeholder")}</span><span class="pp-caret">▾</span>
                  </button>
                  <div class="pp-panel hidden">
                    <input type="text" class="pp-search" placeholder="${t("partner_search_placeholder")}" autocomplete="off">
                    <div class="pp-chips hidden"></div>
                    <div class="pp-list"></div>
                  </div>
                </div>
                <button class="btn btn-ghost btn-sm" data-add-partner-grid="${team.id}" data-select-id="grid-partner-select-${tournamentId}-${n}" data-tournament="${tournamentId}" type="button">${t("add_partner_btn")}</button>
              </div>
            </div>`;
        }
        return `<div class="team-slot-player"><span class="team-slot-player-name" style="opacity:.4;">—</span></div>`;
      };

      const myTeam = Boolean(team) && (team.player1Id === currentPlayer.id || team.player2Id === currentPlayer.id);
      html += `
        <div class="team-slot-row${myTeam ? " mine" : ""}">
          <div class="team-slot-row-head">
            <span class="team-slot-number">${t("team_label")} ${n}${myTeam ? " · " + t("my_team_tag") : ""}</span>
            <span class="team-slot-group-tag">${team?.group ? `${t("group_label")} ${team.group}` : "—"}</span>
          </div>
          <div class="team-slot-players">
            ${cellHtml(team?.player1Id, team?.player2Id)}
            ${cellHtml(team?.player2Id, team?.player1Id)}
          </div>
        </div>
      `;
    }

    if (waitingList.length > 0) {
      html += `<div class="tourney-participants-group" style="margin-top:20px;">${t("waiting_list_heading")} (${waitingList.length})</div>`
        + waitingList.map((id, i) => {
          const mine = id === currentPlayer.id;
          return `<div class="team-slot-row${mine ? " mine" : ""}"><div class="team-slot-player"><span class="team-slot-number">#${i + 1}</span><span class="team-slot-player-name">${nameById.get(id) || "—"}${mine ? " " + t("you_suffix") : ""}</span></div></div>`;
        }).join("");
    }

    container.innerHTML = html;

    setupPartnerPickers(container, candidateList);

    container.querySelectorAll("[data-add-partner-grid]").forEach((addBtn) => {
      addBtn.addEventListener("click", async () => {
        const select = $(addBtn.dataset.selectId);
        const chosenId = select.value;
        if (!chosenId) return;
        addBtn.disabled = true;
        addBtn.textContent = t("registering");
        try {
          await addPartner(addBtn.dataset.tournament, addBtn.dataset.addPartnerGrid, chosenId);
          renderTeamGrid(tournamentId, container);
        } catch (err) {
          console.error(err);
          addBtn.disabled = false;
          addBtn.textContent = t("add_partner_btn");
        }
      });
    });
  } catch (err) {
    console.error(err);
    throw err; // renderTeamGrid shows the "Try again" message
  }
}

// ---------------- leaderboard tab ----------------
// The rank filter (Bronze / Silver / ...) only exists while the admin shows
// tiers to players, same as every other place a rank name appears. Inside a
// rank the position numbers restart from 1 (#3 of 14 Silver players).
let leaderboardFilter = "all"; // "all" or a rank family

function lbFamilyOf(p) {
  return isRanked(p) ? playerRankFamily(p) : null;
}

function buildLeaderboardFilterBar(data) {
  const bar = $("lb-filter-bar");
  if (!tiersEnabled) {
    leaderboardFilter = "all";
    bar.classList.add("hidden");
    bar.innerHTML = "";
    return;
  }
  const mineFam = lbFamilyOf(currentPlayer);
  const families = RANK_FAMILIES.filter((f) => f === mineFam || data.some((p) => lbFamilyOf(p) === f));
  if (families.length < 2) {
    leaderboardFilter = "all";
    bar.classList.add("hidden");
    bar.innerHTML = "";
    return;
  }
  if (leaderboardFilter !== "all" && !families.includes(leaderboardFilter)) leaderboardFilter = "all";
  bar.classList.remove("hidden");
  bar.innerHTML = ["all", ...families].map((k) =>
    `<button class="mk-filter-chip${leaderboardFilter === k ? " active" : ""}" data-lb-filter="${k}" type="button">${k === "all" ? t("filter_all") : rankFamilyLabel(k)}</button>`
  ).join("");
  bar.querySelectorAll("[data-lb-filter]").forEach((btn) => {
    btn.addEventListener("click", () => {
      leaderboardFilter = btn.dataset.lbFilter;
      renderLeaderboard(data);
    });
  });
}

function renderLeaderboard(data) {
  primeChampions(() => renderLeaderboard(leaderboardCache || data));
  const listEl = $("lb-list");
  buildLeaderboardFilterBar(data);

  // Players who haven't played the last few tournaments open for their rank are
  // "inactive": their points are kept, but they leave the numbered ranking and the
  // podium and are listed separately at the bottom.
  const scope = leaderboardFilter === "all" ? data : data.filter((p) => lbFamilyOf(p) === leaderboardFilter);
  // inside a rank, positions restart from 1
  const shown = leaderboardFilter === "all"
    ? scope.filter((p) => !p.inactive)
    : withSharedRanks(scope.filter((p) => !p.inactive));
  const inactiveList = scope.filter((p) => p.inactive);

  // "All" view: the top 3 stand on the podium and the list continues from #4.
  // Inside a rank filter there's no podium (positions restart there); the top 3
  // just get a small lime number badge.
  const podiumPlayers = leaderboardFilter === "all" ? shown.filter(isRanked).slice(0, 3) : [];
  const podiumIds = new Set(podiumPlayers.map((p) => p.id));
  const podiumEl = $("lb-podium");
  podiumEl.innerHTML = podiumHtml(podiumPlayers);
  podiumEl.classList.toggle("hidden", podiumPlayers.length === 0);

  const rowEl = (p, inactive) => {
    const isMe = p.id === currentPlayer.id;
    const founding = isFoundingMember(p);
    const li = document.createElement("li");
    li.className = "lb-row" + (isMe ? " me" : "") + (inactive ? " inactive" : "");
    if (lbRankFamily(p)) li.dataset.rank = lbRankFamily(p);
    li.dataset.playerId = p.id;
    const rankClass = !inactive && leaderboardFilter !== "all" && p.rank <= 3 ? "chip" : "";
    const nameInner = `${founding ? '<span class="founding-star" title="Founding Member">🌟</span> ' : ""}${teamMiniHtml(p)}${p.name || "—"}${isMe ? " " + t("you_suffix") : ""}`;
    const titles = champTitlesHtml(p.id);
    li.innerHTML = `
      <span class="lb-rank ${rankClass}">${inactive ? "—" : p.rank}</span>
      <span class="lb-avatar${founding ? " founding-ring" : ""}${champClass(p.id)}"${lbRankAttr(p)}>${avatarHtml(p)}</span>
      <span class="lb-mid">
        <div class="lb-name${titles ? " lb-name-champ" : ""}">${titles ? `<span class="lb-name-txt">${nameInner}</span>${titles}` : nameInner}</div>
        <div class="lb-tier">${lbTierHtml(p)}</div>
      </span>
      ${inactive
        ? `<span class="lb-points-col"><span class="lb-points">${Math.round(p.ratingPoints ?? 0)}</span><span class="lb-return">${t("play_to_return")}</span></span>`
        : `<span class="lb-points">${Math.round(p.ratingPoints ?? 0)}</span>`}
    `;
    return li;
  };

  listEl.innerHTML = "";
  shown.filter((p) => !podiumIds.has(p.id)).forEach((p) => listEl.appendChild(rowEl(p, false)));
  if (inactiveList.length > 0) {
    const title = document.createElement("li");
    title.className = "lb-section-title";
    title.innerHTML = `<div><div class="lb-section-name">${t("inactive_section")} (${inactiveList.length})</div><div class="lb-section-hint">${t("inactive_hint")}</div></div>
      <button class="lb-section-btn" type="button">${t("see_tournaments")}</button>`;
    title.querySelector("button").addEventListener("click", () => switchTab("tournaments"));
    listEl.appendChild(title);
    inactiveList.forEach((p) => listEl.appendChild(rowEl(p, true)));
  }

  const mine = shown.find((p) => p.id === currentPlayer.id);
  const mineInactive = inactiveList.some((p) => p.id === currentPlayer.id);
  $("my-rank-value").textContent = mine ? `#${mine.rank} ${t("of")} ${shown.length}` : (mineInactive ? t("inactive_label") : "—");
}

async function loadLeaderboard() {
  const loadingEl = $("lb-loading");
  const listEl = $("lb-list");
  loadingEl.classList.remove("hidden");
  listEl.classList.add("hidden");

  try {
    const data = await ensureLeaderboardData();
    renderLeaderboard(data);
    loadingEl.classList.add("hidden");
    listEl.classList.remove("hidden");
  } catch (err) {
    console.error(err);
    loadingEl.textContent = t("leaderboard_err");
  }
}

const COIN_SVG = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" style="vertical-align:-2px; margin-inline-start:3px;"><circle cx="12" cy="12" r="9"></circle><path d="M9 12h6M12 9v6"></path></svg>';

// ---------------- marketplace tab ----------------
let marketItemsCache = null;
let marketFiltersCache = null;
let marketSelectedFilter = null; // filter id, or null = "All"
let marketSortMode = "price_asc"; // default: cheapest first
let marketSortListenerBound = false;

async function ensureMarketItemsData(forceRefresh = false) {
  if (marketItemsCache && !forceRefresh) return marketItemsCache;
  const snap = await getDocs(query(collection(db, "marketItems"), orderBy("createdAt", "asc")));
  marketItemsCache = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
  return marketItemsCache;
}

async function ensureMarketFiltersData(forceRefresh = false) {
  if (marketFiltersCache && !forceRefresh) return marketFiltersCache;
  const snap = await getDocs(query(collection(db, "marketFilters"), orderBy("createdAt", "asc")));
  marketFiltersCache = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
  return marketFiltersCache;
}

async function loadMarketTab() {
  const loadingEl = $("mk-loading");
  const listEl = $("mk-list");
  const emptyEl = $("mk-empty");
  loadingEl.classList.remove("hidden");
  listEl.classList.add("hidden");
  emptyEl.classList.add("hidden");

  $("mk-balance-value").innerHTML = `${Math.round(currentPlayer.coinsBalance ?? 0)}${COIN_SVG}`;

  try {
    const [items, filters] = await Promise.all([ensureMarketItemsData(true), ensureMarketFiltersData(true)]);
    loadingEl.classList.add("hidden");

    if (items.length === 0) {
      emptyEl.classList.remove("hidden");
      $("mk-filter-bar").classList.add("hidden");
      $("mk-sort").classList.add("hidden");
      return;
    }

    buildMarketFilterBar(filters);
    buildMarketSortControl();
    renderMarketItems();
  } catch (err) {
    console.error(err);
    loadingEl.textContent = t("leaderboard_err");
  }
}

// Rebuilds the filter-pill row (All + one pill per admin-defined filter).
// Selecting a pill never re-fetches — it just re-renders the already
// cached items, same as the existing Tournaments/Requests sub-tab pattern.
// Arabic users see the filter's Arabic name if the admin set one, otherwise
// the English name (so existing filters without an Arabic name keep working).
function marketFilterLabel(f) {
  return (getLang() === "ar" && f.nameAr) ? f.nameAr : (f.name || "—");
}

function buildMarketFilterBar(filters) {
  const bar = $("mk-filter-bar");
  if (filters.length === 0) {
    bar.classList.add("hidden");
    bar.innerHTML = "";
    marketSelectedFilter = null;
    return;
  }
  bar.classList.remove("hidden");
  bar.innerHTML =
    `<button class="mk-filter-chip${marketSelectedFilter === null ? " active" : ""}" data-mk-filter="" type="button">${t("filter_all")}</button>` +
    filters.map((f) => `<button class="mk-filter-chip${marketSelectedFilter === f.id ? " active" : ""}" data-mk-filter="${f.id}" type="button">${marketFilterLabel(f)}</button>`).join("");
  bar.querySelectorAll("[data-mk-filter]").forEach((btn) => {
    btn.addEventListener("click", () => {
      marketSelectedFilter = btn.dataset.mkFilter || null;
      bar.querySelectorAll(".mk-filter-chip").forEach((b) => b.classList.toggle("active", b === btn));
      renderMarketItems();
    });
  });
}

function buildMarketSortControl() {
  $("mk-sort").classList.remove("hidden");
  $("mk-sort").value = marketSortMode;
  if (!marketSortListenerBound) {
    $("mk-sort").addEventListener("change", (e) => {
      marketSortMode = e.target.value;
      renderMarketItems();
    });
    marketSortListenerBound = true;
  }
}

// Applies the current filter + sort over the already-cached items and
// (re)renders the grid — no network call, safe to call on every pill/sort change.
function renderMarketItems() {
  const listEl = $("mk-list");
  const emptyEl = $("mk-empty");
  const balance = currentPlayer.coinsBalance ?? 0;

  let items = marketItemsCache || [];
  if (marketSelectedFilter) {
    items = items.filter((it) => (it.filterIds || []).includes(marketSelectedFilter));
  }
  items = [...items].sort((a, b) => {
    if (marketSortMode === "price_desc") return (b.priceCoins ?? 0) - (a.priceCoins ?? 0);
    if (marketSortMode === "newest") {
      const at = a.createdAt?.toDate ? a.createdAt.toDate().getTime() : 0;
      const bt = b.createdAt?.toDate ? b.createdAt.toDate().getTime() : 0;
      return bt - at;
    }
    return (a.priceCoins ?? 0) - (b.priceCoins ?? 0); // price_asc — default
  });

  if (items.length === 0) {
    listEl.classList.add("hidden");
    emptyEl.classList.remove("hidden");
    return;
  }
  emptyEl.classList.add("hidden");

  listEl.innerHTML = items.map((it) => {
    const price = it.priceCoins ?? 0;
    const canAffordOne = balance >= price;
    let controlsHtml;
    if (it.outOfStock) {
      controlsHtml = `<button class="btn btn-ghost btn-sm" disabled>${t("out_of_stock_label")}</button>`;
    } else if (!canAffordOne) {
      controlsHtml = `<button class="btn btn-ghost btn-sm" disabled>${t("not_enough_coins_label")}</button>`;
    } else {
      controlsHtml = `
        <input type="number" class="market-qty-input" min="1" value="1" step="1" data-qty-input="${it.id}">
        <button class="btn btn-primary btn-sm" data-buy-item="${it.id}" type="button">${t("buy_btn")}</button>
      `;
    }
    return `
      <div class="market-item-row" data-open-product="${it.id}">
        <div class="market-item-row-imgwrap"><img class="market-item-row-img" src="${it.imageUrl}" alt=""></div>
        <div class="market-item-row-body">
          <div class="market-item-row-name">${it.name || "—"}</div>
          ${it.description ? `<div class="market-item-row-desc">${it.description}</div>` : ""}
          <div class="market-item-row-footer">
            <span class="market-item-row-price" data-price-display="${it.id}">${Math.round(price)}${COIN_SVG}</span>
            <div class="market-item-row-buy market-item-buy">${controlsHtml}</div>
          </div>
        </div>
      </div>
    `;
  }).join("");
  listEl.classList.remove("hidden");

  listEl.querySelectorAll("[data-qty-input]").forEach((input) => {
    input.addEventListener("input", () => updateBuyButtonForQty(input, items, balance));
    updateBuyButtonForQty(input, items, balance);
  });

  listEl.querySelectorAll("[data-buy-item]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const item = items.find((x) => x.id === btn.dataset.buyItem);
      const qtyInput = listEl.querySelector(`[data-qty-input="${btn.dataset.buyItem}"]`);
      const qty = Math.max(1, parseInt(qtyInput?.value, 10) || 1);
      if (item) purchaseItem(item, qty, btn);
    });
  });

  listEl.querySelectorAll(".market-item-row").forEach((row) => {
    row.addEventListener("click", (e) => {
      if (e.target.closest(".market-item-row-buy")) return; // qty input / Buy button handle themselves
      const item = items.find((x) => x.id === row.dataset.openProduct);
      if (item) openProductView(item);
    });
  });
}

// Keeps a card's price line and Buy button in sync with its quantity input —
// e.g. typing "3" updates the shown price to the total, and disables Buy if
// that total is more than the player can currently afford.
function updateBuyButtonForQty(input, items, balance) {
  const item = items.find((x) => x.id === input.dataset.qtyInput);
  if (!item) return;
  const card = input.closest(".market-item-row");
  const btn = card?.querySelector("[data-buy-item]");
  const priceEl = card?.querySelector("[data-price-display]");
  if (!btn) return;
  let qty = parseInt(input.value, 10);
  if (!qty || qty < 1) qty = 1;
  input.value = qty;
  const total = (item.priceCoins ?? 0) * qty;
  btn.disabled = total > balance;
  btn.textContent = btn.disabled ? t("not_enough_coins_label") : t("buy_btn");
  if (priceEl) priceEl.innerHTML = `${Math.round(total)}${COIN_SVG}`;
}

async function purchaseItem(item, qty, btn, onSuccess) {
  const total = (item.priceCoins ?? 0) * qty;
  const confirmMsg = t("confirm_purchase")
    .replace("{qty}", qty)
    .replace("{item}", item.name || "")
    .replace("{price}", Math.round(total));
  if (!confirm(confirmMsg)) return;

  btn.disabled = true;
  btn.textContent = t("buying");

  try {
    let newBalance = 0;
    await runTransaction(db, async (tx) => {
      const playerRef = doc(db, "players", currentPlayer.id);
      const itemRef = doc(db, "marketItems", item.id);
      const [playerSnap, itemSnap] = await Promise.all([tx.get(playerRef), tx.get(itemRef)]);

      if (!itemSnap.exists()) throw new Error("ITEM_GONE");
      const itemData = itemSnap.data();
      if (itemData.outOfStock) throw new Error("OUT_OF_STOCK");

      const balance = playerSnap.data().coinsBalance ?? 0;
      const unitPrice = itemData.priceCoins ?? 0;
      const totalPrice = unitPrice * qty;
      if (balance < totalPrice) throw new Error("INSUFFICIENT");

      newBalance = balance - totalPrice;
      tx.update(playerRef, { coinsBalance: newBalance });

      const txRef = doc(collection(db, "coinTransactions"));
      tx.set(txRef, {
        playerId: currentPlayer.id,
        amount: -totalPrice,
        type: "purchase",
        itemId: item.id,
        itemName: itemData.name || "",
        quantity: qty,
        note: itemData.name || "",
        balanceAfter: newBalance,
        createdAt: serverTimestamp()
      });

      const orderRef = doc(collection(db, "storeOrders"));
      tx.set(orderRef, {
        playerId: currentPlayer.id,
        playerName: currentPlayer.name || "—",
        itemId: item.id,
        itemName: itemData.name || "",
        quantity: qty,
        priceCoins: unitPrice,
        totalCoins: totalPrice,
        fulfilled: false,
        createdAt: serverTimestamp()
      });
    });

    currentPlayer.coinsBalance = newBalance;
    renderBadges(currentPlayer);
    alert(t("purchase_success_msg").replace("{item}", item.name || ""));
    if (onSuccess) onSuccess();
    else loadMarketTab();
  } catch (err) {
    console.error(err);
    if (err.message === "INSUFFICIENT") alert(t("purchase_err_insufficient"));
    else if (err.message === "OUT_OF_STOCK") alert(t("purchase_err_out_of_stock"));
    else alert(t("purchase_err_generic"));
    loadMarketTab();
  }
}

// ---------------- profile: points history (read-only — reads the existing ratingHistory audit trail) ----------------
async function loadPointsHistory() {
  const loadingEl = $("ph-loading");
  const listEl = $("ph-list");
  const emptyEl = $("ph-empty");
  loadingEl.classList.remove("hidden");
  listEl.classList.add("hidden");
  emptyEl.classList.add("hidden");
  $("ph-total").textContent = `${Math.round(currentPlayer.ratingPoints ?? 0)} ${t("pts")}`;

  try {
    const snap = await getDocs(query(collection(db, "ratingHistory"), where("playerId", "==", currentPlayer.id)));
    const entries = snap.docs.map((d) => d.data()).sort((a, b) => {
      const at = a.createdAt?.toDate ? a.createdAt.toDate().getTime() : 0;
      const bt = b.createdAt?.toDate ? b.createdAt.toDate().getTime() : 0;
      return bt - at; // newest first
    });

    loadingEl.classList.add("hidden");

    if (entries.length === 0) {
      emptyEl.classList.remove("hidden");
      return;
    }

    // Batch-fetch everything needed to describe each match: the match doc
    // (opponent IDs, round, scores), the tournament doc (name), and the
    // opponents' names — all in a handful of parallel reads, not per-row.
    const matchIds = [...new Set(entries.map((e) => e.matchId).filter(Boolean))];
    const matchDocs = await Promise.all(matchIds.map((id) => getDoc(doc(db, "matches", id))));
    const matchById = new Map();
    matchDocs.forEach((d) => { if (d.exists()) matchById.set(d.id, d.data()); });

    const tournamentIds = [...new Set(entries.map((e) => e.tournamentId).filter(Boolean))];
    const tournamentDocs = await Promise.all(tournamentIds.map((id) => getDoc(doc(db, "tournaments", id))));
    const tournamentById = new Map();
    tournamentDocs.forEach((d) => { if (d.exists()) tournamentById.set(d.id, d.data()); });

    const opponentIds = new Set();
    entries.forEach((e) => {
      const m = matchById.get(e.matchId);
      if (!m) return;
      const onTeam1 = (m.team1 || []).includes(currentPlayer.id);
      ((onTeam1 ? m.team2 : m.team1) || []).forEach((id) => opponentIds.add(id));
    });
    const opponentDocs = await Promise.all([...opponentIds].map((id) => getDoc(doc(db, "players", id))));
    const opponentNameById = new Map();
    opponentDocs.forEach((d) => { if (d.exists()) opponentNameById.set(d.id, d.data().name || "—"); });

    listEl.innerHTML = entries.map((e) => {
      const m = matchById.get(e.matchId);
      const tr = tournamentById.get(e.tournamentId);
      const won = e.actualResult === 1;
      const sign = e.pointsChange >= 0 ? "+" : "";
      const color = e.pointsChange >= 0 ? "var(--live)" : "var(--danger)";

      let scoreLabel = "—";
      let opponentsLabel = "—";
      if (m) {
        const onTeam1 = (m.team1 || []).includes(currentPlayer.id);
        const myScore = onTeam1 ? m.team1Games : m.team2Games;
        const oppScore = onTeam1 ? m.team2Games : m.team1Games;
        scoreLabel = `${myScore}-${oppScore}`;
        opponentsLabel = ((onTeam1 ? m.team2 : m.team1) || []).map((id) => opponentNameById.get(id) || "—").join(" & ");
      }

      const resultText = (won ? t("points_won_against") : t("points_lost_against"))
        .replace("{score}", scoreLabel)
        .replace("{opponents}", opponentsLabel);

      const metaParts = [];
      if (tr?.name) metaParts.push(tr.name);
      if (m?.round) metaParts.push(m.round);
      const date = e.createdAt?.toDate
        ? e.createdAt.toDate().toLocaleDateString(getLang() === "ar" ? "ar-EG" : "en-US", { month: "short", day: "numeric" })
        : "";
      if (date) metaParts.push(date);

      return `
        <div style="padding:10px 0; border-bottom:1px solid var(--border);">
          <div style="display:flex; justify-content:space-between; align-items:flex-start; gap:10px;">
            <span style="font-size:13px; color:var(--text);">${resultText}</span>
            <span style="color:${color}; font-family:var(--font-mono); font-weight:700; font-size:13px; flex-shrink:0;">${sign}${e.pointsChange.toFixed(1)}</span>
          </div>
          <div style="font-size:11px; color:var(--text-soft); margin-top:3px;">${metaParts.join(" · ")}</div>
        </div>
      `;
    }).join("");
    listEl.classList.remove("hidden");
  } catch (err) {
    console.error(err);
    loadingEl.textContent = t("leaderboard_err");
  }
}

// ---------------- profile: coins history (read-only — reads the existing coinTransactions audit trail) ----------------
function coinTxLabel(tx) {
  if (tx.type === "placement" && tx.position) return t(`coin_type_placement_${tx.position}`);
  if (tx.type === "participation") return t("coin_type_participation");
  if (tx.type === "advancement") return t("coin_type_advancement");
  if (tx.type === "purchase") {
    const qty = tx.quantity ?? 1;
    const label = tx.itemName || tx.note || "—";
    return qty > 1 ? `${t("coin_type_purchase").replace("{item}", label)} ×${qty}` : t("coin_type_purchase").replace("{item}", label);
  }
  if (tx.type === "refund") {
    const qty = tx.quantity ?? 1;
    const label = t("coin_type_refund").replace("{item}", tx.itemName || tx.note || "—");
    return qty > 1 ? `${label} ×${qty}` : label;
  }
  if (tx.type === "manual") {
    const base = tx.amount < 0 ? t("coin_type_manual_deduct") : t("coin_type_manual");
    return tx.note ? `${base}: ${tx.note}` : base;
  }
  if (tx.type === "transfer") {
    const base = (tx.amount < 0 ? t("coin_type_transfer_out") : t("coin_type_transfer_in")).replace("{name}", tx.counterpartyName || "—");
    return tx.note ? `${base}: ${tx.note}` : base;
  }
  return tx.note || tx.type || "—"; // fallback for any future transaction type
}

async function loadCoinsHistoryTab() {
  const loadingEl = $("ch-loading");
  const listEl = $("ch-list");
  const emptyEl = $("ch-empty");
  loadingEl.classList.remove("hidden");
  listEl.classList.add("hidden");
  emptyEl.classList.add("hidden");
  $("ch-total").textContent = `${Math.round(currentPlayer.coinsBalance ?? 0)} ${t("coins_label")}`;

  try {
    const snap = await getDocs(query(collection(db, "coinTransactions"), where("playerId", "==", currentPlayer.id)));
    const transactions = snap.docs.map((d) => d.data()).sort((a, b) => {
      const at = a.createdAt?.toDate ? a.createdAt.toDate().getTime() : 0;
      const bt = b.createdAt?.toDate ? b.createdAt.toDate().getTime() : 0;
      return bt - at; // newest first
    });

    loadingEl.classList.add("hidden");

    if (transactions.length === 0) {
      emptyEl.classList.remove("hidden");
      return;
    }

    listEl.innerHTML = transactions.map((tx) => {
      const sign = tx.amount >= 0 ? "+" : "";
      const color = tx.amount >= 0 ? "var(--live)" : "var(--danger)";
      const date = tx.createdAt?.toDate
        ? tx.createdAt.toDate().toLocaleDateString(getLang() === "ar" ? "ar-EG" : "en-US", { month: "short", day: "numeric", year: "numeric" })
        : "";
      return `
        <div style="display:flex; justify-content:space-between; align-items:center; padding:10px 0; border-bottom:1px solid var(--border);">
          <div>
            <div style="font-size:13px; color:var(--text);">${coinTxLabel(tx)}</div>
            <div style="font-size:11px; color:var(--text-soft); margin-top:2px;">${date}</div>
          </div>
          <span style="color:${color}; font-family:var(--font-mono); font-weight:700; font-size:13px;">${sign}${tx.amount}</span>
        </div>
      `;
    }).join("");
    listEl.classList.remove("hidden");
  } catch (err) {
    console.error(err);
    loadingEl.textContent = t("leaderboard_err");
  }
}

function showMsg(el, text) {
  el.textContent = text;
  el.classList.add("show");
}
function hideMsg(el) {
  el.classList.remove("show");
  el.textContent = "";
}

// ---------------- data ----------------
// Last moment the old KFS-n codes still log in: end of Sat 19 Dec 2026, Cairo time.
const LEGACY_CODE_UNTIL = Date.parse("2026-12-19T23:59:59+02:00");
async function findPlayerByCode(code) {
  const q = query(collection(db, "players"), where("playerCode", "==", code), limit(1));
  const snap = await getDocs(q);
  if (snap.empty) return null;
  const d = snap.docs[0];
  return { id: d.id, ...d.data() };
}

async function loadPlayerById(playerId) {
  const ref = doc(db, "players", playerId);
  const snap = await getDoc(ref);
  if (!snap.exists()) return null;
  return { id: snap.id, ...snap.data() };
}

// ---------------- request an account (login screen) ----------------
$("request-account-link").addEventListener("click", () => {
  $("request-account-wrap").classList.toggle("hidden");
});

// Accepts either 11 digits on their own, or 11 digits prefixed with +2
// (how the country code is often typed alongside a local 0-leading number).
function isValidRequestPhone(phone) {
  const cleaned = phone.replace(/\s+/g, "");
  return /^(\+2)?\d{11}$/.test(cleaned);
}

$("request-account-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const errEl = $("request-error");
  const okEl = $("request-success");
  hideMsg(errEl);
  hideMsg(okEl);

  const name = $("ra-name").value.trim();
  const phone = $("ra-phone").value.trim();
  const playingSide = $("ra-side").value;
  if (!name || !phone) return;
  if (!playingSide) {
    showMsg(errEl, t("request_side_required"));
    return;
  }

  if (!isValidRequestPhone(phone)) {
    showMsg(errEl, t("request_phone_invalid"));
    return;
  }

  const btn = $("ra-btn");
  btn.disabled = true;
  btn.textContent = t("request_sending");

  try {
    await addDoc(collection(db, "joinRequests"), {
      name,
      phone,
      playingSide,
      status: "pending",
      createdAt: serverTimestamp()
    });
    showMsg(okEl, t("request_success_msg"));
    $("request-account-form").reset();
  } catch (err) {
    console.error(err);
    showMsg(errEl, t("request_error_generic"));
  } finally {
    btn.disabled = false;
    btn.textContent = t("request_submit_btn");
  }
});

// ---------------- about-app section (login screen) ----------------
const storyFrames = document.querySelectorAll(".coins-story-frame");
const storyDotsWrap = $("coins-story-dots");
let storyIndex = 0;
let storyInterval = null;

if (storyFrames.length > 0 && storyDotsWrap) {
  storyDotsWrap.innerHTML = Array.from(storyFrames).map((_, i) =>
    `<span class="story-dot${i === 0 ? " active" : ""}" data-story-dot="${i}"></span>`
  ).join("");

  var showStoryFrame = function (i) {
    storyIndex = i;
    storyFrames.forEach((f, idx) => f.classList.toggle("hidden", idx !== i));
    storyDotsWrap.querySelectorAll(".story-dot").forEach((d, idx) => d.classList.toggle("active", idx === i));
  };
  var startStoryAutoplay = function () {
    stopStoryAutoplay();
    storyInterval = setInterval(() => showStoryFrame((storyIndex + 1) % storyFrames.length), 2800);
  };
  var stopStoryAutoplay = function () {
    if (storyInterval) clearInterval(storyInterval);
  };

  storyDotsWrap.querySelectorAll("[data-story-dot]").forEach((dot) => {
    dot.addEventListener("click", () => {
      showStoryFrame(parseInt(dot.dataset.storyDot, 10));
      startStoryAutoplay();
    });
  });
}

$("about-app-link").addEventListener("click", () => {
  const wrap = $("about-app-wrap");
  const wasHidden = wrap.classList.contains("hidden");
  wrap.classList.toggle("hidden");
  $("about-app-chevron").style.transform = wasHidden ? "rotate(90deg)" : "rotate(0deg)";
  if (wasHidden) startStoryAutoplay();
  else stopStoryAutoplay();
});

$("market-faq-link").addEventListener("click", () => {
  const wrap = $("market-faq-wrap");
  const wasHidden = wrap.classList.contains("hidden");
  wrap.classList.toggle("hidden");
  $("market-faq-chevron").style.transform = wasHidden ? "rotate(90deg)" : "rotate(0deg)";
});

// ---------------- login ----------------
// Saving authUid is what completes a first sign-in; retry it so one dropped request doesn't leave it half done.
async function saveAuthUid(playerId, uid) {
  for (let i = 0; ; i++) {
    try { await updateDoc(doc(db, "players", playerId), { authUid: uid }); return; }
    catch (err) { if (i >= 2) throw err; await new Promise((r) => setTimeout(r, 600)); }
  }
}
$("login-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const errEl = $("login-error");
  hideMsg(errEl);

  const codeRaw = $("login-code").value.trim().toUpperCase();
  const pass = $("login-pass").value.trim();
  const btn = $("login-btn");
  btn.disabled = true;
  btn.textContent = t("login_signing_in");

  try {
    // Codes changed from KFS-n to PX-n. Until LEGACY_CODE_UNTIL, typing either one works (and it works
    // whether or not the admin has already converted that player's stored code); after that only PX- works.
    const tryCodes = [codeRaw];
    const m = codeRaw.match(/^(KFS|PX)-(\d+)$/);
    if (m && m[1] === "KFS" && Date.now() < LEGACY_CODE_UNTIL) tryCodes.push(`PX-${m[2]}`);
    if (m && m[1] === "PX" && Date.now() < LEGACY_CODE_UNTIL) tryCodes.push(`KFS-${m[2]}`);
    let player = null;
    for (const c of tryCodes) { player = await findPlayerByCode(c); if (player) break; }
    if (!player) {
      showMsg(errEl, t("login_err_no_code"));
      return;
    }

    const fakeEmail = authEmailForPlayer(player.id, player.authEmailGen);

    if (player.authUid) {
      // Already migrated to Firebase Auth — sign in for real.
      try {
        await signInWithEmailAndPassword(auth, fakeEmail, pass);
      } catch (authErr) {
        showMsg(errEl, t("login_err_wrong_pass"));
        return;
      }
    } else {
      // Not migrated yet — verify the legacy way, then silently create their
      // real Firebase Auth account using the same password they just typed.
      const computedHash = await hashPassword(pass, player.passwordSalt || "");
      if (computedHash !== player.passwordHash) {
        showMsg(errEl, t("login_err_wrong_pass"));
        return;
      }
      let cred;
      try {
        cred = await createUserWithEmailAndPassword(auth, fakeEmail, pass);
      } catch (createErr) {
        // An earlier first sign-in already created this Auth account but never finished saving authUid (the
        // connection dropped in between), so every later try failed here until the admin reset the password.
        // They have just proved they know the password, so sign in to that account and finish the job.
        if (!createErr || createErr.code !== "auth/email-already-in-use") throw createErr;
        cred = await signInWithEmailAndPassword(auth, fakeEmail, pass);
      }
      await saveAuthUid(player.id, cred.user.uid);
      player.authUid = cred.user.uid;
    }

    saveSession(player.id, player.passwordHash);
    // Chrome/Android only: offer to save the sign-in so it can be auto-filled next time (optional nicety)
    try {
      if (window.PasswordCredential && navigator.credentials && navigator.credentials.store) {
        navigator.credentials.store(new PasswordCredential({ id: codeRaw, password: pass, name: player.name || codeRaw })).catch(() => {});
      }
    } catch (e) { /* ignore */ }
    // Rendering happens automatically via the onAuthStateChanged watcher in
    // bootstrap once Firebase confirms the sign-in — calling renderProfile
    // here too would fetch and load everything twice on every login.
  } catch (err) {
    console.error(err);
    showMsg(errEl, t("login_err_generic"));
  } finally {
    btn.disabled = false;
    btn.textContent = t("login_btn");
  }
});

// ---------------- change password (in Settings) ----------------
$("change-pass-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const errEl = $("pass-error");
  const okEl = $("pass-success");
  hideMsg(errEl);
  hideMsg(okEl);

  const current = $("cp-current").value.trim();
  const next = $("cp-new").value.trim();
  const confirm = $("cp-confirm").value.trim();

  if (next !== confirm) {
    showMsg(errEl, t("pass_err_mismatch"));
    return;
  }
  if (next.length < 6) {
    showMsg(errEl, t("pass_err_short"));
    return;
  }

  const btn = $("cp-btn");
  btn.disabled = true;
  btn.textContent = t("settings_saving");

  const previousExpectedHash = expectedPasswordHash;

  try {
    const fakeEmail = authEmailForPlayer(currentPlayer.id, currentPlayer.authEmailGen);

    if (currentPlayer.authUid) {
      // Already migrated — reauthenticate with the current password (this
      // IS the real password check now), then update the real Auth password.
      try {
        const cred = EmailAuthProvider.credential(fakeEmail, current);
        await reauthenticateWithCredential(auth.currentUser, cred);
      } catch (reauthErr) {
        showMsg(errEl, t("pass_err_wrong_current"));
        return;
      }
      await updatePassword(auth.currentUser, next);
    } else {
      // Not migrated yet — verify the legacy way, then create their real
      // Firebase Auth account using the NEW password they're setting now.
      const computedCurrentHash = await hashPassword(current, currentPlayer.passwordSalt || "");
      if (computedCurrentHash !== currentPlayer.passwordHash) {
        showMsg(errEl, t("pass_err_wrong_current"));
        return;
      }
      const cred = await createUserWithEmailAndPassword(auth, fakeEmail, next);
      await updateDoc(doc(db, "players", currentPlayer.id), { authUid: cred.user.uid });
      currentPlayer.authUid = cred.user.uid;
    }

    const newSalt = randomSalt();
    const newHash = await hashPassword(next, newSalt);
    // Update what our own session watch expects BEFORE writing — the
    // real-time listener can see the change almost instantly (via the local
    // optimistic cache), sometimes faster than the code right after the
    // write itself runs. Setting this first avoids the device that made the
    // change kicking itself out.
    expectedPasswordHash = newHash;
    saveSession(currentPlayer.id, newHash);
    await updateDoc(doc(db, "players", currentPlayer.id), {
      passwordSalt: newSalt,
      passwordHash: newHash
    });
    currentPlayer.passwordSalt = newSalt;
    currentPlayer.passwordHash = newHash;
    showMsg(okEl, t("pass_success"));
    try {
      if (window.PasswordCredential && navigator.credentials && navigator.credentials.store) {
        navigator.credentials.store(new PasswordCredential({ id: currentPlayer.playerCode || "", password: next, name: currentPlayer.name || "" })).catch(() => {});
      }
    } catch (e) { /* ignore */ }
    $("cp-current").value = "";
    $("cp-new").value = "";
    $("cp-confirm").value = "";
  } catch (err) {
    console.error(err);
    // Revert — the write didn't actually succeed, so our session watch
    // should keep expecting the old (still-valid) password hash.
    expectedPasswordHash = previousExpectedHash;
    showMsg(errEl, t("pass_err_generic"));
  } finally {
    btn.disabled = false;
    btn.textContent = t("settings_save_pass");
  }
});

// ---------------- share profile card ----------------
$("share-card-btn").addEventListener("click", generateAndShareProfileCard);

async function generateAndShareProfileCard() {
  const btn = $("share-card-btn");
  btn.disabled = true;
  const originalLabel = btn.textContent;
  btn.textContent = t("profile_share_generating");

  try {
    await document.fonts.ready;
    const canvas = $("share-canvas");
    const ctx = canvas.getContext("2d");
    const W = canvas.width, H = canvas.height;

    // background
    const grad = ctx.createLinearGradient(0, 0, W, H);
    grad.addColorStop(0, "#10201f");
    grad.addColorStop(1, "#040a09");
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, W, H);

    ctx.textAlign = "center";

    // brand
    ctx.fillStyle = "#c9f24c";
    ctx.beginPath();
    ctx.arc(W / 2 - 92, 96, 10, 0, Math.PI * 2);
    ctx.fill();
    ctx.font = "700 30px 'Space Mono', monospace";
    ctx.fillStyle = "rgba(245,243,234,0.85)";
    ctx.fillText("PADEL X", W / 2 + 30, 106);

    // avatar
    const avatarSize = 260;
    const avatarY = 240;
    ctx.save();
    ctx.beginPath();
    ctx.arc(W / 2, avatarY + avatarSize / 2, avatarSize / 2, 0, Math.PI * 2);
    ctx.closePath();
    ctx.clip();
    if (currentPlayer.avatarUrl) {
      const img = await loadImage(currentPlayer.avatarUrl);
      ctx.drawImage(img, W / 2 - avatarSize / 2, avatarY, avatarSize, avatarSize);
    } else {
      ctx.fillStyle = "#16302d";
      ctx.fillRect(W / 2 - avatarSize / 2, avatarY, avatarSize, avatarSize);
      ctx.fillStyle = "#c9f24c";
      ctx.font = "800 110px 'Cairo', sans-serif";
      ctx.fillText((currentPlayer.name || "?").trim().charAt(0).toUpperCase(), W / 2, avatarY + avatarSize / 2 + 38);
    }
    ctx.restore();

    // name
    ctx.fillStyle = "#f5f3ea";
    ctx.font = "900 62px 'Cairo', sans-serif";
    ctx.fillText(currentPlayer.name || "—", W / 2, avatarY + avatarSize + 90);

    // code
    ctx.font = "700 30px 'Space Mono', monospace";
    ctx.fillStyle = "rgba(245,243,234,0.5)";
    ctx.fillText(currentPlayer.playerCode || "", W / 2, avatarY + avatarSize + 140);

    // tier pill (or plain points pill while tiers are hidden)
    const meta = tierMeta(tierFromPoints(currentPlayer.ratingPoints));
    const tierColors = { gold: "#e3b74e", silver: "#b9c2c8", bronze: "#b98a5a", diamond: "#7fd6f5", elite: "#b98cff" };
    const pillY = avatarY + avatarSize + 200;
    ctx.font = "800 34px 'Cairo', sans-serif";
    const shareRanked = isRanked(currentPlayer);
    const pillText = shareRanked ? tierLabelOrHidden(meta) : t("tier_hidden_label");
    const pillWidth = ctx.measureText(pillText).width + 80;
    ctx.fillStyle = "rgba(255,255,255,0.06)";
    roundRect(ctx, W / 2 - pillWidth / 2, pillY - 44, pillWidth, 76, 38);
    ctx.fill();
    ctx.fillStyle = tiersEnabled && shareRanked ? (tierColors[meta.cssClass] || "#c9f24c") : "#c9f24c";
    ctx.fillText(pillText, W / 2, pillY + 8);

    // stats row
    const statsY = pillY + 150;
    const stats = [
      [`${Math.round(currentPlayer.ratingPoints ?? 0)}`, t("pts")],
      [`${currentPlayer.matchesPlayed ?? 0}`, t("profile_matches")],
      [(currentPlayer.matchesPlayed ?? 0) > 0 ? `${Math.round(((currentPlayer.wins ?? 0) / currentPlayer.matchesPlayed) * 100)}%` : "—", t("profile_winrate")]
    ];
    const colWidth = W / 3;
    stats.forEach((s, i) => {
      const cx = colWidth * i + colWidth / 2;
      ctx.font = "800 52px 'Space Mono', monospace";
      ctx.fillStyle = "#f5f3ea";
      ctx.fillText(s[0], cx, statsY);
      ctx.font = "600 26px 'Cairo', sans-serif";
      ctx.fillStyle = "rgba(245,243,234,0.55)";
      ctx.fillText(s[1], cx, statsY + 46);
    });

    // footer
    ctx.font = "600 26px 'Cairo', sans-serif";
    ctx.fillStyle = "rgba(245,243,234,0.35)";
    ctx.fillText("padelx.me", W / 2, H - 60);

    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png", 0.95));
    const fileName = `padel-x-${(currentPlayer.playerCode || "profile").toLowerCase()}.png`;
    const file = new File([blob], fileName, { type: "image/png" });

    if (navigator.share && navigator.canShare && navigator.canShare({ files: [file] })) {
      await navigator.share({ files: [file], title: "Padel X" });
    } else {
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = fileName;
      a.click();
      URL.revokeObjectURL(url);
    }
  } catch (err) {
    console.error(err);
  } finally {
    btn.disabled = false;
    btn.textContent = originalLabel;
  }
}

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = src;
  });
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

// ---------------- logout ----------------
$("logout-btn").addEventListener("click", async () => {
  trackStop();
  stopSessionWatch();
  clearSession();
  try { await signOut(auth); } catch (err) { console.error(err); }
  leaderboardCache = null;
  tournamentsCache = null;
  h2hCache.mine = null; h2hCache.finals = null;
  showLogin();
});

// ---------------- app settings (tiers on/off, admin-controlled) ----------------
let tiersEnabled = false; // default off until admin explicitly turns tiers on

async function loadAppSettings() {
  try {
    const snap = await getDoc(doc(db, "config", "appSettings"));
    tiersEnabled = snap.exists() ? !!snap.data().tiersEnabled : false;
  } catch (err) {
    console.error(err);
    tiersEnabled = false;
  }
}

function tierLabelFor(p) {
  return isRanked(p) ? tierLabelOrHidden(tierMeta(tierFromPoints(p.ratingPoints))) : t("tier_hidden_label");
}

// ---------------- rank look (emblem, colours, progress) ----------------
// Paints one rank card (Home = "hm", Profile = "pf"). With tiers visible and a rank
// set, the card gets its rank colour, emblem and progress bar; otherwise it keeps
// the plain look (hidden shield, "Your rating").
function paintRankCard(prefix, player, other = false) {
  const shield = $(`${prefix}-shield`);
  const card = shield.closest(".tier-badge");
  const ranked = isRanked(player);
  const meta = tierMeta(tierFromPoints(player.ratingPoints));
  const themed = tiersEnabled && ranked;
  if (themed) {
    shield.className = "tier-emblem " + meta.cssClass;
    shield.innerHTML = rankEmblemSvg(meta.family, meta.level, 44);
    card.dataset.rank = meta.family;
  } else {
    shield.className = "tier-shield " + meta.cssClass + " hidden";
    shield.textContent = meta.level || "-";
    delete card.dataset.rank;
  }
  $(`${prefix}-tier-name`).textContent = ranked && tiersEnabled ? meta.displayName : t(other ? "rating_label" : "tier_hidden_label");
  $(`${prefix}-points`).textContent = `${Math.round(player.ratingPoints ?? 0)} ${t("pts")}`;

  const prog = $(`${prefix}-progress`);
  if (themed) {
    const pr = tierProgress(player.ratingPoints);
    $(`${prefix}-progress-fill`).style.width = `${pr.pct}%`;
    $(`${prefix}-progress-text`).textContent = pr.next
      ? t("rank_to_next").replace("{n}", pr.remaining).replace("{tier}", tierMeta(pr.next).displayName)
      : t("rank_top");
    prog.classList.remove("hidden");
  } else {
    prog.classList.add("hidden");
  }
}

// The signed-in player's rank colours the whole app (top bar line, soft glow behind
// every screen, avatar ring) while tiers are visible and they have a rank.
function applyRankTheme(player) {
  const frame = document.querySelector(".app-frame");
  const fam = player && tiersEnabled && isRanked(player) ? playerRankFamily(player) : null;
  if (fam) frame.dataset.rank = fam; else delete frame.dataset.rank;
  const av = $("pf-avatar");
  if (fam) av.dataset.rank = fam; else delete av.dataset.rank;
}

function clearRankTheme() {
  delete document.querySelector(".app-frame").dataset.rank;
  delete $("pf-avatar").dataset.rank;
}

// Leaderboard / top-players rows
function lbRankFamily(p) { return tiersEnabled && isRanked(p) ? playerRankFamily(p) : null; }
// small lime X before the name of a Padel X Team member (Leaderboard rows + podium)
function teamMiniHtml(p) { return p.teamMember ? '<span class="team-mini" title="Padel X Team">X</span>' : ""; }
function lbRankAttr(p) { const f = lbRankFamily(p); return f ? ` data-rank="${f}"` : ""; }
function lbTierHtml(p) {
  const f = lbRankFamily(p);
  if (!f) return tierLabelFor(p);
  return `${rankEmblemSvg(f, tierMeta(tierFromPoints(p.ratingPoints)).level, 16, !!p.inactive)}<span>${tierLabelFor(p)}</span>`;
}

function tierLabelOrHidden(meta) {
  return tiersEnabled ? meta.displayName : t("tier_hidden_label");
}

// ---------------- bootstrap ----------------
applyStaticTranslations();

// A brand-new player's first-ever login writes their Firestore authUid
// slightly AFTER the Firebase Auth sign-in itself completes (see the login
// handler above), so this listener can fire before that write has landed.
// Retry a few times with a short delay instead of giving up on the first
// empty result — this is what previously required a manual page refresh
// to work around.
async function findPlayerByAuthUidWithRetry(uid, attempts = 6, delayMs = 350) {
  for (let i = 0; i < attempts; i++) {
    const snap = await getDocs(query(collection(db, "players"), where("authUid", "==", uid), limit(1)));
    if (!snap.empty) return snap.docs[0];
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  return null;
}

// ---- restoring a remembered session ----
// A remembered player (real Firebase session, or the older local session) is
// signed back in automatically. If the connection is slow or down at that very
// moment we must NOT quietly show the login form as if they had been signed
// out: we say what is happening and retry (button, and automatically when the
// connection comes back).
let pendingRestore = null;

function setRestoreMsg(text, withRetry) {
  const el = $("restore-msg");
  el.textContent = text;
  el.classList.add("show");
  if (withRetry) {
    const b = document.createElement("button");
    b.className = "link-btn";
    b.type = "button";
    b.textContent = ` ${t("try_again")}`;
    b.addEventListener("click", () => { if (pendingRestore) pendingRestore(); });
    el.appendChild(b);
  }
}

async function restoreFirebaseSession(user) {
  pendingRestore = () => restoreFirebaseSession(user);
  setRestoreMsg(t("restore_session_msg"), false);
  try {
    // Look the player up by their stored authUid — never by decoding the fake email.
    const d = await withRecovery(() => findPlayerByAuthUidWithRetry(user.uid), 15000);
    pendingRestore = null;
    hideMsg($("restore-msg"));
    if (d) renderProfile({ id: d.id, ...d.data() });
  } catch (err) {
    console.error(err);
    setRestoreMsg(t("restore_failed_msg"), true);
  }
}

// For players who haven't logged in since the Firebase Auth update (not migrated yet).
async function restoreLegacySession() {
  const savedId = getSession();
  if (!savedId) return;
  pendingRestore = () => restoreLegacySession();
  setRestoreMsg(t("restore_session_msg"), false);
  try {
    const player = await withRecovery(() => loadPlayerById(savedId), 15000);
    pendingRestore = null;
    hideMsg($("restore-msg"));
    if (!player) {
      clearSession();
      return;
    }
    const savedHash = getSessionPasswordHash();
    if (!savedHash) {
      // Session predates this security check — trust it now and start
      // tracking from this point forward.
      saveSession(player.id, player.passwordHash);
    } else if (player.passwordHash !== savedHash) {
      // Password was changed (or reset by the admin) while this device
      // was closed — refuse to silently re-authenticate.
      clearSession();
      showMsg($("login-error"), t("forced_logout_password_changed"));
      return;
    }
    renderProfile(player);
  } catch (err) {
    console.error(err);
    setRestoreMsg(t("restore_failed_msg"), true);
  }
}

window.addEventListener("online", () => { if (pendingRestore && !currentPlayer) pendingRestore(); });

loadAppSettings().then(() => {
  onAuthStateChanged(auth, async (user) => {
    pendingRestore = null; // a newer sign-in state replaces any earlier pending restore
    hideMsg($("restore-msg"));
    if (user) {
      await restoreFirebaseSession(user);
      return;
    }
    await restoreLegacySession();
  });
});

// ---------------- register service worker ----------------
if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("./sw.js").catch(console.error);
  });
}
