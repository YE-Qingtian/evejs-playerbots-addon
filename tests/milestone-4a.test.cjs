"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const PLAYERBOTS_DIR = path.resolve(
  __dirname,
  "../integration/server/server/src/services/playerbots",
);

const regionPolicy = require(path.join(PLAYERBOTS_DIR, "playerBotRegionPolicy"));
const gathering = require(path.join(PLAYERBOTS_DIR, "playerBotGatheringRuntime"));
const starterOrca = require(path.join(PLAYERBOTS_DIR, "playerBotStarterOrcaRuntime"));

test("playerBotRegionPolicy enforces The Forge + Geminate and balances highsec/lowsec HQs excluding Jita", (t) => {
  const mockWorld = {
    getSolarSystems: () => [
      { solarSystemID: 30000142, solarSystemName: "Jita", regionID: 10000002, security: 0.95 },
      { solarSystemID: 30000145, solarSystemName: "New Caldari", regionID: 10000002, security: 0.95 },
      { solarSystemID: 30000119, solarSystemName: "Itamo", regionID: 10000002, security: 0.67 },
      { solarSystemID: 30000186, solarSystemName: "Oijanen", regionID: 10000002, security: 0.35 },
      { solarSystemID: 30000205, solarSystemName: "Obe", regionID: 10000002, security: 0.35 },
      { solarSystemID: 30002440, solarSystemName: "BWF-ZZ", regionID: 10000029, security: -0.58 },
      { solarSystemID: 30002187, solarSystemName: "Amarr", regionID: 10000043, security: 1.0 },
    ],
    getSolarSystemByID(id) {
      return this.getSolarSystems().find((s) => s.solarSystemID === id) || null;
    },
    getAsteroidBeltsForSystem: (id) => (id === 30000142 ? [] : [{ itemID: id * 10 + 1 }]),
    getStationsForSystem(id) {
      const map = {
        30000142: [{ stationID: 60003760, stationName: "Jita 4-4", solarSystemID: 30000142, regionID: 10000002, serviceIDs: [13, 14], reprocessingEfficiency: 0.5 }],
        30000145: [{ stationID: 60014935, stationName: "New Caldari II", solarSystemID: 30000145, regionID: 10000002, serviceIDs: [13, 14], reprocessingEfficiency: 0.5 }],
        30000119: [{ stationID: 60001483, stationName: "Itamo VII", solarSystemID: 30000119, regionID: 10000002, serviceIDs: [13, 14], reprocessingEfficiency: 0.5 }],
        30000186: [{ stationID: 60004081, stationName: "Oijanen Factory", solarSystemID: 30000186, regionID: 10000002, serviceIDs: [13, 14], reprocessingEfficiency: 0.5 }],
        30000205: [{ stationID: 60013045, stationName: "Obe Testing", solarSystemID: 30000205, regionID: 10000002, serviceIDs: [13, 14], reprocessingEfficiency: 0.5 }],
      };
      return map[id] || [];
    },
    getStationByID(id) {
      for (const s of this.getSolarSystems()) {
        const hit = this.getStationsForSystem(s.solarSystemID).find((st) => st.stationID === id);
        if (hit) return hit;
      }
      return null;
    },
  };

  const previous = process.env.EVEJS_PLAYER_BOTS_ALLOWED_REGIONS;
  process.env.EVEJS_PLAYER_BOTS_ALLOWED_REGIONS = "10000002,10000029";
  t.after(() => {
    if (previous === undefined) delete process.env.EVEJS_PLAYER_BOTS_ALLOWED_REGIONS;
    else process.env.EVEJS_PLAYER_BOTS_ALLOWED_REGIONS = previous;
  });
  assert.equal(regionPolicy.isConvergenceActiveForWorld(mockWorld), true);
  assert.equal(regionPolicy.isSystemAllowed(30000145, mockWorld), true);
  assert.equal(regionPolicy.isSystemAllowed(30000186, mockWorld), true);
  assert.equal(regionPolicy.isSystemAllowed(30002440, mockWorld), true);
  assert.equal(regionPolicy.isSystemAllowed(30002187, mockWorld), false);
  assert.equal(regionPolicy.isRouteWhitelisted([30000145, 30000186, 30002440], mockWorld), true);
  assert.equal(regionPolicy.isRouteWhitelisted([30000145, 30002187], mockWorld), false);

  const assigned = regionPolicy.assignBalancedForgeHqStations([98000007, 98000008, 98000009, 98000010], mockWorld, {});
  assert.equal(assigned.size, 4);
  const bands = [...assigned.values()].map((entry) => entry.band);
  assert.equal(bands.filter((b) => b === "highsec").length, 2);
  assert.equal(bands.filter((b) => b === "lowsec").length, 2);
  for (const entry of assigned.values()) {
    assert.notEqual(entry.systemID, 30000142);
    assert.equal(entry.regionID, 10000002);
  }
});

test("playerBotGatheringRuntime is enabled by default and respects EVEJS_PLAYER_BOTS_GATHERING=0", async () => {
  const prev = process.env.EVEJS_PLAYER_BOTS_GATHERING;
  try {
    delete process.env.EVEJS_PLAYER_BOTS_GATHERING;
    assert.equal(gathering.enabled(), true);
    process.env.EVEJS_PLAYER_BOTS_GATHERING = "0";
    assert.equal(gathering.enabled(), false);
    assert.equal(gathering.chooseGathering({ characterID: 1, corporationID: 98000007, specialty: "mining" }), null);

    let finishedMsg = null;
    await gathering.advance({ gatherKind: "gas" }, { characterID: 1 }, {
      finish: (_op, msg) => { finishedMsg = msg; return { finished: true }; },
    });
    assert.match(finishedMsg, /disabled/i);

    process.env.EVEJS_PLAYER_BOTS_GATHERING = "1";
    assert.equal(gathering.enabled(), true);
  } finally {
    if (prev === undefined) delete process.env.EVEJS_PLAYER_BOTS_GATHERING;
    else process.env.EVEJS_PLAYER_BOTS_GATHERING = prev;
  }
});

test("playerBotStarterOrcaRuntime selects pilot, validates fit, and is strictly idempotent", () => {
  const saved = { ledger: {} };
  const origDeps = { ...starterOrca._testing.deps };
  try {
    starterOrca._testing.deps.repo = () => ({
      ensureTable() {},
      read: () => ({ success: true, data: { ...saved.ledger } }),
      write: (_t, _p, data) => { saved.ledger = JSON.parse(JSON.stringify(data)); return { success: true }; },
      flushTableSync() {},
    });
    starterOrca._testing.deps.playerBots = () => ({
      listBots: () => [
        { characterID: 201, characterName: "Sec Pilot", corporationID: 98000007, specialty: "security" },
        { characterID: 202, characterName: "Ind Pilot", corporationID: 98000007, specialty: "industry" },
      ],
    });
    starterOrca._testing.deps.corporations = () => ({
      getCorporationRecord: () => ({ corporationID: 98000007, corporationName: "Test Corp", tickerName: "TST", stationID: 60014935 }),
    });
    starterOrca._testing.deps.corpHangar = () => ({ isBotRun: () => true });
    starterOrca._testing.deps.homeBase = () => ({ getHomeBase: () => ({ stationID: 60014935, systemID: 30000145 }) });
    starterOrca._testing.deps.characters = () => ({
      getCharacterRecord: (id) => ({ characterID: id, corporationID: 98000007, stationID: 60014935, shipTypeID: 587 }),
      updateCharacterRecord() {},
    });
    starterOrca._testing.deps.operations = () => ({
      requiredSkillsForType: () => [[3348, 3]],
      stopOperation() {},
    });
    starterOrca._testing.deps.skills = () => ({
      grantCharacterSkillLevels() {},
      getCachedCharacterSkillMap: () => new Map(),
    });
    starterOrca._testing.deps.itemRegistry = () => ({
      resolveItemByTypeID: (tid) => ({ typeID: tid, name: `Type ${tid}` }),
    });
    starterOrca._testing.deps.fitting = () => ({
      validateFitForShip: () => ({ success: true }),
      buildShipResourceState: () => ({
        cpuLoad: 531, cpuOutput: 618.75,
        powerLoad: 1215, powerOutput: 1500,
        upgradeLoad: 200, upgradeCapacity: 400,
      }),
    });
    let nextItemID = 800000;
    starterOrca._testing.deps.itemStore = () => ({
      grantItemsToCharacterLocation: (_cid, _loc, _flag, items) => ({
        success: true,
        data: { items: items.map((it) => ({ itemID: ++nextItemID, typeID: it.itemType })) },
      }),
      listCharacterItems: () => [],
    });
    starterOrca._testing.deps.space = () => ({ getActorSession: () => ({}) });

    const first = starterOrca.grantStarterOrcasForAllBotCorporations();
    assert.equal(first.totalCorporations, 1);
    assert.equal(first.granted, 1);
    assert.equal(first.failed, 0);
    assert.equal(first.results[0].characterID, 202);
    assert.equal(first.results[0].validation.ok, true);

    // Repeat call is strictly idempotent
    const second = starterOrca.grantStarterOrcasForAllBotCorporations();
    assert.equal(second.granted, 0);
    assert.equal(second.alreadyGranted, 1);
    assert.equal(second.failed, 0);
  } finally {
    Object.assign(starterOrca._testing.deps, origDeps);
  }
});

test("playerBotAutonomyRuntime null-guards directorSummary.active when director maintenance fails", () => {
  const fs = require("node:fs");
  const src = fs.readFileSync(path.join(PLAYERBOTS_DIR, "playerBotAutonomyRuntime.js"), "utf8");
  assert.doesNotMatch(src, /fleet-active=\$\{directorSummary\.active\}/);
  assert.match(src, /fleet-active=\$\{directorSummary \? directorSummary\.active : "error"\}/);
  assert.match(src, /getSettings\(\)\.planetaryEnabled/);
  assert.match(src, /planetary\.extractor-maintenance/);
});

test("playerBotDirectorRuntime declares hasLaunch before use and gates it by isPlanetaryWorkEnabled", () => {
  const fs = require("node:fs");
  const src = fs.readFileSync(path.join(PLAYERBOTS_DIR, "playerBotDirectorRuntime.js"), "utf8");
  const declIdx = src.indexOf("const hasLaunch = !isPlanetaryWorkEnabled()");
  const useIdx = src.indexOf("if (!hasLaunch && shouldDeferHumanCorporationBot");
  assert.ok(declIdx > 0, "hasLaunch must be declared with !isPlanetaryWorkEnabled()");
  assert.ok(useIdx > declIdx, "hasLaunch must be declared before shouldDeferHumanCorporationBot check");
});

test("playerBotDirectorRuntime chooseAssignment passes operations (not undefined operationRuntime) to getDirectorUpgradeMinBalance", () => {
  const fs = require("node:fs");
  const src = fs.readFileSync(path.join(PLAYERBOTS_DIR, "playerBotDirectorRuntime.js"), "utf8");
  const start = src.indexOf("function chooseAssignment(");
  const end = src.indexOf("function onlineHumanCorporationIDs(");
  assert.ok(start > 0 && end > start, "chooseAssignment bounds should be found");
  const body = src.slice(start, end);
  assert.doesNotMatch(body, /\boperationRuntime\b/, "chooseAssignment must not reference undefined operationRuntime");
  assert.match(body, /getDirectorUpgradeMinBalance\(operations,\s*bot,\s*upgrade\)/);
});

test("playerBotOperationRuntime deduplicates fitted variant modules on reused hulls to avoid turret hardpoint overflow", () => {
  const fs = require("node:fs");
  const src = fs.readFileSync(path.join(PLAYERBOTS_DIR, "playerBotOperationRuntime.js"), "utf8");
  assert.match(src, /const isVariantMatch = \(plannedTypeID, fittedTypeID\) =>/);
  assert.match(src, /if \(index < 0\) index = slotWork\.findIndex\(\(entry\) => isVariantMatch\(entry\.typeID, item\.typeID\)\);/);
  assert.match(src, /if \(index < 0 && !plannedSlots\) index = finalModules\.findIndex\(\(fittedID\) => isVariantMatch\(typeID, fittedID\)\);/);
});

test("playerBotOperationRuntime startCombat defines pve before getRoleShipFitProfile and passes it to hasRoleShipFit", () => {
  const fs = require("node:fs");
  const src = fs.readFileSync(path.join(PLAYERBOTS_DIR, "playerBotOperationRuntime.js"), "utf8");
  const start = src.indexOf("function startCombat(");
  const end = src.indexOf("function startMining(");
  assert.ok(start > 0, "startCombat should be found");
  const body = end > start ? src.slice(start, end) : src.slice(start, start + 6000);
  const pveDecl = body.indexOf('const pve = normalizedMode === "security" && !options.miningEscortForCharacterID && !options.defensiveTargetID;');
  const fitProfileUse = body.indexOf("getRoleShipFitProfile(bot, shipRole, { pve })");
  assert.ok(pveDecl > 0, "startCombat must declare const pve");
  assert.ok(fitProfileUse > pveDecl, "const pve must be declared before getRoleShipFitProfile");
  assert.match(body, /hasRoleShipFit\(bot,\s*shipRole,\s*\{\s*pve\s*\}\)/);
});

test("playerBotCorpDepositRuntime and playerBotBlueprintLoot fall back to bot.corporationID when characterRecord.corporationID is undefined", () => {
  const fs = require("node:fs");
  const depositSrc = fs.readFileSync(path.join(PLAYERBOTS_DIR, "playerBotCorpDepositRuntime.js"), "utf8");
  assert.match(depositSrc, /kit\.getCharacterRecord\(bot\.characterID\)\?\.corporationID \|\| bot\.corporationID/);
  const lootSrc = fs.readFileSync(path.join(PLAYERBOTS_DIR, "playerBotBlueprintLoot.js"), "utf8");
  assert.match(lootSrc, /character\.corporationID \|\| bot\.corporationID/);
});

test("playerBotIndustryCycleRuntime has a single peekCycle returning full cycle record for cooldowns", () => {
  const fs = require("node:fs");
  const src = fs.readFileSync(path.join(PLAYERBOTS_DIR, "playerBotIndustryCycleRuntime.js"), "utf8");
  const matches = src.match(/function peekCycle\(/g) || [];
  assert.equal(matches.length, 1, "peekCycle must not be shadowed by a duplicate declaration");
  assert.match(src, /function peekCycle\(characterID\)\s*\{\s*return readCycleRecord\(characterID\);/);
});

test("playerBotOperationRuntime unfits incompatible high/med/low modules on reused upgrade hulls", () => {
  const fs = require("node:fs");
  const src = fs.readFileSync(path.join(PLAYERBOTS_DIR, "playerBotOperationRuntime.js"), "utf8");
  assert.match(src, /const variantGroupByTypeID = new Map\(\);/);
  assert.match(src, /Unfitted \$\{unfittedCount\} incompatible module\(s\) from reused/);
});

test("playerBotTradeRunRuntime plans and executes regional arbitrage for cheap player mineral orders and opens regional sourcing", async () => {
  const runtime = require(path.join(PLAYERBOTS_DIR, "playerBotTradeRunRuntime.js"));
  const { deps, cheapestSource } = runtime._testing;
  const origDeps = { ...deps };
  try {
    const STRUCTURE = 1030000000000;
    const BUY_STATION = 60001798;
    const JITA = 60003760;
    const HUB = 60014935;
    const calls = [];
    const hangar = new Map();

    const mockEconomy = {
      getHubStationIDForBot: () => HUB,
      isJitaStation: (id) => Number(id) === JITA,
      JITA_BUY_STATION_ID: JITA,
      listAllFundedBuyOrders: () => [
        { order_id: 3952, owner_id: 140000110, station_id: BUY_STATION, solar_system_id: 30000196, region_id: 10000002, type_id: 34, price: 71.05, vol_remaining: 350000, min_volume: 1, bid: 1, state: "open" },
      ],
      getFundedBuyOrder: (orderID) => (Number(orderID) === 3952
        ? { order_id: 3952, owner_id: 140000110, station_id: BUY_STATION, solar_system_id: 30000196, region_id: 10000002, type_id: 34, price: 71.05, vol_remaining: 350000, min_volume: 1, bid: 1, state: "open" }
        : null),
      listSellOffers: (typeID) => (Number(typeID) === 34
        ? [
          { stationID: JITA, solarSystemID: 30000142, regionID: 10000002, typeID: 34, price: 100, quantity: 999999, ownerID: 0 },
          { stationID: STRUCTURE, solarSystemID: 30000186, regionID: 10000002, typeID: 34, price: 8, quantity: 4000000, ownerID: 140000005 },
        ]
        : []),
    };

    // 1. cheapestSource prefers cheaper non-Jita regional structure over Jita
    const src = cheapestSource(mockEconomy, mockEconomy.listSellOffers(34), HUB, new Set());
    assert.equal(src.stationID, STRUCTURE);
    assert.equal(src.price, 8);

    // 2. planArbitrageRun finds the 8 -> 71.05 ISK Tritanium spread and skips Jita seed
    deps.economy = () => mockEconomy;
    deps.operations = () => ({ listActiveOperationRecords: () => [] });
    deps.wallet = () => ({ getCharacterWallet: () => ({ balance: 100_000_000 }) });
    deps.inventory = () => ({
      getCargoCapacity: () => ({ capacity: 1_500 }), // 1500 * 0.95 / 0.01 = 142,500 units (> 100k chunk)
      listHangar: (bot, stationID, typeID) => (hangar.get(typeID) ? [{ itemID: 9001, typeID, stacksize: hangar.get(typeID) }] : []),
      loadToCargo: () => ({ success: true }),
      unloadCargo: () => {},
      unitsOf: (item) => item.stacksize,
    });
    deps.types = () => ({ resolveItemByTypeID: () => ({ typeID: 34, name: "Tritanium", volume: 0.01 }) });
    deps.regional = () => ({ SALES_TAX_RESERVE: 0.075, canFillAt: () => false, tripCost: (hops, m3) => hops * (1500 + m3 * 0.2) });
    deps.home = () => ({ jumpsBetween: () => 4 });
    deps.worldData = () => null;
    deps.trade = () => ({
      readQuote: async () => ({ success: true, bestAsk: { price: 8, quantity: 4000000 } }),
      buy: async (name, typeID, qty, price) => {
        assert.ok(qty <= 100_000, "chunked buy must not exceed MAX_TRADE_QUANTITY (100,000)");
        calls.push(["buy", typeID, qty, price]);
        hangar.set(typeID, (hangar.get(typeID) || 0) + qty);
        return { success: true, bought: qty, spent: qty * price };
      },
      sell: async (name, itemID, qty, minPrice, opts) => {
        assert.ok(qty <= 100_000, "chunked sell must not exceed MAX_TRADE_QUANTITY (100,000)");
        assert.equal(opts.targetOrderID, 3952);
        calls.push(["sell", itemID, qty, opts.targetOrderID]);
        hangar.set(34, Math.max(0, (hangar.get(34) || 0) - qty));
        return { success: true, sold: qty, credited: qty * 71.05 * 0.925 };
      },
      listSellOrder: async () => ({ success: true, listed: 0, sold: 0 }),
    });

    const plan = runtime.planArbitrageRun({ characterID: 140000099, characterName: "Arbitrage Trader" });
    assert.ok(plan && plan.arbitrage === true);
    assert.equal(plan.sourceStationID, STRUCTURE);
    assert.equal(plan.hubStationID, BUY_STATION);
    assert.equal(plan.items[0].typeID, 34);
    assert.equal(plan.items[0].quantity, 142500);
    assert.equal(plan.items[0].targetOrderID, 3952);

    // 3. Execute full arbitrage advance() cycle in chunks
    const operation = {
      stage: "to-source",
      arbitrage: true,
      sourceStationID: plan.sourceStationID,
      hubStationID: plan.hubStationID,
      maxSpend: plan.maxSpend,
      spent: 0,
      proceeds: 0,
      volume: 0,
      items: plan.items.map((i) => ({ ...i, bought: 0, done: false })),
    };
    const kit = {
      travelToStation: async () => null,
      record: (op, msg) => { op.lastAction = msg; },
      save() {},
      block: (op, st, err) => { op.status = st; op.lastError = err; return { blocked: true }; },
      finish: (op, msg) => { op.status = "completed"; op.lastAction = msg; return { done: true }; },
    };
    for (let step = 0; step < 10 && operation.status !== "completed"; step++) {
      await runtime.advance(operation, { characterID: 140000099, characterName: "Arbitrage Trader" }, kit);
    }
    assert.equal(operation.status, "completed");
    assert.equal(operation.unitsSold, 142500);
    assert.ok(operation.proceeds > operation.spent, "arbitrage run must realize positive profit");
    assert.equal(calls.filter((c) => c[0] === "buy").length, 2, "142,500 units bought in 2 chunks (100k + 42.5k)");
    assert.equal(calls.filter((c) => c[0] === "sell").length, 2, "142,500 units sold in 2 chunks (100k + 42.5k)");
  } finally {
    Object.assign(deps, origDeps);
  }
});
