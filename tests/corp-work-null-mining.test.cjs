"use strict";

// A work order for a corporation whose HQ is in null-sec mines in its own
// space (a moon field near home first, then its territory), never sent off
// to high-sec belts (live 2026-12-06: 105 miners of a null-sec corp).
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const dir = path.join(__dirname, "../integration/server/server/src/services/playerbots");
// Stand-ins for the moon-field and territory runtimes (they load the game).
function fake(file, exports) {
  const filename = path.join(dir, file);
  require.cache[filename] = { id: filename, filename, loaded: true, exports };
  return exports;
}
const moon = fake("playerBotMoonMiningRuntime.js", { nearestField: () => null });
const territory = fake("playerBotTerritoryRuntime.js", { findTerritorialMiningBase: () => null });
const corp = require(path.join(dir, "playerBotCorpCommands.js"));

function setup({ field = null, base = null, belts = [] } = {}) {
  const calls = [];
  corp.configure({
    operations: () => ({ startMining: (name, trips, options) => { calls.push(options); return { success: true }; } }),
    worldData: () => ({ getAsteroidBeltsForSystem: () => belts, getSolarSystemByID: () => ({ security: -0.3 }) }),
  });
  const savedField = moon.nearestField;
  const savedBase = territory.findTerritorialMiningBase;
  moon.nearestField = () => field;
  territory.findTerritorialMiningBase = () => base;
  const restore = () => { moon.nearestField = savedField; territory.findTerritorialMiningBase = savedBase; corp.reset(); };
  const job = { trips: 3, headquarters: { kind: "structure", stationID: 1030000000000, systemID: 30004000, hasQuantumCore: true } };
  return { calls, job, restore };
}

const bot = { characterID: 9001, characterName: "Miner", corporationID: 98000003 };

test("null-sec work order: a moon field near home comes first, as territory", () => {
  const { calls, job, restore } = setup({ field: { structureID: 1030000000555, solarSystemID: 30004001, jumps: 1 }, base: { stationID: 1030000000000 } });
  try {
    assert.equal(corp._testing.startMiningFor(bot, job).success, true);
    assert.equal(calls[0].stationID, 1030000000555);
    assert.equal(calls[0].territorialOperation, true);
  } finally { restore(); }
});

test("null-sec work order: no field, the territory's mining base", () => {
  const { calls, job, restore } = setup({ base: { stationID: 1030000000777 } });
  try {
    corp._testing.startMiningFor(bot, job);
    assert.equal(calls[0].stationID, 1030000000777);
    assert.equal(calls[0].territorialOperation, true);
  } finally { restore(); }
});

test("null-sec work order: HQ belts before any trip to high-sec", () => {
  const { calls, job, restore } = setup({ belts: [{ itemID: 1 }] });
  try {
    corp._testing.startMiningFor(bot, job);
    assert.equal(calls[0].stationID, 1030000000000);
    assert.equal(calls[0].territorialOperation, true);
  } finally { restore(); }
});
