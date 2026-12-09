"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const Module = require("node:module");
const fs = require("node:fs");
const vm = require("node:vm");
const root = "../integration/server/server/src/";
const bots = root + "services/playerbots/";
const { rollIndustrialLoot } = require(root + "space/npc/npcIndustryLoot");
const production = require(bots + "playerBotProductionDemand");
const blueprintLoot = require(bots + "playerBotBlueprintLoot");
const procurement = require(bots + "playerBotCorporateProcurement");
const sharedStock = require(bots + "playerBotIndustryStock");

test("landed stock replaces only the covered production quantity", () => {
  const lot = { stationID: 60003760, price: 90, deliveredUnit: 105 };
  assert.deepEqual(production.chooseSupply(10, 100, 0.1, []).build, 10);
  const full = production.chooseSupply(10, 100, 0.1, [{...lot, quantity: 10}]);
  assert.equal(full.build, 0);
  assert.equal(full.buy[0].maxPrice, 95);
  const partial = production.chooseSupply(10, 100, 0.1,
    [{...lot, quantity: 4}, {...lot, quantity: 99, deliveredUnit: 120}]);
  assert.equal(partial.buy[0].quantity, 4);
  assert.equal(partial.buy.length, 1);
  assert.equal(partial.build, 6);
  assert.ok(production.lockMarkup(30, () => 0.25) > production.lockMarkup(0, () => 0.25));
});

test("available inventory separates held inputs, installed products, bids and freight", () => {
  const counts = sharedStock.committedStock(
    {34: 10, 216: 4},
    [{status: "running", industryJobID: 1, productTypeID: 216, runs: 1, outputPerRun: 100, materials: [{typeID: 34, quantity: 3}]},
      {status: "claimed", productTypeID: 2454, runs: 2, outputPerRun: 1, materials: [{typeID: 34, quantity: 6}]}],
    [{bid: true, type_id: 2454, vol_remaining: 3}, {bid: false, type_id: 216, vol_remaining: 27}],
    [],
    [{loaded: [{typeID: 216, quantity: 2}, {typeID: 216, quantity: 5, delivered: true}]}],
  );
  assert.deepEqual(counts, {free: {34: 4, 216: 4}, incoming: {216: 102, 2454: 5}});
});

async function withDependencies(dependencies, run) {
  const original = Module._load;
  Module._load = function (request, ...args) {
    return Object.hasOwn(dependencies, request) ? dependencies[request] : original.call(this, request, ...args);
  };
  try { return await run(); } finally { Module._load = original; }
}

test("cross-station Covetor procurement uses its 3750 m3 packaged volume", async () => {
  const keepstar = 1030000000000;
  await withDependencies({
    "./playerBotEconomyRuntime": { listSellOffers: () => [{ stationID: keepstar, ownerID: 8, price: 100, quantity: 3 }] },
    "../../space/worldData": {
      getStationByID: id => id === 10 ? { solarSystemID: 20 } : null,
      getStructureByID: id => id === keepstar ? { solarSystemID: 21 } : null,
    },
    "./playerBotRegionPolicy": { isSystemAllowed: () => true },
    "./playerBotHomeBaseRuntime": { jumpsBetween: () => 1 },
    "./playerBotRegionalMarketRuntime": { tripCost: (_jumps, volume) => volume / 100 },
    "../inventory/itemTypeRegistry": { resolveItemByTypeID: () => ({ volume: 150_000 }) },
    "../inventory/itemStore": { getPackagedVolumeForType: id => { assert.equal(id, 17476); return 3750; } },
  }, () => {
    assert.deepEqual(production.landedOffers(7, 10, 17476, 3), [
      { stationID: keepstar, quantity: 2, price: 100, deliveredUnit: 137.5 },
    ]);
  });
});

test("Blacked can issue one packaged hull from its designated division only", async () => {
  const stationID = 1030000000000;
  const operationID = "OP44";
  const bot = { characterID: 4, corporationID: 77 };
  const items = [
    { itemID: 1, typeID: 17476, categoryID: 6, flagID: 117, singleton: 0, ownerID: 77, locationID: 90, stacksize: 1 },
    { itemID: 2, typeID: 17476, categoryID: 6, flagID: 120, singleton: 1, ownerID: 77, locationID: 90 },
    { itemID: 3, typeID: 17476, categoryID: 6, flagID: 120, singleton: 0, ownerID: 77, locationID: 90, stacksize: 2 },
  ];
  let docked = stationID;
  let transfers = 0;
  await withDependencies({
    "./playerBotVillagerEconomyRuntime": { isPlayerManaged: id => id === 77 },
    "../../gameStore": { read: () => ({ data: { stationID, division: 6 } }) },
    "./playerBotCorpHangarRuntime": { officeAt: () => ({ officeID: 90 }), officeLocationID: row => row.officeID },
    "./playerBotSpaceRuntime": { getActorSession: () => ({ corporationID: 77, structureID: docked }) },
    "../industry/industryConstants": { ITEM_FLAG_CORP_HANGAR_1: 115 },
    "../inventory/itemTypeRegistry": { resolveItemByTypeID: id => ({ categoryID: id === 17476 ? 6 : 7 }) },
    "../inventory/itemStore": {
      ITEM_FLAGS: { HANGAR: 4 },
      listOwnedItems: () => items,
      findItemById: id => items.find(item => item.itemID === id),
      getIdempotentGrantReceipt: () => ({ success: true, data: null }),
      transferItemToOwnerLocationIdempotent(id, ownerID, locationID, flagID, units, options) {
        assert.deepEqual([id, ownerID, locationID, flagID, units, options.receiptKey],
          [3, 4, stationID, 4, 1, `playerbot-hull-supply:${operationID}`]);
        transfers += 1;
        return { success: true, data: { changes: [{ item: { itemID: 4, ownerID } }] } };
      },
    },
  }, () => {
    assert.equal(sharedStock.playerHullOffer(bot, 17482), null);
    assert.equal(sharedStock.playerHullOffer({ ...bot, corporationID: 78 }, 17476), null);
    const source = sharedStock.playerHullOffer(bot, 17476);
    assert.equal(source.itemID, 3);
    docked = 10;
    assert.equal(sharedStock.issuePlayerHull(bot, 17476, source, operationID), null);
    docked = stationID;
    assert.equal(sharedStock.issuePlayerHull(bot, 17476, source, operationID).itemID, 4);
    assert.equal(transfers, 1);
  });
});

test("autonomous corporations prefer division 6 for hulls and do not issue its other goods", async () => {
  const bot = { characterID: 4, corporationID: 77 };
  const items = [
    { itemID: 1, typeID: 17476, categoryID: 6, flagID: 117, ownerID: 77, locationID: 90, stacksize: 1 },
    { itemID: 2, typeID: 17476, categoryID: 6, flagID: 120, ownerID: 77, locationID: 90, stacksize: 2 },
    { itemID: 3, typeID: 17482, categoryID: 7, flagID: 120, ownerID: 77, locationID: 90, stacksize: 1 },
  ];
  await withDependencies({
    "./playerBotVillagerEconomyRuntime": { enabled: () => true, isPlayerManaged: () => false },
    "./playerBotCorpHangarRuntime": {
      DIVISIONS: { ship: 6 }, isBotRun: () => true, officeAt: () => ({ officeID: 90 }), officeLocationID: row => row.officeID,
    },
    "./playerBotIndustryChainRuntime": { getPlan: () => null },
    "./playerBotSpaceRuntime": { getActorSession: () => ({ corporationID: 77, stationID: 10 }) },
    "../industry/industryConstants": { ITEM_FLAG_CORP_HANGAR_1: 115 },
    "../inventory/itemStore": {
      ITEM_FLAGS: { HANGAR: 4 },
      listOwnedItems: (_id, { typeID }) => items.filter(item => item.typeID === typeID),
      findItemById: id => items.find(item => item.itemID === id),
      transferItemToOwnerLocation(id) {
        assert.equal(id, 2);
        return { success: true, data: { changes: [{ item: { itemID: 20, ownerID: 4, locationID: 10 } }] } };
      },
    },
  }, () => {
    assert.equal(sharedStock.countIssueStock(bot, 10, 17476), 3);
    assert.equal(sharedStock.countIssueStock(bot, 10, 17482), 0);
    assert.equal(sharedStock.issue(bot, 10, 17476, 1).itemID, 20);
  });
});

test("industrial loot is limited to processed recipe inputs and finite copies on rare NPCs", () => {
  const base = { npcTypeID: 1, random: () => 0 };
  assert.deepEqual(rollIndustrialLoot({ ...base, npcGroupName: "Asteroid Guristas Cruiser" }), []);
  assert.deepEqual(rollIndustrialLoot({ ...base, npcGroupName: "Asteroid Guristas Hauler" }), [{ typeID: 9834, quantity: 1 }]);
  assert.deepEqual(rollIndustrialLoot({ ...base, npcGroupName: "Asteroid Guristas Commander Cruiser" }, new Set([9834, 2405])), [
    { typeID: 9848, quantity: 1 },
    { typeID: 2457, quantity: 1, licensedRuns: 2, materialEfficiency: 0, timeEfficiency: 0 },
  ]);
  assert.deepEqual(rollIndustrialLoot({ ...base, npcGroupName: "Deadspace Overseer Cruiser", random: () => 0.95 }), []);
});

test("forecast demand uses current ammo requests, available sell stock and existing jobs", async () => {
  const ammo = 210;
  const stationID = 10;
  const market = new Map([[ammo, [{ stationID, quantity: 50, price: 10 }, { stationID: 20, quantity: 1000, price: 5 }]]]);
  await withDependencies({
    "./playerBotEconomyRuntime": { listSellOffers: typeID => market.get(typeID) || [], isJitaStation: id => id === 20 },
    "./playerBotRegionalMarketRuntime": { priceCeiling: () => 5.1 },
    "../industry/industryStaticData": { getBlueprintDefinitionByTypeID: () => ({ activities: { manufacturing: { products: [{ quantity: 100 }] } } }) },
  }, () => {
    production.recordReplenishment(1001, stationID, ammo, 2000, 1);
    production.recordReplenishment(1001, stationID, ammo, 2000, 2);
    const cycles = [{ characterID: 1, stationID, productTypeID: ammo, blueprintTypeID: 811, runs: 3 }];
    assert.equal(production.demandAt(stationID, cycles, 2, 3).missing.get(ammo), 1650);
    const venture = 32880;
    const miner = 483;
    const kit = [{ typeID: venture, quantity: 1 }, { typeID: miner, quantity: 2 }];
    production.recordVentureKitDemand(101, stationID, kit, 3);
    production.recordVentureKitDemand(101, stationID, kit, 3);
    production.recordVentureKitDemand(102, stationID, kit, 3);
    market.set(venture, [{ stationID, quantity: 1, price: 500 }]);
    assert.equal(production.demandAt(stationID, cycles, 2, 3).venture.get(venture), 1);
    assert.equal(production.demandAt(stationID, cycles, 2, 3).venture.get(miner), 4);
    production.clearVentureKitDemand(101);
    assert.equal(production.demandAt(stationID, cycles, 2, 3).venture.has(venture), false);
    production.clearVentureKitDemand(102);
    assert.equal(production.quoteInputs([{ typeID: ammo, quantity: 30 }], stationID), 153);
    assert.equal(production.quoteInputs([{ typeID: ammo, quantity: 60 }], stationID), 306);
    assert.equal(production.lotCost([{ price: 3, quantity: 3 }, { price: 1, quantity: 2 }], 4), 8);
    assert.equal(production.lotCost([{ price: 1, quantity: 2 }], 3), null);
  });
});

test("manufactured goods reach local sale when no regional buyer is selected", async () => {
  const source = fs.readFileSync(require.resolve(bots + "playerBotIndustryCycleRuntime"), "utf8");
  const start = source.indexOf("async function stepSell(");
  const end = source.indexOf("const STAGES =", start);
  const stack = { itemID: 44, stacksize: 5 };
  const quoteChecks = [];
  const order = { order_id: 2, vol_remaining: 5, price: 6500 };
  let units = 5;
  let listed = false;
  let destination = null;
  const stepSell = vm.runInNewContext(source.slice(start, end) + "\nstepSell", {
    require(id) {
      if (id === "./playerBotEconomyRuntime") return {
        isJitaStation: () => false,
        listOpenSellOrders: () => ({ success: true, orders: listed ? [order] : [] }),
      };
      if (id === "./playerBotOperationRuntime") return { findBestRegionalSaleStation: () => destination };
      if (id === "./playerBotRegionalMarketRuntime") return { listingPrice: () => order.price };
      if (id === "./playerBotTradeRuntime") return { MAX_PLAYERBOT_SELL_ORDER_DAYS: 90 };
      throw new Error(id);
    },
    getTrade: () => ({
      readQuote: async (_name, typeID) => {
        quoteChecks.push(typeID);
        return { success: true, bestBid: null };
      },
      listSellOrder: async (_name, itemID, _quantity, price) => {
        assert.equal(itemID, stack.itemID);
        assert.equal(price, order.price);
        units = 0;
        listed = true;
        return { success: true, orderID: order.order_id, listed: stack.stacksize };
      },
    }),
    listCycleItems: () => units ? [stack] : [],
    getSellFloor: () => 5000,
    getCycleAssetOwnerID: cycle => cycle.characterID,
    countUnits: () => units,
    getCycleBalance: () => 100000,
    getCycleMarketTransactions: () => [],
    getCycleWalletJournal: () => [],
    getCycleTradeOptions: () => ({}),
    normalizeListingOrderSnapshot: orders => orders,
    roundIsk: amount => amount,
    rememberCorporateListing() {},
    saveCycle() {},
    record() {},
    finishWithCorpShare: () => ({ done: true }),
    STEP_DELAY_MS: 5000,
  });
  const cycle = { characterID: 1, stationID: 100, productTypeID: 242, ledger: {} };
  const bot = { characterName: "Aria Lee" };
  assert.equal((await stepSell(cycle, bot)).done, true);
  assert.equal(cycle.saleRouteAttempted, true);
  assert.deepEqual(quoteChecks, [242]);
  assert.equal(cycle.ledger.unitsListed, 5);
  assert.equal(cycle.pending, null);

  units = 5;
  destination = { stationID: 101, expectedProceeds: 40000 };
  const routedCycle = { characterID: 1, stationID: 100, productTypeID: 242, ledger: {} };
  assert.equal((await stepSell(routedCycle, bot)).delayMs, 5000);
  assert.equal(routedCycle.saleRoute.destinationStationID, 101);
  assert.deepEqual(quoteChecks, [242]);
});

test("a repriced industry listing recovers only the original stack in that order's escrow", () => {
  const source = fs.readFileSync(require.resolve(bots + "playerBotIndustryCycleRuntime"), "utf8");
  const start = source.indexOf("function matchesRepricedListing(");
  const end = source.indexOf("function reconcilePendingListing(", start);
  const order = { order_id: 8, price: 105.5, vol_entered: 500, vol_remaining: 500,
    issued_at: "2026-11-28T00:41:41.500Z" };
  const pending = { itemID: 44, price: 539, startedAt: "2026-11-28T00:41:41.000Z" };
  const cycle = { characterID: 12, stationID: 99, productTypeID: 210 };
  const escrow = { escrowType: "sell", escrowState: "active", sourceOwnerId: 12,
    stationId: 99, typeId: 210, escrowLocationID: 9008, remainingQuantity: 500 };
  const item = { ownerID: 12, locationID: 9008, typeID: 210, stacksize: 500 };
  const matches = vm.runInNewContext(source.slice(start, end) + "\nmatchesRepricedListing", {
    getCycleAssetOwnerID: () => 12,
    itemStore: { findItemById: id => id === 44 ? item : null },
    require: () => ({ getEscrowRecord: id => id === 8 ? escrow : null }),
  });
  assert.equal(matches(cycle, pending, order), true);
  assert.equal(matches(cycle, { ...pending, itemID: 45 }, order), false);
  assert.equal(matches(cycle, pending, { ...order, vol_remaining: 450 }), false);
  assert.equal(matches(cycle, pending, { ...order, issued_at: "2026-11-28T00:49:00Z" }), false);
  item.locationID = 9009;
  assert.equal(matches(cycle, pending, order), false);
});

test("only newly looted BPC instances go into the industry office once", async () => {
  const stationID = 60001001;
  const itemID = 100;
  const expectedBlueprint = { original: false, runsRemaining: 2, materialEfficiency: 0, timeEfficiency: 0 };
  const item = { itemID, typeID: 2405, ownerID: 1, categoryID: 9, singleton: 2, blueprintState: expectedBlueprint };
  const unrelated = { ...item, itemID: 101 };
  const operation = { operationID: "PVE001", corporationID: 9001, pveLootBlueprintIDs: [itemID], blueprintDepotStationID: stationID };
  const attempts = [];
  const saves = [];
  await withDependencies({
    "../character/characterState": { getCharacterRecord: () => ({ corporationID: 9001, stationID }) },
    "./playerBotCorpHangarRuntime": { DIVISIONS: { industry: 3 }, officeAt: () => ({ officeID: 7001 }), officeLocationID: row => row.officeID },
    "../industry/industryConstants": { ITEM_FLAG_CORP_HANGAR_1: 115 },
    "../industry/industryAccess": { canTakeFromCorporationHangarDivision: () => true },
    "../inventory/itemStore": {
      transferItemToOwnerLocationIdempotent(id, ownerID, locationID, flagID, _quantity, options) {
        attempts.push({ id, ownerID, locationID, flagID, receipt: options.receiptKey });
        return { success: true };
      },
    },
  }, async () => {
    const kit = {
      travelToStation: async () => null, space: { getActorSession: () => ({}) },
      inventory: { listCargo: () => [item, unrelated] },
      record() {},
      save: op => saves.push([...op.pveLootBlueprintIDs]),
    };
    await blueprintLoot.deposit(operation, { characterID: 1 }, kit);
    await blueprintLoot.deposit(operation, { characterID: 1 }, kit);
  });
  assert.deepEqual(attempts, [{ id: itemID, ownerID: 9001, locationID: 7001, flagID: 117, receipt: "playerbot-blueprint-loot:PVE001:100" }]);
  assert.deepEqual(saves, [[]]);
  assert.deepEqual(item.blueprintState, expectedBlueprint);
});

test("corporation manufacturing plans demand against available copies, their runs and the real job quote", () => {
  const source = fs.readFileSync(require.resolve(bots + "playerBotIndustryCycleRuntime"), "utf8");
  const start = source.indexOf("function planCorporationProduction(");
  const end = source.indexOf("\nfunction mayPurchaseCorporationStock(", start);
  const requested = [{ itemID: 100, typeID: 2405 }, { itemID: 101, typeID: 2405 }, { itemID: 102, typeID: 2405 }];
  const calls = [];
  const args = {
    require(path) {
      if (path === "../industry/industryConstants") return { INDUSTRY_ACTIVITY: { MANUFACTURING: 1 } };
      if (path === "./playerBotProductionDemand") return { demandAt: () => ({ missing: new Map([[2404, 10]]), venture: new Map() }) };
      throw new Error(path);
    },
    getCharacterRecord: () => ({ stationID: 6, corporationID: 7 }),
    getSpace: () => ({ getActorSession: () => ({}) }),
    getFacilityPayloadByID: () => ({ activities: { 1: true } }),
    listCycleItems: () => requested.map(item => ({ ...item, categoryID: 9, singleton: 2 })),
    getCycleBalance: () => 300,
    listActiveCycles: () => [{ reservedBlueprintItemID: 100, assetOwnerID: 7 }],
    getIndustry: () => ({ getBlueprintByItemID: id => ({ itemID: id, typeID: 2405, original: false, runs: 2 }) }),
    getBlueprintDefinitionByTypeID: () => ({ activities: { manufacturing: { products: [{ typeID: 2404, quantity: 1 }] } } }),
    getIndustryPolicy: () => ({
      getManufacturingContext(_bot, id, runs) {
        calls.push([id, runs]);
        return id === 101 && runs === 2
          ? { success: false } : { success: true, quote: { totalCost: 80 } };
      },
    }),
    manufacturingMargin: cycle => ({ profit: 50 * cycle.runs }),
    corporateMaterialQuote: context => context.success ? context.quote : null,
    mayPurchaseCorporationStock: () => true,
  };
  const plan = vm.runInNewContext(source.slice(start, end) + "\nplanCorporationProduction", args)({ characterID: 1 }, 5, 1000);
  assert.deepEqual(calls, [[101, 2], [101, 1], [102, 2]]);
  assert.equal(plan.blueprintItemID, 102);
  assert.equal(plan.runs, 2);
  assert.equal(plan.maxSpend, 300);
});

test("corporate restock values the whole purchase and pauses when Jita has no quote", async () => {
  const offers = new Map([[9834, [{ stationID: 20, price: 5, quantity: 4 }, { stationID: 10, price: 8, quantity: 8 }]]]);
  await withDependencies({
    "./playerBotEconomyRuntime": { listSellOffers: id => offers.get(id) || [], isJitaStation: id => id === 20 },
    "./playerBotRegionalMarketRuntime": { priceCeiling: () => 5.1 },
  }, () => {
    assert.equal(production.quoteInputs([{ typeID: 9834, quantity: 4 }], 10, { requireJita: true }), 20.4);
    assert.equal(production.quoteInputs([{ typeID: 9834, quantity: 5 }], 10, { requireJita: true }), null);
  });
});

test("corporate shipment resumes a paid fill only when the buyer ledger and received stock agree", async () => {
  const initial = { stationID: 10, assetOwnerID: 77, corporateProcurement: {
    phase: "buy", sourceStationID: 20, typeID: 9848,
    pending: { quantity: 2, balance: 100, stock: { 201: 5 }, transactionID: 100 },
  } };
  const journal = [{ transactionID: 101, stationID: 20, buyerID: 4, typeID: 9848, quantity: 2, price: 10 }];
  const applied = [];
  const kit = { balance: () => 80, transactions: () => journal,
    applyPurchase: (_cycle, typeID, units, spent) => applied.push({ typeID, units, spent }),
    save() {}, record() {}, block: (_cycle, status) => ({ status }),
  };
  await withDependencies({
    "./playerBotInventoryRuntime": {
      listHangar: () => [{ itemID: 201, units: 5 }, { itemID: 202, units: 2 }],
      unitsOf: item => item.units,
    },
    "./playerBotTradeRuntime": { buy: () => assert.fail("Recovery must not place another buy") },
  }, async () => {
    const confirmed = structuredClone(initial);
    await procurement.advance(confirmed, { characterID: 4 }, kit);
    assert.deepEqual(applied, [{ typeID: 9848, units: 2, spent: 20 }]);
    assert.equal(confirmed.corporateProcurement.phase, "load");
    assert.equal(confirmed.corporateProcurement.remainingUnits, 2);
    assert.equal(confirmed.corporateProcurement.pending, null);
    const uncertain = structuredClone(initial);
    assert.equal((await procurement.advance(uncertain, { characterID: 5 }, kit)).status, "review");
    assert.equal(applied.length, 1);
    assert.ok(procurement.hasUnsettledShipment(uncertain));
  });
});

test("a remote corporate lot is delivered from cargo without taking pre-existing personal stock", async () => {
  const typeID = 9848;
  const cycle = { stationID: 10, assetOwnerID: 77, hangarDivision: 3, cycleID: "IC1",
    corporateProcurement: { phase: "load", trip: 1, sourceStationID: 20, typeID, remainingUnits: 2, sourceStock: { 201: 5 } } };
  const hangar = { itemID: 201, typeID, ownerID: 4, locationID: 20, flagID: 4, stacksize: 7 };
  const cargo = { itemID: 301, typeID, ownerID: 4, locationID: 12, flagID: 5, stacksize: 4 };
  const transfers = [];
  await withDependencies({
    "./playerBotInventoryRuntime": {
      listHangar: () => [hangar], listCargo: () => [cargo], unitsOf: item => item.stacksize,
      loadToCargo(id, itemID, units) { assert.equal(itemID, hangar.itemID); hangar.stacksize -= units; cargo.stacksize += units; },
    },
    "./playerBotTradeRuntime": {},
    "./playerBotSpaceRuntime": { getActorSession: () => ({ stationID: 10 }) },
    "./playerBotCorpHangarRuntime": { officeAt: () => ({ officeID: 7001 }), officeLocationID: row => row.officeID },
    "../industry/industryConstants": { ITEM_FLAG_CORP_HANGAR_1: 115 },
    "../industry/industryAccess": { canTakeFromCorporationHangarDivision: () => true },
    "../inventory/itemStore": {
      getIdempotentGrantReceipt: () => ({ success: true, data: null }),
      findItemById: id => id === cargo.itemID ? cargo : null,
      transferItemToOwnerLocationIdempotent(id, ownerID, locationID, flagID, units) {
        transfers.push({ id, ownerID, locationID, flagID, units });
        cargo.stacksize -= units;
        return { success: true };
      },
    },
  }, async () => {
    await procurement.advance(cycle, { characterID: 4 }, {
      travel: async (_cycle, _bot, stationID) => { assert.equal(stationID, 10); return null; },
      save() {}, record() {}, block: (_cycle, status, reason) => assert.fail(status + " " + reason),
    });
  });
  assert.equal(hangar.stacksize, 5);
  assert.equal(cargo.stacksize, 4);
  assert.deepEqual(transfers, [{ id: 301, ownerID: 77, locationID: 7001, flagID: 117, units: 2 }]);
  assert.equal(cycle.corporateProcurement, null);
  assert.equal(cycle.stage, "acquire-materials");
});
