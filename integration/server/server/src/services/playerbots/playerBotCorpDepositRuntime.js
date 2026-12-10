"use strict";

/*
 * Corporation deposit: when a corporation's pilot finishes a mining or PI job,
 * the goods are taken to the corporation's headquarters and handed to the
 * corporation instead of being sold.
 *
 * Wiring in playerBotOperationRuntime.js (all additive):
 *   - baseOperation() calls decorateOperation(): a new mine / pi-collect job of
 *     a deposit-enabled corporation is marked depositToCorporation, mining stops
 *     selling, and PI collection delivers to the HQ instead of the market hub.
 *   - advanceOperation() calls shouldDeposit()/begin() when such a job reaches
 *     "completed": the job goes back to "active" in the "corp-deposit" stage, so
 *     the director cannot give the pilot other work before the goods are handed
 *     over.
 *   - advanceMining() and advancePlanetaryCollection() hand the stage to
 *     advance(), which delivers local stock or stages autonomous mining output
 *     for a corporation hauler. PI collection retains its own delivery cycle.
 *
 * Where the corporation receives the goods (per corporation, /bots corp deposit):
 *   deliveries - "Corporation Deliveries" at the HQ station. The client lists it
 *                at the station itself and in the corporation Assets window, so
 *                it can be reached from inside and outside the station.
 *   hangar <n> - corporation office hangar division 1-7 at the HQ station, when
 *                the corporation rents an office there; otherwise deliveries.
 *
 * Which corporations deposit: an explicit /bots corp deposit on|off wins;
 * otherwise a corporation deposits once it has an HQ saved with /bots corp hq
 * set. A /bots corp work order always deposits unless deposit is set to off.
 * Industry-cycle output has its own delivery path and is not changed here.
 * Contributed by Luna.
 */

const DEPOSIT_KINDS = new Set(["mine", "pi-collect"]);
// Ore, minerals and planetary goods: what mining and PI collection produce.
// Modules and charges stay with the pilot, who may need them for a refit.
const DEPOSIT_CATEGORIES = new Set([4, 25, 42, 43]);
const FLAG_CORP_DELIVERIES = 62;
const FLAG_CORP_HANGAR_1 = 115;
const STAGE = "corp-deposit";
const MAX_FAILED_PASSES = 4;
const SETTINGS_TABLE = "playerBots";
const SETTINGS_PATH = "/_corpDeposit";
const MINING_PICKUP_PATH = "/_miningPickup";
const MINING_CREDIT_PATH = "/_miningCredits";
const MINING_MARKET_CHECK_MS = 60_000;
let pickupStore;
let creditStore;
const marketChecks = new Map();

function miningPickups() {
  pickupStore ||= state.deps.pickupStore();
  return pickupStore;
}

function defaultPickupStore() {
  const repo = load("gameStore/tableRepository").createTableRepository("service:playerbots", { strict: true });
  repo.ensureTable(SETTINGS_TABLE);
  return {
    read(corporationID) {
      return repo.read(SETTINGS_TABLE, `${MINING_PICKUP_PATH}/${corporationID}`).data || {};
    },
    save(corporationID, rows) {
      const result = repo.write(SETTINGS_TABLE, `${MINING_PICKUP_PATH}/${corporationID}`, rows);
      if (!result.success) throw new Error(result.errorMsg || "Could not save mining pickups.");
      const flushed = repo.flushTableSync(SETTINGS_TABLE);
      if (!flushed.success) throw new Error(flushed.errorMsg || "Could not persist mining pickups.");
    },
  };
}

function miningCredits() {
  return creditStore ||= state.deps.creditStore();
}

function defaultCreditStore() {
  const repo = load("gameStore/tableRepository").createTableRepository("service:playerbots", { strict: true });
  repo.ensureTable(SETTINGS_TABLE);
  const pathFor = (itemID) => `${MINING_CREDIT_PATH}/${itemID}`;
  return {
    get(itemID) {
      return repo.read(SETTINGS_TABLE, pathFor(itemID)).data || null;
    },
    set(itemID, credit) {
      const written = repo.write(SETTINGS_TABLE, pathFor(itemID), credit);
      if (!written.success) throw new Error(written.errorMsg);
      const flushed = repo.flushTableSync(SETTINGS_TABLE);
      if (!flushed.success) throw new Error(flushed.errorMsg);
    },
  };
}

function load(relativePath) {
  return require(`../../${relativePath}`);
}

// Settings live in the game store next to the corporation HQs saved by
// /bots corp hq, so backups and resets treat them the same way.
function defaultStore() {
  const repo = load("gameStore/tableRepository").createTableRepository("service:playerbots", { strict: true });
  return {
    read() {
      repo.ensureTable(SETTINGS_TABLE);
      const result = repo.read(SETTINGS_TABLE, SETTINGS_PATH);
      return result.success && result.data && typeof result.data === "object" ? { ...result.data } : {};
    },
    write(value) {
      repo.ensureTable(SETTINGS_TABLE);
      const result = repo.write(SETTINGS_TABLE, SETTINGS_PATH, value);
      if (!result || !result.success) throw new Error(result && result.errorMsg || "PLAYERBOT_CORP_DEPOSIT_WRITE_FAILED");
      if (typeof repo.flushTableSync === "function") repo.flushTableSync(SETTINGS_TABLE);
    },
  };
}

function defaultDeps() {
  return {
    itemStore: () => load("services/inventory/itemStore"),
    registry: () => load("services/inventory/itemTypeRegistry"),
    corporations: () => load("services/corporation/corporationRuntimeState"),
    corporationState: () => load("services/corporation/corporationState"),
    playerBots: () => require("./playerBotRuntime"),
    headquarters: () => require("./playerBotCorpCommands"),
    log: () => load("utils/logger"),
    store: defaultStore,
    pickupStore: defaultPickupStore,
    creditStore: defaultCreditStore,
    hangars: () => require("./playerBotCorpHangarRuntime"),
  };
}

const state = { deps: defaultDeps(), settings: null, forced: new Set() };

function configure(overrides = {}) {
  pickupStore = null;
  creditStore = null;
  marketChecks.clear();
  state.deps = { ...defaultDeps(), ...overrides };
  state.settings = null;
  state.forced.clear();
}

function reset() {
  configure();
}

function positive(value) {
  const number = Math.trunc(Number(value));
  return Number.isSafeInteger(number) && number > 0 ? number : 0;
}

function warn(message) {
  try { state.deps.log().warn(`[CorpDeposit] ${message}`); } catch (error) { /* logger unavailable */ }
}

// ------------------------------------------------------------- settings

function readSettings() {
  if (!state.settings) state.settings = state.deps.store().read() || {};
  return state.settings;
}

function getSettings(corporationID) {
  const raw = readSettings()[String(positive(corporationID))] || {};
  const division = positive(raw.division);
  return {
    enabled: typeof raw.enabled === "boolean" ? raw.enabled : null,
    // Corporation hangars by default: Deliveries cannot be opened in EveJS.
    // Deliveries only when chosen by hand since then (older saves wrote it
    // as the default).
    target: raw.target === "deliveries" && raw.deliveriesChosen === true ? "deliveries" : "hangar",
    deliveriesChosen: raw.deliveriesChosen === true,
    division: division >= 1 && division <= 7 ? division : 1,
    // Without a chosen division each kind of work has its own
    // (playerBotCorpHangarRuntime.js): mining 1, planetary 2.
    explicitDivision: raw.target === "hangar" && division >= 1 && division <= 7,
  };
}

function updateSettings(corporationID, patch) {
  const id = String(positive(corporationID));
  const merged = { ...getSettings(corporationID), ...patch };
  const next = { ...readSettings() };
  if (merged.enabled === null && merged.target === "hangar" && !merged.explicitDivision && patch.division === undefined) delete next[id];
  else {
    next[id] = {
      enabled: merged.enabled,
      target: merged.target,
      division: patch.division !== undefined || merged.explicitDivision ? merged.division : 0,
      deliveriesChosen: merged.deliveriesChosen === true,
    };
  }
  state.deps.store().write(next);
  state.settings = next;
  return getSettings(corporationID);
}

function isEnabled(corporationID) {
  const id = positive(corporationID);
  const settings = getSettings(id);
  if (settings.enabled !== null) return settings.enabled;
  return Boolean(resolveDepot(id));
}

function resolveDepot(corporationID) {
  const id = positive(corporationID);
  try {
    // Read-only view: listStructures() would deep-copy every structure.
    const structureState = load("services/structure/structureState");
    const structures = typeof structureState.peekStructures === "function"
      ? structureState.peekStructures()
      : structureState.listStructures();
    const { getCorporationHeadquartersStructure } = require("./playerBotStructurePriorityRuntime");
    const structure = getCorporationHeadquartersStructure(id, structures, state.deps.headquarters().getHeadquarters(id));
    if (structure) {
      return {
        kind: "structure",
        stationID: positive(structure.structureID || structure.itemID),
        systemID: positive(structure.solarSystemID),
        name: String(structure.itemName || structure.name || ""),
        hasQuantumCore: structure.hasQuantumCore === true,
      };
    }
  } catch (error) {
    // Keep the saved NPC/structure HQ fallback if structure metadata is unavailable.
  }
  const headquarters = state.deps.headquarters().getHeadquarters(id);
  return headquarters && !headquarters.error && positive(headquarters.stationID) ? headquarters : null;
}

// Run `action` so that jobs it starts for the corporation deposit even when the
// corporation has no saved HQ (used by /bots corp work). An explicit "off" wins.
function forceFor(corporationID, action) {
  const id = positive(corporationID);
  let explicitlyOff = false;
  try {
    explicitlyOff = getSettings(id).enabled === false;
  } catch (error) {
    // Unreadable settings must not stop the work order itself.
    warn(`Deposit settings could not be read for corporation ${id}: ${error.message}`);
    return action();
  }
  if (!id || explicitlyOff) return action();
  const already = state.forced.has(id);
  state.forced.add(id);
  try {
    return action();
  } finally {
    if (!already) state.forced.delete(id);
  }
}

// ------------------------------------------------------ operation wiring

function industryDemand(corporationID, kind) {
  try {
    return require("./playerBotIndustryChainRuntime").wantsDelivery(corporationID, kind);
  } catch (error) {
    return false;
  }
}

function decorateOperation(operation, bot) {
  if (!operation || !DEPOSIT_KINDS.has(operation.kind)) return;
  const corporationID = positive(operation.corporationID || (bot && bot.corporationID));
  if (!corporationID) return;
  // Corporations building their production tree want raw goods delivered
  // while their plan needs them (playerBotIndustryChainRuntime), unless
  // deposits were turned off by hand.
  const industryWants = !state.forced.has(corporationID) && getSettings(corporationID).enabled !== false &&
    industryDemand(corporationID, operation.kind);
  if (!state.forced.has(corporationID) && !isEnabled(corporationID) && !industryWants) return;
  const depot = resolveDepot(corporationID);
  if (!depot) return;
  operation.depositToCorporation = true;
  operation.depositStationID = depot.stationID;
  // Raw goods the builders want go to the engineering complex, the
  // corporation's industry hub (playerBotEngineeringRuntime), once it has an
  // office there.
  if (industryWants) {
    try {
      const complex = require("./playerBotEngineeringRuntime").complexFor(corporationID);
      const office = complex && require("./playerBotCorpHangarRuntime").officeAt(corporationID, complex.structureID);
      if (office) operation.depositStationID = positive(complex.structureID);
    } catch (_) { /* headquarters */ }
  }
  if (operation.kind === "mine") {
    operation.sell = false;
    // Miners refine at the port before handing ore over (the mining refine
    // stage, retried at the depot below when the home port cannot reprocess).
    // Player corporations included: their structures may still refine.
    operation.refine = true;
  } else {
    operation.marketStationID = depot.stationID;
    operation.homeStationID = depot.stationID;
    operation.optimizeMarketDestination = false;
    operation.depositOnly = true;
  }
}

function shouldDeposit(operation) {
  return Boolean(operation && DEPOSIT_KINDS.has(operation.kind) && operation.depositToCorporation === true &&
    operation.depositStarted !== true && positive(operation.depositStationID) &&
    positive(operation.corporationID));
}

function describeTarget(corporationID, depotStationID, prepared = null) {
  const settings = getSettings(corporationID);
  const deliveries = { locationID: positive(depotStationID), flagID: FLAG_CORP_DELIVERIES, label: "Corporation Deliveries" };
  // The office hangar the hangar runtime prepared (roles granted, office
  // rented, division by kind of work), unless a division was chosen by hand.
  if (settings.target === "hangar" && prepared && prepared.locationID) {
    const flagID = settings.explicitDivision ? FLAG_CORP_HANGAR_1 + settings.division - 1 : prepared.flagID;
    return {
      locationID: prepared.locationID, flagID,
      label: settings.explicitDivision ? `corporation hangar division ${settings.division}` : prepared.label,
      fallback: deliveries,
    };
  }
  if (settings.target === "hangar") {
    const offices = state.deps.corporations().getCorporationOffices(corporationID) || [];
    const office = offices.find((entry) => positive(entry && entry.stationID) === positive(depotStationID));
    const locationID = office && (positive(office.officeID) || positive(office.officeFolderID) || positive(office.itemID));
    if (locationID) {
      return {
        locationID, flagID: FLAG_CORP_HANGAR_1 + settings.division - 1,
        label: `corporation hangar division ${settings.division}`,
        fallback: { locationID: positive(depotStationID), flagID: FLAG_CORP_DELIVERIES, label: "Corporation Deliveries" },
      };
    }
  }
  return { locationID: positive(depotStationID), flagID: FLAG_CORP_DELIVERIES, label: "Corporation Deliveries", fallback: null };
}

function prepareBeginDeposit(operation, kit) {
  operation.depositStarted = true;
  operation.depositedUnits = 0;
  operation.depositFailedPasses = 0;
  operation.status = "active";
  operation.stage = STAGE;
  operation.lastError = null;
  delete operation.completedAt;
  const target = describeTarget(positive(operation.corporationID), operation.depositStationID);
  kit.record(operation, `Job finished; depositing the output in ${target.label} at headquarters ${operation.depositStationID}.`);
}

function saveDepositKit(kit, operation) {
  return typeof kit.saveDurable === "function" ? kit.saveDurable(operation) : kit.save(operation);
}

function blockDepositKit(kit, operation, status, reason) {
  return typeof kit.blockDurable === "function"
    ? kit.blockDurable(operation, status, reason)
    : kit.block(operation, status, reason);
}

function finishDepositKit(kit, operation, message) {
  return typeof kit.finishDurable === "function"
    ? kit.finishDurable(operation, message)
    : kit.finish(operation, message);
}

function begin(operation, kit) {
  prepareBeginDeposit(operation, kit);
  kit.save(operation);
  return { delayMs: kit.STEP_DELAY_MS };
}

async function beginDurable(operation, kit) {
  prepareBeginDeposit(operation, kit);
  await saveDepositKit(kit, operation);
  return { delayMs: kit.STEP_DELAY_MS };
}

// -------------------------------------------------------------- stepping

function isDepositable(stack) {
  const type = state.deps.registry().resolveItemByTypeID(Number(stack && stack.typeID)) || {};
  return DEPOSIT_CATEGORIES.has(Number(type.categoryID));
}

function sourceStations(operation) {
  return [operation.homeStationID, operation.sourceStationID, operation.marketStationID, operation.originStationID]
    .map(positive)
    .filter((value, index, values) => value > 0 && values.indexOf(value) === index);
}

function transferStacks(operation, stacks, target, kit) {
  const itemStore = state.deps.itemStore();
  const corporationID = positive(operation.corporationID);
  let units = 0;
  let failure = "";
  for (const stack of stacks) {
    if (operation.kind === "mine" && Number(stack.categoryID) === 25) {
      const prior = miningCredits().get(stack.itemID);
      if (!prior || prior.depositID !== operation.operationID) {
        const oreType = String(stack.typeID);
        const quantity = kit.inventory.unitsOf(stack);
        const attributed = operation.miningAttributed ||= {};
        const allocated = operation.miningDeposits ||= {};
        if (allocated[stack.itemID] === undefined) {
          allocated[stack.itemID] = Math.min(quantity, Math.max(0,
            (Number(operation.oreMined?.[oreType]) || 0) - (Number(attributed[oreType]) || 0)));
          attributed[oreType] = (Number(attributed[oreType]) || 0) + allocated[stack.itemID];
          kit.save(operation);
        }
        const units = allocated[stack.itemID];
        if (units > 0) miningCredits().set(stack.itemID, {
          corporationID, depositID: operation.operationID,
          characterID: Number(operation.characterID), quantity, units,
        });
      }
    }
    let destination = target;
    let result = null;
    for (let attempt = 0; attempt < 2 && destination; attempt += 1) {
      result = itemStore.transferItemToOwnerLocationIdempotent(
        Number(stack.itemID), corporationID, destination.locationID, destination.flagID, null,
        {
          receiptKey: `playerbot-corp-deposit:${operation.operationID}:${stack.itemID}`,
          fingerprint: {
            itemID: Number(stack.itemID), corporationID,
            locationID: destination.locationID, flagID: destination.flagID,
          },
        },
      );
      if (result && result.success) break;
      destination = attempt === 0 ? destination.fallback : null;
      if (destination) kit.record(operation, `Could not file ${stack.itemID} in ${target.label} (${result && result.errorMsg || "error"}); using ${destination.label}.`);
    }
    if (result && result.success) units += kit.inventory.unitsOf(stack);
    else failure = `${stack.itemID}: ${result && result.errorMsg || "UNKNOWN"}`;
  }
  return { units, failure };
}

function recordMiningPickup(corporationID, stationID, stacks) {
  if (!stacks.length) return;
  const pickups = miningPickups();
  const rows = pickups.read(corporationID);
  for (const stack of stacks) {
    rows[stack.itemID] ||= { itemID: Number(stack.itemID), stationID, createdAt: Date.now() };
  }
  pickups.save(corporationID, rows);
}

function stageMiningPickup(operation, stacks, stationID, kit) {
  recordMiningPickup(positive(operation.corporationID), stationID, stacks);
  const target = { locationID: stationID, flagID: FLAG_CORP_DELIVERIES, label: "local corporation pickup" };
  const moved = transferStacks(operation, stacks, target, kit);
  operation.depositedUnits = (Number(operation.depositedUnits) || 0) + moved.units;
  return moved;
}

// Refine whatever ore is still raw when the miner reaches the depot: the
// home port may have no reprocessing service (a structure without the
// module), in which case the ore rides along unrefined and is refined here,
// before it is handed to the corporation hangar.
async function refineOreAtDepot(operation, bot, kit, depotID) {
  const inventory = kit.inventory;
  const registry = state.deps.registry();
  const oreStacks = inventory.listHangar(bot, depotID)
    .filter((item) => Number(registry.resolveItemByTypeID(Number(item.typeID))?.categoryID) === 25);
  if (!oreStacks.length) return;
  const before = {};
  for (const item of inventory.listHangar(bot, depotID)) {
    before[String(item.typeID)] = (before[String(item.typeID)] || 0) + inventory.unitsOf(item);
  }
  let result;
  try {
    const actor = require("./playerBotSpaceRuntime").getActorSession(bot);
    const villager = require("./playerBotVillagerEconomyRuntime").enabled?.() === true;
    result = await require("../reprocessing/reprocessingRuntime").reprocessItems(actor, {
      fullOreYield: !villager,
      itemIDs: oreStacks.map((item) => Number(item.itemID)),
      fromLocationID: depotID,
    });
  } catch (error) {
    kit.record(operation, `Reprocessing at the depot did not complete: ${String(error && error.message || error).slice(0, 160)}`);
    return;
  }
  if (result && result.success === false) {
    kit.record(operation, `Reprocessing at the depot did not complete: ${result.errorMsg || "REPROCESSING_FAILED"}`);
    return;
  }
  const refined = {};
  for (const item of inventory.listHangar(bot, depotID)) {
    if (Number(registry.resolveItemByTypeID(Number(item.typeID))?.categoryID) !== 4) continue;
    const gained = inventory.unitsOf(item) - (Number(before[String(item.typeID)]) || 0);
    if (gained > 0) refined[String(item.typeID)] = (refined[String(item.typeID)] || 0) + gained;
  }
  operation.mineralsRefined ||= {};
  for (const [typeID, units] of Object.entries(refined)) {
    operation.mineralsRefined[typeID] = (Number(operation.mineralsRefined[typeID]) || 0) + units;
  }
  if (Object.keys(refined).length) {
    kit.record(operation, `Reprocessed ore at headquarters ${depotID} before deposit; minerals ${JSON.stringify(refined)}.`);
  }
}

async function advance(operation, bot, kit) {
  const inventory = kit.inventory;
  const depotID = positive(operation.depositStationID);
  const corporationID = positive(operation.corporationID);
  if (!depotID || !corporationID) return await finishDepositKit(kit, operation, "Deposit ended: no headquarters is recorded for this job.");
  const character = kit.getCharacterRecord(bot.characterID) || {};
  const dockedAt = positive(character.stationID || character.structureID);
  const goodsAt = (stationID) => inventory.listHangar(bot, stationID).filter(isDepositable);
  const carried = inventory.listCargo(bot).filter(isDepositable);

  if (dockedAt === depotID) {
    if (carried.length) inventory.unloadCargo(bot);
    if (operation.kind === "mine" && operation.refine) await refineOreAtDepot(operation, bot, kit, depotID);
    let prepared = null;
    if (getSettings(corporationID).target === "hangar") {
      try {
        prepared = await state.deps.hangars().prepareDeposit(bot, corporationID, depotID, operation.kind);
      } catch (error) {
        warn(`Hangar preparation failed for corporation ${corporationID}: ${error.message}`);
      }
    }
    const target = describeTarget(corporationID, depotID, prepared);
    const stacks = goodsAt(depotID);
    if (stacks.length) {
      const moved = transferStacks(operation, stacks, target, kit);
      operation.depositedUnits = (Number(operation.depositedUnits) || 0) + moved.units;
      if (moved.units) kit.record(operation, `Deposited ${moved.units} unit(s) in ${target.label} at ${depotID}.`);
      if (moved.failure) {
        operation.depositFailedPasses = (Number(operation.depositFailedPasses) || 0) + 1;
        if (operation.depositFailedPasses >= MAX_FAILED_PASSES) {
          return await blockDepositKit(kit, operation, "holding", `Could not hand all goods to the corporation (${moved.failure}); they remain in the pilot's hangar at ${depotID}.`);
        }
        return { delayMs: kit.STEP_DELAY_MS };
      }
    }
    const waiting = sourceStations(operation).filter((stationID) => stationID !== depotID && goodsAt(stationID).length);
    if (waiting.length && operation.kind === "mine" && operation.autonomous === true) {
      let staged = 0;
      for (const source of waiting) {
        // A legacy miner has already reached HQ. Assign custody of its
        // remaining stock in place; the pickup still requires a physical trip.
        const moved = stageMiningPickup(operation, goodsAt(source), source, kit);
        if (moved.failure) return kit.block(operation, "holding", moved.failure);
        staged += moved.units;
      }
      return kit.finish(operation, `Staged ${staged} remaining mining unit(s) at their source for a corporation hauler.`);
    }
    if (!waiting.length) return await finishDepositKit(kit, operation, `Deposit complete: ${Number(operation.depositedUnits) || 0} unit(s) are in ${target.label} at headquarters ${depotID}.`);
    // Goods wait at another of the job's stations: fetch them. This used to
    // wait at headquarters for them to arrive by themselves, and miners sat
    // docked in this stage for good (Luna, 2026-12-07).
    operation.depositFailedPasses = 0;
    await saveDepositKit(kit, operation);
    const fetch = await kit.travelToStation(operation, bot, waiting[0]);
    return fetch || { delayMs: kit.STEP_DELAY_MS };
  }

  if (operation.kind === "mine" && operation.autonomous === true && dockedAt &&
      dockedAt === positive(operation.homeStationID)) {
    for (const stack of carried) {
      const unloaded = inventory.unloadCargo(bot, stack.typeID, inventory.unitsOf(stack), Number(stack.itemID));
      if (!unloaded.success) return kit.block(operation, "holding", unloaded.message);
    }
    const stacks = goodsAt(dockedAt);
    if (stacks.length) {
      const moved = stageMiningPickup(operation, stacks, dockedAt, kit);
      if (moved.failure) return kit.block(operation, "holding", moved.failure);
      return kit.finish(operation, `Staged ${moved.units} mining unit(s) at ${dockedAt} for a corporation hauler.`);
    }
  }
  if (carried.length) {
    const step = await kit.travelToStation(operation, bot, depotID);
    return step || { delayMs: kit.STEP_DELAY_MS };
  }
  const source = [dockedAt, ...sourceStations(operation)].filter(Boolean)
    .find((stationID) => stationID !== depotID && goodsAt(stationID).length);
  if (!source) {
    return await finishDepositKit(kit, operation, `Deposit complete: ${Number(operation.depositedUnits) || 0} unit(s) deposited; nothing else to take to headquarters ${depotID}.`);
  }
  const step = await kit.travelToStation(operation, bot, source);
  if (step) return step;
  let loaded = 0;
  for (const stack of goodsAt(source)) {
    const result = inventory.loadToCargo(bot, stack.itemID);
    loaded += Number(result && result.moved) || 0;
    if (!result || !result.success) break;
  }
  if (!loaded) {
    operation.depositFailedPasses = (Number(operation.depositFailedPasses) || 0) + 1;
    if (operation.depositFailedPasses >= MAX_FAILED_PASSES) {
      return await blockDepositKit(kit, operation, "holding", `Could not load the output at ${source} for the trip to headquarters ${depotID}; check cargo capacity.`);
    }
  } else {
    kit.record(operation, `Loaded ${loaded} unit(s) at ${source} for headquarters ${depotID}.`);
    await saveDepositKit(kit, operation);
  }
  return { delayMs: kit.STEP_DELAY_MS };
}

function describeSettings(corporationID) {
  const settings = getSettings(corporationID);
  const depot = resolveDepot(corporationID);
  const enabled = isEnabled(corporationID);
  const explicit = settings.enabled !== null;
  return {
    enabled,
    explicit,
    target: settings.target,
    division: settings.division,
    depot,
    label: settings.target === "deliveries" ? "Corporation Deliveries"
      : settings.explicitDivision ? `corporation hangar division ${settings.division}`
        : "corporation hangars by kind of work (1 Mining, 2 Planetary)",
  };
}

function cashRecovery(corporationID) {
  try {
    if (!corporationID || require("./playerBotVillagerEconomyRuntime").isPlayerManaged(corporationID) ||
        !require("./playerBotCorpHangarRuntime").isBotRun(corporationID)) return null;
    const cfg = require("./playerBotConfigurationRuntime").getSettings();
    const balance = Number(require("../corporation/corpWalletState").getCorporationWalletBalance(corporationID, 1000));
    if (!Number.isFinite(balance) || balance >= (cfg.corpCashRecoveryThresholdMillions ?? 50) * 1e6) return null;
    return { balance, instantBuyOnly: balance < (cfg.corpInstantSellThresholdMillions ?? 5) * 1e6 };
  } catch (_) { return null; }
}

function isMiningSaleStock(item) {
  return Number(item?.groupID) === 18 || Number(item?.categoryID) === 25;
}

function saleWarehouses(corporationID, depotID, recovery = false) {
  const target = describeTarget(corporationID, depotID);
  const warehouses = [target, target.fallback].filter(Boolean);
  if (recovery || require("./playerBotVillagerEconomyRuntime").enabled()) {
    const hangars = state.deps.hangars();
    const officeID = hangars.officeLocationID(hangars.officeAt(corporationID, depotID));
    if (officeID) {
      for (const flagID of recovery ? [115, 116, 117, 118, 119, 120, 121] : [116, 117, 118, 119]) {
        if (!warehouses.some(row => row.locationID === officeID && row.flagID === flagID)) warehouses.push({ locationID: officeID, flagID });
      }
    }
  }
  return warehouses;
}

function isWarehouseSaleStock(item, recovery = false) {
  const category = Number(item?.categoryID);
  if ([9, 34].includes(category) || (category === 6 && item.singleton)) return false;
  return isMiningSaleStock(item) || recovery || (require("./playerBotVillagerEconomyRuntime").enabled() &&
    [116, 117, 118, 119].includes(Number(item?.flagID)));
}

function canHandleMiningStock(actor, stack, depotID, recovery = false) {
  const authority = require("../corporation/corporationAuthority").getPersistedCorporationAuthority(actor);
  recovery = recovery && !require("./playerBotVillagerEconomyRuntime").isPlayerManaged(authority?.corporationID);
  if (!authority || stack?.ownerID !== authority.corporationID ||
      !isEnabled(authority.corporationID) || !isWarehouseSaleStock(stack, recovery) ||
      resolveDepot(authority.corporationID)?.stationID !== depotID ||
      !require("../market/marketProxyService").canSettleBotMiningDelivery(actor)) return false;
  const inMiningWarehouse = saleWarehouses(authority.corporationID, depotID, recovery).some(pile =>
    stack.locationID === pile.locationID && stack.flagID === pile.flagID);
  if (!inMiningWarehouse) return false;
  if (require("./playerBotVillagerEconomyRuntime").enabled() && stack.flagID !== FLAG_CORP_DELIVERIES) {
    return require("../industry/industryAccess").canTakeFromCorporationHangarDivision(
      actor, stack.ownerID, depotID, stack.flagID) === true;
  }
  if (state.deps.playerBots().hasBotProfile(authority.corporation.ceoID) || stack.flagID === FLAG_CORP_DELIVERIES) return true;
  return require("../industry/industryAccess").canTakeFromCorporationHangarDivision(
    actor, stack.ownerID, depotID, stack.flagID) === true;
}

function quoteRefinement(bot, operations, actor, depot, stack, corporationID, raw) {
  const villager = require("./playerBotVillagerEconomyRuntime").enabled();
  const profile = require("../reprocessing/reprocessingStaticData").getReprocessingProfile(stack.typeID);
  if (!profile || (!villager && (Number(stack.categoryID) !== 25 || profile.reprocessingFamily !== "ore"))) return null;
  if (villager && profile.reprocessingFamily === "moon_ore") return null;
  const reprocessing = require("../reprocessing/reprocessingRuntime");
  const atStructure = depot.kind === "structure";
  const stationID = atStructure ? 0 : depot.stationID;
  const structureID = atStructure ? depot.stationID : 0;
  const context = reprocessing.resolveReprocessingContext({
    ...actor, stationID, stationid: stationID, structureID, structureid: structureID,
    locationID: depot.stationID, locationid: depot.stationID,
  });
  if (!context.success || context.data.dockedLocationID !== depot.stationID) return null;
  const inventory = require("./playerBotInventoryRuntime");
  const policy = villager ? require("./playerBotVillagerStockPolicy") : null;
  const limits = policy?.limits(corporationID);
  const quantity = villager ? policy.surplus({ units: inventory.unitsOf(stack),
    committed: limits.committed[stack.typeID], reserve: limits.reserve[stack.typeID],
    equipment: [6, 7, 18, 32].includes(Number(stack.categoryID)), cash: limits.cash })
    : Math.min(inventory.unitsOf(stack), raw?.quantity ||
      Math.floor(inventory.getCargoBayFree(bot) / Math.max(0.0001, inventory.getUnitVolume(stack))));
  if (!quantity) return null;
  const quote = reprocessing.buildReprocessingQuoteForItem({ ...stack, stacksize: quantity }, context.data, { fullOreYield: !villager });
  if (!(quote?.quantityToProcess > 0) || !quote.recoverables?.length) return null;
  if (villager) {
    const outputs = quote.recoverables.filter(row => row.client > 0).map(row => ({
      typeID: row.typeID, quantity: row.client, expectedProceeds: 0,
    }));
    const items = state.deps.itemStore();
    const warehouse = saleWarehouses(corporationID, depot.stationID);
    const needsOutput = outputs.some(row => {
      const target = Math.max(limits.committed[row.typeID] || 0, limits.reserve[row.typeID] || 0);
      return target > warehouse.reduce((sum, pile) => sum + items.listOwnedItems(corporationID,
        { locationID: pile.locationID, flagID: pile.flagID, typeID: row.typeID })
        .reduce((n, item) => n + inventory.unitsOf(item), 0), 0);
    });
    const ask = policy.askPrice(stack.typeID, depot.stationID, corporationID);
    const decision = policy.saleDecision({ quote, units: quote.quantityToProcess, price: ask,
      valueOf: typeID => policy.valuation(typeID, corporationID).price });
    if ((!needsOutput && (decision.sell || raw?.expectedProceeds >= decision.recover)) || !outputs.length ||
        quote.totalISKCost > limits.cash) return null;
    return { itemID: stack.itemID, typeID: stack.typeID, quantity: quote.quantityToProcess,
      cost: quote.totalISKCost, outputs, proceeds: decision.recover, forReserve: needsOutput };
  }
  const outputs = [];
  for (const material of quote.recoverables) {
    if (material.client <= 0) continue;
    const offer = operations.findBestRegionalSaleStation(bot, depot.stationID, { corporationID,
      stacks: [{ itemID: stack.itemID, typeID: material.typeID, stacksize: material.client }] });
    if (!offer || offer.quantity !== material.client) return null;
    outputs.push({ typeID: material.typeID, expectedProceeds: offer.expectedProceeds });
  }
  const proceeds = outputs.reduce((sum, row) => sum + row.expectedProceeds, 0) - quote.totalISKCost;
  if (proceeds <= 0 || (raw && proceeds / quote.quantityToProcess <= raw.expectedProceeds / raw.quantity)) return null;
  return { itemID: stack.itemID, typeID: stack.typeID, quantity: quote.quantityToProcess,
    cost: quote.totalISKCost, outputs, proceeds };
}

function pickMiningSale(bot, operations, corporationID, depot, items) {
  if (!isEnabled(corporationID) || typeof operations.findBestRegionalSaleStation !== "function") return null;
  const now = Date.now();
  if ((marketChecks.get(bot.characterID) || 0) > now) return null;
  marketChecks.set(bot.characterID, now + MINING_MARKET_CHECK_MS);
  const actor = require("./playerBotSpaceRuntime").getActorSession(bot);
  if (!require("../market/marketProxyService").canSettleBotMiningDelivery(actor)) return null;
  const activeShipments = operations.listActiveOperationRecords()
    .filter(operation => operation.corporationID === corporationID && operation.miningShipment);
  if (activeShipments.some(operation => operation.miningShipment.refinement)) return null;
  const reserved = new Set(activeShipments.flatMap(operation => operation.miningShipment.itemIDs || []));
  const recovery = cashRecovery(corporationID);
  const instantBuyOnly = recovery?.instantBuyOnly === true;
  const stacks = saleWarehouses(corporationID, depot.stationID, Boolean(recovery)).flatMap(pile =>
    items.listOwnedItems(corporationID, { locationID: pile.locationID, flagID: pile.flagID })
      .filter(item => !reserved.has(item.itemID) && isWarehouseSaleStock(item, Boolean(recovery))));
  if (!stacks.length) return null;
  const treasurySale = Boolean(recovery) || require("./playerBotVillagerEconomyRuntime").enabled();
  const paysMiners = !treasurySale && authorizeWalletPayout(bot, corporationID);
  const eligible = stacks.filter(stack => canHandleMiningStock(actor, stack, depot.stationID, Boolean(recovery)) &&
    (treasurySale || paysMiners || !miningCredits().get(stack.itemID)));
  let saleStock = eligible;
  if (treasurySale) {
    const policy = require("./playerBotVillagerStockPolicy");
    const limits = policy.limits(corporationID);
    const inventory = require("./playerBotInventoryRuntime");
    const tradeReserve = {};
    for (const order of require("./playerBotTradeDealsRuntime").openSellerOrdersFor(corporationID)) {
      tradeReserve[order.typeID] = (tradeReserve[order.typeID] || 0) + order.quantity - order.delivered;
    }
    const kept = {};
    saleStock = eligible.flatMap(stack => {
      const settings = { committed: (limits.committed[stack.typeID] || 0) + (tradeReserve[stack.typeID] || 0), reserve: limits.reserve[stack.typeID],
        cash: limits.cash, equipment: [6, 7, 18, 32].includes(Number(stack.categoryID)) };
      const units = inventory.unitsOf(stack);
      const before = kept[stack.typeID] || 0;
      const sellable = policy.surplus({ ...settings, units: before + units });
      kept[stack.typeID] = before + units - sellable;
      return sellable ? [{ ...stack, stacksize: sellable, quantity: sellable }] : [];
    });
  }
  const sale = operations.findBestRegionalSaleStation(bot, depot.stationID, { stacks: saleStock, corporationID, instantBuyOnly });
  const refinement = ((treasurySale || paysMiners) && !recovery && !activeShipments.length ? eligible.slice(0, 12) : []).map(stack => {
    const raw = sale?.itemID === stack.itemID ? sale : operations.findBestRegionalSaleStation(
      bot, depot.stationID, { stacks: [stack], corporationID });
    return quoteRefinement(bot, operations, actor, depot, stack, corporationID, raw);
  }).filter(Boolean).sort((a, b) => b.proceeds - a.proceeds)[0];
  if (refinement && !activeShipments.length &&
      (refinement.forReserve || refinement.proceeds >= (sale?.expectedProceeds || 0))) return {
    sourceStationID: depot.stationID, destinationStationID: depot.stationID,
    itemIDs: [refinement.itemID], refinement,
  };
  if (!sale) return null;
  const stack = stacks.find(item => item.itemID === sale.itemID);
  return {
    sourceStationID: depot.stationID,
    destinationStationID: sale.stationID,
    itemIDs: [sale.itemID],
    saleRoute: { ...sale, instantBuyOnly, cashRecovery: Boolean(recovery), sourceLocationID: stack.locationID, sourceFlagID: stack.flagID },
  };
}

function pickMiningShipment(bot, operations) {
  const corporationID = positive(bot.corporationID);
  // Industry haulers fetch mining deliveries back to the hub. Miners deliver
  // their own ore on return and never sell it themselves.
  const haulingSpecialty = ["industry", "logistics"].includes(bot.specialty);
  if (!haulingSpecialty ||
      !(operations.hasRoleShipFit(bot, "trade") || operations.hasRoleShipFit(bot, "logistics"))) return null;
  const depot = resolveDepot(corporationID);
  if (!depot) return null;
  const items = state.deps.itemStore();
  const sale = !require("./playerBotVillagerEconomyRuntime").isPlayerManaged(corporationID) &&
    pickMiningSale(bot, operations, corporationID, depot, items);
  if (sale || !haulingSpecialty) return sale || null;
  const pickups = miningPickups();
  const rows = pickups.read(corporationID);
  const inventory = require("./playerBotInventoryRuntime");
  const active = new Set(operations.listActiveOperationRecords()
    .filter(operation => operation.miningShipment && operation.corporationID === corporationID)
    .map(operation => operation.miningShipment.sourceStationID));
  const byStation = new Map();
  let changed = false;
  for (const row of Object.values(rows)) {
    const item = items.findItemById(row.itemID);
    const marketCargo = row.marketCargo === true && require("./playerBotVillagerEconomyRuntime").enabled();
    if (!item || Number(item.ownerID) !== corporationID || Number(item.locationID) !== row.stationID ||
        Number(item.flagID) !== FLAG_CORP_DELIVERIES || (!marketCargo && !isDepositable(item))) {
      if (Date.now() - row.createdAt >= 60_000) { delete rows[row.itemID]; changed = true; }
      continue;
    }
    if (active.has(row.stationID)) continue;
    const group = `${row.stationID}:${marketCargo}`;
    const list = byStation.get(group) || [];
    list.push({ ...row, marketCargo, volume: inventory.getUnitVolume(item) * inventory.unitsOf(item) });
    byStation.set(group, list);
  }
  if (changed) pickups.save(corporationID, rows);
  const space = require("./playerBotSpaceRuntime");
  const world = require("../../space/worldData");
  const capacity = inventory.getCargoBayFree(bot);
  const plans = [];
  for (const cargo of byStation.values()) {
    const sourceStationID = cargo[0].stationID;
    const from = world.getStationByID(sourceStationID) || world.getStructureByID?.(sourceStationID);
    if (!from || capacity <= 0) continue;
    const collect = space.previewSystemRoute(bot, from.solarSystemID);
    const deliver = space.findStargateRoute(from.solarSystemID, depot.systemID);
    if (!operations.canUseFreightRoute(collect, depot.systemID) ||
        !operations.canUseFreightRoute(deliver, depot.systemID)) continue;
    const volume = cargo.reduce((sum, row) => sum + row.volume, 0);
    const jumps = (Number(collect.hops) || 0) + (deliver.gates?.length || 0);
    const age = Date.now() - Math.min(...cargo.map(row => row.createdAt));
    if (volume < Math.min(100, capacity * 0.2) && age < 20 * 60_000 && jumps > 0) continue;
    plans.push({ sourceStationID, destinationStationID: depot.stationID,
      itemIDs: cargo.map(row => row.itemID), marketCargo: cargo[0].marketCargo === true,
      score: Math.min(volume, capacity) / (1 + jumps) });
  }
  return plans.sort((a, b) => b.score - a.score)[0] || null;
}

async function settleMiningSale(operation, bot, batch, kit) {
  const route = operation.saleRoute;
  const stationID = operation.miningShipment.destinationStationID;
  const corporationID = operation.corporationID;
  const escrow = require("../market/marketEscrowState").getEscrowRecord(route.orderID);
  if (escrow?.pendingFill) return { delayMs: kit.STEP_DELAY_MS };
  const item = state.deps.itemStore().findItemById(batch.deliveryItemID);
  const remaining = item?.ownerID === corporationID && item.locationID === stationID &&
    item.flagID === FLAG_CORP_DELIVERIES ? kit.inventory.unitsOf(item) : 0;
  const proxy = require("../market/marketProxyService");
  const receipt = proxy.getBotMiningSaleReceipt(operation.operationID);
  if (!receipt && route.settlementStarted && remaining < batch.quantity) {
    return kit.block(operation, "review", `Order ${route.orderID} changed corporation deliveries during an interrupted sale. Reconcile the fill before retrying.`);
  }
  if (!receipt && !remaining) return kit.block(operation, "review", "The mining delivery could not be verified.");
  const actor = require("./playerBotSpaceRuntime").getActorSession(bot);
  route.settlementStarted = true;
  await (kit.saveDurable || kit.save)(operation);
  const result = await proxy.settleBotMiningDelivery(actor, {
    itemID: batch.deliveryItemID, orderID: route.orderID, quantity: route.quantity, price: route.minimumUnitPrice,
    operationID: operation.operationID,
  });
  operation.unitsSold = result.sold;
  operation.proceeds = result.proceeds;
  route.settled = true;
  await (kit.saveDurable || kit.save)(operation);
  return finishMiningSale(operation, bot, batch, kit);
}

function authorizeWalletPayout(bot, corporationID) {
  const space = require("./playerBotSpaceRuntime");
  const authority = require("../corporation/corporationAuthority");
  const { getCorporationWalletDivisionTakeRole } = require("../corporation/corporationRuntimeState");
  const corp = state.deps.corporationState().getCorporationRecord(corporationID);
  const ceo = state.deps.playerBots().getBotByCharacterID(corp?.ceoID);
  for (const pilot of [bot, ceo].filter(Boolean)) {
    const session = space.getActorSession(pilot);
    const persisted = authority.getPersistedCorporationAuthority(session);
    if (persisted?.corporationID === corporationID && authority.corporationAuthorityHasRole(
      persisted, getCorporationWalletDivisionTakeRole(1000))) return session;
  }
  return null;
}

function creditedUnits(credit, quantity) {
  if (!credit || !credit.quantity) return 0;
  return Math.min(quantity, Math.floor(quantity * credit.units / credit.quantity));
}

async function finishMiningSale(operation, bot, batch, kit) {
  const shipment = operation.miningShipment;
  const corporationID = operation.corporationID;
  const stationID = shipment.destinationStationID;
  if (batch.credit && operation.unitsSold > 0 && !batch.paid &&
      !operation.saleRoute?.cashRecovery && !require("./playerBotVillagerEconomyRuntime").enabled()) {
    const proceedsCents = Math.round(operation.proceeds * 100);
    const taxCents = Math.min(proceedsCents, Math.floor(
      (Number(batch.credit.tax) || 0) * 100 * operation.unitsSold / batch.quantity));
    const tax = taxCents / 100;
    const amount = Math.floor((proceedsCents - taxCents) *
      creditedUnits(batch.credit, operation.unitsSold) / operation.unitsSold) / 100;
    if (amount > 0 || tax > 0) {
      const session = authorizeWalletPayout(bot, corporationID);
      if (!session) return kit.block(operation, "holding", "Mining proceeds are in the corporation wallet; payout needs its Account Take role.");
      const AccountService = require("../account/accountService");
      const account = new AccountService();
      for (const [kind, recipient, payment] of [
        ["tax", batch.credit.refinerID, tax], ["miner", batch.credit.characterID, amount],
      ]) {
        if (!(payment > 0) || !recipient) continue;
        let paid;
        try {
          paid = await account.Handle_GiveCashFromCorpAccount(
            [recipient, payment, 1000], session,
            { reason: `Mining ${kind} settlement for order ${operation.saleRoute.orderID}`,
              idempotencyKey: `playerbot-mining-payout:${operation.operationID}:${batch.deliveryItemID}:${kind}` });
        } catch (error) {
          return kit.block(operation, "holding", `Mining wallet payout will retry: ${error.message}`);
        }
        if (!paid?.success) return kit.block(operation, "holding",
          `Mining proceeds are in the corporation wallet; payout pending (${paid?.errorMsg || "wallet unavailable"}).`);
      }
    }
    batch.paid = true;
    kit.save(operation);
  }
  if (batch.credit && batch.quantity > operation.unitsSold) {
    miningCredits().set(batch.deliveryItemID, { ...batch.credit,
      quantity: batch.quantity - operation.unitsSold,
      units: batch.credit.units - creditedUnits(batch.credit, operation.unitsSold),
      tax: (Number(batch.credit.tax) || 0) * (batch.quantity - operation.unitsSold) / batch.quantity });
  }
  if (batch.quantity > operation.unitsSold && stationID !== shipment.sourceStationID) {
    const pickups = miningPickups();
    const rows = pickups.read(corporationID);
    rows[batch.deliveryItemID] = { itemID: batch.deliveryItemID, stationID, createdAt: Date.now(),
      marketCargo: require("./playerBotVillagerEconomyRuntime").enabled() };
    pickups.save(corporationID, rows);
  }
  return kit.finish(operation,
    `Order ${operation.saleRoute.orderID}: sold ${operation.unitsSold} units at ${stationID}, credited ${operation.proceeds.toFixed(2)} ISK to the corporation.`);
}

async function advanceMiningRefinement(operation, bot, kit) {
  const shipment = operation.miningShipment;
  const plan = shipment.refinement;
  const step = await kit.travelToStation(operation, bot, shipment.sourceStationID);
  if (step) return step;
  const actor = require("./playerBotSpaceRuntime").getActorSession(bot);
  const location = resolveDepot(operation.corporationID);
  const items = state.deps.itemStore();
  const inventory = kit.inventory;
  const stack = items.findItemById(plan.itemID);
  const operations = require("./playerBotOperationRuntime");
  if (!plan.result) {
    const settlement = require("../reprocessing/reprocessingSettlementState");
    let receipt = plan.started && settlement.getMiningRefinementReceipt(operation.operationID);
    const pending = plan.started && settlement.getPendingReprocessingSettlement(bot.characterID);
    if (!receipt && settlement.getMiningRefinementOperationID(pending) === operation.operationID) {
      const result = await settlement.settleReprocessingSettlement(bot.characterID, { preferredSession: actor });
      if (result?.rejected) return kit.block(operation, "review", `Mining refinery rejected the batch: ${result.errorMsg}.`);
      receipt = settlement.getMiningRefinementReceipt(operation.operationID);
      if (!receipt) return { delayMs: kit.STEP_DELAY_MS };
    }
    if (!receipt) {
      if (plan.started && (!stack || inventory.unitsOf(stack) !== plan.before)) {
        return kit.block(operation, "review", "The refining stock changed without a matching settlement receipt.");
      }
      if (!location || !canHandleMiningStock(actor, stack, shipment.sourceStationID, operation.saleRoute?.cashRecovery === true)) {
        return kit.finish(operation, "The warehouse no longer permits reprocessing this ore.");
      }
      const raw = operations.findBestRegionalSaleStation(bot, shipment.sourceStationID,
        { stacks: [stack], corporationID: operation.corporationID });
      const updated = quoteRefinement(bot, operations, actor, location, stack, operation.corporationID, raw);
      if (!updated) return kit.finish(operation, "Refining no longer beats the reachable ore bid. Stock remains in the warehouse.");
      const villager = require("./playerBotVillagerEconomyRuntime").enabled();
      const credit = villager ? null : miningCredits().get(stack.itemID);
      const before = inventory.unitsOf(stack);
      if (credit && credit.quantity !== before) {
        return kit.block(operation, "review", "The warehouse ore stack changed after its miner contribution was recorded.");
      }
      Object.assign(plan, updated, { started: true, before, credit, locationID: stack.locationID, flagID: stack.flagID });
      await (kit.saveDurable || kit.save)(operation);
      const result = await require("../reprocessing/reprocessingRuntime").reprocessItems(actor, {
        corporationMiningHQ: shipment.sourceStationID, miningOperationID: operation.operationID,
        itemIDs: [stack.itemID], fromLocationID: stack.locationID, maximumOreQuantity: plan.quantity,
      });
      receipt = settlement.getMiningRefinementReceipt(operation.operationID);
      if (!receipt && settlement.getMiningRefinementOperationID(
        settlement.getPendingReprocessingSettlement(bot.characterID)) === operation.operationID) {
        return { delayMs: kit.STEP_DELAY_MS };
      }
      if (!receipt) return kit.block(operation, "holding", `Mining refinement could not settle (${result?.errorMsg || "no receipt"}).`);
    }
    const outputs = receipt.outputChanges.map(change => change.item)
      .filter(item => item?.ownerID === operation.corporationID && item.locationID === plan.locationID && item.flagID === plan.flagID);
    if (receipt.characterID !== Number(bot.characterID) || !receipt.processedItemIDs.includes(plan.itemID) ||
        receipt.outputOwnerID !== operation.corporationID || !outputs.length) {
      return kit.block(operation, "review", "Mining refinement output custody needs reconciliation.");
    }
    plan.result = outputs.map(item => ({ itemID: item.itemID, typeID: item.typeID, quantity: inventory.unitsOf(item) }));
    kit.save(operation);
  }
  if (require("./playerBotVillagerEconomyRuntime").enabled()) {
    return (kit.finishDurable || kit.finish)(operation,
      `Refined ${plan.quantity} units to corporation inventory: ${plan.result.map(row => `${row.quantity}×${row.typeID}`).join(", ")}.`);
  }
  const contribution = creditedUnits(plan.credit, plan.quantity);
  let remainingTax = Math.round(plan.cost * 100);
  const estimated = new Map(plan.outputs.map(output => [output.typeID, output.expectedProceeds]));
  const estimatedTotal = plan.outputs.reduce((sum, output) => sum + output.expectedProceeds, 0);
  for (const [index, output] of plan.result.entries()) {
    const tax = index === plan.result.length - 1 ? remainingTax :
      Math.min(remainingTax, Math.floor(plan.cost * 100 * (estimated.get(output.typeID) || 0) / estimatedTotal));
    remainingTax -= tax;
    miningCredits().set(output.itemID, { corporationID: operation.corporationID,
      characterID: plan.credit?.characterID, quantity: output.quantity,
      units: Math.floor(output.quantity * contribution / plan.quantity),
      refinerID: bot.characterID, tax: tax / 100 });
  }
  if (plan.credit) miningCredits().set(plan.itemID, plan.before === plan.quantity ? null : {
    ...plan.credit, quantity: plan.before - plan.quantity, units: plan.credit.units - contribution,
  });
  return kit.finish(operation, `Refined ${plan.quantity} ore units at 100% yield. The minerals remain in the corporate warehouse for funded bids.`);
}

async function advanceMiningShipment(operation, bot, kit) {
  const shipment = operation.miningShipment;
  const corporationID = Number(operation.corporationID);
  const currentCorporationID = Number(kit.getCharacterRecord(bot.characterID)?.corporationID || bot.corporationID);
  if (currentCorporationID !== corporationID) {
    return kit.block(operation, "review", "The industrial hauler changed corporations.");
  }
  const inventory = kit.inventory;
  const items = state.deps.itemStore();
  const sale = operation.saleRoute;
  const save = kit.saveDurable || kit.save;
  if (shipment.refinement) return advanceMiningRefinement(operation, bot, kit);
  if (operation.stage === "to-source" || operation.stage === "load") {
    const step = await kit.travelToStation(operation, bot, shipment.sourceStationID);
    if (step) return step;
    const shipID = Number(kit.getCharacterRecord(bot.characterID)?.shipID);
    operation.stage = "load";
    shipment.loaded ||= [];
    for (const itemID of shipment.itemIDs) {
      if (shipment.loaded.some(row => row.sourceItemID === itemID)) continue;
      const item = items.findItemById(itemID);
      const order = sale && !shipment.pending && require("./playerBotEconomyRuntime")
        .getFundedBuyOrder(sale.orderID, bot.characterID, corporationID);
      const market = sale && require("./playerBotRegionalMarketRuntime");
      if (sale && !shipment.pending && (!order || Number(order.price) < sale.minimumUnitPrice ||
          !market.canFillAt(order, shipment.destinationStationID))) {
        return kit.finish(operation, "The funded minerals bid changed before loading. Stock remains in the corporation warehouse.");
      }
      const quantity = shipment.pending?.itemID === itemID ? shipment.pending.quantity : Math.min(
        inventory.unitsOf(item), sale ? Math.min(sale.quantity, Number(order?.vol_remaining) || 0) : Infinity,
        Math.floor(inventory.getCargoBayFree(bot) / Math.max(0.0001, inventory.getUnitVolume(item))));
      const sourceLocationID = sale?.sourceLocationID || shipment.sourceStationID;
      const sourceFlagID = sale?.sourceFlagID || FLAG_CORP_DELIVERIES;
      if (!shipment.pending && (!item || item.ownerID !== corporationID ||
          item.locationID !== sourceLocationID || item.flagID !== sourceFlagID || quantity <= 0 ||
          (sale && !canHandleMiningStock(require("./playerBotSpaceRuntime").getActorSession(bot), item, shipment.sourceStationID, operation.saleRoute?.cashRecovery === true)) ||
          (sale && (Number(item.typeID) !== sale.typeID || !isWarehouseSaleStock(item) ||
           !market.fillQuantity(order, quantity))))) continue;
      if (!shipment.pending) {
        const credit = miningCredits().get(itemID);
        if (credit?.corporationID === corporationID && credit.quantity !== inventory.unitsOf(item)) {
          return kit.block(operation, "review", `Mining contribution for stack ${itemID} needs reconciliation after an inventory change.`);
        }
        shipment.pending = { itemID, quantity, credit: credit?.corporationID === corporationID ? credit : null };
      }
      await save(operation);
      const result = items.transferItemToOwnerLocationIdempotent(itemID, bot.characterID, shipID,
        inventory.FLAG_CARGO, quantity, {
          receiptKey: `mining-pickup:${operation.operationID}:${itemID}`,
          fingerprint: { itemID, characterID: bot.characterID, shipID, quantity },
        });
      if (!result.success) return kit.block(operation, "holding", `Could not load mining stock ${itemID}: ${result.errorMsg}.`);
      const moved = result.data.changes.map(change => change.item).find(row =>
        row?.ownerID === Number(bot.characterID) && row.locationID === shipID);
      if (!moved) return kit.block(operation, "review", "A mining pickup could not be reconciled.");
      const credit = shipment.pending.credit;
      const units = creditedUnits(credit, quantity);
      if (credit) miningCredits().set(itemID, quantity === credit.quantity ? null :
        { ...credit, quantity: credit.quantity - quantity, units: credit.units - units,
          tax: (Number(credit.tax) || 0) * (credit.quantity - quantity) / credit.quantity });
      shipment.loaded.push({ sourceItemID: itemID, cargoItemID: moved.itemID, quantity,
        ...(credit ? { credit: { ...credit, quantity, units,
          tax: (Number(credit.tax) || 0) * quantity / credit.quantity } } : {}) });
      delete shipment.pending;
      await save(operation);
    }
    if (!shipment.loaded.length) return kit.finish(operation, "The local mining depot had no transferable stock.");
    operation.stage = "to-destination";
    kit.record(operation, `Carrying ${shipment.loaded.length} mining stacks to ${shipment.destinationStationID}.`);
    await save(operation);
  }
  const step = await kit.travelToStation(operation, bot, shipment.destinationStationID);
  if (step) return step;
  const prepared = !sale && getSettings(corporationID).target === "hangar"
    ? await state.deps.hangars().prepareDeposit(bot, corporationID, shipment.destinationStationID,
        shipment.marketCargo ? "trade" : "mine")
    : null;
  const target = shipment.target || (sale
    ? { locationID: shipment.destinationStationID, flagID: FLAG_CORP_DELIVERIES }
    : describeTarget(corporationID, shipment.destinationStationID, prepared));
  shipment.target = target;
  await save(operation);
  for (const batch of shipment.loaded) {
    if (batch.delivered) continue;
    const stack = items.findItemById(batch.cargoItemID);
    const shipID = Number(kit.getCharacterRecord(bot.characterID)?.shipID);
    if (stack?.ownerID === corporationID && stack.locationID === target.locationID && stack.flagID === target.flagID) {
      // A whole stack can have moved just before the operation checkpoint.
      batch.delivered = true;
      batch.deliveryItemID = stack.itemID;
      await save(operation);
      continue;
    }
    if (!stack || stack.ownerID !== Number(bot.characterID) || stack.locationID !== shipID ||
        stack.flagID !== inventory.FLAG_CARGO) return kit.block(operation, "review", "A mining cargo stack needs reconciliation.");
    const result = items.transferItemToOwnerLocationIdempotent(batch.cargoItemID, corporationID,
      target.locationID, target.flagID, null, {
        receiptKey: `mining-delivery:${operation.operationID}:${batch.cargoItemID}`,
        fingerprint: { itemID: batch.cargoItemID, corporationID, locationID: target.locationID, flagID: target.flagID },
      });
    if (!result.success) return kit.block(operation, "holding", `Could not deliver mining stock: ${result.errorMsg}.`);
    batch.delivered = true;
    batch.deliveryItemID = result.data.changes.map(change => change.item).find(row =>
      row?.ownerID === corporationID && row.locationID === target.locationID && row.flagID === target.flagID)?.itemID;
    operation.moved = (Number(operation.moved) || 0) + Number(result.data.quantity || 0);
    await save(operation);
  }
  if (sale) return sale.settled
    ? finishMiningSale(operation, bot, shipment.loaded[0], kit)
    : settleMiningSale(operation, bot, shipment.loaded[0], kit);
  for (const batch of shipment.loaded) {
    if (batch.credit) miningCredits().set(batch.deliveryItemID, batch.credit);
  }
  return kit.finish(operation, `Mining haul completed: ${operation.moved || 0} units delivered to ${target.label}.`);
}

module.exports = {
  canHandleMiningStock,
  cashRecovery,
  recordMiningPickup,
  pickMiningShipment,
  advanceMiningShipment,
  configure,
  reset,
  getSettings,
  updateSettings,
  isEnabled,
  describeSettings,
  forceFor,
  decorateOperation,
  shouldDeposit,
  resolveDepot,
  describeTarget,
  begin,
  beginDurable,
  advance,
  STAGE,
  _testing: { describeTarget, sourceStations, isDepositable, state },
};
