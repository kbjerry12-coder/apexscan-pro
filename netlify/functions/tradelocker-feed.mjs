// APEXSCAN PRO · TradeLocker MARKET DATA (read only)
// Candles and live bid/ask for Gold, straight from the broker account that your TradeLocker chart uses.
// This file cannot place, change or close orders: it only calls the login, account, instrument, quote and history routes.
//
// Environment variables (Netlify → Site configuration → Environment variables)
//   TRADELOCKER_EMAIL, TRADELOCKER_PASSWORD, TRADELOCKER_SERVER   the login of the account whose chart you compare with
//   TRADELOCKER_ENV          "demo" (default) or "live"
//   APEX_TRADE_PIN           the PIN your site already uses. The page sends it with every request.
//   TRADELOCKER_ACCOUNT_ID   optional, only if the login has several accounts
//   TRADELOCKER_GOLD_SYMBOL  optional, the exact name shown in TradeLocker (for example XAUUSD.x) if several match
// Older names such as TL_EMAIL or TRADELOCKER_USERNAME are accepted too (see pick() below).
import { timingSafeEqual, createHash } from "node:crypto";

const env = k => (globalThis.Netlify?.env?.get?.(k) ?? process.env[k] ?? "").trim();
const pick = (...k) => { for (const x of k) if (env(x)) return env(x); return ""; };
const conf = () => {
  const p = (...s) => pick(...s.flatMap(x => ["TRADELOCKER_" + x, "TL_" + x, "APEX_TL_" + x]));
  return { email: p("EMAIL", "USERNAME", "USER", "LOGIN"), password: p("PASSWORD", "PASS"), server: p("SERVER"), mode: (p("ENV", "MODE", "ENVIRONMENT") || "demo").toLowerCase(), account: p("ACCOUNT_ID", "ACCOUNT"), symbol: p("GOLD_SYMBOL"), pin: env("APEX_TRADE_PIN") };
};
class Fail extends Error { constructor(code, msg, status = 502, extra = {}) { super(msg); this.code = code; this.status = status; this.extra = extra; } }

const RES = { 60: "1m", 300: "5m", 900: "15m", 1800: "30m", 3600: "1H", 14400: "4H", 86400: "1D" }, BUILT = { 7200: 3600, 28800: 14400 };
let S = null;                                                  // login + instrument, kept while this function instance stays warm
const base = c => env("TRADELOCKER_BASE_URL") || `https://${c.mode === "live" ? "live" : "demo"}.tradelocker.com/backend-api`;

async function http(url, o = {}) {
  const ac = new AbortController(), tm = setTimeout(() => ac.abort(), 8000);
  try {
    const r = await fetch(url, { ...o, signal: ac.signal }), j = await r.json().catch(() => null);
    if (r.status === 429) throw new Fail("RATE", "TradeLocker is limiting requests. Slowing down.", 429);
    if (r.status === 401 || r.status === 403) throw new Fail("AUTH", "TradeLocker refused the login.", 401);
    if (!r.ok || !j) throw new Fail("BROKER", `TradeLocker answered HTTP ${r.status}.`);
    if (j.s && j.s !== "ok" && j.s !== "no_data") throw new Fail("BROKER", j.errmsg || "TradeLocker rejected the request.");
    return j;
  } catch (e) { if (e instanceof Fail) throw e; throw new Fail("NETWORK", e.name === "AbortError" ? "TradeLocker did not answer in time." : "TradeLocker could not be reached."); } finally { clearTimeout(tm); }
}
async function login() {
  const c = conf(), miss = [["TRADELOCKER_EMAIL", c.email], ["TRADELOCKER_PASSWORD", c.password], ["TRADELOCKER_SERVER", c.server]].filter(x => !x[1]).map(x => x[0]);
  if (miss.length) throw new Fail("CONFIG", `Missing in Netlify: ${miss.join(", ")}.`, 500);
  const t = await http(base(c) + "/auth/jwt/token", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: c.email, password: c.password, server: c.server }) });
  const s = { c, token: t.accessToken, exp: Date.parse(t.expireDate) || Date.now() + 25 * 60000 }; if (!s.token) throw new Fail("AUTH", "TradeLocker gave no access token.", 401);
  const L = (await http(base(c) + "/auth/jwt/all-accounts", { headers: { authorization: "Bearer " + s.token } })).accounts || [];
  s.acc = c.account ? L.find(a => String(a.id) === c.account || String(a.accNum) === c.account) : L[0];
  if (!s.acc) throw new Fail("ACCOUNT", c.account ? `Account ${c.account} is not on this login.` : "This login has no trading account.", 500);
  s.accounts = L.length; return s;
}
let pending = null;
async function session(fresh) { if (!fresh && S && S.exp - Date.now() > 60000) return S; if (!pending) pending = login().then(s => (S = s)).finally(() => { pending = null; }); return pending; }
async function api(path, q) {
  const go = async s => http(base(s.c) + path(s) + (q ? "?" + new URLSearchParams(q) : ""), { headers: { authorization: "Bearer " + s.token, accNum: String(s.acc.accNum) } });
  try { return await go(await session()); } catch (e) { if (e.code !== "AUTH") throw e; return go(await session(true)); }
}

const norm = s => String(s || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
async function gold() {
  const s = await session(); if (s.gold) return s.gold;
  const L = (await api(x => `/trade/accounts/${x.acc.id}/instruments`)).d?.instruments || [], c = s.c;
  // Gold against the US dollar only. Gold in euros, gold miners or futures are different instruments and are never used in its place.
  const m = L.filter(i => { const n = norm(i.name); return /^XAUUSD/.test(n) || /^GOLD(USD|SPOT|CASH|MICRO|M|X|PRO|RAW|ECN)?$/.test(n); });
  const names = m.map(i => i.name); let g = null;
  if (c.symbol) { g = L.find(i => i.name === c.symbol) || L.find(i => i.name.toUpperCase() === c.symbol.toUpperCase()); if (!g) throw new Fail("SYMBOL", `${c.symbol} does not exist on this account.${names.length ? ` Gold symbols found: ${names.join(", ")}.` : ""}`, 404, { candidates: names }); }
  else if (m.length === 1) g = m[0]; else g = m.find(i => norm(i.name) === "XAUUSD") || null;
  if (!m.length && !g) throw new Fail("SYMBOL", "This TradeLocker account has no Gold / US dollar instrument.", 404, { candidates: [] });
  if (!g) throw new Fail("SYMBOL", `Several Gold symbols exist (${names.join(", ")}). Set TRADELOCKER_GOLD_SYMBOL to the one on your chart.`, 409, { candidates: names });
  const R = g.routes || [], info = R.find(r => r.type === "INFO") || R[0]; if (!info) throw new Fail("SYMBOL", `${g.name} has no price route on this account.`);
  return (s.gold = { id: g.tradableInstrumentId ?? g.id, route: info.id, name: g.name, desc: g.description || "", src: String(g.barSource || "").toUpperCase(), candidates: names });
}
async function history(g, tf, fromMs, toMs) {
  const j = await api(() => "/trade/history", { tradableInstrumentId: g.id, routeId: g.route, resolution: RES[tf], from: Math.floor(fromMs), to: Math.floor(toMs) }), n = v => Number(v);
  return (j.d?.barDetails || []).map(b => ({ time: Math.floor(n(b.t) / 1000), open: n(b.o), high: n(b.h), low: n(b.l), close: n(b.c), volume: n(b.v) || 0 })).filter(b => [b.time, b.open, b.high, b.low, b.close].every(Number.isFinite) && b.high >= Math.max(b.open, b.close) && b.low <= Math.min(b.open, b.close)).sort((a, b) => a.time - b.time);
}
async function candles({ tf, limit, before }) {
  tf = +tf; const src = BUILT[tf] || tf; if (!RES[src]) throw new Fail("INPUT", "Unsupported timeframe.", 400);
  const g = await gold(), n = Math.max(1, Math.min(1500, +limit || 1000)), to = before ? +before * 1000 - 1 : Date.now(), need = n * tf / src;
  // Gold trades about 23 hours on 5 days, so look further back than the bar count alone, but stay below TradeLocker's 20,000-bar limit.
  const span = Math.min(19000 * src, need * src * 1.55 + 3.2 * 86400); let rows = await history(g, src, to - span * 1000, to);
  if (tf !== src) {                                            // 2h and 8h do not exist at TradeLocker: merge its own 1H / 4H candles on the broker's 4-hour grid
    const four = src === 14400 ? rows : await history(g, 14400, to - 6 * 86400000, to), off = four.length ? four[four.length - 1].time % 14400 : 0, m = new Map();
    for (const c of rows) { const b = Math.floor((c.time - off) / tf) * tf + off, l = m.get(b); if (!l) m.set(b, { ...c, time: b }); else { l.high = Math.max(l.high, c.high); l.low = Math.min(l.low, c.low); l.close = c.close; l.volume += c.volume; } }
    rows = [...m.values()].slice(1);
  }
  return { candles: rows.slice(-n), built: tf !== src ? RES[src] : null, instrument: g.name };
}
let qc = null;
async function quote({ bars }) {
  const g = await gold(); if (!(qc && Date.now() - qc.at < 500)) { const d = (await api(() => "/trade/quotes", { routeId: g.route, tradableInstrumentId: g.id })).d || {}; const bid = Number(d.bp), ask = Number(d.ap); if (!(bid > 0 && ask > 0)) throw new Fail("NOQUOTE", `TradeLocker has no live price for ${g.name} right now.`); qc = { bid, ask, at: Date.now() }; }
  const o = { bid: qc.bid, ask: qc.ask, at: qc.at }; if (bars) o.bars = (await history(g, 60, Date.now() - Math.min(+bars, 30) * 60000, Date.now())).slice(-Math.min(+bars, 30)); return o;
}
async function status() { const g = await gold(), s = S; return { instrument: { name: g.name, desc: g.desc, src: g.src }, candidates: g.candidates, server: s.c.server, env: s.c.mode, account: s.acc.name || String(s.acc.id), accounts: s.accounts }; }

const sha = v => createHash("sha256").update(String(v)).digest(), out = (o, st = 200) => new Response(JSON.stringify(o), { status: st, headers: { "content-type": "application/json", "cache-control": "no-store" } });
export default async req => {
  try {
    if (req.method !== "POST") throw new Fail("INPUT", "Use POST.", 405);
    const pin = conf().pin; if (!pin) throw new Fail("CONFIG", "Missing in Netlify: APEX_TRADE_PIN.", 500);
    if (!timingSafeEqual(sha(pin), sha(req.headers.get("x-apex-pin") || ""))) throw new Fail("PIN", "The PIN is missing or wrong.", 401);
    const b = await req.json().catch(() => ({})), F = { candles, quote, status }[b.action]; if (!F) throw new Fail("INPUT", "Unknown action.", 400);
    return out({ ok: true, now: Date.now(), ...(await F(b)) });
  } catch (e) { return out({ ok: false, code: e.code || "ERROR", error: e instanceof Fail ? e.message : "The feed function failed.", ...(e.extra || {}) }, e.status || 500); }
};
