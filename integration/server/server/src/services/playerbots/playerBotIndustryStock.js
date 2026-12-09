"use strict";

const { BLUEPRINTS, COMPONENTS } = require("../../space/npc/npcIndustryLoot");
const OFFICE_FLAGS = [115, 116, 117, 118, 119];
const HULL_SUPPLY_TABLE = "playerBots";
const HULL_SUPPLY_PATH = "/_playerManagedHullSupply";

function playerHullSupply(corporationID) {
  if (!require("./playerBotVillagerEconomyRuntime").isPlayerManaged(corporationID)) return null;
  const saved = require("../../gameStore").read(HULL_SUPPLY_TABLE, HULL_SUPPLY_PATH).data;
  const source = saved || {
    stationID: Number(process.env.EVEJS_PLAYER_BOTS_PLAYER_HULL_STATION),
    division: Number(process.env.EVEJS_PLAYER_BOTS_PLAYER_HULL_DIVISION),
  };
  return Number.isSafeInteger(source.stationID) && source.stationID > 0 &&
    Number.isInteger(source.division) && source.division >= 1 && source.division <= 7 ? source : null;
}

function setPlayerHullSupply(corporationID, stationID, division) {
  if (!require("./playerBotVillagerEconomyRuntime").isPlayerManaged(corporationID)) {
    return { success: false, message: "Only the player-managed corporation can configure hull supply." };
  }
  const hangars = require("./playerBotCorpHangarRuntime");
  if (division && (!Number.isInteger(division) || division < 1 || division > 7 ||
      !hangars.officeLocationID(hangars.officeAt(corporationID, stationID)))) {
    return { success: false, message: "Choose division 1–7 at your headquarters with an active corporation office." };
  }
  const store = require("../../gameStore");
  const result = store.write(HULL_SUPPLY_TABLE, HULL_SUPPLY_PATH, { stationID, division });
  if (!result.success) return { success: false, message: result.errorMsg };
  const flushed = store.flushTablesSync([HULL_SUPPLY_TABLE]);
  return flushed.success
    ? { success: true, message: division ? `Hull supply set to division ${division} at ${stationID}.` : "Hull supply disabled." }
    : { success: false, message: flushed.errorMsg };
}

function playerHullOffer(bot, typeID) {
  const source = playerHullSupply(bot.corporationID);
  if (!source || Number(require("../inventory/itemTypeRegistry").resolveItemByTypeID(typeID)?.categoryID) !== 6) return null;
  const hangars = require("./playerBotCorpHangarRuntime");
  const officeID = hangars.officeLocationID(hangars.officeAt(bot.corporationID, source.stationID));
  if (!officeID) return null;
  const flagID = require("../industry/industryConstants").ITEM_FLAG_CORP_HANGAR_1 + source.division - 1;
  const item = require("../inventory/itemStore").listOwnedItems(bot.corporationID, { locationID: officeID, typeID })
    .find(row => Number(row.flagID) === flagID && Number(row.singleton) === 0 && itemUnits(row) > 0);
  return item ? { stationID: source.stationID, officeID, flagID, itemID: Number(item.itemID) } : null;
}

function issuePlayerHull(bot, typeID, source, operationID) {
  const session = require("./playerBotSpaceRuntime").getActorSession(bot);
  const settings = playerHullSupply(bot.corporationID);
  const hangars = require("./playerBotCorpHangarRuntime");
  const constants = require("../industry/industryConstants");
  if (!settings || settings.stationID !== source.stationID ||
      constants.ITEM_FLAG_CORP_HANGAR_1 + settings.division - 1 !== source.flagID ||
      hangars.officeLocationID(hangars.officeAt(bot.corporationID, settings.stationID)) !== source.officeID ||
      Number(session.corporationID) !== Number(bot.corporationID) ||
      Number(session.stationID || session.structureID) !== source.stationID) return null;
  const items = require("../inventory/itemStore");
  const item = items.findItemById(source.itemID);
  if (item && (Number(item.singleton) !== 0 || Number(item.categoryID) !== 6)) return null;
  const receipt = sendPortion({ itemID: source.itemID, typeID, units: 1, ownerID: Number(bot.corporationID),
    sourceID: source.officeID, sourceFlag: source.flagID,
    target: { corporationID: Number(bot.characterID), locationID: source.stationID, flagID: items.ITEM_FLAGS.HANGAR },
    receiptKey: `playerbot-hull-supply:${operationID}` });
  return receipt.success
    ? receipt.data?.changes?.find(change => Number(change.item?.ownerID) === Number(bot.characterID))?.item || null
    : null;
}

function isAutonomous(corporationID) {
  const policy = require("./playerBotVillagerEconomyRuntime");
  return policy.enabled() && !policy.isPlayerManaged(corporationID) &&
    require("./playerBotCorpHangarRuntime").isBotRun(corporationID);
}

function isPlayerCorpAutoSupply(corporationID) {
  const policy = require("./playerBotVillagerEconomyRuntime");
  return policy.enabled() && policy.isPlayerManaged(corporationID) &&
    String(process.env.EVEJS_PLAYER_BOTS_PLAYER_CORP_HANGAR_ROLES || "0").trim() === "1" &&
    String(process.env.EVEJS_PLAYER_BOTS_PLAYER_CORP_BUY_INPUTS || "0").trim() === "1";
}

function isSupplyManaged(corporationID) {
  return isAutonomous(corporationID) || isPlayerCorpAutoSupply(corporationID);
}

function supplyStationID(corporationID) {
  const id = Number(corporationID);
  if (!id) return 0;
  if (isPlayerCorpAutoSupply(id)) {
    const playerIndustry = Number(process.env.EVEJS_PLAYER_BOTS_PLAYER_INDUSTRY_STATION) || 0;
    const hangars = require("./playerBotCorpHangarRuntime");
    if (playerIndustry > 0 && hangars.officeLocationID(hangars.officeAt(id, playerIndustry))) {
      return playerIndustry;
    }
  }
  return Number(require("./playerBotCorpDepositRuntime").resolveDepot(id)?.stationID) || 0;
}

function itemUnits(item) {
  return Number(item?.singleton) > 0 ? 1 : Math.max(0, Number(item?.stacksize ?? item?.quantity) || 0);
}

function isSupplyType(typeID) {
  const type = require("../inventory/itemTypeRegistry").resolveItemByTypeID(Number(typeID));
  if (!type) return false;
  if (Number(typeID) === 16272) return true;
  if (![6, 7, 8, 18, 32].includes(Number(type.categoryID))) return false;
  const fitting = require("../fitting/liveFittingState");
  return Number(fitting.getTypeAttributeValue(typeID, "techLevel") || 1) <= 1 &&
    Number(fitting.getTypeAttributeValue(typeID, "metaLevel") || 0) <= 0;
}

function committedStock(stock, jobs, orders, cycles = [], shipments = []) {
  const free = { ...stock };
  const incoming = {};
  const add = (typeID, units) => {
    if (units > 0) incoming[typeID] = (incoming[typeID] || 0) + units;
  };
  for (const job of jobs) {
    if (!["claimed", "running"].includes(job.status)) continue;
    if (!job.science && job.activity !== "invention") add(job.productTypeID,
      job.buyInstead ? Number(job.units) || 0 : (Number(job.runs) || 0) * (Number(job.outputPerRun) || 1));
    if (job.status === "claimed" && !job.industryJobID) {
      for (const material of job.materials || []) {
        free[material.typeID] = Math.max(0, (free[material.typeID] || 0) - Number(material.quantity));
      }
    }
  }
  for (const order of orders) if (order.bid) add(Number(order.type_id), Number(order.vol_remaining));
  for (const cycle of cycles) {
    if (cycle.productTypeID && !cycle.ledger?.unitsProduced && !cycle.deliverTo) {
      add(cycle.productTypeID, Number(cycle.expectedOutput) || Number(cycle.runs) * (Number(cycle.outputPerRun) || 1));
    }
    const order = cycle.corporateProcurement;
    if (order?.phase === "deliver" || order?.phase === "load") add(order.typeID, Number(order.remainingUnits));
  }
  for (const shipment of shipments) {
    for (const row of shipment.loaded || []) if (!row.delivered) add(row.typeID, Number(row.quantity));
  }
  return { free, incoming };
}

function officeStacks(corporationID, officeID, typeID = null) {
  if (!officeID) return [];
  const { DIVISIONS } = require("./playerBotCorpHangarRuntime");
  const { ITEM_FLAG_CORP_HANGAR_1 } = require("../industry/industryConstants");
  const reserveFlag = ITEM_FLAG_CORP_HANGAR_1 + DIVISIONS.ship - 1;
  const items = require("../inventory/itemStore").listOwnedItems(corporationID, { locationID: officeID, typeID });
  const reserve = items.filter(item => Number(item.flagID) === reserveFlag && Number(item.categoryID) === 6);
  return [...reserve, ...items.filter(item => OFFICE_FLAGS.includes(Number(item.flagID)))];
}

function countIssueStock(bot, stationID, typeID, options = {}) {
  const corporationID = Number(bot.corporationID);
  if (!isSupplyManaged(corporationID)) return null;
  const hangars = require("./playerBotCorpHangarRuntime");
  const officeID = hangars.officeLocationID(hangars.officeAt(corporationID, stationID));
  const held = officeStacks(corporationID, officeID, typeID).reduce((sum, item) => sum + itemUnits(item), 0);
  const plan = require("./playerBotIndustryChainRuntime").getPlan(corporationID);
  const reserved = plan?.officeID === officeID ? (plan.jobs || []).filter(job =>
    ["queued", "claimed"].includes(job.status) && !job.industryJobID).flatMap(job => job.materials || [])
    .filter(row => row.typeID === typeID).reduce((sum, row) => sum + Number(row.quantity), 0) : 0;
  const kitReserved = require("./playerBotShipKitRuntime").reservedStock(plan, stationID, typeID,
    options.corporationKit ? Number(bot.characterID) : 0);
  return Math.max(0, held - reserved - kitReserved);
}

function issue(bot, stationID, typeID, quantity, options = {}) {
  const corporationID = Number(bot.corporationID);
  const available = countIssueStock(bot, stationID, typeID, options);
  if (available === null) return { managed: false, units: 0 };
  const items = require("../inventory/itemStore");
  const space = require("./playerBotSpaceRuntime");
  const session = space.getActorSession(bot);
  if (Number(session.corporationID) !== corporationID || Number(session.stationID || session.structureID) !== stationID) {
    return { managed: true, units: 0 };
  }
  const hangars = require("./playerBotCorpHangarRuntime");
  const officeID = hangars.officeLocationID(hangars.officeAt(corporationID, stationID));
  const characterID = Number(bot.characterID);
  const target = { corporationID: characterID, locationID: stationID, flagID: items.ITEM_FLAGS.HANGAR };
  let remaining = Math.min(quantity, available);
  let moved = 0;
  let firstItemID = 0;
  for (const item of officeStacks(corporationID, officeID, typeID)) {
    if (remaining <= 0) break;
    const units = Math.min(remaining, itemUnits(item));
    // The corporation authorizes allocation of unreserved stock to its own
    // bot. The move, including a fitted hull's contents, is one custody write.
    const receipt = sendPortion({ itemID: item.itemID, typeID, units, ownerID: corporationID,
      sourceID: officeID, sourceFlag: item.flagID, target, reownContents: Number(item.categoryID) === 6,
      receiptKey: options.receiptKey ? `${options.receiptKey}:${item.itemID}` : null });
    if (receipt.success) {
      moved += units;
      remaining -= units;
      firstItemID ||= Number(receipt.data.changes.find(change => change.item?.ownerID === characterID &&
        change.item.locationID === stationID)?.item?.itemID) || 0;
    }
  }
  return { managed: true, units: moved, itemID: firstItemID };
}

function returnReplacedShip(bot, stationID, shipID, receiptKey) {
  const corporationID = Number(bot.corporationID);
  if (!shipID || !isSupplyManaged(corporationID)) return { success: true };
  const items = require("../inventory/itemStore");
  const ship = items.findItemById(shipID);
  const session = require("./playerBotSpaceRuntime").getActorSession(bot);
  const hangars = require("./playerBotCorpHangarRuntime");
  const officeID = hangars.officeLocationID(hangars.officeAt(corporationID, stationID));
  if (Number(session.shipID) === shipID || Number(session.corporationID) !== corporationID ||
      Number(session.stationID || session.structureID) !== stationID) return { success: false, errorMsg: "Old hull is still active or away from the office." };
  if (!ship || Number(ship.categoryID) !== 6) return { success: true };
  if (ship.ownerID === corporationID && ship.locationID === officeID) return { success: true };
  if (!officeID) return { success: false, errorMsg: "No corporation office at the fitting station." };
  if (ship.ownerID !== Number(bot.characterID) || ship.locationID !== stationID ||
      ship.flagID !== items.ITEM_FLAGS.HANGAR) return { success: false, errorMsg: "Old hull is away from this office." };
  const fitting = require("../fitting/liveFittingState");
  for (const child of items.listCharacterItems(bot.characterID, { locationID: shipID })) {
    if (fitting.isFittedModuleItem(child) || Number(child.flagID) === items.ITEM_FLAGS.DRONE_BAY) continue;
    const result = items.moveItemToLocation(child.itemID, stationID, items.ITEM_FLAGS.HANGAR);
    if (!result.success) return result;
  }
  return sendPortion({ itemID: shipID, typeID: ship.typeID, units: 1, ownerID: Number(bot.characterID),
    sourceID: stationID, sourceFlag: items.ITEM_FLAGS.HANGAR,
    target: { corporationID, locationID: officeID, flagID: 117 }, reownContents: true, receiptKey });
}

function officeTarget(bot, corporationID, stationID, division) {
  const space = require("./playerBotSpaceRuntime");
  const session = space.getActorSession(bot);
  const { canTakeFromCorporationHangarDivision } = require("../industry/industryAccess");
  const hangars = require("./playerBotCorpHangarRuntime");
  const { ITEM_FLAG_CORP_HANGAR_1 } = require("../industry/industryConstants");
  const flagID = ITEM_FLAG_CORP_HANGAR_1 + division - 1;
  const locationID = hangars.officeLocationID(hangars.officeAt(corporationID, stationID));
  if (!locationID || Number(session.stationID || session.stationid || session.structureID || session.structureid) !== stationID ||
      !canTakeFromCorporationHangarDivision(session, corporationID, stationID, flagID)) return null;
  return { corporationID, locationID, flagID };
}

function componentDeficit(target, stationID, typeID) {
  const store = require("../inventory/itemStore");
  const demand = require("../industry/industryStaticData");
  const cycles = require("./playerBotIndustryCycleRuntime").listActiveCycleRecords();
  const division = target.flagID - require("../industry/industryConstants").ITEM_FLAG_CORP_HANGAR_1 + 1;
  let wanted = 0;
  let inTransit = 0;
  for (const cycle of cycles) {
    if (cycle.assetOwner !== "corporation" || cycle.assetOwnerID !== target.corporationID ||
        cycle.stationID !== stationID || cycle.hangarDivision !== division ||
        !["acquire-blueprint", "acquire-materials", "corporate-procurement", "install"].includes(cycle.stage)) continue;
    const planned = Number(cycle.materialRequirements?.[typeID]);
    const recipe = demand.getBlueprintDefinitionByTypeID(cycle.blueprintTypeID)?.activities?.manufacturing;
    wanted += Number.isFinite(planned) ? planned : (recipe?.materials?.find(row => row.typeID === typeID)?.quantity || 0) * cycle.runs;
    const shipment = cycle.corporateProcurement;
    if (shipment?.typeID === typeID) inTransit += shipment.remainingUnits || shipment.pending?.quantity || 0;
  }
  // Keep enough of each component for one of the approved recipes before
  // a first copy arrives. Further stock is driven by live jobs.
  const reserve = Math.max(0, ...BLUEPRINTS.map(id => demand.getBlueprintDefinitionByTypeID(id)?.activities?.manufacturing
    ?.materials?.find(row => row.typeID === typeID)?.quantity || 0));
  const current = store.listOwnedItems(target.corporationID, { locationID: target.locationID, flagID: target.flagID, typeID })
    .reduce((units, item) => units + (Number(item.stacksize ?? item.quantity) || 0), 0);
  return Math.max(0, Math.max(reserve, wanted) - current - inTransit);
}

function sendPortion(request) {
  const store = require("../inventory/itemStore");
  const { itemID, typeID, units, ownerID, sourceID, sourceFlag, receiptKey, target, reownContents = false } = request;
  const fingerprint = { itemID, typeID, units, ownerID, sourceID, sourceFlag, ...target };
  const checkpoint = receiptKey ? store.getIdempotentGrantReceipt(receiptKey, { reconcileWriteRefusal: true }) : { success: true };
  if (!checkpoint.success) return checkpoint;
  if (!checkpoint.data) {
    const item = store.findItemById(itemID);
    if (!item || item.ownerID !== ownerID || item.locationID !== sourceID || item.flagID !== sourceFlag ||
        item.typeID !== typeID || itemUnits(item) < units) {
      return { success: false, errorMsg: "INDUSTRY_SUPPLY_SOURCE_CHANGED" };
    }
  }
  return receiptKey
    ? store.transferItemToOwnerLocationIdempotent(itemID, target.corporationID, target.locationID, target.flagID,
        units, { receiptKey, fingerprint, reownContents })
    : store.transferItemToOwnerLocation(itemID, target.corporationID, target.locationID, target.flagID, units, { reownContents });
}

module.exports = { COMPONENTS, officeTarget, componentDeficit, sendPortion, committedStock, countIssueStock, issue,
  isAutonomous, isPlayerCorpAutoSupply, isSupplyManaged, supplyStationID, isSupplyType, returnReplacedShip, playerHullSupply, setPlayerHullSupply, playerHullOffer, issuePlayerHull };
