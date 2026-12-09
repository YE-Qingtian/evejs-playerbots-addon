"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const root = "/app/server/src/";
const load = (name) => require(root + name);
const table = "playerBots";

function requireSuccess(result) {
  assert.ok(result?.success, result?.errorMsg || result?.message || "EveJS operation failed");
  return result.data;
}

function apply(db, applyChanges) {
  const specification = JSON.parse(fs.readFileSync(process.env.VILLAGER_HQ_PLAN || "/villager-headquarters.json", "utf8"));
  const baseline = JSON.parse(fs.readFileSync(process.env.VILLAGER_HQ_BASELINE || "/villager-fixed-roster.json", "utf8"));
  const corpState = load("services/corporation/corporationState");
  const corpRuntime = load("services/corporation/corporationRuntimeState");
  const corpCommands = load("services/playerbots/playerBotCorpCommands");
  const world = load("space/worldData");
  const characters = load("services/character/characterState");
  const plan = baseline.alliances.flatMap((alliance) => alliance.corporations);
  assert.equal(plan.length, 14);
  assert.equal(new Set(Object.values(specification).map((entry) => entry.stationID)).size, 14);
  const pending = plan.map((corp) => {
    const target = specification[corp.groupID];
    const station = world.getStationByID(target.stationID);
    const system = world.getSolarSystemByID(station.solarSystemID);
    assert.ok(station.officeRentalCost > 0);
    assert.equal(system.solarSystemName, target.system);
    assert.equal(system.regionID, corp.groupID === 14 ? 10000029 : 10000002);
    const foundingKey = corp.groupID === 1 ? "villager04:corp:1" : `evejs-playerbots:industry:villager04:${corp.groupID}`;
    const current = corpState.findCorporationByFoundingOperationID(foundingKey);
    assert.equal(current.corporationName, corp.name);
    const occupied = target.ticker && corpState.findCorporationByTickerName(target.ticker);
    assert.ok(!occupied || occupied.corporationID === current.corporationID, "Ticker already in use");
    return { current, corp, station, system, target };
  });
  const persisted = Object.values(requireSuccess(db.read(table, "/"))).filter((entry) => Number(entry?.characterID) > 0);
  assert.equal(persisted.length, 280);
  const counts = { headquarters: 0, tickers: 0, pilotHomeStations: 0 };
  const rows = [];
  for (const { current, corp, station, system, target } of pending) {
    const corporationID = current.corporationID;
    const stationID = station.stationID;
    if (applyChanges) {
      const changes = {};
      if (current.stationID !== stationID) {
        changes.stationID = stationID;
        changes.solarSystemID = station.solarSystemID;
        counts.headquarters++;
      }
      if (target.ticker && current.tickerName !== target.ticker) {
        changes.tickerName = target.ticker;
        counts.tickers++;
      }
      if (Object.keys(changes).length) requireSuccess(corpRuntime.updateCorporationRecord(corporationID, changes));
      const saved = corpCommands.getSavedHeadquartersID(corporationID);
      if (saved && saved !== stationID) assert.equal(corpCommands.setSavedHeadquartersID(corporationID, stationID), true);
    }
    const record = corpState.getCorporationRecord(corporationID);
    assert.equal(record.stationID, stationID);
    assert.equal(record.solarSystemID, station.solarSystemID);
    assert.equal(record.ceoID, current.ceoID);
    assert.equal(record.allianceID, current.allianceID);
    assert.equal(record.tickerName, target.ticker || current.tickerName);
    if (applyChanges) {
      assert.equal(corpCommands.getHeadquarters(corporationID).stationID, stationID);
    } else {
      const saved = db.read(table, "/_corpCommandHeadquarters/" + corporationID);
      if (saved.success && saved.data) assert.equal(Number(saved.data), stationID);
      if (target.ticker) assert.equal(corpState.findCorporationByTickerName(target.ticker)?.corporationID, corporationID);
    }
    const pilots = persisted.filter((entry) => entry.corporationID === corporationID);
    assert.equal(pilots.length, corp.actors.length);
    for (const pilot of pilots) {
      const character = characters.getCharacterRecord(pilot.characterID);
      assert.equal(character.corporationID, corporationID);
      assert.equal(character.allianceID, record.allianceID);
      assert.ok(corp.actors.some((entry) => String(entry.stashId) === String(pilot.stashId)));
      if (applyChanges && pilot.hubStationID !== stationID) {
        requireSuccess(db.write(table, "/" + pilot.characterID, { ...pilot, hubStationID: stationID }));
        counts.pilotHomeStations++;
      } else {
        assert.equal(pilot.hubStationID, stationID);
      }
    }
    rows.push({ corporationID, name: record.corporationName, ticker: record.tickerName,
      stationID, station: station.stationName, system: system.solarSystemName, solarSystemID: station.solarSystemID,
      ceoID: record.ceoID, allianceID: record.allianceID, bots: pilots.length });
  }
  if (applyChanges) {
    requireSuccess(db.flushTablesSync(["corporations", table]));
  }
  return { counts, corporations: rows };
}

async function run() {
  assert.equal(process.env.VILLAGER_HQ_VOLUME, "evejs-villager-candidate-261130-2-data");
  const mode = process.env.VILLAGER_HQ_MODE;
  assert.ok(["apply", "verify"].includes(mode));
  const db = load("gameStore");
  if (mode === "apply") {
    assert.equal(process.env.EVEJS_GAMESTORE_OWNER_ROLE, "maintenance");
    db.acquirePersistenceOwnerLease({ recover: false });
    try {
      console.log("[VillagerHQ] " + JSON.stringify(apply(db, true)));
    } finally {
      await db.shutdown("villager-headquarters");
    }
  } else {
    console.log("[VillagerHQ] " + JSON.stringify(apply(db, false)));
  }
}

if (require.main === module) run().catch((error) => {
  console.error(error.stack || error);
  process.exitCode = 1;
});
