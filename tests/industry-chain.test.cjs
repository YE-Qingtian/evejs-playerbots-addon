"use strict";

// Corporation industry chains: job ordering, doctrine demand, gathering hauls.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const chain = require("../integration/server/server/src/services/playerbots/playerBotIndustryChainRuntime");
const gathering = require("../integration/server/server/src/services/playerbots/playerBotGatheringRuntime");

const writes = [];
chain._testing.setRepo({ ensureTable() {}, read: () => ({ success: false }), write: (...args) => writes.push(args) });

test("jobs are claimed only once the jobs making their inputs are done", () => {
  chain._testing.memory.plans = {};
  const plan = { corporationID: 98000001, jobs: [
    { id: 1, activity: "reaction", productTypeID: 200, blueprintTypeID: 1200, materials: [{ typeID: 16634 }], status: "queued" },
    { id: 2, activity: "invention", productTypeID: 1400, blueprintTypeID: 1300, materials: [{ typeID: 20410 }], status: "queued" },
    { id: 3, activity: "manufacturing", productTypeID: 400, blueprintTypeID: 1400, materials: [{ typeID: 200 }], status: "queued" },
  ] };
  assert.equal(chain._testing.claimJob(plan, 7).id, 1);
  assert.equal(chain._testing.claimJob(plan, 8).id, 2);
  assert.equal(chain._testing.claimJob(plan, 9), null, "the T2 build waits for its reaction and its invention");
  plan.jobs[0].status = "done";
  plan.jobs[1].status = "done";
  assert.equal(chain._testing.claimJob(plan, 9).id, 3);
  assert.ok(writes.length >= 3);
});

test("industry job times convert from file time", () => {
  const ms = Date.UTC(2026, 10, 28);
  const filetime = (BigInt(ms) + 11_644_473_600_000n) * 10_000n;
  assert.equal(chain._testing.filetimeToMs(filetime.toString()), ms);
  assert.equal(chain.speed() >= 1, true);
});

test("a gathering haul is value-balanced across what the plan needs", () => {
  const prices = { 1: 1_000, 2: 100_000, 3: 50_000_000 };
  const haul = gathering._testing.planHaul({ 1: 5_000, 2: 100, 3: 2 }, 30, (id) => prices[id], () => 0.5);
  const value = Object.entries(haul).reduce((sum, [id, units]) => sum + prices[id] * units, 0);
  assert.ok(value <= 10_000_000 + 1, `value ${value}`);
  assert.equal(haul["1"], 5_000);
  assert.equal(haul["2"], 50);
  assert.equal(haul["3"], undefined);
  assert.deepEqual(gathering._testing.planHaul({}, 30, () => 1), {});
});

test("gathering bases from the nearest suitable system with a station", () => {
  const { deps } = gathering._testing;
  const world = {
    getStationByID: (id) => ({ 60000001: { solarSystemID: 1 } })[id],
    getStructureByID: () => null,
    getSolarSystemByID: (id) => ({ 1: { security: 0.9 }, 2: { security: 0.3 }, 3: { security: 0.1 } })[id],
    getStationsForSystem: (id) => (id === 3 ? [{ stationID: 60000003 }] : id === 1 ? [{ stationID: 60000001 }] : []),
  };
  deps.worldData = () => world;
  deps.quiet = () => ({ _testing: { neighbours: (id) => ({ 1: [2], 2: [1, 3], 3: [2] })[id] || [] } });
  const site = gathering._testing.findSiteSystem(60000001, { maxJumps: 4, security: (sec) => sec < 0.45 });
  assert.deepEqual({ ...site }, { systemID: 3, stationID: 60000003 });
});

test("delivery failures keep the original job and never make it claimable for installation", () => {
  const { deps, serviceRunningJobs, claimJob } = chain._testing;
  const priorIndustry = deps.industry;
  const priorSpace = deps.space;
  const job = { id: 8, industryJobID: 99, status: "running" };
  const plan = { corporationID: 98000001, jobs: [job] };
  const operation = { runningJobs: [8] };
  const records = [];
  const kit = { record: (_operation, msg) => records.push(msg), save() {} };
  let attempts = 0;
  let nativeStatus = 3;
  deps.industry = () => ({
    getJobByID: () => ({ status: nativeStatus }),
    deliverIndustryJob() {
      attempts += 1;
      if (attempts === 1) throw Error("IndustryJobNotFound");
      nativeStatus = 101;
      return { success: true };
    },
  });
  deps.space = () => ({ getActorSession: () => ({}) });
  try {
    serviceRunningJobs(operation, {}, kit, plan);
    assert.equal(job.status, "running");
    assert.equal(job.industryJobID, 99);
    assert.match(job.error, /IndustryJobNotFound/);
    assert.deepEqual(operation.runningJobs, [8]);
    assert.equal(claimJob(plan, 7), null);
    serviceRunningJobs(operation, {}, kit, plan);
    assert.equal(attempts, 1);
    job.deliveryRetryAt = 1;
    serviceRunningJobs(operation, {}, kit, plan);
    assert.equal(attempts, 2);
    assert.equal(job.status, "done");
    assert.deepEqual(operation.runningJobs, []);
    assert.match(records[0], /Delivered job 99/);
  } finally {
    deps.industry = priorIndustry;
    deps.space = priorSpace;
  }
});

// ---------------------------------------------------------------------------
// A blueprint that is owned but busy (installed in a job, researching or being
// copied) is not missing: prepareBlueprint must wait/requeue instead of
// demanding another BPO purchase, a free copy must still be usable, and a
// blocked job must not stop unrelated ready jobs from being claimed.

function blueprintHarness(entries, options = {}) {
  const deps = chain._testing.deps;
  const saved = { graph: deps.graph, industry: deps.industry, itemStore: deps.itemStore, registry: deps.registry, industryStaticData: deps.industryStaticData, skillState: deps.skillState };
  const states = new Map(entries.map((entry) => [entry.item.itemID, entry.state]));
  const items = entries.map((entry) => entry.item);
  let scans = 0;
  deps.graph = () => ({
    blueprintSource: (_graph, id) => ({ kind: (options.sources || {})[id] || "market" }),
    getServerGraph: () => ({ blueprints: new Map([[501, { maxProductionLimit: 10 }], [1300, { maxProductionLimit: 10 }], [1400, { maxProductionLimit: 10 }]]) }),
  });
  deps.industry = () => ({
    getBlueprintState: (itemID) => states.get(itemID) || {},
    getBlueprintByItemID: (itemID) => items.find((item) => item.itemID === itemID) || null,
  });
  deps.itemStore = () => ({
    ITEM_FLAGS: { HANGAR: 4 },
    listContainerItems: () => { scans += 1; return items; },
    listCharacterItems: () => [],
    transferItemToOwnerLocationIdempotent: () => ({ success: true }),
  });
  deps.registry = () => ({ resolveItemByTypeID: (id) => ({ typeID: id, categoryID: 9 }) });
  deps.industryStaticData = () => ({ getBlueprintByTypeID: () => null, getBlueprintDefinitionByTypeID: () => null });
  deps.skillState = () => ({ getCharacterSkillMap: () => new Map() });
  chain._testing.memory.plans = {};
  return { restore: () => Object.assign(deps, saved), states, scans: () => scans };
}

function bpEntry(itemID, typeID, state) {
  return { item: { itemID, typeID, ownerID: 98000002, locationID: 777, flagID: 117, singleton: true, stacksize: 1 }, state };
}

function bpPlan(jobs) {
  return { corporationID: 98000002, officeID: 777, hubStationID: 60000001, jobs, nextJobID: 100, history: [] };
}

const bpBot = { characterID: 7, corporationID: 98000002 };
const bpKit = { record() {}, save() {} };

test("manufacturing waits for a busy BPO instead of buying another", async () => {
  const { restore } = blueprintHarness([bpEntry(5011, 501, { original: true, materialEfficiency: 10, jobID: 9001 })]);
  try {
    const job = { id: 1, activity: "manufacturing", activityID: 1, blueprintTypeID: 501, productTypeID: 500, runs: 2, materials: [], status: "claimed", claimedBy: 7 };
    const plan = bpPlan([job]);
    const prepared = await chain._testing.prepareBlueprint(plan, bpBot, job, {}, bpKit);
    assert.match(prepared.requeued || "", /in use|busy/i);
    assert.equal(prepared.missing, undefined, "no duplicate BPO demand");
    assert.equal(prepared.blueprint, undefined);
    assert.equal(job.status, "queued");
    assert.equal(plan.jobs.length, 1, "no science job inserted for a busy original");
  } finally { restore(); }
});

test("research and copying science wait for a busy BPO instead of buying another", async () => {
  for (const activity of ["research_material", "copying"]) {
    const { restore } = blueprintHarness([bpEntry(5011, 501, { original: true, materialEfficiency: 0, jobID: 9002 })]);
    try {
      const job = { id: 1, activity, activityID: activity === "copying" ? 5 : 4, blueprintTypeID: 501, productTypeID: 501, runs: 1, materials: [], science: true, status: "claimed", claimedBy: 7 };
      const plan = bpPlan([job]);
      const prepared = await chain._testing.prepareBlueprint(plan, bpBot, job, {}, bpKit);
      assert.match(prepared.requeued || "", /in use|busy/i, activity);
      assert.equal(prepared.missing, undefined, `${activity} must not demand a second BPO`);
      assert.equal(job.status, "queued", activity);
    } finally { restore(); }
  }
});

test("manufacturing continues on a free copy while the BPO is busy", async () => {
  const { restore } = blueprintHarness([
    bpEntry(5011, 501, { original: true, materialEfficiency: 0, jobID: 9003 }),
    bpEntry(5012, 501, { original: false, materialEfficiency: 0, runsRemaining: 12 }),
  ]);
  try {
    const job = { id: 1, activity: "manufacturing", activityID: 1, blueprintTypeID: 501, productTypeID: 500, runs: 3, materials: [], status: "claimed", claimedBy: 7 };
    const plan = bpPlan([job]);
    const prepared = await chain._testing.prepareBlueprint(plan, bpBot, job, {}, bpKit);
    assert.equal(prepared.missing, undefined);
    assert.equal(prepared.requeued, undefined);
    assert.equal(prepared.blueprint && prepared.blueprint.itemID, 5012, "the copy runs the job");
    assert.equal(plan.jobs.length, 1, "no research inserted while building on the copy");
  } finally { restore(); }
});

test("invention waits for a busy BPO instead of buying another or queueing a copy", async () => {
  const { restore } = blueprintHarness([bpEntry(1301, 1300, { original: true, materialEfficiency: 10, jobID: 9004 })]);
  try {
    const job = { id: 1, activity: "invention", activityID: 8, blueprintTypeID: 1300, productTypeID: 1400, runs: 2, materials: [], status: "claimed", claimedBy: 7 };
    const plan = bpPlan([job]);
    const prepared = await chain._testing.prepareBlueprint(plan, bpBot, job, {}, bpKit);
    assert.match(prepared.requeued || "", /in use|busy|waiting/i);
    assert.equal(prepared.missing, undefined, "no duplicate BPO demand");
    assert.equal(job.status, "queued");
    assert.equal(job.copyQueued, undefined, "copying was not queued on a busy original");
    assert.equal(plan.jobs.length, 1);
  } finally { restore(); }
});

test("invention waits for an already-open copy job while the BPO is busy copying", async () => {
  const { restore } = blueprintHarness([bpEntry(1301, 1300, { original: true, materialEfficiency: 10, jobID: 9005 })]);
  try {
    const copying = { id: 1, activity: "copying", activityID: 5, blueprintTypeID: 1300, productTypeID: 1300, runs: 1, licensedRuns: 2, materials: [], science: true, status: "running", industryJobID: 55 };
    const job = { id: 2, activity: "invention", activityID: 8, blueprintTypeID: 1300, productTypeID: 1400, runs: 2, materials: [], copyQueued: true, status: "claimed", claimedBy: 7 };
    const plan = bpPlan([copying, job]);
    const prepared = await chain._testing.prepareBlueprint(plan, bpBot, job, {}, bpKit);
    assert.match(prepared.requeued || "", /copy|waiting/i);
    assert.equal(prepared.missing, undefined, "no duplicate BPO demand while the copy is made");
    assert.equal(job.status, "queued");
    assert.equal(plan.jobs.length, 2, "no second copying job");
    assert.equal(plan.jobs[0].activity, "copying");
    assert.equal(plan.jobs[0].status, "running", "the open copy job is untouched");
  } finally { restore(); }
});

test("a second job waits for a pending blueprint procurement instead of buying a duplicate", async () => {
  const { restore } = blueprintHarness([]);
  try {
    const claimed = { id: 1, activity: "manufacturing", activityID: 1, blueprintTypeID: 501, productTypeID: 500, runs: 1, materials: [], status: "claimed", claimedBy: 8 };
    const job = { id: 2, activity: "manufacturing", activityID: 1, blueprintTypeID: 501, productTypeID: 500, runs: 1, materials: [], status: "claimed", claimedBy: 7 };
    const plan = bpPlan([claimed, job]);
    const prepared = await chain._testing.prepareBlueprint(plan, bpBot, job, {}, bpKit);
    assert.match(prepared.requeued || "", /waiting|pending|in progress/i);
    assert.equal(prepared.missing, undefined, "the claimed first job owns the purchase");
    assert.equal(job.status, "queued");
  } finally { restore(); }
});

test("the first purchase is still demanded when no blueprint is owned or pending", async () => {
  const { restore } = blueprintHarness([]);
  try {
    const job = { id: 1, activity: "manufacturing", activityID: 1, blueprintTypeID: 501, productTypeID: 500, runs: 1, materials: [], status: "claimed", claimedBy: 7 };
    const plan = bpPlan([job]);
    const prepared = await chain._testing.prepareBlueprint(plan, bpBot, job, {}, bpKit);
    assert.deepEqual(prepared.missing, [{ typeID: 501, quantity: 1, blueprint: true }]);
    assert.equal(prepared.requeued, undefined);
  } finally { restore(); }
});

test("invention still queues one copy from a free BPO (prior behavior preserved)", async () => {
  const { restore } = blueprintHarness([bpEntry(1301, 1300, { original: true, materialEfficiency: 10 })]);
  try {
    const job = { id: 1, activity: "invention", activityID: 8, blueprintTypeID: 1300, productTypeID: 1400, runs: 2, materials: [], status: "claimed", claimedBy: 7 };
    const plan = bpPlan([job]);
    const prepared = await chain._testing.prepareBlueprint(plan, bpBot, job, {}, bpKit);
    assert.match(prepared.requeued || "", /copy the original/i);
    assert.equal(prepared.missing, undefined);
    assert.equal(job.copyQueued, true);
    assert.equal(job.status, "queued");
    assert.equal(plan.jobs.length, 2);
    assert.equal(plan.jobs[0].activity, "copying");
    assert.equal(plan.jobs[0].productTypeID, 1300);
    assert.equal(plan.jobs[0].science, true);
  } finally { restore(); }
});

test("manufacturing still queues research from a free unresearched BPO (prior behavior preserved)", async () => {
  const { restore } = blueprintHarness([bpEntry(5011, 501, { original: true, materialEfficiency: 0 })]);
  try {
    const job = { id: 1, activity: "manufacturing", activityID: 1, blueprintTypeID: 501, productTypeID: 500, runs: 2, materials: [], status: "claimed", claimedBy: 7 };
    const plan = bpPlan([job]);
    const prepared = await chain._testing.prepareBlueprint(plan, bpBot, job, {}, bpKit);
    assert.match(prepared.requeued || "", /research the original/i);
    assert.equal(prepared.missing, undefined);
    assert.equal(job.researchQueued, true);
    assert.equal(plan.jobs.length, 2);
    assert.equal(plan.jobs[0].activity, "research_material");
    assert.equal(plan.jobs[0].productTypeID, 501);
  } finally { restore(); }
});

test("claiming skips a job whose BPO is busy and takes an unrelated ready job instead", () => {
  const busy = bpEntry(5011, 501, { original: true, materialEfficiency: 10, jobID: 9006 });
  const { restore } = blueprintHarness([busy]);
  try {
    const blocked = { id: 1, activity: "manufacturing", blueprintTypeID: 501, productTypeID: 500, runs: 1, materials: [], status: "queued" };
    const unrelated = { id: 2, activity: "manufacturing", blueprintTypeID: 502, productTypeID: 600, runs: 1, materials: [], status: "queued" };
    const plan = bpPlan([blocked, unrelated]);
    assert.equal(chain._testing.claimJob(plan, 7).id, 2, "unrelated job progresses while the BPO is busy");
    assert.equal(blocked.status, "queued");
    delete busy.state.jobID;
    assert.equal(chain._testing.claimJob(plan, 8).id, 1, "the blocked job is claimable once the BPO frees");
  } finally { restore(); }
});

test("claiming skips a duplicate blueprint demand while another job has it claimed", () => {
  const { restore } = blueprintHarness([]);
  try {
    const claimed = { id: 1, activity: "manufacturing", blueprintTypeID: 501, productTypeID: 500, runs: 1, materials: [], status: "claimed", claimedBy: 8 };
    const duplicate = { id: 2, activity: "manufacturing", blueprintTypeID: 501, productTypeID: 5010, runs: 1, materials: [], status: "queued" };
    const unrelated = { id: 3, activity: "manufacturing", blueprintTypeID: 502, productTypeID: 600, runs: 1, materials: [], status: "queued" };
    const plan = bpPlan([claimed, duplicate, unrelated]);
    assert.equal(chain._testing.claimJob(plan, 7).id, 3, "pending procurement does not starve unrelated work");
    assert.equal(duplicate.status, "queued");
    claimed.status = "done";
    assert.equal(chain._testing.claimJob(plan, 7).id, 2, "the waiting job claims once the first is done");
  } finally { restore(); }
});

test("two queued science jobs on one BPO claim in order, never mutually blocking", () => {
  const { restore } = blueprintHarness([bpEntry(5011, 501, { original: true, materialEfficiency: 0 })]);
  try {
    const first = { id: 1, activity: "research_material", blueprintTypeID: 501, productTypeID: 501, runs: 5, materials: [], science: true, status: "queued" };
    const second = { id: 2, activity: "copying", blueprintTypeID: 501, productTypeID: 501, runs: 1, materials: [], science: true, status: "queued" };
    const plan = bpPlan([first, second]);
    assert.equal(chain._testing.claimJob(plan, 7).id, 1, "the first queued science job proceeds");
    assert.equal(chain._testing.claimJob(plan, 8), null, "the second waits behind the claimed first, not mutually with it");
    assert.equal(second.status, "queued");
    first.status = "done";
    assert.equal(chain._testing.claimJob(plan, 8).id, 2, "the second science job is not starved once the first finishes");
  } finally { restore(); }
});

test("science with only a free copy claims and demands the missing original", async () => {
  const { restore } = blueprintHarness([bpEntry(5012, 501, { original: false, materialEfficiency: 0, runsRemaining: 12 })]);
  try {
    const first = { id: 1, activity: "research_material", activityID: 4, blueprintTypeID: 501, productTypeID: 501, runs: 5, materials: [], science: true, status: "queued" };
    const second = { id: 2, activity: "copying", activityID: 5, blueprintTypeID: 501, productTypeID: 501, runs: 1, materials: [], science: true, status: "queued" };
    const plan = bpPlan([first, second]);
    assert.equal(chain._testing.claimJob(plan, 7).id, 1, "a lone copy does not block the science that needs the original");
    const prepared = await chain._testing.prepareBlueprint(plan, bpBot, first, {}, bpKit);
    assert.deepEqual(prepared.missing, [{ typeID: 501, quantity: 1, blueprint: true }], "the original is demanded, not waited for forever");
    assert.equal(prepared.requeued, undefined, "queued science behind it does not block the first science job");
    assert.equal(first.status, "claimed");
    assert.equal(second.status, "queued");
  } finally { restore(); }
});

test("a claim pass scans corp inventory once across blueprint types, and not at all when lazy", () => {
  const { restore, scans } = blueprintHarness([
    bpEntry(5011, 501, { original: true, materialEfficiency: 10, jobID: 9101 }),
    bpEntry(5021, 502, { original: true, materialEfficiency: 10, jobID: 9102 }),
    bpEntry(5031, 503, { original: true, materialEfficiency: 10, jobID: 9103 }),
  ]);
  try {
    const buyPlan = bpPlan([{ id: 1, activity: "manufacturing", blueprintTypeID: 501, productTypeID: 500, runs: 1, materials: [], status: "queued", buyInstead: true }]);
    assert.equal(chain._testing.claimJob(buyPlan, 7).id, 1);
    assert.equal(scans(), 0, "buy-instead work never touches inventory");
    const blocked = [501, 502, 503].map((blueprintTypeID, index) => ({
      id: index + 1, activity: "manufacturing", blueprintTypeID, productTypeID: 500 + index, runs: 1, materials: [], status: "queued",
    }));
    const unrelated = { id: 4, activity: "manufacturing", blueprintTypeID: 504, productTypeID: 600, runs: 1, materials: [], status: "queued" };
    const plan = bpPlan([...blocked, unrelated]);
    assert.equal(chain._testing.claimJob(plan, 7).id, 4, "unrelated work is claimed after the busy types");
    assert.equal(scans(), 1, "one inventory scan serves every blueprint type in the pass");
  } finally { restore(); }
});

test("a T2 job with no invented copy and no invention job uses the unbuildable recovery instead of waiting forever", async () => {
  const { restore } = blueprintHarness([], { sources: { 1400: "invention" } });
  try {
    const orphan = { id: 1, activity: "manufacturing", activityID: 1, blueprintTypeID: 1400, productTypeID: 1500, runs: 2, materials: [], status: "claimed", claimedBy: 7 };
    const orphanPlan = bpPlan([orphan]);
    const prepared = await chain._testing.prepareBlueprint(orphanPlan, bpBot, orphan, {}, bpKit);
    assert.match(prepared.requeued || "", /no invented blueprint|buying/i);
    assert.equal(prepared.missing, undefined);
    assert.equal(prepared.blueprint, undefined);
    assert.equal(orphan.buyInstead, true, "the existing recovery buys the product instead");
    assert.equal(orphan.status, "queued");
    assert.ok(Number(orphanPlan.unbuildable && orphanPlan.unbuildable["1500"]) > Date.now());
    const invention = { id: 1, activity: "invention", activityID: 8, blueprintTypeID: 1300, productTypeID: 1400, runs: 2, materials: [], status: "queued" };
    const waiting = { id: 2, activity: "manufacturing", activityID: 1, blueprintTypeID: 1400, productTypeID: 1500, runs: 2, materials: [], status: "claimed", claimedBy: 7 };
    const waitingPlan = bpPlan([invention, waiting]);
    const waited = await chain._testing.prepareBlueprint(waitingPlan, bpBot, waiting, {}, bpKit);
    assert.match(waited.requeued || "", /waiting for invention/i, "an outstanding invention still makes the job wait");
    assert.equal(waiting.buyInstead, undefined);
    assert.equal(waiting.status, "queued");
  } finally { restore(); }
});

test("with original and copy free, a job behind a claimed or running blueprint job selects the copy", async () => {
  const { restore } = blueprintHarness([
    bpEntry(5011, 501, { original: true, materialEfficiency: 10 }),
    bpEntry(5012, 501, { original: false, materialEfficiency: 0, runsRemaining: 12 }),
  ]);
  try {
    const claimed = { id: 1, activity: "manufacturing", blueprintTypeID: 501, productTypeID: 500, runs: 1, materials: [], status: "claimed", claimedBy: 8 };
    const job = { id: 2, activity: "manufacturing", activityID: 1, blueprintTypeID: 501, productTypeID: 5000, runs: 2, materials: [], status: "queued" };
    const claimedPlan = bpPlan([claimed, job]);
    assert.equal(chain._testing.claimJob(claimedPlan, 7).id, 2, "the free copy lets it claim in parallel");
    const prepared = await chain._testing.prepareBlueprint(claimedPlan, bpBot, job, {}, bpKit);
    assert.equal(prepared.blueprint && prepared.blueprint.itemID, 5012, "the copy is selected, not the claimed job's original");
    assert.equal(prepared.missing, undefined);
    assert.equal(prepared.requeued, undefined);
    assert.equal(claimedPlan.jobs.length, 2);
    const running = { id: 1, activity: "copying", activityID: 5, blueprintTypeID: 501, productTypeID: 501, runs: 1, materials: [], science: true, status: "running", industryJobID: 56 };
    const job2 = { id: 2, activity: "manufacturing", activityID: 1, blueprintTypeID: 501, productTypeID: 5000, runs: 2, materials: [], status: "claimed", claimedBy: 7 };
    const runningPlan = bpPlan([running, job2]);
    const prepared2 = await chain._testing.prepareBlueprint(runningPlan, bpBot, job2, {}, bpKit);
    assert.equal(prepared2.blueprint && prepared2.blueprint.itemID, 5012, "a running job on the blueprint also leaves the copy to select");
    assert.equal(runningPlan.jobs.length, 2);
    assert.equal(running.status, "running", "the running job is untouched");
  } finally { restore(); }
});
