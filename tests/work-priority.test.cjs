"use strict";

// Specialty is a corporation's first priority, not its only work.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const priority = require("../integration/server/server/src/services/playerbots/playerBotWorkPriorityRuntime");

const none = () => ({ priorityIDs: [] });

test("most pilots lead with their specialty, a share leads with another priority, with PI disabled", (t) => {
  const previous = process.env.EVEJS_PLAYER_BOTS_PI_ENABLED;
  process.env.EVEJS_PLAYER_BOTS_PI_ENABLED = "0";
  t.after(() => {
    if (previous === undefined) delete process.env.EVEJS_PLAYER_BOTS_PI_ENABLED;
    else process.env.EVEJS_PLAYER_BOTS_PI_ENABLED = previous;
  });
  let lead = 0;
  const kinds = new Set();
  for (let id = 1; id <= 2000; id += 1) {
    const order = priority.workOrder({ characterID: 90000000 + id, specialty: "planetary", corporationID: 1 }, { readPriorities: none });
    assert.ok(!order.includes("planetary") && order.includes("mining") && order.includes("trade") && order.includes("industry"));
    if (order[0] === "mining") lead += 1;
    else kinds.add(order[0]);
  }
  const share = 1 - lead / 2000;
  assert.ok(share > 0.33 && share < 0.47, `secondary share ${share}`);
  assert.deepEqual([...kinds].sort(), ["industry", "trade"]);
});

test("dashboard priorities come right after the specialty", () => {
  const read = () => ({ priorityIDs: ["security", "logistics"] });
  const order = priority.workOrder({ characterID: 3, specialty: "industry", corporationID: 1 }, { readPriorities: read });
  const rest = order.filter((kind) => kind !== order[0]);
  assert.ok(order.includes("combat") && order.indexOf("combat") <= 2, order.join(","));
  assert.equal(priority.primaryKind({ specialty: "piracy" }), "combat");
  assert.equal(priority.primaryKind({ specialty: "planetary" }), "planetary");
  assert.equal(priority.primaryKind({}), "mining");
  assert.ok(rest.length >= 3);
});
