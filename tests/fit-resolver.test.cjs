"use strict";

// Reviewed progression fits and local-market variant resolution
// (playerBotFitResolver): bots buy a reviewed fit, and each slot may take
// a compatible market variant (same slot family, skills met, charges
// compatible, CPU/PG valid) when the template module is not the best buy
// at that station. These tests pin the pure helpers and the catalog
// loading; the operation-runtime wiring is asserted statically.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const ROOT = path.join(__dirname, "..");
const SERVICES = path.join(ROOT, "integration/server/server/src/services/playerbots");
const source = fs.readFileSync(path.join(SERVICES, "playerBotFitResolver.js"), "utf8");
const catalog = JSON.parse(fs.readFileSync(path.join(SERVICES, "data/bot-progression-fits.json"), "utf8"));

const SLOT_FAMILY = { 111: "high", 222: "med", 333: "low", 444: "rig" };

function loadResolver() {
  const fitting = {
    getRequiredSlotFamily: (typeID) => SLOT_FAMILY[Number(typeID)] || null,
  };
  // The real progression module: tier tables must come from its exports,
  // not from a mock (a missing export crashes getRungs on a real server).
  const progression = require(path.join(SERVICES, "playerBotFitProgression.js"));
  assert.ok(progression.COMBAT_TIERS && progression.PIRACY_TIERS, "tier tables are exported");
  assert.ok(progression.MODULE_SUBSTITUTIONS, "module substitutions are exported");
  const services = {
    "./data/bot-progression-fits.json": catalog,
    "../fitting/liveFittingState": fitting,
    "./playerBotFitProgression": progression,
  };
  const module = { exports: {} };
  vm.runInNewContext(source, {
    module,
    require(key) {
      assert.ok(Object.prototype.hasOwnProperty.call(services, key), `Unmocked dependency ${key}`);
      return services[key];
    },
  });
  return module.exports;
}

test("quoteCost buys cheapest offers first and needs the full quantity", () => {
  const resolver = loadResolver();
  const offers = [{ price: 30, quantity: 2 }, { price: 10, quantity: 1 }, { price: 20, quantity: 5 }];
  assert.equal(resolver.quoteCost(offers, 0), 0);
  assert.equal(resolver.quoteCost(offers, 3), 10 + 20 + 20);
  assert.equal(resolver.quoteCost(offers, 9), Infinity);
});

const plain = (value) => JSON.parse(JSON.stringify(value));

test("ensureFitSlotPlan assigns sequential flags per slot family", () => {
  const resolver = loadResolver();
  const plan = plain(resolver._testing.ensureFitSlotPlan({ moduleTypeIDs: [111, 222, 111, 333, 444] }));
  assert.deepEqual(plan, [
    { typeID: 111, flagID: 27, family: "high" },
    { typeID: 222, flagID: 19, family: "med" },
    { typeID: 111, flagID: 28, family: "high" },
    { typeID: 333, flagID: 11, family: "low" },
    { typeID: 444, flagID: 92, family: "rig" },
  ]);
});

test("chooseSlots picks the cheapest compatible variant per slot group within budget", () => {
  const resolver = loadResolver();
  const [baseKey, variants] = Object.entries(catalog.variants).find(([, list]) => Array.isArray(list) && list.length);
  const base = Number(baseKey);
  const variant = Number(variants[0]);
  const plan = [{ typeID: base, flagID: 27 }, { typeID: base, flagID: 28 }];
  const options = { budget: 150, compatible: () => true, valid: () => true, cost: (id, qty) => (id === variant ? 60 : 100) * qty };
  const picked = plain(resolver._testing.chooseSlots(plan, options));
  assert.deepEqual(picked.map((slot) => slot.typeID), [variant, variant]);
  assert.equal(resolver._testing.chooseSlots(plan, { ...options, budget: 110 }), null);
});

test("a fitted variant satisfies its template slot in onlineSlots", () => {
  const resolver = loadResolver();
  const [baseKey, variants] = Object.entries(catalog.variants).find(([, list]) => Array.isArray(list) && list.length);
  const base = Number(baseKey);
  const variant = Number(variants[0]);
  const plan = [{ typeID: base, flagID: 27 }];
  const fitted = [{ typeID: variant, flagID: 27 }];
  assert.deepEqual(resolver.onlineSlots(fitted, plan, () => true), [fitted[0]]);
  assert.deepEqual(resolver.onlineSlots([{ typeID: 999999, flagID: 27 }], plan, () => true), [null]);
});

test("getRungs materializes reviewed fits with slot plans and tier limits", () => {
  const resolver = loadResolver();
  const mining = resolver.getRungs("mining");
  assert.ok(mining.length > 0);
  for (const rung of mining) {
    assert.equal(rung.progressionFit, true);
    assert.ok(Number.isFinite(rung.minBalance), rung.name);
    assert.ok(Number.isFinite(rung.minEarnedProfit), rung.name);
    assert.equal(rung.fitSlotPlan.length, rung.moduleTypeIDs.length, rung.name);
    assert.ok(rung.fitSlotPlan.every((slot) => Number.isInteger(slot.flagID)), rung.name);
  }
  const amarr = resolver.getRungs("security", 4);
  assert.ok(amarr.some((rung) => rung.hullTypeID === 597), "Amarr security includes the Punisher line");
  assert.ok(amarr.every((rung) => rung.raceID === undefined || rung.raceID === 4));
  const trade = resolver.getRungs("trade", 8);
  assert.deepEqual(trade.map((rung) => rung.hullTypeID), [657, 12745, 20187, 28848]);
  assert.ok(trade.every((rung) => rung.progressionFit));
  assert.equal(resolver.getRungs("trade", 1)[0].hullTypeID, 649); // Caldari line starts at the Tayra
  assert.equal(resolver.getRungs("no-such-role").length, 0);
});

test("master fits resolve by roadmap node key and by hull/role", () => {
  const resolver = loadResolver();
  const tristan = resolver.getMasterFitByNodeKey("sec-drone-593");
  assert.ok(tristan, "Tristan master fit exists");
  assert.equal(tristan.hullTypeID, 593);
  assert.equal(tristan.progressionFit, true);
  assert.ok(tristan.fitSlotPlan.some((slot) => slot.family === "rig"), "master fit carries rigs");
  assert.ok(tristan.moduleTypeIDs.includes(4393), "Drone Damage Amplifier I (not the reactive hardener)");
  const drake = resolver.getMasterFitForHull("security", 24698, { doctrine: "missile" });
  assert.equal(drake.name, "Drake");
  assert.equal(resolver.getMasterFitByNodeKey("sec-nope-1"), null);
  assert.equal(resolver.getMasterFitForHull("security", 999999), null);
});

test("a fitted rig satisfies its slot without being online", () => {
  const resolver = loadResolver();
  const plan = [{ typeID: 31788, flagID: 92, family: "rig" }, { typeID: 111, flagID: 27, family: "high" }];
  const fitted = [
    { typeID: 31788, flagID: 92 },
    { typeID: 111, flagID: 27 },
  ];
  const online = resolver.onlineSlots(fitted, plan, () => false);
  assert.deepEqual(plain(online), [fitted[0], null]);
});

test("the operation runtime resolves reviewed fits against the local market", () => {
  const operation = fs.readFileSync(path.join(SERVICES, "playerBotOperationRuntime.js"), "utf8");
  assert.ok(operation.includes("resolveAtStation"), "buy stage resolves variants at the market station");
  assert.ok(operation.includes("Resolved ${changed.length} fitting slots from compatible local market variants."));
  assert.ok(operation.includes('getRungs(role, raceID)'), "trade ladder merges reviewed rungs");
  assert.ok(operation.includes("progressionFitResolved"), "resolution runs once per station");
  const progression = fs.readFileSync(path.join(SERVICES, "playerBotFitProgression.js"), "utf8");
  assert.ok(progression.includes("fit.progressionFit"), "mining fleet branch can take the reviewed fit");
});
