"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const path = "../integration/server/server/src/services/playerbots/";
const catalog = require(path + "data/bot-progression-fits.json");
const { chooseSlots, quoteCost } = require(path + "playerBotFitResolver")._testing;

test("progression retains Procurer and includes both yield hulls in the mining line", () => {
  for (const raceID of [1, 2, 4, 8]) {
    assert.deepEqual(catalog.fittings.filter(f => f.role === "security" && f.raceID === raceID).map(f => f.tier), [1, 2, 3, 4, 5]);
  }
  const mining = catalog.fittings.filter(f => f.role === "mining");
  assert.deepEqual(mining.map(f => [f.name, f.tier]), [["Venture", 1], ["Procurer", 2], ["Covetor", 2], ["Hulk", 3]]);
  const [covetor, hulk] = mining.slice(2);
  for (const fit of [covetor, hulk]) {
    assert.deepEqual(fit.slots.filter(([, flag]) => flag === 27 || flag === 28), [[17482, 27], [17482, 28]]);
  }
  assert.deepEqual(covetor.slots.filter(([, flag]) => flag >= 11 && flag <= 13), [[22542, 11], [22542, 12], [22542, 13]]);
  assert.ok(covetor.slots.some(([typeID, flag]) => typeID === 4395 && flag === 94));
  assert.deepEqual(covetor.droneTypeIDs, [...Array(5).fill(2454), ...Array(5).fill(10246)]);
  assert.deepEqual(hulk.droneTypeIDs, Array(5).fill(2454));
});

test("Smart AI uses reviewed Covetor and Hulk fits on the fleet branch", () => {
  const { selectPilotLadder } = require(path + "playerBotFitProgression");
  const reviewed = catalog.fittings.filter(fit => fit.role === "mining").map(fit => ({
    ...fit,
    progressionFit: true,
    moduleTypeIDs: fit.slots.map(([typeID]) => typeID),
  }));
  const fleet = Array.from({ length: 64 }, (_, i) =>
    selectPilotLadder(reviewed, { characterID: i + 1, specialty: "mining" }, "mining", 32880, true))
    .find(line => line.some(fit => fit.hullTypeID === 17476));
  assert.ok(fleet);
  assert.deepEqual(fleet.map(fit => fit.name), ["Venture", "Covetor", "Hulk"]);
  for (const fit of fleet.slice(1)) {
    const source = reviewed.find(entry => entry.hullTypeID === fit.hullTypeID);
    assert.equal(fit.id, source.id);
    assert.equal(fit.progressionFit, true);
    assert.deepEqual(fit.moduleTypeIDs, source.moduleTypeIDs);
    assert.deepEqual(fit.droneTypeIDs, source.droneTypeIDs);
  }
});

test("starter command and transport plans preserve the audited roles, holds and burst charges", () => {
  const porpoise = catalog.fittings.find((fit) => fit.id === "porpoise");
  const iteron = catalog.fittings.find((fit) => fit.id === "iteron-mark-v");
  assert.deepEqual([porpoise.role, porpoise.hullTypeID, porpoise.slots.length], ["mining-command", 42244, 13]);
  assert.deepEqual([iteron.role, iteron.hullTypeID, iteron.slots.length], ["trade", 657, 12]);
  assert.deepEqual(porpoise.droneFlights, {
    mining: { typeID: 10246, quantity: 5 }, defense: { typeID: 15508, quantity: 5 },
  });
  assert.deepEqual(porpoise.chargePlan, [[29, 42830], [30, 90733]]);
  assert.ok(porpoise.cargo.some(([typeID, quantity, flag]) => typeID === 16272 && quantity === 12000 && flag === 133));
  assert.equal(new Set(catalog.fittings.map((fit) => fit.id)).size, catalog.fittings.length);
});

test("reviewed frigates and battlecruisers use the same site selector with their own limits", () => {
  const filename = require.resolve(path + "playerBotFitResolver");
  const imported = { exports: {} };
  const requireFromResolver = require("node:module").createRequire(filename);
  const load = vm.runInThisContext(`(function(require, module) { ${fs.readFileSync(filename, "utf8")}\n})`);
  load((id) => id === "../fitting/liveFittingState"
    ? { getRequiredSlotFamily: () => "high" }
    : requireFromResolver(id), imported);
  const { getRungs } = imported.exports;
  const { siteEligibility } = require(path + "playerBotCombatDecisionRuntime");
  const fits = getRungs("security");
  assert.equal(fits.length, 20);
  assert.ok(fits.every((fit) => [fit.minBalance, fit.minEarnedProfit, fit.maxSiteDifficulty,
    fit.maxWaveHostiles, fit.maxWaveThreatScore, fit.maxSiteWaves].every(Number.isFinite)));
  const [frigate, , , battlecruiser] = getRungs("security", 1);
  const wave = { amount: 8, hulls: { destroyer: 6, cruiser: 2 } };
  const medium = { supported: true, difficulty: 3, populationHints: { encounters: [wave] } };
  assert.equal(siteEligibility(medium, frigate).reason, "site-exceeds-fit-tier");
  assert.equal(siteEligibility({ ...medium, difficulty: 1 }, frigate).reason, "site-encounter-load-exceeds-fit");
  assert.equal(siteEligibility(medium, battlecruiser).eligible, true);
  assert.equal(siteEligibility({ ...medium, populationHints: { encounters: Array(11).fill(wave) } },
    battlecruiser).reason, "site-encounter-load-exceeds-fit");
});

test("T2 shortages, prerequisites, fitting limits and price fall back to available Meta or T1", () => {
  const plan = [{ typeID: 483, flagID: 27 }, { typeID: 483, flagID: 28 }, { typeID: 999999, flagID: 11 }];
  const meta = catalog.variants[483].find(id => id !== 482);
  assert.ok(meta);
  const prices = new Map([[482, 400], [meta, 80], [483, 30], [999999, 30]]);
  const options = { budget: 500, compatible: () => true, valid: () => true, cost: type => prices.get(type) ?? Infinity };
  assert.deepEqual(chooseSlots(plan, options).map(s => s.typeID), [482, 482, 999999]);
  for (const rejected of [
    { budget: 150 },
    { compatible: (_base, id) => id !== 482 },
    { valid: fit => !fit.some(s => s.typeID === 482) },
    { cost: type => type === 482 ? Infinity : prices.get(type) ?? Infinity },
  ]) {
    assert.deepEqual(chooseSlots(plan, { ...options, ...rejected }).map(s => s.typeID), [meta, meta, 999999]);
  }
  assert.deepEqual(chooseSlots(plan, { ...options, budget: 65 }).map(s => s.typeID), [483, 483, 999999]);
  assert.equal(chooseSlots(plan, { ...options, budget: 59 }), null);
  assert.deepEqual(plan.map(s => s.typeID), [483, 483, 999999]);
});

test("a large quote must cover the full lot at the combined unit prices", () => {
  const offers = [{ price: 100, quantity: 2 }, { price: 20, quantity: 1 }];
  assert.equal(quoteCost(offers, 0), 0);
  assert.equal(quoteCost(offers, 2), 120);
  assert.equal(quoteCost(offers, 4), Infinity);
});

test("upgrade planning checks the full fitting against the cap before assigning it", () => {
  const source = fs.readFileSync(require.resolve(path + "playerBotOperationRuntime"), "utf8");
  const functions = ["getUpgradePackageNeeds", "planAffordableShipUpgrade"].map(name =>
    source.match(new RegExp(`function ${name}[\\s\\S]*?\\n}`))[0]);
  const stationID = 10;
  const offers = new Map();
  const hangar = new Map();
  let balance = 600_000;
  const setOffers = (typeID, ...lots) => offers.set(typeID, lots.map(([price, quantity]) => ({
    price, quantity, stationID, regionID: 1, ownerID: 2,
  })));
  const planUpgrade = vm.runInNewContext(`${functions.join("\n")}\nplanAffordableShipUpgrade`, {
    findUpgradeMarketStation: () => stationID,
    findReusableUpgradeHull: () => null,
    getCharacterRecord: () => ({}),
    countUpgradeShipParts: () => new Map(),
    getInventory: () => ({ countHangar: (_bot, _station, id) => hangar.get(id) || 0, countCargo: () => 0 }),
    worldData: { getStationByID: () => ({ regionID: 1 }) },
    require(name) {
      return {
        "./playerBotEconomyRuntime": {
          listSellOffers: id => offers.get(id) || [], isJitaStation: () => false, findBestJitaSeedStation: () => 0,
        },
        "./playerBotTradeRuntime": { selectBestAskOutsideJita: () => null },
        "./playerBotFitResolver": { quoteCost },
        "../account/walletState": { getCharacterWallet: () => ({ balance }) },
      }[name];
    },
  });
  const bot = { characterID: 11 };
  const rung = {
    hullTypeID: 1, minBalance: 600_000, moduleTypeIDs: [2, 2], droneTypeIDs: [3],
    fitCargoPlan: [{ typeID: 4, quantity: 100 }],
  };
  setOffers(1, [400_000, 1]);
  setOffers(2, [45_000, 1], [60_000, 1]);
  setOffers(3, [30_000, 1]);
  setOffers(4, [700, 100]);
  assert.equal(planUpgrade(bot, rung), null, "individually affordable items total 605,000 ISK");
  balance = 700_000;
  assert.equal(planUpgrade(bot, rung).estimatedCost, 605_000, "a quote above the old rung cap can be paid");
  hangar.set(2, 1);
  assert.equal(planUpgrade(bot, rung).estimatedCost, 545_000);
  assert.equal(planUpgrade(bot, rung, 500_000), null, "a stricter assignment cap takes precedence");
  setOffers(4, [700, 99]);
  assert.equal(planUpgrade(bot, rung), null, "a partial order cannot cover the fitting's ammunition");
});

test("PvE loot creates sell orders for the collected quantities and pauses after an uncertain result", async () => {
  const source = fs.readFileSync(require.resolve(path + "playerBotOperationRuntime"), "utf8");
  const start = source.indexOf("async function sellMiningOutput(");
  const end = source.indexOf("\n// ---------------------------------------------------------------- ship upgrades", start);
  const stacks = [
    { itemID: 1001, typeID: 71, units: 2 },
    { itemID: 1002, typeID: 71, units: 10 },
    { itemID: 1003, typeID: 72, units: 10 },
    { itemID: 1004, typeID: 73, units: 10 },
  ];
  const calls = [];
  const checkpoints = [];
  const trade = {
    MAX_PLAYERBOT_SELL_ORDER_DAYS: 90,
    async readQuote() { return { success: true, bestBid: { price: 100, quantity: 100 }, bestAsk: { price: 101 } }; },
    async listSellOrder(_name, itemID, units, price) {
      calls.push([itemID, units, price]);
      return itemID === 1004 ? { outcomeUnknown: true, message: "Order result unavailable." } : { success: true, listed: units };
    },
  };
  const context = {
    SELLABLE_CATEGORIES: new Set([7]),
    worldData: {},
    getInventory: () => ({ listHangar: () => stacks, unitsOf: item => item.units }),
    record() {},
    saveOperation(operation) { checkpoints.push(JSON.parse(JSON.stringify(operation))); },
    require(request) {
      if (request === "./playerBotVillagerEconomyRuntime") return { isPlayerManaged: () => false };
      if (request === "./playerBotTradeRuntime") return trade;
      if (request === "./playerBotEconomyRuntime") return { getJitaBidPrice: () => 40 };
      if (request === "./playerBotRegionalMarketRuntime") return { listingPrice: () => 101 };
      if (request === "../inventory/itemTypeRegistry") return { resolveItemByTypeID: () => ({ categoryID: 7, basePrice: 99 }) };
      throw new Error(`Unexpected dependency: ${request}`);
    },
  };
  const sell = vm.runInNewContext(source.slice(start, end) + "\nsellMiningOutput", context);
  const operation = { pveLootListing: { 71: 5, 73: 2 } };
  const settle = () => sell(operation, { characterName: "Test Bot" }, 60011866, operation.pveLootListing);
  assert.equal((await settle()).review, "Order result unavailable.");
  assert.deepEqual(calls, [[1001, 2, 101], [1002, 3, 101], [1004, 2, 101]]);
  assert.deepEqual(checkpoints.map(checkpoint => checkpoint.pendingLootListing?.itemID ?? null),
    [1001, null, 1002, null, 1004]);
  assert.deepEqual(operation.pveLootListing, { 71: 0, 73: 2 });
  assert.match((await settle()).review, /previous loot order was not confirmed/);
  assert.equal(calls.length, 3);
});
