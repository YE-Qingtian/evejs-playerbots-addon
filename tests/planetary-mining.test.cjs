"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const test = require("node:test");
const vm = require("node:vm");

const services = "../integration/server/server/src/services/playerbots/";
const read = name => fs.readFileSync(require.resolve(services + name), "utf8");
const extract = (source, name) => source.match(new RegExp(`function ${name}\\([\\s\\S]*?\\n}`))[0];

test("all bot mining requires a progression hull and an online non-civilian laser", () => {
  const source = read("playerBotOperationRuntime");
  const bot = { characterID: 1, specialty: "planetary" };
  const items = [{ typeID: 3651, flagID: 28, online: true }];
  const modules = {
    "../inventory/itemStore": { listCharacterItems: () => items },
    "../mining/miningDogma": { isMiningEffectRecord: (_effect, item) => [3651, 483].includes(item.typeID) },
    "../fitting/liveFittingState": { isEffectivelyOnlineModule: item => item.online },
    "./playerBotFitResolver": { isProgressionHull: typeID => [32880, 17480, 22544].includes(typeID) },
  };
  const getMiningModules = vm.runInNewContext(
    extract(source, "getMiningModules") + "\ngetMiningModules",
    { require: id => modules[id] },
  );
  const venture = { shipID: 10, shipTypeID: 32880 };
  assert.equal(getMiningModules(bot, venture).length, 0);
  items.push({ typeID: 483, flagID: 27, online: true });
  assert.equal(getMiningModules(bot, { ...venture, shipTypeID: 606 }).length, 0);
  assert.equal(getMiningModules({ ...bot, specialty: "security" }, venture).length, 1);
  items[1].online = false;
  assert.equal(getMiningModules(bot, venture).length, 0);
});

test("a missing PI receipt only resumes collection for a unique matching physical payload", () => {
  const start = Date.parse("2026-11-29T12:00:00Z");
  const launch = { launchID: 5, itemID: 50, planetID: 6, commandPinID: 7, solarSystemID: 8,
    createdAt: new Date(start + 30).toISOString() };
  let launches = [launch];
  let cargo = [{ typeID: 2398, stacksize: 19 }];
  const recover = vm.runInNewContext(
    extract(read("playerBotOperationRuntime"), "recoverPhysicalPIExport") + "\nrecoverPhysicalPIExport",
    {
      require: name => name.includes("itemStore")
        ? { findItemById: () => ({ ownerID: 2, locationID: 8 }), listCharacterItems: () => cargo }
        : { listLaunchesForCharacter: () => launches },
      countCommodityUnits: () => 20,
      record() {},
    },
  );
  const operation = { characterID: 2, status: "review", lastError: "has no durable launch receipt",
    exportRequest: launch, exportAttempt: { operationKey: "pi:1", startedAtMs: start, commodities: { 2398: 20 } } };
  assert.equal(recover(operation), false);
  cargo = [{ typeID: 2398, stacksize: 20 }];
  launches = [launch, { ...launch, launchID: 9, itemID: 90 }];
  assert.equal(recover(operation), false);
  launches = [launch];
  assert.equal(recover(operation), true);
  assert.equal(operation.containerID, 50);
  assert.equal(operation.stage, "collect");
  assert.equal(operation.exportAttempt, null);
});

test("miners prefer a usable ore anomaly and skip private, unsafe or recently failed grids", () => {
  const pick = vm.runInNewContext(
    extract(read("playerBotOperationRuntime"), "pickMiningAnomaly") + "\npickMiningAnomaly",
    {
      BELT_DANGER_MS: 100,
      worldData: {
        getStargatesForSystem: () => [{ destinationSolarSystemID: 2 }, { destinationSolarSystemID: 3 }],
        getSolarSystemByID: id => ({ security: id === 2 ? 0.2 : 0.8 }),
      },
      require: () => ({
        isSystemAllowed: () => true,
        listActiveInstancesBySystem: systemID => ({
          1: [{ siteFamily: "ice", metadata: { siteID: 5 } },
            { siteFamily: "ore", instanceScope: "private", metadata: { siteID: 4 } },
            { siteFamily: "ore", metadata: { siteID: 6 } }],
          2: [{ siteFamily: "ore", metadata: { siteID: 7 } }],
          3: [{ siteFamily: "ore", instanceID: 99, metadata: { siteID: 8, label: "Ore Deposit" } }],
        })[systemID].map(site => ({ siteKind: "anomaly", instanceScope: "shared", instanceID: 10, ...site })),
      }),
    },
  );
  assert.equal(pick({}, 1, 200).itemID, 6);
  assert.equal(pick({ dangerousBelts: { 6: 150 } }, 1, 200).systemID, 3);
  assert.equal(pick({ dangerousBelts: { 6: 150 } }, 1, 200).instanceID, 99);
});

test("a funded corporate shipment may depart its low-sec depot via a high-sec route", () => {
  const allowed = vm.runInNewContext(
    extract(read("playerBotOperationRuntime"), "canUseFreightRoute") + "\ncanUseFreightRoute",
  );
  const route = { success: true, risk: { lowsecSystemIDs: [30000186], nullsecSystemIDs: [] } };
  assert.equal(allowed(route), false);
  assert.equal(allowed(route, 30000186), true);
  assert.equal(allowed({ ...route, risk: { lowsecSystemIDs: [30000186, 30000163] } }, 30000186), false);
  assert.equal(allowed({ ...route, risk: { nullsecSystemIDs: [30002440] } }, 30000186), false);
});

test("a trader can recover remote ore through the corporation's low-sec HQ", () => {
  const hqSystemID = 30000186;
  const stationID = 60000529;
  const hqStationID = 1030000000000;
  const canUseFreightRoute = vm.runInNewContext(
    extract(read("playerBotOperationRuntime"), "canUseFreightRoute") + "\ncanUseFreightRoute",
  );
  const pickup = { itemID: 100, stationID, createdAt: Date.now() };
  const item = { itemID: 100, locationID: stationID, ownerID: 98000001, flagID: 62, stacksize: 1063 };
  const route = { success: true, risk: { lowsecSystemIDs: [hqSystemID] }, hops: 1, gates: [1] };
  const pick = vm.runInNewContext(
    extract(read("playerBotCorpDepositRuntime"), "pickMiningShipment") + "\npickMiningShipment",
    {
      positive: Number,
      resolveDepot: () => ({ systemID: hqSystemID, stationID: hqStationID }),
      state: { deps: { itemStore: () => ({ findItemById: () => item }) } },
      pickMiningSale: () => null,
      miningPickups: () => ({ read: () => ({ 100: pickup }) }),
      isDepositable: () => true,
      FLAG_CORP_DELIVERIES: 62,
      require(id) {
        if (id === "./playerBotVillagerEconomyRuntime") return { isPlayerManaged: () => false };
        if (id === "./playerBotInventoryRuntime") return {
          getUnitVolume: () => 1.2, unitsOf: stack => stack.stacksize, getCargoBayFree: () => 14000,
        };
        if (id === "./playerBotSpaceRuntime") return {
          previewSystemRoute: () => route, findStargateRoute: () => route,
        };
        if (id === "../../space/worldData") return { getStationByID: () => ({ solarSystemID: 30000184 }) };
        throw new Error(id);
      },
    },
  );
  const trader = { specialty: "trade", corporationID: 98000001 };
  const operations = { canUseFreightRoute, hasRoleShipFit: () => true, listActiveOperationRecords: () => [] };
  const shipment = pick(trader, operations);
  assert.equal(shipment.sourceStationID, stationID);
  assert.equal(shipment.destinationStationID, hqStationID);
  assert.equal(shipment.itemIDs.join(","), "100");

  route.risk.lowsecSystemIDs.push(30000163);
  assert.equal(pick(trader, operations), null);
});
