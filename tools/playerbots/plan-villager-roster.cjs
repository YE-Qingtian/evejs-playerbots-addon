"use strict";

// Run with EveJS's generated static tables and the Stash portrait input mounted
// read-only. This output is a deployment plan and does not create characters.
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");

const [evejsRoot, packDir] = process.argv.slice(2);
if (!evejsRoot || !packDir) throw Error("Usage: node plan-villager-roster.cjs <EveJS root> <portrait pack>");
const world = require(path.resolve(evejsRoot, "server/src/space/worldData"));
const industry = require(path.resolve(evejsRoot, "server/src/services/industry/industryStaticData"));
const { chooseNextForgeHqStation } = require("../../integration/server/server/src/services/playerbots/playerBotRegionPolicy");
const { groups } = JSON.parse(fs.readFileSync(path.join(packDir, "portrait-groups.json"), "utf8"));
const { performers } = JSON.parse(fs.readFileSync(path.join(packDir, "catalog.json"), "utf8"));
const portraitCatalog = new Map(performers.map((entry) => [String(entry.stashId), entry]));

const alliances = [
  { name: "Vixen Group", logoID: 15, count: 63, groups: [[1, "Blacked", 18, "Airaken", 60000529],
    [10, "Blacked Raw", 23, "Inaya"], [5, "Deeper", 22, "Maila"]] },
  { name: "Anal Vids", logoID: 158, count: 75, groups: [[4, "Giorgio Grandi", 26],
    [12, "NRX-Studio", 26], [7, "Angelo Godshack", 23]] },
  { name: "Fuck You Cash", logoID: 156, count: 71, groups: [[6, "Lubed", 22], [3, "Holed", 21],
    [2, "Tiny 4K", 19], [11, "Facials 4K", 9]] },
  { name: "Sticky Dollars", logoID: 171, count: 71, groups: [[8, "All Anal", 22], [13, "True Anal", 20],
    [9, "Nympho", 16, "Uemon"], [14, "Swallowed", 13, "FDZ4-A"]] },
];
const assigned = new Map();
const occupiedSystems = new Set();
const systems = world.getSolarSystems();
const withOffice = (systemID) => (world.getStationsForSystem(systemID) || [])
  .filter((station) => Number(station.officeRentalCost) > 0);
const legalHeadquarters = {
  getSolarSystems: () => systems,
  getSolarSystemByID: (systemID) => world.getSolarSystemByID(systemID),
  getStationByID: (stationID) => world.getStationByID(stationID),
  getAsteroidBeltsForSystem: (systemID) => world.getAsteroidBeltsForSystem(systemID),
  getStationsForSystem: (systemID) => occupiedSystems.has(systemID) ? [] : withOffice(systemID),
};
function assign(groupID, station) {
  assert.ok(station?.stationID, "No office station for group " + groupID);
  const system = world.getSolarSystemByID(station.solarSystemID);
  assert.ok([10000002, 10000029].includes(system.regionID), "Headquarters outside the two regions");
  assert.ok(!occupiedSystems.has(system.solarSystemID), "Duplicate headquarters system");
  occupiedSystems.add(system.solarSystemID);
  assigned.set(groupID, { stationID: station.stationID, stationName: station.stationName,
    systemID: system.solarSystemID, system: system.solarSystemName, region: system.regionName });
}
const specifications = alliances.flatMap((entry) => entry.groups);
for (const [groupID, , , systemName, stationID] of specifications.filter((entry) => entry[3])) {
  const system = systems.find((entry) => entry.solarSystemName === systemName);
  assert.ok(system, "Unknown headquarters system " + systemName);
  const available = withOffice(system.solarSystemID).sort((a, b) => a.stationID - b.stationID);
  assign(groupID, stationID ? available.find((entry) => entry.stationID === stationID) : available[0]);
}
for (const [groupID] of specifications.filter((entry) => !entry[3]).sort((a, b) => a[0] - b[0])) {
  const selection = chooseNextForgeHqStation([...assigned.values()].map(({ stationID }) => stationID), legalHeadquarters, industry);
  assert.ok(selection, "No eligible Forge headquarters for group " + groupID);
  assign(groupID, world.getStationByID(selection.stationID));
}

const ids = new Set();
const names = new Set();
const missingPortraits = [];
const missingLogos = [];
const corporationLogoIDs = new Map([
  [1, 28], [10, 288], [5, 289], [4, 9], [12, 17], [6, 264],
  [2, 268], [11, 270], [8, 225], [13, 228], [9, 170], [14, 227],
]);
function logoFor(id, name) {
  const relative = id ? path.join("studio-logos", id + "_256.png") : null;
  if (relative && fs.existsSync(path.join(packDir, relative))) return relative;
  missingLogos.push(name);
  return null;
}
const plan = alliances.map((alliance) => {
  const corporations = alliance.groups.map(([groupID, name, count]) => {
    const group = groups.find((entry) => entry.id === groupID);
    assert.equal(group?.performers.length, count, "Unexpected group size for " + groupID);
    const actors = group.performers.map(({ stashId, eveName }) => {
      const row = portraitCatalog.get(String(stashId));
      assert.equal(row?.eveName, eveName, "Catalog and group disagree for Stash ID " + stashId);
      const key = eveName.toLowerCase().trim();
      assert.ok(key && !ids.has(String(stashId)) && !names.has(key), "Duplicate Stash ID or character name");
      ids.add(String(stashId));
      names.add(key);
      if (!row.file512 || !fs.existsSync(path.join(packDir, row.file512))) missingPortraits.push(stashId);
      return { stashId, eveName };
    });
    return { groupID, name, hq: assigned.get(groupID), logo: logoFor(corporationLogoIDs.get(groupID), name),
      ...(groupID === 1 && { ceo: "Villager9" }), actors };
  });
  assert.equal(corporations.reduce((sum, corp) => sum + corp.actors.length, 0), alliance.count);
  return { name: alliance.name, count: alliance.count, logo: logoFor(alliance.logoID, alliance.name), corporations };
});
assert.equal(ids.size, 280);
assert.equal(assigned.size, 14);
console.log(JSON.stringify({ botCount: ids.size, missingPortraits, missingLogos, alliances: plan }));
