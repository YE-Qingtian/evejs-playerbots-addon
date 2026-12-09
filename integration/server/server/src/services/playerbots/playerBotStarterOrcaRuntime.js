"use strict";

// One-time idempotent grant of 1 fully fitted Orca per bot corporation
// (Phase 4 Milestone 4A).
//
// Selects 1 suitable mining/industry/command bot per bot corporation, grants
// all prerequisite and support skills needed to pilot and online the fit,
// validates every module via liveFittingState.validateFitForShip +
// buildShipResourceState, creates & fits the Orca at the corporation's HQ,
// loads drones & Industrial Core fuel/charges, boards the ship, and persists
// an idempotent marker in playerBots /_starterOrcaGrants so restarts never
// duplicate grants.

const TABLE = "playerBots";
const STORE_PATH = "/_starterOrcaGrants";
const ORCA_TYPE_ID = 28606;
const FLAG_HANGAR = 4;
const FLAG_CARGO = 5;
const FLAG_DRONE_BAY = 87;

const MINING_HULL_PRIORITY = new Set([28606, 42244, 22544, 22546, 22548, 17476, 17478, 17480, 32880]);

const ORCA_STARTER_FIT = Object.freeze({
  name: "Orca Starter Fleet Command Fit",
  hullTypeID: ORCA_TYPE_ID,
  slots: Object.freeze([
    // High slots (6)
    Object.freeze({ typeID: 58945, flagID: 27, name: "Large Industrial Core I" }),
    Object.freeze({ typeID: 42528, flagID: 28, name: "Mining Foreman Burst I" }),
    Object.freeze({ typeID: 42528, flagID: 29, name: "Mining Foreman Burst I" }),
    Object.freeze({ typeID: 42528, flagID: 30, name: "Mining Foreman Burst I" }),
    Object.freeze({ typeID: 24348, flagID: 31, name: "Small Tractor Beam I" }),
    Object.freeze({ typeID: 25861, flagID: 32, name: "Salvager I" }),
    // Mid slots (5)
    Object.freeze({ typeID: 35657, flagID: 19, name: "100MN Y-S8 Compact Afterburner" }),
    Object.freeze({ typeID: 3841, flagID: 20, name: "Large Shield Extender II" }),
    Object.freeze({ typeID: 3841, flagID: 21, name: "Large Shield Extender II" }),
    Object.freeze({ typeID: 2281, flagID: 22, name: "Multispectrum Shield Hardener II" }),
    Object.freeze({ typeID: 2281, flagID: 23, name: "Multispectrum Shield Hardener II" }),
    // Low slots (2)
    Object.freeze({ typeID: 2048, flagID: 11, name: "Damage Control II" }),
    Object.freeze({ typeID: 1335, flagID: 12, name: "Reinforced Bulkheads II" }),
    // Rigs (3)
    Object.freeze({ typeID: 25918, flagID: 92, name: "Large Drone Mining Augmentor I" }),
    Object.freeze({ typeID: 26088, flagID: 93, name: "Large Core Defense Field Extender I" }),
    Object.freeze({ typeID: 26088, flagID: 94, name: "Large Core Defense Field Extender I" }),
  ]),
  drones: Object.freeze([
    Object.freeze({ typeID: 10250, quantity: 5, name: "Mining Drone II" }),
    Object.freeze({ typeID: 2456, quantity: 5, name: "Hobgoblin II" }),
    Object.freeze({ typeID: 2185, quantity: 5, name: "Hammerhead II" }),
  ]),
  cargo: Object.freeze([
    Object.freeze({ typeID: 16272, quantity: 5000, name: "Heavy Water" }),
    Object.freeze({ typeID: 42829, quantity: 300, name: "Mining Laser Field Enhancement Charge" }),
    Object.freeze({ typeID: 42830, quantity: 300, name: "Mining Laser Optimization Charge" }),
    Object.freeze({ typeID: 42831, quantity: 300, name: "Mining Equipment Preservation Charge" }),
  ]),
  supportSkills: Object.freeze([
    Object.freeze([3426, 5]),  // CPU Management V
    Object.freeze([3413, 5]),  // Power Grid Management V
    Object.freeze([3425, 5]),  // Shield Upgrades V
    Object.freeze([3419, 4]),  // Shield Management IV
    Object.freeze([3416, 4]),  // Shield Operation IV
    Object.freeze([3436, 5]),  // Drones V
    Object.freeze([3438, 4]),  // Mining Drone Operation IV
    Object.freeze([3442, 4]),  // Drone Interfacing IV
    Object.freeze([3348, 5]),  // Leadership V
    Object.freeze([22536, 5]), // Mining Foreman V
    Object.freeze([22541, 4]), // Mining Director IV
    Object.freeze([29637, 4]), // Industrial Command Ships IV
  ]),
});

function positive(value) {
  const number = Math.trunc(Number(value));
  return Number.isSafeInteger(number) && number > 0 ? number : 0;
}

function lazy(path) {
  let cached;
  return () => (cached ||= require(path));
}

const deps = {
  repo: () => require("../../gameStore/tableRepository").createTableRepository("service:playerbots", { strict: true }),
  playerBots: lazy("./playerBotRuntime"),
  corporations: lazy("../corporation/corporationState"),
  corpHangar: lazy("./playerBotCorpHangarRuntime"),
  homeBase: lazy("./playerBotHomeBaseRuntime"),
  characters: lazy("../character/characterState"),
  skills: lazy("../skills/skillState"),
  itemStore: lazy("../inventory/itemStore"),
  itemRegistry: lazy("../inventory/itemTypeRegistry"),
  fitting: lazy("../fitting/liveFittingState"),
  operations: lazy("./playerBotOperationRuntime"),
  space: lazy("./playerBotSpaceRuntime"),
  transitions: lazy("../../space/transitions"),
  logger: lazy("../../utils/logger"),
};

function readLedger() {
  try {
    const repo = deps.repo();
    repo.ensureTable(TABLE);
    const res = repo.read(TABLE, STORE_PATH);
    return res && res.success && res.data && typeof res.data === "object" ? { ...res.data } : {};
  } catch (_) {
    return {};
  }
}

function writeLedger(next) {
  const repo = deps.repo();
  repo.ensureTable(TABLE);
  const res = repo.write(TABLE, STORE_PATH, next);
  if (!res || !res.success) {
    throw new Error((res && res.errorMsg) || "STARTER_ORCA_LEDGER_WRITE_FAILED");
  }
  if (typeof repo.flushTableSync === "function") repo.flushTableSync(TABLE);
}

function collectRequiredSkills(fit = ORCA_STARTER_FIT) {
  const required = new Map();
  const ops = deps.operations();
  const visit = (typeID, depth = 0) => {
    if (depth > 6 || !positive(typeID)) return;
    const reqs = typeof ops.requiredSkillsForType === "function"
      ? ops.requiredSkillsForType(positive(typeID)) || []
      : [];
    for (const [skillTypeID, level] of reqs) {
      const sid = positive(skillTypeID);
      const lvl = Math.max(1, Math.min(5, Math.trunc(Number(level) || 1)));
      if (!sid) continue;
      if ((required.get(sid) || 0) >= lvl) continue;
      required.set(sid, lvl);
      visit(sid, depth + 1);
    }
  };
  visit(fit.hullTypeID, 0);
  for (const slot of fit.slots || []) visit(slot.typeID, 0);
  for (const drone of fit.drones || []) visit(drone.typeID, 0);
  for (const cargo of fit.cargo || []) visit(cargo.typeID, 0);
  for (const [sid, lvl] of fit.supportSkills || []) {
    required.set(positive(sid), Math.max(required.get(positive(sid)) || 0, lvl));
  }
  return [...required.entries()]
    .map(([typeID, level]) => ({ typeID, level }))
    .sort((a, b) => a.typeID - b.typeID);
}

function ensureOrcaSkills(characterID, fit = ORCA_STARTER_FIT) {
  const charID = positive(characterID);
  const required = collectRequiredSkills(fit);
  if (!charID || !required.length) return required;
  const skillState = deps.skills();
  if (typeof skillState.grantCharacterSkillLevels === "function") {
    skillState.grantCharacterSkillLevels(charID, required);
  }
  return required;
}

function selectOrcaPilot(corporationID, bots = []) {
  const corpID = positive(corporationID);
  const members = (Array.isArray(bots) ? bots : []).filter((bot) => {
    if (!bot || !positive(bot.characterID)) return false;
    const rec = deps.characters().getCharacterRecord(positive(bot.characterID)) || {};
    return positive(rec.corporationID || bot.corporationID) === corpID;
  });
  if (!members.length) return null;

  const rankOf = (bot) => {
    const rec = deps.characters().getCharacterRecord(positive(bot.characterID)) || {};
    const shipTypeID = positive(rec.shipTypeID);
    if (shipTypeID === ORCA_TYPE_ID) return 0;
    if (MINING_HULL_PRIORITY.has(shipTypeID)) return 1;
    const spec = String(bot.specialty || "").toLowerCase();
    if (spec === "mining") return 2;
    if (spec === "industry") return 3;
    if (spec === "trade") return 4;
    return 5;
  };

  return [...members].sort(
    (left, right) => rankOf(left) - rankOf(right) || positive(left.characterID) - positive(right.characterID),
  )[0];
}

function validateOrcaFitForCharacter(characterID, shipItem, fit = ORCA_STARTER_FIT) {
  const charID = positive(characterID);
  const fitting = deps.fitting();
  const registry = deps.itemRegistry();
  const skillState = deps.skills();
  const skillMap = typeof skillState.getCachedCharacterSkillMap === "function"
    ? skillState.getCachedCharacterSkillMap(charID)
    : undefined;

  const fittedItems = [];
  const failures = [];
  for (const slot of fit.slots || []) {
    const def = registry.resolveItemByTypeID(slot.typeID) || { typeID: slot.typeID, name: slot.name };
    const candidateItem = {
      ...def,
      itemID: positive(shipItem.itemID) * 100 + slot.flagID,
      ownerID: charID,
      locationID: positive(shipItem.itemID),
      flagID: slot.flagID,
      quantity: -1,
      stacksize: 1,
      singleton: 1,
      moduleState: { online: true },
    };
    const check = fitting.validateFitForShip(charID, shipItem, candidateItem, slot.flagID, fittedItems);
    if (!check || check.success !== true) {
      failures.push({
        flagID: slot.flagID,
        typeID: slot.typeID,
        name: slot.name,
        errorMsg: (check && check.errorMsg) || "FIT_VALIDATION_FAILED",
      });
    } else {
      fittedItems.push(candidateItem);
    }
  }

  const res = fitting.buildShipResourceState(charID, shipItem, {
    fittedItems,
    ...(skillMap ? { skillMap } : {}),
    includeActiveImplantModifiers: false,
    hiddenModifierItems: [],
  });
  const resourcesOk = Boolean(
    res &&
    Number(res.cpuLoad) <= Number(res.cpuOutput) &&
    Number(res.powerLoad) <= Number(res.powerOutput) &&
    Number(res.upgradeLoad) <= Number(res.upgradeCapacity),
  );
  return {
    ok: failures.length === 0 && resourcesOk,
    failures,
    cpuLoad: Number(res && res.cpuLoad) || 0,
    cpuOutput: Number(res && res.cpuOutput) || 0,
    powerLoad: Number(res && res.powerLoad) || 0,
    powerOutput: Number(res && res.powerOutput) || 0,
    upgradeLoad: Number(res && res.upgradeLoad) || 0,
    upgradeCapacity: Number(res && res.upgradeCapacity) || 0,
    fittedModuleCount: fittedItems.length,
    droneCount: (fit.drones || []).reduce((sum, d) => sum + d.quantity, 0),
  };
}

function grantStarterOrcaForCorporation(corporationID, options = {}) {
  const corpID = positive(corporationID);
  const dryRun = options.dryRun === true;
  const force = options.force === true;
  if (!corpID) return { success: false, status: "invalid-corporation", corporationID: corpID };

  const ledger = readLedger();
  const existing = ledger[String(corpID)];
  if (existing && !force) {
    return {
      success: true,
      status: "already-granted",
      ...existing,
    };
  }

  const corpRec = deps.corporations().getCorporationRecord(corpID) || {};
  const bots = typeof deps.playerBots().listBots === "function" ? deps.playerBots().listBots() : [];
  const pilot = selectOrcaPilot(corpID, bots);
  if (!pilot) {
    return {
      success: false,
      status: "no-eligible-pilot",
      corporationID: corpID,
      corporationName: String(corpRec.corporationName || ""),
    };
  }

  const charID = positive(pilot.characterID);
  const charRec = deps.characters().getCharacterRecord(charID) || {};
  const home = deps.homeBase().getHomeBase(corpID);
  const stationID = positive(
    (home && home.stationID) || corpRec.stationID || charRec.stationID || charRec.structureID,
  );
  if (!stationID) {
    return {
      success: false,
      status: "no-station",
      corporationID: corpID,
      characterID: charID,
      characterName: String(pilot.characterName || ""),
    };
  }

  if (dryRun) {
    return {
      success: true,
      status: "dry-run",
      corporationID: corpID,
      corporationName: String(corpRec.corporationName || ""),
      characterID: charID,
      characterName: String(pilot.characterName || ""),
      stationID,
    };
  }

  // Stop any running operation on the chosen pilot and ensure docked at HQ.
  try { deps.operations().stopOperation(pilot.characterName); } catch (_) { /* idle */ }
  if (positive(charRec.stationID || charRec.structureID) !== stationID) {
    const session = deps.space().getActorSession(pilot);
    const jump = deps.transitions().jumpSessionToStation(session, stationID);
    if (jump && jump.success === false) {
      return {
        success: false,
        status: "dock-failed",
        corporationID: corpID,
        characterID: charID,
        characterName: String(pilot.characterName || ""),
        stationID,
        message: String(jump.errorMsg || "dock failed"),
      };
    }
  }

  // 1. Grant prerequisite & support skills.
  const grantedSkills = ensureOrcaSkills(charID, ORCA_STARTER_FIT);

  // 2. Pre-validate fit against character skills before creating items.
  const hullDef = deps.itemRegistry().resolveItemByTypeID(ORCA_TYPE_ID) || { typeID: ORCA_TYPE_ID, name: "Orca" };
  const previewShip = {
    ...hullDef,
    itemID: Number.MAX_SAFE_INTEGER - 200,
    ownerID: charID,
    locationID: stationID,
    flagID: FLAG_HANGAR,
    quantity: 1,
    singleton: 1,
    stacksize: 1,
  };
  const preValidation = validateOrcaFitForCharacter(charID, previewShip, ORCA_STARTER_FIT);
  if (!preValidation.ok) {
    return {
      success: false,
      status: "fit-validation-failed",
      corporationID: corpID,
      corporationName: String(corpRec.corporationName || ""),
      characterID: charID,
      characterName: String(pilot.characterName || ""),
      stationID,
      validation: preValidation,
    };
  }

  // 3. Create Orca hull in station hangar.
  const itemStore = deps.itemStore();
  const hullGrant = itemStore.grantItemsToCharacterLocation(charID, stationID, FLAG_HANGAR, [
    { itemType: ORCA_TYPE_ID, quantity: 1, options: { singleton: 1 } },
  ]);
  if (!hullGrant || hullGrant.success === false) {
    return {
      success: false,
      status: "hull-grant-failed",
      corporationID: corpID,
      characterID: charID,
      message: String((hullGrant && hullGrant.errorMsg) || "hull grant failed"),
    };
  }
  const createdHull =
    (hullGrant.data && Array.isArray(hullGrant.data.items) && hullGrant.data.items[0]) ||
    (itemStore.listCharacterItems(charID, { locationID: stationID, flagID: FLAG_HANGAR }) || [])
      .filter((item) => positive(item.typeID) === ORCA_TYPE_ID)
      .sort((a, b) => positive(b.itemID) - positive(a.itemID))[0];
  const shipID = positive(createdHull && createdHull.itemID);
  if (!shipID) {
    return { success: false, status: "hull-not-found", corporationID: corpID, characterID: charID };
  }

  // 4. Grant and fit each module into its exact slot flag with online state.
  for (const slot of ORCA_STARTER_FIT.slots) {
    const modGrant = itemStore.grantItemsToCharacterLocation(charID, shipID, slot.flagID, [
      { itemType: slot.typeID, quantity: 1, options: { singleton: 1, moduleState: { online: true } } },
    ]);
    if (!modGrant || modGrant.success === false) {
      return {
        success: false,
        status: "module-fit-failed",
        corporationID: corpID,
        characterID: charID,
        shipID,
        slot,
        message: String((modGrant && modGrant.errorMsg) || "module fit failed"),
      };
    }
  }

  // 5. Grant drones to Drone Bay (flag 87) and fuel/charges to Cargo (flag 5).
  itemStore.grantItemsToCharacterLocation(
    charID,
    shipID,
    FLAG_DRONE_BAY,
    ORCA_STARTER_FIT.drones.map((d) => ({ itemType: d.typeID, quantity: d.quantity })),
  );
  itemStore.grantItemsToCharacterLocation(
    charID,
    shipID,
    FLAG_CARGO,
    ORCA_STARTER_FIT.cargo.map((c) => ({ itemType: c.typeID, quantity: c.quantity })),
  );

  // 6. Board the fitted Orca cleanly.
  try {
    if (typeof deps.characters().updateCharacterRecord === "function") {
      deps.characters().updateCharacterRecord(charID, {
        shipID,
        shipTypeID: ORCA_TYPE_ID,
      });
    }
    const session = deps.space().getActorSession(pilot);
    if (session) {
      session.shipID = shipID;
      session.shipid = shipID;
      session.shipTypeID = ORCA_TYPE_ID;
    }
  } catch (_) {
    // Ship remains in hangar even if session refresh fails.
  }

  // 7. Final post-fit validation & persist idempotent ledger record.
  const finalValidation = validateOrcaFitForCharacter(charID, { ...previewShip, itemID: shipID }, ORCA_STARTER_FIT);
  const record = {
    corporationID: corpID,
    corporationName: String(corpRec.corporationName || ""),
    ticker: String(corpRec.tickerName || ""),
    characterID: charID,
    characterName: String(pilot.characterName || ""),
    shipID,
    hullTypeID: ORCA_TYPE_ID,
    stationID,
    skillsGranted: grantedSkills.length,
    grantedAt: new Date().toISOString(),
    validation: finalValidation,
  };
  const nextLedger = { ...readLedger(), [String(corpID)]: record };
  writeLedger(nextLedger);
  return {
    success: true,
    status: "granted",
    ...record,
  };
}

function grantStarterOrcasForAllBotCorporations(options = {}) {
  const includePlayerCorps = options.includePlayerCorps === true;
  const bots = typeof deps.playerBots().listBots === "function" ? deps.playerBots().listBots() : [];
  const corpIDs = new Set();
  for (const bot of bots) {
    const rec = deps.characters().getCharacterRecord(positive(bot && bot.characterID)) || {};
    const cid = positive(rec.corporationID || (bot && bot.corporationID));
    if (cid) corpIDs.add(cid);
  }
  const corpHangar = deps.corpHangar();
  const targetCorps = [...corpIDs]
    .filter((cid) => includePlayerCorps || (typeof corpHangar.isBotRun === "function" && corpHangar.isBotRun(cid)))
    .sort((a, b) => a - b);

  const results = targetCorps.map((cid) => grantStarterOrcaForCorporation(cid, options));
  return {
    totalCorporations: targetCorps.length,
    granted: results.filter((r) => r.status === "granted").length,
    alreadyGranted: results.filter((r) => r.status === "already-granted").length,
    failed: results.filter((r) => r.success !== true).length,
    results,
  };
}

function getStarterOrcaStatus() {
  const ledger = readLedger();
  const entries = Object.values(ledger).sort((a, b) => positive(a.corporationID) - positive(b.corporationID));
  return {
    totalGranted: entries.length,
    grants: entries,
  };
}

module.exports = {
  STORE_PATH,
  ORCA_TYPE_ID,
  ORCA_STARTER_FIT,
  collectRequiredSkills,
  ensureOrcaSkills,
  selectOrcaPilot,
  validateOrcaFitForCharacter,
  grantStarterOrcaForCorporation,
  grantStarterOrcasForAllBotCorporations,
  getStarterOrcaStatus,
  _testing: { deps, readLedger, writeLedger },
};
