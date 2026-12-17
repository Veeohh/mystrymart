// Holiday giveaway: $250 art supply gift card for the winner + $250 for a friend they choose.
// Public:  POST ?a=enter   (header x-mm: 1)  -> saves the entry, emails a confirm link + personal share link
//          GET  ?a=confirm&t=TOKEN           -> confirms the email; credits the friend who shared, if any
//          GET  ?a=me&c=CODE                -> entries for a share code (return visits)
// Team:    GET  ?a=list | ?a=csv,  POST ?a=pick | ?a=del   (HQ login cookie required)
// Only confirmed entries count and only confirmed entries go in the draw.
// Blobs (store "portal"): gw/<hash of normalized email>, gwref/<code>, gwtok/<token>, gwdev/<device>, gwip/<ip hash>/<hour>, gw-winner.
// No raw IP addresses are stored: only a salted hash, used to spot fake sign-ups.
import { getStore } from "@netlify/blobs";
import { createHash, randomBytes, randomInt } from "node:crypto";

const START = Date.UTC(2026, 11, 17, 5, 0, 0);   // Dec 17, 2026, 12:00am ET
const END = Date.UTC(2027, 0, 8, 4, 59, 59);     // Jan 7, 2027, 11:59:59pm ET
const MAX_REFS = 100;
const IP_PER_HOUR = 8;
const STATES = "AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY".split(" ");
const THROWAWAY = new Set(("mailinator.com 10minutemail.com 10minutemail.net guerrillamail.com guerrillamail.net guerrillamail.org sharklasers.com grr.la "
  + "tempmail.com temp-mail.org temp-mail.io tempmail.net tempmailo.com tempr.email throwawaymail.com yopmail.com yopmail.net getnada.com nada.email "
  + "dispostable.com maildrop.cc mailnesia.com trashmail.com trashmail.de mintemail.com mohmal.com emailondeck.com fakeinbox.com spamgourmet.com "
  + "mailcatch.com moakt.com burnermail.io 33mail.com inboxkitten.com mailpoof.com tmail.ws tmpmail.org tmpmail.net discard.email "
  + "spambox.us mytemp.email luxusmail.org fakemail.net emailfake.com mail.tm minuteinbox.com 1secmail.com 1secmail.org 1secmail.net "
  + "anonaddy.me cock.li dropmail.me harakirimail.com mailsac.com tempinbox.com").split(/\s+/));

const env = (k) => { try { const v = globalThis.Netlify?.env?.get?.(k); if (v != null) return v; } catch {} return process.env[k] || ""; };
const store = () => getStore({ name: "portal", consistency: "strong" });
const h = (s) => createHash("sha256").update(String(s)).digest("hex");
const shaLow = (v) => createHash("sha256").update(String(v).trim().toLowerCase()).digest("hex");
const now = () => Date.now();
const json = (d, status = 200) => new Response(JSON.stringify(d), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
const fail = (msg, status = 400) => json({ error: msg }, status);
const str = (v, n) => String(v == null ? "" : v).replace(/\s+/g, " ").trim().slice(0, n);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const cleanEmail = (e) => String(e || "").trim().toLowerCase().slice(0, 200);
const handle = (v) => str(v, 40).replace(/^@+/, "").replace(/[^A-Za-z0-9._]/g, "").slice(0, 30);
const getJ = async (k) => (await store().get(k, { type: "json" })) || null;
const setJ = (k, v) => store().setJSON(k, v);
const delK = (k) => store().delete(k);
const SITE = "https://mystrymart.com";

// ana+gift@gmail.com, a.na@gmail.com and ana@googlemail.com are all the same inbox
function canon(email) {
  let [u, d] = cleanEmail(email).split("@");
  if (!u || !d) return "";
  if (d === "googlemail.com") d = "gmail.com";
  u = u.split("+")[0];
  if (d === "gmail.com") u = u.replace(/\./g, "");
  return `${u}@${d}`;
}
const gwKey = (email) => `gw/${h(canon(email)).slice(0, 32)}`;
const nlKey = (e) => `nl/${h(cleanEmail(e)).slice(0, 32)}`;
const entries = (r) => (r.confirmed ? 1 + Math.min(MAX_REFS, r.refs || 0) : 0);
const ipHash = (req) => {
  const ip = req.headers.get("x-nf-client-connection-ip") || String(req.headers.get("x-forwarded-for") || "").split(",")[0].trim();
  return ip ? h("mm-gw:" + ip).slice(0, 20) : "";
};
const shareUrl = (code) => `${SITE}/giveaway?ref=${code}`;
const endText = "January 7 at 11:59pm ET";

async function listGw() {
  const s = store(); const out = []; let cursor;
  do {
    const pg = await s.list({ prefix: "gw/", ...(cursor ? { cursor } : {}) });
    const rows = await Promise.all(pg.blobs.map((b) => s.get(b.key, { type: "json" }).then((v) => (v ? { ...v, _key: b.key } : null))));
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
    const c = randomBytes(6).toString("base64url").replace(/[^A-Za-z0-9]/g, "").slice(0, 6).toUpperCase();
    if (c.length === 6 && !(await getJ(`gwref/${c}`))) return c;
  }
  return randomBytes(5).toString("hex").toUpperCase();
}

/* ---------- email ---------- */
async function mail(to, subject, html, text) {
  const key = env("RESEND_API_KEY");
  if (!key || !to) return false;
  try {
    const r = await fetch("https://api.resend.com/emails", {
      method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: env("MAIL_FROM") || "Mystry Mart <orders@mystrymart.com>", to: [to], subject, html, text, reply_to: env("TEAM_EMAIL") || "info@mystrymart.com" }),
    });
    if (!r.ok) console.error("giveaway mail", r.status);
    return r.ok;
  } catch (e) { console.error("giveaway mail", e); return false; }
}
const btn = (href, label, bg = "#D9F53B", fg = "#141418") =>
  `<a href="${esc(href)}" style="display:inline-block;background:${bg};color:${fg};border:3px solid #141418;border-radius:12px;padding:14px 22px;font-weight:800;font-size:17px;text-decoration:none">${esc(label)}</a>`;
const shell = (inner) => `<div style="background:#FFF8EF;padding:24px 12px"><div style="font-family:Arial,Helvetica,sans-serif;max-width:520px;margin:0 auto;background:#ffffff;border:3px solid #141418;border-radius:18px;padding:26px 22px;color:#141418">
  <div style="font-weight:800;font-size:20px;color:#BE3F6B;letter-spacing:.02em;margin-bottom:14px">MYSTRY MART</div>${inner}
  <p style="font-size:12px;color:#77727E;margin:26px 0 0;line-height:1.5">No purchase necessary. US residents 18+. Ends ${endText}. <a href="${SITE}/giveaway/rules" style="color:#77727E">Official Rules</a>. Mystry Mart · Brooklyn, New York</p></div></div>`;

async function sendConfirm(rec, tok) {
  const link = `${SITE}/giveaway?confirm=${tok}`, share = shareUrl(rec.code);
  const html = shell(`<p style="font-size:22px;font-weight:800;margin:0 0 8px">Hi ${esc(rec.first)}, one tap and you’re in! 🎁</p>
    <p style="font-size:16px;line-height:1.5;margin:0 0 18px">Confirm your email to lock in your entry for <b>$250 in art supplies for you + $250 for a friend</b>.</p>
    <p style="margin:0 0 24px">${btn(link, "Confirm my entry", "#E06C96", "#ffffff")}</p>
    <div style="background:#141418;color:#ffffff;border-radius:14px;padding:16px 18px">
      <p style="margin:0 0 6px;font-weight:800;font-size:17px;color:#D9F53B">Want better odds? Share your link.</p>
      <p style="margin:0 0 10px;font-size:15px;line-height:1.5">Every friend who enters with your link (and confirms) gives you <b>+1 entry</b>, up to 100 extra.</p>
      <p style="margin:0;font-size:15px;word-break:break-all"><a href="${esc(share)}" style="color:#D9F53B;font-weight:800">${esc(share)}</a></p>
    </div>`);
  const text = `Hi ${rec.first}, confirm your entry for $250 in art supplies for you + $250 for a friend:\n${link}\n\nWant better odds? Every friend who enters with your link and confirms gives you +1 entry:\n${share}\n\nNo purchase necessary. US residents 18+. Ends ${endText}. Official Rules: ${SITE}/giveaway/rules`;
  return mail(rec.email, "Confirm your entry 🎁 $250 for you + $250 for a friend", html, text);
}
async function sendFriendJoined(owner, friendFirst) {
  const share = shareUrl(owner.code), n = entries(owner);
  const html = shell(`<p style="font-size:22px;font-weight:800;margin:0 0 8px">${esc(friendFirst || "A friend")} just entered with your link! 🎉</p>
    <p style="font-size:16px;line-height:1.5;margin:0 0 16px">You now have <b style="font-size:20px">${n} entries</b> in the Mystry Mart holiday giveaway. Keep sharing: every friend who enters with your link adds one more.</p>
    <p style="margin:0 0 8px">${btn(share, "Open my share link")}</p>
    <p style="font-size:14px;color:#5E5A66;margin:8px 0 0;word-break:break-all">${esc(share)}</p>`);
  const text = `${friendFirst || "A friend"} just entered with your link! You now have ${n} entries. Keep sharing: ${share}`;
  return mail(owner.email, `${friendFirst || "A friend"} entered with your link: you have ${n} entries`, html, text);
}

/* ---------- Meta ---------- */
async function capiLead(rec) {
  const token = env("META_CAPI_TOKEN");
  const pixel = ((await getJ("config/pixel")) || {}).id;
  if (!token || !pixel) return false;
  const ud = { em: [shaLow(rec.email)], fn: [shaLow(rec.first)], st: [shaLow(rec.state)], country: [shaLow("us")] };
  if (rec.last) ud.ln = [shaLow(rec.last)];
  if (rec.fbp) ud.fbp = rec.fbp; if (rec.fbc) ud.fbc = rec.fbc; if (rec.ua) ud.client_user_agent = rec.ua;
  const r = await fetch(`https://graph.facebook.com/v21.0/${pixel}/events?access_token=${encodeURIComponent(token)}`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ data: [{ event_name: "Lead", event_time: Math.floor(now() / 1000), event_id: rec.eid || `gw_${rec.code}`, action_source: "website", event_source_url: `${SITE}/giveaway`, user_data: ud, custom_data: { content_name: "holiday giveaway", content_category: "giveaway" } }] }),
  });
  if (!r.ok) console.error("giveaway capi", r.status);
  return r.ok;
}

/* ---------- public ---------- */
async function enter(req, b) {
  if (b["bot-field"]) return json({ ok: true, code: "", entries: 0, pending: true });
  if (now() < START) return fail("The giveaway hasn’t started yet.");
  if (now() > END) return fail("This giveaway has ended. Thank you for your interest!");
  const email = cleanEmail(b.email);
  const first = str(b.first, 60), last = str(b.last, 60), state = str(b.state, 2).toUpperCase();
  if (!first) return fail("Please add your first name.");
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]{2,}$/.test(email)) return fail("Please enter a valid email address.");
  if (THROWAWAY.has(email.split("@")[1])) return fail("Please use your everyday email. Temporary inboxes can’t enter.");
  if (!STATES.includes(state)) return fail("Pick the US state you live in.");
  if (b.age !== true) return fail("You need to be 18 or older and live in the US to enter.");
  if (b.rules !== true) return fail("Please tick the box to agree to the Official Rules.");

  const key = gwKey(email);
  const old = await getJ(key);
  if (old) {
    if (!old.confirmed && (!old.sentAt || now() - old.sentAt > 10 * 60e3)) { const tok = old.tok || randomBytes(18).toString("base64url"); if (!old.tok) { old.tok = tok; await setJ(`gwtok/${tok}`, { key }); } old.sentAt = now(); await setJ(key, old); await sendConfirm(old, tok); }
    return json({ ok: true, again: true, code: old.code, entries: entries(old), confirmed: !!old.confirmed, first: old.first });
  }

  const ip = ipHash(req);
  if (ip) {
    const hk = `gwip/${ip}/${Math.floor(now() / 36e5)}`;
    const c = (await getJ(hk)) || { n: 0 };
    if (c.n >= IP_PER_HOUR) return fail("Lots of entries are coming from this network right now. Please try again in an hour.", 429);
    c.n++; await setJ(hk, c);
  }
  const dev = str(b.dev, 40).replace(/[^A-Za-z0-9_-]/g, "");
  const flags = [];
  if (dev) {
    const seen = await getJ(`gwdev/${dev}`);
    if (seen && seen.key !== key) flags.push("Same phone or browser as another entry");
  }

  const code = await newCode(), tok = randomBytes(18).toString("base64url");
  const rec = {
    email, first, last, state, ig: handle(b.ig), friend: handle(b.friend), code, refs: 0, at: now(),
    confirmed: false, tok, ip, dev, flags, gpc: b.gpc === true,
    eid: String(b.eid || "").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 60), fbp: str(b.fbp, 200), fbc: str(b.fbc, 300), ua: str(req.headers.get("user-agent"), 400),
  };
  const ref = str(b.ref, 12).toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (ref) {
    const link = await getJ(`gwref/${ref}`);
    if (link && link.key !== key) {
      rec.refBy = ref;
      const owner = await getJ(link.key);
      if (owner && ip && owner.ip === ip) rec.flags.push("Entered from the same network as the friend who shared");
    }
  }
  await setJ(key, rec);
  await setJ(`gwref/${code}`, { key });
  await setJ(`gwtok/${tok}`, { key });
  if (dev && !(await getJ(`gwdev/${dev}`))) await setJ(`gwdev/${dev}`, { key });
  const sent = await sendConfirm(rec, tok);
  rec.sentAt = now(); rec.emailed = sent; await setJ(key, rec);
  return json({ ok: true, code, entries: 0, confirmed: false, emailed: sent, first });
}

async function confirm(url) {
  const t = str(url.searchParams.get("t"), 60).replace(/[^A-Za-z0-9_-]/g, "");
  const link = t && (await getJ(`gwtok/${t}`));
  const rec = link && (await getJ(link.key));
  if (!rec) return fail("This confirm link isn’t valid. Try entering again with the same email.", 404);
  if (!rec.confirmed) {
    if (now() > END + 2 * 36e5) return fail("This giveaway has ended, so entries can’t be confirmed anymore.");
    rec.confirmed = true; rec.confirmedAt = now();
    if (!rec.gpc) { try { rec.meta = await capiLead(rec); } catch (e) { console.error("capi", e); } }
    await setJ(link.key, rec);
    // newsletter list
    try {
      const nk = nlKey(rec.email), nl = await getJ(nk), ints = ["New drops and locations"];
      await setJ(nk, nl ? { ...nl, first: nl.first || rec.first, interests: [...new Set([...(nl.interests || []), ...ints])], giveaway: true, last: now(), ...(rec.meta ? { ads: true, meta: true } : {}) }
        : { email: rec.email, first: rec.first, city: "", role: "", interests: ints, at: now(), src: "giveaway", giveaway: true, ...(rec.meta ? { ads: true, meta: true } : {}) });
    } catch (e) { console.error("giveaway nl", e); }
    // credit the friend who shared
    if (rec.refBy) {
      const ol = await getJ(`gwref/${rec.refBy}`);
      const owner = ol && (await getJ(ol.key));
      if (owner && ol.key !== link.key) {
        owner.refs = (owner.refs || 0) + 1;
        const recent = (owner.refTimes || []).filter((x) => now() - x < 10 * 60e3);
        owner.refTimes = [...recent, now()].slice(-20);
        if (rec.ip && owner.refIps) { const sameIp = owner.refIps.filter((x) => x === rec.ip).length; if (sameIp >= 2 && !(owner.flags || []).includes("Several friends entered from the same network")) owner.flags = [...(owner.flags || []), "Several friends entered from the same network"]; }
        owner.refIps = [...(owner.refIps || []), rec.ip || ""].slice(-200);
        if (owner.refTimes.length >= 5 && !(owner.flags || []).includes("5+ friends confirmed within 10 minutes")) owner.flags = [...(owner.flags || []), "5+ friends confirmed within 10 minutes"];
        if (owner.confirmed && (!owner.notifiedAt || now() - owner.notifiedAt > 20 * 36e5)) { owner.notifiedAt = now(); await setJ(ol.key, owner); await sendFriendJoined(owner, rec.first); }
        else await setJ(ol.key, owner);
      }
    }
  }
  return json({ ok: true, code: rec.code, entries: entries(rec), first: rec.first, confirmed: true });
}

/* ---------- team ---------- */
const pub = (r) => ({ first: r.first, last: r.last, email: r.email, state: r.state, ig: r.ig, friend: r.friend, refs: r.refs || 0, entries: entries(r), at: r.at, confirmed: !!r.confirmed, refBy: r.refBy || "", meta: !!r.meta, flags: r.flags || [] });
async function teamList() {
  const all = (await listGw()).sort((a, b) => (b.at || 0) - (a.at || 0));
  const ok = all.filter((r) => r.confirmed);
  return json({
    start: START, end: END, total: all.length, confirmed: ok.length, entries: ok.reduce((s, r) => s + entries(r), 0),
    fromShares: ok.filter((r) => r.refBy).length, meta: ok.filter((r) => r.meta).length, flagged: all.filter((r) => (r.flags || []).length).length,
    top: ok.filter((r) => r.refs).sort((a, b) => b.refs - a.refs).slice(0, 10).map(pub),
    list: all.map(pub), winner: await getJ("gw-winner"),
  });
}
async function teamPick(b) {
  const old = await getJ("gw-winner");
  if (old && b.redraw !== true) return json({ winner: old, already: true });
  const skip = new Set((old && old.skipped) || []);
  if (old && b.redraw === true) skip.add(old.email);
  const pool = (await listGw()).filter((r) => r.confirmed && !skip.has(r.email) && !(b.skipFlagged && (r.flags || []).length));
  if (!pool.length) return fail("No confirmed entries to pick from yet.");
  const total = pool.reduce((s, r) => s + entries(r), 0);
  let n = randomInt(total), w = pool[0];
  for (const r of pool) { n -= entries(r); if (n < 0) { w = r; break; } }
  const win = { ...pub(w), poolEntries: total, people: pool.length, pickedAt: now(), skipped: [...skip] };
  await setJ("gw-winner", win);
  return json({ winner: win });
}
async function teamCsv() {
  const all = (await listGw()).sort((a, b) => (a.at || 0) - (b.at || 0));
  const q = (v) => `"${String(v == null ? "" : v).replace(/"/g, '""')}"`;
  const rows = [["Entered (ET)", "Confirmed", "First name", "Last name", "Email", "State", "Instagram", "Friend's Instagram", "Friends who entered", "Entries", "Came from share code", "Sent to Meta", "Flags"]]
    .concat(all.map((r) => [new Date(r.at).toLocaleString("en-US", { timeZone: "America/New_York" }), r.confirmed ? "yes" : "no", r.first, r.last, r.email, r.state, r.ig ? "@" + r.ig : "", r.friend ? "@" + r.friend : "", r.refs || 0, entries(r), r.refBy || "", r.meta ? "yes" : "no", (r.flags || []).join("; ")]));
  return new Response("\ufeff" + rows.map((r) => r.map(q).join(",")).join("\r\n"), { headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="Mystry-Mart-giveaway-entries.csv"`, "Cache-Control": "no-store" } });
}
async function teamDel(b) {
  const k = gwKey(b.email), r = await getJ(k);
  if (!r) return fail("Entry not found.", 404);
  await delK(k);
  if (r.code) await delK(`gwref/${r.code}`);
  if (r.tok) await delK(`gwtok/${r.tok}`);
  if (r.confirmed && r.refBy) { const ol = await getJ(`gwref/${r.refBy}`); const owner = ol && (await getJ(ol.key)); if (owner && owner.refs) { owner.refs--; await setJ(ol.key, owner); } }
  return teamList();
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
    if (a === "confirm") return await confirm(url);
    if (a === "me") {
      const c = str(url.searchParams.get("c"), 12).toUpperCase().replace(/[^A-Z0-9]/g, "");
      const link = c && (await getJ(`gwref/${c}`)); const r = link && (await getJ(link.key));
      return r ? json({ code: r.code, entries: entries(r), confirmed: !!r.confirmed, first: r.first, end: END }) : fail("Not found", 404);
    }
    if (["list", "csv", "pick", "del"].includes(a)) {
      if (!(await teamOk(req))) return fail("Not logged in", 401);
      if (a === "list") return await teamList();
      if (a === "csv") return await teamCsv();
      if (req.method !== "POST") return fail("Not allowed", 405);
      if (a === "pick") return await teamPick(b);
      if (a === "del") return await teamDel(b);
    }
    return fail("Unknown action", 404);
  } catch (e) {
    console.error("giveaway", e);
    return fail("Something went wrong. Please try again.", 500);
  }
};
