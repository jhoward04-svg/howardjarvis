// Card price lookups for the assistant. The model reads a photo and says what the card is; this module fetches REAL
// market prices for that card, so a price is never something the model made up.
//
// Sources (the first two are free and need no key):
//   - Scryfall           Magic: The Gathering (prices are TCGplayer-derived, updated daily)
//   - Pokémon TCG API    Pokémon (TCGplayer and Cardmarket snapshots); POKEMONTCG_API_KEY is optional (higher limits)
//   - PriceCharting      every game and sports cards, incl. graded prices; needs the PRICECHARTING_TOKEN secret
// Results are market guides for a card in the condition named, not appraisals. Text from these sites is data only.

import { clean } from "./data.js";

const UA = "howardjarvis.app personal assistant (https://howardjarvis.app)";
const enc = encodeURIComponent;
const TIMEOUT_MS = 10_000;

export function normalizeGame(g) {
  const s = String(g || "").toLowerCase();
  if (/pok[eé]mon/.test(s)) return "pokemon";
  if (/magic|mtg|gathering/.test(s)) return "mtg";
  if (/yu-?gi-?oh/.test(s)) return "yugioh";
  if (/sport|baseball|basketball|football|hockey|soccer|nba|nfl|mlb|nhl/.test(s)) return "sports";
  return "other";
}

const money = (v) => (v === null || v === undefined || v === "" || !Number.isFinite(Number(v)) || Number(v) <= 0 ? null : Math.round(Number(v) * 100) / 100);
const dollarsFromCents = (v) => money(Number(v) / 100);
const compact = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== null && v !== undefined));

// One retry on a server error or a dropped connection (these public APIs have the odd bad minute); never on a 4xx.
async function getJson(url, headers = {}, retried = false) {
  let res;
  try { res = await fetch(url, { headers: { "User-Agent": UA, Accept: "application/json", ...headers }, signal: AbortSignal.timeout(TIMEOUT_MS) }); }
  catch (err) { if (retried) throw err; await new Promise((r) => setTimeout(r, 700)); return getJson(url, headers, true); }
  if (res.status === 404) return { notFound: true };
  if (res.status >= 500 && !retried) { await new Promise((r) => setTimeout(r, 700)); return getJson(url, headers, true); }
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

const flat = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
// Does the card a source returned plausibly have the name we asked for? ("Fire // Ice" matches "Fire".)
export const nameMatches = (asked, got) => {
  const a = flat(asked), g = flat(got);
  if (!a || !g) return true;
  return g.includes(a) || a.includes(g) || flat(String(got).split("//")[0]) === a;
};

// ---------- Scryfall (Magic) ----------
const SET_CODE = /^[a-z0-9]{2,6}$/i;

export async function scryfallLookup(env, { name, set, number }) {
  const base = (env.SCRYFALL_BASE_URL || "https://api.scryfall.com").replace(/\/$/, "");
  const code = set && SET_CODE.test(set) ? set.toLowerCase() : "";
  const byName = `${base}/cards/named?fuzzy=${enc(name)}${code ? `&set=${enc(code)}` : ""}`;
  let c = await getJson(code && number ? `${base}/cards/${enc(code)}/${enc(number)}` : byName);
  let warning;
  if (code && number && (c.notFound || !c.name || !nameMatches(name, c.name))) {
    // The set code and number pointed at a different card (or none): trust the name, and say so.
    const wrong = c.name;
    c = await getJson(byName);
    if (!c.notFound && c.name) warning = wrong ? `set ${code.toUpperCase()} #${number} is actually "${wrong}", so this is the "${c.name}" match by name; the number or set may have been misread` : "the set/number gave no card, so this is the match by name";
  }
  if ((c.notFound || !c.name) && code) {                       // the set itself may have been misread: try the name alone
    c = await getJson(`${base}/cards/named?fuzzy=${enc(name)}`);
    if (!c.notFound && c.name) warning = `no "${c.name}" in set ${code.toUpperCase()}, so this is the closest match by name (set may have been misread)`;
  }
  if (c.notFound || !c.name) return [];
  const p = c.prices || {};
  let range;
  if (warning || !(code && number)) {                          // printing not pinned down: show how much the price varies between printings
    try {
      const sr = await getJson(`${base}/cards/search?q=${enc(`!"${String(c.name).replace(/"/g, "")}"`)}&unique=prints&order=usd&dir=desc`);
      const list = Array.isArray(sr.data) ? sr.data : [];
      const priced = list.map((x) => ({ set: x.set_name, number: x.collector_number, usd: money((x.prices || {}).usd) })).filter((x) => x.usd);
      if (priced.length) range = { printings: sr.total_cards || list.length, highest: priced[0], lowest: priced[priced.length - 1], note: "price differs a lot between printings — the set and card number decide which one this is" };
    } catch { /* optional extra */ }
  }
  return [{
    ...(warning ? { warning } : {}),
    ...(range ? { printings_price_range: range } : {}),
    source: "Scryfall (TCGplayer prices, USD)",
    name: c.name, set: c.set_name, set_code: c.set, number: c.collector_number, rarity: c.rarity,
    url: c.scryfall_uri,
    prices: compact({ nonfoil: money(p.usd), foil: money(p.usd_foil), etched: money(p.usd_etched) }),
  }];
}

// ---------- Pokémon TCG API ----------
const escQ = (s) => String(s).replace(/["\\]/g, "");

export async function pokemonLookup(env, { name, set, number }) {
  const base = (env.POKEMONTCG_BASE_URL || "https://api.pokemontcg.io/v2").replace(/\/$/, "");
  const q = `name:"${escQ(name)}"` + (number ? ` number:"${escQ(String(number).split("/")[0])}"` : "");
  const data = await getJson(`${base}/cards?q=${enc(q)}&pageSize=25&orderBy=-set.releaseDate`, env.POKEMONTCG_API_KEY ? { "X-Api-Key": env.POKEMONTCG_API_KEY } : {});
  let cards = Array.isArray(data.data) ? data.data : [];
  let setMatched = true;
  const total = String(number || "").split("/")[1];                // "4/102" also tells us the set's printed size
  if ((set || total) && cards.length) {
    const w = String(set || "").toLowerCase();
    const score = (c) => {
      const sn = String((c.set && c.set.name) || "").toLowerCase();
      return (w && (sn === w || String(c.set && c.set.id).toLowerCase() === w) ? 3 : 0) + (w && sn && (sn.includes(w) || w.includes(sn)) ? 1 : 0) + (total && c.set && String(c.set.printedTotal) === total ? 3 : 0);
    };
    const ranked = cards.map((c, idx) => ({ c, idx, sc: score(c) })).sort((a, b) => b.sc - a.sc || a.idx - b.idx);
    if (ranked[0].sc > 0) cards = ranked.filter((x) => x.sc > 0).map((x) => x.c); else setMatched = false;
  }
  return cards.slice(0, 3).map((c) => {
    const tp = c.tcgplayer && c.tcgplayer.prices ? c.tcgplayer.prices : {};
    const cm = c.cardmarket && c.cardmarket.prices ? c.cardmarket.prices : {};
    const variants = {};
    for (const [k, v] of Object.entries(tp)) variants[k] = compact({ market: money(v.market), low: money(v.low), mid: money(v.mid), high: money(v.high) });
    return {
      source: "Pokémon TCG API (TCGplayer USD, Cardmarket EUR)",
      name: c.name, set: c.set && c.set.name, number: c.number && c.set ? `${c.number}/${c.set.printedTotal}` : c.number, rarity: c.rarity,
      url: c.tcgplayer && c.tcgplayer.url, updated: c.tcgplayer && c.tcgplayer.updatedAt,
      prices: variants,
      cardmarket_eur: compact({ average_sell: money(cm.averageSellPrice), low: money(cm.lowPrice), trend: money(cm.trendPrice) }),
      ...(setMatched ? {} : { note: "the set you gave didn't match; these are the newest prints of that name" }),
    };
  });
}

// ---------- PriceCharting ----------
// Card grades live in fixed price fields (pennies). From PriceCharting's API documentation.
export const PC_FIELDS = [
  ["loose-price", "Ungraded"], ["cib-price", "Grade 7 / 7.5"], ["new-price", "Grade 8 / 8.5"], ["graded-price", "Grade 9"],
  ["box-only-price", "Grade 9.5"], ["manual-only-price", "PSA 10"], ["bgs-10-price", "BGS 10"],
  ["condition-17-price", "CGC 10"], ["condition-18-price", "SGC 10"],
];

// "PSA 10" -> the matching field and label. Several grading companies share a field; the label says which grade.
export function gradeField(grade) {
  const g = String(grade || "").toLowerCase().replace(/\s+/g, " ").trim();
  if (!g || /^(raw|ungraded|none|n\/a)$/.test(g)) return ["loose-price", "Ungraded"];
  const m = g.match(/(psa|bgs|cgc|sgc|beckett|tag|ace)?\s*(\d{1,2}(?:\.\d)?)/);
  if (!m) return null;
  const co = m[1] || "", n = Number(m[2]);
  if (co === "psa" && n === 10) return ["manual-only-price", "PSA 10"];
  if ((co === "bgs" || co === "beckett") && n === 10) return ["bgs-10-price", "BGS 10"];
  if (co === "cgc" && n === 10) return ["condition-17-price", "CGC 10"];
  if (co === "sgc" && n === 10) return ["condition-18-price", "SGC 10"];
  if (n >= 9.5 && n < 10) return ["box-only-price", "Grade 9.5"];
  if (n === 10) return ["manual-only-price", "Grade 10 (PSA 10 price shown)"];
  if (n >= 9) return ["graded-price", "Grade 9"];
  if (n >= 8) return ["new-price", "Grade 8 / 8.5"];
  if (n >= 7) return ["cib-price", "Grade 7 / 7.5"];
  return null;
}

export async function priceChartingLookup(env, { query, grade }) {
  const token = env.PRICECHARTING_TOKEN;
  if (!token) return { error: "PriceCharting isn't connected (add the PRICECHARTING_TOKEN secret)" };
  const base = (env.PRICECHARTING_BASE_URL || "https://www.pricecharting.com").replace(/\/$/, "");
  const list = await getJson(`${base}/api/products?t=${enc(token)}&q=${enc(query)}`);
  const found = Array.isArray(list.products) ? list.products.slice(0, 5) : [];
  const out = [];
  for (const p of found.slice(0, 2)) {                                  // details for the two best matches, one at a time
    const d = await getJson(`${base}/api/product?t=${enc(token)}&id=${enc(p.id)}`);
    if (d.notFound || d.status === "error") continue;
    const prices = {};
    for (const [f, label] of PC_FIELDS) { const v = dollarsFromCents(d[f]); if (v) prices[label] = v; }
    const gf = gradeField(grade);
    out.push({
      source: "PriceCharting (USD)",
      name: d["product-name"] || p["product-name"], set: d["console-name"] || p["console-name"], id: String(p.id),
      url: `${base}/search-products?q=${enc(query)}&type=prices`,
      prices,
      ...(gf ? { requested_grade: gf[1], requested_grade_price: prices[gf[1]] ?? null } : {}),
    });
  }
  const others = found.slice(2).map((p) => `${p["product-name"]} (${p["console-name"]})`);
  if (others.length && out.length) out[out.length - 1].other_possible_matches = others;
  return out;
}

// ---------- the tool ----------
export async function lookupCardPrice(env, input = {}) {
  const i = input && typeof input === "object" ? input : {};
  const name = clean(i.name || i.player, 120);
  if (!name) return { error: "name is required (the card's name, or the player for a sports card)" };
  const game = normalizeGame(i.game);
  const f = { name, set: clean(i.set, 80), number: clean(String(i.number ?? ""), 20).replace(/^#/, ""), grade: clean(i.grade, 30) };
  const query = [name, f.set, f.number ? `#${f.number}` : "", clean(i.year, 12), clean(i.brand, 40), clean(i.variant, 40)].filter(Boolean).join(" ");
  const matches = [], notes = [];
  const attempt = async (label, fn) => {
    try { const r = await fn(); if (Array.isArray(r)) matches.push(...r); else if (r && r.error) notes.push(`${label}: ${r.error}`); }
    catch (err) { notes.push(`${label} couldn't be reached (${err && err.message ? err.message : "error"})`); }
  };

  const graded = f.grade && !/^(raw|ungraded)$/i.test(f.grade);
  let triedPriceCharting = false;
  const viaPriceCharting = () => { triedPriceCharting = true; return attempt("PriceCharting", () => priceChartingLookup(env, { query, grade: f.grade })); };
  if (game === "mtg") await attempt("Scryfall", () => scryfallLookup(env, f));
  else if (game === "pokemon") await attempt("Pokémon TCG API", () => pokemonLookup(env, f));
  if (game === "pokemon" || game === "mtg") {
    if (env.PRICECHARTING_TOKEN && (graded || (game === "pokemon" && !matches.length))) await viaPriceCharting();   // graded prices, or a backup when the free source is down
    else if (graded) notes.push("graded prices need PriceCharting (PRICECHARTING_TOKEN isn't set), so only raw prices are shown");
  } else {
    await viaPriceCharting();
  }

  if (!matches.length) {
    if (game !== "mtg" && game !== "pokemon" && !env.PRICECHARTING_TOKEN) return { error: "Pricing this kind of card needs PriceCharting, which isn't connected yet (the PRICECHARTING_TOKEN secret). I can still identify the card from the photo." };
    return { matches: [], searched: query, game, notes: notes.concat("no matching card found — check the name, set and number, or ask for a clearer photo of the card's number line") };
  }
  return {
    source_note: "Market guide prices from public price sources — not an appraisal. Condition and grade move prices a lot.",
    searched: query, game, matches, ...(notes.length ? { notes } : {}),
  };
}
