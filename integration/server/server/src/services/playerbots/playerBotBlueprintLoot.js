"use strict";

const { BLUEPRINTS } = require("../../space/npc/npcIndustryLoot");
const stock = require("./playerBotIndustryStock");

function findDepot(corporationID, localStationID) {
  const world = require("../../space/worldData");
  const economy = require("./playerBotEconomyRuntime");
  const hangars = require("./playerBotCorpHangarRuntime");
  const industry = require("../industry/industryStaticData");
  const hq = require("./playerBotCorpCommands").getHeadquarters(corporationID);
  for (const id of new Set([Number(hq?.stationID || hq?.locationID), Number(localStationID)])) {
    if (id > 0 && world.getStationByID(id) && !economy.isJitaStation(id) &&
        industry.getFacilityPayloadByID(id)?.activities?.[require("../industry/industryConstants").INDUSTRY_ACTIVITY.MANUFACTURING] &&
        hangars.officeAt(corporationID, id)) return id;
  }
  return 0;
}

async function deposit(operation, bot, kit) {
  const ids = new Set(operation.pveLootBlueprintIDs || []);
  const hasComponents = stock.COMPONENTS.some(id => operation.pveLootCargo?.[id] > 0);
  if ((!ids.size && !hasComponents && !operation.pendingIndustryLoot) || operation.blueprintDepotVisited) return null;
  const character = require("../character/characterState").getCharacterRecord(bot.characterID) || {};
  const currentCorporationID = Number(character.corporationID || bot.corporationID);
  const corporationID = Number(operation.corporationID || currentCorporationID);
  if (corporationID > 0 && currentCorporationID === corporationID) {
    const stationID = operation.blueprintDepotStationID || findDepot(corporationID, Number(character.stationID));
    if (stationID) {
      operation.blueprintDepotStationID = stationID;
      const step = await kit.travelToStation(operation, bot, stationID);
      if (step) return step;
      const session = kit.space.getActorSession(bot);
      const hangars = require("./playerBotCorpHangarRuntime");
      const flagID = require("../industry/industryConstants").ITEM_FLAG_CORP_HANGAR_1 + hangars.DIVISIONS.industry - 1;
      const locationID = hangars.officeLocationID(hangars.officeAt(corporationID, stationID));
      const { canTakeFromCorporationHangarDivision } = require("../industry/industryAccess");
      if (locationID && canTakeFromCorporationHangarDivision(session, corporationID, stationID, flagID)) {
        const store = require("../inventory/itemStore");
        for (const item of kit.inventory.listCargo(bot)) {
          if (!ids.has(Number(item.itemID)) || !BLUEPRINTS.includes(Number(item.typeID)) ||
              Number(item.singleton) !== 2) continue;
          const result = store.transferItemToOwnerLocationIdempotent(Number(item.itemID), corporationID,
            locationID, flagID, null, {
              receiptKey: `playerbot-blueprint-loot:${operation.operationID}:${item.itemID}`,
              fingerprint: { itemID: Number(item.itemID), corporationID, locationID, flagID },
            });
          if (result.success) {
            ids.delete(Number(item.itemID));
            kit.record(operation, `Deposited BPC ${item.itemID} into corporation Industry at ${stationID}.`);
          }
        }
      }
      if (hasComponents || operation.pendingIndustryLoot) {
        const target = stock.officeTarget(bot, corporationID, stationID, hangars.DIVISIONS.industry);
        if (target) {
          const error = depositComponents(operation, bot, stationID, target, kit);
          if (error) return kit.block(operation, "review", error);
        }
      }
    }
  }
  if (operation.pendingIndustryLoot) return kit.block(operation, "review", "The pending industry loot transfer needs a verified destination.");
  operation.blueprintDepotVisited = true;
  operation.pveLootBlueprintIDs = [...ids];
  kit.save(operation);
  return null;
}

function depositComponents(operation, bot, stationID, target, kit) {
  const settle = () => {
    const pending = operation.pendingIndustryLoot;
    if (pending.target.locationID !== target.locationID || pending.target.corporationID !== target.corporationID) {
      return "The industry loot destination changed before the transfer could be confirmed.";
    }
    const result = stock.sendPortion(pending);
    if (!result.success) return `Could not reconcile industry loot ${pending.typeID}: ${result.errorMsg}.`;
    const cargo = operation.pveLootCargo;
    cargo[pending.typeID] = Math.max(0, cargo[pending.typeID] - pending.units);
    operation.pendingIndustryLoot = null;
    kit.record(operation, `Deposited ${pending.units}× ${pending.typeID} from rat loot into corporation Industry at ${stationID}.`);
    kit.save(operation);
    return null;
  };
  if (operation.pendingIndustryLoot) {
    const error = settle();
    if (error) return error;
  }
  for (const item of kit.inventory.listCargo(bot)) {
    const typeID = Number(item.typeID);
    if (!stock.COMPONENTS.includes(typeID) || !operation.pveLootCargo?.[typeID]) continue;
    const units = Math.min(operation.pveLootCargo[typeID], kit.inventory.unitsOf(item), stock.componentDeficit(target, stationID, typeID));
    if (units <= 0) continue;
    const sequence = (Number(operation.industryLootSequence) || 0) + 1;
    operation.industryLootSequence = sequence;
    operation.pendingIndustryLoot = { itemID: Number(item.itemID), typeID, units, ownerID: bot.characterID,
      sourceID: item.locationID, sourceFlag: item.flagID, target, receiptKey: `playerbot-industry-loot:${operation.operationID}:${sequence}` };
    kit.save(operation);
    const error = settle();
    if (error) return error;
  }
  return null;
}

function unloadUndelivered(operation, bot, kit) {
  if (!operation.pveLootBlueprintIDs?.length) return;
  operation.pveLootBlueprintIDs = operation.pveLootBlueprintIDs.filter(itemID => {
    const result = kit.inventory.unloadCargo(bot, null, 1, itemID);
    return !Object.values(result.unloaded || {}).some(units => units > 0);
  });
}

module.exports = { deposit, unloadUndelivered };
