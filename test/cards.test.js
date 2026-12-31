import { describe, it, expect } from "vitest";
import { runTool, CLIENT_TOOLS, buildSystemPrompt } from "../src/brain.js";
import { normalizeGame, gradeField, nameMatches, lookupCardPrice, scryfallLookup, pokemonLookup, priceChartingLookup } from "../src/cards.js";

const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
async function withFetch(impl, fn) { const real = globalThis.fetch; const calls = []; globalThis.fetch = async (u, init) => { calls.push(String(u)); return impl(String(u), init); }; try { return [await fn(), calls]; } finally { globalThis.fetch = real; } }

describe("card helpers", () => {
  it("recognises games", () => {
    expect(normalizeGame("Pokémon TCG")).toBe("pokemon");
    expect(normalizeGame("Magic: The Gathering")).toBe("mtg");
    expect(normalizeGame("Yu-Gi-Oh!")).toBe("yugioh");
    expect(normalizeGame("baseball")).toBe("sports");
    expect(normalizeGame("Flesh and Blood")).toBe("other");
  });
  it("maps grades to PriceCharting fields", () => {
    expect(gradeField("PSA 10")).toEqual(["manual-only-price", "PSA 10"]);
    expect(gradeField("BGS 10")[0]).toBe("bgs-10-price");
    expect(gradeField("CGC 10")[0]).toBe("condition-17-price");
    expect(gradeField("SGC 10")[0]).toBe("condition-18-price");
    expect(gradeField("BGS 9.5")[0]).toBe("box-only-price");
    expect(gradeField("PSA 9")[0]).toBe("graded-price");
    expect(gradeField("PSA 8")[0]).toBe("new-price");
    expect(gradeField("PSA 7")[0]).toBe("cib-price");
    expect(gradeField("raw")[0]).toBe("loose-price");
    expect(gradeField("PSA 3")).toBeNull();
    expect(gradeField("whatever")).toBeNull();
  });
});

describe("card price sources", () => {
  it("warns and falls back to the name when set and number point at a different card", async () => {
    const impl = (u) => u.includes("/cards/2xm/129") ? json({ name: "Grim Lavamancer", set: "2xm", set_name: "Double Masters", collector_number: "129", prices: { usd: "0.34" } })
      : json({ name: "Lightning Bolt", set: "2xm", set_name: "Double Masters", collector_number: "121", prices: { usd: "2.10" } });
    const [r, calls] = await withFetch(impl, () => scryfallLookup({}, { name: "Lightning Bolt", set: "2xm", number: "129" }));
    expect(calls).toHaveLength(3);          // number lookup, name lookup, printings range
    expect(r[0].name).toBe("Lightning Bolt");
    expect(r[0].warning).toContain("Grim Lavamancer");
    const impl2 = (u) => u.includes("set=zzz") ? json({}, 404) : json({ name: "Lightning Bolt", set: "m11", set_name: "Magic 2011", collector_number: "149", prices: { usd: "1.00" } });
    const [r2] = await withFetch(impl2, () => scryfallLookup({}, { name: "Lightning Bolt", set: "zzz" }));
    expect(r2[0].warning).toContain("closest match by name");
    expect(nameMatches("Fire", "Fire // Ice")).toBe(true);
    expect(nameMatches("Lightning Bolt", "Grim Lavamancer")).toBe(false);
  });
  it("retries a server error once, but not a client error", async () => {
    let n = 0;
    const [r] = await withFetch(() => (++n === 1 ? json({}, 502) : json({ data: [] })), () => pokemonLookup({}, { name: "Pikachu" }));
    expect(n).toBe(2); expect(r).toEqual([]);
    let m = 0;
    await expect(withFetch(() => { m++; return json({}, 403); }, () => pokemonLookup({}, { name: "Pikachu" }))).rejects.toThrow("HTTP 403");
    expect(m).toBe(1);
  });
  it("reads Scryfall prices, dropping empty ones", async () => {
    const [r, calls] = await withFetch((u) => u.includes("/cards/search") ? json({ total_cards: 3, data: [{ set_name: "Alpha", collector_number: "161", prices: { usd: "412.50" } }, { set_name: "M11", collector_number: "149", prices: { usd: "1.00" } }] }) : json({ name: "Lightning Bolt", set: "lea", set_name: "Limited Edition Alpha", collector_number: "161", rarity: "common", scryfall_uri: "https://scryfall.com/card/lea/161", prices: { usd: "412.50", usd_foil: null, usd_etched: null } }), () => scryfallLookup({}, { name: "lightning bolt", set: "lea", number: "161" }));
    expect(calls[0]).toContain("/cards/lea/161");
    expect(r[0].prices).toEqual({ nonfoil: 412.5 });
    const [none] = await withFetch(() => json({ object: "error" }, 404), () => scryfallLookup({}, { name: "zzz" }));
    expect(none).toEqual([]);
  });
  it("reads the Pokémon TCG API and prefers the matching set", async () => {
    const card = (id, set, price) => ({ id, name: "Charizard", number: "4", rarity: "Rare Holo", set: { id, name: set, printedTotal: 102 }, tcgplayer: { url: "https://prices.example/" + id, updatedAt: "2026/12/30", prices: { holofoil: { low: 200, mid: 350, high: 900, market: price } } }, cardmarket: { prices: { averageSellPrice: 300, lowPrice: 250, trendPrice: 310 } } });
    const [r, calls] = await withFetch(() => json({ data: [card("base2", "Jungle", 10), card("base1", "Base", 355.5)] }), () => pokemonLookup({ POKEMONTCG_API_KEY: "k" }, { name: "Charizard", set: "Base", number: "4/102" }));
    expect(decodeURIComponent(calls[0])).toContain('name:"Charizard" number:"4"');
    expect(r[0].set).toBe("Base");
    expect(r[0].prices.holofoil.market).toBe(355.5);
    const [r2] = await withFetch(() => json({ data: [card("base4", "Base Set 2", 417.78), card("base1", "Base", 355.5)] }), () => pokemonLookup({}, { name: "Charizard", set: "Base", number: "4/102" }));
    expect(r2.map((x) => x.set)).toEqual(["Base", "Base Set 2"]);      // exact set + printed total beat a loose match
    expect(r[0].number).toBe("4/102");
    expect(r[0].cardmarket_eur.trend).toBe(310);
  });
  it("reads PriceCharting (pennies to dollars) and picks the requested grade", async () => {
    const impl = (u) => u.includes("/api/products") ? json({ status: "success", products: [{ id: "111", "product-name": "Charizard #4", "console-name": "Pokemon Base Set" }, { id: "222", "product-name": "Charizard #4", "console-name": "Pokemon Japanese Base Set" }, { id: "333", "product-name": "Charizard #4", "console-name": "Pokemon Promo" }] })
      : json({ status: "success", "product-name": "Charizard #4", "console-name": "Pokemon Base Set", "loose-price": 35000, "graded-price": 120000, "manual-only-price": 890000, "box-only-price": 0 });
    const [r, calls] = await withFetch(impl, () => priceChartingLookup({ PRICECHARTING_TOKEN: "tok" }, { query: "Charizard #4 Base", grade: "PSA 10" }));
    expect(calls.length).toBe(3);                       // one search + details for the two best matches
    expect(r[0].prices).toEqual({ Ungraded: 350, "Grade 9": 1200, "PSA 10": 8900 });
    expect(r[0].requested_grade).toBe("PSA 10");
    expect(r[0].requested_grade_price).toBe(8900);
    expect(r[1].other_possible_matches[0]).toContain("Promo");
    expect((await priceChartingLookup({}, { query: "x" })).error).toContain("PRICECHARTING_TOKEN");
  });
});

describe("lookup_card_price tool", () => {
  it("routes by game and explains what is missing", async () => {
    expect((await lookupCardPrice({}, {})).error).toContain("name is required");
    const [noKey] = await withFetch(() => json({}), () => lookupCardPrice({}, { name: "Michael Jordan", game: "basketball", year: "1986", brand: "Fleer" }));
    expect(noKey.error).toContain("PRICECHARTING_TOKEN");
    const [gradedNoKey] = await withFetch(() => json({ name: "Bolt", set_name: "A", prices: { usd: "1.00" } }), () => lookupCardPrice({}, { name: "Bolt", game: "Magic", grade: "PSA 10" }));
    expect(gradedNoKey.matches).toHaveLength(1);
    expect(gradedNoKey.notes.join(" ")).toContain("graded prices need PriceCharting");
    const [sports, calls] = await withFetch((u) => u.includes("/api/products") ? json({ products: [{ id: "9", "product-name": "Michael Jordan #57", "console-name": "Basketball Cards 1986 Fleer" }] }) : json({ status: "success", "product-name": "Michael Jordan #57", "console-name": "Basketball Cards 1986 Fleer", "loose-price": 400000 }), () => lookupCardPrice({ PRICECHARTING_TOKEN: "t" }, { name: "Michael Jordan", game: "basketball", number: "57", year: "1986", brand: "Fleer" }));
    expect(decodeURIComponent(calls[0])).toContain("Michael Jordan #57 1986 Fleer");
    expect(sports.matches[0].prices.Ungraded).toBe(4000);
    expect(sports.source_note).toContain("not an appraisal");
  });
  it("falls back to PriceCharting for Pokémon when the free source is down and a token exists", async () => {
    const impl = (u) => u.includes("pokemontcg") ? json({}, 502) : u.includes("/api/products") ? json({ products: [{ id: "1", "product-name": "Pikachu #58", "console-name": "Pokemon Base Set" }] }) : json({ status: "success", "product-name": "Pikachu #58", "console-name": "Pokemon Base Set", "loose-price": 450 });
    const [r] = await withFetch(impl, () => lookupCardPrice({ PRICECHARTING_TOKEN: "t", POKEMONTCG_BASE_URL: "https://api.pokemontcg.io/v2" }, { name: "Pikachu", game: "pokemon", number: "58" }));
    expect(r.matches[0].prices.Ungraded).toBe(4.5);
    expect(r.notes.join(" ")).toContain("HTTP 502");
  });
  it("degrades gracefully when a source is down", async () => {
    const [r] = await withFetch(() => { throw new Error("offline"); }, () => lookupCardPrice({}, { name: "Pikachu", game: "pokemon" }));
    expect(r.matches).toEqual([]);
    expect(r.notes.join(" ")).toContain("couldn't be reached");
  });
});

describe("card tool wiring", () => {
  it("is offered to the model, dispatched by runTool, and covered by the system prompt", async () => {
    expect(CLIENT_TOOLS.some((x) => x.name === "lookup_card_price")).toBe(true);
    expect(buildSystemPrompt([], [], "2026-12-31", {})).toContain("lookup_card_price");
    const [r] = await withFetch(() => json({ name: "Sol Ring", set: "c21", set_name: "Commander 2021", collector_number: "263", prices: { usd: "1.50" } }), () => runTool({}, "lookup_card_price", { name: "Sol Ring", game: "mtg", set: "c21", number: "263" }));
    expect(r.matches[0].prices.nonfoil).toBe(1.5);
  });
  it("shows the spread between printings when the printing isn't pinned down", async () => {
    const impl = (u) => u.includes("/cards/search") ? json({ total_cards: 2, data: [{ set_name: "Alpha", collector_number: "161", prices: { usd: "400.00" } }, { set_name: "M11", collector_number: "149", prices: { usd: "1.00" } }] }) : json({ name: "Lightning Bolt", set: "m11", set_name: "Magic 2011", collector_number: "149", prices: { usd: "1.00" } });
    const [r] = await withFetch(impl, () => scryfallLookup({}, { name: "Lightning Bolt" }));
    expect(r[0].printings_price_range.highest.usd).toBe(400);
    expect(r[0].printings_price_range.lowest.set).toBe("M11");
  });
});
