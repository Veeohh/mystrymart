// Email campaigns sent from info@mystrymart.com through Resend, one copy per person (never CC/BCC).
// Team (HQ login cookie):
//   POST ?a=test  {campaign, subject, to}            -> sends one test copy (not logged)
//   POST ?a=send  {campaign, subject, emails:[...]}  -> sends to everyone not yet sent and not unsubscribed
//   GET  ?a=log&campaign=...                         -> who it went to
// Public:
//   GET  ?a=unsub&t=TOKEN   -> confirm page;  POST ?a=unsub&t=TOKEN -> unsubscribes (also used by one-click List-Unsubscribe)
// Templates live at /email/<campaign>/index.html with {{unsubscribe}} where the link goes.
// Blobs (store "portal"): mail/<campaign>/<hash>, unsubtok/<token>, unsub/<hash>.
import { getStore } from "@netlify/blobs";
import { createHash, randomBytes } from "node:crypto";

const SITE = "https://mystrymart.com";
const FROM = "Mystry Mart <info@mystrymart.com>";
const env = (k) => { try { const v = globalThis.Netlify?.env?.get?.(k); if (v != null) return v; } catch {} return process.env[k] || ""; };
const store = () => getStore({ name: "portal", consistency: "strong" });
const h = (s) => createHash("sha256").update(String(s)).digest("hex").slice(0, 32);
const now = () => Date.now();
const json = (d, status = 200) => new Response(JSON.stringify(d), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
const fail = (msg, status = 400) => json({ error: msg }, status);
const getJ = async (k) => (await store().get(k, { type: "json" })) || null;
const setJ = (k, v) => store().setJSON(k, v);
const clean = (e) => String(e || "").trim().toLowerCase().slice(0, 200);
const valid = (e) => /^[^@\s]+@[^@\s]+\.[a-z]{2,}$/.test(e);
const slug = (s) => String(s || "").replace(/[^a-z0-9-]/gi, "").slice(0, 60);

async function teamOk(req) {
  const m = String(req.headers.get("cookie") || "").match(/(?:^|;\s*)mm_portal=([^;]+)/);
  if (!m) return false;
  const s = await getJ(`sess/${createHash("sha256").update(decodeURIComponent(m[1])).digest("hex")}`);
  return !!(s && s.role === "team" && s.exp > now());
}

async function template(campaign) {
  const r = await fetch(`${SITE}/email/${campaign}/index.html?v=${now()}`);
  if (!r.ok) throw new Error("Couldn’t load the email template.");
  const html = await r.text();
  if (!html.includes("{{unsubscribe}}")) throw new Error("The template is missing its unsubscribe link.");
  return html;
}
function toText(html) {
  return html.replace(/<head[\s\S]*?<\/head>/gi, "").replace(/<a [^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, "$2 ($1)")
    .replace(/<(br|\/p|\/tr|\/div)[^>]*>/gi, "\n").replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/&nbsp;/g, " ")
    .replace(/&#39;/g, "'").replace(/[ \t]+/g, " ").replace(/\n\s*\n\s*\n+/g, "\n\n").trim();
}
async function unsubLink(email, campaign) {
  const t = randomBytes(16).toString("base64url");
  await setJ(`unsubtok/${t}`, { email, campaign, at: now() });
  return `${SITE}/.netlify/functions/mailer?a=unsub&t=${t}`;
}
async function message(html, subject, email, campaign) {
  const u = await unsubLink(email, campaign);
  const body = html.split("{{unsubscribe}}").join(u);
  return {
    from: FROM, to: [email], reply_to: "info@mystrymart.com", subject, html: body, text: toText(body),
    headers: { "List-Unsubscribe": `<${u}>, <mailto:info@mystrymart.com?subject=Unsubscribe>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
  };
}
async function resend(path, payload) {
  const key = env("RESEND_API_KEY");
  if (!key) throw new Error("Email isn’t set up (missing RESEND_API_KEY).");
  const r = await fetch(`https://api.resend.com${path}`, { method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, body: JSON.stringify(payload) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.message || `Resend error ${r.status}`);
  return j;
}

async function sendTest(b) {
  const campaign = slug(b.campaign), to = clean(b.to), subject = String(b.subject || "").slice(0, 200);
  if (!campaign || !subject || !valid(to)) return fail("Need campaign, subject and a valid test address.");
  const html = await template(campaign);
  const j = await resend("/emails", await message(html, "[TEST] " + subject, to, campaign + "-test"));
  return json({ ok: true, id: j.id });
}

async function sendAll(b) {
  const campaign = slug(b.campaign), subject = String(b.subject || "").slice(0, 200);
  if (!campaign || !subject || !Array.isArray(b.emails)) return fail("Need campaign, subject and emails.");
  const list = [...new Set(b.emails.map(clean))];
  const invalid = list.filter((e) => !valid(e));
  const html = await template(campaign);
  const todo = [], skipped = { already: 0, unsubscribed: 0 };
  for (const e of list.filter(valid)) {
    if (await getJ(`unsub/${h(e)}`)) { skipped.unsubscribed++; continue; }
    if (await getJ(`mail/${campaign}/${h(e)}`)) { skipped.already++; continue; }
    todo.push(e);
  }
  let sent = 0; const errors = [];
  for (let i = 0; i < todo.length; i += 100) {
    const chunk = todo.slice(i, i + 100);
    try {
      const msgs = await Promise.all(chunk.map((e) => message(html, subject, e, campaign)));
      const j = await resend("/emails/batch", msgs);
      const ids = (j.data || []).map((x) => x.id);
      await Promise.all(chunk.map((e, k) => setJ(`mail/${campaign}/${h(e)}`, { email: e, id: ids[k] || "", at: now() })));
      sent += chunk.length;
    } catch (x) { errors.push(String(x.message || x)); break; }
  }
  return json({ ok: !errors.length, requested: list.length, sent, skipped, invalid, errors });
}

async function log(campaign) {
  const s = store(); const out = []; let cursor;
  do {
    const pg = await s.list({ prefix: `mail/${slug(campaign)}/`, ...(cursor ? { cursor } : {}) });
    out.push(...(await Promise.all(pg.blobs.map((x) => s.get(x.key, { type: "json" })))).filter(Boolean)); cursor = pg.cursor;
  } while (cursor);
  return json({ campaign, count: out.length, list: out.sort((a, b) => a.at - b.at) });
}

const page = (title, body) => new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${title}</title></head>
<body style="margin:0;background:#F6D7E5;font-family:Helvetica,Arial,sans-serif;color:#141418"><div style="max-width:460px;margin:60px auto;background:#fff;border-radius:20px;padding:34px 30px;text-align:center">
<img src="${SITE}/email/holiday-2026/logo.png" alt="Mystry Mart" width="170" style="display:block;margin:0 auto 18px;background:#141418;border-radius:14px;padding:14px 18px">${body}</div></body></html>`, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });

async function unsub(req, t) {
  const tok = /^[A-Za-z0-9_-]{10,40}$/.test(t) ? await getJ(`unsubtok/${t}`) : null;
  if (!tok) return page("Link expired", `<p style="font-size:17px;line-height:1.6">This unsubscribe link isn’t valid anymore. Email <a href="mailto:info@mystrymart.com" style="color:#E06C96">info@mystrymart.com</a> and we’ll take you off the list.</p>`);
  if (req.method === "POST") {
    await setJ(`unsub/${h(tok.email)}`, { email: tok.email, campaign: tok.campaign, at: now() });
    return page("Unsubscribed", `<p style="font-size:22px;font-weight:bold;margin:0 0 10px">You’re unsubscribed</p><p style="font-size:16px;line-height:1.6;margin:0;color:#444">You won’t get any more emails like this from us. Thanks for being part of Mystry Mart 💗</p>`);
  }
  return page("Unsubscribe", `<p style="font-size:20px;font-weight:bold;margin:0 0 10px">Unsubscribe from Mystry Mart emails?</p><p style="font-size:15px;color:#555;margin:0 0 22px">${tok.email.replace(/[<>&"]/g, "")}</p>
<form method="post"><button type="submit" style="background:#E06C96;color:#fff;border:0;font-size:16px;font-weight:bold;padding:14px 30px;border-radius:999px;cursor:pointer">Yes, unsubscribe me</button></form>`);
}

export default async (req) => {
  const url = new URL(req.url); const a = url.searchParams.get("a");
  try {
    if (a === "unsub") return await unsub(req, url.searchParams.get("t") || "");
    if (!(await teamOk(req))) return fail("Not logged in", 401);
    if (a === "log") return await log(url.searchParams.get("campaign"));
    if (req.method !== "POST" || req.headers.get("x-mm") !== "1") return fail("Bad request", 405);
    const b = await req.json().catch(() => ({}));
    if (a === "test") return await sendTest(b);
    if (a === "send") return await sendAll(b);
    return fail("Unknown action", 404);
  } catch (x) { return fail(String(x.message || x), 500); }
};
