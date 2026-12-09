"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const test = require("node:test");
const vm = require("node:vm");
const source = fs.readFileSync(require.resolve(
  "../integration/server/server/src/services/playerbots/playerBotDirectorRuntime.js",
), "utf8");
const capacityCheck = source.match(/function canAssignAtCapacity[\s\S]*?\n}/)[0];

test("an overpopulated system can relocate idle pilots before its work slots are full", () => {
  const candidateCheck = source.match(/const residentOverLimit = [\s\S]*?;\s*const overSystemLimit = [\s\S]*?;/)[0];
  const relocationChoice = source.match(/function choosePostCapacityAssignment[\s\S]*?\n}/)[0];
  const canStartRelocation = vm.runInNewContext(`
    ${capacityCheck}
    ${relocationChoice}
    (residentCount, working, humanControlled, watched = true) => {
      const systemID = 1;
      const jitaSystemID = 2;
      const crowdingWatched = new Set(watched ? [systemID] : []);
      const autonomousSystemLimit = 30;
      const workingBySystem = new Map([[systemID, working]]);
      ${candidateCheck}
      const assignment = choosePostCapacityAssignment(null, residentOverLimit ? residentCount : 0, autonomousSystemLimit, humanControlled, 2);
      return Boolean(assignment && canAssignAtCapacity({
        assignmentKind: assignment.kind, overSystemLimit: overSystemLimit || (assignment.kind === "relocate" && residentOverLimit), activeRelocations: 0, humanControlled,
      }));
    }
  `, { getMaxConcurrentCapacityRelocations: () => 10 });
  assert.equal(canStartRelocation(112, 1, false), true);
  assert.equal(canStartRelocation(30, 1, false), false);
  assert.equal(canStartRelocation(112, 1, true), false);
  assert.equal(canStartRelocation(112, 1, false, false), false);
});

test("mining escorts can use a bounded reserve when ordinary work fills capacity", () => {
  const canAssign = vm.runInNewContext(capacityCheck + "\ncanAssignAtCapacity");
  assert.equal(canAssign({ active: 80, limit: 80, assignmentKind: "combat" }), false);
  assert.equal(canAssign({ active: 83, limit: 80, assignmentKind: "combat", miningEscort: true }), true);
  assert.equal(canAssign({ active: 84, limit: 80, assignmentKind: "combat", miningEscort: true }), false);
});
