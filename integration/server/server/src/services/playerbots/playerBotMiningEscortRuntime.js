"use strict";

const worldData = require("../../space/worldData");

const RETRY_ESCORT_ASSIGNMENT_MS = 30_000;
const MINING_RAT_REQUEST_MAX_AGE_MS = 90_000;
const MINING_ESCORT_ON_GRID_RANGE_METERS = 250_000;

function hullStrength(typeID) {
  const name = require("../inventory/itemTypeRegistry").resolveItemByTypeID(Number(typeID))?.groupName || "";
  if (/battleship/i.test(name)) return 8;
  if (/battlecruiser/i.test(name)) return 4;
  if (/cruiser/i.test(name)) return 2;
  return 1;
}

function escortDemand(operation, systemID) {
  const tier = getRequiredSecurityFitTier(systemID);
  const threat = Math.max(Number(operation?.miningRatStrength) || 0, Number(operation?.lastVisiblePirateNpcCount) || 0);
  return Math.max(tier >= 5 ? 3 : tier >= 4 ? 2 : 1, threat);
}

function hasEnoughEscorts(operation, systemID, groupKey, active) {
  const requiredTier = getRequiredSecurityFitTier(systemID);
  let coverage = 0;
  for (const entry of active) {
    if (entry.miningEscortGroupKey !== groupKey || !isActiveEscort(entry) ||
        entry.escortShipLost || entry.miningEscortDestroyed) continue;
    const ship = readCharacter(entry.characterID).shipTypeID;
    if (Number(ship) === 670) continue;
    coverage += escortContribution(operation, systemID, entry.miningEscortCapability
      ? { capability: entry.miningEscortCapability }
      : { hullTypeID: ship, maxSiteDifficulty: entry.miningEscortFitTier }, requiredTier);
  }
  return coverage >= 1;
}

function escortContribution(operation, systemID, profile, tier = getRequiredSecurityFitTier(systemID)) {
  if (!profile) return 0;
  const demand = escortDemand(operation, systemID);
  if (profile.capability) {
    const baseline = tier >= 5 ? 3 : tier >= 4 ? 2 : 1;
    return require("./playerBotCombatFitRuntime").beltCombatContribution(profile.capability, tier) *
      baseline / demand;
  }
  return Number(profile.maxSiteDifficulty) >= tier ? hullStrength(profile.hullTypeID) / demand : 0;
}

function responseRoute(bot, systemID) {
  const home = require("./playerBotHomeBaseRuntime");
  const base = home.securityHome(bot);
  if (Number(readCharacter(bot.characterID).solarSystemID) !== systemID &&
      base && home.jumpsBetween(base.systemID, systemID) > home.securityRangeJumps()) return null;
  const route = require("./playerBotSpaceRuntime").previewSystemRoute(bot, systemID);
  if (!route?.success) return null;
  const hops = Number(route.hops) || 0;
  // Undock, gate transit and belt approach consume the miner's 45-second window.
  return hops <= 3 ? route : null;
}

function positiveID(value) {
  const numeric = Math.trunc(Number(value));
  return Number.isSafeInteger(numeric) && numeric > 0 ? numeric : 0;
}

function systemIDForStation(stationID) {
  const station = worldData.getStationByID(positiveID(stationID)) ||
    worldData.getStructureByID(positiveID(stationID));
  return positiveID(station && station.solarSystemID);
}

function getRequiredSecurityFitTier(systemID) {
  const system = worldData.getSolarSystemByID(positiveID(systemID));
  const security = Number(system && system.security);
  // If static data cannot establish system security, select the strongest fit
  // tier. Treating unknown space as high-sec could send an underpowered guard.
  if (!Number.isFinite(security)) return 5;
  if (security >= 0.8) return 1;
  if (security >= 0.6) return 2;
  if (security >= 0.45) return 3;
  if (security > 0.0) return 4;
  return 5;
}

function getMiningEscortGroupKey(systemID, beltID) {
  const normalizedSystemID = positiveID(systemID);
  const normalizedBeltID = positiveID(beltID);
  return normalizedSystemID && normalizedBeltID
    ? `${normalizedSystemID}:${normalizedBeltID}`
    : "";
}

function readCharacter(characterID) {
  const cs = require("../character/characterState");
  const fn = cs.peekCharacterRecord || cs.readSharedCharacterRecord || cs.getCharacterRecord;
  return (typeof fn === "function" ? fn(characterID) : null) || {};
}

function escortShipWasDestroyed(bot, operation) {
  const character = readCharacter(bot.characterID);
  return Number(character.shipTypeID) === 670 ||
    operation && (operation.escortShipLost === true || operation.miningEscortDestroyed === true);
}

function isActiveEscort(operation, requiredTier = 1) {
  if (!operation || operation.kind !== "combat" || !["active", "holding"].includes(operation.status) ||
      !operation.miningEscortGroupKey ||
      ["return", "to-market", "market-sell", "corp-share", "done"].includes(operation.stage)) return false;
  return Number(operation.miningEscortFitTier) >= Number(requiredTier);
}

function getEscortState(miningOperation) {
  const ids = [...new Set([miningOperation?.escortCharacterID, ...(miningOperation?.escortCharacterIDs || [])].filter(Boolean))];
  const states = ids.map(id => getSingleEscortState(miningOperation, id));
  return states.find(state => state.ready) || states.find(state => state.assigned && !state.destroyed) ||
    states[0] || { assigned: false, destroyed: false, onGrid: false, engaging: false, ready: false };
}

function getSingleEscortState(miningOperation, characterID) {
  if (!characterID) return { assigned: false, destroyed: false, onGrid: false, engaging: false, ready: false };
  const playerBots = require("./playerBotRuntime");
  const bot = typeof playerBots.getBotByCharacterID === "function"
    ? playerBots.getBotByCharacterID(characterID)
    : playerBots.listBots().find((entry) => Number(entry.characterID) === characterID);
  if (!bot) return { assigned: false, destroyed: false, onGrid: false, engaging: false, ready: false, characterID };
  const operationRuntime = require("./playerBotOperationRuntime");
  const escortOperation = operationRuntime.getOperation(characterID);
  if (escortShipWasDestroyed(bot, escortOperation)) {
    return {
      assigned: true,
      destroyed: true,
      characterID,
      characterName: bot.characterName,
      operation: escortOperation,
    };
  }
  const groupKey = String(miningOperation.miningEscortGroupKey || "");
  const assigned = isActiveEscort(escortOperation, escortOperation?.miningEscortCapability
    ? 1 : Number(miningOperation.escortRequiredTier) || 1) &&
    String(escortOperation.miningEscortGroupKey) === groupKey;
  if (!assigned) {
    return { assigned: false, destroyed: false, onGrid: false, engaging: false, ready: false,
      characterID, characterName: bot.characterName, operation: escortOperation };
  }

  let escortSpace = null;
  try {
    escortSpace = require("./playerBotSpaceRuntime").getSpaceState(bot);
  } catch (_) {
    // An unavailable actor is not proof that an escort is covering the belt.
  }
  const systemID = positiveID(miningOperation.miningEscortSystemID) ||
    systemIDForStation(miningOperation.homeStationID);
  const beltID = positiveID(miningOperation.beltID);
  let beltDistance = null;
  try {
    const rawDistance = escortSpace && typeof escortSpace.distanceTo === "function"
      ? escortSpace.distanceTo(beltID)
      : null;
    beltDistance = rawDistance === null || rawDistance === undefined ? null : Number(rawDistance);
  } catch (_) {
    beltDistance = null;
  }
  const onGrid = Boolean(escortSpace && escortSpace.inSpace && systemID > 0 && beltID > 0 &&
    Number(escortSpace.systemID) === systemID && Number.isFinite(beltDistance) &&
    beltDistance <= MINING_ESCORT_ON_GRID_RANGE_METERS);
  let engaging = false;
  if (onGrid && escortOperation.stage === "engage" && Number(escortOperation.miningEscortBeltID) === beltID &&
      Number(escortOperation.targetID) > 0 && !escortOperation.pendingCombatAction) {
    try {
      const attached = require("./playerBotSpaceRuntime").getActorSpace(bot);
      if (attached?.entity && attached.scene) {
        const targetID = Number(escortOperation.targetID);
        engaging = require("./playerBotCombatRuntime").getControlledDrones(attached.scene, attached.entity.itemID)
          .some(drone => Number(drone.targetID) === targetID) ||
          (escortOperation.miningEscortWeaponFit === true &&
            Array.from(attached.entity.activeModuleEffects?.values() || [])
              .some(effect => Number(effect.targetID) === targetID));
      }
    } catch (_) { /* The actor is no longer available to cover the belt. */ }
  }
  return { assigned, destroyed: false, onGrid, engaging, ready: engaging,
    beltDistance, characterID, characterName: bot.characterName, operation: escortOperation };
}

// A security pilot may be finishing a sale, mining trip or other durable task
// when a rat appears. Once that task completes, the director should give the
// pilot the live belt request before starting another unrelated job. Mining
// operations refresh lastPirateScanAtMs while a rat remains visible, so a stale
// sighting cannot keep pulling guards across the region.
const ESCORT_SPECIALTIES = new Set(["security", "sovereignty"]);

function findPendingMiningEscortRequest(bot, options = {}) {
  const now = Number(options.now) || Date.now();
  const requireFit = options.requireFit === true;
  // Sovereignty pilots with nothing to take guard miners too (Luna, 2026-12-08).
  if (!bot || !ESCORT_SPECIALTIES.has(bot.specialty) || bot.status === "paused" || bot.autonomyPaused === true) {
    return null;
  }
  const operationRuntime = require("./playerBotOperationRuntime");
  // Read-only: the shared records avoid copying every operation for each
  // security pilot the director considers.
  const activeOperations = typeof operationRuntime.listActiveOperationRecords === "function"
    ? operationRuntime.listActiveOperationRecords() : operationRuntime.listActiveOperations();
  const recentMiningOperations = activeOperations.filter((miningOperation) => {
    if (miningOperation.kind !== "mine" || !["active", "holding"].includes(miningOperation.status) ||
        (!["to-belt", "mining"].includes(miningOperation.stage) &&
          !(options.includeStaging && miningOperation.stage === "undock" && miningOperation.miningEscortStaging)) ||
        Number(miningOperation.characterID) === Number(bot.characterID)) return false;
    if (options.includeStaging) return Boolean(miningOperation.beltID);
    if (miningOperation.stage !== "mining" || Number(miningOperation.lastVisiblePirateNpcCount) <= 0) return false;
    const scannedAt = Number(miningOperation.lastPirateScanAtMs) || Date.parse(miningOperation.lastPirateScanAt || "");
    return Number.isFinite(scannedAt) && now - scannedAt >= 0 && now - scannedAt <= MINING_RAT_REQUEST_MAX_AGE_MS;
  });
  if (!recentMiningOperations.length) return null;

  let profile = null;
  let fitTier = 0;
  if (requireFit) {
    profile = getEscortFitProfile(bot, operationRuntime);
    fitTier = Number(profile?.maxSiteDifficulty) || 0;
    if (!fitTier) return null;
  }

  const requests = [];
  for (const miningOperation of recentMiningOperations) {
    const scannedAt = Number(miningOperation.lastPirateScanAtMs) || Date.parse(miningOperation.lastPirateScanAt || "");
    const systemID = positiveID(miningOperation.miningEscortSystemID) || systemIDForStation(miningOperation.homeStationID);
    const beltID = positiveID(miningOperation.beltID);
    const groupKey = getMiningEscortGroupKey(systemID, beltID);
    if (!groupKey) continue;
    const requiredTier = getRequiredSecurityFitTier(systemID);
    const threatened = Number(miningOperation.lastVisiblePirateNpcCount) > 0 &&
      now - scannedAt >= 0 && now - scannedAt <= MINING_RAT_REQUEST_MAX_AGE_MS;
    if (!threatened && options.includeStaging && !homeSecurityAllowsStaging(bot, systemID,
      Number(miningOperation.corporationID) === Number(bot.corporationID))) continue;
    if (requireFit && escortContribution(miningOperation, systemID, profile, requiredTier) <= 0) continue;
    const alreadyCovered = hasEnoughEscorts(miningOperation, systemID, groupKey, activeOperations);
    if (alreadyCovered) continue;
    const route = responseRoute(bot, systemID);
    if (!route || route.success !== true) continue;
    const miner = readCharacter(miningOperation.characterID);
    const minerCorpID = Number(miner.corporationID || miningOperation.corporationID) || 0;
    const responder = readCharacter(bot.characterID);
    if (minerCorpID !== Number(bot.corporationID) &&
        !(Number(responder.allianceID) && Number(responder.allianceID) === Number(miner.allianceID))) continue;
    requests.push({
      characterID: Number(miningOperation.characterID),
      characterName: String(miningOperation.characterName || miner.characterName || ""),
      corporationID: minerCorpID,
      systemID,
      beltID,
      groupKey,
      requiredTier,
      fitTier,
      hops: Number(route.hops) || 0,
      sameCorporation: minerCorpID > 0 && minerCorpID === Number(bot.corporationID),
      oreAnomaly: miningOperation.miningAnomaly === true,
      threatened,
      preferred: miningOperation.preferredEscortIDs?.includes(Number(bot.characterID)) === true,
      scannedAt,
    });
  }
  requests.sort((left, right) => Number(right.threatened) - Number(left.threatened) ||
    Number(right.preferred) - Number(left.preferred) ||
    Number(right.sameCorporation) - Number(left.sameCorporation) ||
    Number(right.oreAnomaly) - Number(left.oreAnomaly) ||
    left.hops - right.hops || right.scannedAt - left.scannedAt ||
    Number(left.characterID) - Number(right.characterID));
  return requests[0] || null;
}

function getEscortFitProfile(bot, operations) {
  if (operations.hasRoleShipFit(bot, "security")) return operations.getRoleShipFitProfile(bot, "security");
  const profile = operations.getRoleShipFitProfile(bot, "security", { pve: true });
  if (profile?.pveWeaponFit && operations.hasRoleShipFit(bot, "security", { pve: true })) return profile;
  return require("./playerBotCombatFitRuntime").getWeaponPatrolProfile(bot);
}

function homeSecurityAllowsStaging(bot, systemID, sameCorporation) {
  const home = require("./playerBotHomeBaseRuntime");
  const headquarters = home.securityHome(bot);
  return headquarters && (headquarters.systemID === systemID ||
    sameCorporation && home.jumpsBetween(headquarters.systemID, systemID) <= home.securityRangeJumps());
}

function isPreferredGuardWaiting(characterID) {
  return require("./playerBotOperationRuntime").listActiveOperationRecords().some(operation =>
    operation.kind === "mine" && operation.guardedBeltID && ["to-home", "undock"].includes(operation.stage) &&
    operation.preferredEscortIDs?.includes(Number(characterID)));
}

function ensureMiningEscort(miner, miningOperation, options = {}) {
  const operationRuntime = require("./playerBotOperationRuntime");
  const systemID = positiveID(miningOperation.miningEscortSystemID) || systemIDForStation(miningOperation.homeStationID);
  const beltID = positiveID(miningOperation.beltID);
  const groupKey = getMiningEscortGroupKey(systemID, beltID);
  if (!groupKey) return { assigned: false, changed: false, reason: "mining-grid-not-known" };

  const requiredTier = getRequiredSecurityFitTier(systemID);
  const changed = miningOperation.miningEscortGroupKey !== groupKey ||
    Number(miningOperation.escortRequiredTier) !== requiredTier;
  miningOperation.miningEscortGroupKey = groupKey;
  miningOperation.miningEscortSystemID = systemID;
  miningOperation.escortRequiredTier = requiredTier;

  const current = getEscortState(miningOperation);
  if (!miningOperation.miningEscortStaging && (current.destroyed || current.assigned)) return { ...current, changed };

  const now = Date.now();
  if (Number(miningOperation.escortRetryAfterAtMs) > now) {
    return { assigned: false, destroyed: false, changed, requiredTier, groupKey };
  }

  const activeOperations = operationRuntime.listActiveOperations();
  const activeByCharacter = new Map(activeOperations.map((entry) => [Number(entry.characterID), entry]));
  const existing = activeOperations
    .filter((entry) => String(entry.miningEscortGroupKey || "") === groupKey &&
      isActiveEscort(entry, entry.miningEscortCapability ? 1 : requiredTier))
    .sort((left, right) => Number(right.miningEscortFitTier) - Number(left.miningEscortFitTier) ||
      Number(left.characterID) - Number(right.characterID))[0];
  const bots = require("./playerBotRuntime").listBots();
  if (existing && (!miningOperation.miningEscortStaging ||
      hasEnoughEscorts(miningOperation, systemID, groupKey, activeOperations))) {
    const escortBot = bots.find((entry) => Number(entry.characterID) === Number(existing.characterID));
    if (escortBot && !escortShipWasDestroyed(escortBot, existing)) {
      const assignmentChanged = Number(miningOperation.escortCharacterID) !== Number(existing.characterID) ||
        String(miningOperation.escortCharacterName || "") !== String(escortBot.characterName || "") ||
        Number(miningOperation.escortFitTier) !== Number(existing.miningEscortFitTier);
      miningOperation.escortCharacterID = Number(existing.characterID);
      miningOperation.escortCharacterName = escortBot.characterName;
      miningOperation.escortFitTier = Number(existing.miningEscortFitTier) || 0;
      return { assigned: true, changed: changed || assignmentChanged, characterID: Number(existing.characterID),
        characterName: escortBot.characterName, fitTier: miningOperation.escortFitTier,
        requiredTier, groupKey, shared: true };
    }
  }

  const minerCorporationID = Number(miner.corporationID) ||
    Number(readCharacter(miner.characterID).corporationID) || 0;
  // Registration-only mode (used when a miner reaches a high-sec belt with no
  // escort staged): record the belt group and adopt an escort already covering
  // the belt, but never start a new escort operation for a belt that needs
  // none until a threat actually appears.
  if (options.registerOnly) {
    return { assigned: false, destroyed: false, changed, requiredTier, groupKey, registered: true };
  }
  const candidates = [];
  for (const bot of bots) {
    if (!bot || Number(bot.characterID) === Number(miner.characterID) || !ESCORT_SPECIALTIES.has(bot.specialty) ||
        bot.status === "paused" || bot.autonomyPaused === true) continue;
    if (require("./playerBotLocalDefenseAdapter").hasLease(bot.characterID) ||
        require("./playerBotInterruptRuntime").hasPending(bot.characterID) ||
        require("./playerBotInterruptRuntime").isBusy(bot.characterID)) continue;
    const character = readCharacter(bot.characterID);
    const minerCharacter = readCharacter(miner.characterID);
    if (Number(bot.corporationID) !== minerCorporationID &&
        !(Number(character.allianceID) && Number(character.allianceID) === Number(minerCharacter.allianceID))) continue;
    if (require("./playerBotFleetCommandRuntime").isEnrolledInPersonFleet(bot.characterID)) continue;
    const localSettings = require("./playerBotLocalDefenseConfig").get();
    if (!miningOperation.miningEscortStaging && localSettings.enabled && localDefenseCovers(localSettings, systemID) &&
        ((localSettings.responderIDs.length > 0 && !localSettings.responderIDs.includes(Number(bot.characterID))) ||
         !require("./playerBotLocalDefenseAdapter").related(bot.characterID, miner.characterID) ||
         Number(character.solarSystemID) !== systemID)) continue;
    if (Number(character.shipTypeID) === 670) continue;
    const profile = getEscortFitProfile(bot, operationRuntime);
    const fitTier = Number(profile && profile.maxSiteDifficulty) || 0;
    const contribution = escortContribution(miningOperation, systemID, profile, requiredTier);
    if (contribution <= 0) continue;
    const route = responseRoute(bot, systemID);
    if (!route || route.success !== true) continue;
    const preferred = miningOperation.preferredEscortIDs?.includes(Number(bot.characterID)) === true;
    const currentJob = activeByCharacter.get(Number(bot.characterID));
    const sameBeltPatrol = currentJob?.kind === "combat" && currentJob.mode === "security" &&
      !currentJob.miningEscortGroupKey && Number(currentJob.beltID) === beltID &&
      Number(currentJob.targetSystemID) === systemID && ["to-belt", "engage"].includes(currentJob.stage);
    if (preferred && !sameBeltPatrol) require("./playerBotFleetCommandRuntime").releaseForMiningEscort(bot);
    if (currentJob && !sameBeltPatrol) continue;
    candidates.push({ bot, fitTier, contribution, sameCorporation: Number(bot.corporationID) === minerCorporationID,
      preferred,
      sameBeltPatrol, profile,
      hops: Number(route.hops) || 0 });
  }
  candidates.sort((left, right) => Number(right.preferred) - Number(left.preferred) || left.hops - right.hops ||
    Number(right.sameBeltPatrol) - Number(left.sameBeltPatrol) ||
    Number(right.sameCorporation) - Number(left.sameCorporation) || right.contribution - left.contribution ||
    Number(left.bot.characterID) - Number(right.bot.characterID));

  let lastFailure = "No available security pilot has a validated fit for this system's risk tier.";
  for (const candidate of candidates) {
    const started = candidate.sameBeltPatrol
      ? operationRuntime.attachBeltPatrolToEscort(candidate.bot, miningOperation, candidate.profile)
      : operationRuntime.startCombat(candidate.bot.characterName, "security", {
      autonomous: true,
      miningEscortForCharacterID: Number(miner.characterID),
      });
    if (!started.success) {
      lastFailure = String(started.message || lastFailure);
      continue;
    }
    miningOperation.escortCharacterID = Number(candidate.bot.characterID);
    if (miningOperation.miningEscortStaging) {
      miningOperation.escortCharacterIDs = [...new Set([...(miningOperation.escortCharacterIDs || []), Number(candidate.bot.characterID)])];
    }
    miningOperation.escortCharacterName = candidate.bot.characterName;
    miningOperation.escortFitTier = candidate.fitTier;
    miningOperation.escortRetryAfterAtMs = 0;
    return { assigned: true, changed: true, characterID: Number(candidate.bot.characterID),
      characterName: candidate.bot.characterName, fitTier: candidate.fitTier,
      requiredTier, groupKey, started: true };
  }

  miningOperation.escortRetryAfterAtMs = now + RETRY_ESCORT_ASSIGNMENT_MS;
  const shouldLog = miningOperation.escortUnavailableLoggedKey !== groupKey;
  miningOperation.escortUnavailableLoggedKey = groupKey;
  return { assigned: false, destroyed: false, changed: true, requiredTier, groupKey,
    shouldLog, reason: lastFailure };
}

// Whether eligible escort capacity could cover this belt if asked now.
// Mining dispatch planning uses it to avoid sending miners to low/null-sec
// belts nobody can cover: staging there would only time out and cancel the
// trip. Capacity is counted per system: free eligible escorts must outnumber
// miner teams in the same system already staged and still waiting for a
// guard, so several teams heading out at once cannot all claim the same
// escort. Eligibility mirrors ensureMiningEscort's candidate rules (same
// corporation or alliance, validated fit for the tier, reachable within the
// response window, and either free or already patrolling this exact belt).
function hasAvailableEscort(minerBot, systemID, beltID, operations) {
  const tier = getRequiredSecurityFitTier(systemID);
  if (tier < 4) return true;
  if (!minerBot || !positiveID(systemID)) return false;
  const operationRuntime = require("./playerBotOperationRuntime");
  const active = Array.isArray(operations) ? operations
    : (typeof operationRuntime.listActiveOperationRecords === "function"
      ? operationRuntime.listActiveOperationRecords() : []);
  const byCharacter = new Map(active.map((entry) => [Number(entry && entry.characterID), entry]));
  const minerCharacter = readCharacter(minerBot.characterID);
  const minerCorporationID = Number(minerBot.corporationID) || Number(minerCharacter.corporationID) || 0;
  const bots = require("./playerBotRuntime").listBots();
  let freeEscorts = 0;
  for (const bot of bots || []) {
    if (!bot || Number(bot.characterID) === Number(minerBot.characterID) ||
        !ESCORT_SPECIALTIES.has(bot.specialty) || bot.status === "paused" || bot.autonomyPaused === true) continue;
    const character = readCharacter(bot.characterID);
    if (Number(character.shipTypeID) === 670) continue;
    if (Number(bot.corporationID) !== minerCorporationID &&
        !(Number(character.allianceID) && Number(character.allianceID) === Number(minerCharacter.allianceID))) continue;
    let busy = false;
    try {
      busy = require("./playerBotLocalDefenseAdapter").hasLease(bot.characterID) ||
        require("./playerBotInterruptRuntime").hasPending(bot.characterID) ||
        require("./playerBotInterruptRuntime").isBusy(bot.characterID);
    } catch (_) { /* unknown lease state counts as available, as in ensureMiningEscort */ }
    if (busy) continue;
    try { if (require("./playerBotFleetCommandRuntime").isEnrolledInPersonFleet(bot.characterID)) continue; } catch (_) {}
    const currentJob = byCharacter.get(Number(bot.characterID));
    const sameBeltPatrol = Boolean(currentJob && currentJob.kind === "combat" && currentJob.mode === "security" &&
      !currentJob.miningEscortGroupKey && Number(currentJob.beltID) === Number(beltID) &&
      Number(currentJob.targetSystemID) === Number(systemID) && ["to-belt", "engage"].includes(currentJob.stage));
    if (currentJob && !sameBeltPatrol) continue;
    let profile = null;
    let route = null;
    try {
      profile = getEscortFitProfile(bot, operationRuntime);
      route = responseRoute(bot, systemID);
    } catch (_) { continue; }
    if (escortContribution({ miningRatStrength: 0, lastVisiblePirateNpcCount: 0 }, systemID, profile, tier) <= 0) continue;
    if (!route || route.success !== true) continue;
    if (sameBeltPatrol) return true;
    freeEscorts += 1;
  }
  const awaitingGuard = active.filter((entry) => entry && entry.kind === "mine" &&
    ["active", "holding"].includes(entry.status) &&
    Number(entry.characterID) !== Number(minerBot.characterID) &&
    Number(entry.miningEscortSystemID || entry.miningDispatch?.systemID) === Number(systemID) &&
    entry.miningEscortStaging && !entry.escortCharacterID).length;
  return freeEscorts > awaitingGuard;
}

function departureCovered(operation) {
  const { miningEscortSystemID, miningEscortGroupKey } = operation;
  const operations = require("./playerBotOperationRuntime");
  const guards = operations.listActiveOperationRecords().filter(entry =>
    entry.miningEscortGroupKey === miningEscortGroupKey && entry.stage === "engage" &&
    isActiveEscort(entry));
  let coverage = 0;
  for (const guard of guards) {
    const state = getSingleEscortState(operation, guard.characterID);
    if (!state.onGrid || state.destroyed) continue;
    // Use the capability validated when the escort was assigned. Recomputing
    // it here with reserve requirements can zero out a guard who is already
    // on the belt and engaging, cancelling a departure it actually covers.
    const profile = guard.miningEscortCapability
      ? { capability: guard.miningEscortCapability }
      : { hullTypeID: readCharacter(guard.characterID).shipTypeID, maxSiteDifficulty: guard.miningEscortFitTier };
    coverage += escortContribution(operation, miningEscortSystemID, profile);
  }
  return coverage >= 1;
}

module.exports = {
  departureCovered, hullStrength, escortDemand, hasEnoughEscorts, escortContribution,
  isPreferredGuardWaiting,
  ensureMiningEscort, hasAvailableEscort,
  findPendingMiningEscortRequest,
  getEscortState,
  getMiningEscortGroupKey,
  getRequiredSecurityFitTier,
  getEscortFitProfile,
  responseRoute,
  _testing: { isActiveEscort, systemIDForStation, MINING_RAT_REQUEST_MAX_AGE_MS,
    MINING_ESCORT_ON_GRID_RANGE_METERS },
};

// Local defense applies in every system unless a list of systems is set.
function localDefenseCovers(settings, systemID) {
  const list = (settings && settings.systemIDs) || [];
  return list.length === 0 || list.includes(Number(systemID));
}
