"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");

const dir = "../integration/server/server/src/services/playerbots/";
const { createPlanner } = require(dir + "playerBotDirectorPlanner");
const { _testing } = require(dir + "playerBotDirectorProcessRuntime");

test("legacy ship upgrades inspect the current ship's fit with or without a matching kit", () => {
  const source = fs.readFileSync(path.resolve(__dirname, dir, "playerBotOperationRuntime.js"), "utf8");
  const bot = { characterID: 1 };
  const rung = { hullTypeID: 100, moduleTypeIDs: [200] };
  const character = { shipTypeID: 100, shipID: 300 };
  let kit = null;
  let fitted = [{ typeID: 200, flagID: 11 }];
  const modules = {
    "./playerBotShipKitRuntime": { get: () => kit },
    "./playerBotFitCatalogRuntime": { ladderRungFor: () => null },
    "../inventory/itemStore": {
      ITEM_FLAGS: { CARGO_HOLD: 5, DRONE_BAY: 87 },
      listCharacterItems(id, { locationID, flagID }) {
        assert.equal(id, bot.characterID);
        assert.equal(locationID, character.shipID);
        return flagID ? [] : fitted;
      },
    },
    "../fitting/liveFittingState": { isEffectivelyOnlineModule: () => true },
  };
  const start = source.indexOf("function nextShipUpgrade(");
  const end = source.indexOf("function startCombatReplenishment(", start);
  const { nextShipUpgrade, legacyShipUpgrade } = vm.runInNewContext(
    source.slice(start, end) + "\n({ nextShipUpgrade, legacyShipUpgrade });",
    {
      getCharacterRecord: () => character,
      roleLadder: () => [rung],
      canPickRung: () => true,
      require(name) {
        assert.ok(Object.hasOwn(modules, name), name);
        return modules[name];
      },
    },
  );
  assert.equal(nextShipUpgrade(bot, "mining"), null);
  fitted = [];
  assert.equal(nextShipUpgrade(bot, "mining")?.replenishOnly, true);
  kit = { fromHullTypeID: 100, role: "mining" };
  assert.equal(nextShipUpgrade(bot, "mining")?.replenishOnly, true);
  assert.equal(legacyShipUpgrade(bot, "mining", {}, 100)?.replenishOnly, true);
});

for (const [mode, runDirector, message] of [
  ["throws", () => { throw new Error("director failed"); }, "director failed"],
  ["rejects", () => Promise.reject("x".repeat(150)), "x".repeat(150)],
]) {
  test(`director reports all planned pilots when it ${mode}`, async (t) => {
    const { state, deps, execute } = _testing;
    const totals = { batches: 0, tried: 0, assigned: 0, nothing: 0, failed: 0, skipped: 0 };
    const planner = createPlanner({ random: () => 0.5 });
    const now = Date.now();
    const ids = planner.plan({
      now, tickSeconds: 5, maxOnline: 10, working: 0,
      idle: [1, 2].map((id) => ({ id, specialty: "mining", corporationID: 10 })),
    });
    assert.equal(ids.length, 2);
    assert.equal(planner.status().inFlight, ids.length);
    const sent = [];
    t.mock.method(deps, "bots", () => ({
      getPlanningRoster: () => ids.map((characterID) => ({ characterID })),
    }));
    t.mock.method(deps, "director", () => ({ runDirector }));
    const previousState = { child: state.child, lastError: state.lastError, lastBatch: state.lastBatch, totals: state.totals };
    t.after(() => Object.assign(state, previousState));
    Object.assign(state, {
      totals,
      child: {
        connected: true,
        send(payload) {
          sent.push(payload);
          if (payload.type === "results") planner.report(payload.results, payload.now);
        },
      },
    });

    await execute(ids);

    const reason = `execute error: ${message}`.slice(0, 140);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].type, "results");
    assert.deepEqual(sent[0].results, ids.map((id) => ({ id, outcome: "failed", reason })));
    assert.equal(planner.status().inFlight, 0);
    assert.equal(state.lastError, `execute: ${message}`);
    assert.equal(state.lastBatch.failed, ids.length);
    assert.deepEqual(state.totals, { batches: 1, tried: 2, assigned: 0, nothing: 0, failed: 2, skipped: 0 });
  });
}
