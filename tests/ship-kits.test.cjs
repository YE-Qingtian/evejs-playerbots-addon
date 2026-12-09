"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const vm = require("node:vm");
const dir = "../integration/server/server/src/services/playerbots/";
const source = fs.readFileSync(path.resolve(__dirname, dir, "playerBotShipKitRuntime.js"), "utf8");

test("corporation kits plan without skills, reserve complete stock once, and release used stock", () => {
  const members = [1, 2].map(characterID => ({ characterID, corporationID: 5, specialty: "security" }));
  const characters = new Map(members.map(bot => [bot.characterID, { shipTypeID: 24698 }]));
  const needs = [{ typeID: 100, quantity: 1 }, { typeID: 200, quantity: 2 }];
  const held = new Map([[100, 1], [200, 1]]);
  const personal = new Map();
  const plan = { corporationID: 5, hubStationID: 9 };
  const module = { exports: {} };
  const mocks = {
    "./playerBotVillagerEconomyRuntime": { enabled: () => true },
    "./playerBotOperationRuntime": {
      peekOperation: () => null,
      progressionShipTarget: () => ({ rung: { hullTypeID: 100 }, keepPreviousHull: false }),
      getUpgradePackageNeeds: () => needs,
    },
    "../character/characterState": { peekCharacterRecord: id => characters.get(id) },
    "./playerBotInventoryRuntime": {
      countHangar: (bot, stationID, typeID) => personal.get(bot.characterID)?.get(typeID) || 0,
    },
    "./playerBotIndustryChainRuntime": {
      getPlan: () => plan,
      reserveShipKit(ownerPlan, kit, missing) {
        assert.equal(ownerPlan, plan);
        kit.reservedAt = Date.now();
        kit.reservedNeeds = missing;
      },
    },
    "./playerBotIndustryStock": {
      isSupplyManaged: () => true,
      countIssueStock: (bot, stationID, typeID) =>
        (held.get(typeID) || 0) - module.exports.reservedStock(plan, stationID, typeID, bot.characterID),
    },
    "./playerBotFitSkills": { requiredSkillsRecursive: () => [[3310, 3]] },
    "./playerBotFitResources": { fitsResources: () => true },
  };
  vm.runInNewContext(source, {
    module, process: { env: { EVEJS_PLAYER_BOTS_CORPORATION_SHIP_KITS: "1" } },
    require(name) {
      assert.ok(mocks[name], name);
      return mocks[name];
    },
  });
  const kits = module.exports;
  plan.shipKits = kits.planKits(plan, null, members);
  assert.equal(plan.shipKits.length, 2);
  assert.equal(plan.shipKits[0].keepPreviousHull, false);
  assert.equal(JSON.stringify(kits.stockTargets(plan, members).map(t => [t.typeID, t.units])), "[[100,2],[200,4]]");
  assert.equal(kits.trainingGoals(members[0]).length, 0);
  assert.equal(plan.shipKits[0].reservedAt, undefined);
  held.set(200, 2);
  assert.equal(kits.trainingGoals(members[0])[0][0], 3310);
  assert.equal(kits.readyFor(members[1], { reserve: true }), null);
  assert.equal(kits.reservedStock(plan, 9, 200), 2);
  held.set(200, 1);
  personal.set(1, new Map([[200, 1]]));
  assert.equal(kits.reservedStock(plan, 9, 200), 1);
  characters.set(1, { shipTypeID: 100 });
  assert.equal(kits.reservedStock(plan, 9, 200), 0);
});
