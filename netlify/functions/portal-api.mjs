// Mystry Mart artist portal + team HQ backend.
// One function, called as /.netlify/functions/portal-api?a=<action>
// Data lives in Netlify Blobs (store "portal"). Emails go out through Resend.
//
// Environment variables (Netlify > Site configuration > Environment variables):
//   RESEND_API_KEY   API key from resend.com (required to send any email, including login links)
//   ADMIN_EMAILS     comma-separated team emails allowed into /hq, e.g. "info@mystrymart.com,you@gmail.com"
//   MAIL_FROM        optional, default "Mystry Mart <orders@mystrymart.com>" (domain must be verified in Resend)
//   TEAM_EMAIL       optional, where "tracking received" alerts go, default info@mystrymart.com
//   DEV_SHOW_LINKS   optional, set to 1 ONLY while testing without Resend: login links are shown on screen
//   INBOUND_DOMAIN   optional, domain that receives email through Resend (e.g. "in.mystrymart.com"). When set, each
//                    order gets its own reply address (t-<code>@INBOUND_DOMAIN) and replies/label emails add tracking.
//   RESEND_WEBHOOK_SECRET  signing secret ("whsec_...") of the Resend webhook that posts email.received to ?a=inbound
import { getStore } from "@netlify/blobs";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

const QTY = 50;
const LOGIN_MIN = 15;
const SESSION_DAYS = 30;
const COOKIE = "mm_portal";

const env = (k) => {
  try { const v = globalThis.Netlify?.env?.get?.(k); if (v != null) return v; } catch {}
  return process.env[k] || "";
};
const store = () => getStore({ name: "portal", consistency: "strong" });
const views = () => getStore({ name: "site-views", consistency: "strong" });
const h = (s) => createHash("sha256").update(String(s)).digest("hex");
const tok = () => randomBytes(32).toString("base64url");
const now = () => Date.now();
const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers } });
const fail = (msg, status = 400) => json({ error: msg }, status);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const cleanEmail = (e) => String(e || "").trim().toLowerCase().slice(0, 200);
const site = () => (env("SITE_URL") || env("URL") || "https://mystrymart.com").replace(/\/+$/, "");
const admins = () => env("ADMIN_EMAILS").split(",").map(cleanEmail).filter(Boolean);
const safeId = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60);

async function getJ(key) { return (await store().get(key, { type: "json" })) || null; }
async function setJ(key, v) { await store().setJSON(key, v); }
async function del(key) { await store().delete(key); }
async function listJ(prefix) {
  const s = store();
  const { blobs } = await s.list({ prefix });
  const out = await Promise.all(blobs.map((b) => s.get(b.key, { type: "json" }).then((v) => (v ? { ...v, _key: b.key } : null))));
  return out.filter(Boolean);
}
const artists = () => listJ("artist/");
const orders = () => listJ("order/");

/* ---------------- email ---------------- */
async function sendMail(to, subject, lines, button, opts = {}) {
  const key = env("RESEND_API_KEY");
  if (!key || !to) return false;
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;max-width:520px;margin:0 auto;padding:24px;color:#141418">
    <div style="font-weight:800;font-size:20px;color:#BE3F6B;margin-bottom:16px">MYSTRY MART</div>
    ${lines.map((l) => `<p style="font-size:16px;line-height:1.5;margin:0 0 14px">${esc(l)}</p>`).join("")}
    ${button ? `<p style="margin:22px 0"><a href="${esc(button.href)}" style="background:#D9F53B;color:#141418;border:3px solid #141418;border-radius:10px;padding:12px 20px;font-weight:800;text-decoration:none;display:inline-block">${esc(button.label)}</a></p>` : ""}
    ${opts.extraHtml || ""}
    <p style="font-size:12px;color:#77727E;margin-top:28px">Mystry Mart · mystrymart.com · ${esc(opts.footer || "Questions? Reply to this email.")}</p></div>`;
  const text = lines.join("\n\n") + (button ? `\n\n${button.label}: ${button.href}` : "") + (opts.extraText ? "\n\n" + opts.extraText : "");
  try {
    const r = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: env("MAIL_FROM") || "Mystry Mart <orders@mystrymart.com>", to: [to], subject, html, text, reply_to: opts.replyTo || env("TEAM_EMAIL") || "info@mystrymart.com", ...(opts.attachments ? { attachments: opts.attachments } : {}) }),
    });
    return r.ok;
  } catch { return false; }
}

const TEAM_KINDS = ["tracking", "declined", "work"];
async function addAlert(a, kind, order, extra = {}) {
  if (kind === "declined" || kind === "work" || kind === "work-ok" || kind === "work-no") return addAlert2(a, kind, order, extra);
  const subj = kind === "order" ? `New Mystry Mart order: ${QTY} pieces` : kind === "received" ? "Your pieces arrived" : "Tracking number received";
  const via = order?.via ? ` (${order.via})` : "";
  const body =
    kind === "order"
      ? `We placed an order for ${QTY} pieces${order.lines?.length ? ` (${order.lines.map((l) => l.qty).join(" + ")})` : ", your choice of pieces"}. Please ship within 14 days and send us your tracking number.`
      : kind === "received"
      ? `We received your ${QTY} pieces. Thank you! They will go into the machine soon.`
      : `${a.name} sent tracking for their ${QTY}-piece order: ${order.carrier} ${order.tracking}${via}.`;
  let emailed = false;
  if (kind === "tracking") {
    emailed = await sendMail(env("TEAM_EMAIL") || "info@mystrymart.com", `Tracking from ${a.name}`, [body], { label: "Open HQ", href: site() + "/hq/" });
  } else {
    if (kind === "order" && order.tk) {
      const addr = inboxFor(order);
      const how = addr
        ? [`Three easy ways to send your tracking number, no login needed:`,
           `1. Reply to this email with the tracking number.`,
           `2. When you buy your label on Pirate Ship (or any label site), put ${addr} as the recipient's email. Your tracking gets to us automatically.`,
           `3. Tap the button below and paste it in.`,
           `Can't fill this request? Tap the button below and choose "Can't send this." It won't affect future requests.`]
        : [`When it ships, tap the button below and paste in your tracking number. No login needed.`,
           `Can't fill this request? Tap the button below and choose "Can't send this." It won't affect future requests.`];
      emailed = await sendMail(a.email, subj, [`Hi ${String(a.name).split(" ")[0]},`, body, ...how],
        { label: "Add tracking number", href: `${site()}/portal/?track=${order.tk}` },
        { replyTo: addr || undefined, footer: addr ? "Replies to this email go to this order. Questions? Write to info@mystrymart.com." : undefined,
          extraHtml: (addr ? `<div style="background:#FFF6D6;border:3px solid #141418;border-radius:12px;padding:14px 16px;margin:0 0 18px">
              <div style="font-size:13px;font-weight:800;text-transform:uppercase;letter-spacing:.04em;margin-bottom:6px">Buying your label on Pirate Ship (or any label site)?</div>
              <div style="font-size:14px;margin-bottom:8px">Copy this into the <b>recipient's email</b> field. Your tracking number comes to us automatically.</div>
              <div style="font-family:Menlo,Consolas,monospace;font-size:16px;font-weight:700;background:#fff;border:2px dashed #141418;border-radius:8px;padding:8px 10px;word-break:break-all">${esc(addr)}</div>
            </div>` : "") +
            `<p style="font-size:14px;color:#77727E;margin:0">You can also see all your orders and earnings in your <a href="${esc(site() + "/portal/")}" style="color:#BE3F6B">artist portal</a>.</p>`,
          extraText: (addr ? `Pirate Ship / label sites, recipient's email: ${addr}\n\n` : "") + `Your artist portal: ${site()}/portal/` });
    } else {
      emailed = await sendMail(a.email, subj, [`Hi ${String(a.name).split(" ")[0]},`, body], { label: "Open your artist portal", href: site() + "/portal/" });
    }
  }
  const id = `${now().toString(36)}${randomBytes(3).toString("hex")}`;
  const al = { id, artist: a.id, artistName: a.name, email: kind === "tracking" ? "team" : a.email, kind, subj, body, t: now(), emailed, forTeam: kind === "tracking", order: order?.id || null };
  await setJ(`alert/${id}`, al);
  return al;
}

// Team alerts for declines / new work, and artist alerts for work decisions.
async function addAlert2(a, kind, order, extra) {
  const first = String(a.name || "").split(" ")[0] || "there";
  let subj, body, to, emailed = false;
  const forTeam = TEAM_KINDS.includes(kind);
  if (kind === "declined") {
    subj = `${a.name} can't send their order`;
    body = `${a.name} can't fill the ${order.qty || QTY}-piece request from ${new Date(order.placed).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "America/New_York" })}${extra.reason ? `. Their note: "${extra.reason}"` : "."} You can order from another artist.`;
    emailed = await sendMail(env("TEAM_EMAIL") || "info@mystrymart.com", subj, [body], { label: "Open HQ", href: site() + "/hq/" }, { replyTo: a.email || undefined });
  } else if (kind === "work") {
    subj = `New work from ${a.name}: ${extra.title}`;
    body = `${a.name} submitted "${extra.title}" (${extra.kind}, ${extra.size}, $${extra.price}) for approval.`;
    emailed = !!extra.emailed;
  } else {
    const ok = kind === "work-ok";
    subj = ok ? `Approved: ${extra.title}` : `Update on "${extra.title}"`;
    body = ok
      ? `Good news! "${extra.title}" is approved for Mystry Mart's machines. Please don't ship it yet: we'll include it in a future request, and you'll get an email when we do.`
      : `Thanks for sending "${extra.title}". It isn't a fit for our machines right now, so please don't ship it.${extra.note ? "" : " You're welcome to submit other work anytime."}`;
    const lines = [`Hi ${first},`, body];
    if (extra.note) lines.push(`A note from Mystry Mart: ${extra.note}`);
    emailed = await sendMail(a.email, subj, lines, { label: "Open your artist portal", href: site() + "/portal/" });
  }
  to = forTeam ? "team" : a.email;
  const id = `${now().toString(36)}${randomBytes(3).toString("hex")}`;
  const al = { id, artist: a.id, artistName: a.name, email: to, kind, subj, body, t: now(), emailed, forTeam, order: order?.id || null, sub: extra.subId || null };
  await setJ(`alert/${id}`, al);
  return al;
}
async function declineOrder(o, reason, via) {
  const art = (await getJ(`artist/${o.artist}`)) || { id: o.artist, name: o.artistName, email: "" };
  Object.assign(o, { status: "declined", declined: now(), declineReason: String(reason || "").trim().slice(0, 500), via });
  await setJ(`order/${o.id}`, o);
  await addAlert(art, "declined", o, { reason: o.declineReason });
  return o;
}

/* ---------------- tracking by email / one-tap link ---------------- */
const inboxFor = (o) => (env("INBOUND_DOMAIN") && o.tk ? `t-${o.tk}@${env("INBOUND_DOMAIN").replace(/^@/, "")}` : "");
async function orderByTk(tk) {
  tk = String(tk || "").toLowerCase();
  if (!/^[0-9a-f]{12}$/.test(tk)) return null;
  const idx = await getJ(`tk/${tk}`);
  return idx ? await getJ(`order/${idx.order}`) : null;
}
const CARRIERS = ["USPS", "UPS", "FedEx", "DHL", "Other"];
function guessCarrier(n, ctx = "") {
  if (/^1Z/i.test(n)) return "UPS";
  if (/^[A-Z]{2}\d{9}US$/i.test(n) || /^9\d{19,21}$/.test(n) || /^\d{26}$/.test(n)) return "USPS";
  if (/fedex/i.test(ctx) && /^\d{12,15}$/.test(n)) return "FedEx";
  if (/dhl/i.test(ctx) && /^\d{10,11}$/.test(n)) return "DHL";
  if (/^\d{12}$|^\d{15}$/.test(n)) return "FedEx";
  if (/usps|postal/i.test(ctx)) return "USPS";
  return "Other";
}
function htmlToText(h) {
  return String(h || "").replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ").replace(/<br\s*\/?>|<\/(p|div|tr|li|h\d)>/gi, "\n")
    .replace(/<a\b[^>]*href="([^"]*)"[^>]*>/gi, " $1 ").replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&#(\d+);/g, (_, d) => String.fromCharCode(+d)).replace(/&[a-z]+;/g, " ");
}
// Only the new part of a reply: drop quoted lines and everything after "On ... wrote:" / forwarded-original markers.
function newPart(txt) {
  const lines = String(txt || "").split(/\r?\n/);
  const out = [];
  for (const l of lines) {
    if (/^\s*On .{4,200}wrote:\s*$/i.test(l) || /^-{2,}\s*Original Message/i.test(l) || /^\s*From:\s.*mystrymart/i.test(l)) break;
    if (/^\s*>/.test(l)) continue;
    out.push(l);
  }
  return out.join("\n");
}
function findTracking(text, subject = "") {
  const ctx = subject + "\n" + text;
  const cands = [];
  const add = (raw, w) => { const n = raw.replace(/[\s-]/g, "").toUpperCase(); if (!cands.some((c) => c.n === n)) cands.push({ n, w }); };
  for (const m of ctx.matchAll(/(?:tLabels|tracknumbers|trackingnumber|tracknum|tracking_?number|trknbr|track(?:ing)?\/?)=?([A-Z0-9]{10,34})/gi)) add(m[1], 9);
  for (const m of ctx.matchAll(/\b1Z[0-9A-Z]{16}\b/gi)) add(m[0], 8);
  for (const m of ctx.matchAll(/\b[A-Z]{2}\d{9}US\b/g)) add(m[0], 7);
  for (const m of ctx.matchAll(/\b9\d{3}(?:[ -]?\d{4}){4}(?:[ -]?\d{2,4})?\b/g)) add(m[0], 7);
  for (const m of ctx.matchAll(/\b9\d{19,25}\b/g)) add(m[0], 6);
  for (const m of ctx.matchAll(/\b\d{12}\b|\b\d{15}\b/g)) add(m[0], /fedex/i.test(ctx) ? 5 : 2);
  for (const m of ctx.matchAll(/\b\d{10}\b/g)) if (/dhl/i.test(ctx)) add(m[0], 4);
  const ok = cands.filter((c) => c.n.length >= 10 && c.n.length <= 34 && !/^0+$/.test(c.n) && (/\d{8}/.test(c.n) || /^1Z/.test(c.n)));
  ok.sort((a, b) => b.w - a.w);
  const best = ok[0];
  return best ? { tracking: best.n, carrier: guessCarrier(best.n, ctx) } : null;
}
async function applyTracking(o, carrier, tracking, via) {
  const art = (await getJ(`artist/${o.artist}`)) || { id: o.artist, name: o.artistName, email: "" };
  let tn = String(tracking).trim().slice(0, 80);
  const f = findTracking(tn);
  if (f) { tn = f.tracking; if (f.carrier !== "Other") carrier = f.carrier; }
  else { const sq = tn.replace(/[\s-]/g, ""); if (/^[A-Z0-9]+$/i.test(sq)) tn = sq.toUpperCase(); }
  Object.assign(o, { status: "transit", carrier: CARRIERS.includes(carrier) ? carrier : "Other", tracking: tn, shipped: now(), via });
  await setJ(`order/${o.id}`, o);
  await addAlert(art, "tracking", o);
  return o;
}
function svixOk(req, raw) {
  const secret = env("RESEND_WEBHOOK_SECRET");
  if (!secret) return false;
  const id = req.headers.get("svix-id"), ts = req.headers.get("svix-timestamp"), sigs = req.headers.get("svix-signature") || "";
  if (!id || !ts || Math.abs(now() / 1000 - Number(ts)) > 300) return false;
  const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
  const want = createHmac("sha256", key).update(`${id}.${ts}.${raw}`).digest();
  return sigs.split(" ").some((s) => {
    const [v, b64] = s.split(","); if (v !== "v1" || !b64) return false;
    const got = Buffer.from(b64, "base64");
    return got.length === want.length && timingSafeEqual(got, want);
  });
}
async function forwardToTeam(subject, lines) {
  return sendMail(env("TEAM_EMAIL") || "info@mystrymart.com", subject, lines, { label: "Open HQ", href: site() + "/hq/" });
}
async function handleInbound(req) {
  const raw = await req.text();
  if (!svixOk(req, raw)) return fail("Bad signature", 401);
  let ev; try { ev = JSON.parse(raw); } catch { return fail("Bad body"); }
  if (ev.type !== "email.received" || !ev.data?.email_id) return json({ ok: true, skipped: true });
  const d = ev.data;
  const seen = `inb/${safeId(d.email_id)}`;
  if (await getJ(seen)) return json({ ok: true, dup: true });
  await setJ(seen, { t: now() });
  let full = {};
  try {
    const r = await fetch(`https://api.resend.com/emails/receiving/${encodeURIComponent(d.email_id)}`, { headers: { Authorization: `Bearer ${env("RESEND_API_KEY")}` } });
    if (r.ok) full = await r.json();
  } catch {}
  const bare = (s) => { s = String(s || ""); const m = s.match(/<([^>]+)>/); return cleanEmail(m ? m[1] : s); };
  const from = bare(d.from) || bare(full.from);
  const subject = String(full.subject || d.subject || "");
  const body = full.text || htmlToText(full.html);
  const addrs = [...(d.to || []), ...(d.received_for || []), ...(full.to || []), ...(d.cc || [])].map(String);
  let o = null;
  for (const ad of addrs) { const m = ad.match(/t-([0-9a-f]{12})@/i); if (m) { o = await orderByTk(m[1]); if (o) break; } }
  if (!o && from) {
    const art = (await artists()).find((x) => cleanEmail(x.email) === from);
    if (art) o = (await orders()).filter((x) => x.artist === art.id && x.status === "ordered").sort((a, b) => b.placed - a.placed)[0] || null;
  }
  const snippet = newPart(body).replace(/\s+/g, " ").trim().slice(0, 600);
  if (!o) {
    const known = addrs.some((ad) => /t-[0-9a-f]{12}@/i.test(ad)) || (from && (await artists()).some((x) => cleanEmail(x.email) === from));
    if (!known) return json({ ok: true, ignored: true });
    await forwardToTeam(`Email we couldn't match to an order: ${subject}`.slice(0, 120), [`From: ${from}`, `Subject: ${subject}`, snippet || "(no text)"]);
    return json({ ok: true, matched: false });
  }
  const found = findTracking(newPart(body), subject);
  if (o.status !== "ordered") {
    if (!found || found.tracking !== o.tracking) await forwardToTeam(`Email about ${o.artistName}'s order`, [`From: ${from}`, `Subject: ${subject}`, `This order already has tracking (${o.carrier} ${o.tracking}).`, snippet || "(no text)"]);
    return json({ ok: true, matched: true, already: true });
  }
  if (!found) {
    await forwardToTeam(`${o.artistName} emailed about their order (no tracking number found)`, [`From: ${from}`, `Subject: ${subject}`, snippet || "(no text)", "Add the tracking from HQ if needed, or reply to them."]);
    return json({ ok: true, matched: true, tracking: false });
  }
  const isLabelSite = !!(from && !(await artists()).some((x) => cleanEmail(x.email) === from));
  await applyTracking(o, found.carrier, found.tracking, isLabelSite ? `by email from ${from.split("@")[1] || "label site"}` : "by email reply");
  return json({ ok: true, matched: true, tracking: found.tracking });
}

/* ---------------- sessions ---------------- */
function readCookie(req) {
  const m = (req.headers.get("cookie") || "").match(new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`));
  return m ? m[1] : "";
}
async function session(req) {
  const sid = readCookie(req);
  if (!sid) return null;
  const s = await getJ(`sess/${h(sid)}`);
  if (!s || s.exp < now()) return null;
  if (s.role === "team" && !admins().includes(s.email)) return null;
  if (s.role === "artist") {
    const a = await getJ(`artist/${s.artistId}`);
    if (!a || a.active === false || cleanEmail(a.email) !== s.email) return null;
    s.artist = a;
  }
  return s;
}
const cookie = (v, maxAge) => `${COOKIE}=${v}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;

async function rateOk(email) {
  const key = `rl/${h(email)}`;
  const r = (await getJ(key)) || { t: [] };
  const recent = r.t.filter((x) => x > now() - 3600e3);
  if (recent.length >= 5) return false;
  recent.push(now());
  await setJ(key, { t: recent });
  return true;
}

/* ---------------- clicks from the site view counter ---------------- */
async function clickCounts() {
  const cached = await getJ("cache/clicks");
  if (cached && cached.t > now() - 10 * 60e3) return cached.c;
  const c = {};
  try {
    const s = views();
    for (let i = 0; i < 30; i++) {
      const d = new Date(now() - i * 864e5).toISOString().slice(0, 10);
      const { blobs } = await s.list({ prefix: `v/${d}/` });
      for (const { key } of blobs) {
        const page = decodeURIComponent(key.slice(13).split("~")[0] || "");
        if (page.startsWith("artist: ")) { const sl = page.slice(8).trim().toLowerCase(); if (sl) c[sl] = (c[sl] || 0) + 1; }
      }
    }
  } catch {}
  await setJ("cache/clicks", { t: now(), c });
  return c;
}

/* ---------------- payloads ---------------- */
const publicArtist = (a) => ({ id: a.id, name: a.name, studio: a.studio || "", handle: a.handle || "", price: a.price, deal: a.deal, photo: a.photo || "", works: a.works || [] });

async function hqPayload() { await syncWebSales();
  const [as, os, als, clicks, pays, subs, agrs, apps] = await Promise.all([artists(), orders(), listJ("alert/"), clickCounts(), listJ("payout/"), listJ("sub/"), listJ("agr/"), listJ("app/")]);
  for (const a of as) { a.clicks = clicks[a.id] || 0; (a.aliases || []).forEach((s) => (a.clicks += clicks[s] || 0)); delete a._key; }
  os.forEach((o) => delete o._key);
  return { artists: as, orders: os, alerts: als.sort((x, y) => y.t - x.t).slice(0, 300).map(({ _key, ...r }) => r), payouts: pays.map(({ _key, ...r }) => r), subs: subs.sort((x, y) => y.t - x.t).slice(0, 300).map(({ _key, ...r }) => r), agreements: agrs.map(({ _key, ...r }) => r), apps: apps.sort((x, y) => y.t - x.t).map(({ _key, ...r }) => r), contract: await getJ("contract/meta"), qty: QTY };
}
async function portalPayload(s) {
  const a = s.artist;
  const os = (await orders()).filter((o) => o.artist === a.id).map(({ _key, by, receivedBy, ...r }) => ({ ...r, inbox: r.status === "ordered" ? inboxFor(r) : "" }));
  const als = (await listJ("alert/")).filter((x) => x.artist === a.id && !x.forTeam).sort((x, y) => y.t - x.t).slice(0, 50).map(({ _key, email, ...r }) => r);
  const pays = (await listJ("payout/")).filter((p) => p.artist === a.id).map(({ _key, ...r }) => r);
  const subs = (await listJ("sub/")).filter((x) => x.artist === a.id).sort((x, y) => y.t - x.t).slice(0, 60).map(({ _key, by, ...r }) => r);
  const ag = await getJ(`agr/${a.id}`);
  return { artist: { ...publicArtist(a), email: a.email }, orders: os, alerts: als, payouts: pays, subs, agreement: ag ? { name: ag.name, size: ag.size, t: ag.t } : null, qty: QTY };
}

/* ---------------- artist applications (emailed to the team) ---------------- */
const APP_KINDS = ["Prints (wholesale)", "Originals on paper (consignment)", "Originals on canvas (consignment)", "Ceramics (consignment)", "Something else"];
const APP_SIZES = ["4x6 in", "5x7 in", "Other"];
const APP_Q = [["who", "Who are you?"], ["what", "What do you make, and what is it about?"], ["why", "Why do you make art?"], ["inspo", "Where do you find inspiration?"], ["process", "What's your process or favorite material?"], ["fun", "A fun fact about you"]];
async function sendRaw(payload) {
  const key = env("RESEND_API_KEY");
  if (!key) return false;
  try {
    const r = await fetch("https://api.resend.com/emails", { method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: env("MAIL_FROM") || "Mystry Mart <orders@mystrymart.com>", ...payload }) });
    return r.ok;
  } catch { return false; }
}
async function handleApply(req, b) {
  if (b.website2) return json({ ok: true }); // honeypot
  const s = (k, n = 300) => String(b[k] ?? "").trim().slice(0, n);
  const f = { name: s("name", 120), studio: s("studio", 120), email: cleanEmail(b.email), phone: s("phone", 40), city: s("city", 80),
    ig: s("ig", 60).replace(/^https?:\/\/(www\.)?instagram\.com\//i, "").replace(/\/.*$/, "").replace(/^@?/, "@"), site: s("site", 200),
    kind: s("kind", 60), size: s("size", 20), price: s("price", 20), materials: s("materials", 2000) };
  const bio = {}; for (const [k] of APP_Q) bio[k] = s("bio_" + k, 1200);
  if (!f.name || !f.city || f.ig.length < 2 || !f.price) return fail("Please fill in all the required fields.");
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(f.email)) return fail("Enter a valid email address.");
  if (!APP_KINDS.includes(f.kind) || !APP_SIZES.includes(f.size)) return fail("Choose what you'll submit and its size.");
  if (!bio.who || !bio.what || !bio.why) return fail("Please answer the first three bio questions.");
  if ((f.kind.startsWith("Ceramics") || f.kind === "Something else") && f.materials.length < 10) return fail("Describe your materials and packaging.");
  if (!(b.okFl && b.okOrig && b.okPack)) return fail("Please check all three boxes at the end of the form.");
  const photos = Array.isArray(b.photos) ? b.photos.slice(0, 6) : [];
  if (photos.length < 3) return fail("Add at least 3 photos of your work.");
  let total = 0; const attachments = [];
  for (const [i, p] of photos.entries()) {
    const data = String(p?.data || "");
    if (!/^[A-Za-z0-9+/=]+$/.test(data)) return fail("One of your photos couldn't be read. Try a JPG or PNG.");
    const bytes = Math.floor(data.length * 3 / 4); total += bytes;
    if (bytes > 1.2e6 || total > 3.6e6) return fail("Your photos are too large. Try fewer or smaller photos.");
    attachments.push({ filename: `${safeId(f.name) || "artist"}-${i + 1}.jpg`, content: data });
  }
  if (!(await rateOk("apply:" + f.email))) return fail("You've sent a few applications already. Please try again later.", 429);
  const id = `${now().toString(36)}${randomBytes(3).toString("hex")}`;
  const row = (k, v) => v ? `<tr><td style="padding:6px 10px;font-weight:700;vertical-align:top;white-space:nowrap">${esc(k)}</td><td style="padding:6px 10px">${esc(v).replace(/\n/g, "<br>")}</td></tr>` : "";
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;max-width:640px;color:#141418">
    <div style="font-weight:800;font-size:20px;color:#BE3F6B;margin-bottom:6px">New Florida artist application</div>
    <p style="margin:0 0 14px;color:#555">Reply to this email to write back to ${esc(f.name)} directly. ${attachments.length} photos attached.</p>
    <table style="border-collapse:collapse;font-size:15px;width:100%;background:#FAF7F2;border-radius:8px">
      ${row("Name", f.name)}${row("Artist / studio", f.studio)}${row("Email", f.email)}${row("Phone", f.phone)}${row("City", f.city)}
      ${row("Instagram", f.ig)}${row("Website", f.site)}${row("Submitting", f.kind)}${row("Size", f.size)}${row("Wants to receive", "$" + f.price.replace(/^\$/, "") + " per piece")}
      ${row("Materials & packaging", f.materials)}</table>
    <div style="font-weight:800;font-size:17px;margin:20px 0 6px">Bio answers</div>
    <table style="border-collapse:collapse;font-size:15px;width:100%">${APP_Q.map(([k, q]) => row(q, bio[k])).join("")}</table>
    <p style="font-size:13px;color:#777;margin-top:16px">Confirmed: lives and makes art in Florida · work is 100% original · read the guidelines and the $50 repackaging fee. Application ${id}.</p></div>`;
  const text = [`New Florida artist application`, `Name: ${f.name}`, `Artist/studio: ${f.studio}`, `Email: ${f.email}`, `Phone: ${f.phone}`, `City: ${f.city}`, `Instagram: ${f.ig}`, `Website: ${f.site}`, `Submitting: ${f.kind}`, `Size: ${f.size}`, `Wants to receive: $${f.price.replace(/^\$/, "")} per piece`, `Materials & packaging: ${f.materials}`, "", ...APP_Q.map(([k, q]) => `${q}\n${bio[k]}`)].join("\n");
  const sent = await sendRaw({ to: [env("TEAM_EMAIL") || "info@mystrymart.com"], reply_to: f.email, subject: `New Florida application: ${f.name} (${f.ig})`, html, text, attachments });
  await setJ(`app/${id}`, { id, t: now(), ...f, bio, photos: attachments.length, emailed: sent, status: "new" }); for (const [i, p] of attachments.entries()) await setJ(`appimg/${id}/${i}`, { d: p.content });
  if (!sent) return fail("Sorry, your application didn't go through. Please try again in a few minutes, or email info@mystrymart.com.", 502);
  await sendMail(f.email, "We got your Mystry Mart application", [`Hi ${f.name.split(" ")[0]},`, "Thanks for applying to Mystry Mart! Our open call for Florida artists has no deadline. We're building our roster ahead of our upcoming Miami locations, and we'll reach out if there's a spot for your work.", "In the meantime, follow @mystrymart on Instagram to keep up with new machines and open calls."], { label: "Visit mystrymart.com", href: site() });
  return json({ ok: true });
}

/* ---------------- new work submitted by artists ---------------- */
const WORK_KINDS = ["Standard print (wholesale)", "Specialty print: Giclée, Riso, block, AR or special edition (wholesale)", "Original on paper (consignment)",
  "Original on canvas (consignment)", "Ceramics or glass (consignment)", "Something else (consignment)"];
const WORK_SIZES = ["4x6 in", "5x7 in", "Other"];
async function handleWorkSubmit(s, b) {
  const a = s.artist;
  const str = (k, n) => String(b[k] ?? "").trim().slice(0, n);
  const f = { title: str("title", 100), kind: str("kind", 90), size: str("size", 20), notes: str("notes", 1500) };
  const price = Math.round(parseFloat(String(b.price ?? "").replace(/^\$/, "")) * 100) / 100;
  if (!f.title) return fail("Give your work a title.");
  if (!WORK_KINDS.includes(f.kind)) return fail("Choose what kind of work it is.");
  if (!WORK_SIZES.includes(f.size)) return fail("Choose the size.");
  if (!(price > 0)) return fail("Enter the amount you want to receive per piece, like 8 or 25.");
  const cap = [5, 8, 50, 50, 50, 50][WORK_KINDS.indexOf(f.kind)];
  if (price > cap) return fail(cap === 5 ? "Standard prints are $5 per piece." : `The most for this kind of work is $${cap} per piece.`);
  if ((f.kind.startsWith("Something else") || f.size === "Other") && f.notes.length < 10) return fail("Describe the work, its size and how it's packaged.");
  const photos = Array.isArray(b.photos) ? b.photos.slice(0, 3) : [];
  if (!photos.length) return fail("Add at least one photo of the work.");
  let total = 0; const datas = [];
  for (const p of photos) {
    const d = String(p || "");
    if (!/^[A-Za-z0-9+/=]+$/.test(d)) return fail("One of your photos couldn't be read. Try a JPG or PNG.");
    const bytes = Math.floor(d.length * 3 / 4); total += bytes;
    if (bytes > 1.2e6 || total > 3e6) return fail("Your photos are too large. Try fewer or smaller photos.");
    datas.push(d);
  }
  const thumb = typeof b.thumb === "string" && /^data:image\/(webp|jpeg);base64,[A-Za-z0-9+/=]+$/.test(b.thumb) && b.thumb.length < 80000 ? b.thumb : "";
  const mine = (await listJ("sub/")).filter((x) => x.artist === a.id);
  if (mine.filter((x) => x.status === "pending").length >= 10) return fail("You have 10 works waiting for review. We'll get to them soon!");
  if (!(await rateOk("work:" + a.id))) return fail("You've submitted a lot in the last hour. Please try again later.", 429);
  const id = `w-${now().toString(36)}${randomBytes(3).toString("hex")}`;
  for (const [i, d] of datas.entries()) await setJ(`subimg/${id}/${i}`, { d });
  const rec = { id, artist: a.id, artistName: a.name, t: now(), ...f, price, thumb, n: datas.length, status: "pending" };
  const row = (k, v) => v ? `<tr><td style="padding:6px 10px;font-weight:700;vertical-align:top;white-space:nowrap">${esc(k)}</td><td style="padding:6px 10px">${esc(v).replace(/\n/g, "<br>")}</td></tr>` : "";
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;max-width:640px;color:#141418">
    <div style="font-weight:800;font-size:20px;color:#BE3F6B;margin-bottom:6px">New work submitted for approval</div>
    <p style="margin:0 0 14px;color:#555">${esc(a.name)} sent this through their artist portal. ${datas.length} photo${datas.length > 1 ? "s" : ""} attached. Approve it or say no in HQ.</p>
    <table style="border-collapse:collapse;font-size:15px;width:100%;background:#FAF7F2;border-radius:8px">
      ${row("Artist", a.name)}${row("Email", a.email)}${row("Title", f.title)}${row("Kind", f.kind)}${row("Size", f.size)}${row("Wants to receive", "$" + price + " per piece")}${row("Notes", f.notes)}</table>
    <p style="margin:22px 0"><a href="${esc(site() + "/hq/#works")}" style="background:#D9F53B;color:#141418;border:3px solid #141418;border-radius:10px;padding:12px 20px;font-weight:800;text-decoration:none;display:inline-block">Review in HQ</a></p></div>`;
  const text = [`New work submitted for approval`, `Artist: ${a.name} (${a.email})`, `Title: ${f.title}`, `Kind: ${f.kind}`, `Size: ${f.size}`, `Wants to receive: $${price} per piece`, `Notes: ${f.notes}`, ``, `Review in HQ: ${site()}/hq/#works`].join("\n");
  const emailed = await sendRaw({ to: [env("TEAM_EMAIL") || "info@mystrymart.com"], reply_to: a.email, subject: `New work from ${a.name}: ${f.title}`.slice(0, 140), html, text,
    attachments: datas.map((d, i) => ({ filename: `${safeId(a.name) || "artist"}-${safeId(f.title) || "work"}-${i + 1}.jpg`, content: d })) });
  rec.emailed = emailed;
  await setJ(`sub/${id}`, rec);
  await addAlert(a, "work", null, { ...f, price, emailed, subId: id });
  return json(await portalPayload(s));
}

/* ---------------- signed agreements (PDFs kept in Blobs, never in the site files) ---------------- */
const AGR_MAX = 5.5e6;
async function handleAgreementUpload(req, url) {
  if (req.headers.get("x-mm") !== "1") return fail("Bad request", 400);
  const s = await session(req);
  if (!s) return fail("Not logged in", 401);
  if (s.role !== "team") return fail("Not allowed", 403);
  const art = await getJ(`artist/${safeId(url.searchParams.get("id"))}`);
  if (!art) return fail("Artist not found.", 404);
  const ab = await req.arrayBuffer();
  if (ab.byteLength > AGR_MAX) return fail("That PDF is over 5.5 MB. Compress it and try again.");
  const head = Buffer.from(ab.slice(0, 5)).toString("latin1");
  if (ab.byteLength < 200 || head !== "%PDF-") return fail("That file isn't a PDF.");
  const name = (String(url.searchParams.get("name") || "").replace(/[^\w .,()&'-]+/g, "").trim().slice(0, 120) || `${art.name} agreement`).replace(/(\.pdf)?$/i, ".pdf");
  await store().set(`agrpdf/${art.id}`, ab);
  await setJ(`agr/${art.id}`, { artist: art.id, name, size: ab.byteLength, t: now(), by: s.email });
  return json(await hqPayload());
}

async function acceptedApps() { return (await listJ("app/")).filter((x) => x.status === "accepted"); } function appSlug(x) { return safeId(String(x.ig || "").replace(/^@/, "")) || safeId(x.name); } async function pubArtistsJs(url) { const withPicks = url.searchParams.get("picks") === "1"; const more = {}, picks = []; for (const x of await acceptedApps()) { const slug = appSlug(x); if (!slug || more[slug]) continue; const imgs = Array.from({ length: x.photos || 0 }, (_, i) => `/.netlify/functions/portal-api?a=pub-img&id=${encodeURIComponent(x.id)}&n=${i}`); const bio = [x.bio?.who, x.bio?.what, x.bio?.why].filter(Boolean).join(" "); const handle = String(x.ig || "").replace(/^@/, ""); more[slug] = { name: x.name, studio: x.studio || x.name, handle, site: x.site || null, bio, photo: imgs[0] || "", work: imgs }; if (withPicks) picks.push({ name: x.name, studio: x.studio || x.name, handle, site: x.site || "", photo: imgs[0] || "", bio, work: imgs.map((src) => ({ src })), profile: `https://www.mystrymart.com/${slug}`, price: parseFloat(String(x.price).replace(/[^0-9.]/g, "")) || 0 }); } const px = ((await getJ("config/pixel")) || {}).id || ""; const js = (`window.MM_PIXEL=${JSON.stringify(px)};window.MM_EXTRA_ARTISTS=${JSON.stringify(more)};` + (withPicks ? `window.MM_EXTRA_PICKS=${JSON.stringify(picks)};` : "")).split(String.fromCharCode(8232)).join(String.fromCharCode(92) + "u2028").split(String.fromCharCode(8233)).join(String.fromCharCode(92) + "u2029"); return new Response(js, { headers: { "Content-Type": "application/javascript; charset=utf-8", "Cache-Control": "public, max-age=120" } }); } async function pubImg(url) { const id = safeId(url.searchParams.get("id")); const r = await getJ(`app/${id}`); if (!r || r.status !== "accepted") return fail("Not found", 404); const img = await getJ(`appimg/${id}/${Math.max(0, Math.min(5, parseInt(url.searchParams.get("n"), 10) || 0))}`); if (!img) return fail("Not found", 404); return new Response(Buffer.from(img.d, "base64"), { headers: { "Content-Type": "image/jpeg", "Cache-Control": "public, max-age=3600" } }); } const VSECS = ["Mystry Mart pages", "Location decks", "Sheets & tracking", "Accounts & logins"]; const VDEF = () => { const s = "https://mystrymart.com"; const L = (sec, label, url, note) => ({ id: randomBytes(6).toString("hex"), sec, label, url, user: "", pass: "", note: note || "" }); return [L(VSECS[0], "Website", s), L(VSECS[0], "HQ (team portal)", s + "/hq", "Log in with info@mystrymart.com or mystrymartnyc@gmail.com. A login link is emailed, no password."), L(VSECS[0], "Artist portal", s + "/portal", "Artists log in with an emailed link."), L(VSECS[0], "Artist picks (for locations)", s + "/artist-picks"), L(VSECS[0], "Case study: 0 to 1", s + "/casestudy"), L(VSECS[0], "Site stats", s + "/site-stats"), L(VSECS[0], "Artist application", s + "/#apply"), L(VSECS[1], "Superblue", s + "/superblue"), L(VSECS[1], "Rubell Museum", s + "/rubell"), L(VSECS[1], "Wynwood Walls", s + "/wynwood"), L(VSECS[1], "PAMM", s + "/pamm"), L(VSECS[1], "The Met", s + "/met"), L(VSECS[1], "New Museum", s + "/newmuseum"), L(VSECS[1], "New Museum (private link)", s + "/p/nm-52yhshoq"), L(VSECS[1], "NY Transit Museum", s + "/transitmuseum"), L(VSECS[1], "Industry City", s + "/industrycity"), L(VSECS[2], "Payout sheet", "https://docs.google.com/spreadsheets/d/1_qiGKOzqCJGbIvp1vcF_qaqLRF-dK5lRZjprcLh186I/edit"), L(VSECS[2], "Inventory sheet", "https://docs.google.com/spreadsheets/d/1S3BOqR1kWJD664fva9RCBvtXfhMcZaEfcShNGSSUijI/edit"), L(VSECS[3], "Netlify (website hosting)", "https://app.netlify.com"), L(VSECS[3], "GitHub (website code)", "https://github.com/Veeohh/mystrymart"), L(VSECS[3], "Resend (emails)", "https://resend.com"), L(VSECS[3], "GoDaddy (domain & email)", "https://godaddy.com"), L(VSECS[3], "Melio (payouts)", "https://app.melio.com"), L(VSECS[3], "Stripe", "https://dashboard.stripe.com"), L(VSECS[3], "Instagram @mystrymart", "https://instagram.com/mystrymart"), L(VSECS[3], "Jotform", "https://jotform.com")]; }; const vHash = (pin, salt) => createHash("sha256").update(salt + ":" + String(pin)).digest("hex"); async function handleVault(a, b, s) { const meta = await getJ("vault/meta"); const who = safeId(s.email || "team"); const lk = "vault/lock/" + who; const TTL = 15 * 60e3; const issue = async () => { const t = randomBytes(24).toString("hex"); await setJ("vault/tok/" + t, { who, exp: now() + TTL }); return t; }; const data = async () => { const d = await getJ("vault/data"); return d && Array.isArray(d.items) ? d : { items: VDEF(), t: 0 }; }; const out = async (tok) => json({ token: tok, secs: VSECS, vault: await data() }); if (a === "vault-status") return json({ set: !!meta }); if (a === "vault-setpin") { if (meta) return fail("A PIN is already set.", 403); const pin = String(b.pin || ""); if (!/^[0-9]{4,8}$/.test(pin)) return fail("Use 4 to 8 numbers."); const salt = randomBytes(16).toString("hex"); await setJ("vault/meta", { salt, hash: vHash(pin, salt), by: s.email, t: now() }); return out(await issue()); } if (a === "vault-unlock") { if (!meta) return fail("No PIN set yet.", 403); const lock = (await getJ(lk)) || { n: 0, until: 0 }; if (lock.until > now()) return fail("Too many wrong tries. Try again in " + Math.ceil((lock.until - now()) / 60000) + " min.", 429); const h = vHash(String(b.pin || ""), meta.salt); if (!timingSafeEqual(Buffer.from(h), Buffer.from(meta.hash))) { lock.n = (lock.n || 0) + 1; if (lock.n >= 5) { lock.n = 0; lock.until = now() + TTL; await setJ(lk, lock); return fail("Too many wrong tries. Locked for 15 minutes.", 429); } await setJ(lk, lock); return fail("Wrong PIN. " + (5 - lock.n) + " tries left.", 403); } await setJ(lk, { n: 0, until: 0 }); return out(await issue()); } const tok = String(b.token || ""); const rec = /^[a-f0-9]{48}$/.test(tok) ? await getJ("vault/tok/" + tok) : null; if (!rec || rec.who !== who || rec.exp < now()) { if (rec) { try { await del("vault/tok/" + tok); } catch {} } return json({ error: "Locked. Enter the PIN again.", relock: true }, 403); } if (a === "vault-lock") { try { await del("vault/tok/" + tok); } catch {} return json({ ok: true }); } rec.exp = now() + TTL; await setJ("vault/tok/" + tok, rec); if (a === "vault-get") return out(tok); if (a === "vault-save") { const cl = (v, n) => String(v == null ? "" : v).slice(0, n); const items = (Array.isArray(b.items) ? b.items : []).slice(0, 400).map((x) => ({ id: cl(x.id, 24) || randomBytes(6).toString("hex"), sec: cl(x.sec, 60) || VSECS[3], label: cl(x.label, 120), url: /^https?:[/][/]/i.test(String(x.url || "")) ? cl(x.url, 600) : "", user: cl(x.user, 200), pass: cl(x.pass, 300), note: cl(x.note, 1500) })).filter((x) => x.label || x.url || x.user || x.pass); await setJ("vault/data", { items, t: now(), by: s.email }); return out(tok); } if (a === "vault-pin") { const pin = String(b.pin || ""); if (!/^[0-9]{4,8}$/.test(pin)) return fail("Use 4 to 8 numbers."); const salt = randomBytes(16).toString("hex"); await setJ("vault/meta", { salt, hash: vHash(pin, salt), by: s.email, t: now() }); return json({ ok: true }); } return fail("Unknown vault action.", 400); } async function webOrders() { const key = env("STRIPE_SECRET_KEY") || process.env.STRIPE_SECRET_KEY; if (!key) return fail("Stripe isn’t connected on the server.", 500); const { default: Stripe } = await import("stripe"); const stripe = Stripe(key); const out = []; let after = null; for (let i = 0; i < 10; i++) { const pg = await stripe.checkout.sessions.list(after ? { limit: 100, status: "complete", starting_after: after } : { limit: 100, status: "complete" }); for (const x of pg.data) { const md = x.metadata || {}; const cd = x.customer_details || {}; const sh = (x.collected_information && x.collected_information.shipping_details) || x.shipping_details || null; const ad = (sh && sh.address) || cd.address || {}; out.push({ id: x.id, t: x.created * 1000, amount: (x.amount_total || 0) / 100, paid: x.payment_status, email: cd.email || x.customer_email || "", buyer: cd.name || md.name || "", shipName: (sh && sh.name) || "", ship: [ad.line1, ad.line2, [ad.city, ad.state].filter(Boolean).join(", "), ad.postal_code].filter(Boolean).join(" · "), bag: md.bag || "", artist: md.artist || "", surprise: md.surprise === "yes", pi: typeof x.payment_intent === "string" ? x.payment_intent : (x.payment_intent && x.payment_intent.id) || "", live: !!x.livemode }); } if (!pg.has_more || !pg.data.length) break; after = pg.data[pg.data.length - 1].id; } const marks = {}; for (const r of await listJ("weborder/")) marks[r.id] = r; out.forEach((o) => { const r = marks[o.id] || {}; o.shipped = r.shipped || 0; o.carrier = r.carrier || ""; o.tracking = r.tracking || ""; o.emailedAt = r.emailed || 0; }); return json({ orders: out }); } async function syncWebSales() { try { const key = env("STRIPE_SECRET_KEY") || process.env.STRIPE_SECRET_KEY; if (!key) return; const meta = (await getJ("websync/meta")) || {}; if (meta.checked && now() - meta.checked < 30000) return; await setJ("websync/meta", { ...meta, checked: now() }); const { default: Stripe } = await import("stripe"); const stripe = Stripe(key); const since = meta.first ? Math.floor(now() / 1000) - 3 * 86400 : 0; const found = []; let after = null; for (let i = 0; i < 10; i++) { const q = { limit: 100, status: "complete" }; if (since) q.created = { gt: since }; if (after) q.starting_after = after; const pg = await stripe.checkout.sessions.list(q); found.push(...pg.data); if (!pg.has_more || !pg.data.length) break; after = pg.data[pg.data.length - 1].id; } if (!found.length) { if (!meta.first) await setJ("websync/meta", { checked: now(), first: now() }); return; } const as = await artists(); const norm = (v) => String(v || "").toLowerCase().replace(/[^a-z0-9]/g, ""); for (const x of found.reverse()) { if ((x.metadata || {}).ads === "yes") { try { await capiPurchase(x); } catch (e) { console.error("capi", e); } } const id = "sale_" + x.id; if (await getJ(`alert/${id}`)) continue; const md = x.metadata || {}; const cd = x.customer_details || {}; const sh = (x.collected_information && x.collected_information.shipping_details) || x.shipping_details || null; const ad = (sh && sh.address) || cd.address || {}; const k = norm(md.artist); const a = k ? as.find((r) => [r.name, r.studio, r.handle].some((v) => v && norm(v) === k)) : null; const artistName = (a && a.name) || md.artist || "an unrecorded artist"; const price = "$" + ((x.amount_total || 0) / 100).toFixed(2).replace(/[.]00$/, ""); const buyer = cd.name || md.name || "Someone"; const ship = [ad.line1, ad.line2, [ad.city, ad.state].filter(Boolean).join(", "), ad.postal_code].filter(Boolean).join(", "); const subj = `New web order: Bag ${md.bag || "?"} · ${artistName} · ${price}`; const body = `${buyer}${cd.email ? " (" + cd.email + ")" : ""} bought ${md.surprise === "yes" ? "a surprise package (bag " + (md.bag || "?") + ")" : "bag " + (md.bag || "?")} from ${artistName}${a && a.handle ? " (" + a.handle + ")" : ""} for ${price}.${ship ? " Ship to: " + ((sh && sh.name) || buyer) + ", " + ship + "." : ""}`; await setJ(`alert/${id}`, { id, artist: a ? a.id : null, artistName, email: "team", kind: "sale", subj, body, t: x.created * 1000, added: now(), emailed: false, forTeam: true, order: null, session: x.id, amount: (x.amount_total || 0) / 100, bag: md.bag || "", buyer, buyerEmail: cd.email || "" }); } await setJ("websync/meta", { checked: now(), first: meta.first || now() }); } catch (e) { console.error("web sales sync", e); } } const NL_INT = ["New drops and locations", "Artist open calls", "Machine design competitions"]; const NL_ROLE = ["Art collector", "Artist", "Venue or business", "Just curious"]; const nlKey = (e) => `nl/${h(cleanEmail(e)).slice(0, 32)}`; function nlRow(r, src) { const email = cleanEmail(r.email); if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return null; const ints = (Array.isArray(r.interests) ? r.interests : [r.interests]).map((x) => String(x || "")).filter((x) => NL_INT.includes(x)); return { email, first: String(r.first_name || r.first || "").trim().slice(0, 60), city: String(r.city || "").trim().slice(0, 80), role: NL_ROLE.includes(r.role) ? r.role : "", interests: ints, at: Number(r.at) || now(), src }; } async function capiSend(ev) { const token = env("META_CAPI_TOKEN") || process.env.META_CAPI_TOKEN; const pixel = ((await getJ("config/pixel")) || {}).id; if (!token || !pixel) return { ok: false }; const r = await fetch(`https://graph.facebook.com/v21.0/${pixel}/events?access_token=${encodeURIComponent(token)}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ data: [ev] }) }); const j = await r.json().catch(() => ({})); if (!r.ok) { console.error("capi", r.status, j.error && j.error.message); return { ok: false }; } return { ok: true, received: j.events_received || 0 }; } async function nlSignup(req, b) { if (b["bot-field"]) return json({ ok: true }); const row = nlRow(b, "site"); if (!row) return json({ ok: false }); const key = nlKey(row.email); const old = await getJ(key); const rec = old ? { ...old, first: row.first || old.first, city: row.city || old.city, role: row.role || old.role, interests: [...new Set([...(old.interests || []), ...row.interests])], last: now() } : { ...row, at: now() }; if (b.ads === true) { rec.ads = true; const eid = String(b.eid || "").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 60) || `nl_${now()}`; const ud = { em: [shaLow(row.email)] }; if (row.first) ud.fn = [shaLow(row.first.split(" ")[0])]; const ct = row.city.split(",")[0].replace(/[^a-zA-Z]/g, ""); if (ct) ud.ct = [shaLow(ct)]; const fbp = String(b.fbp || "").slice(0, 200), fbc = String(b.fbc || "").slice(0, 300); if (fbp) ud.fbp = fbp; if (fbc) ud.fbc = fbc; const ua = req.headers.get("user-agent"); if (ua) ud.client_user_agent = ua.slice(0, 400); const ip = req.headers.get("x-nf-client-connection-ip") || String(req.headers.get("x-forwarded-for") || "").split(",")[0].trim(); if (ip) ud.client_ip_address = ip; try { const r = await capiSend({ event_name: "Lead", event_time: Math.floor(now() / 1000), event_id: eid, action_source: "website", event_source_url: "https://mystrymart.com/", user_data: ud, custom_data: { content_name: "newsletter", content_category: row.role || "newsletter" } }); if (r.ok) rec.meta = true; } catch (e) { console.error("capi lead", e); } } await setJ(key, rec); return json({ ok: true }); } async function nlImport(b) { const rows = Array.isArray(b.rows) ? b.rows.slice(0, 2000) : []; let added = 0, had = 0; for (const r of rows) { const row = nlRow(r, "netlify"); if (!row) continue; const key = nlKey(row.email); const old = await getJ(key); if (old) { had++; if (row.at < (old.at || now())) await setJ(key, { ...old, at: row.at, interests: [...new Set([...(old.interests || []), ...row.interests])] }); continue; } await setJ(key, row); added++; } return json({ ok: true, added, had }); } const nlCity = (c) => String(c || "").split(",")[0].trim().toLowerCase().replace(/(^|[\s-])\S/g, (m) => m.toUpperCase()); const pkStr = (v, n) => String(v == null ? "" : v).replace(/\s+/g, " ").trim().slice(0, n); const pkList = (a) => (Array.isArray(a) ? a.slice(0, 400) : []).map((x) => ({ t: pkStr(x && x.t, 120), s: pkStr(x && x.s, 120), h: pkStr(x && x.h, 80).replace(/^@/, ""), p: pkStr(x && x.p, 12) })).filter((x) => x.t); async function picksSubmit(b) { if (b["bot-field"]) return json({ ok: true }); const loc = pkStr(b.loc, 120); if (!loc) return json({ ok: false }); const id = `${now().toString(36)}${Math.random().toString(36).slice(2, 7)}`; let pdf = String(b.pdf || ""); if (!/^JVBERi0/.test(pdf) || pdf.length > 3e6) pdf = ""; const rec = { id, loc, slug: loc.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "location", who: pkStr(b.who, 120), em: pkStr(b.em, 160), notes: String(b.notes || "").trim().slice(0, 4000), yes: pkList(b.yes), maybe: pkList(b.maybe), no: pkList(b.no), total: Math.max(0, Math.min(5000, Number(b.total) || 0)), at: now(), hasPdf: !!pdf }; await setJ(`picks/${id}`, rec); if (pdf) await setJ(`picks-pdf/${id}`, { pdf }); return json({ ok: true }); } async function picksList() { const all = (await listJ("picks/")).filter((x) => x && x.id).sort((x, y) => (y.at || 0) - (x.at || 0)); return json({ picks: all }); } async function picksPdf(url) { const id = String(url.searchParams.get("id") || "").replace(/[^a-z0-9]/g, ""); const rec = id && (await getJ(`picks/${id}`)); const p = id && (await getJ(`picks-pdf/${id}`)); if (!rec || !p || !p.pdf) return fail("That PDF isn't stored.", 404); const bytes = Buffer.from(p.pdf, "base64"); const d = new Date(rec.at).toISOString().slice(0, 10); return new Response(bytes, { status: 200, headers: { "Content-Type": "application/pdf", "Content-Disposition": `attachment; filename="Mystry-Mart-Artist-Picks-${rec.slug}-${d}.pdf"`, "Cache-Control": "no-store" } }); } const MACH_DEF = [["brooklyn-museum", "Brooklyn Museum", ""], ["house-of-yes", "House of Yes", ""], ["powerhouse-arts", "PowerHouse Arts", ""], ["olly-olly-market", "Olly Olly Market", ""], ["superblue-miami", "Superblue Miami", ""]]; const MACH_LABELS = () => ["A", "B", "C", "D"].flatMap((r) => [1, 2, 3, 4, 5].map((c) => r + c)); const mStr = (v, n) => String(v == null ? "" : v).trim().slice(0, n); async function machinesAll() { const out = []; for (const [id, name, ig] of MACH_DEF) { let m = await getJ(`machine/${id}`); if (!m) { m = { id, name, ig, token: `${id}-${randomBytes(4).toString("hex")}`, slots: MACH_LABELS().map((label) => ({ label, artist: null })), updated: 0, created: now() }; await setJ(`machine/${id}`, m); await setJ(`machine-token/${m.token}`, { id }); } out.push(m); } return out; } const mArtist = (x) => { if (!x || typeof x !== "object") return null; const key = mStr(x.key, 80).replace(/[^a-z0-9_-]/gi, ""); const name = mStr(x.name, 80); if (!key || !name) return null; const img = (u) => { u = mStr(u, 300); return /^(\/images\/|\/\.netlify\/functions\/portal-api\?a=pub-img)/.test(u) ? u : ""; }; return { key, name, studio: mStr(x.studio, 80), handle: mStr(x.handle, 60).replace(/^@+/, ""), photo: img(x.photo), bio: mStr(x.bio, 1400), work: (Array.isArray(x.work) ? x.work : []).map(img).filter(Boolean).slice(0, 3), profile: `https://www.mystrymart.com/${key}` }; }; async function machineSave(b, s) { const id = mStr(b.id, 60); const m = await getJ(`machine/${id}`); if (!m) return fail("Unknown location."); const slots = (Array.isArray(b.slots) ? b.slots : []).slice(0, 40).map((x, i) => ({ label: mStr(x && x.label, 8) || MACH_LABELS()[i] || String(i + 1), artist: mArtist(x && x.artist) })); if (!slots.length) return fail("No slots sent."); m.slots = slots; if (typeof b.ig === "string") m.ig = mStr(b.ig, 60).replace(/^@+/, "").replace(/[^A-Za-z0-9._]/g, ""); m.updated = now(); m.by = s.email; await setJ(`machine/${id}`, m); return json({ ok: true, machine: m }); } const AI_MODEL = "claude-sonnet-5-5"; const aiKey = () => env("ANTHROPIC_API_KEY"); const b64ok = (v, max) => { v = String(v || "").replace(/^data:image\/jpeg;base64,/, ""); return /^\/9j\//.test(v) && v.length < max ? v : ""; }; async function machinePhoto(url) { const id = mStr(url.searchParams.get("id"), 60); const p = await getJ(`machine-photo/${id}`); if (!p || !p.d) return fail("No restock photo yet.", 404); return new Response(Buffer.from(p.d, "base64"), { headers: { "Content-Type": "image/jpeg", "Cache-Control": "no-store" } }); } async function machineReadAI(m, imgs, cands, qr) { const key = aiKey(); const list = cands.map((c) => `${c.key} | ${c.name}${c.studio && c.studio !== c.name ? " | studio: " + c.studio : ""}${c.handle ? " | @" + c.handle : ""}`).join("\n"); const qrTxt = qr.length ? "QR codes already decoded in the full photo (x and y are fractions of the photo's width and height, from the top left):\n" + qr.map((q) => `- ${q.key} at x=${q.x.toFixed(3)}, y=${q.y.toFixed(3)}`).join("\n") : "No QR codes could be decoded."; const prompt = `This is a restock photo of a Mystry Mart art vending machine at ${m.name}. The machine holds 20 bags: 4 rows (row 1 is the top) and 5 columns (column 1 is the left), one bag per slot. Each bag carries a label for the artist inside: a printed name or @handle, and often a round QR sticker with the @HANDLE printed around its edge. The shelf under each slot may show a selection number.\n\nImage 1 is the whole machine. Images 2 and 3, when present, are the top half and bottom half at higher resolution for reading small labels.\n\n${qrTxt}\n\nArtists (key | name | studio | handle):\n${list}\n\nFor every one of the 20 slots, work out which artist's bag sits there, using the QR positions as certain identities. Reply with JSON only, no other text, in exactly this form:\n{"slots":[{"row":1,"col":1,"label":"selection number shown for this slot, or null","read":"the text you read on the bag, or null","key":"artist key from the list, or null","sure":true}]}\nInclude all 20 slots. Use key null when the slot is empty or the label does not match anyone on the list. Set sure to false whenever the label is blurry, hidden, ambiguous or you are guessing.`; const content = imgs.map((d) => ({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: d } })); content.push({ type: "text", text: prompt }); const r = await fetch("https://api.anthropic.com/v1/messages", { method: "POST", headers: { "content-type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01" }, body: JSON.stringify({ model: AI_MODEL, max_tokens: 3000, messages: [{ role: "user", content }] }) }); const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error((j.error && j.error.message) || `The photo reader answered ${r.status}.`); const txt = (j.content || []).filter((x) => x.type === "text").map((x) => x.text).join(""); const st = txt.indexOf("{"), en = txt.lastIndexOf("}"); let out; try { out = JSON.parse(txt.slice(st, en + 1)); } catch { throw new Error("Couldn’t understand the photo reader’s answer. Try again."); } const keys = new Set(cands.map((c) => c.key)); const slots = Array.from({ length: 20 }, () => null); for (const x of Array.isArray(out.slots) ? out.slots : []) { const row = parseInt(x && x.row, 10), col = parseInt(x && x.col, 10); if (!(row >= 1 && row <= 4 && col >= 1 && col <= 5)) continue; const k = String((x && x.key) || ""); slots[(row - 1) * 5 + (col - 1)] = { label: x.label == null ? "" : mStr(x.label, 8), read: x.read == null ? "" : mStr(x.read, 80), key: keys.has(k) ? k : "", sure: x.sure !== false && keys.has(k) }; } return slots.map((x) => x || { label: "", read: "", key: "", sure: false }); } function machineRead(b, s) { const enc = new TextEncoder(); return new Response(new ReadableStream({ async start(ctl) { const tick = setInterval(() => { try { ctl.enqueue(enc.encode(" ")); } catch {} }, 2500); let res; try { const id = mStr(b.id, 60); const m = await getJ(`machine/${id}`); if (!m) throw new Error("Unknown location."); const full = b64ok(b.full, 4.5e6); if (!full) throw new Error("That photo didn’t come through. Try again."); const parts = (Array.isArray(b.parts) ? b.parts : []).map((x) => b64ok(x, 2.5e6)).filter(Boolean).slice(0, 2); const cands = (Array.isArray(b.cands) ? b.cands : []).slice(0, 600).map((c) => ({ key: mStr(c && c.key, 80).replace(/[^a-z0-9_-]/gi, ""), name: mStr(c && c.name, 80), studio: mStr(c && c.studio, 80), handle: mStr(c && c.handle, 60).replace(/^@+/, "") })).filter((c) => c.key && c.name); const qr = (Array.isArray(b.qr) ? b.qr : []).slice(0, 60).map((q) => ({ key: mStr(q && q.key, 80).replace(/[^a-z0-9_-]/gi, ""), x: Math.max(0, Math.min(1, Number(q && q.x) || 0)), y: Math.max(0, Math.min(1, Number(q && q.y) || 0)) })).filter((q) => q.key); await setJ(`machine-photo/${id}`, { d: full, t: now(), by: s.email }); m.photoAt = now(); await setJ(`machine/${id}`, m); if (!aiKey()) res = { ok: true, ai: false, photoAt: m.photoAt }; else { try { res = { ok: true, ai: true, photoAt: m.photoAt, slots: await machineReadAI(m, [full, ...parts], cands, qr) }; } catch (e) { console.error("photo reader", e); res = { ok: true, ai: false, photoAt: m.photoAt, aiError: /api.?key|auth|permission|credit|billing/i.test(String(e.message)) ? "The photo reader’s key in Netlify isn’t working, so only the QR codes were read." : "The photo reader didn’t answer, so only the QR codes were read." }; } } } catch (e) { console.error("machine-read", e); res = { error: e.message || "Couldn’t read the photo. Try again." }; } clearInterval(tick); ctl.enqueue(enc.encode(JSON.stringify(res))); ctl.close(); } }), { headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } }); } async function machinePub(url) { const k = String(url.searchParams.get("k") || "").replace(/[^a-z0-9-]/g, "").slice(0, 80); const t = k && (await getJ(`machine-token/${k}`)); const m = t && (await getJ(`machine/${t.id}`)); const hdr = { "Content-Type": "application/json", "Cache-Control": "public, max-age=60", "X-Robots-Tag": "noindex, nofollow" }; if (!m) return new Response(JSON.stringify({ error: "Not found" }), { status: 404, headers: hdr }); return new Response(JSON.stringify({ name: m.name, ig: m.ig || "", slots: (m.slots || []).map((x) => ({ label: x.label, artist: x.artist })) }), { status: 200, headers: hdr }); } const DECK_LIST = [["New Museum", "/newmuseum"], ["The Met", "/met"], ["NY Transit Museum", "/transitmuseum"], ["Industry City", "/industrycity"], ["Rubell Museum", "/rubell"], ["PAMM", "/pamm"], ["Wynwood Walls", "/wynwood"], ["Superblue", "/superblue"], ["Mercer Labs", "/mercerlabs"], ["ARTECHOUSE", "/artechouse"], ["Chelsea Market", "/chelseamarket"], ["Miami Ironside", "/ironside"], ["Breakwater Hospitality", "/breakwater"], ["Whitney Museum", "/whitney"], ["MoMA PS1", "/momaps1"], ["Guggenheim Museum", "/guggenheim"]]; const deckSlug = (n) => String(n || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, ""); async function deckStats() { const saved = {}; for (const r of await listJ("deckstat/")) if (r && r.deck) saved[deckSlug(r.deck)] = r; const out = DECK_LIST.map(([name, path]) => { const st = saved[deckSlug(name)] || {}; delete saved[deckSlug(name)]; return { deck: name, path, opens: st.opens || 0, lastOpen: st.lastOpen || 0, wrong: st.wrong || 0 }; }); for (const st of Object.values(saved)) out.push({ deck: st.deck, path: "", opens: st.opens || 0, lastOpen: st.lastOpen || 0, wrong: st.wrong || 0 }); return json({ decks: out }); } async function siteTodayData() { const tz = "America/New_York"; const fmt = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }); const parts = (ms) => Object.fromEntries(fmt.formatToParts(new Date(ms)).map((x) => [x.type, x.value])); const n = now(); const p = parts(n); const start = n - ((+p.hour) * 3600 + (+p.minute) * 60 + (+p.second)) * 1000 - (n % 1000); const yStart = start - 864e5, ySame = n - 864e5; const dates = new Set(); for (let t = yStart - 864e5; t <= n + 864e5; t += 6 * 3600e3) dates.add(new Date(t).toISOString().slice(0, 10)); const st = views(); const hours = Array.from({ length: 24 }, () => [0, 0]); const pages = {}, srcs = {}, cities = {}, devices = {}; let total = 0, uniq = 0, live = 0, yv = 0, yu = 0; const recent = []; const inc = (o, k) => { if (k && k !== "-") o[k] = (o[k] || 0) + 1; }; for (const d of dates) { const { blobs } = await st.list({ prefix: `v/${d}/` }); for (const { key } of blobs) { const seg = key.slice(13).split("~"); const ts = parseInt(String(seg[seg.length - 1] || "").slice(0, 8), 36); if (!ts || ts < yStart || ts > n + 6e4) continue; const [page, src, city, country, device, un] = seg.map((x) => { try { return decodeURIComponent(x); } catch { return x; } }); if (ts < start) { if (ts <= ySame) { yv++; if (un === "1") yu++; } continue; } const hr = +parts(ts).hour; total++; hours[hr][0]++; inc(pages, page); if (src && src !== "Internal") inc(srcs, src); if (un === "1") { uniq++; hours[hr][1]++; inc(cities, city && country && city !== "-" ? `${city}, ${country}` : ""); inc(devices, device); } if (ts >= n - 30 * 6e4) live++; recent.push({ t: ts, page, src: src && src !== "-" ? src : "", city: city && city !== "-" ? city : "", country: country && country !== "-" ? country : "", device: device && device !== "-" ? device : "", unique: un === "1" }); } } const top = (o, k) => Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, k); recent.sort((a, b) => b.t - a.t); return { date: `${p.year}-${p.month}-${p.day}`, tz, nowHour: +p.hour, total, unique: uniq, live, yesterdaySoFar: [yv, yu], hours, pages: top(pages, 15), srcs: top(srcs, 10), cities: top(cities, 10), devices: top(devices, 5), recent: recent.slice(0, 40) }; } async function siteStats(url) { const todayMode = url.searchParams.get("days") === "0"; const days = Math.min(90, Math.max(1, parseInt(url.searchParams.get("days") || "30", 10) || 30)); const st = views(); const byDay = [], pages = {}, srcs = {}, cities = {}, countries = {}, devices = {}; let total = 0, uniq = 0; const inc = (o, k) => { if (k && k !== "-") o[k] = (o[k] || 0) + 1; }; for (let i = days - 1; i >= 0; i--) { const d = new Date(now() - i * 864e5).toISOString().slice(0, 10); let v = 0, u = 0; const { blobs } = await st.list({ prefix: `v/${d}/` }); for (const { key } of blobs) { const [page, src, city, country, device, un] = key.slice(13).split("~").map((x) => { try { return decodeURIComponent(x); } catch { return x; } }); v++; inc(pages, page); if (src && src !== "Internal") inc(srcs, src); if (un === "1") { u++; inc(cities, city && country && city !== "-" ? `${city}, ${country}` : ""); inc(countries, country); inc(devices, device); } } total += v; uniq += u; byDay.push([d, v, u]); } const top = (o, n) => Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, n); const since = now() - days * 864e5; const nlAll = (await listJ("nl/")).sort((x, y) => (y.at || 0) - (x.at || 0)); const nlBy = (f) => { const o = {}; nlAll.forEach((x) => [].concat(f(x)).forEach((k) => { if (k) o[k] = (o[k] || 0) + 1; })); return top(o, 12); }; const nl = { total: nlAll.length, recent: nlAll.filter((x) => (x.at || 0) >= since).length, meta: nlAll.filter((x) => x.meta).length, roles: nlBy((x) => x.role), interests: nlBy((x) => x.interests || []), cities: nlBy((x) => nlCity(x.city)), list: nlAll.map((x) => ({ email: x.email, first: x.first || "", city: x.city || "", role: x.role || "", interests: x.interests || [], at: x.at || 0, src: x.src || "", meta: !!x.meta })) }; const px = ((await getJ("config/pixel")) || {}).id || ""; const today = todayMode ? await siteTodayData() : null; return json({ today, nl, capi: !!(env("META_CAPI_TOKEN") || process.env.META_CAPI_TOKEN), days, total, unique: uniq, byDay, pages: top(pages, 15), srcs: top(srcs, 10), cities: top(cities, 10), countries: top(countries, 10), devices: top(devices, 5), pixel: px }); } const shaLow = (v) => createHash("sha256").update(String(v).trim().toLowerCase()).digest("hex"); async function capiPurchase(x, testCode) { const token = env("META_CAPI_TOKEN") || process.env.META_CAPI_TOKEN; const pixel = ((await getJ("config/pixel")) || {}).id; if (!token || !pixel) return { ok: false, why: !token ? "The Conversions API token isn’t in Netlify yet." : "No Pixel ID saved in HQ yet." }; const md = x.metadata || {}; if (!testCode) { if (md.ads !== "yes") return { ok: false, why: "Buyer did not accept ad cookies." }; if (await getJ(`capi/${x.id}`)) return { ok: true, dup: true }; if (now() / 1000 - x.created > 6.5 * 86400) return { ok: false, why: "Too old for Meta." }; } const cd = x.customer_details || {}; const sh = (x.collected_information && x.collected_information.shipping_details) || x.shipping_details || null; const ad = (sh && sh.address) || cd.address || {}; const nm = String(cd.name || md.name || "").trim().split(/ +/); const ud = {}; const put = (k, v) => { if (v) ud[k] = [shaLow(v)]; }; put("em", cd.email || x.customer_email); put("fn", nm[0]); put("ln", nm.length > 1 ? nm[nm.length - 1] : ""); put("ct", String(ad.city || "").replace(/[^a-zA-Z]/g, "")); put("st", ad.state); put("zp", String(ad.postal_code || "").slice(0, 5)); put("country", ad.country); if (md.fbp) ud.fbp = md.fbp; if (md.fbc) ud.fbc = md.fbc; if (md.ua) ud.client_user_agent = md.ua; if (md.ip) ud.client_ip_address = md.ip; const body = { data: [{ event_name: "Purchase", event_time: x.created, event_id: x.id, action_source: "website", event_source_url: "https://mystrymart.com/", user_data: ud, custom_data: { currency: "usd", value: (x.amount_total || 0) / 100, content_ids: [md.bag || "bag"], content_type: "product" } }] }; if (testCode) body.test_event_code = testCode; const r = await fetch(`https://graph.facebook.com/v21.0/${pixel}/events?access_token=${encodeURIComponent(token)}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }); const j = await r.json().catch(() => ({})); if (!r.ok) return { ok: false, why: (j.error && (j.error.error_user_msg || j.error.message)) || `Meta answered ${r.status}.` }; if (!testCode) await setJ(`capi/${x.id}`, { t: now(), n: j.events_received || 1 }); return { ok: true, received: j.events_received || 0 }; } async function capiFromSession(id) { const key = env("STRIPE_SECRET_KEY") || process.env.STRIPE_SECRET_KEY; if (!key || !/^cs_[A-Za-z0-9_]+$/.test(String(id || ""))) return { ok: false }; const { default: Stripe } = await import("stripe"); const x = await Stripe(key).checkout.sessions.retrieve(id); if (x.status !== "complete" || x.payment_status !== "paid") return { ok: false }; return capiPurchase(x); } async function syncAppArtist(r, prev) { const id = appSlug(r); if (!id) return; const old = await getJ(`artist/${id}`); if (r.status === "accepted") { if (old) { if (old.active === false) { old.active = true; old.updated = now(); await setJ(`artist/${id}`, old); } return; } const price = Math.round((parseFloat(String(r.price || "").replace(/[^0-9.]/g, "")) || 0) * 100) / 100; await setJ(`artist/${id}`, { id, name: String(r.name || "").trim().slice(0, 80), studio: String(r.studio || "").trim().slice(0, 80), email: cleanEmail(r.email), handle: r.ig || "", price, deal: /wholesale/i.test(r.kind || "") ? "Wholesale" : "Consignment", photo: "", works: [], active: true, added: now(), updated: now(), fromApp: r.id }); } else if (prev === "accepted" && old && old.fromApp === r.id && old.active !== false) { old.active = false; old.updated = now(); await setJ(`artist/${id}`, old); } } async function handleContractUpload(req, url) { if (req.headers.get("x-mm") !== "1") return fail("Bad request", 400); const s = await session(req); if (!s) return fail("Not logged in", 401); if (s.role !== "team") return fail("Not allowed", 403); const ab = await req.arrayBuffer(); if (ab.byteLength > AGR_MAX) return fail("That PDF is over 5.5 MB. Compress it and try again."); const head = Buffer.from(ab.slice(0, 5)).toString("latin1"); if (ab.byteLength < 200 || head !== "%PDF-") return fail("That file isn't a PDF."); const name = (String(url.searchParams.get("name") || "").replace(/[^\w .,()&'-]+/g, "").trim().slice(0, 120) || "Mystry Mart artist agreement").replace(/(\.pdf)?$/i, ".pdf"); await store().set("contract/pdf", ab); await setJ("contract/meta", { name, size: ab.byteLength, t: now(), by: s.email }); return json(await hqPayload()); } /* ---------------- handler ---------------- */
export default async (req) => {
  const url = new URL(req.url);
  const a = url.searchParams.get("a") || "";
  let b = {};
  if (a === "inbound" && req.method === "POST") return handleInbound(req);
  if (a === "agr-upload" && req.method === "POST") return handleAgreementUpload(req, url); if (a === "contract-upload" && req.method === "POST") return handleContractUpload(req, url);
  if (req.method === "POST") {
    if (req.headers.get("x-mm") !== "1") return fail("Bad request", 400); // blocks cross-site form posts
    try { b = await req.json(); } catch { b = {}; }
  }

  if (a === "apply" && req.method === "POST") return handleApply(req, b); if (a === "machine") { try { return await machinePub(url); } catch (e) { console.error("machine", e); return fail("Not found", 404); } } if (a === "picks-submit" && req.method === "POST") { try { return await picksSubmit(b); } catch (e) { console.error("picks", e); return json({ ok: false }); } } if (a === "nl-signup" && req.method === "POST") { try { return await nlSignup(req, b); } catch (e) { console.error("nl", e); return json({ ok: true }); } } if (a === "capi-purchase" && req.method === "POST") { try { await capiFromSession(b.session_id); } catch (e) { console.error("capi", e); } return json({ ok: true }); } if (a === "pub-artists-js") return pubArtistsJs(url); if (a === "pub-img") return pubImg(url);

  // ---- login ----
  if (a === "login" && req.method === "POST") {
    const email = cleanEmail(b.email);
    const role = b.as === "team" ? "team" : "artist";
    const ok = { ok: true, message: "If that email is on our list, a login link is on its way. It works for 15 minutes." };
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return fail("Enter a valid email address.");
    if (!(await rateOk(email))) return fail("Too many login emails. Try again in an hour.", 429);
    let artistId = null;
    if (role === "team") { if (!admins().includes(email)) return json(ok); }
    else {
      const match = (await artists()).find((x) => x.active !== false && cleanEmail(x.email) === email);
      if (!match) return json(ok);
      artistId = match.id;
    }
    const t = tok();
    await setJ(`login/${h(t)}`, { email, role, artistId, exp: now() + LOGIN_MIN * 60e3 });
    const link = `${site()}/${role === "team" ? "hq" : "portal"}/?login=${t}`;
    const sent = await sendMail(email, "Your Mystry Mart login link", [
      role === "team" ? "Here's your link to Mystry Mart HQ." : "Here's your link to the Mystry Mart artist portal.",
      `It works once and expires in ${LOGIN_MIN} minutes. If you didn't ask for it, you can ignore this email.`,
    ], { label: "Log in", href: link });
    if (!sent && env("DEV_SHOW_LINKS") === "1") return json({ ...ok, devLink: link });
    return json(ok);
  }
  if (a === "track-get") {
    const o = await orderByTk(url.searchParams.get("t"));
    if (!o) return fail("This link isn't active anymore. Check your latest order email or log in to your portal.", 404);
    return json({ artist: String(o.artistName || "").split(" ")[0], qty: o.qty || QTY, placed: o.placed, status: o.status, carrier: o.carrier || "", tracking: o.tracking || "", shipBy: o.placed + 14 * 864e5 });
  }
  if (a === "track-set" && req.method === "POST") {
    const o = await orderByTk(b.t);
    if (!o) return fail("This link isn't active anymore. Check your latest order email or log in to your portal.", 404);
    if (o.status !== "ordered") return fail("This order already has a tracking number.");
    const tracking = String(b.tracking || "").trim().slice(0, 80);
    if (tracking.replace(/[\s-]/g, "").length < 6) return fail("Enter the full tracking number.");
    await applyTracking(o, b.carrier, tracking, "by one-tap link");
    return json({ ok: true, status: "transit", carrier: o.carrier, tracking: o.tracking });
  }
  if (a === "track-decline" && req.method === "POST") {
    const o = await orderByTk(b.t);
    if (!o) return fail("This link isn't active anymore. Check your latest order email or log in to your portal.", 404);
    if (o.status === "declined") return json({ ok: true, status: "declined" });
    if (o.status !== "ordered") return fail("This order already has a tracking number, so it can't be declined here. Email info@mystrymart.com.");
    await declineOrder(o, b.reason, "by one-tap link");
    return json({ ok: true, status: "declined" });
  }
  if (a === "verify" && req.method === "POST") {
    const key = `login/${h(b.token || "")}`;
    const l = await getJ(key);
    if (!l || l.exp < now()) return fail("This login link has expired or was already used. Request a new one.", 401);
    await del(key);
    const sid = tok();
    await setJ(`sess/${h(sid)}`, { email: l.email, role: l.role, artistId: l.artistId, exp: now() + SESSION_DAYS * 864e5 });
    return json({ ok: true, role: l.role }, 200, { "Set-Cookie": cookie(sid, SESSION_DAYS * 86400) });
  }
  if (a === "logout" && req.method === "POST") {
    const sid = readCookie(req);
    if (sid) await del(`sess/${h(sid)}`);
    return json({ ok: true }, 200, { "Set-Cookie": cookie("", 0) });
  }

  const s = await session(req);
  if (a === "me") return s ? json({ email: s.email, role: s.role, artistId: s.artistId || null }) : fail("Not logged in", 401);
  if (!s) return fail("Not logged in", 401);

  if (a === "sub-img") {
    const id = safeId(url.searchParams.get("id")), n = Math.max(0, Math.min(2, parseInt(url.searchParams.get("n"), 10) || 0));
    const rec = await getJ(`sub/${id}`);
    if (!rec || (s.role !== "team" && rec.artist !== s.artistId)) return fail("Not found", 404);
    const img = await getJ(`subimg/${id}/${n}`);
    if (!img) return fail("Not found", 404);
    return new Response(Buffer.from(img.d, "base64"), { headers: { "Content-Type": "image/jpeg", "Cache-Control": "private, max-age=86400" } });
  }

  // ---- signed agreements (team: any artist, artist: only their own) ----
  if (a === "agr-file") {
    const id = s.role === "team" ? safeId(url.searchParams.get("id")) : s.artistId;
    const meta = id ? await getJ(`agr/${id}`) : null;
    const buf = meta ? await store().get(`agrpdf/${id}`, { type: "arrayBuffer" }) : null;
    if (!meta || !buf) return fail("No signed agreement on file yet.", 404);
    const fname = String(meta.name || "agreement.pdf").replace(/["\\\r\n]/g, "");
    return new Response(buf, { headers: { "Content-Type": "application/pdf", "Content-Disposition": `${url.searchParams.get("dl") ? "attachment" : "inline"}; filename="${fname}"`, "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" } });
  }

  // ---- artist ----
  if (a === "portal" && s.role === "artist") return json(await portalPayload(s));
  if (a === "decline" && s.role === "artist" && req.method === "POST") {
    const o = await getJ(`order/${safeId(b.orderId)}`);
    if (!o || o.artist !== s.artist.id) return fail("Order not found.", 404);
    if (o.status !== "ordered") return fail("This order already has a tracking number, so it can't be declined. Email info@mystrymart.com.");
    await declineOrder(o, b.reason, "in the portal");
    return json(await portalPayload(s));
  }
  if (a === "work-submit" && s.role === "artist" && req.method === "POST") return handleWorkSubmit(s, b);
  if (a === "tracking" && s.role === "artist" && req.method === "POST") {
    const o = await getJ(`order/${safeId(b.orderId)}`);
    if (!o || o.artist !== s.artist.id) return fail("Order not found.", 404);
    if (o.status !== "ordered") return fail("This order already has a tracking number.");
    const tracking = String(b.tracking || "").trim().slice(0, 80);
    const carrier = ["USPS", "UPS", "FedEx", "DHL", "Other"].includes(b.carrier) ? b.carrier : "Other";
    if (tracking.length < 6) return fail("Enter the full tracking number.");
    await applyTracking(o, carrier, tracking, "in the portal");
    return json(await portalPayload(s));
  }

  // ---- team ----
  if (s.role !== "team") return fail("Not allowed", 403);
  if (a === "web-orders") return webOrders(); if (a === "site-stats") return siteStats(url); if (a === "nl-import" && req.method === "POST") return nlImport(b); if (a === "picks-list") return picksList(); if (a === "deck-stats") return deckStats(); if (a === "machines") return json({ machines: await machinesAll(), ai: !!aiKey() }); if (a === "machine-read" && req.method === "POST") return machineRead(b, s); if (a === "machine-photo") return machinePhoto(url); if (a === "machine-save" && req.method === "POST") return machineSave(b, s); if (a === "picks-pdf") return picksPdf(url); if (a === "picks-del" && req.method === "POST") { const id = String(b.id || "").replace(/[^a-z0-9]/g, ""); if (!id) return fail("Which picks?"); await del(`picks/${id}`); await del(`picks-pdf/${id}`); return json({ ok: true }); } if (a === "nl-del" && req.method === "POST") { const e = cleanEmail(b.email); if (!e) return fail("Which signup?"); await del(nlKey(e)); return json({ ok: true }); } if (a === "hq") return json(await hqPayload()); if (a === "contract-file") { const buf = await store().get("contract/pdf", { type: "arrayBuffer" }); if (!buf) return fail("No contract uploaded yet.", 404); return new Response(buf, { headers: { "Content-Type": "application/pdf", "Content-Disposition": "inline; filename=\"contract.pdf\"", "Cache-Control": "private, no-store" } }); } if (a === "app-img") { const img = await getJ(`appimg/${safeId(url.searchParams.get("id"))}/${Math.max(0, Math.min(5, parseInt(url.searchParams.get("n"), 10) || 0))}`); if (!img) return fail("Not found", 404); return new Response(Buffer.from(img.d, "base64"), { headers: { "Content-Type": "image/jpeg", "Cache-Control": "private, max-age=86400" } }); }
  if (req.method !== "POST") return fail("Not allowed", 405);

  if (a === "web-order-ship") { const id = String(b.id || ""); if (!/^cs_[A-Za-z0-9_]+$/.test(id)) return fail("Unknown order."); const old = (await getJ(`weborder/${id}`)) || {}; if (!b.shipped) { await setJ(`weborder/${id}`, { ...old, id, shipped: 0, by: s.email }); return json({ ok: true }); } const carrier = ["USPS", "UPS", "FedEx", "DHL", "Other"].includes(b.carrier) ? b.carrier : "USPS"; const tracking = String(b.tracking || "").replace(/[^A-Za-z0-9-]/g, "").slice(0, 40); if (tracking.length < 6) return fail("Add the full tracking number first."); const key = env("STRIPE_SECRET_KEY") || process.env.STRIPE_SECRET_KEY; if (!key) return fail("Stripe isn’t connected on the server.", 500); const { default: Stripe } = await import("stripe"); const x = await Stripe(key).checkout.sessions.retrieve(id); const md = x.metadata || {}; const cd = x.customer_details || {}; const to = cleanEmail(cd.email || x.customer_email || ""); const TR = { USPS: "https://tools.usps.com/go/TrackConfirmAction?tLabels=", UPS: "https://www.ups.com/track?tracknum=", FedEx: "https://www.fedex.com/fedextrack/?trknbr=", DHL: "https://www.dhl.com/us-en/home/tracking.html?tracking-id=" }; const href = TR[carrier] ? TR[carrier] + encodeURIComponent(tracking) : ""; const first = String(cd.name || md.name || "").trim().split(" ")[0] || "there"; const what = md.surprise === "yes" ? "surprise package" : `bag ${md.bag || ""} from ${md.artist || "your artist"}`; const emailed = to ? await sendMail(to, "Your Mystry Mart bag is on its way!", [`Hi ${first},`, `Good news: your Mystry Mart ${what} just shipped!`, `Tracking number: ${carrier === "Other" ? "" : carrier + " "}${tracking}`, "Thank you for supporting emerging artists. We hope you love it!"], href ? { label: "Track your package", href } : { label: "Visit Mystry Mart", href: site() }, { replyTo: "info@mystrymart.com", footer: "Questions? Write to info@mystrymart.com." }) : false; await setJ(`weborder/${id}`, { id, shipped: now(), carrier, tracking, emailed: emailed ? now() : 0, to, by: s.email }); const aid = `${now().toString(36)}${randomBytes(3).toString("hex")}`; await setJ(`alert/${aid}`, { id: aid, artist: null, artistName: md.artist || "", email: to || "buyer", kind: "sale-shipped", subj: `Shipped: bag ${md.bag || "?"} to ${cd.name || md.name || "buyer"}`, body: `${carrier} ${tracking}. ${emailed ? "The buyer was emailed their tracking link." : "The buyer could not be emailed."}`, t: now(), emailed: !!emailed, forTeam: false, order: null }); return json({ ok: true, emailed: !!emailed, to }); } if (a === "capi-test") { const code = String(b.code || "").replace(/[^A-Za-z0-9]/g, "").slice(0, 30); if (!code) return fail("Paste the test code from Meta’s Test events tab first."); const t = Math.floor(now() / 1000); const r = await capiPurchase({ id: "test_" + t, created: t, amount_total: 2500, metadata: { bag: "A1", ads: "yes" }, customer_details: { email: "test@mystrymart.com", name: "Test Buyer", address: { city: "Brooklyn", state: "NY", postal_code: "11211", country: "US" } } }, code); return r.ok ? json({ ok: true, received: r.received }) : fail(r.why || "Meta didn’t accept the test.", 400); } if (a === "pixel-save") { const id = String(b.id || "").replace(/[^0-9]/g, ""); if (id && (id.length < 10 || id.length > 20)) return fail("That doesn’t look like a Pixel ID. It’s a 15 or 16 digit number."); await setJ("config/pixel", { id, by: s.email, t: now() }); return json({ ok: true, pixel: id }); } if (a.startsWith("vault-")) return handleVault(a, b, s); if (a === "artist-save") {
    const f = b.artist || {};
    const name = String(f.name || "").trim().slice(0, 80);
    const email = cleanEmail(f.email);
    const price = Math.round(parseFloat(f.price) * 100) / 100;
    if (!name || !email || !(price >= 0)) return fail("Fill in the name, email and price.");
    const id = safeId(f.id) || safeId(f.slug) || `${safeId(name) || "artist"}-${now().toString(36)}`;
    const old = (await getJ(`artist/${id}`)) || { active: true, added: now() };
    const works = (Array.isArray(f.works) ? f.works : []).filter((w) => typeof w === "string" && w.startsWith("data:image/")).slice(0, 12);
    const photo = typeof f.photo === "string" && (f.photo === "" || f.photo.startsWith("data:image/")) ? f.photo : old.photo || "";
    let handle = String(f.handle || "").trim().slice(0, 60);
    if (handle && !handle.startsWith("@")) handle = "@" + handle;
    const rec = { ...old, id, name, studio: String(f.studio || "").trim().slice(0, 80), email, handle, price, deal: f.deal === "Wholesale" ? "Wholesale" : "Consignment", photo, works, updated: now() };
    await setJ(`artist/${id}`, rec);
    return json(await hqPayload());
  }
  if (a === "artist-price") {
    const r = await getJ(`artist/${safeId(b.id)}`); if (!r) return fail("Artist not found.", 404);
    const price = Math.round(parseFloat(b.price) * 100) / 100; if (!(price >= 0)) return fail("Enter a price like 7.50.");
    r.price = price; r.updated = now(); await setJ(`artist/${r.id}`, r); return json(await hqPayload());
  }
  if (a === "artist-deal") {
    const r = await getJ(`artist/${safeId(b.id)}`); if (!r) return fail("Artist not found.", 404);
    r.deal = b.deal === "Wholesale" ? "Wholesale" : "Consignment"; await setJ(`artist/${r.id}`, r); return json(await hqPayload());
  }
  if (a === "artist-active") {
    const r = await getJ(`artist/${safeId(b.id)}`); if (!r) return fail("Artist not found.", 404);
    r.active = !!b.active; await setJ(`artist/${r.id}`, r); return json(await hqPayload());
  }
  if (a === "order") {
    const art = await getJ(`artist/${safeId(b.artistId)}`);
    if (!art || art.active === false) return fail("Artist not found.", 404);
    const open = (await orders()).find((o) => o.artist === art.id && (o.status === "ordered" || o.status === "transit"));
    if (open) return fail(`${art.name} already has an open order.`);
    const picks = (Array.isArray(b.works) ? b.works : []).map(Number).filter((n) => Number.isInteger(n) && n >= 0 && n < (art.works || []).length);
    const n = picks.length, base = n ? Math.floor(QTY / n) : 0, rem = n ? QTY - base * n : 0;
    const id = `o-${now().toString(36)}${randomBytes(3).toString("hex")}`;
    const tk = randomBytes(6).toString("hex");
    const o = { id, artist: art.id, artistName: art.name, qty: QTY, price: art.price, deal: art.deal, lines: picks.map((w, i) => ({ work: w, qty: base + (i < rem ? 1 : 0) })), status: "ordered", placed: now(), by: s.email, tk };
    await setJ(`order/${id}`, o);
    await setJ(`tk/${tk}`, { order: id });
    await addAlert(art, "order", o);
    return json(await hqPayload());
  }
  if (a === "received") {
    const o = await getJ(`order/${safeId(b.orderId)}`); if (!o) return fail("Order not found.", 404);
    if (o.status === "received") return json(await hqPayload());
    Object.assign(o, { status: "received", received: now(), receivedBy: s.email });
    await setJ(`order/${o.id}`, o);
    const art = (await getJ(`artist/${o.artist}`)) || { id: o.artist, name: o.artistName, email: "" };
    await addAlert(art, "received", o);
    return json(await hqPayload());
  }
  if (a === "cancel") {
    const o = await getJ(`order/${safeId(b.orderId)}`); if (!o) return fail("Order not found.", 404);
    await del(`order/${o.id}`);
    if (o.tk) await del(`tk/${o.tk}`);
    const t0 = (o.placed || 0) - 5000, t1 = (o.received || o.shipped || o.placed || 0) + 5000;
    for (const al of await listJ("alert/")) {
      if (al.order === o.id || (!al.order && al.artist === o.artist && al.t >= t0 && al.t <= t1)) await del(al._key);
    }
    let emailed = false;
    if (b.notify) {
      const art = await getJ(`artist/${o.artist}`);
      const d = new Date(o.placed).toLocaleDateString("en-US", { month: "long", day: "numeric", timeZone: "America/New_York" });
      if (art?.email) emailed = await sendMail(art.email, "Please disregard our order email", [
        `Hi ${String(art.name).split(" ")[0]},`,
        `Our order email from ${d} was sent by mistake while we were testing our new artist portal. There's no order right now, so please don't ship anything.`,
        "Sorry for the mix-up, and thank you for being part of Mystry Mart!",
      ]);
    }
    return json({ emailed, ...(await hqPayload()) });
  }
  if (a === "delivery") {
    const art = await getJ(`artist/${safeId(b.artistId)}`); if (!art) return fail("Artist not found.", 404);
    const qty = Math.round(Number(b.qty)); if (!(qty >= 1 && qty <= 1000)) return fail("Enter how many pieces you have (1 to 1000).");
    const m = String(b.date || "").match(/^(\d{4})-(\d{2})-(\d{2})$/); if (!m) return fail("Pick the date the pieces arrived.");
    const t = Date.UTC(+m[1], +m[2] - 1, +m[3], 17); if (t > now() + 864e5) return fail("That date is in the future.");
    const id = `${now().toString(36)}${randomBytes(3).toString("hex")}`;
    const o = { id, artist: art.id, artistName: art.name, qty, price: art.price, deal: art.deal, lines: [], status: "received", placed: t, shipped: t, received: t, by: s.email, receivedBy: s.email, logged: true, via: "logged by Mystry Mart" };
    if (art.deal === "Wholesale" && b.paid) { o.paid = true; o.paidAt = now(); }
    await setJ(`order/${id}`, o);
    return json(await hqPayload());
  }
  if (a === "order-paid") {
    const o = await getJ(`order/${safeId(b.orderId)}`); if (!o) return fail("Order not found.", 404);
    o.paid = !!b.paid; o.paidAt = b.paid ? now() : null; await setJ(`order/${o.id}`, o); return json(await hqPayload());
  }
  if (a === "payout") {
    const month = /^\d{4}-\d{2}$/.test(b.month || "") ? b.month : null;
    const id = safeId(b.artistId);
    if (!month || !id) return fail("Pick a month and artist.");
    const key = `payout/${month}/${id}`;
    const p = (await getJ(key)) || { month, artist: id };
    if (b.sold != null) p.sold = Math.max(0, Math.min(10000, parseInt(b.sold, 10) || 0));
    if (b.price !== undefined) { if (b.price === null || b.price === "") delete p.price; else { const pv = Math.round(parseFloat(b.price) * 100) / 100; if (!(pv >= 0 && pv <= 1000)) return fail("Enter a price like 7.50."); p.price = pv; } } if (b.paid != null) { p.paid = !!b.paid; p.paidAt = b.paid ? now() : null; }
    await setJ(key, p);
    return json(await hqPayload());
  }
  if (a === "work-decide") {
    const rec = await getJ(`sub/${safeId(b.id)}`); if (!rec) return fail("Submission not found.", 404);
    if (rec.status !== "pending") return fail("This one was already reviewed.");
    const ok = b.decision === "approve";
    Object.assign(rec, { status: ok ? "approved" : "denied", note: String(b.note || "").trim().slice(0, 800), decidedAt: now(), by: s.email });
    const art = await getJ(`artist/${rec.artist}`);
    if (ok && art && rec.thumb && b.addPhoto !== false) {
      art.works = [...(art.works || []), rec.thumb].slice(0, 12); art.updated = now(); await setJ(`artist/${art.id}`, art); rec.addedToWorks = true;
    }
    await setJ(`sub/${rec.id}`, rec);
    if (art) await addAlert(art, ok ? "work-ok" : "work-no", null, { title: rec.title, note: rec.note, subId: rec.id });
    return json(await hqPayload());
  }
  if (a === "app-star") { const r = await getJ(`app/${safeId(b.id)}`); if (!r) return fail("Application not found.", 404); r.star = !!b.star; await setJ(`app/${r.id}`, r); return json(await hqPayload()); } if (a === "app-del") { const id = safeId(b.id); if (!(await getJ(`app/${id}`))) return fail("Application not found.", 404); for (let i = 0; i < 6; i++) { try { await del(`appimg/${id}/${i}`); } catch {} } await del(`app/${id}`); return json(await hqPayload()); } if (a === "app-decide") { const r = await getJ(`app/${safeId(b.id)}`); if (!r) return fail("Application not found.", 404); const st = ["accepted", "declined"].includes(b.status) ? b.status : "new"; const note = String(b.note || "").trim().slice(0, 1500); const first = String(r.name || "").split(" ")[0] || "there"; if (st !== "new" && b.notify) { let ok = false; if (st === "accepted") { const m = await getJ("contract/meta"); const buf = m ? await store().get("contract/pdf", { type: "arrayBuffer" }) : null; if (!buf) return fail("Upload your blank artist contract at the top of this tab first, so it can be attached."); ok = await sendMail(r.email, "Welcome to Mystry Mart! Your artist agreement", [`Hi ${first},`, "Great news: we loved your application and would be thrilled to have you join the Mystry Mart collective!", "Your artist agreement is attached. Please read it over, sign it, and reply to this email with the signed copy.", "You also have your own artist portal now: log in any time at mystrymart.com/portal with this email address to see your orders, sales and payouts.", ...(note ? [note] : []), "Once we have it back, we'll be in touch about next steps for getting your work into our machines.", "Welcome aboard,", "Victoria, Gene & the Mystry Mart team"], null, { attachments: [{ filename: m.name, content: Buffer.from(buf).toString("base64") }] }); } else { ok = await sendMail(r.email, "Thank you for applying to Mystry Mart", [`Hi ${first},`, "Thank you so much for applying to Mystry Mart and for sharing your work with us. We truly enjoyed getting to know your art.", "We receive far more applications than we have spots in our machines, and we aren't able to offer you a spot right now. This isn't a reflection of your talent, and it's not a forever no.", ...(note ? [note] : []), "Our open call stays open and our roster changes often, so we'd love for you to apply again as your work grows. Keep an eye on our Instagram, @mystrymart, for more upcoming opportunities, or sign up for our newsletter at mystrymart.com so you're the first to hear about them.", "With gratitude,", "Victoria, Gene & the Mystry Mart team"]); } if (!ok) return fail("The email couldn't be sent. Nothing was changed, so please try again."); r.emailedAt = now(); } const prev = r.status; r.status = st; r.decidedAt = now(); r.decidedBy = s.email; r.note = note; await setJ(`app/${r.id}`, r); await syncAppArtist(r, prev); return json(await hqPayload()); } if (a === "agr-del") {
    const id = safeId(b.id);
    if (!(await getJ(`agr/${id}`))) return fail("No agreement on file for this artist.", 404);
    await del(`agrpdf/${id}`); await del(`agr/${id}`);
    return json(await hqPayload());
  }
  if (a === "import") {
    const list = Array.isArray(b.artists) ? b.artists : [];
    const existing = new Set((await artists()).map((x) => x.id));
    let added = 0;
    for (const f of list.slice(0, 500)) {
      const id = safeId(f.id); if (!id || existing.has(id) || !f.name || !f.email) continue;
      await setJ(`artist/${id}`, { id, name: String(f.name).slice(0, 80), studio: String(f.studio || "").slice(0, 80), email: cleanEmail(f.email), handle: String(f.handle || "").slice(0, 60),
        price: Number(f.price) || 0, deal: f.deal === "Wholesale" ? "Wholesale" : "Consignment", photo: typeof f.photo === "string" ? f.photo : "",
        works: Array.isArray(f.works) ? f.works.filter((w) => typeof w === "string").slice(0, 4) : [], active: f.active !== false, added: now() });
      added++;
    }
    return json({ added, ...(await hqPayload()) });
  }
  return fail("Unknown action", 404);
};
