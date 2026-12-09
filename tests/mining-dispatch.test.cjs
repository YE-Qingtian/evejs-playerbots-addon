"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { netDemand, rankTrip, mergeDanger } = require("../integration/server/server/src/services/playerbots/playerBotMiningDispatch");

test("material reservations are counted once and only imminent receipts reduce demand", () => {
  const demand = netDemand([
    { materials: [{ typeID: 37, quantity: 8000 }, { typeID: 38, quantity: 100 }] },
  ], { 37: 4000, 38: 20 }, { 37: 1000, 38: 100 }, { 37: 3000 });
  assert.deepEqual(demand, { 37: { need: 8000, urgent: 4000 }, 38: { need: 20, urgent: 0 } });
});

test("a trip scores complementary outputs, available cheap lots, reservations and time", () => {
  const demand = { 37: { need: 80, urgent: 60 }, 38: { need: 40, urgent: 20 } };
  const market = id => ({ timelyUnits: id === 37 ? 30 : 0, replacement: 50, sellValue: () => 0 });
  const mining = { capacity: 100, rate: 1, workSeconds: 100, handlingSeconds: 30 };
  const near = { available: 100, volume: 1, portion: 10, travelSeconds: 20, outputs: [{ typeID: 37, quantity: 10 }] };
  const mixed = { ...near, travelSeconds: 40, outputs: [...near.outputs, { typeID: 38, quantity: 4 }] };
  const first = rankTrip(near, demand, market, mining, 0);
  const second = rankTrip(mixed, demand, market, mining, 0);
  assert.deepEqual(second.supplies, { 37: 50, 38: 40 });
  assert.ok(second.score > first.score);
  assert.equal(rankTrip({ ...mixed, available: 0 }, demand, market, mining, 0), null);
  assert.ok(rankTrip({ ...mixed, travelSeconds: 300 }, demand, market, mining, 0).score < first.score);
});

test("danger timestamps merge newest-first across stale and fresh records", () => {
  // A just-cancelled trip writes the newest report; a stale durable record
  // still carries an older one. Dispatch must see the newest so the belt
  // stays excluded instead of being re-picked seconds later.
  assert.deepEqual(
    mergeDanger({ 40154158: 1000 }, { 40154158: 5000, 40009866: 3000 }, null, { 40009866: 2000 }),
    { 40154158: 5000, 40009866: 3000 },
  );
  assert.deepEqual(mergeDanger(undefined, {}), {});
});

test("the production base and allowed direct neighbors are the only mining systems", () => {
  const { allowedSystems } = require("../integration/server/server/src/services/playerbots/playerBotMiningDispatch")._testing;
  const hops = { 10: [11, 12], 11: [10, 13] };
  const world = {
    getStargatesForSystem: id => (hops[id] || []).map(destinationSolarSystemID => ({ destinationSolarSystemID })),
    getSolarSystemByID: id => ({ solarSystemID: id, security: 0.8 }),
  };
  assert.deepEqual(allowedSystems(world, 10, system => system.solarSystemID !== 12).map(x => x.systemID), [10, 11]);
});
