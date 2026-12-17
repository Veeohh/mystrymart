// Holiday giveaway: $250 art supply gift card for the winner + $250 for a friend.
// Public:  POST ?a=enter   (header x-mm: 1)  -> enters once per email, returns a personal share code
//          GET  ?a=me&c=CODE                -> entries for a share code (shown again on return visits)
// Team:    GET  ?a=list | ?a=csv,  POST ?a=pick | ?a=del   (HQ login cookie required)
// Entries live in Netlify Blobs (store "portal"): gw/<hash of email>, gwref/<code>, gw-winner.
// Each entry is also added to the newsletter list (nl/...), so it shows in HQ > Site stats.
// For visitors who pressed OK on the cookie notice, a Meta "Lead" is sent through the Conversions API.
import { getStore } from "@netlify/blobs";
import { createHash, randomBytes, randomInt } from "node:crypto";

const START = Date.UTC(2026, 11, 17, 5, 0, 0);   // Dec 17, 2026, 12:00am ET
const END = Date.UTC(2027, 0, 1, 4, 59, 59);     // Dec 31, 2026, 11:59:59pm ET
const MAX_REFS = 100;
const STATES = "AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY".split(" ");

const env = (k) => { try { const v = globalThis.Netlify?.env?.get?.(k); if (v != null) return v; } catch {} return process.env[k] || ""; };
const store = () => getStore({ name: "portal", consistency: "strong" });
const h = (s) => createHash("sha256").update(String(s)).digest("hex");
const shaLow = (v) => createHash("sha256").update(String(v).trim().toLowerCase()).digest("hex");
const now = () => Date.now();
const json = (d, status = 200, headers = {}) => new Response(JSON.stringify(d), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers } });
const fail = (msg, status = 400) => json({ error: msg }, status);
const str = (v, n) => String(v == null ? "" : v).replace(/\s+/g, " ").trim().slice(0, n);
const cleanEmail = (e) => String(e || "").trim().toLowerCase().slice(0, 200);
const handle = (v) => str(v, 40).replace(/^@+/, "").replace(/[^A-Za-z0-9._]/g, "").slice(0, 30);
const getJ = async (k) => (await store().get(k, { type: "json" })) || null;
const setJ = (k, v) => store().setJSON(k, v);
const gwKey = (e) => `gw/${h(cleanEmail(e)).slice(0, 32)}`;
const nlKey = (e) => `nl/${h(cleanEmail(e)).slice(0, 32)}`;
const entries = (r) => 1 + Math.min(MAX_REFS, r.refs || 0);

async function listGw() {
  const s = store(); const out = []; let cursor;
  do {
    const pg = await s.list({ prefix: "gw/", ...(cursor ? { cursor } : {}) });
    const rows = await Promise.all(pg.blobs.map((b) => s.get(b.key, { type: "json" })));
    out.push(...rows.filter(Boolean)); cursor = pg.cursor;
  } while (cursor);
  return out;
}

async function teamOk(req) {
  const m = String(req.headers.get("cookie") || "").match(/(?:^|;\s*)mm_portal=([^;]+)/);
  if (!m) return false;
  const s = await getJ(`sess/${h(decodeURIComponent(m[1]))}`);
  return !!(s && s.role === "team" && s.exp > now());
}

async function newCode() {
  for (let i = 0; i < 8; i++) {
    const c = randomBytes(5).toString("base64url").replace(/[^A-Za-z0-9]/g, "").slice(0, 6).toUpperCase();
    if (c.length === 6 && !(await getJ(`gwref/${c}`))) return c;
  }
  return randomBytes(6).toString("hex").toUpperCase();
}

async function capiLead(req, b, rec) {
  const token = env("META_CAPI_TOKEN");
  const pixel = ((await getJ("config/pixel")) || {}).id;
  if (!token || !pixel) return false;
  const ud = { em: [shaLow(rec.email)], fn: [shaLow(rec.first)], st: [shaLow(rec.state)], country: [shaLow("us")] };
  if (rec.last) ud.ln = [shaLow(rec.last)];
  const fbp = str(b.fbp, 200), fbc = str(b.fbc, 300);
  if (fbp) ud.fbp = fbp; if (fbc) ud.fbc = fbc;
  const ua = req.headers.get("user-agent"); if (ua) ud.client_user_agent = ua.slice(0, 400);
  const ip = req.headers.get("x-nf-client-connection-ip") || String(req.headers.get("x-forwarded-for") || "").split(",")[0].trim();
  if (ip) ud.client_ip_address = ip;
  const eid = String(b.eid || "").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 60) || `gw_${now()}`;
  const r = await fetch(`https://graph.facebook.com/v21.0/${pixel}/events?access_token=${encodeURIComponent(token)}`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ data: [{ event_name: "Lead", event_time: Math.floor(now() / 1000), event_id: eid, action_source: "website", event_source_url: "https://mystrymart.com/giveaway", user_data: ud, custom_data: { content_name: "holiday giveaway", content_category: "giveaway" } }] }),
  });
  if (!r.ok) { console.error("giveaway capi", r.status); return false; }
  return true;
}

async function enter(req, b) {
  if (b["bot-field"]) return json({ ok: true, code: "", entries: 1 });
  if (now() < START) return fail("The giveaway hasn’t started yet.");
  if (now() > END) return fail("This giveaway has ended. Thank you for your interest!");
  const email = cleanEmail(b.email);
  const first = str(b.first, 60), last = str(b.last, 60), state = str(b.state, 2).toUpperCase();
  if (!first) return fail("Please add your first name.");
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]{2,}$/.test(email)) return fail("Please enter a valid email address.");
  if (!STATES.includes(state)) return fail("Pick the US state you live in.");
  if (b.age !== true) return fail("You need to be 18 or older to enter.");
  if (b.rules !== true) return fail("Please agree to the Official Rules to enter.");
  const key = gwKey(email);
  const old = await getJ(key);
  if (old) return json({ ok: true, again: true, code: old.code, entries: entries(old), first: old.first });
  const code = await newCode();
  const rec = { email, first, last, state, ig: handle(b.ig), friend: handle(b.friend), code, refs: 0, at: now(), ads: b.ads === true };
  const ref = str(b.ref, 12).toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (ref) {
    const link = await getJ(`gwref/${ref}`);
    if (link && link.key !== key) {
      const owner = await getJ(link.key);
      if (owner && owner.email !== email) { owner.refs = (owner.refs || 0) + 1; owner.lastRef = now(); await setJ(link.key, owner); rec.refBy = ref; }
    }
  }
  if (rec.ads) { try { rec.meta = await capiLead(req, b, rec); } catch (e) { console.error("giveaway capi", e); } }
  await setJ(key, rec);
  await setJ(`gwref/${code}`, { key });
  // add to the newsletter list (entry form says entrants get Mystry Mart emails)
  try {
    const nk = nlKey(email), nl = await getJ(nk);
    const ints = ["New drops and locations"];
    await setJ(nk, nl ? { ...nl, first: nl.first || first, interests: [...new Set([...(nl.interests || []), ...ints])], giveaway: true, last: now(), ...(rec.meta ? { ads: true, meta: true } : {}) }
                      : { email, first, city: "", role: "", interests: ints, at: now(), src: "giveaway", giveaway: true, ...(rec.ads ? { ads: true } : {}), ...(rec.meta ? { meta: true } : {}) });
  } catch (e) { console.error("giveaway nl", e); }
  return json({ ok: true, code, entries: 1, first });
}

async function teamList() {
  const all = (await listGw()).sort((a, b) => (b.at || 0) - (a.at || 0));
  const winner = await getJ("gw-winner");
  return json({
    start: START, end: END, total: all.length, entries: all.reduce((s, r) => s + entries(r), 0),
    fromShares: all.filter((r) => r.refBy).length, meta: all.filter((r) => r.meta).length,
    top: all.filter((r) => r.refs).sort((a, b) => b.refs - a.refs).slice(0, 10).map((r) => ({ first: r.first, last: r.last, email: r.email, ig: r.ig, refs: r.refs })),
    list: all.map((r) => ({ first: r.first, last: r.last, email: r.email, state: r.state, ig: r.ig, friend: r.friend, refs: r.refs || 0, entries: entries(r), at: r.at, refBy: r.refBy || "", meta: !!r.meta })),
    winner,
  });
}

async function teamPick(b) {
  const old = await getJ("gw-winner");
  if (old && b.redraw !== true) return json({ winner: old, already: true });
  const all = await listGw();
  const skip = new Set((old && old.skipped) || []);
  if (old && b.redraw === true) skip.add(old.email);
  const pool = all.filter((r) => !skip.has(r.email));
  if (!pool.length) return fail("No entries to pick from yet.");
  const total = pool.reduce((s, r) => s + entries(r), 0);
  let n = randomInt(total), w = pool[0];
  for (const r of pool) { n -= entries(r); if (n < 0) { w = r; break; } }
  const win = { email: w.email, first: w.first, last: w.last, state: w.state, ig: w.ig, friend: w.friend, entries: entries(w), poolEntries: total, people: pool.length, at: now(), skipped: [...skip] };
  await setJ("gw-winner", win);
  return json({ winner: win });
}

async function teamCsv() {
  const all = (await listGw()).sort((a, b) => (a.at || 0) - (b.at || 0));
  const q = (v) => `"${String(v == null ? "" : v).replace(/"/g, '""')}"`;
  const rows = [["Entered (ET)", "First name", "Last name", "Email", "State", "Instagram", "Friend's Instagram", "Friends who entered", "Entries", "Came from share code", "Sent to Meta"]]
    .concat(all.map((r) => [new Date(r.at).toLocaleString("en-US", { timeZone: "America/New_York" }), r.first, r.last, r.email, r.state, r.ig ? "@" + r.ig : "", r.friend ? "@" + r.friend : "", r.refs || 0, entries(r), r.refBy || "", r.meta ? "yes" : "no"]));
  return new Response(rows.map((r) => r.map(q).join(",")).join("\r\n"), { headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="Mystry-Mart-giveaway-entries.csv"`, "Cache-Control": "no-store" } });
}

export default async (req) => {
  const url = new URL(req.url);
  const a = url.searchParams.get("a") || "";
  let b = {};
  if (req.method === "POST") {
    if (req.headers.get("x-mm") !== "1") return fail("Bad request", 400);
    try { b = await req.json(); } catch { b = {}; }
  }
  try {
    if (a === "enter" && req.method === "POST") return await enter(req, b);
    if (a === "me") {
      const c = str(url.searchParams.get("c"), 12).toUpperCase().replace(/[^A-Z0-9]/g, "");
      const link = c && (await getJ(`gwref/${c}`)); const r = link && (await getJ(link.key));
      return r ? json({ code: r.code, entries: entries(r), first: r.first, end: END }) : fail("Not found", 404);
    }
    if (a === "list" || a === "csv" || a === "pick" || a === "del") {
      if (!(await teamOk(req))) return fail("Not logged in", 401);
      if (a === "list") return await teamList();
      if (a === "csv") return await teamCsv();
      if (a === "pick" && req.method === "POST") return await teamPick(b);
      if (a === "del" && req.method === "POST") {
        const k = gwKey(b.email), r = await getJ(k);
        if (!r) return fail("Entry not found.", 404);
        await store().delete(k); if (r.code) await store().delete(`gwref/${r.code}`);
        return await teamList();
      }
    }
    return fail("Unknown action", 404);
  } catch (e) {
    console.error("giveaway", e);
    return fail("Something went wrong. Please try again.", 500);
  }
};
