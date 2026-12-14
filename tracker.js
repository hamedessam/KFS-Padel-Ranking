// Padel X — usage tracker. Records, per player per Egyptian day, how often and how long the app is
// used, which pages, and whose profiles get opened. Read only by the admin "Stats" tab.
// It never touches the UI, and every error is swallowed: tracking can never break the app.
//
// Writes are batched: a few seconds are counted locally, then ONE merged write every 5 minutes
// and when the app goes to the background — a few writes per player per day (free quota: 20k/day).
import { db, doc, setDoc, increment, serverTimestamp } from "./firebase-config.js";
import { cairoDay } from "./utils.js";
import { getLang } from "./i18n.js";

const TICK_MS = 2000;                  // how often the clock is read
const FLUSH_MS = 5 * 60 * 1000;        // how often counts are sent
const MAX_GAP_MS = 10000;              // a longer gap = device slept / timer paused, not counted as use
const NEW_OPEN_GAP_MS = 30 * 60 * 1000; // coming back after 30+ minutes in the background counts as a new open
const HOUR = new Intl.DateTimeFormat("en-GB", { timeZone: "Africa/Cairo", hour: "2-digit", hourCycle: "h23" });

const blank = () => ({ opens: 0, sec: 0, pages: {}, pageViews: {}, hours: {}, profiles: {}, events: {} });
const bump = (o, k, n) => { o[k] = (o[k] || 0) + n; };
let st = null; // { id, day, pend, last, page, hiddenAt, dead, tickT, flushT }
let listening = false;

// which screen is showing right now, read from the page itself (no hooks needed in app.js)
function detectPage() {
  for (const [id, name] of [["view-settings", "settings"], ["view-product", "product"], ["view-player", "player"], ["view-rules", "rules"]]) {
    const el = document.getElementById(id);
    if (el && !el.classList.contains("hidden")) return name;
  }
  return document.querySelector(".tab-btn.active")?.dataset.tab || "home";
}

function tick() {
  try {
    if (!st || document.visibilityState !== "visible") return;
    const now = Date.now(), gap = now - st.last;
    st.last = now;
    const day = cairoDay();
    if (day !== st.day) { flush(); st.day = day; } // midnight: close yesterday's document first
    const page = detectPage();
    if (page !== st.page) { st.page = page; bump(st.pend.pageViews, page, 1); }
    if (gap > MAX_GAP_MS) return;
    const s = gap / 1000;
    st.pend.sec += s;
    bump(st.pend.pages, page, s);
    bump(st.pend.hours, String(Number(HOUR.format(new Date()))), s);
  } catch (e) { /* tracking must never break the app */ }
}

function flush() {
  try {
    if (!st || st.dead) return;
    const p = st.pend, id = st.id, day = st.day;
    const data = { playerId: id, day, lang: getLang(), device: /iPhone|iPad|iPod/i.test(navigator.userAgent) ? "ios" : /Android/i.test(navigator.userAgent) ? "android" : "other",
      pwa: !!(window.matchMedia?.("(display-mode: standalone)").matches || navigator.standalone), lastSeen: serverTimestamp() };
    const inc = (o) => { const out = {}; for (const [k, v] of Object.entries(o)) { const n = Math.round(v); if (n > 0) out[k] = increment(n); } return out; };
    let has = p.opens > 0;
    if (p.opens > 0) data.opens = increment(p.opens);
    if (Math.round(p.sec) > 0) { data.activeSec = increment(Math.round(p.sec)); has = true; }
    for (const [key, val] of [["pages", p.pages], ["pageViews", p.pageViews], ["hours", p.hours], ["profiles", p.profiles], ["events", p.events]]) {
      const m = inc(val);
      if (Object.keys(m).length) { data[key] = m; has = true; }
    }
    if (!has) return;
    st.pend = blank();
    // ponytail: a failed write is dropped (offline writes queue inside Firestore on their own); add a retry only if gaps show up in the stats
    setDoc(doc(db, "usageStats", `${id}_${day}`), data, { merge: true }).catch((err) => {
      if (err && err.code === "permission-denied") st.dead = true; // e.g. rules not published yet: stop quietly until next app open
    });
  } catch (e) { /* ignore */ }
}

function onVisibility() {
  try {
    if (!st) return;
    if (document.visibilityState === "hidden") { tick(); flush(); st.hiddenAt = Date.now(); return; }
    const now = Date.now();
    if (st.hiddenAt && now - st.hiddenAt > NEW_OPEN_GAP_MS) st.pend.opens++;
    st.hiddenAt = 0; st.last = now;
  } catch (e) { /* ignore */ }
}

export function trackStart(playerId) {
  try {
    if (!playerId) return;
    if (st && st.id === playerId) return;
    trackStop();
    st = { id: playerId, day: cairoDay(), pend: blank(), last: Date.now(), page: null, hiddenAt: 0, dead: false, tickT: null, flushT: null };
    st.pend.opens = 1;
    st.tickT = setInterval(tick, TICK_MS);
    st.flushT = setInterval(flush, FLUSH_MS);
    if (!listening) {
      listening = true;
      document.addEventListener("visibilitychange", onVisibility);
      window.addEventListener("pagehide", () => { tick(); flush(); });
    }
  } catch (e) { /* ignore */ }
}

export function trackStop() {
  try {
    if (!st) return;
    tick(); flush();
    clearInterval(st.tickT); clearInterval(st.flushT);
    st = null;
  } catch (e) { st = null; }
}

// someone opened another player's profile
export function trackProfile(playerId) {
  try { if (st && playerId && playerId !== st.id) bump(st.pend.profiles, playerId, 1); } catch (e) { /* ignore */ }
}

// named counter, e.g. "register"
export function trackEvent(name) {
  try { if (st) bump(st.pend.events, name, 1); } catch (e) { /* ignore */ }
}
