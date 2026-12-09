"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const dir = "../integration/server/server/src/services/playerbots/";
const source = name => fs.readFileSync(path.resolve(__dirname, dir, name + ".js"), "utf8");
const plain = value => JSON.parse(JSON.stringify(value));

function runtime(name, mocks, env = {}, extra = "") {
  const module = { exports: {} };
  vm.runInNewContext(source(name) + extra, {
    module, process: { env },
    require(name) {
      assert.ok(Object.hasOwn(mocks, name), name);
      return mocks[name];
    },
  });
  return module.exports;
}

test("Capsule progression picks the first hull in each role's ladder", () => {
  const progression = require(dir + "playerBotFitProgression");
  const operation = source("playerBotOperationRuntime");
  const start = operation.indexOf("function progressionShipTarget(");
  const end = operation.indexOf("function corpLadder(", start);
  const entries = { mining: 32880, sovereignty: 593, trade: 652, exploration: 605 };
  const target = vm.runInNewContext(operation.slice(start, end) + "\nprogressionShipTarget", {
    roleLadder: role => [{ hullTypeID: entries[role] }],
    resolveShipLadderRung: rung => rung,
    require: () => progression,
  });
  const bot = { characterID: 1, raceID: 1 };
  for (const role of ["security", "piracy"]) {
    const doctrine = progression.doctrineForPilot(bot);
    entries[role] = progression.getDoctrineCatalog()[role]
      .find(rung => rung.weaponDoctrine === doctrine && !rung.capitalClass).hullTypeID;
  }
  for (const [role, hullTypeID] of Object.entries(entries)) {
    assert.equal(target(bot, role, 670)?.rung.hullTypeID, hullTypeID, role);
    assert.equal(target(bot, role, 670)?.keepPreviousHull, false, role);
  }
});

test("the normal capsule recovery operation uses a reserved mining kit with an empty wallet", () => {
  const operation = source("playerBotOperationRuntime");
  const start = operation.indexOf("function startCapsuleRecovery(");
  const end = operation.indexOf("function boardSpareShip(", start);
  const bot = { characterID: 1, characterName: "Miner", corporationID: 5, specialty: "mining" };
  const rung = { hullTypeID: 32880, name: "Venture" };
  const mocks = {
    "./playerBotWarMobilizationRuntime": { reconcileOrphanedUpgradeReservation() {} },
    "./playerBotIndustryCycleRuntime": { getCycle: () => null },
    "./playerBotShipKitRuntime": {
      readyFor(pilot, options) {
        assert.equal(pilot, bot);
        assert.equal(options.reserve, true);
        return { rung, stationID: 9 };
      },
    },
    "./playerBotIndustryStock": { isSupplyManaged: () => true, supplyStationID: () => 10 },
    "../inventory/itemStore": { ITEM_FLAGS: { HANGAR: 4 }, listCharacterItems: () => [] },
    "./playerBotHomeBaseRuntime": {},
    "../account/walletState": { getCharacterWallet: () => ({ balance: 0 }) },
  };
  const recover = vm.runInNewContext(operation.slice(start, end) + "\nstartCapsuleRecovery", {
    getPlayerBots: () => ({ resolveBot: () => bot }),
    getCharacterRecord: () => ({ shipTypeID: 670, stationID: 9 }),
    getOperation: () => null,
    boardSpareShip: () => ({ success: false }),
    canUseRung: () => true,
    normalizePositiveInteger: Number,
    record() {},
    saveOperation() {},
    startShipUpgrade(name, role, options) {
      assert.equal(name, bot.characterName);
      assert.equal(role, "mining");
      assert.equal(options.rung, rung);
      assert.equal(options.corporationKit, true);
      assert.equal(options.marketStationID, 9);
      assert.equal(options.maxSpend, 0);
      return { success: true, operation: {} };
    },
    require: name => mocks[name],
  });
  assert.equal(recover(bot.characterName, { autonomous: true }).operation.capsuleRecovery, true);
});

test("ship-kit focus skips complete and reserved kits and orders the incomplete batch", () => {
  const env = {};
  const personal = new Set([501]);
  const held = new Set([601, 602, 603]);
  const kitRuntime = runtime("playerBotShipKitRuntime", {
    "./playerBotInventoryRuntime": { countHangar: (_bot, _station, typeID) => Number(personal.has(typeID)) },
    "./playerBotIndustryStock": { countIssueStock: (_bot, _station, typeID) => Number(held.has(typeID)) },
  }, env);
  const kit = (characterID, parts, overrides = {}) => ({
    characterID, stationID: 9, fromHullTypeID: 32880, plannedAt: 10,
    rung: {}, needs: parts.map(typeID => ({ typeID, quantity: 1 })), ...overrides,
  });
  const shipKits = [
    ...Array.from({ length: 10 }, (_, index) => kit(20 + index, [700 + index, 800 + index])),
    kit(10, [104], { fromHullTypeID: 670, reservedAt: 1 }),
    kit(11, [501], { fromHullTypeID: 670 }),
    kit(12, [602], { fromHullTypeID: 670 }),
    kit(13, [105], { fromHullTypeID: 670, stationID: 8 }),
    kit(9, [101, 102, 103], { fromHullTypeID: 670 }),
    kit(8, [301], { rung: { starterExploration: true } }),
    kit(7, [302], { rung: { starterExploration: true }, plannedAt: 11 }),
    kit(6, [303], { rung: { starterExploration: true } }),
    kit(5, [401]),
    kit(4, [601, 201, 603], { fromHullTypeID: 670 }),
  ];
  const members = shipKits.map(({ characterID }) => ({ characterID }));
  const targets = () => plain(kitRuntime.stockTargets({ hubStationID: 9, shipKits }, members));
  assert.deepEqual(targets().map(row => [row.typeID, row.units, row.reason]),
    [601, 201, 603, 101, 102, 103, 303].map(id => [id, 1, "ship-kit"]));
  env.EVEJS_PLAYER_BOTS_SHIP_KIT_FOCUS_BATCH = "0";
  assert.deepEqual(targets().map(row => row.typeID), [601, 201, 603]);
  env.EVEJS_PLAYER_BOTS_SHIP_KIT_FOCUS_BATCH = "4";
  assert.deepEqual(targets().map(row => row.typeID), [601, 201, 603, 101, 102, 103, 303, 301]);
});

test("Blacked plans and reserves ship kits and clears skill bans when builders qualify", () => {
  const corporationID = 5;
  const builder = { characterID: 2, corporationID, specialty: "industry" };
  const policy = { enabled: () => true, isPlayerManaged: id => id === corporationID };
  const env = {
    EVEJS_PLAYER_BOTS_CORPORATION_SHIP_KITS: "1",
    EVEJS_PLAYER_BOTS_PLAYER_CORP_HANGAR_ROLES: "1",
    EVEJS_PLAYER_BOTS_PLAYER_CORP_BUY_INPUTS: "1",
  };
  const skill = { typeID: 26252, level: 1 };
  const stockItems = [{ typeID: 32880, flagID: 117, quantity: 1, ownerID: corporationID }];
  const industryStatic = {
    getFacilityPayloadByID: () => ({ activities: { 1: {} } }),
    getBlueprintDefinitionByTypeID: () => ({ activities: { manufacturing: { skills: [skill] } } }),
  };
  const mocks = {
    "../../space/npc/npcIndustryLoot": {},
    "../industry/industryConstants": { ITEM_FLAG_CORP_HANGAR_1: 115 },
    "../industry/industryStaticData": industryStatic,
    "../character/characterState": { peekCharacterRecord: () => ({ shipTypeID: 670 }) },
    "../inventory/itemStore": { listOwnedItems: () => stockItems, listContainerItems: () => stockItems },
    "../inventory/itemTypeRegistry": { resolveItemByTypeID: () => ({ categoryID: 6 }) },
    "./playerBotVillagerEconomyRuntime": policy,
    "./playerBotLootSortingRuntime": { playerIndustryStationID: () => 9 },
    "./playerBotInventoryRuntime": { countHangar: () => 0 },
    "./playerBotOperationRuntime": {
      peekOperation: () => null,
      progressionShipTarget: () => ({ rung: { hullTypeID: 32880 }, keepPreviousHull: false }),
      getUpgradePackageNeeds: () => [{ typeID: 32880, quantity: 1 }],
    },
    "./playerBotCorpHangarRuntime": { officeAt: () => 90, officeLocationID: id => id, DIVISIONS: { ship: 6 } },
    "./playerBotProductionDemand": { corporationTargets: () => [] },
    "./playerBotIndustryCycleRuntime": { listActiveCycleRecords: () => [] },
    "./playerBotTradeDealsRuntime": { openSellerOrdersFor: () => [] },
  };
  const stock = mocks["./playerBotIndustryStock"] = runtime("playerBotIndustryStock", mocks, env);
  const kits = mocks["./playerBotShipKitRuntime"] = runtime("playerBotShipKitRuntime", mocks, env);
  const chain = mocks["./playerBotIndustryChainRuntime"] = runtime("playerBotIndustryChainRuntime", mocks, env);
  const { deps, memory, setRepo } = chain._testing;
  const producer = { activity: "manufacturing", activityID: 1, blueprintTypeID: 501, productTypeID: 500 };
  let trained = false;
  Object.assign(deps, {
    bots: () => ({ hasBotProfile: () => false }),
    corporations: () => ({ getCorporationRecord: () => ({ isNPC: false, ceoID: 1 }) }),
    corpRuntime: () => ({ getCorporationOffices: () => [{ stationID: 9, officeID: 90 }] }),
    corpWallet: () => ({ getCorporationWalletBalance: () => 0 }),
    graph: () => ({ getServerGraph: () => ({ producers: new Map([[500, producer], [502, producer]]) }) }),
    economy: () => ({ listOpenOrdersForOwner: () => [] }),
    skillState: () => ({ getCharacterSkillMap: () => trained ? new Map([[skill.typeID, { trainedSkillLevel: 1 }]]) : new Map() }),
  });
  setRepo({ ensureTable() {}, read: () => ({ success: false }), write: () => ({ success: true }) });
  const until = Date.now() + 86_400_000;
  memory.plans = { [corporationID]: {
    corporationID, hubStationID: 9, plannedAt: new Date().toISOString(),
    unbuildable: { 500: until, 502: { until, skill: false } },
  } };
  assert.equal(stock.isSupplyManaged(corporationID), true);
  const options = { members: [builder] };
  const first = chain.planCorporation(corporationID, options);
  assert.equal(first.shipKits[0].rung.hullTypeID, 32880);
  assert.equal(kits.readyFor(builder, { reserve: true }), first.shipKits[0]);
  assert.equal(first.unbuildable[500], until);
  trained = true;
  const refreshed = chain.planCorporation(corporationID, options);
  assert.equal(refreshed.unbuildable[500], undefined);
  assert.equal(refreshed.unbuildable[502].until, until);
});

test("industry quote skill errors use 15 minutes and hard errors keep 24 hours", async () => {
  const chain = runtime("playerBotIndustryChainRuntime", {}, {}, "\nmodule.exports.install = install;");
  const { deps, setRepo } = chain._testing;
  setRepo({ ensureTable() {}, write: () => ({ success: true }) });
  deps.space = () => ({ getActorSession: () => ({}) });
  for (const [codes, skill, duration] of [
    [[5], true, 15 * 60_000], [[39], true, 15 * 60_000], [[39, 10], false, 24 * 60 * 60_000],
  ]) {
    deps.industry = () => ({
      getBlueprintState: () => ({ original: true }),
      resolveFacilityLocations: () => [{ flagID: 117, ownerID: 5 }],
      quoteIndustryJob: () => ({ errors: codes.map(code => ({ code })) }),
    });
    const job = { id: 1, activity: "manufacturing", productTypeID: 500, runs: 1, failures: 2 };
    const plan = { corporationID: 5, hubStationID: 9, jobs: [job] };
    const before = Date.now();
    await chain.install({}, { characterID: 2 }, { record() {}, save() {} }, plan, job, { itemID: 6 });
    assert.equal(job.status, "queued");
    const ban = plan.unbuildable[500];
    assert.equal(ban.skill, skill);
    assert.ok(ban.until >= before + duration && ban.until <= Date.now() + duration);
  }
});
