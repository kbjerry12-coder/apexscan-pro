// APEXSCAN PRO — TradeLocker DEMO connection.
//
// Netlify environment variables (set them in Netlify, never in index.html and never in chat):
//   TRADELOCKER_EMAIL, TRADELOCKER_PASSWORD, TRADELOCKER_SERVER   the same three values as your TradeLocker demo login
//   APEX_TRADE_PIN            your own secret, 12+ characters. The terminal must send it with every request,
//                             otherwise anyone who finds your site could place orders.
//   TRADELOCKER_ACCOUNT_ID    needed when the login has more than one account
//   TRADELOCKER_MAX_LOTS      optional, largest size of one order (default 1)
//
// Safety rules enforced here, whatever the browser sends:
//   · only demo.tradelocker.com is ever called; there is no live address in this file
//   · every new order needs a stop loss on the correct side
//   · the broker's own quote must be close to the price the terminal used
//   · an order id is sent once; a repeat returns the first result instead of ordering again
//   · "FILLED" is only reported when the broker's order history says so
import { createHash, timingSafeEqual } from "node:crypto";

const BASE = "https://demo.tradelocker.com/backend-api";
const num = v => { const n = v == null || v === "" ? NaN : Number(v); return Number.isFinite(n) ? n : null; };
const wait = ms => new Promise(r => setTimeout(r, ms)), sha = s => createHash("sha256").update(String(s)).digest();
class Fail extends Error { constructor(code, message, status = 400, extra) { super(message); this.code = code; this.status = status; this.extra = extra; } }
let S = { token: null, refresh: null, account: null, config: null, instruments: null, details: new Map() };   // per function instance

const reply = (data, status = 200) => Response.json(data, { status, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });

async function http(method, path, { body, query, acc = true, auth = true } = {}) {
  const u = new URL(BASE + path); for (const [k, v] of Object.entries(query || {})) if (v != null) u.searchParams.set(k, String(v));
  const headers = { Accept: "application/json" }; if (body) headers["Content-Type"] = "application/json"; if (auth) headers.Authorization = `Bearer ${S.token}`; if (acc && S.account) headers.accNum = String(S.account.accNum);
  let r; try { r = await fetch(u, { method, headers, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(7000) }); } catch (e) { throw new Fail("NETWORK", `TradeLocker did not answer (${e.name}).`, 502); }
  const text = await r.text(); let j = {}; try { j = text ? JSON.parse(text) : {}; } catch { if (r.ok) throw new Fail("BAD_REPLY", "TradeLocker sent an unreadable reply.", 502); }
  if (r.status === 401) throw new Fail("UNAUTHORIZED", "TradeLocker rejected the session.", 401);
  if (r.status === 429) throw new Fail("RATE_LIMIT", "TradeLocker's request limit was reached. Try again in a moment.", 429);
  if (!r.ok || (j.s && j.s !== "ok" && j.s !== "no_data")) throw new Fail(r.status >= 500 ? "BROKER_ERROR" : "REJECTED", String(j.errmsg || j.message || j.error || `TradeLocker refused the request (HTTP ${r.status}).`).slice(0, 300), r.status >= 500 ? 502 : 422);
  return j;
}
async function login() {
  const e = process.env, miss = ["TRADELOCKER_EMAIL", "TRADELOCKER_PASSWORD", "TRADELOCKER_SERVER"].filter(k => !e[k]); if (miss.length) throw new Fail("NOT_CONFIGURED", `Missing in Netlify: ${miss.join(", ")}.`, 503);
  let j = null; if (S.refresh) try { j = await http("POST", "/auth/jwt/refresh", { body: { refreshToken: S.refresh }, acc: false, auth: false }); } catch { S.refresh = null; }
  if (!j || !j.accessToken) try { j = await http("POST", "/auth/jwt/token", { body: { email: e.TRADELOCKER_EMAIL, password: e.TRADELOCKER_PASSWORD, server: e.TRADELOCKER_SERVER }, acc: false, auth: false }); } catch (x) { if (x.code === "NETWORK" || x.code === "RATE_LIMIT") throw x; throw new Fail("LOGIN", "TradeLocker did not accept the login. Check the email, password and server name in Netlify, and that it is a DEMO login.", 401); }
  if (!j.accessToken) throw new Fail("LOGIN", "TradeLocker returned no access token.", 401); S.token = j.accessToken; S.refresh = j.refreshToken || null;
}
const call = async (...a) => { if (!S.token) await login(); try { return await http(...a); } catch (e) { if (e.code !== "UNAUTHORIZED") throw e; await login(); return http(...a); } };   // 401 = nothing was executed, so one retry is safe
async function session() {
  if (S.account) return; const j = await call("GET", "/auth/jwt/all-accounts", { acc: false }), L = (j.accounts || j.d?.accounts || []).filter(a => !a.status || a.status === "ACTIVE"), want = process.env.TRADELOCKER_ACCOUNT_ID;
  if (!L.length) throw new Fail("NO_ACCOUNT", "This login has no active demo account.", 409); const a = want ? L.find(a => String(a.id) === String(want).trim()) : L.length === 1 ? L[0] : null;
  if (!a) throw new Fail("CHOOSE_ACCOUNT", want ? "TRADELOCKER_ACCOUNT_ID does not match an active account." : "This login has several accounts. Set TRADELOCKER_ACCOUNT_ID in Netlify to the one to use.", 409, { accounts: L.map(a => ({ id: String(a.id), name: a.name, currency: a.currency })) });
  S.account = { id: String(a.id), accNum: String(a.accNum), name: a.name || "", currency: a.currency || "USD" };
}
const config = async () => S.config || (S.config = (await call("GET", "/trade/config")).d);
const cols = async k => { const c = (await config())[k]; return (c?.columns || c || []).map(x => typeof x === "string" ? x : x.id); };
const table = async (rows, k) => { const c = await cols(k); if (!c.length) throw new Fail("BAD_REPLY", "TradeLocker's column list is missing.", 502); return (rows || []).map(r => Array.isArray(r) ? Object.fromEntries(c.map((n, i) => [n, r[i]])) : r); };
const acct = p => `/trade/accounts/${S.account.id}${p}`;
const instruments = async () => S.instruments || (S.instruments = (await call("GET", acct("/instruments"))).d?.instruments || []);
const norm = s => String(s).toUpperCase().replace(/[^A-Z0-9]/g, "");
const ALIAS = { NAS100: ["USTEC", "US100", "NDX100", "NDX"], US30: ["DJ30", "WS30"], SPX500: ["US500", "SPX"], US500: ["SPX500", "SPX"], USOIL: ["WTI", "XTIUSD", "CRUDEOIL"], UKOIL: ["BRENT", "XBRUSD"], DE40: ["GER40", "DAX40", "DAX"], FR40: ["FRA40", "CAC40"], US2000: ["RUSSELL2000", "RTY", "RUT"], EU50: ["EUSTX50", "STOXX50"], NATGAS: ["XNGUSD", "NGAS"] };
async function instrument(key, symbol) {
  const L = await instruments(), want = [norm(symbol || key), norm(key), ...(ALIAS[norm(key)] || [])]; let hit = null;
  for (const w of want) { hit = L.find(i => norm(i.name) === w); if (hit) break; }
  if (!hit) for (const w of want) { const c = L.filter(i => norm(i.name).startsWith(w) && norm(i.name).length <= w.length + 4 && !/^[A-Z0-9]/.test(String(i.name).slice(w.length)) ); if (c.length === 1) { hit = c[0]; break; } if (c.length > 1) throw new Fail("SYMBOL", `Several broker symbols match ${key}: ${c.slice(0, 5).map(i => i.name).join(", ")}.`, 409); }
  if (!hit) throw new Fail("SYMBOL", `${symbol || key} is not offered on this TradeLocker account.`, 404); return hit;
}
const idOf = i => i.tradableInstrumentId ?? i.id, route = (i, t) => { const r = (i.routes || []).find(r => String(r.type).toUpperCase() === t); if (!r) throw new Fail("ROUTE", `No ${t} route for ${i.name}.`, 502); return r.id; };
async function details(i) {
  const id = String(idOf(i)); if (S.details.has(id)) { const d = S.details.get(id); if (Date.now() - d.at < 300000) return d; }
  const d = (await call("GET", `/trade/instruments/${id}`, { query: { routeId: route(i, "TRADE"), locale: "en" } })).d || {}, x = { at: Date.now(), id, name: i.name, lotSize: num(d.lotSize), lotStep: num(d.lotStep) || 0.01, minLot: num(d.minLot) || num(d.lotStep) || 0.01, maxLot: num(d.maxLot) || Infinity, quote: d.quotingCurrency || "", leverage: num(d.leverage), open: d.symbolStatus, kind: d.type };
  if (!(x.lotSize > 0)) throw new Fail("SYMBOL", `TradeLocker did not report a contract size for ${i.name}.`, 502); S.details.set(id, x); return x;
}
async function quote(i) { const d = (await call("GET", "/trade/quotes", { query: { tradableInstrumentId: idOf(i), routeId: route(i, "INFO") } })).d || {}, bid = num(d.bp), ask = num(d.ap); if (!(bid > 0) || !(ask >= bid)) throw new Fail("NO_QUOTE", `TradeLocker has no current quote for ${i.name}.`, 409); return { bid, ask }; }
const positions = async () => table((await call("GET", acct("/positions"))).d?.positions, "positionsConfig"), orders = async () => table((await call("GET", acct("/orders"))).d?.orders, "ordersConfig"), history = async () => table((await call("GET", acct("/ordersHistory"))).d?.ordersHistory, "ordersHistoryConfig");
const limits = () => { const m = num(process.env.TRADELOCKER_MAX_LOTS); return m > 0 ? m : 1; };
const out = o => ({ orderId: String(o.id), positionId: o.positionId ? String(o.positionId) : null, price: num(o.avgPrice) || null, qty: num(o.filledQty) || num(o.qty), brokerStatus: String(o.status || "") });
const verdict = o => /reject|cancel|refus|expir|den/i.test(o.status) && !(num(o.filledQty) > 0) ? "REJECTED" : /filled/i.test(o.status) || num(o.filledQty) > 0 ? "FILLED" : "WAITING";

async function lookup(test, tries = 1) {                       // what does the broker itself say about this order?
  for (let k = 0; k < tries; k++) { if (k) await wait(600); try { const h = (await history()).find(test); if (h) { const v = verdict(h); if (v !== "WAITING") return { status: v, ...out(h) }; } const o = (await orders()).find(test); if (o && String(o.type).toLowerCase() !== "market") return { status: "PENDING", ...out(o) }; if (o && k === tries - 1) return { status: "UNCONFIRMED", ...out(o) }; } catch (e) { if (k === tries - 1 || e.code !== "RATE_LIMIT") throw e; } } return null;
}
const A = {
  async sync(b) {
    const [st, ps, os] = [await call("GET", acct("/state")), await positions(), await orders()], c = await cols("accountDetailsConfig"), v = st.d?.accountDetailsData || [], state = Object.fromEntries(c.map((n, i) => [n, num(v[i])])), L = await instruments(), byId = new Map(L.map(i => [String(idOf(i)), i])), oid = new Map(os.map(o => [String(o.id), o])), tied = new Set(ps.flatMap(p => [p.stopLossId, p.takeProfitId]).filter(Boolean).map(String)), P = [];
    for (const p of ps) { const i = byId.get(String(p.tradableInstrumentId)); let d = null; if (i) try { d = await details(i); } catch {} const sl = oid.get(String(p.stopLossId)), tp = oid.get(String(p.takeProfitId)); P.push({ id: String(p.id), name: i?.name || String(p.tradableInstrumentId), side: String(p.side).toLowerCase(), qty: num(p.qty), entry: num(p.avgPrice), sl: sl ? num(sl.stopPrice) ?? num(sl.price) : null, tp: tp ? num(tp.price) ?? num(tp.stopPrice) : null, hasSl: !!p.stopLossId, hasTp: !!p.takeProfitId, opened: num(p.openDate), pl: num(p.unrealizedPl), tag: p.strategyId || "", spec: d }); }
    const O = os.filter(o => !tied.has(String(o.id)) && !(o.positionId && ps.some(p => String(p.id) === String(o.positionId)))).map(o => ({ id: String(o.id), name: byId.get(String(o.tradableInstrumentId))?.name || "", side: String(o.side).toLowerCase(), type: String(o.type).toUpperCase(), qty: num(o.qty), price: String(o.type).toLowerCase() === "stop" ? num(o.stopPrice) ?? num(o.price) : num(o.price), sl: num(o.stopLoss), tp: num(o.takeProfit), tag: o.strategyId || "" }));
    return { account: { id: S.account.id, name: S.account.name, currency: S.account.currency }, maxLots: limits(), state, positions: P, orders: O };
  },
  async instrument(b) { const i = await instrument(b.key, b.symbol), d = await details(i); return { spec: d, quote: await quote(i) }; },
  async place(b) {
    if (!/^AX[A-Za-z0-9-]{4,29}$/.test(b.id || "")) throw new Fail("BAD_ORDER", "The order has no valid id."); if (!["buy", "sell"].includes(b.side) || !["market", "limit", "stop"].includes(b.type)) throw new Fail("BAD_ORDER", "Unknown side or order type.");
    const mine = o => String(o.strategyId || "") === b.id && String(o.side).toLowerCase() === b.side, seen = await lookup(mine); if (seen) return { ...seen, repeat: true };
    const i = await instrument(b.key, b.symbol), d = await details(i), qty = num(b.qty), sl = num(b.sl), tp = num(b.tp), dir = b.side === "buy" ? 1 : -1, steps = qty / d.lotStep;
    if (!(qty >= d.minLot - 1e-9)) throw new Fail("SIZE", `The smallest order for ${d.name} is ${d.minLot} lots.`); if (qty > Math.min(d.maxLot, limits()) + 1e-9) throw new Fail("SIZE", `${qty} lots is above the ${Math.min(d.maxLot, limits())}-lot limit for one order. Change TRADELOCKER_MAX_LOTS in Netlify to raise it.`); if (Math.abs(steps - Math.round(steps)) > 1e-6) throw new Fail("SIZE", `Size must be a multiple of ${d.lotStep} lots.`);
    if (d.open && d.open !== "FULLY_OPEN") throw new Fail("CLOSED", `${d.name} is not open for trading right now.`, 409);
    const q = await quote(i), mid = (q.bid + q.ask) / 2, ref = num(b.ref), dev = num(b.maxDev), entry = b.type === "market" ? (dir > 0 ? q.ask : q.bid) : num(b.price);
    if (!(entry > 0)) throw new Fail("BAD_ORDER", "The order needs a price."); if (!(ref > 0) || !(dev > 0) || Math.abs(mid - ref) > dev) throw new Fail("PRICE_GAP", `TradeLocker's price (${mid}) is too far from the chart price (${ref}). Nothing was sent.`, 409);
    if (sl == null || (entry - sl) * dir <= 0) throw new Fail("NEEDS_STOP", "Every TradeLocker order needs a stop loss on the losing side of the entry."); if (tp != null && (tp - entry) * dir <= 0) throw new Fail("BAD_ORDER", "The take profit is on the wrong side of the entry.");
    if (b.type === "limit" && (entry - mid) * dir >= 0 || b.type === "stop" && (entry - mid) * dir <= 0) throw new Fail("BAD_ORDER", "The order price is on the wrong side of the market.");
    const body = { qty, side: b.side, type: b.type, validity: b.type === "market" ? "IOC" : "GTC", routeId: route(i, "TRADE"), tradableInstrumentId: idOf(i), price: b.type === "limit" ? entry : 0, stopLoss: sl, stopLossType: "absolute", strategyId: b.id }; if (b.type === "stop") body.stopPrice = entry; if (tp != null) { body.takeProfit = tp; body.takeProfitType = "absolute"; }
    let r; try { r = await call("POST", acct("/orders"), { body }); } catch (e) { if (!["NETWORK", "BROKER_ERROR", "BAD_REPLY"].includes(e.code)) throw e; let f = null; try { f = await lookup(mine, 3); } catch {} return f || { status: "UNCONFIRMED", message: "TradeLocker did not answer after the order was sent." }; }   // may have been executed: never send it again
    const id = r.d?.orderId; let f = null; try { f = await lookup(o => mine(o) || (id != null && String(o.id) === String(id)), 5); } catch {} return f || { status: "UNCONFIRMED", orderId: id != null ? String(id) : null };
  },
  async find(b) { const f = await lookup(o => String(o.strategyId || "") === b.id && (!b.side || String(o.side).toLowerCase() === b.side)); return f || { status: "NOT_FOUND" }; },
  async close(b) { const p = (await positions()).find(p => String(p.id) === String(b.positionId)); if (!p) throw new Fail("GONE", "That position is no longer open.", 409); const q = num(b.qty) || 0; if (q < 0 || q > num(p.qty) + 1e-9) throw new Fail("SIZE", "That is more than the open size."); await call("DELETE", `/trade/positions/${p.id}`, { body: { qty: q } }); return { status: "REQUESTED" }; },
  async modify(b) { const x = {}; if (b.sl !== undefined) { if (!(num(b.sl) > 0)) throw new Fail("NEEDS_STOP", "A TradeLocker position must keep its stop loss."); x.stopLoss = num(b.sl); } if (b.tp !== undefined) x.takeProfit = b.tp === null ? null : num(b.tp); if (!Object.keys(x).length || !/^\d+$/.test(String(b.positionId))) throw new Fail("BAD_ORDER", "Nothing to change."); await call("PATCH", `/trade/positions/${b.positionId}`, { body: x }); return { status: "OK" }; },
  async cancel(b) { if (!/^\d+$/.test(String(b.orderId))) throw new Fail("BAD_ORDER", "Unknown order."); await call("DELETE", `/trade/orders/${b.orderId}`); return { status: "OK" }; },
  async result(b) { const L = (await history()).filter(o => String(o.positionId) === String(b.positionId) && verdict(o) === "FILLED"), X = L.filter(o => String(o.side).toLowerCase() !== b.side).map(o => ({ qty: num(o.filledQty) || num(o.qty), price: num(o.avgPrice), type: String(o.type).toLowerCase(), t: num(o.lastModified) || num(o.createdDate) })).filter(o => o.qty > 0 && o.price > 0); return { exits: X }; }
};

export default async function handler(request) {
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405, headers: { Allow: "POST" } });
  const pin = process.env.APEX_TRADE_PIN || "", from = request.headers.get("origin"), host = request.headers.get("x-forwarded-host") || request.headers.get("host") || new URL(request.url).host;
  if (from) { let h = ""; try { h = new URL(from).host; } catch {} if (h !== host) return reply({ ok: false, code: "ORIGIN", error: "Requests must come from your own site." }, 403); }
  if (pin.length < 12) return reply({ ok: false, code: "NOT_CONFIGURED", error: "Set APEX_TRADE_PIN in Netlify (12 or more characters)." }, 503);
  if (!timingSafeEqual(sha(request.headers.get("x-apex-pin") || ""), sha(pin))) { await wait(400); return reply({ ok: false, code: "PIN", error: "Wrong trading PIN." }, 401); }
  try { const b = await request.json().catch(() => ({})), f = Object.hasOwn(A, b.action) ? A[b.action] : null; if (!f) throw new Fail("BAD_ACTION", "Unknown action."); await session(); return reply({ ok: true, demo: true, ...(await f(b)) }); }
  catch (e) { if (!(e instanceof Fail)) console.error("tradelocker", e.message); return reply({ ok: false, code: e.code || "ERROR", error: e instanceof Fail ? e.message : "The TradeLocker connection failed.", ...(e.extra || {}) }, e.status || 500); }
}
export const _test = { reset() { S = { token: null, refresh: null, account: null, config: null, instruments: null, details: new Map() }; }, BASE };
