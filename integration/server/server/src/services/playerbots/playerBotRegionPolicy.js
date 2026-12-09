"use strict";

// Deployment-specific universe activity restrictions:
// Restricts autonomous bot activity (mining, anomalies, missions, patrols,
// trade, relocation, corp HQ placement) to The Forge (10000002) and Geminate
// (10000029), whitelists low-sec / null-sec routing within those two regions,
// and balances corporation HQs across The Forge high-sec and low-sec NPC
// stations (excluding Jita 30000142).

const THE_FORGE_REGION_ID = 10000002;
const GEMINATE_REGION_ID = 10000029;
const JITA_SYSTEM_ID = 30000142;
const DEFAULT_HQ_REGION_ID = THE_FORGE_REGION_ID;

const MANUFACTURING_SERVICE_ID = 14;
const REPROCESSING_SERVICE_IDS = Object.freeze([13, 6]);

const worldConvergenceCache = new WeakMap();

function positive(value) {
  const number = Math.trunc(Number(value));
  return Number.isSafeInteger(number) && number > 0 ? number : 0;
}

function getAllowedRegionIDs() {
  const raw = String(process.env.EVEJS_PLAYER_BOTS_ALLOWED_REGIONS || "").trim();
  if (!raw || /^(all|\*|none|off|disabled)$/i.test(raw)) return null;
  const parsed = raw
    .split(/[,\s]+/)
    .map((token) => positive(token))
    .filter(Boolean);
  return parsed.length ? new Set(parsed) : null;
}

function isRegionAllowed(regionID) {
  const allowed = getAllowedRegionIDs();
  if (!allowed) return true;
  const numeric = positive(regionID);
  return numeric > 0 && allowed.has(numeric);
}

function defaultWorldData() {
  try {
    return require("../../space/worldData");
  } catch (_) {
    return null;
  }
}

function defaultIndustryStaticData() {
  try {
    return require("../industry/industryStaticData");
  } catch (_) {
    return null;
  }
}

// Synthetic unit-test worlds often define 3-10 fake systems without The Forge
// or Geminate. Detect whether the supplied worldData actually contains any
// system in the allowed regions so mock-world tests keep working cleanly while
// New Eden enforces strict region convergence.
function isConvergenceActiveForWorld(worldData = null) {
  const allowed = getAllowedRegionIDs();
  if (!allowed) return false;
  const world = worldData || defaultWorldData();
  if (!world) return false;
  const key = [...allowed].sort((a, b) => a - b).join(",");
  let byKey = worldConvergenceCache.get(world);
  if (byKey && byKey.has(key)) return byKey.get(key);

  let active = false;
  try {
    if (typeof world.getSolarSystems === "function") {
      const systems = world.getSolarSystems() || [];
      active = systems.some((sys) => sys && allowed.has(positive(sys.regionID)));
    } else if (typeof world.getSolarSystemByID === "function") {
      const jita = world.getSolarSystemByID(JITA_SYSTEM_ID);
      active = Boolean(jita && allowed.has(positive(jita.regionID)));
    }
  } catch (_) {
    active = false;
  }

  if (!byKey) {
    byKey = new Map();
    worldConvergenceCache.set(world, byKey);
  }
  byKey.set(key, active);
  return active;
}

function getSystemRegionID(systemID, worldData = null) {
  const world = worldData || defaultWorldData();
  if (!world || typeof world.getSolarSystemByID !== "function") return 0;
  const system = world.getSolarSystemByID(positive(systemID));
  return positive(system && system.regionID);
}

function isSystemAllowed(systemID, worldData = null) {
  const world = worldData || defaultWorldData();
  if (!isConvergenceActiveForWorld(world)) return true;
  const regionID = getSystemRegionID(systemID, world);
  return regionID > 0 && isRegionAllowed(regionID);
}

function isStationAllowed(stationID, worldData = null) {
  const world = worldData || defaultWorldData();
  if (!isConvergenceActiveForWorld(world)) return true;
  const numericStationID = positive(stationID);
  if (!numericStationID) return false;
  const station =
    (typeof world.getStationByID === "function" && world.getStationByID(numericStationID)) ||
    (typeof world.getStructureByID === "function" && world.getStructureByID(numericStationID)) ||
    null;
  if (!station) return false;
  const regionID = positive(station.regionID) || getSystemRegionID(station.solarSystemID, world);
  return regionID > 0 && isRegionAllowed(regionID);
}

function canEstablishBase(systemID, corporationID, worldData = null) {
  if (!isSystemAllowed(systemID, worldData)) return false;
  const reserved = String(process.env.EVEJS_PLAYER_BOTS_RESERVED_BASE_SYSTEMS || "")
    .split(/[,\s]+/).map(positive).filter(Boolean);
  if (!reserved.includes(positive(systemID))) return true;
  if (!positive(corporationID)) return false;
  const playerCorp = require("../corporation/corporationState")
    .findCorporationByFoundingOperationID("villager04:corp:1");
  return positive(corporationID) === positive(playerCorp?.corporationID);
}

function beltContainsOre(beltID, typeID) {
  const { getBeltComposition } = require("../../space/asteroids/naturalBeltAuthority");
  return getBeltComposition(beltID)?.counts.some((ore) => ore.typeID === typeID && ore.count > 0) === true;
}

function canMineOutsideRegion({ homeSystemID, siteSystemID, typeID, route, maxJumps }, world = defaultWorldData()) {
  if (!positive(typeID) || !isConvergenceActiveForWorld(world) ||
      !isSystemAllowed(homeSystemID, world) || isSystemAllowed(siteSystemID, world) ||
      !route?.success || route.systemIDs[0] !== homeSystemID || route.systemIDs.at(-1) !== siteSystemID ||
      route.gates.length > maxJumps) return false;
  const hasOre = (systemID) => world.getAsteroidBeltsForSystem(systemID)
    .some((belt) => beltContainsOre(belt.itemID, typeID));
  if (!hasOre(siteSystemID)) return false;
  const allowed = getAllowedRegionIDs();
  return !world.getSolarSystems().some((system) => allowed.has(system.regionID) && hasOre(system.solarSystemID));
}

function isRouteWhitelisted(systemIDs, worldData = null) {
  const list = Array.isArray(systemIDs) ? systemIDs : [];
  if (!list.length) return false;
  const world = worldData || defaultWorldData();
  if (!isConvergenceActiveForWorld(world)) return false;
  return list.every((systemID) => isSystemAllowed(systemID, world));
}

function listForgeHqCandidateStations(worldData = null, industryStaticData = null) {
  const world = worldData || defaultWorldData();
  const indStatic = industryStaticData || defaultIndustryStaticData();
  if (!world || typeof world.getSolarSystems !== "function") {
    return { highsec: [], lowsec: [] };
  }

  const factoryStationIDs = new Set();
  try {
    if (indStatic && typeof indStatic.listNpcFacilityProfilesForRegion === "function") {
      for (const profile of indStatic.listNpcFacilityProfilesForRegion(DEFAULT_HQ_REGION_ID) || []) {
        const fid = positive(profile && (profile.facilityID || profile.stationID));
        if (fid && (profile.supportsFactory === true || (profile.serviceIDs || []).includes(MANUFACTURING_SERVICE_ID))) {
          factoryStationIDs.add(fid);
        }
      }
    }
  } catch (_) {
    // Fall back to station serviceIDs.
  }

  const highsecAll = [];
  const lowsecAll = [];
  const forgeSystems = (world.getSolarSystems() || []).filter(
    (sys) => sys && positive(sys.regionID) === DEFAULT_HQ_REGION_ID && positive(sys.solarSystemID) !== JITA_SYSTEM_ID &&
      canEstablishBase(sys.solarSystemID, 0, world),
  );

  for (const system of forgeSystems) {
    const systemID = positive(system.solarSystemID);
    const security = Number(system.security ?? system.securityStatus);
    if (!Number.isFinite(security) || security <= 0) continue;
    const belts = typeof world.getAsteroidBeltsForSystem === "function"
      ? (world.getAsteroidBeltsForSystem(systemID) || []).length
      : 0;
    const stations = typeof world.getStationsForSystem === "function"
      ? world.getStationsForSystem(systemID) || []
      : [];
    for (const station of stations) {
      const stationID = positive(station && (station.stationID || station.itemID));
      if (!stationID) continue;
      const serviceIDs = Array.isArray(station.serviceIDs) ? station.serviceIDs.map(Number) : [];
      const hasManufacturing = factoryStationIDs.has(stationID) || serviceIDs.includes(MANUFACTURING_SERVICE_ID);
      const reprocessingEfficiency = Number(station.reprocessingEfficiency) || 0;
      const hasReprocessing =
        reprocessingEfficiency > 0 &&
        (REPROCESSING_SERVICE_IDS.some((sid) => serviceIDs.includes(sid)) || reprocessingEfficiency >= 0.3);
      const candidate = {
        stationID,
        stationName: String(station.stationName || station.itemName || `Station ${stationID}`),
        systemID,
        systemName: String(system.solarSystemName || `System ${systemID}`),
        regionID: DEFAULT_HQ_REGION_ID,
        security,
        band: security >= 0.45 ? "highsec" : "lowsec",
        belts,
        hasManufacturing,
        hasReprocessing,
        reprocessingEfficiency,
        score:
          (hasManufacturing ? 40 : 0) +
          (hasReprocessing ? 30 : 0) +
          (belts > 0 ? 20 : 0) +
          Math.min(belts, 10) +
          Math.round(reprocessingEfficiency * 10),
      };
      if (candidate.band === "highsec") highsecAll.push(candidate);
      else lowsecAll.push(candidate);
    }
  }

  const orderDistinctSystemsFirst = (list) => {
    const sorted = [...list].sort(
      (left, right) => right.score - left.score || left.systemID - right.systemID || left.stationID - right.stationID,
    );
    const primary = [];
    const overflow = [];
    const seenSystems = new Set();
    for (const item of sorted) {
      if (!seenSystems.has(item.systemID)) {
        seenSystems.add(item.systemID);
        primary.push(item);
      } else {
        overflow.push(item);
      }
    }
    return [...primary, ...overflow];
  };

  return {
    highsec: orderDistinctSystemsFirst(highsecAll),
    lowsec: orderDistinctSystemsFirst(lowsecAll),
  };
}

function assignBalancedForgeHqStations(corporationIDs, worldData = null, industryStaticData = null) {
  const { highsec, lowsec } = listForgeHqCandidateStations(worldData, industryStaticData);
  const sortedCorps = [...new Set((Array.isArray(corporationIDs) ? corporationIDs : []).map(positive).filter(Boolean))]
    .sort((left, right) => left - right);
  const assignments = new Map();
  let highIndex = 0;
  let lowIndex = 0;
  for (let i = 0; i < sortedCorps.length; i += 1) {
    const corpID = sortedCorps[i];
    const preferLowsec = i % 2 === 1;
    let chosen = null;
    if (preferLowsec && lowsec.length) {
      chosen = lowsec[lowIndex % lowsec.length];
      lowIndex += 1;
    } else if (highsec.length) {
      chosen = highsec[highIndex % highsec.length];
      highIndex += 1;
    } else if (lowsec.length) {
      chosen = lowsec[lowIndex % lowsec.length];
      lowIndex += 1;
    }
    if (chosen) assignments.set(corpID, chosen);
  }
  return assignments;
}

function chooseNextForgeHqStation(existingStationIDs = [], worldData = null, industryStaticData = null) {
  const world = worldData || defaultWorldData();
  const { highsec, lowsec } = listForgeHqCandidateStations(world, industryStaticData);
  const used = new Set((Array.isArray(existingStationIDs) ? existingStationIDs : []).map(positive).filter(Boolean));
  let highCount = 0;
  let lowCount = 0;
  for (const stationID of used) {
    const station = world && typeof world.getStationByID === "function" ? world.getStationByID(stationID) : null;
    const system = station && typeof world.getSolarSystemByID === "function"
      ? world.getSolarSystemByID(positive(station.solarSystemID))
      : null;
    if (!system || positive(system.regionID) !== DEFAULT_HQ_REGION_ID) continue;
    if (Number(system.security) >= 0.45) highCount += 1;
    else if (Number(system.security) > 0) lowCount += 1;
  }
  const primaryPool = lowCount < highCount ? lowsec : highsec;
  const fallbackPool = lowCount < highCount ? highsec : lowsec;
  return (
    primaryPool.find((entry) => !used.has(entry.stationID)) ||
    fallbackPool.find((entry) => !used.has(entry.stationID)) ||
    primaryPool[0] ||
    fallbackPool[0] ||
    null
  );
}

module.exports = {
  THE_FORGE_REGION_ID,
  GEMINATE_REGION_ID,
  JITA_SYSTEM_ID,
  DEFAULT_HQ_REGION_ID,
  getAllowedRegionIDs,
  isRegionAllowed,
  isConvergenceActiveForWorld,
  getSystemRegionID,
  isSystemAllowed,
  isStationAllowed,
  canEstablishBase,
  beltContainsOre,
  canMineOutsideRegion,
  isRouteWhitelisted,
  listForgeHqCandidateStations,
  assignBalancedForgeHqStations,
  chooseNextForgeHqStation,
  _testing: {
    clearCache() {
      // WeakMap entries are per-worldData; nothing global to clear.
    },
  },
};
