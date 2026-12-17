// Runs automatically every time a Netlify form is submitted.
// Partnership decks submit "deck-unlocks" when someone enters the right access code
// and "deck-log" for a wrong code. This keeps a simple counter per deck for the HQ Decks tab.
import { getStore } from "@netlify/blobs";

const slug = (n) => String(n || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

export default async (req) => {
  let body = {};
  try { body = await req.json(); } catch {}
  const p = body.payload || {};
  const d = p.data || {};
  const form = p.form_name || d["form-name"] || "";
  // "deck-views" comes from the older New Museum private link (/p/nm-52yhshoq); it only fires on a successful open.
  if (form !== "deck-unlocks" && form !== "deck-log" && form !== "deck-views") return new Response("ok");
  const deck = String(d.deck || "").trim().slice(0, 60);
  const ev = form === "deck-views" ? "Unlocked" : String(d.event || "");
  if (!deck || !slug(deck)) return new Response("ok");
  const store = getStore({ name: "portal", consistency: "strong" });
  const key = `deckstat/${slug(deck)}`;
  const st = (await store.get(key, { type: "json" })) || { deck, opens: 0, wrong: 0 };
  const t = Date.parse(p.created_at) || Date.now();
  if (ev === "Unlocked") { st.opens = (st.opens || 0) + 1; st.lastOpen = t; }
  else if (ev === "Wrong code") { st.wrong = (st.wrong || 0) + 1; st.lastWrong = t; }
  else return new Response("ok");
  st.deck = deck;
  await store.setJSON(key, st);
  return new Response("ok");
};
