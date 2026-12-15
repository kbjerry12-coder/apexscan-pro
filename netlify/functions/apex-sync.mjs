// APEXSCAN PRO · laptop ↔ phone session sync (Netlify Function, v2 runtime).
// Stores ONE shared session state (written by the laptop/leader) and a small command queue (written by the
// phone/follower) in Supabase. The Supabase service-role key stays on the server; browsers only ever hold a
// random session token, which is stored here as a SHA-256 hash.
//
// Environment variables (Netlify → Site configuration → Environment variables):
//   SUPABASE_URL                 e.g. https://abcdefgh.supabase.co
//   SUPABASE_SERVICE_ROLE_KEY    service-role key (server only — never put it in index.html)
//
// Endpoints (all JSON):
//   POST {action:"create"}                                   → {id, token}
//   POST {action:"push", id, token, state, ack}              → {ok, rev, cmds:[{seq, cmd}]}   (leader)
//   POST {action:"cmd",  id, token, cmd:{type,...}}          → {ok, seq}                       (follower)
//   GET  ?id=…&since=<rev>   header x-apex-token: <token>    → {rev, state, updated_at} | 304  (follower)
import { createHash, randomBytes } from "node:crypto";

const URL_ = process.env.SUPABASE_URL;
const KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const MAX_BODY = 96 * 1024;
const CMD_TYPES = new Set(["scan", "mode", "confirm", "skip", "stop", "pair"]);
const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
const sha = s => createHash("sha256").update(String(s)).digest("hex");

async function sb(path, init = {}) {
  const res = await fetch(`${URL_}/rest/v1/${path}`, {
    ...init,
    headers: { apikey: KEY, Authorization: `Bearer ${KEY}`, "Content-Type": "application/json", ...(init.headers || {}) }
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Supabase ${res.status}: ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : null;
}
async function session(id, token) {
  if (!/^[A-Z0-9]{6,12}$/.test(String(id || "")) || !token) return null;
  const rows = await sb(`apex_sync_sessions?id=eq.${id}&select=id,token_hash,rev,state,updated_at`);
  const s = rows && rows[0];
  return s && s.token_hash === sha(token) ? s : null;
}

export default async (req) => {
  if (!URL_ || !KEY) return json({ error: "Sync is not configured: set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in Netlify." }, 500);
  try {
    if (req.method === "GET") {
      const u = new URL(req.url), id = u.searchParams.get("id"), since = Number(u.searchParams.get("since") || 0);
      const s = await session(id, req.headers.get("x-apex-token"));
      if (!s) return json({ error: "unknown session or wrong token" }, 403);
      if (since && s.rev === since) return new Response(null, { status: 304, headers: { "Cache-Control": "no-store" } });
      return json({ rev: s.rev, state: s.state, updated_at: s.updated_at });
    }
    if (req.method !== "POST") return json({ error: "method not allowed" }, 405);
    const raw = await req.text();
    if (raw.length > MAX_BODY) return json({ error: "payload too large" }, 413);
    let body; try { body = JSON.parse(raw); } catch { return json({ error: "invalid JSON" }, 400); }

    if (body.action === "create") {
      const id = randomBytes(6).toString("base64").replace(/[^A-Za-z0-9]/g, "").toUpperCase().slice(0, 6).padEnd(6, "X");
      const token = randomBytes(18).toString("base64url");
      await sb("apex_sync_sessions", { method: "POST", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ id, token_hash: sha(token), state: {}, rev: 0 }) });
      // housekeeping: sessions idle for 7 days are removed (their commands cascade)
      sb(`apex_sync_sessions?updated_at=lt.${new Date(Date.now() - 7 * 864e5).toISOString()}`, { method: "DELETE" }).catch(() => {});
      return json({ id, token });
    }

    const s = await session(body.id, body.token);
    if (!s) return json({ error: "unknown session or wrong token" }, 403);

    if (body.action === "push") {
      const rev = (s.rev || 0) + 1;
      await sb(`apex_sync_sessions?id=eq.${s.id}`, { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ state: body.state || {}, rev, updated_at: new Date().toISOString() }) });
      const ack = Number(body.ack || 0);
      if (ack > 0) await sb(`apex_sync_cmds?session_id=eq.${s.id}&seq=lte.${ack}`, { method: "DELETE" });
      const cmds = await sb(`apex_sync_cmds?session_id=eq.${s.id}&seq=gt.${ack}&order=seq.asc&limit=20&select=seq,cmd`);
      return json({ ok: true, rev, cmds: cmds || [] });
    }
    if (body.action === "cmd") {
      const cmd = body.cmd || {};
      if (!CMD_TYPES.has(cmd.type)) return json({ error: "unsupported command" }, 400);
      if (cmd.type === "mode" && cmd.mode === "auto") return json({ error: "AUTO can only be enabled on the leader device" }, 400);
      const row = await sb("apex_sync_cmds", { method: "POST", headers: { Prefer: "return=representation" }, body: JSON.stringify({ session_id: s.id, cmd }) });
      return json({ ok: true, seq: row && row[0] ? row[0].seq : null });
    }
    return json({ error: "unknown action" }, 400);
  } catch (e) {
    return json({ error: e.message || String(e) }, 502);
  }
};
