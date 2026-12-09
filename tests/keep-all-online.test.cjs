"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const root = path.resolve(__dirname, "../integration/server/server/src/services/playerbots");

test("keep-all-online includes every idle and docked pilot with director dispatch enabled", () => {
  const env = { EVEJS_PLAYER_BOTS_KEEP_ALL_ONLINE: "1", EVEJS_PLAYER_BOTS_DOCKED_DATA: "1" };
  let dormancyChecks = 0;
  const mocks = {
    "./playerBotCapacityRuntime": { getHumanControlledBotIDs: () => [] },
    "./playerBotDirectorProcessRuntime": { enabled: () => true },
    "./playerBotConfigurationRuntime": { getSettings: () => ({ maxOnline: 257 }) },
    "./playerBotOperationRecords": { listReadOnlyActiveOperations: () => [{ characterID: 1 }] },
    "./playerBotIndustryCycleRuntime": { listActiveCycles: () => [] },
    "./playerBotDormancyRuntime": { check: () => { dormancyChecks += 1; return { until: Infinity }; } },
  };
  function load(name, extra = "") {
    const module = { exports: {} };
    const source = fs.readFileSync(path.join(root, name + ".js"), "utf8");
    vm.runInNewContext(source + extra, {
      module, process: { env }, require: (id) => mocks[id] || {},
    });
    return module.exports;
  }
  mocks["./playerBotConnectionScheduleRuntime"] = load("playerBotConnectionScheduleRuntime");
  const sight = load("playerBotSightRuntime");
  mocks["./playerBotSightRuntime"] = { ...sight, isDockedPilot: () => true, pinnedIDs: () => [], playerArea: () => ({ near: new Set() }) };
  const space = load("playerBotSpaceRuntime", "\nmodule.exports.workSplitForTest = splitWork;");
  const roster = Array.from({ length: 257 }, (_, i) => ({ characterID: i + 1, stationID: 1030000000001 }));
  const options = { maxConnected: 257, humanCorporations: [] };
  assert.equal(sight.enabled(), false);
  assert.deepEqual([...space.getConnectionPlan(roster, options).characterIDs], roster.map((bot) => bot.characterID));
  assert.deepEqual([...space.workSplitForTest().live], [1]);
  assert.equal(dormancyChecks, 0);

  env.EVEJS_PLAYER_BOTS_KEEP_ALL_ONLINE = "0";
  assert.equal(sight.enabled(), true);
  assert.deepEqual([...space.getConnectionPlan(roster, options).characterIDs], []);
  assert.equal(dormancyChecks, 1);
});
