"use strict";

// Ship roadmap: backend aggregation (pilot attribution without double
// counting shared hulls, strict canUseRung readiness, production/queue/
// stock/shortage math deduplicated by corporation+hull), the dashboard
// proxy/API wiring, and the Monitor navigation registration.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const roadmap = require(path.join(ROOT, "integration/server/server/src/services/playerbots/playerBotShipRoadmapRuntime.js"));

const CORP_A = 98000101;
const CORP_B = 98000102;

const NAMES = {
  593: "Tristan", 32872: "Algos", 626: "Vexor", 23911: "Thanatos", 19724: "Moros",
  602: "Kestrel", 621: "Caracal", 32880: "Venture", 17478: "Retriever", 22548: "Mackinaw",
  17480: "Procurer", 22546: "Skiff", 17476: "Covetor", 22544: "Hulk", 42244: "Porpoise",
  28606: "Orca", 28352: "Rorqual", 656: "Miasmos", 16240: "Catalyst", 29984: "Noctis",
  649: "Tayra", 12731: "Bustard", 652: "Mammoth", 605: "Heron", 586: "Probe",
  29248: "Magnate", 607: "Imicus", 33468: "Astero", 33470: "Stratios", 582: "Bantam",
  620: "Osprey", 11985: "Basilisk", 608: "Atron", 670: "Capsule", 623: "Moa",
  4247: "Rapid Light Launcher I",
  111: "Light Missile Launcher I", 222: "1MN Afterburner I", 333: "Damage Control I",
  444: "Hobgoblin I", 555: "Test Rig Module", 666: "Inferno Light Missile",
  112: "Light Ion Blaster I", 777: "Large Shield Extender II", 888: "Federation Navy Light Ion Blaster",
  999: "Large Shield Extender I", 667: "Caldari Navy Antimatter Charge S", 668: "Antimatter Charge S",
};
const rung = (hullTypeID, extra = {}) => ({ name: NAMES[hullTypeID], hullTypeID, moduleTypeIDs: [], droneTypeIDs: [], ...extra });
const secRung = (hullTypeID, doctrine, tier, minBalance, extra = {}) =>
  rung(hullTypeID, { weaponDoctrine: doctrine, weaponTier: tier, minBalance, ...extra });
const miningRung = (hullTypeID, branch, tier, minBalance) =>
  rung(hullTypeID, { miningBranch: branch, miningTier: tier, minBalance });

const CHARS = {
  101: { shipTypeID: 593, corporationID: CORP_A, raceID: 8 },
  102: { shipTypeID: 593, corporationID: CORP_A, raceID: 8 },
  103: { shipTypeID: 32872, corporationID: CORP_A, raceID: 8 },
  104: { shipTypeID: 621, corporationID: CORP_A, raceID: 1 },
  105: { shipTypeID: 593, corporationID: CORP_A, raceID: 8 },
  106: { shipTypeID: 32880, corporationID: CORP_A, raceID: 1 },
  107: { shipTypeID: 32880, corporationID: CORP_A, raceID: 1 },
  108: { shipTypeID: 649, corporationID: CORP_A, raceID: 1 },
  109: { shipTypeID: 605, corporationID: CORP_A, raceID: 1 },
  110: { shipTypeID: 670, corporationID: CORP_A, raceID: 1 },
  112: { shipTypeID: 593, corporationID: CORP_A, raceID: 8 },
  113: { shipTypeID: 32872, corporationID: CORP_A, raceID: 8 },
  114: { shipTypeID: 602, corporationID: CORP_A, raceID: 1 },
  201: { shipTypeID: 621, corporationID: CORP_B, raceID: 1 },
  202: { shipTypeID: 626, corporationID: CORP_B, raceID: 8 },
};
const bot = (characterID, specialty, extra = {}) => ({
  characterID, characterName: `Pilot ${characterID}`, corporationID: CHARS[characterID].corporationID,
  specialty, raceID: CHARS[characterID].raceID, ...extra,
});
const BOTS = [
  bot(101, "security", { doctrineHint: "drone" }),
  bot(102, "security", { doctrineHint: "drone" }),
  bot(103, "security", { doctrineHint: "drone" }),
  bot(104, "security", { doctrineHint: "drone" }), // flies a missile hull off its doctrine line
  bot(105, "piracy", { doctrineHint: "drone" }),
  bot(106, "mining"),
  bot(107, "mining"),
  bot(108, "trade"),
  bot(109, "exploration"),
  bot(110, "security"),
  bot(112, "sovereignty"),
  bot(113, "security", { doctrineHint: "drone" }),
  bot(114, "security", { doctrineHint: "missile" }),
  bot(201, "security", { doctrineHint: "missile" }),
  bot(202, "security", { doctrineHint: "drone" }),
];
const READY_FOR = {
  101: [32872], 102: [32872], 106: [17478], 108: [12731], 109: [33468],
  113: [626], 114: [621], 202: [19724],
};
const BALANCES = { 101: 100_000_000, 102: 5_000_000, 106: 100_000_000, 108: 300_000_000, 113: 100_000_000, 114: 100_000_000, 202: 10_000_000 };

const PLANS = {
  [CORP_A]: {
    hubStationID: 6002,
    jobs: [
      { productTypeID: 626, status: "running", units: 2, activity: "manufacturing", reason: "doctrine" },
      { productTypeID: 626, status: "queued", units: 1, activity: "manufacturing", reason: "doctrine" },
      { productTypeID: 593, status: "queued", units: 5, activity: "manufacturing", reason: "queue" },
      { productTypeID: 593, status: "claimed", units: 1, activity: "manufacturing", reason: "doctrine" },
      { productTypeID: 621, status: "running", units: 1, activity: "invention", reason: "doctrine" },
    ],
    targets: [
      { typeID: 626, units: 6, reason: "doctrine" },
      { typeID: 593, units: 10, reason: "stock" },
      { typeID: 621, units: 3, reason: "profit" },
    ],
  },
  [CORP_B]: {
    hubStationID: 6002,
    jobs: [{ productTypeID: 621, status: "running", units: 1, activity: "manufacturing", reason: "doctrine" }],
    targets: [{ typeID: 621, units: 2, reason: "doctrine" }],
  },
};
const QUEUES = {
  [CORP_A]: [
    { typeID: 593, quantity: 5, built: 2, status: "queued" },
    { typeID: 626, quantity: 4, built: 0, status: "queued" },
    { typeID: 626, quantity: 9, built: 9, status: "done" },
  ],
  [CORP_B]: [],
};
const STOCKS = {
  [CORP_A]: { 5001: { 626: 1 }, 5002: { 626: 1, 593: 2 } },
  [CORP_B]: { 5001: {}, 5002: {} },
};
const STOCK_TARGETS = {
  [CORP_A]: [{ typeID: 626, units: 6, reason: "stock" }, { typeID: 593, units: 4, reason: "stock" }],
  [CORP_B]: [],
};
const MISSES = { 626: { count: 3, locked: true }, 621: { count: 2, locked: false } };

function installDeps() {
  const deps = roadmap._testing.deps;
  const byName = new Map(Object.entries(NAMES).map(([typeID, name]) => [name, Number(typeID)]));
  deps.registry = () => ({
    resolveItemByTypeID: (id) => (NAMES[id] ? { typeID: id, name: NAMES[id], groupName: "", groupID: 0, metaGroupID: 0 } : null),
    resolveItemByName: (name) => (byName.has(name) ? { success: true, match: { typeID: byName.get(name) } } : { success: false }),
  });
  deps.bots = () => ({
    getPlanningRoster: () => BOTS,
    hasBotProfile: (id) => [101, 201].includes(Number(id)),
  });
  deps.characters = () => ({
    peekCharacterRecord: (id) => (CHARS[id] ? { ...CHARS[id], characterName: `Pilot ${id}` } : {}),
  });
  deps.corporations = () => ({
    getCorporationRecord: (id) => ({
      [CORP_A]: { corporationName: "Alpha Security", tickerName: "ALP", isNPC: false, ceoID: 101 },
      [CORP_B]: { corporationName: "Beta Holdings", tickerName: "BET", isNPC: false, ceoID: 201 },
    }[id] || {}),
  });
  deps.wallet = () => ({ getCharacterWallet: (id) => ({ balance: BALANCES[id] || 0 }) });
  deps.fitting = () => ({
    getRequiredSlotFamily: (typeID) => ({ 111: "high", 112: "high", 222: "med", 999: "med", 333: "low" })[Number(typeID)] || null,
  });
  deps.world = () => ({ getStationByID: () => ({ stationName: "HQ Station" }) });
  deps.structures = () => ({ getStructureByID: () => null });
  deps.styles = () => ({ describe: () => [] });
  deps.progression = () => ({
    DOCTRINES: ["drone", "missile"],
    techOneVariant: (typeID) => ({ 777: 999, 888: 112 })[Number(typeID)] || Number(typeID),
    doctrineForPilot: (ref) => ref.doctrineHint || "drone",
    getDoctrineCatalog: () => ({
      security: [
        secRung(593, "drone", 1, 10_000_000, {
          moduleTypeIDs: [111, 111, 222, 333, 555, 777, 888],
          droneTypeIDs: [444, 444],
          fitCargoPlan: [{ typeID: 666, quantity: 2000 }, { typeID: 667, quantity: 100 }],
        }),
        secRung(32872, "drone", 2, 20_000_000),
        secRung(626, "drone", 3, 60_000_000),
        secRung(23911, "drone", 8, 6_500_000_000, { capitalClass: true, capitalBranch: "carrier" }),
        secRung(19724, "drone", 8, 6_500_000_000, { capitalClass: true, capitalBranch: "dreadnought" }),
        secRung(602, "missile", 1, 10_000_000),
        secRung(621, "missile", 2, 75_000_000),
      ],
      piracy: [secRung(593, "drone", 1, 10_000_000), secRung(32872, "drone", 2, 22_000_000)],
      mining: [
        miningRung(32880, "starter", 1, 600_000),
        miningRung(17478, "yield", 2, 55_000_000), miningRung(22548, "yield", 3, 360_000_000),
        miningRung(17480, "tank", 2, 60_000_000), miningRung(22546, "tank", 3, 360_000_000),
        miningRung(17476, "fleet", 2, 60_000_000), miningRung(22544, "fleet", 3, 380_000_000),
        miningRung(42244, "command", 3, 220_000_000), miningRung(28606, "command", 4, 1_800_000_000),
      ],
    }),
  });
  deps.operations = () => ({
    getBaseShipLadders: () => ({
      exploration: [rung(33468, { minBalance: 90_000_000 }), rung(33470, { minBalance: 350_000_000 })],
      "mining-command": [rung(28606, { minBalance: 1_500_000_000 }), rung(28352, { minBalance: 6_000_000_000 })],
      salvage: [rung(16240, { minBalance: 6_000_000 }), rung(29984, { minBalance: 120_000_000 })],
      "ore-hauler": [rung(656, { minBalance: 12_000_000 })],
      trade: [
        rung(649, { raceID: 1, tier: 1, minBalance: 10_000_000 }),
        rung(12731, { raceID: 1, tier: 2, minBalance: 250_000_000 }),
        rung(652, { raceID: 2, tier: 1, minBalance: 10_000_000 }),
      ],
      sovereignty: [rung(593, { minBalance: 10_000_000 })],
      logistics: [rung(649, { minBalance: 25_000_000 })],
    }),
    canUseRung: (ref, nextRung) => (READY_FOR[Number(ref.characterID)] || []).includes(Number(nextRung.hullTypeID)),
    peekOperation: (id) => (Number(id) === 101 ? { kind: "upgrade" } : null),
  });
  deps.explorationFits = () => ({
    starterForRace: (raceID) => rung({ 1: 605, 2: 586, 4: 29248, 8: 607 }[raceID] || 605, { minBalance: 3_000_000 }),
  });
  deps.capital = () => ({
    NEEDS: {
      carrier: { members: 10, space: "low", per: 10 }, fax: { members: 10, space: "low", per: 10 },
      dread: { members: 10, space: "low", per: 10 }, super: { members: 25, space: "sov", per: 25 },
      titan: { members: 40, space: "sov" }, freighter: { members: 5, space: "any" },
      "jump-freighter": { members: 5, space: "any" }, rorqual: { members: 10, space: "low" },
    },
    capitalRung: (kind) => (kind === "carrier" ? rung(23911, { minBalance: 6_500_000_000 }) : null),
    cynoRung: () => rung(608, { minBalance: 2_000_000 }),
    allowed: (corpID) => (Number(corpID) === CORP_B ? { ok: false, reason: "needs 10 members (has 2)" } : { ok: true, reason: "" }),
  });
  deps.corpDoctrine = () => ({
    describe: (corpID) => ({
      roles: [{
        role: "security",
        corp: Number(corpID) === CORP_B
          ? [{ hull: "Caracal", modules: ["Rapid Light Launcher I"], drones: [], minBalance: 60_000_000 }]
          : [],
      }],
    }),
  });
  deps.fitCatalog = () => ({
    styledRungs: () => [],
    doctrine: () => [
      { logistics: rung(582, { minBalance: 8_000_000 }) },
      { logistics: rung(582, { minBalance: 8_000_000 }) },
      { logistics: rung(620, { minBalance: 45_000_000 }) },
    ],
  });
  deps.industry = () => ({
    getPlan: (corpID) => PLANS[corpID] || null,
    getQueue: (corpID) => QUEUES[corpID] || [],
    headquarters: () => 6001,
    hubFor: () => 6002,
    officeLocationID: (_corpID, stationID) => (Number(stationID) === 6001 ? 5001 : 5002),
    corpStock: (corpID, officeID) => (STOCKS[corpID] || {})[officeID] || {},
  });
  deps.corpShipStock = () => ({ stockTargets: (corpID) => STOCK_TARGETS[corpID] || [] });
  deps.doctrineMiss = () => ({
    getHullMissStatus: (typeID) => MISSES[typeID] || { count: 0, locked: false, at: 0 },
  });
  roadmap.invalidate();
}

installDeps();

function allNodes(snapshot) {
  const out = [];
  for (const spec of snapshot.specializations) {
    if (spec.tree) {
      out.push({ spec: spec.id, lane: spec.tree.id, ...spec.tree.starter });
      for (const branch of spec.tree.branches) for (const node of branch.rungs) out.push({ spec: spec.id, lane: branch.id, ...node });
    }
    for (const lane of spec.lanes || []) {
      for (const node of lane.starters || []) out.push({ spec: spec.id, lane: lane.id, ...node });
      for (const node of lane.rungs) out.push({ spec: spec.id, lane: lane.id, ...node });
      for (const node of lane.fork || []) out.push({ spec: spec.id, lane: lane.id, ...node });
    }
  }
  return out;
}
const nodeOn = (snapshot, specId, typeID) => allNodes(snapshot).find((node) => node.spec === specId && node.typeID === typeID);

test("server-wide snapshot attributes each pilot once and reconciles the roster", () => {
  const snap = roadmap.getSnapshot({ corporationID: 0, now: 1_000_000 });
  assert.equal(snap.totals.rosterPilots, 15);
  assert.equal(snap.totals.pilots, 14);
  assert.equal(snap.totals.unmappedPilots, 1);
  assert.deepEqual(snap.unmappedHulls, [{ typeID: 670, name: "Capsule", pilots: 1 }]);
  // Shared Tristan hull: one pilot each on security, piracy and sovereignty.
  assert.equal(nodeOn(snap, "security", 593).pilots, 2);
  assert.equal(nodeOn(snap, "piracy", 593).pilots, 1);
  assert.equal(nodeOn(snap, "sovlogi", 593).pilots, 1);
  assert.equal(snap.totals.pilots, allNodes(snap).reduce((sum, node) => sum + node.pilots, 0));
});

test("skill readiness is strict and split into upgrading / ISK / hull buckets", () => {
  const snap = roadmap.getSnapshot({ corporationID: 0, now: 1_000_000 });
  const tristan = nodeOn(snap, "security", 593);
  assert.equal(tristan.readyForNext, 2);
  assert.deepEqual(tristan.readiness, { upgradingNow: 1, waitingIsk: 1, waitingHull: 0, training: 0 });
  const venture = nodeOn(snap, "mining", 32880);
  assert.equal(venture.pilots, 2);
  assert.equal(venture.readyForNext, 1); // ready for any one branch rung counts
  assert.equal(venture.readiness.waitingHull, 1);
  assert.equal(venture.readiness.training, 1);
  assert.equal(snap.totals.readyForNext, 8);
  // Apex hulls never report readiness.
  const mackinaw = nodeOn(snap, "mining", 22548);
  assert.equal(mackinaw.apex, true);
  assert.equal(mackinaw.readyForNext, 0);
});

test("production, queue, stock and shortage math deduplicates by corporation and hull", () => {
  const snap = roadmap.getSnapshot({ corporationID: CORP_A, now: 1_000_000 });
  assert.equal(snap.scope.corporationID, CORP_A);
  assert.equal(snap.totals.pilots, 12);
  assert.equal(snap.totals.readyForNext, 7);
  // Tristan: 1 claimed building; queue job excluded, manual queue 5-2 built = 3.
  const tristan = nodeOn(snap, "security", 593);
  assert.equal(tristan.inProduction, 1);
  assert.equal(tristan.queued, 3);
  assert.equal(tristan.stock, 2);
  assert.equal(tristan.shortage, 7); // demand max(4 stock target, 10 stock reason) - 2 - 1
  // Vexor: 2 running; queued 1 planned + 4 manual (done entry ignored).
  const vexor = nodeOn(snap, "security", 626);
  assert.equal(vexor.inProduction, 2);
  assert.equal(vexor.queued, 5);
  assert.equal(vexor.stock, 2); // HQ office + hub office summed
  assert.equal(vexor.shortage, 2); // demand 6 - stock 2 - building 2
  assert.equal(vexor.doctrineMiss.locked, true);
  assert.equal(vexor.nextHullLabel, "Thanatos / Moros");
  // Caracal in A: invention job excluded from production; the profit target is
  // not demand, but 2 misses with a ready pilot waiting on a hull raise shortage.
  const caracal = nodeOn(snap, "security", 621);
  assert.equal(caracal.inProduction, 0);
  assert.equal(caracal.shortage, 1);
  assert.equal(snap.totals.inProduction, 3);
  assert.equal(snap.totals.queued, 8);
  assert.equal(snap.totals.shortage, 10);
  assert.equal(snap.totals.shortageHulls, 3);
  assert.equal(snap.totals.lockedHulls, 1);
  // The corporations list always carries every corporation for the strip.
  assert.equal(snap.corporations.length, 2);
  const corpA = snap.corporations.find((corp) => corp.corporationID === CORP_A);
  assert.equal(corpA.pilots, 13);
  assert.equal(corpA.topBottleneck.typeID, 593);
});

test("corporation custom doctrine lane is scoped to its owner", () => {
  const all = roadmap.getSnapshot({ corporationID: 0, now: 1_000_000 });
  const security = all.specializations.find((spec) => spec.id === "security");
  const custom = security.lanes.find((lane) => lane.id.startsWith("sec-corp-custom"));
  assert.ok(custom, "custom lane present server-wide");
  assert.equal(custom.rungs[0].typeID, 621);
  assert.equal(custom.rungs[0].pilots, 1); // corp B's Caracal pilot
  assert.equal(nodeOn(all, "security", 621).pilots, 1); // corp A's off-lane Caracal pilot, missile lane

  const corpA = roadmap.getSnapshot({ corporationID: CORP_A, now: 1_000_000 });
  assert.ok(!corpA.specializations.find((spec) => spec.id === "security").lanes.some((lane) => lane.id.startsWith("sec-corp-custom")));
  const corpB = roadmap.getSnapshot({ corporationID: CORP_B, now: 1_000_000 });
  assert.equal(corpB.totals.pilots, 2);
  assert.equal(corpB.totals.unmappedPilots, 0);
  const customB = corpB.specializations.find((spec) => spec.id === "security").lanes.find((lane) => lane.id === `sec-corp-custom-${CORP_B}`);
  assert.equal(customB.rungs[0].pilots, 1);
});

test("capital gates, logistics dedupe and exploration starters", () => {
  const snap = roadmap.getSnapshot({ corporationID: 0, now: 1_000_000 });
  const thanatos = allNodes(snap).find((node) => node.spec === "security" && node.lane === "sec-drone" && node.typeID === 23911);
  assert.match(thanatos.gate, /Low\/Null HQ/);
  assert.equal(thanatos.gateBlocked, false);
  const corpB = roadmap.getSnapshot({ corporationID: CORP_B, now: 1_000_000 });
  const thanatosB = allNodes(corpB).find((node) => node.spec === "security" && node.lane === "sec-drone" && node.typeID === 23911);
  assert.equal(thanatosB.gateBlocked, true);
  const logiLane = snap.specializations.find((spec) => spec.id === "sovlogi").lanes.find((lane) => lane.id === "logi-fleet");
  assert.deepEqual(logiLane.rungs.map((node) => node.typeID), [582, 620]);
  const expLane = snap.specializations.find((spec) => spec.id === "exploration").lanes[0];
  assert.deepEqual(expLane.starters.map((node) => node.typeID), [605, 586, 29248, 607]);
  assert.equal(expLane.starters[0].readyForNext, 1);
  assert.deepEqual(expLane.rungs.map((node) => node.typeID), [33468, 33470]);
});

test("each node carries its fitting template grouped by slot with counts", () => {
  const snap = roadmap.getSnapshot({ corporationID: 0, now: 1_000_000 });
  const fitting = nodeOn(snap, "security", 593).fitting;
  // The sec-drone Tristan template is its pure-T1 master fit, slot-exact
  // including rigs; derivative (T2/faction) replacements are not shown.
  const pairs = (items) => items.map((item) => [item.typeID, item.count]);
  assert.deepEqual(pairs(fitting.high), [[562, 2]]);
  assert.deepEqual(pairs(fitting.med), [[439, 1], [377, 1], [1808, 1]]);
  assert.deepEqual(pairs(fitting.low), [[2046, 1], [4393, 2]]);
  assert.deepEqual(pairs(fitting.rig), [[31788, 2], [31752, 1]]);
  assert.deepEqual(fitting.drones.filter((item) => item.kind === "drone").map((item) => [item.typeID, item.count]),
    [[2454, 5], [2486, 1], [2203, 1], [2464, 1]]);
  assert.deepEqual(fitting.drones.filter((item) => item.kind === "cargo").map((item) => [item.typeID, item.count]),
    [[222, 1600], [218, 800]]);
});

test("the ship-style lane shows the standard T1 template, not the catalog derivative fit", () => {
  const deps = roadmap._testing.deps;
  deps.fitCatalog = () => ({
    styledRungs: () => [rung(593, { moduleTypeIDs: [888], tier: 1 })],
    doctrine: () => [],
  });
  try {
    const graph = roadmap._testing.buildGraph([CORP_A]);
    const styled = graph.nodes.find((node) => node.laneId.startsWith("sec-corp-custom") && node.typeID === 593);
    assert.ok(styled, "styled Tristan node exists");
    // The styled rung carries only the faction blaster; the template shown
    // is the hull's pure-T1 master fit (sec-drone-593), rigs included.
    assert.deepEqual(styled.fitting.high.map((item) => [item.typeID, item.count]), [[562, 2]]);
    assert.ok(styled.fitting.rig.length > 0, "master template carries rigs");
    assert.equal(styled.fitting.drones[0].typeID, 2454);
  } finally {
    installDeps();
  }
});

test("every roadmap node carries a non-empty fitting template", () => {
  const snap = roadmap.getSnapshot({ corporationID: 0, now: 1_000_000 });
  const nodes = allNodes(snap);
  assert.ok(nodes.length > 0);
  for (const node of nodes) {
    const fitting = node.fitting || {};
    const fitted = [...(fitting.high || []), ...(fitting.med || []), ...(fitting.low || []), ...(fitting.rig || [])];
    assert.ok(fitted.length > 0, `${node.spec}/${node.lane}/${node.name} has fitted modules`);
  }
});

test("snapshot caching reuses fresh builds and invalidate forces a rebuild", () => {
  roadmap.invalidate();
  const first = roadmap.getSnapshot({ corporationID: 0, now: 2_000_000 });
  const second = roadmap.getSnapshot({ corporationID: CORP_A, now: 2_000_500 });
  assert.equal(second.generatedAt, first.generatedAt);
  assert.equal(second.scope.corporationID, CORP_A); // scoping is assembly, not a rebuild
  roadmap.invalidate();
  const third = roadmap.getSnapshot({ corporationID: 0, now: 2_001_000 });
  assert.equal(third.generatedAt, new Date(2_001_000).toISOString());
});

test("doctrine-miss status helper reports count and lock inside the window", () => {
  const miss = require(path.join(ROOT, "integration/server/server/src/services/playerbots/playerBotDoctrineMissRuntime.js"));
  miss._testing.reset();
  const now = Date.now();
  assert.deepEqual(miss.getHullMissStatus(593, now), { count: 0, locked: false, at: 0 });
  miss.noteDoctrineMiss(1, 593);
  miss.noteDoctrineMiss(2, 593);
  let status = miss.getHullMissStatus(593, now);
  assert.equal(status.count, 2);
  assert.equal(status.locked, false);
  miss.noteDoctrineMiss(3, 593);
  status = miss.getHullMissStatus(593, now);
  assert.equal(status.count, 3);
  assert.equal(status.locked, true);
  assert.equal(miss.getHullMissStatus(593, now + 13 * 3_600_000).count, 0);
  miss._testing.reset();
});

test("proxy, private API and Monitor navigation are wired", () => {
  const file = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
  const api = file("integration/server/server/src/services/playerbots/playerBotAddonApiRuntime.js");
  assert.ok(api.includes('"/v1/dashboard/ship-roadmap"'));
  assert.ok(api.includes("playerBotShipRoadmapRuntime"));
  const proxy = file("addons/playerbots/dashboard-server.js");
  assert.ok(proxy.includes('"/api/ship-roadmap"'));
  assert.ok(proxy.includes('"/v1/dashboard/ship-roadmap"'));
  const app = file("addons/playerbots/dashboard/js/app.js");
  assert.match(app, /view: "ship-roadmap", label: "Ship roadmap", icon: "ship", key: "m", group: "Monitor"/);
  assert.ok(app.includes('"ship-roadmap": shipRoadmap'));
  assert.ok(app.includes('roadmap: "ship-roadmap"'));
  assert.ok(!app.includes('view: "ship-roadmap", label: "Ship roadmap", icon: "ship", key: "m", group: "Manage"'));
});

test("the roadmap view is CSP-safe and uses the scoped serve pattern", async () => {
  const view = fs.readFileSync(path.join(ROOT, "addons/playerbots/dashboard/js/view-ship-roadmap.js"), "utf8");
  assert.ok(!view.includes("onerror="), "no inline handlers (CSP script-src 'self')");
  assert.ok(!view.includes("images.evetech.net"), "renders go through the dashboard proxy");
  assert.ok(view.includes("/api/ship-render?typeID="));
  assert.ok(view.includes('"industry-queue-add"'));
  assert.ok(view.includes("replaceKeepingFocus"));
  assert.ok(view.includes("Fitting template"));
  assert.ok(view.includes("High slots") && view.includes("Mid slots") && view.includes("Drones & cargo"));
  assert.ok(!view.includes("Next hull target"), "the duplicate next-hull row is gone from the drawer");
  assert.match("/js/view-ship-roadmap.js", /^\/((?:js\/)?[a-z0-9][a-z0-9-]*\.(html|js|css|svg))$/);
  const guide = await import("../addons/playerbots/dashboard/js/guide-content.js");
  assert.equal(guide.PAGE_TOPICS["ship-roadmap"], "ship-roadmap");
  const topic = guide.TOPICS.find((entry) => entry.id === "ship-roadmap");
  assert.equal(topic.group, "watch");
  const prefs = await import("../addons/playerbots/dashboard/js/prefs.js");
  assert.equal(prefs.prefs().roadmapCorp, 0);
  assert.equal(prefs.prefs().roadmapSpec, "all");
});
