"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const root = path.resolve(__dirname, "../integration/server/server/src/services/playerbots");

const NULLSEC = 30002423;
const HIGHSEC = 30000142;
const BELT = 40154158;

function loadEscort({ bots = [], characters = {}, operations = [], security = {} } = {}) {
  const filename = path.join(root, "playerBotMiningEscortRuntime.js");
  const module = { exports: {} };
  const byCharacter = new Map(operations.map((entry) => [Number(entry.characterID), entry]));
  const services = {
    "../../space/worldData": {
      getSolarSystemByID: (id) => ({ security: security[id] ?? 0.9 }),
      getStationByID: () => null,
      getStructureByID: () => null,
    },
    "../inventory/itemTypeRegistry": { resolveItemByTypeID: () => ({ groupName: "Cruiser" }) },
    "../character/characterState": { peekCharacterRecord: (id) => characters[id] || {} },
    "./playerBotRuntime": {
      listBots: () => bots,
      getBotByCharacterID: (id) => bots.find((bot) => Number(bot.characterID) === Number(id)) || null,
    },
    "./playerBotOperationRuntime": {
      hasRoleShipFit: () => true,
      getRoleShipFitProfile: () => ({ maxSiteDifficulty: 5 }),
      listActiveOperationRecords: () => operations,
      listActiveOperations: () => operations,
      getOperation: (id) => byCharacter.get(Number(id)) || null,
      startCombat: () => { throw new Error("startCombat must not be called"); },
    },
    "./playerBotHomeBaseRuntime": {
      securityHome: (bot) => ({ systemID: characters[bot.characterID]?.solarSystemID || HIGHSEC }),
      jumpsBetween: (a, b) => (a === b ? 0 : 1),
      securityRangeJumps: () => 3,
    },
    "./playerBotSpaceRuntime": {
      previewSystemRoute: () => ({ success: true, hops: 0 }),
      getSpaceState: () => null,
    },
    "./playerBotCombatFitRuntime": { beltCombatContribution: () => 1, getWeaponPatrolProfile: () => null },
    "./playerBotLocalDefenseAdapter": { hasLease: () => false },
    "./playerBotInterruptRuntime": { hasPending: () => false, isBusy: () => false },
    "./playerBotFleetCommandRuntime": { isEnrolledInPersonFleet: () => false, releaseForMiningEscort: () => {} },
    "./playerBotLocalDefenseConfig": { get: () => ({ enabled: false }) },
  };
  vm.runInNewContext(fs.readFileSync(filename, "utf8"), {
    module, Map, Set, Date, performance, structuredClone, process: { env: {} },
    require(id) {
      assert.ok(Object.hasOwn(services, id), "Unexpected dependency: " + id);
      return services[id];
    },
  }, { filename });
  return module.exports;
}

const miner = { characterID: 13, specialty: "industry", corporationID: 100 };
const guard = { characterID: 21, specialty: "security", corporationID: 100, status: "active" };
const baseCharacters = {
  13: { corporationID: 100, allianceID: 200, shipTypeID: 32880, solarSystemID: NULLSEC },
  21: { corporationID: 100, allianceID: 200, shipTypeID: 626, solarSystemID: NULLSEC },
};
const nullsec = { [NULLSEC]: -0.2, [HIGHSEC]: 0.9 };

test("a free validated escort in range makes a tier-5 belt dispatchable", () => {
  const escorts = loadEscort({ bots: [miner, guard], characters: baseCharacters, operations: [], security: nullsec });
  assert.equal(escorts.hasAvailableEscort(miner, NULLSEC, BELT, []), true);
});

test("a busy escort on another belt does not count, a same-belt patrol does", () => {
  const busyElsewhere = { characterID: 21, kind: "combat", mode: "security", status: "active", stage: "engage", beltID: 999, targetSystemID: NULLSEC };
  let escorts = loadEscort({ bots: [miner, guard], characters: baseCharacters, operations: [busyElsewhere], security: nullsec });
  assert.equal(escorts.hasAvailableEscort(miner, NULLSEC, BELT, [busyElsewhere]), false);

  const samePatrol = { ...busyElsewhere, beltID: BELT };
  escorts = loadEscort({ bots: [miner, guard], characters: baseCharacters, operations: [samePatrol], security: nullsec });
  assert.equal(escorts.hasAvailableEscort(miner, NULLSEC, BELT, [samePatrol]), true);
});

test("escorts from unrelated corporations and alliances never count", () => {
  const characters = {
    ...baseCharacters,
    21: { corporationID: 999, allianceID: 999, shipTypeID: 626, solarSystemID: NULLSEC },
  };
  const stranger = { ...guard, corporationID: 999 };
  const escorts = loadEscort({ bots: [miner, stranger], characters, operations: [], security: nullsec });
  assert.equal(escorts.hasAvailableEscort(miner, NULLSEC, BELT, []), false);
});

test("high-sec belts need no escort availability at all", () => {
  const escorts = loadEscort({ bots: [miner], characters: baseCharacters, operations: [], security: nullsec });
  assert.equal(escorts.hasAvailableEscort(miner, HIGHSEC, BELT, []), true);
});

test("registration-only mode adopts the escort already covering the belt", () => {
  const existing = {
    characterID: 21, kind: "combat", mode: "security", status: "active", stage: "engage",
    beltID: BELT, targetSystemID: NULLSEC, miningEscortGroupKey: `${NULLSEC}:${BELT}`, miningEscortFitTier: 5,
  };
  const escorts = loadEscort({
    bots: [miner, guard], characters: baseCharacters, operations: [existing], security: nullsec,
  });
  const operation = { characterID: 13, kind: "mine", status: "active", stage: "mining", beltID: BELT, miningEscortSystemID: NULLSEC };
  const result = escorts.ensureMiningEscort(miner, operation, { registerOnly: true });
  assert.equal(result.assigned, true);
  assert.equal(operation.escortCharacterID, 21);
  assert.equal(operation.miningEscortGroupKey, `${NULLSEC}:${BELT}`);
});

test("registration-only mode never starts a new escort operation", () => {
  const escorts = loadEscort({ bots: [miner, guard], characters: baseCharacters, operations: [], security: nullsec });
  const operation = { characterID: 13, kind: "mine", status: "active", stage: "mining", beltID: BELT, miningEscortSystemID: NULLSEC };
  const result = escorts.ensureMiningEscort(miner, operation, { registerOnly: true });
  assert.equal(result.assigned, false);
  assert.equal(result.registered, true);
  assert.equal(operation.miningEscortGroupKey, `${NULLSEC}:${BELT}`);
  assert.equal(operation.escortCharacterID, undefined);
});
