"use strict";

// Supply from resource bots to industry bots. A miner docked at a market
// station looks for industry cycles there waiting on materials it holds and
// offers them in a private item-exchange contract assigned to that industry
// bot, priced just under the local ask (or a reference price when the market
// has run dry). The industry bot accepts it with its own ISK through the
// regular contract authority, so items and ISK move with normal settlement.


const CONTRACT_TYPE_ITEM_EXCHANGE = 1;
const SUPPLY_DISCOUNT = 0.95;
const NO_ASK_MARKUP_OVER_BID = 1.1;

function getInventory() {
  return require("./playerBotInventoryRuntime");
}

function resolveBotByID(characterID) {
  const playerBots = require("./playerBotRuntime");
  if (typeof playerBots.getBotByCharacterID === "function") return playerBots.getBotByCharacterID(characterID);
  return playerBots.listBots().find((bot) => Number(bot.characterID) === Number(characterID)) || null;
}

// Materials each waiting cycle at the station still lacks.
function listMaterialDemand(stationID) {
  const cycleRuntime = require("./playerBotIndustryCycleRuntime");
  const rawCycles = typeof cycleRuntime.listActiveCycleRecords === "function" ? cycleRuntime.listActiveCycleRecords() : cycleRuntime.listActiveCycles();
  const cycles = rawCycles
    .filter((cycle) => Number(cycle.stationID) === Number(stationID) && cycle.stage === "acquire-materials")
    .map((cycle) => JSON.parse(JSON.stringify(cycle)));
  const demand = [];
  for (const cycle of cycles) {
    const buyer = resolveBotByID(cycle.characterID);
    if (!buyer) continue;
    const context = require("./playerBotIndustryRuntime").getManufacturingContext(buyer, cycle.blueprintItemID, cycle.runs);
    const quote = context.quoteResult && context.quoteResult.quote;
    if (!quote || !Array.isArray(quote.materials)) continue;
    const available = quote.availableMaterials || {};
    for (const material of quote.materials) {
      const deficit = Math.max(0, Number(material.quantity) - (Number(available[material.typeID]) || 0));
      if (deficit > 0) demand.push({ cycle, buyer, typeID: Number(material.typeID), deficit });
    }
  }
  return demand;
}

async function referenceUnitPrice(seller, typeID) {
  const quote = await require("./playerBotTradeRuntime").readQuote(seller.characterName, typeID);
  if (quote.success && quote.bestAsk) return Math.round(quote.bestAsk.price * SUPPLY_DISCOUNT * 100) / 100;
  if (quote.success && quote.bestBid) return Math.round(quote.bestBid.price * NO_ASK_MARKUP_OVER_BID * 100) / 100;
  const type = require("../inventory/itemTypeRegistry").resolveItemByTypeID(typeID);
  return Math.max(0.01, Math.round((Number(type && type.basePrice) || 1) * 100) / 100);
}

function findCreatedContractID(result) {
  return Number(result && (result.contractIDs?.[0] ?? result.data?.contractID ?? result.contractID)) || 0;
}

// Offer the seller's matching stock to waiting industry bots. Returns totals.
async function supplyIndustryBots(seller, stationID) {
  const summary = { contracts: 0, units: 0, proceeds: 0, notes: [] };
  const inventory = getInventory();
  const contracts = require("../contracts/contractRuntimeState");
  const space = require("./playerBotSpaceRuntime");
  for (const need of listMaterialDemand(stationID)) {
    if (Number(need.buyer.characterID) === Number(seller.characterID)) continue;
    const stack = inventory.listHangar(seller, stationID, need.typeID)
      .sort((left, right) => inventory.unitsOf(right) - inventory.unitsOf(left))[0];
    if (!stack) continue;
    const unitPrice = await referenceUnitPrice(seller, need.typeID);
    const cycles = require("./playerBotIndustryCycleRuntime");
    const reservation = cycles.beginSupplyPurchase(need.buyer.characterID, need.cycle.cycleID, stationID, need.typeID,
      Math.min(inventory.unitsOf(stack), need.deficit), unitPrice, seller.characterID);
    if (!reservation.success) continue;
    const { units, price, token } = reservation;
    let balanceBefore = 0;
    let contractID = null;
    let confirmed = false;
    try {
      balanceBefore = Number(require("../account/walletState").getCharacterWallet(seller.characterID)?.balance) || 0;
      const created = await contracts.createContract({
        contractType: CONTRACT_TYPE_ITEM_EXCHANGE,
        isPrivate: true,
        assignedToID: Number(need.buyer.characterID),
        minutesExpire: 60,
        startStationID: Number(stationID),
        price,
        title: `Material supply ${need.typeID} for ${need.cycle.cycleID}`.slice(0, 200),
        itemList: [[Number(stack.itemID), units]],
      }, space.getActorSession(seller));
      if (!created || created.success !== true || created.rejected === true) throw new Error(created && created.errorMsg || "CONTRACT_CREATE_FAILED");
      contractID = findCreatedContractID(created);
      if (!contractID) throw new Error("CONTRACT_ID_NOT_FOUND");
      const accepted = await contracts.acceptContract(contractID, space.getActorSession(need.buyer), false);
      confirmed = Boolean(accepted && Number(accepted.status) === 4 && Number(accepted.acceptorID) === Number(need.buyer.characterID));
      if (!confirmed) throw new Error("CONTRACT_ACCEPTANCE_UNCONFIRMED");
    } catch (error) {
      summary.notes.push(`${need.typeID}→${need.buyer.characterName}: ${String(error && error.message || error).slice(0, 120)}`);
    }
    const settled = cycles.finishSupplyPurchase(need.buyer.characterID, token, { confirmed, contractID, sellerName: seller.characterName });
    if (!settled.success) continue;
    const received = Math.max(0, (Number(require("../account/walletState").getCharacterWallet(seller.characterID)?.balance) || 0) - balanceBefore);
    summary.contracts += 1;
    summary.units += settled.units;
    summary.proceeds = Math.round((summary.proceeds + received) * 100) / 100;
    require("../../utils/logger").info(`[PlayerBots] Supply contract ${contractID}: ${seller.characterID} -> ${need.buyer.characterID} ${settled.units}x${need.typeID} for ${settled.spent.toFixed(2)} ISK.`);
  }
  return summary;
}


const GENERIC_CHARGE_NAMES = [
  "Scourge Rocket", "Scourge Light Missile", "Scourge Heavy Missile",
  "Scourge Heavy Assault Missile", "Scourge Cruise Missile", "Scourge Torpedo",
  ...["Lead Charge", "Standard", "Titanium Sabot"].flatMap((name) =>
    ["S", "M", "L", "XL"].map((size) => name + " " + size)),
];
const genericChargeByModule = new Map();
const compatibleChargesByModule = new Map();
const FREQUENCY_CRYSTAL_GROUP_ID = 86;
const DEFAULT_CHEAPEST_AMMO_TYPES = 3;

function findGenericCharge(moduleTypeID, fitting) {
  if (!genericChargeByModule.has(moduleTypeID)) {
    const registry = require("../inventory/itemTypeRegistry");
    const typeID = GENERIC_CHARGE_NAMES.map((name) => registry.listExactItemMatchesByName(name)[0])
      .find((entry) => entry && fitting.isChargeCompatibleWithModule(moduleTypeID, entry.typeID))?.typeID;
    genericChargeByModule.set(moduleTypeID, Number(typeID) || 0);
  }
  return genericChargeByModule.get(moduleTypeID);
}

function listCompatiblePublishedCharges(moduleTypeID, fitting, registry) {
  const all = typeof registry.listItemTypes === "function"
    ? registry.listItemTypes()
    : (typeof registry.getAllItemTypes === "function" ? registry.getAllItemTypes() : []);
  const out = [];
  for (const item of all) {
    if (!item || Number(item.categoryID) !== 8 || item.published === false) continue;
    const typeID = Number(item.typeID);
    if (!(typeID > 0)) continue;
    try {
      if (fitting.isChargeCompatibleWithModule(moduleTypeID, typeID)) out.push(item);
    } catch (_) {}
  }
  return out;
}

function compatibleWeaponCharges(moduleTypeID) {
  if (!compatibleChargesByModule.has(moduleTypeID)) {
    compatibleChargesByModule.set(moduleTypeID, listCompatiblePublishedCharges(moduleTypeID,
      require("../fitting/liveFittingState"), require("../inventory/itemTypeRegistry")));
  }
  return compatibleChargesByModule.get(moduleTypeID);
}

// Decision 1: pick up to `maxTypes` cheapest compatible market charges for a
// non-laser weapon so combat bots buy inexpensive compatible ammo varieties
// and randomly use them in combat. Laser frequency crystals stay coordinated
// with upstream range-based crystal switching.
function selectCheapestCompatibleCharges(weaponTypeID, stationID, {
  maxTypes = DEFAULT_CHEAPEST_AMMO_TYPES,
  economy = null,
  fitting = null,
  registry = null,
  excludeOwnerID = 0,
  includeCrystals = false,
} = {}) {
  const fit = fitting || require("../fitting/liveFittingState");
  const reg = registry || require("../inventory/itemTypeRegistry");
  const eco = economy || require("./playerBotEconomyRuntime");
  const compatible = fitting || registry ? listCompatiblePublishedCharges(weaponTypeID, fit, reg)
    : compatibleWeaponCharges(weaponTypeID);
  if (!compatible.length) return [];
  const scored = [];
  const station = Number(stationID) || 0;
  const exclude = Number(excludeOwnerID) || 0;
  for (const item of compatible) {
    if (!includeCrystals && Number(item.groupID) === FREQUENCY_CRYSTAL_GROUP_ID) continue;
    const typeID = Number(item.typeID);
    let offers = [];
    try {
      offers = typeof eco.listSellOffers === "function" ? eco.listSellOffers(typeID) || [] : [];
    } catch (_) { offers = []; }
    const filtered = offers.filter((offer) =>
      Number(offer && offer.price) > 0 &&
      Number(offer && offer.quantity) > 0 &&
      (!exclude || Number(offer.ownerID) !== exclude),
    );
    if (!filtered.length) continue;
    const localOffers = station > 0
      ? filtered.filter((offer) => Number(offer.stationID) === station)
      : [];
    const pool = localOffers.length ? localOffers : filtered;
    const bestPrice = Math.min(...pool.map((offer) => Number(offer.price)));
    if (Number.isFinite(bestPrice) && bestPrice > 0) {
      scored.push({ typeID, price: bestPrice, local: localOffers.length > 0 });
    }
  }
  scored.sort((a, b) => Number(b.local) - Number(a.local) || a.price - b.price || a.typeID - b.typeID);
  return scored.slice(0, Math.max(1, Math.trunc(Number(maxTypes) || DEFAULT_CHEAPEST_AMMO_TYPES))).map((entry) => entry.typeID);
}

function readPveAmmo(bot, fit) {
  if (!fit.groups.weapons.length) return [];
  const fitting = require("../fitting/liveFittingState");
  const inventory = getInventory();
  const loadedByFlag = new Map(fitting.getLoadedChargeItems(bot.characterID, fit.shipID)
    .map((item) => [Number(item.flagID), item]));
  const cargo = inventory.listCargo(bot).filter((item) => Number(item.flagID) === inventory.FLAG_CARGO);
  return fit.groups.weapons.map(({ module }) => {
    const loaded = loadedByFlag.get(Number(module.flagID));
    const compatible = (typeID) => fitting.isChargeCompatibleWithModule(module.typeID, typeID);
    const generic = findGenericCharge(module.typeID, fitting);
    const loadedTypeID = loaded && inventory.unitsOf(loaded) > 0 && compatible(loaded.typeID) ? Number(loaded.typeID) : 0;
    const typeID = loadedTypeID || (cargo.some((item) => Number(item.typeID) === generic)
      ? generic : Number(cargo.find((item) => inventory.unitsOf(item) > 0 && compatible(item.typeID))?.typeID) ||
        generic || compatibleWeaponCharges(module.typeID)[0]?.typeID || 0);
    const stacks = typeID > 0 ? cargo.filter((item) => Number(item.typeID) === typeID) : [];
    const loadedQuantity = loadedTypeID > 0 ? inventory.unitsOf(loaded) : 0;
    return { module, typeID, loadedQuantity, stacks, magazine: typeID > 0
      ? fitting.getModuleChargeCapacity(module.typeID, typeID) : 0 };
  });
}

function planPveAmmo(weapons) {
  const groups = new Map();
  for (const weapon of weapons) {
    if (!(weapon.typeID > 0 && weapon.magazine > 0)) continue;
    const key = `${weapon.module.typeID}:${weapon.typeID}`;
    const plan = groups.get(key) || { typeID: weapon.typeID, target: 0, minimum: 0, weapons: [] };
    const chamber = Math.max(0, weapon.magazine - weapon.loadedQuantity);
    plan.target += 2 * weapon.magazine + chamber;
    plan.minimum += chamber + weapon.magazine;
    plan.weapons.push(weapon);
    groups.set(key, plan);
  }
  return [...groups.values()];
}

async function supplyPveAmmo(bot, session, fit, { inventory = getInventory(),
  trade = require("./playerBotTradeRuntime"), readAmmo = readPveAmmo,
  dogma = null, compatibleCharges = compatibleWeaponCharges,
  stock = require("./playerBotVillagerEconomyRuntime").enabled() ? require("./playerBotIndustryStock") : null } = {}) {
  if (!fit || !fit.groups.weapons.length) return { success: true, spent: 0 };
  const stationID = Number(session.stationID || session.stationid || session.structureID || session.structureid);
  if (Number(session.shipID) !== fit.shipID || !stationID) return { success: false, spent: 0, message: "Dock the active combat ship before supplying ammunition." };
  const weapons = readAmmo(bot, fit);
  const corporateSupply = stock?.isSupplyManaged ? stock.isSupplyManaged(bot.corporationID) : stock?.isAutonomous(bot.corporationID);
  let spent = 0;
  if (weapons.some((entry) => !(entry.magazine > 0))) {
    return { success: false, spent, message: "No supported generic ammunition for a fitted weapon." };
  }
  dogma ||= new (require("../dogma/dogmaService"))();
  const cargoStacks = (typeID) => inventory.listCargo(bot, typeID)
    .filter((stack) => Number(stack.flagID) === inventory.FLAG_CARGO);
  const reservedCargo = new Map();
  const cargoCount = (typeID) => Math.max(0,
    cargoStacks(typeID).reduce((sum, stack) => sum + inventory.unitsOf(stack), 0) - (reservedCargo.get(typeID) || 0));
  const demand = require("./playerBotProductionDemand");
  for (const plan of planPveAmmo(weapons)) {
    let { typeID, target, minimum, weapons: modules } = plan;
    const weaponTypeID = modules[0].module.typeID;
    const fitting = weaponTypeID ? require("../fitting/liveFittingState") : null;
    const alternatives = weaponTypeID ? compatibleCharges(weaponTypeID) : [];
    const options = [plan, ...alternatives.filter((item) => Number(item.typeID) !== typeID).map((item) => {
      const alternativeID = Number(item.typeID);
      const magazine = fitting.getModuleChargeCapacity(weaponTypeID, alternativeID);
      const chamber = modules.filter((weapon) => weapon.loadedQuantity <= 0).length * magazine;
      const reserve = modules.length * magazine;
      return { typeID: alternativeID, target: 2 * reserve + chamber, minimum: reserve + chamber,
        weapons: modules.map((weapon) => ({ ...weapon, magazine })) };
    })].filter((option) => option.minimum > 0);
    const ownedCount = (id) => inventory.listHangar(bot, stationID, id)
      .reduce((sum, item) => sum + inventory.unitsOf(item), 0);
    const atOffice = (station, id) => corporateSupply ? Number(stock.countIssueStock(bot, station, id)) || 0 : 0;
    const freeFor = (id) => {
      const volume = inventory.getUnitVolume({ typeID: id });
      return volume > 0 ? Math.floor(inventory.getCargoBayFree(bot) / volume) : 0;
    };
    const locallyReady = options.find((option) => {
      const id = option.typeID;
      return cargoCount(id) + Math.min(freeFor(id), ownedCount(id) + atOffice(stationID, id)) >= option.minimum;
    });
    const supplyStation = corporateSupply && stock.supplyStationID(bot.corporationID);
    if (!locallyReady && supplyStation && supplyStation !== stationID) {
      const remote = options.find((option) => atOffice(supplyStation, option.typeID) >= option.minimum - cargoCount(option.typeID) &&
        freeFor(option.typeID) >= option.minimum - cargoCount(option.typeID));
      if (remote) {
        return { success: false, spent, stationID, missing: { corporate: true, preferredStationID: supplyStation,
          typeID: remote.typeID, quantity: remote.minimum - cargoCount(remote.typeID) },
        message: "Compatible combat ammunition is available at the corporation supply office." };
      }
    }
    if (locallyReady) ({ typeID, target, minimum, weapons: modules } = locallyReady);
    if (!locallyReady && !corporateSupply && weaponTypeID) {
      const [marketType] = selectCheapestCompatibleCharges(weaponTypeID, stationID,
        { excludeOwnerID: bot.characterID, includeCrystals: true });
      const marketPlan = options.find((option) => option.typeID === marketType);
      if (marketPlan) ({ typeID, target, minimum, weapons: modules } = marketPlan);
    }
    const loadOwned = () => {
      for (const item of inventory.listHangar(bot, stationID, typeID)) {
        const quantity = Math.min(inventory.unitsOf(item), target - cargoCount(typeID), freeFor(typeID));
        if (quantity <= 0) break;
        inventory.loadToCargo(bot, item.itemID, quantity);
      }
    };
    loadOwned();
    const needed = Math.min(target - cargoCount(typeID), freeFor(typeID));
    let localMarketStock = false;
    let preferredStationID = 0;
    if (needed > 0) {
      if (corporateSupply) {
        stock.issue(bot, stationID, typeID, needed);
        loadOwned();
      } else if (cargoCount(typeID) < minimum || !locallyReady) {
        demand.recordReplenishment(bot.characterID, stationID, typeID, needed);
        // The existing trade entry point owns custody, actual spend and Jita sourcing.
        const quote = await trade.readQuote(bot.characterName, typeID);
        if (Number(session.shipID) !== fit.shipID || Number(session.stationID || session.stationid || session.structureID || session.structureid) !== stationID) {
          return { success: false, spent, message: "The pilot changed ship or station during ammunition provisioning." };
        }
        if (quote.success && quote.bestAsk?.quantity > 0 && quote.bestAsk.price > 0) {
          const purchase = await trade.buy(bot.characterName, typeID,
            Math.min(needed, quote.bestAsk.quantity), quote.bestAsk.price);
          if (purchase.outcomeUnknown) return { success: false, spent, review: true, message: purchase.message };
          localMarketStock = !purchase.sourceAvailable;
          preferredStationID = Number(purchase.sourceStationID) || 0;
          spent += Number(purchase.spent) || 0;
          loadOwned();
        }
      }
    }
    const shortfall = minimum - cargoCount(typeID);
    if (shortfall > 0) {
      if (corporateSupply) demand.recordReplenishment(bot.characterID, stationID, typeID, shortfall);
      const missing = !localMarketStock && freeFor(typeID) >= shortfall
        ? { typeID, quantity: shortfall, preferredStationID, ...(corporateSupply ? { corporate: true } : {}) } : null;
      return { success: false, spent, stationID, missing, message: "Waiting for compatible ammunition " + typeID + " and one reload in cargo." };
    }
    const loading = modules.filter((weapon) => weapon.loadedQuantity < weapon.magazine &&
      (weapon.loadedQuantity <= 0 || typeID === plan.typeID));
    if (loading.length) {
      try {
        dogma.Handle_LoadAmmo([fit.shipID, loading.map(({ module }) => module.itemID),
          cargoStacks(typeID).map((stack) => stack.itemID), fit.shipID], session);
      } catch (error) {
        return { success: false, spent, message: "Dogma refused docked ammunition loading: " + String(error.message || error) };
      }
    }
    reservedCargo.set(typeID, (reservedCargo.get(typeID) || 0) + modules.reduce((sum, weapon) => sum + weapon.magazine, 0));
    for (const id of new Set([plan.typeID, typeID])) demand.clearReplenishment(bot.characterID, id);
  }
  if (readAmmo(bot, fit).some((entry) => !(entry.loadedQuantity > 0))) {
    return { success: false, spent, message: "Dogma has not confirmed the loaded combat ammunition." };
  }
  return { success: true, spent };
}

function reloadPveWeapon(dogma, session, weapon, attempt, now) {
  const { module, typeID, stacks, magazine } = weapon;
  if (!typeID || !stacks.length || !magazine || weapon.loadedQuantity > 0) return { status: "unavailable" };
  // The queue dates reloads by simulation time. Wait for its own deadline and
  // give the queue a grace period before finishing a stalled transfer in place.
  if (attempt?.chargeTypeID === typeID && now < attempt.retryAt) return { status: "waiting", attempt };
  const pending = dogma._getPendingModuleReload(module.itemID);
  if (pending && (pending.action !== "load" || pending.chargeTypeID !== typeID)) return { status: "waiting", attempt };
  if (!attempt || attempt.chargeTypeID !== typeID) {
    const result = pending ? { success: true, data: { reloadState: pending } }
      : dogma.queueAutomaticModuleReload(session, module, { chargeTypeID: typeID });
    if (result.success) {
      const retryAt = Math.max(now, Number(result.data?.reloadState?.completeAtMs) || now) + 2_000;
      return { status: "waiting", attempt: { chargeTypeID: typeID, retryAt } };
    }
    if (result.errorMsg !== "NO_RELOAD_TIME") {
      return { status: "waiting", attempt: { chargeTypeID: typeID, retryAt: now + 5_000 } };
    }
  }
  if (pending && Number(pending.completeAtMs) + 2_000 > now) {
    return { status: "waiting", attempt: { chargeTypeID: typeID, retryAt: Number(pending.completeAtMs) + 2_000 } };
  }
  const shipID = Number(module.locationID);
  if (Number(session.shipID) !== shipID) return { status: "unavailable" };
  // Complete through Dogma's validated transfer. It rechecks the owned cargo
  // stacks and the module, and moves existing units in one synchronous call.
  const result = dogma._completePendingModuleReload({
    session, action: "load", moduleID: module.itemID, moduleFlagID: module.flagID,
    shipID, ammoLocationID: shipID, charID: module.ownerID,
    inventoryOwnerID: module.ownerID, sourceOwnerID: module.ownerID,
    sourceFlagID: stacks[0].flagID, sourceItemIDs: stacks.map((stack) => stack.itemID),
    chargeTypeID: typeID, targetQuantity: magazine, clientAnnounced: false,
  }, now);
  return result.success ? { status: "loaded" }
    : { status: "waiting", attempt: { chargeTypeID: typeID, retryAt: now + 5_000 } };
}
module.exports = {
  readPveAmmo, supplyPveAmmo, reloadPveWeapon, selectCheapestCompatibleCharges, compatibleWeaponCharges,
  listMaterialDemand,
  supplyIndustryBots,
};
