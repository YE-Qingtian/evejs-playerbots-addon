
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const base = "../integration/server/server/src/services/playerbots/";
const decision = require(base + "playerBotCombatDecisionRuntime");
const mission = require(base + "playerBotAgentMissionRuntime")._testing;

test("long security mission fights stay active while their target takes new damage", () => {
  const operation = { lastProgressAt: 100 };
  const target = { itemID: 10, conditionState: { shieldCharge: 1 } };
  assert.equal(mission.updateTargetProgress(operation, target, 100), true);
  target.conditionState.shieldCharge = 0.95;
  assert.equal(mission.updateTargetProgress(operation, target, 230_000), true);
  assert.equal(operation.lastProgressAt, 230_000);
  target.conditionState.shieldCharge = 0.99;
  assert.equal(mission.updateTargetProgress(operation, target, 245_000), false);
  target.conditionState.shieldCharge = 0.95;
  assert.equal(mission.updateTargetProgress(operation, target, 260_000), false);
  assert.equal(mission.updateTargetProgress(operation, null, 265_000), true);
  assert.equal(operation.targetID, 0);
  assert.equal(mission.updateTargetProgress(operation, null, 280_000), false);
});

test("a withdrawing pilot can fight the NPC tackling it inside its accepted mission", () => {
  const operation = { instanceID: 51, targetID: 14 };
  const ship = { hostileModuleState: { incomingEffects: new Map([
    [1, { family: "disrupt", sourceBallID: 10 }],
    [2, { family: "scram", sourceBallID: 11 }],
    [3, { family: "scram", sourceBallID: 12 }],
    [4, { family: "web", sourceBallID: 14 }],
  ]) } };
  const hostile = { kind: "ship", nativeNpc: true, dungeonEncounterKey: "wave1", dungeonSiteInstanceID: 51 };
  const target = { ...hostile, itemID: 12 };
  const context = { tracked: {}, visibility: { canEntitiesInteractLocally: () => true }, local: [
    { ...hostile, itemID: 10, dungeonSiteInstanceID: 52 },
    { ...hostile, itemID: 11, session: {} },
    target,
    { ...hostile, itemID: 14 },
  ] };
  assert.equal(mission.findMissionWarpTackler(context, ship, operation, () => 10), target);
  assert.equal(mission.findMissionWarpTackler({ refused: true }, ship, operation, () => 10), null);
  const policy = withStubs({ "../../space/npc/pirateFactionPolicy": {} }, () => require(base + "playerBotCombatPolicy"));
  assert.equal(policy.isPveEncounterNpc({
    ...operation, kind: "agent-mission", missionKind: "security", status: "active", stage: "withdraw",
  }, target), true);
});

function withStubs(stubs, run) {
  const load = Module._load;
  Module._load = function (request, parent, isMain) {
    return Object.hasOwn(stubs, request) ? stubs[request] : load.call(this, request, parent, isMain);
  };
  try { return run(); } finally { Module._load = load; }
}

const supply = withStubs({ "../../utils/logger": {} }, () => require(base + "playerBotSupplyRuntime"));

test("belt cover can combine damage but every escort must meet the tank floor", () => {
  const { beltCombatContribution } = withStubs({
    "../fitting/liveFittingState": {}, "../inventory/itemStore": {}, "./playerBotInventoryRuntime": {},
  }, () => require(base + "playerBotCombatFitRuntime"));
  const a = beltCombatContribution({ dps: 85, shieldEhp: 9000 }, 4);
  const b = beltCombatContribution({ dps: 75, shieldEhp: 8000 }, 4);
  assert.ok(a < 1 && b < 1 && a + b >= 1);
  assert.equal(beltCombatContribution({ dps: 200, shieldEhp: 2000 }, 4), 0);
  delete require.cache[require.resolve(base + "playerBotCombatFitRuntime")];
});

test("engagement radius uses effective gun and missile Dogma ranges and the lock cap", () => {
  const gun = { optimalRange: 10_000, falloff: 6_000 };
  const missile = { maxVelocity: 4_000, flightTimeMs: 8_000 };
  assert.equal(decision.pveEngagementRange([gun], 40_000, 60_000), 13_000);
  assert.equal(decision.pveEngagementRange([missile], 0, 60_000), 24_000);
  assert.equal(decision.pveEngagementRange([gun, missile], 0, 60_000), 13_000);
  assert.equal(decision.pveEngagementRange([], 40_000, 60_000), 28_000);
  assert.equal(decision.pveEngagementRange([], 40_000, 20_000), 18_000);
  assert.equal(decision.pveEngagementRange([], 0, 20_000), 0);
});

test("propulsion and repairs obey capacitor and hysteresis boundaries", () => {
  const modules = (shield, armorDamage, capacitorRatio, distance, active = {}, stance) =>
    decision.pveModuleCommands({ shield, armorDamage, capacitorRatio }, 10_000, distance, active, stance);
  assert.deepEqual(modules(0.74, 0.21, 0.35, 13_001), {
    propulsion: true, hardener: true, shieldRepair: true, armorRepair: true,
  });
  const active = { propulsion: true, shieldRepair: true, armorRepair: true };
  assert.deepEqual(modules(0.95, 0.05, 0.349, 11_000, active), {
    propulsion: false, hardener: true, shieldRepair: true, armorRepair: true,
  });
  assert.deepEqual(modules(0.96, 0.04, 0.8, 10_000, active), {
    propulsion: false, hardener: true, shieldRepair: false, armorRepair: false,
  });
  assert.equal(modules(1, 0, 0.5, 0, {}, { fighting: false, retreating: true }).propulsion, true);
  assert.equal(modules(1, 0, 0.19, 0, {}, { fighting: false, retreating: true }).propulsion, false);
  assert.equal(modules(0.7, 0.25, 1, 10_000, active, { fighting: false }).armorRepair, false);
});

test("active-tank pilots can start repairs before the safety controller withdraws", () => {
  const assess = (shield, armorDamage, shieldRepair, armorRepair, more = {}) =>
    decision.assessPveSafety({ inSpace: true, shield, armorDamage, ...more },
      { groups: { shieldRepair, armorRepair } });
  assert.equal(assess(0.7, 0, [1], []).safe, true);
  assert.equal(assess(0, 0.25, [], [1]).safe, true);
  assert.equal(assess(0.7, 0, [], []).safe, false);
  assert.equal(assess(1, 0, [1], [], { capacitorRatio: 0.19 }).safe, false);
  assert.equal(assess(0, 0.05, [], [1], { hullDamage: 0.001 }).safe, false);
});

test("module groups are cached per engine fit revision and exclude offline modules", () => {
  let effectReads = 0;
  const module = (itemID, typeID, groupID = 0, online = true) => ({ itemID, typeID, groupID, online });
  const effects = { 10: "launcherFitted", 20: "moduleBonusAfterburner", 30: "armorRepair", 40: "shieldBoosting" };
  let snapshot = {
    version: 1, shipAttributes: { 1: 48_000, 2: 35_000 },
    fittedItems: [module(1, 10), module(2, 20), module(3, 30), module(4, 40, 0, false)],
  };
  const fitting = {
    getAttributeIDByNames: (name) => ({ maxTargetRange: 1, droneControlDistance: 2 })[name],
    getTypeEffectRecords(typeID) {
      effectReads++;
      return [{ name: effects[typeID], effectCategoryID: 1 }];
    },
    isFittedModuleItem: () => true,
    isEffectivelyOnlineModule: (item) => item.online,
  };
  withStubs({
    "../fitting/liveFittingState": fitting,
    "../inventory/itemStore": {},
    "./playerBotInventoryRuntime": {},
    "../../_secondary/fitting/fittingRuntime": { getShipFittingSnapshot: () => snapshot },
  }, () => {
    const { getPveFit } = require(base + "playerBotCombatFitRuntime");
    const first = getPveFit({ characterID: 2 }, 56);
    assert.equal(first.fitRevision, 1);
    assert.equal(first.groups.weapons.length, 1);
    assert.equal(first.groups.propulsion.length, 1);
    assert.equal(first.groups.armorRepair.length, 1);
    assert.equal(first.groups.shieldRepair.length, 0);
    assert.equal(getPveFit({ characterID: 2 }, 56), first);
    assert.equal(effectReads, 3);
    snapshot = { ...snapshot, version: 2, fittedItems: [module(4, 40)] };
    const next = getPveFit({ characterID: 2 }, 56);
    assert.equal(next.fitRevision, 2);
    assert.equal(next.groups.shieldRepair.length, 1);
    assert.equal(next.groups.weapons.length, 0);
  });
});

test("supply uses owned ammunition then confirmed market purchases, loading via Dogma", async () => {
  const bot = { characterName: "Test Pilot" };
  const fit = { shipID: 202, groups: { weapons: [{}] } };
  const session = { shipID: 202, stationID: 301 };
  const ammo = { module: { itemID: 99 }, typeID: 22, magazine: 4, loadedQuantity: 0 };
  let hangar = 3;
  let cargo = 0;
  let purchase;
  const inventory = {
    FLAG_CARGO: 5,
    unitsOf: (item) => item.quantity,
    listCargo: () => cargo ? [{ itemID: 11, flagID: 5, quantity: cargo }] : [],
    getUnitVolume: () => 1,
    getCargoBayFree: () => 16 - cargo,
    listHangar: () => hangar ? [{ itemID: 12, quantity: hangar }] : [],
    loadToCargo(_bot, _id, quantity) { cargo += quantity; hangar -= quantity; },
  };
  const trade = {
    readQuote: async () => ({ success: true, bestAsk: { quantity: 20, price: 2 } }),
    async buy(name, typeID, quantity, price) {
      purchase = { name, typeID, quantity, price };
      hangar += quantity;
      return { success: true, spent: quantity * price };
    },
  };
  const dogma = { Handle_LoadAmmo(args) {
    assert.deepEqual(args, [202, [99], [11], 202]);
    const loaded = Math.max(0, ammo.magazine - ammo.loadedQuantity);
    cargo -= loaded;
    ammo.loadedQuantity += loaded;
  } };
  const run = () => supply.supplyPveAmmo(bot, session, fit, { inventory, trade, dogma, readAmmo: () => [ammo] });
  assert.deepEqual(await run(), { success: true, spent: 18 });
  assert.deepEqual(purchase, { name: "Test Pilot", typeID: 22, quantity: 9, price: 2 });
  assert.equal(cargo, 8);
  assert.equal(ammo.loadedQuantity, 4);
  assert.deepEqual(await run(), { success: true, spent: 0 });
  assert.equal(cargo, 8);
});

test("PvE supply replaces unavailable Radio S with compatible corporation crystals", async () => {
  const bot = { characterID: 2, corporationID: 5 };
  const session = { shipID: 202, stationID: 301 };
  const fit = { shipID: 202, groups: { weapons: [{}] } };
  const ammo = { module: { itemID: 99, typeID: 450 }, typeID: 239, magazine: 1, loadedQuantity: 0 };
  let stockUnits = 3;
  let hangar = 0;
  let cargo = 0;
  const options = {
    inventory: {
      FLAG_CARGO: 5,
      unitsOf: (item) => item.quantity,
      listCargo: (_bot, typeID) => typeID === 246 && cargo ? [{ itemID: 11, flagID: 5, quantity: cargo }] : [],
      getUnitVolume: () => 1,
      getCargoBayFree: () => 16 - cargo,
      listHangar: (_bot, _station, typeID) => typeID === 246 && hangar ? [{ itemID: 12, quantity: hangar }] : [],
      loadToCargo(_bot, _id, quantity) { cargo += quantity; hangar -= quantity; },
    },
    trade: { readQuote() { assert.fail("available corporate crystals should not be bought"); } },
    compatibleCharges: () => [{ typeID: 239 }, { typeID: 246 }],
    stock: {
      isSupplyManaged: () => true,
      supplyStationID: () => 302,
      countIssueStock: (_bot, station, typeID) => station === 302 && typeID === 246 ? stockUnits : 0,
      issue(_bot, station, typeID, units) {
        assert.deepEqual([station, typeID, units], [302, 246, 3]);
        stockUnits -= units;
        hangar += units;
        return { managed: true, units };
      },
    },
    readAmmo: () => [ammo],
    dogma: { Handle_LoadAmmo(args) {
      assert.deepEqual(args, [202, [99], [11], 202]);
      cargo -= 1;
      Object.assign(ammo, { typeID: 246, loadedQuantity: 1 });
    } },
  };
  const run = () => withStubs({ "../fitting/liveFittingState": { getModuleChargeCapacity: () => 1 } },
    () => supply.supplyPveAmmo(bot, session, fit, options));
  assert.deepEqual((await run()).missing, { corporate: true, preferredStationID: 302, typeID: 246, quantity: 2 });
  assert.equal(stockUnits, 3);
  session.stationID = 302;
  assert.deepEqual(await run(), { success: true, spent: 0 });
  assert.equal(ammo.typeID, 246);
  assert.equal(cargo, 2);
  assert.equal(stockUnits, 0);
  assert.deepEqual(await run(), { success: true, spent: 0 });
});

test("reload fallback waits for Dogma, then transfers only real compatible cargo once", () => {
  const session = { shipID: 12 };
  const module = { itemID: 5, ownerID: 42, locationID: 12, flagID: 27 };
  const weapon = { module, typeID: 20, magazine: 10, loadedQuantity: 0, stacks: [{ itemID: 6, flagID: 5 }] };
  let queueCount = 0;
  let fallbackCount = 0;
  const dogma = {
    _getPendingModuleReload: () => null,
    queueAutomaticModuleReload(_session, _module, options) {
      assert.equal(options.chargeTypeID, 20);
      queueCount++;
      return { success: true, data: { reloadState: { completeAtMs: 6_000 } } };
    },
    _completePendingModuleReload(reload) {
      assert.equal(reload.sourceOwnerID, 42);
      assert.equal(reload.sourceFlagID, 5);
      assert.deepEqual(reload.sourceItemIDs, [6]);
      assert.equal(reload.targetQuantity, 10);
      fallbackCount++;
      return { success: true };
    },
  };
  const { attempt } = supply.reloadPveWeapon(dogma, session, weapon, null, 1000);
  assert.equal(supply.reloadPveWeapon(dogma, session, weapon, attempt, 7_999).status, "waiting");
  assert.equal(fallbackCount, 0);
  assert.equal(supply.reloadPveWeapon(dogma, session, weapon, attempt, 8_000).status, "loaded");
  assert.equal(supply.reloadPveWeapon(dogma, session, { ...weapon, loadedQuantity: 10 }, attempt, 9_000).status, "unavailable");
  assert.equal(supply.reloadPveWeapon(dogma, session, { ...weapon, stacks: [] }, attempt, 9_000).status, "unavailable");
  assert.equal(queueCount, 1);
  assert.equal(fallbackCount, 1);
});


test("spare drones use bay volume and only the launched flight uses PvE bandwidth", () => {
  const drone = { typeID: 2183, quantity: 8 };
  const fitting = {
    getAttributeIDByNames: () => null,
    getFittedModuleItems: () => [],
    getTypeAttributeValue: (_typeID, name) => name === "droneBandwidthUsed" ? 10 : 5_000,
  };
  withStubs({
    "../fitting/liveFittingState": fitting,
    "../inventory/itemStore": { ITEM_FLAGS: { DRONE_BAY: 87 }, listCharacterItems: () => [drone] },
    "./playerBotInventoryRuntime": { unitsOf: (entry) => entry.quantity },
    "../inventory/itemTypeRegistry": { resolveItemByTypeID: () => ({ volume: 10 }) },
    "../character/characterState": { getCharacterRecord: () => ({ shipID: 15, shipTypeID: 626 }) },
    "../../_secondary/fitting/fittingRuntime": { getShipFittingSnapshot: () => ({ shipAttributes: {
      283: 125, 1271: 75, 352: 5, 458: 40_000, 271: 0.8, 272: 0.8, 273: 0.8, 274: 0.8,
    } }) },
  }, () => {
    const modulePath = require.resolve(base + "playerBotCombatFitRuntime");
    delete require.cache[modulePath];
    const { buildCombatFitSnapshot } = require(modulePath);
    const bot = { characterID: 42 };
    const requiredDroneTypes = new Map([[drone.typeID, 8]]);
    assert.equal(buildCombatFitSnapshot(bot, null, { requiredDroneTypes }).fit.ready, false);
    const fit = buildCombatFitSnapshot(bot, null, { requiredDroneTypes, allowReserveDrones: true }).fit;
    assert.equal(fit.requiredDrones, 5);
    assert.equal(fit.ready, true);
  });
});


test("damage from an NPC belonging to the current PvE encounter wakes its own combat controller", async () => {
  const attack = { itemID: 20, kind: "ship", nativeNpc: true, dungeonSiteInstanceID: 4 };
  const operations = [
    { kind: "combat", mode: "security", status: "active", stage: "site-engage", siteInstanceID: 4 },
    { kind: "agent-mission", missionKind: "security", status: "active", stage: "objective", instanceID: 4 },
  ];
  const dependencies = {
    playerBots: { getBotByCharacterID: (id) => ({ characterID: id }) },
    operationRuntime: {},
    combatRuntime: {},
    miningEscortRuntime: {},
    space: {},
    logger: {},
  };
  const policy = withStubs({ "../../space/npc/pirateFactionPolicy": {} }, () => require(base + "playerBotCombatPolicy"));
  const threats = require(base + "playerBotThreatResponseRuntime");
  for (const [index, operation] of operations.entries()) {
    dependencies.operationRuntime.getOperation = () => operation;
    let woke = 0;
    const result = await withStubs({
      "./playerBotCombatPolicy": policy,
      "./playerBotAutonomyRuntime": { wakeIndustryCycleStep: async () => { woke++; } },
    }, () => threats.handleIncomingThreat({ characterID: index + 958, attackerEntity: attack }, dependencies));
    assert.equal(result.action, "wake-pve-response");
    assert.equal(woke, 1);
    assert.equal(policy.isPveEncounterNpc(operation, { ...attack, dungeonSiteInstanceID: 5 }), false);
    assert.equal(policy.isPveEncounterNpc(operation, { ...attack, session: {} }), false);
  }
});
