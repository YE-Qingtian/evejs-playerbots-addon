"use strict";

// Mining safety: a miner under fire must never wait forever for an escort
// that is dead, player-controlled or never engages; a destroyed escort is
// replaced; stale wait state must not poison the next trip. The last test
// drives one miner operation through help, escort engagement, the threat
// clearing and mining resuming, using the real MinerDefense runtime and a
// MiningEscort-shaped escort state.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const dir = path.resolve(__dirname, "../integration/server/server/src/services/playerbots");
const NOW = 1_700_000_000_000;
const BELT = 500;
const SYSTEM = 1000;
const GROUP = `${SYSTEM}:${BELT}`;
const ATTACKER = 777;

// ---------------------------------------------------------------- escort rig
function escortRig({ bots, records, activeOps = [], controlled = [] } = {}) {
  const started = [];
  const opsByChar = new Map();
  for (const op of activeOps) opsByChar.set(Number(op.characterID), op);
  const services = {
    "../../space/worldData": {
      getStationByID: () => ({ solarSystemID: SYSTEM }),
      getStructureByID: () => null,
      getSolarSystemByID: () => ({ security: 0.9 }),
    },
    "../character/characterState": {
      peekCharacterRecord: (id) => records[Number(id)] || {},
      getCharacterRecord: () => { throw new Error("should peek"); },
    },
    "./playerBotRuntime": {
      listBots: () => bots,
      getBotByCharacterID: (id) => bots.find((b) => Number(b.characterID) === Number(id)) || null,
    },
    "./playerBotOperationRuntime": {
      listActiveOperations: () => activeOps,
      listActiveOperationRecords: () => activeOps,
      getOperation: (id) => opsByChar.get(Number(id)) || null,
      getRoleShipFitProfile: () => ({ maxSiteDifficulty: 3 }),
      hasRoleShipFit: () => true,
      startCombat: (name, mode, opts = {}) => {
        const bot = bots.find((b) => b.characterName === name);
        if (!bot) return { success: false, message: "no such bot" };
        started.push(name);
        const op = {
          characterID: bot.characterID, kind: "combat", mode, status: "active", stage: "engage",
          miningEscortGroupKey: GROUP, miningEscortBeltID: BELT, miningEscortFitTier: 3,
          miningEscortForCharacterID: Number(opts.miningEscortForCharacterID) || 0, targetID: null,
        };
        opsByChar.set(bot.characterID, op);
        activeOps.push(op);
        return { success: true };
      },
    },
    "./playerBotSpaceRuntime": {
      previewSystemRoute: () => ({ success: true, hops: 0 }),
      getSpaceState: () => ({ inSpace: true, systemID: SYSTEM, distanceTo: () => 100 }),
    },
    "./playerBotLocalDefenseAdapter": { hasLease: () => false, related: () => true },
    "./playerBotLocalDefenseConfig": { get: () => ({ enabled: true, systemIDs: [], responderIDs: [], agreements: [] }) },
    "./playerBotInterruptRuntime": { hasPending: () => false, isBusy: () => false },
    "./playerBotCapacityRuntime": { getHumanControlledBotIDs: () => new Set(controlled) },
  };
  const filename = path.join(dir, "playerBotMiningEscortRuntime.js");
  const mod = { exports: {} };
  vm.runInNewContext(fs.readFileSync(filename, "utf8"), {
    module: mod, Map, Set, Date, performance, JSON, Math, process: { env: {} },
    require(id) {
      assert.ok(Object.hasOwn(services, id), "Unexpected dependency: " + id);
      return services[id];
    },
  }, { filename });
  return { escort: mod.exports, started, activeOps, opsByChar };
}

const rec = (shipTypeID = 587) => ({ corporationID: 10, solarSystemID: SYSTEM, shipTypeID });
const minerBot = { characterID: 1, characterName: "Miner", corporationID: 10, specialty: "industry" };
const guard2 = { characterID: 2, characterName: "Guard2", corporationID: 10, specialty: "security" };
const guard3 = { characterID: 3, characterName: "Guard3", corporationID: 10, specialty: "security" };

test("ensureMiningEscort replaces a destroyed escort instead of returning it forever", () => {
  const deadOp = {
    characterID: 2, kind: "combat", status: "active", stage: "engage", escortShipLost: true,
    miningEscortGroupKey: GROUP, miningEscortBeltID: BELT, miningEscortFitTier: 1, targetID: ATTACKER,
  };
  const rig = escortRig({
    bots: [minerBot, guard2, guard3],
    records: { 1: rec(), 2: rec(670), 3: rec() },
    activeOps: [deadOp],
  });
  const miningOp = {
    characterID: 1, escortCharacterID: 2, escortCharacterName: "Guard2", escortFitTier: 1,
    beltID: BELT, miningEscortSystemID: SYSTEM, homeStationID: 600,
  };
  const res = rig.escort.ensureMiningEscort(minerBot, miningOp);
  assert.equal(res.destroyed, undefined);
  assert.equal(res.assigned, true);
  assert.equal(res.characterID, 3);
  assert.deepEqual(rig.started, ["Guard3"]);
  assert.equal(miningOp.escortCharacterID, 3);
});

test("ensureMiningEscort never starts a combat job for a player-controlled pilot", () => {
  const rig = escortRig({
    bots: [minerBot, guard2, guard3],
    records: { 1: rec(), 2: rec(), 3: rec() },
    activeOps: [],
    controlled: [2],
  });
  const miningOp = { characterID: 1, beltID: BELT, miningEscortSystemID: SYSTEM, homeStationID: 600 };
  const res = rig.escort.ensureMiningEscort(minerBot, miningOp);
  assert.equal(res.assigned, true);
  assert.equal(res.characterID, 3);
  assert.deepEqual(rig.started, ["Guard3"]);
});

test("findPendingMiningEscortRequest: player-controlled, expired and destroyed-cover cases", () => {
  const miningOp = {
    characterID: 1, kind: "mine", status: "active", stage: "mining", beltID: BELT,
    miningEscortSystemID: SYSTEM, homeStationID: 600, lastVisiblePirateNpcCount: 1,
    lastPirateScanAtMs: NOW,
  };
  const rig = escortRig({
    bots: [minerBot, guard2, guard3],
    records: { 1: rec(), 2: rec(), 3: rec() },
    activeOps: [miningOp],
    controlled: [2],
  });
  // A pilot a player is directing must not be offered the escort job.
  assert.equal(rig.escort.findPendingMiningEscortRequest(guard2, { now: NOW }), null);
  // A free pilot sees the fresh request.
  const req = rig.escort.findPendingMiningEscortRequest(guard3, { now: NOW });
  assert.ok(req && req.characterID === 1 && req.groupKey === GROUP);
  // The same sighting 91 s old is expired evidence and pulls nobody.
  assert.equal(rig.escort.findPendingMiningEscortRequest(guard3, { now: NOW + 91_000 }), null);

  // A destroyed escort no longer covers the belt, so a replacement is offered.
  const deadOp = {
    characterID: 2, kind: "combat", status: "active", stage: "engage", escortShipLost: true,
    miningEscortGroupKey: GROUP, miningEscortBeltID: BELT, miningEscortFitTier: 3, targetID: ATTACKER,
  };
  const rig2 = escortRig({
    bots: [minerBot, guard2, guard3],
    records: { 1: rec(), 2: rec(670), 3: rec() },
    activeOps: [miningOp, deadOp],
  });
  const req2 = rig2.escort.findPendingMiningEscortRequest(guard3, { now: NOW });
  assert.ok(req2 && req2.characterID === 1, "destroyed escort must not count as cover");
});

test("ensureMiningEscort shares one live guard between miners and does not duplicate it", () => {
  const liveOp = {
    characterID: 3, kind: "combat", status: "active", stage: "engage",
    miningEscortGroupKey: GROUP, miningEscortBeltID: BELT, miningEscortFitTier: 3,
    miningEscortForCharacterID: 1, targetID: ATTACKER,
  };
  const rig = escortRig({
    bots: [minerBot, guard2, guard3],
    records: { 1: rec(), 2: rec(), 3: rec() },
    activeOps: [liveOp],
  });
  const miningOp = { characterID: 1, beltID: BELT, miningEscortSystemID: SYSTEM, homeStationID: 600 };
  const res = rig.escort.ensureMiningEscort(minerBot, miningOp);
  assert.equal(res.assigned, true);
  assert.equal(res.characterID, 3);
  assert.deepEqual(rig.started, []);
});

// ------------------------------------------------------------- miner defense
const defense = require(path.join(dir, "playerBotMinerDefenseRuntime.js"));
const minerEntity = { itemID: 9001, conditionState: { shieldCharge: 1, armorDamage: 0, damage: 0 } };
const sceneStub = {
  systemID: SYSTEM,
  present: true,
  getEntityByID: (id) => (sceneStub.present && Number(id) === ATTACKER ? { itemID: ATTACKER, itemName: "Angel Raider" } : null),
};
{
  const d = defense._testing.deps;
  d.space = () => ({ getActorSpace: () => ({ entity: minerEntity, scene: sceneStub, session: {} }) });
  d.combat = () => ({ isCombatDroneType: () => true, getControlledCombatDrones: () => [] });
  d.fleet = () => ({ liveGuardFor: () => 0, _combatKit: { weaponModules: () => [] } });
  d.fightBack = () => ({ engage: () => ({ engaged: true }) });
  d.chat = () => ({ onAttacked: () => Promise.resolve() });
  d.brain = () => ({ noteEvent: () => true });
  d.itemStore = () => ({ ITEM_FLAGS: { DRONE_BAY: 87 }, listCharacterItems: () => [{ flagID: 87, typeID: 2203 }] });
}
function setTank(tank) {
  minerEntity.conditionState = { shieldCharge: tank, armorDamage: 1 - tank, damage: 0 };
}

test("miner defense exposes one personality flee threshold and respond agrees with it", () => {
  assert.equal(typeof defense.fleeThreshold, "function");
  const bot = { characterID: 4242 };
  const threshold = defense.fleeThreshold(bot.characterID);
  assert.ok(Number.isFinite(threshold) && threshold >= 0.2 && threshold <= 0.6, `threshold ${threshold}`);
  setTank(threshold - 0.05);
  const calls = [];
  const action = defense.respond(bot, { itemID: ATTACKER, itemName: "Angel Raider" }, { systemID: SYSTEM },
    { kind: "mine" }, { setMiningIncomingThreat: (id, aid, details) => calls.push(details.action) });
  assert.equal(action, "retreat");
  assert.deepEqual(calls, ["retreat"]);
  setTank(1);
});

// ------------------------------------------------- operation advanceMining rig
function extractAdvanceMining() {
  const src = fs.readFileSync(path.join(dir, "playerBotOperationRuntime.js"), "utf8");
  const slice = (pattern) => {
    const m = pattern.exec(src);
    assert.ok(m, "function missing: " + pattern);
    const end = src.indexOf("\n}", m.index);
    assert.ok(end > m.index);
    return src.slice(m.index, end + 2);
  };
  return [
    slice(/^function clearMiningEscortWait\(/m),
    slice(/^async function advanceMining\(/m),
  ].join("\n");
}

function miningRig({ escortState, travelStep = null } = {}) {
  const bot = { characterID: 1, characterName: "Miner", specialty: "industry" };
  const events = [];
  const space = {
    getActorSpace: () => ({ entity: minerEntity, scene: sceneStub, session: {} }),
    getSpaceState: () => ({
      inSpace: true, isCapsule: false, busy: false, warpScrambleStatus: 0, shield: 1,
      distanceTo: () => 0,
    }),
    stopMining: () => events.push("stop"),
    getNearbyPirateNpcCount: () => 0,
    mineNearestAsteroid: async () => {
      events.push("mine");
      return { success: true, targetID: 55, phase: "mining", moduleIDs: [11] };
    },
  };
  const escortStub = {
    state: escortState,
    getEscortState: () => escortStub.state,
    ensureMiningEscort: () => ({ assigned: false, changed: false }),
  };
  const ctx = {
    Date,
    STEP_DELAY_MS: 5_000, TRAVEL_DELAY_MS: 5_000, MINING_POLL_MS: 15_000,
    MINING_RAT_SCAN_PERSIST_MS: 15_000, MINING_ESCORT_DISPATCH_RANGE_METERS: 250_000,
    MINING_ESCORT_MAX_RESPONSE_WAIT_MS: 45_000, WAIT_DELAY_MS: 300_000, BELT_DANGER_MS: 1_800_000,
    MAX_EMPTY_MINING_RETURNS: 3, MINING_APPROACH_METERS: 5_000,
    ACTIVE_STATUSES: new Set(["active", "holding"]),
    record: (op, msg) => { op.lastAction = msg; },
    saveOperation: async () => {}, saveOperationDurable: async () => {},
    block: (op, status, msg) => { op.status = status; op.lastError = msg; return { delayMs: 1 }; },
    blockDurable: (op, status, msg) => { op.status = status; op.lastError = msg; return { delayMs: 1 }; },
    getSpace: () => space,
    getInventory: () => ({
      unloadCargo: () => ({ success: true, unloaded: {} }),
      getCargoCapacity: () => ({ capacity: 1000, free: 900, used: 100 }),
    }),
    oreInCargo: () => ({}),
    addCounts: () => {},
    hubStationFor: () => 600,
    minerEvacuationStation: () => 600,
    recallCombatDronesAndWait: async (op, b, def) => def.recallCombatDrones(b) === 0,
    getCharacterRecord: () => ({ shipID: 9001, shipTypeID: 587, solarSystemID: SYSTEM, stationID: 0 }),
    resolveBotByID: () => bot,
    getOperation: () => ctx.latest,
    executionOwners: new Map(),
    interruptions: { current: () => true, readUntilInterrupted: (o, p) => p },
    getMiningModules: () => [{ itemID: 11 }],
    isMiningCommandShip: () => false,
    fleetCommanderShouldWait: () => false,
    travelToStation: async () => travelStep,
    pickBelt: () => ({ itemID: BELT }),
    stationSystemID: () => SYSTEM,
    miningSystemOf: () => SYSTEM,
    miningTripSystemOf: () => SYSTEM,
    clearRouteTask: () => {},
    normalizePositiveInteger: (v) => { const n = Math.trunc(Number(v)); return Number.isSafeInteger(n) && n > 0 ? n : 0; },
    startSimulatedMiningTrip: () => null,
    finishSimulatedMiningTrip: async () => ({ delayMs: 1 }),
    observeLiveMiningTrip: () => {},
    latest: null,
    require(id) {
      if (id === "./playerBotMinerDefenseRuntime") return defense;
      if (id === "./playerBotMiningEscortRuntime") return escortStub;
      if (id === "./playerBotCombatRuntime") return { getControlledCombatDrones: () => [] };
      if (id === "./playerBotEconomyRuntime") return { isJitaStation: () => false };
      if (id === "./playerBotMoonMiningRuntime") return { fieldFor: () => null, nextRock: () => 0 };
      if (id === "./playerBotFleetCommandRuntime") return {};
      throw new Error("unexpected require " + id);
    },
  };
  vm.createContext(ctx);
  vm.runInContext(extractAdvanceMining(), ctx);
  const minerOp = (overrides = {}) => ({
    operationID: "mine-op", characterID: 1, kind: "mine", status: "active", stage: "mining",
    miningThreatPolicyVersion: 2, trips: 0, oreMined: {}, marketStationID: 12345,
    optimizeMarketDestination: true, homeStationID: 600, beltID: BELT, tripStartedAt: Date.now(),
    maxTripMs: 900_000, miningCargoSnapshot: {}, ...overrides,
  });
  const advance = async (op) => { ctx.latest = op; return ctx.advanceMining(op, bot); };
  return { bot, events, advance, minerOp, escortStub };
}

function escortThreat(overrides = {}) {
  return {
    attackerEntityID: ATTACKER, attackerCharacterID: null, attackerName: "Angel Raider",
    escortCharacterID: 12, receivedAtMs: Date.now(), action: "escort", ...overrides,
  };
}

test("escort fight: a miner whose tank collapses withdraws even while its escort is engaging", async () => {
  sceneStub.present = true;
  setTank(0.05);
  const rig = miningRig({
    escortState: {
      assigned: true, destroyed: false, onGrid: true, engaging: true, ready: true,
      characterID: 12, characterName: "Guard",
      operation: { status: "active", stage: "engage", targetID: ATTACKER, defensiveTargetID: ATTACKER },
    },
  });
  const op = rig.minerOp({ incomingThreat: escortThreat() });
  await rig.advance(op);
  assert.equal(op.incomingThreat.action, "retreat");
  assert.equal(op.stage, "return");
  assert.ok(op.dangerousBelts && op.dangerousBelts[BELT], "belt marked dangerous");
  setTank(1);
});

test("escort fight: missing or stale response timestamp cannot strand the miner indefinitely", async () => {
  sceneStub.present = true;
  setTank(1);
  const notEngaging = {
    assigned: true, destroyed: false, onGrid: true, engaging: false, ready: false,
    characterID: 12, characterName: "Guard",
    operation: { status: "active", stage: "engage", targetID: null, defensiveTargetID: null },
  };
  // No receivedAtMs at all (legacy/persisted record): waiting must still expire.
  const rig1 = miningRig({ escortState: notEngaging });
  const op1 = rig1.minerOp({ incomingThreat: escortThreat({ receivedAtMs: 0 }) });
  await rig1.advance(op1);
  assert.equal(op1.stage, "return", "miner retreats instead of waiting forever");
  assert.equal(op1.incomingThreat.action, "retreat");

  // A plainly expired response (escort never engaged within 20 s) also retreats.
  const rig2 = miningRig({ escortState: notEngaging });
  const op2 = rig2.minerOp({ incomingThreat: escortThreat({ receivedAtMs: Date.now() - 30_000 }) });
  await rig2.advance(op2);
  assert.equal(op2.stage, "return");
});

test("defend fight: operation honours the miner's personality flee threshold, not just 40%", async () => {
  sceneStub.present = true;
  setTank(0.5);
  const saved = defense.fleeThreshold;
  defense.fleeThreshold = () => 0.55;
  try {
    const rig = miningRig({ escortState: { assigned: false, destroyed: false } });
    const op = rig.minerOp({ incomingThreat: escortThreat({ action: "defend", escortCharacterID: null }) });
    await rig.advance(op);
    assert.equal(op.incomingThreat.action, "retreat");
    assert.equal(op.stage, "return");
  } finally {
    defense.fleeThreshold = saved;
    setTank(1);
  }
});

test("destroyed escort: miner leaves, the dead assignment and stale wait are cleared for the next trip", async () => {
  sceneStub.present = false;
  setTank(1);
  const rig = miningRig({
    escortState: { assigned: true, destroyed: true, characterID: 12, characterName: "Guard" },
  });
  const op = rig.minerOp({
    escortCharacterID: 12, escortCharacterName: "Guard", escortFitTier: 1,
    miningEscortWaiting: true, miningEscortWaitStartedAtMs: Date.now() - 3_600_000,
  });
  await rig.advance(op);
  assert.equal(op.stage, "return");
  assert.ok(!op.escortCharacterID, "dead escort assignment cleared");
  assert.ok(!op.miningEscortWaiting, "stale escort wait cleared");
  assert.ok(!op.miningEscortWaitStartedAtMs, "stale wait start cleared");
});

test("retreat arrival clears the escort wait so the next trip gets a full response window", async () => {
  sceneStub.present = false;
  setTank(1);
  const rig = miningRig({ escortState: { assigned: false, destroyed: false }, travelStep: null });
  const op = rig.minerOp({
    stage: "return",
    incomingThreat: escortThreat({ action: "retreat" }),
    miningEscortWaiting: true, miningEscortWaitStartedAtMs: Date.now() - 3_600_000,
    miningEscortWaitLoggedAtMs: Date.now() - 3_600_000,
  });
  await rig.advance(op);
  assert.equal(op.stage, "undock", "arrived, unloaded nothing and headed to the next trip");
  assert.ok(!op.miningEscortWaiting, "wait cleared on arrival");
  assert.ok(!op.miningEscortWaitStartedAtMs, "wait start cleared on arrival");
});

test("integration: help called, escort arrives and engages, threat clears, mining resumes", async () => {
  sceneStub.present = true;
  setTank(1);
  const rig = miningRig({
    escortState: {
      assigned: true, destroyed: false, onGrid: false, engaging: false, ready: false,
      characterID: 12, characterName: "Guard",
      operation: { status: "active", stage: "to-belt", targetID: null, defensiveTargetID: null },
    },
  });
  const op = rig.minerOp({
    incomingThreat: escortThreat(),
    escortCharacterID: 12,
    miningEscortWaiting: true, miningEscortWaitStartedAtMs: Date.now(),
  });

  // Escort assigned but not here yet: lasers stopped, miner holds briefly.
  const waiting = await rig.advance(op);
  assert.equal(waiting.delayMs, 1_000);
  assert.equal(op.stage, "mining");
  assert.ok(rig.events.includes("stop"), "lasers stopped while escort responds");
  assert.ok(!rig.events.includes("mine"), "no mining under threat");

  // Escort arrives and engages the attacker.
  rig.escortStub.state = {
    assigned: true, destroyed: false, onGrid: true, engaging: true, ready: true,
    characterID: 12, characterName: "Guard",
    operation: { status: "active", stage: "engage", targetID: ATTACKER, defensiveTargetID: ATTACKER },
  };
  await rig.advance(op);
  assert.equal(op.stage, "mining");
  assert.equal(op.incomingThreat.action, "escort", "still the escort's fight");

  // Threat cleared: the miner recalls (nothing out), drops the alert and mines.
  sceneStub.present = false;
  rig.events.length = 0;
  await rig.advance(op);
  assert.equal(op.incomingThreat, undefined);
  assert.equal(op.stage, "mining");
  assert.ok(rig.events.includes("mine"), "mining resumed after the threat cleared");
  assert.ok(!op.miningEscortWaiting, "escort wait cleared");
  sceneStub.present = true;
});
