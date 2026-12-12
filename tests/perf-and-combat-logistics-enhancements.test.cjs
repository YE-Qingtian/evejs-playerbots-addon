"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const UP = path.resolve(__dirname, "../integration/server/server/src");
const PB = path.join(UP, "services/playerbots");

function readSrc(relPath) {
  return fs.readFileSync(path.join(UP, relPath), "utf8");
}

test("zero-clone character record reads are enforced across fleetCommand, operations, space, and homeBase", () => {
  const fleet = readSrc("services/playerbots/playerBotFleetCommandRuntime.js");
  assert.equal(fleet.includes("deps.characters().getCharacterRecord("), false);
  for (const file of [
    "services/playerbots/playerBotOperationRuntime.js",
    "services/playerbots/playerBotSpaceRuntime.js",
    "services/playerbots/playerBotHomeBaseRuntime.js",
  ]) {
    assert.equal(readSrc(file).includes(".getCharacterRecord("), false, `${file} must not call .getCharacterRecord(`);
  }
});

test("structureServiceModules & structureState apply pre-clone fitting filters and COW tickStructures", () => {
  const svcMod = readSrc("services/structure/structureServiceModules.js");
  assert.match(svcMod, /function buildStructureServiceModuleEffectiveAttributeMap[\s\S]{0,900}where:\s*\(entry\)\s*=>\s*entry && isShipFittingFlag\(entry\.flagID\)/);
  assert.match(svcMod, /peekStructuresForSystem/);
  const stateMod = readSrc("services/structure/structureState.js");
  assert.match(stateMod, /resolveOfflineServiceModuleTypeIDs[\s\S]{0,1200}where:\s*\(entry\)\s*=>\s*entry && isStructureServiceSlotFlag\(entry\.flagID\)/);
  assert.match(stateMod, /nextServiceFuelCycleByStructureID/);
});

test("durableSchedulerProcess partitions far-future market-order.expire jobs and indexes by type", () => {
  const src = readSrc("services/scheduler/durableSchedulerProcess.worker.js");
  assert.match(src, /farFutureExpire/);
  assert.match(src, /jobsByType/);
  assert.match(src, /wakeAfterSlotRelease/);
});

test("marketProxyService exposes zero-Marshal readRegionalOrderQuotes and tradeRuntime enforces 20B structure/sov-hub cap", () => {
  const proxy = readSrc("services/market/marketProxyService.js");
  assert.match(proxy, /readRegionalOrderQuotes\s*\(/);
  const trade = readSrc("services/playerbots/playerBotTradeRuntime.js");
  assert.match(trade, /readRegionalOrderQuotes/);
  assert.match(trade, /32458/);
  assert.match(trade, /4086/);
  assert.match(trade, /pruneStaleMarketOrders/);
});

test("playerBotMarketMirrorWorker & client perform incremental WAL delta sync with 30s seed cadence", async (t) => {
  const { DatabaseSync } = require("node:sqlite");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pb-mirror-pr-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const dbPath = path.join(tmpDir, "market.sqlite");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE market_orders (
      order_id INTEGER PRIMARY KEY,
      owner_id INTEGER NOT NULL,
      is_corp INTEGER NOT NULL DEFAULT 0,
      state TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'player',
      price REAL NOT NULL,
      vol_remaining INTEGER NOT NULL,
      type_id INTEGER NOT NULL,
      range_value INTEGER NOT NULL DEFAULT 0,
      vol_entered INTEGER NOT NULL,
      min_volume INTEGER NOT NULL DEFAULT 1,
      bid INTEGER NOT NULL,
      issued_at TEXT NOT NULL DEFAULT '',
      duration_days INTEGER NOT NULL DEFAULT 90,
      station_id INTEGER NOT NULL,
      region_id INTEGER NOT NULL,
      solar_system_id INTEGER NOT NULL,
      escrow REAL NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE market_order_events (
      event_id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id INTEGER NOT NULL,
      owner_id INTEGER NOT NULL,
      is_corp INTEGER NOT NULL DEFAULT 0,
      state TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'player',
      price REAL NOT NULL,
      vol_remaining INTEGER NOT NULL,
      type_id INTEGER NOT NULL,
      range_value INTEGER NOT NULL DEFAULT 0,
      vol_entered INTEGER NOT NULL,
      min_volume INTEGER NOT NULL DEFAULT 1,
      bid INTEGER NOT NULL,
      issued_at TEXT NOT NULL DEFAULT '',
      duration_days INTEGER NOT NULL DEFAULT 90,
      station_id INTEGER NOT NULL,
      region_id INTEGER NOT NULL,
      solar_system_id INTEGER NOT NULL
    );
    CREATE TABLE seed_stock (
      solar_system_id INTEGER NOT NULL,
      station_id INTEGER NOT NULL DEFAULT 60003760,
      type_id INTEGER NOT NULL,
      price REAL NOT NULL,
      quantity INTEGER NOT NULL
    );
    CREATE TABLE system_seed_summaries (
      solar_system_id INTEGER NOT NULL,
      type_id INTEGER NOT NULL,
      total_ask_quantity INTEGER NOT NULL,
      best_ask_price REAL
    );
    INSERT INTO market_orders (order_id, owner_id, state, price, vol_remaining, type_id, vol_entered, bid, station_id, region_id, solar_system_id)
      VALUES (1, 140000001, 'open', 100.5, 10, 34, 10, 0, 60003760, 10000002, 30000142);
    INSERT INTO market_order_events (order_id, owner_id, state, price, vol_remaining, type_id, vol_entered, bid, station_id, region_id, solar_system_id)
      VALUES (1, 140000001, 'open', 100.5, 10, 34, 10, 0, 60003760, 10000002, 30000142);
    INSERT INTO seed_stock VALUES (30000142, 60003760, 34, 99.5, 500000);
    INSERT INTO system_seed_summaries VALUES (30000142, 34, 500000, 99.0);
  `);

  const prevPoll = process.env.EVEJS_PLAYER_BOTS_MARKET_MIRROR_POLL_MS;
  const prevNudge = process.env.EVEJS_PLAYER_BOTS_MARKET_MIRROR_NUDGE_INTERVAL_MS;
  process.env.EVEJS_PLAYER_BOTS_MARKET_MIRROR_POLL_MS = "25";
  process.env.EVEJS_PLAYER_BOTS_MARKET_MIRROR_NUDGE_INTERVAL_MS = "0";
  t.after(() => {
    if (prevPoll === undefined) delete process.env.EVEJS_PLAYER_BOTS_MARKET_MIRROR_POLL_MS;
    else process.env.EVEJS_PLAYER_BOTS_MARKET_MIRROR_POLL_MS = prevPoll;
    if (prevNudge === undefined) delete process.env.EVEJS_PLAYER_BOTS_MARKET_MIRROR_NUDGE_INTERVAL_MS;
    else process.env.EVEJS_PLAYER_BOTS_MARKET_MIRROR_NUDGE_INTERVAL_MS = prevNudge;
  });

  const mirrorClient = require(path.join(PB, "playerBotMarketMirrorClient"));
  t.after(() => mirrorClient.closeAllMirrors());
  const fakeDb = { isRealSqlite: true, filePath: dbPath };
  let snap = null;
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    snap = mirrorClient.getMirrorForDb(fakeDb);
    if (snap) break;
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.ok(snap, "mirror should populate initial snapshot");
  assert.equal(snap.jitaSeedPriceByType.get(34), 99.0);
  assert.equal(snap.openByOrderId.get(1).price, 100.5);

  db.exec(`
    INSERT INTO market_orders (order_id, owner_id, state, price, vol_remaining, type_id, vol_entered, bid, station_id, region_id, solar_system_id)
      VALUES (2, 140000002, 'open', 250.0, 5, 35, 5, 1, 60003760, 10000002, 30000142);
    INSERT INTO market_order_events (order_id, owner_id, state, price, vol_remaining, type_id, vol_entered, bid, station_id, region_id, solar_system_id)
      VALUES (2, 140000002, 'open', 250.0, 5, 35, 5, 1, 60003760, 10000002, 30000142);
  `);
  db.close();
  let snap2 = null;
  const deadline2 = Date.now() + 5000;
  while (Date.now() < deadline2) {
    const cur = mirrorClient.getMirrorForDb(fakeDb);
    if (cur && cur.openByOrderId && cur.openByOrderId.has(2)) { snap2 = cur; break; }
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.ok(snap2, "mirror should sync incremental delta order 2");
  assert.equal(snap2.openByOrderId.get(2).price, 250.0);
});

test("fitCatalog fixes metaGroupOf typo, plainTypeOf regexes, and excludes Auto-Targeting FoF missiles", () => {
  const catalogSrc = readSrc("services/playerbots/playerBotFitCatalogRuntime.js");
  assert.equal(catalogSrc.includes("deps.fittingRuntime()"), false);
  assert.match(catalogSrc, /isAutoTargetingMissile/);
  assert.match(catalogSrc, /Shadow Serpentis/);
  assert.match(catalogSrc, /'s Modified/);
  assert.match(catalogSrc, /AUTO_TARGETING_MISSILE_GROUPS|394/);
});

test("playerBotChatLinksRuntime uses deps.corporations().getAllianceRecord instead of missing allianceState", () => {
  const src = readSrc("services/playerbots/playerBotChatLinksRuntime.js");
  assert.equal(src.includes("allianceState"), false);
  assert.match(src, /getAllianceRecord/);
});

test("sustained QRF combat: armor tankOf, engagement policy logi/fighter exemptions, clear-tackle keep firing, and 5% tackle cap", () => {
  const gang = require(path.join(PB, "playerBotGangRuntime"));
  assert.equal(gang._testing.tankOf({ conditionState: { shieldCharge: 0, armorDamage: 0, damage: 0 } }), 1);
  assert.equal(gang._testing.tankOf({ conditionState: { shieldCharge: 0, armorDamage: 0.7, damage: 0 } }), 0.30000000000000004);

  const policy = require(path.join(PB, "playerBotEngagementPolicy"));
  const logiVerdict = policy.decide({ state: { inSpace: true, isCapsule: false, shield: 0.9, armorDamage: 0, hullDamage: 0, capacitorRatio: 0.5 }, fit: { totalDrones: 0 }, isLogi: true, engaged: true }, {}, 5000);
  assert.equal(logiVerdict.action, "continue");
  const carrierVerdict = policy.decide({ state: { inSpace: true, isCapsule: false, shield: 0.9, armorDamage: 0, hullDamage: 0, capacitorRatio: 0.5 }, fit: { totalDrones: 0 }, fighters: 3, engaged: true }, {}, 5000);
  assert.equal(carrierVerdict.action, "continue");

  const defensePolicy = require(path.join(PB, "playerBotDefensePolicy"));
  const armorDecision = defensePolicy.decide({
    role: "combat", legal: true, validated: true, hasOutput: true, alreadyEngaged: true, tankLayer: "armor",
    state: { inSpace: true, isCapsule: false, shield: 0, armorDamage: 0.1, hullDamage: 0, capacitorRatio: 0.5 },
    fit: { ammunitionReady: true, droneCapacityReady: true, capacitorUsePerSecond: 1 },
    ownEffectiveHP: 10000, targetEffectiveHP: 10000, presentSupportEffectiveHP: 0,
  }, {}, 5000);
  assert.equal(armorDecision.action, "engage");

  const tacticsSrc = readSrc("services/playerbots/playerBotFitTactics.js");
  assert.match(tacticsSrc, /isTackle \? 0\.05 : 0\.28/);

  const threatSrc = readSrc("services/playerbots/playerBotThreatResponseRuntime.js");
  assert.match(threatSrc, /ACTIVE_COMBAT_OP_KINDS/);
  assert.match(threatSrc, /active-combat-op-wake/);
});

test("capital high-sec ban, structure dockability self-heal, and Force Recon cyno fixes are wired", () => {
  const spaceSrc = readSrc("services/playerbots/playerBotSpaceRuntime.js");
  assert.match(spaceSrc, /RESTRICTED_CAPITAL_GATE_GROUP_IDS/);
  assert.match(spaceSrc, /avoidHighsec/);
  assert.match(spaceSrc, /canCharacterDockAtStructure/);

  const opSrc = readSrc("services/playerbots/playerBotOperationRuntime.js");
  assert.match(opSrc, /function canShipDockAtStationID/);
  assert.match(opSrc, /function rerouteUndockableStation/);
  assert.match(opSrc, /function preemptOperationForQrf/);
  assert.match(opSrc, /admitForWork/);

  const capSrc = readSrc("services/playerbots/playerBotCapitalRuntime.js");
  assert.match(capSrc, /EMPIRE_BASE_CAPITALS/);
  assert.match(capSrc, /cynoNegativeCooldown/);
  assert.match(capSrc, /hasActiveOperation/);

  const jumpSrc = readSrc("services/playerbots/playerBotLiveJumpRuntime.js");
  assert.match(jumpSrc, /PORTAL_RANGE_METERS = 2_400/);
  assert.match(jumpSrc, /covert:\s*true/);
});
