"use strict";

const PORPOISE = 42244;
const FLEET_HANGAR = 155;
const ORE_HOLD = 134;
const FUEL_HOLD = 133;
const HEAVY_WATER = 16272;
const CORE = new Set([62590, 62591]);
const BURST = new Set([42529, 43551]);
const COMPRESSOR = 62622;
const CHARGES = [42830, 90733];
const MINING_DRONE = 10246;
const COMBAT_DRONE = 15508;

function isPorpoise(bot) {
  return Number(require("../character/characterState").peekCharacterRecord(bot.characterID)?.shipTypeID) === PORPOISE;
}

function oreRows(shipID, flag) {
  return require("../inventory/itemStore").listContainerItems(null, shipID, flag).filter(item => item.categoryID === 25);
}

function markDeparture(operation, bot) {
  const shipID = Number(require("./playerBotSpaceRuntime").getActorSession(bot).shipID);
  // Never freeze pre-existing ore in Fleet Hangar or Ore Hold as "initial":
  // any ore left on board across a restart/interrupted trip must still be compressed and unloaded.
  operation.foremanTrip = { shipID, initial: {}, compressed: 0 };
}

function ownedFlight(attached) {
  return [...attached.scene.dynamicEntities.values()].filter(drone => drone.kind === "drone" &&
    Number(drone.controllerID || drone.controllerShipID || drone.ownerShipID) === Number(attached.entity.itemID));
}

function lists(attached) {
  const shipID = Number(attached.entity.itemID);
  const items = require("../inventory/itemStore").listCharacterItems(attached.session.characterID, { locationID: shipID });
  const fitting = require("../fitting/liveFittingState");
  return items.filter(item => fitting.isFittedModuleItem(item) && fitting.isEffectivelyOnlineModule(item));
}

function cycle(dogma, attached, module, effect, target = null) {
  if (!module || attached.entity.activeModuleEffects?.has(module.itemID)) return false;
  return dogma.Handle_Activate([module.itemID, effect, target, 1000], attached.session) === 1;
}

function serviceFleetBursts(attached, enabled) {
  const dogma = new (require("../dogma/dogmaService"))();
  for (const module of lists(attached)) {
    if (!BURST.has(module.typeID)) continue;
    try {
      if (enabled) cycle(dogma, attached, module, "moduleBonusWarfareLinkMining");
      else if (attached.entity.activeModuleEffects?.has(module.itemID)) {
        dogma.Handle_Deactivate([module.itemID, "moduleBonusWarfareLinkMining"], attached.session);
      }
    } catch { /* Retry when the native module is ready. */ }
  }
}

function prepareSupplies(bot) {
  if (!require("./playerBotVillagerEconomyRuntime").enabled() || !isPorpoise(bot)) return true;
  const space = require("./playerBotSpaceRuntime");
  const actor = space.getActorSession(bot);
  const stationID = Number(actor.stationID || actor.structureID);
  const inventory = require("./playerBotInventoryRuntime");
  const items = require("../inventory/itemStore");
  if (!stationID) {
    return items.listContainerItems(bot.characterID, actor.shipID, FUEL_HOLD, [HEAVY_WATER])
      .reduce((n, item) => n + inventory.unitsOf(item), 0) >= 500;
  }
  const fitting = require("../fitting/liveFittingState");
  const stocks = require("./playerBotIndustryStock");
  const demand = require("./playerBotProductionDemand");
  const replenish = (typeID, flagID, minimum, target, loader) => {
    const current = items.listContainerItems(bot.characterID, actor.shipID, flagID, [typeID])
      .reduce((n, item) => n + inventory.unitsOf(item), 0);
    if (current >= minimum) return;
    const available = inventory.countHangar(bot, stationID, typeID);
    if (available < target - current) stocks.issue(bot, stationID, typeID, target - current - available);
    let remaining = target - current;
    for (const item of inventory.listHangar(bot, stationID, typeID)) {
      if (!remaining) break;
      const result = loader(item, Math.min(remaining, inventory.unitsOf(item)));
      if (!result.success) break;
      remaining -= Number(result.moved) || 0;
    }
    if (remaining > 0) demand.recordReplenishment(bot.characterID, stationID, typeID, remaining);
    else demand.clearReplenishment(bot.characterID, typeID);
  };
  replenish(HEAVY_WATER, FUEL_HOLD, 500, 12000,
    (item, qty) => inventory.loadToSpecialHold(bot, item.itemID, qty, FUEL_HOLD));
  for (const typeID of CHARGES) replenish(typeID, inventory.FLAG_CARGO, 50, 1000,
    (item, qty) => inventory.loadToCargo(bot, item.itemID, qty));
  for (const typeID of [MINING_DRONE, COMBAT_DRONE]) replenish(typeID, items.ITEM_FLAGS.DRONE_BAY, 5, 5,
    (item, qty) => inventory.loadToDroneBay(bot, item.itemID, qty));
  const dogma = new (require("../dogma/dogmaService"))();
  const fitted = items.listCharacterItems(bot.characterID, { locationID: actor.shipID })
    .filter(item => BURST.has(item.typeID) && fitting.isFittedModuleItem(item)).sort((a, b) => a.flagID - b.flagID);
  const current = fitting.getLoadedChargeItems(bot.characterID, actor.shipID);
  for (const [index, module] of fitted.entries()) {
    const charge = CHARGES[index];
    if (!charge || current.some(row => row.flagID === module.flagID && row.typeID === charge)) continue;
    const cargo = inventory.listCargo(bot, charge).find(row => row.flagID === inventory.FLAG_CARGO);
    if (cargo) {
      try { dogma.Handle_LoadAmmo([actor.shipID, [module.itemID], [cargo.itemID], actor.shipID], actor); } catch { /* retry docked */ }
    }
  }
  // While docked, clear any leftover ore trapped in Fleet Hangar / Ore Hold into hangar.
  try {
    const hangars = require("./playerBotCorpHangarRuntime");
    const corpID = Number(bot.corporationID) || 0;
    const office = corpID ? hangars.officeAt(corpID, stationID) : null;
    const officeID = hangars.officeLocationID(office);
    const destLoc = officeID || stationID;
    const destFlag = officeID ? 115 : items.ITEM_FLAGS.HANGAR; // Mining Div 1 or personal hangar
    for (const flag of [FLEET_HANGAR, ORE_HOLD]) {
      for (const row of oreRows(actor.shipID, flag)) {
        if (Number(row.ownerID) !== Number(bot.characterID)) continue;
        if (officeID) {
          items.transferItemToOwnerLocation(row.itemID, corpID, destLoc, destFlag);
        } else {
          items.moveItemToLocation(row.itemID, destLoc, destFlag);
        }
      }
    }
  } catch { /* best effort docked unload */ }
  return items.listContainerItems(bot.characterID, actor.shipID, FUEL_HOLD, [HEAVY_WATER])
    .reduce((n, item) => n + inventory.unitsOf(item), 0) >= 500;
}

function serviceDrones(bot, attached) {
  const native = require("../drone/droneRuntime");
  const space = require("./playerBotSpaceRuntime");
  const { scene, entity, session } = attached;
  const nearby = require("../mining/miningNpcOperations")
    .resolveAvailableMineableTargetEntries(scene, null, entity, { localGridOnly: true });
  const rock = nearby.find(row => row.state?.yieldKind === "ore" && row.state.remainingQuantity > 0 &&
    Math.hypot(row.entity.position.x - entity.position.x, row.entity.position.y - entity.position.y,
      row.entity.position.z - entity.position.z) < 20_000)?.entity;
  const isPirateNpc = require("./playerBotCombatPolicy").isPirateNpc;
  const hostile = scene.getVisibleEntitiesForSession(session).find(target => isPirateNpc(target) &&
    target.position && entity.position &&
    Math.hypot(target.position.x - entity.position.x, target.position.y - entity.position.y,
      target.position.z - entity.position.z) < 25_000);
  const flight = ownedFlight(attached);
  const typeID = hostile ? COMBAT_DRONE : MINING_DRONE;
  const other = flight.filter(drone => Number(drone.typeID) !== typeID);
  if (other.length) { native.commandReturnBay(session, other.map(drone => drone.itemID)); return; }
  const target = hostile || rock;
  if (!target) return;
  const bay = require("../inventory/itemStore");
  const stacks = bay.listContainerItems(bot.characterID, entity.itemID, bay.ITEM_FLAGS.DRONE_BAY, [typeID]);
  let room = Math.max(0, 5 - flight.length);
  const requests = [];
  for (const item of stacks) {
    const qty = Math.min(room, Number(item.stacksize));
    if (qty > 0) { requests.push([item.itemID, qty]); room -= qty; }
  }
  if (requests.length) native.launchDronesForSession(session, requests);
  const ready = ownedFlight(attached).filter(drone => drone.targetID !== target.itemID).map(drone => drone.itemID);
  if (ready.length) {
    if (hostile) {
      space.lockTarget(bot, target.itemID);
      native.commandEngage(session, ready, target.itemID);
    } else native.commandMineRepeatedly(session, ready, target.itemID);
  }
}

function work(operation, bot) {
  const space = require("./playerBotSpaceRuntime");
  const attached = space.getActorSpace(bot);
  if (!attached?.entity || !attached.scene) return { returnToBase: true };
  if (!operation.foremanTrip || operation.foremanTrip.shipID !== attached.entity.itemID) markDeparture(operation, bot);
  const { session, entity } = attached;
  const dogma = new (require("../dogma/dogmaService"))();
  const modules = lists(attached);
  const core = modules.find(item => CORE.has(item.typeID));
  const store = require("../inventory/itemStore");
  const fuel = store.listContainerItems(bot.characterID, entity.itemID, FUEL_HOLD, [HEAVY_WATER])
    .reduce((n, item) => n + Number(item.stacksize), 0);
  if (!core || fuel < 250) return { returnToBase: true };
  const acts = [[core, core.typeID === 62591 ? "industrialCompactCoreEffect2" : "industrialCompactCoreEffect"],
    ...modules.filter(item => BURST.has(item.typeID)).map(item => [item, "moduleBonusWarfareLinkMining"]),
    [modules.find(item => item.typeID === COMPRESSOR), "industrialItemCompression"]];
  for (const [item, effect] of acts) {
    try { cycle(dogma, attached, item, effect); } catch { /* native prerequisites are checked again on the next poll */ }
  }
  try { serviceDrones(bot, attached); } catch { /* native drones may still be recalling or locking */ }
  const compress = new (require("../mining/inSpaceCompressionMgrService"))();
  const mining = require("../mining/miningIndustry");
  const inventory = require("./playerBotInventoryRuntime");
  const fitting = require("../fitting/liveFittingState");
  const capacity = Number(fitting.getTypeAttributeValue(PORPOISE, "generalMiningHoldCapacity", "specialOreHoldCapacity")) || 0;
  const fleetCapacity = Number(fitting.getTypeAttributeValue(PORPOISE, "fleetHangarCapacity")) || 0;
  let free = capacity - oreRows(entity.itemID, ORE_HOLD).reduce((n, row) => n + inventory.unitsOf(row) * inventory.getUnitVolume(row), 0);
  for (const row of oreRows(entity.itemID, FLEET_HANGAR)) {
    if (Number(row.ownerID) !== Number(bot.characterID)) continue;
    const qty = inventory.unitsOf(row);
    const needsCompression = mining.isCompressibleType(row.typeID) && !mining.isCompressedType(row.typeID);
    const compressed = (needsCompression && qty >= 100)
      ? compress.Handle_CompressItemInSpace([row.itemID, entity.itemID], session)
      : null;
    if (compressed) operation.foremanTrip.compressed += Number(compressed[5]) || 0;
    const ready = store.findItemById(compressed ? compressed[3] : row.itemID);
    if (!ready) continue;
    const volume = inventory.getUnitVolume(ready) * inventory.unitsOf(ready);
    if (volume > free) continue;
    if (store.moveItemToLocation(ready.itemID, entity.itemID, ORE_HOLD).success) free -= volume;
  }
  const fleetUsed = store.listContainerItems(null, entity.itemID, FLEET_HANGAR)
      .reduce((n, row) => n + inventory.unitsOf(row) * inventory.getUnitVolume(row), 0);
  return {
    returnToBase: (fleetCapacity > 0 && fleetCapacity - fleetUsed < 200) ||
      (capacity > 0 && free < 200),
  };
}

function finishCycle(bot) {
  const space = require("./playerBotSpaceRuntime");
  const session = space.getActorSession(bot);
  if (Number(session.stationID || session.stationid || session.structureID || session.structureid) > 0) return false;
  const attached = space.getActorSpace(bot);
  if (!attached?.entity || !attached.scene) return false;
  const flight = ownedFlight(attached);
  if (flight.length) require("../drone/droneRuntime").commandReturnBay(attached.session, flight.map(row => row.itemID));
  const dogma = new (require("../dogma/dogmaService"))();
  let waiting = flight.length > 0;
  for (const module of lists(attached)) {
    if (!CORE.has(module.typeID) && module.typeID !== COMPRESSOR && !BURST.has(module.typeID)) continue;
    const effect = attached.entity.activeModuleEffects?.get(module.itemID);
    if (!effect) continue;
    try { dogma.Handle_Deactivate([module.itemID, effect.effectName], attached.session); } catch { /* wait for native stop */ }
    if (CORE.has(module.typeID)) waiting = true;
  }
  return waiting;
}

async function unload(operation, bot, save) {
  const trip = operation.foremanTrip;
  if (!trip) return { success: true, unloaded: operation.foremanUnloaded || {} };
  const store = require("../inventory/itemStore");
  const session = require("./playerBotSpaceRuntime").getActorSession(bot);
  const stationID = Number(session.stationID || session.structureID);
  const hangars = require("./playerBotCorpHangarRuntime");
  const owned = operation.depositToCorporation && Number(session.corporationID) === Number(operation.corporationID);
  const deposits = require("./playerBotCorpDepositRuntime");
  const localPickup = owned && deposits.resolveDepot(operation.corporationID)?.stationID !== stationID;
  const prepared = owned && !localPickup
    ? await hangars.prepareDeposit(bot, operation.corporationID, stationID, "mine") : null;
  const target = { corporationID: owned ? Number(operation.corporationID) : bot.characterID,
    locationID: prepared?.locationID || stationID, flagID: prepared?.flagID || (owned ? 62 : store.ITEM_FLAGS.HANGAR) };
  if (trip.pending) {
    const recovered = commitUnload(operation, trip);
    if (!recovered.success) return recovered;
    await save(operation);
  }
  for (const flag of [FLEET_HANGAR, ORE_HOLD]) {
    for (const item of oreRows(trip.shipID, flag)) {
      if (item.ownerID !== bot.characterID) continue;
      const units = Number(item.stacksize) || 0;
      if (units <= 0) continue;
      const key = `villager:12:unload:${operation.operationID}:${operation.trips || 0}:${item.itemID}`;
      trip.pending = { itemID: item.itemID, typeID: item.typeID, units, ownerID: bot.characterID, sourceID: trip.shipID,
        sourceFlag: flag, target, receiptKey: key, localPickup };
      await save(operation);
      const result = commitUnload(operation, trip);
      if (!result.success) return result;
      await save(operation);
    }
  }
  delete operation.foremanTrip;
  await save(operation);
  return { success: true, unloaded: operation.foremanUnloaded || {} };
}

function commitUnload(operation, trip) {
  if (!trip.pending) return { success: true };
  const result = require("./playerBotIndustryStock").sendPortion(trip.pending);
  if (result.success) {
    if (trip.pending.localPickup) {
      const { corporationID, locationID, flagID } = trip.pending.target;
      const arrived = (result.data?.changes || []).map(change => change.item).filter(item =>
        item?.ownerID === corporationID && item.locationID === locationID && item.flagID === flagID);
      require("./playerBotCorpDepositRuntime").recordMiningPickup(corporationID, locationID, arrived);
    }
    const total = operation.foremanUnloaded ||= {};
    total[trip.pending.typeID] = (total[trip.pending.typeID] || 0) + trip.pending.units;
    delete trip.pending;
  }
  return result;
}

module.exports = { isPorpoise, markDeparture, prepareSupplies, serviceFleetBursts, work, finishCycle, unload };
