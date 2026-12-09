"use strict";

const stock = require("./playerBotIndustryStock");
const routeDelayMs = 5_000;

function hasUnsettledShipment(cycle) {
  const order = cycle?.corporateProcurement;
  return Boolean(order?.pending || order?.deposit || order?.remainingUnits > 0);
}

function selectSource(bot, stationID, typeID) {
  const economy = require("./playerBotEconomyRuntime");
  const offers = economy.listSellOffers(typeID, { fresh: true }).filter(row =>
    row.quantity > 0 && row.price > 0 && Number(row.ownerID) !== Number(bot.corporationID));
  if (offers.some(row => row.stationID === stationID)) return stationID;
  const world = require("../../space/worldData");
  const space = require("./playerBotSpaceRuntime");
  const reachable = (id) => {
    const station = world.getStationByID(id);
    const system = station && world.getSolarSystemByID(station.solarSystemID);
    if (!system || Number(system.security ?? system.securityStatus) < 0.45) return false;
    const route = space.previewSystemRoute(bot, station.solarSystemID);
    return route.success && !route.risk?.lowsecSystemIDs?.length && !route.risk?.nullsecSystemIDs?.length;
  };
  const ordered = offers.sort((a, b) =>
    Number(economy.isJitaStation(a.stationID)) - Number(economy.isJitaStation(b.stationID)) || a.price - b.price);
  return [...new Set(ordered.map(row => row.stationID))].find(reachable) || 0;
}

function stationStock(cycle, order, bot, inventory) {
  if (!order.corporateDelivery) return inventory.listHangar(bot, order.sourceStationID, order.typeID);
  const items = require("../inventory/itemStore");
  if (order.internalOfficeID) return items.listContainerItems(cycle.assetOwnerID, order.internalOfficeID, null, [order.typeID])
    .filter(row => Number(row.ownerID) === cycle.assetOwnerID && Number(row.typeID) === order.typeID &&
      [115,116,117,119].includes(Number(row.flagID)));
  return items.listOwnedItems(cycle.assetOwnerID, {
    locationID: order.sourceStationID, flagID: items.ITEM_FLAGS.CORP_DELIVERIES, typeID: order.typeID,
  });
}

function localStock(cycle, order, bot, inventory) {
  return Object.fromEntries(stationStock(cycle, order, bot, inventory).map(item => [item.itemID, inventory.unitsOf(item)]));
}

function observedFill(cycle, bot, inventory, kit) {
  const { sourceStationID, typeID, pending } = cycle.corporateProcurement;
  const order = cycle.corporateProcurement;
  const currentStock = localStock(cycle, order, bot, inventory);
  const bought = Object.values(currentStock).reduce((total, count) => total + count, 0) -
    Object.values(pending.stock).reduce((total, count) => total + count, 0);
  const spent = Number((pending.balance - kit.balance(cycle)).toFixed(2));
  const transactions = kit.transactions(cycle).filter(row => row.transactionID > pending.transactionID &&
    Number(row.stationID) === sourceStationID && Number(row.typeID) === typeID &&
    (Number(row.buyerID) === Number(bot.characterID) ||
      (order.corporateDelivery && Number(row.buyerID) === Number(cycle.assetOwnerID))));
  const units = transactions.reduce((total, row) => total + Number(row.quantity), 0);
  const cost = transactions.reduce((total, row) => total + Number(row.quantity) * Number(row.price), 0);
  const walletConsistent = Math.abs(spent - cost) < 0.02 || (spent !== 0 && transactions.length > 0 && cost > 0);
  return { bought, spent: cost > 0 ? Number(cost.toFixed(2)) : spent, confirmed: bought > 0 && bought <= pending.quantity &&
    units === bought && walletConsistent };
}

async function settleFill(cycle, bot, inventory, kit, liveResult) {
  const order = cycle.corporateProcurement;
  const result = observedFill(cycle, bot, inventory, kit);
  if (!result.confirmed) {
    const unchanged = result.bought === 0 && result.spent === 0;
    const missingTraderRole = unchanged && /Trader role is required/i.test(String(liveResult?.message || ""));
    if (!missingTraderRole && (!liveResult || liveResult.outcomeUnknown || !unchanged)) {
      return kit.block(cycle, "review", `Corporate purchase of ${order.typeID} could not be reconciled with wallet, transaction ledger and delivery. ${liveResult?.message || ""}`);
    }
    order.pending = null;
    order.phase = "return-empty";
    order.failure = liveResult?.message || "The corporate purchase made no fill.";
  } else {
    kit.applyPurchase(cycle, order.typeID, result.bought, result.spent, "material");
    order.remainingUnits = result.bought;
    order.sourceStock = order.pending.stock;
    order.pending = null;
    order.phase = order.sourceStationID === cycle.stationID ? "deliver" : "load";
    kit.record(cycle, `Corporation wallet bought ${result.bought}× ${order.typeID} for ${result.spent.toFixed(2)} ISK at ${order.sourceStationID}.`);
  }
  await kit.save(cycle);
  return { delayMs: routeDelayMs };
}

async function delivered(cycle, order, bot, inventory, kit) {
  const target = stock.officeTarget(bot, cycle.assetOwnerID, cycle.stationID, cycle.hangarDivision);
  if (!target) return kit.block(cycle, "holding", "Corporate purchase is waiting for access to the manufacturing office.");
  if (!order.deposit) {
    const source = order.sourceStationID === cycle.stationID
      ? stationStock(cycle, order, bot, inventory)
      : inventory.listCargo(bot, order.typeID);
    const baseline = order.sourceStationID === cycle.stationID ? order.sourceStock : order.cargoStock;
    const item = source.find(row => inventory.unitsOf(row) > (baseline[row.itemID] || 0));
    if (!item) return kit.block(cycle, "review", "The confirmed corporate purchase could not be found for delivery.");
    const units = Math.min(order.remainingUnits, inventory.unitsOf(item) - (baseline[item.itemID] || 0));
    order.sequence = (order.sequence || 0) + 1;
    order.deposit = { itemID: item.itemID, typeID: order.typeID, units, ownerID: item.ownerID,
      sourceID: item.locationID, sourceFlag: item.flagID, target,
      receiptKey: `playerbot-corp-procurement:${cycle.cycleID}:${order.trip}:${order.sequence}` };
    await kit.save(cycle);
  }
  if (order.deposit.target.locationID !== target.locationID || order.deposit.target.flagID !== target.flagID) {
    return kit.block(cycle, "review", "Corporate delivery destination changed before the shipment was receipted.");
  }
  const receipt = stock.sendPortion(order.deposit);
  if (!receipt.success) return kit.block(cycle, "review", `Corporate delivery could not be reconciled: ${receipt.errorMsg}.`);
  order.remainingUnits -= order.deposit.units;
  kit.record(cycle, `Filed ${order.deposit.units}× ${order.typeID} in the corporation industry hangar.`);
  order.deposit = null;
  if (order.remainingUnits <= 0) {
    cycle.corporateProcurement = null;
    cycle.stage = "acquire-materials";
  }
  await kit.save(cycle);
  return { delayMs: routeDelayMs };
}

async function advance(cycle, bot, kit) {
  const order = cycle.corporateProcurement;
  const inventory = require("./playerBotInventoryRuntime");
  const trade = require("./playerBotTradeRuntime");
  if (!order) return kit.block(cycle, "review", "The corporate purchase stage has no shipment record.");
  if (order.pending) return settleFill(cycle, bot, inventory, kit);
  if (order.phase === "buy") {
    const step = await kit.travel(cycle, bot, order.sourceStationID);
    if (step) return step;
    const stillNeeded = Math.max(0, cycle.materialRequirements[order.typeID] - kit.count(cycle, order.typeID));
    const quote = stillNeeded ? await trade.readQuote(bot.characterName, order.typeID).catch(() => null) : null;
    const ask = quote?.success && quote.bestAsk;
    const afterTravel = Math.max(0, cycle.materialRequirements[order.typeID] - kit.count(cycle, order.typeID));
    const unitVolume = require("../inventory/itemStore").getPackagedVolumeForType(order.typeID);
    const cargoLimit = order.sourceStationID === cycle.stationID || !(unitVolume > 0)
      ? Infinity : Math.floor(inventory.getCargoBayFree(bot) / unitVolume);
    const quantity = ask && ask.price > 0 ? Math.min(afterTravel, ask.quantity, cargoLimit) : 0;
    const selfOffer = quantity > 0 && require("./playerBotEconomyRuntime").listSellOffers(order.typeID, { fresh: true })
      .some(row => row.stationID === order.sourceStationID && row.price <= ask.price &&
        (row.ownerID === cycle.assetOwnerID || row.ownerID === bot.characterID));
    const allowed = quantity > 0 && !selfOffer && kit.checkLot(cycle, order, quantity, ask.price);
    if (!allowed) {
      order.failure = afterTravel > 0 ? `No profitable, affordable shipment of ${order.typeID} is available at ${order.sourceStationID}.` : "";
      order.phase = "return-empty";
      await kit.save(cycle);
      return { delayMs: routeDelayMs };
    }
    order.corporateDelivery = true;
    order.pending = { quantity, quotedCost: quantity * ask.price, balance: kit.balance(cycle), stock: localStock(cycle, order, bot, inventory),
      transactionID: kit.transactions(cycle).reduce((max, row) => Math.max(max, Number(row.transactionID)), 0) };
    await kit.save(cycle);
    const result = await trade.buy(bot.characterName, order.typeID, quantity, ask.price, kit.tradeOptions(cycle));
    return settleFill(cycle, bot, inventory, kit, result);
  }
  if (order.phase === "load") {
    if (order.corporateDelivery) {
      const step = await kit.travel(cycle, bot, order.sourceStationID);
      if (step) return step;
    }
    order.cargoStock ||= Object.fromEntries(inventory.listCargo(bot, order.typeID).map(item => [item.itemID, inventory.unitsOf(item)]));
    await kit.save(cycle);
    const loaded = () => inventory.listCargo(bot, order.typeID)
      .reduce((total, row) => total + Math.max(0, inventory.unitsOf(row) - (order.cargoStock[row.itemID] || 0)), 0);
    for (const item of stationStock(cycle, order, bot, inventory)) {
      const units = Math.min(order.remainingUnits - loaded(), inventory.unitsOf(item) - (order.sourceStock[item.itemID] || 0));
      if (units <= 0) continue;
      if (order.corporateDelivery) {
        const shipID = Number(require("./playerBotSpaceRuntime").getActorSession(bot).shipID);
        const result = stock.sendPortion({
          itemID: item.itemID, typeID: order.typeID, units, ownerID: cycle.assetOwnerID,
          sourceID: item.locationID, sourceFlag: item.flagID,
          target: { corporationID: bot.characterID, locationID: shipID, flagID: inventory.FLAG_CARGO },
          receiptKey: `playerbot-corp-procurement-load:${cycle.cycleID}:${order.trip}:${item.itemID}`,
        });
        if (!result.success) return kit.block(cycle, "review", `Could not load corporate purchase: ${result.errorMsg}.`);
      } else inventory.loadToCargo(bot, item.itemID, units);
    }
    if (order.internalOfficeID) {
      order.remainingUnits = loaded();
      cycle.bought = order.remainingUnits;
      if (!order.remainingUnits) {
        cycle.corporateProcurement = null;
        await kit.save(cycle);
        return { delayMs: routeDelayMs };
      }
    }
    if (loaded() !== order.remainingUnits) return kit.block(cycle, "review", "Could not load exactly the purchased corporation shipment.");
    order.phase = "deliver";
    await kit.save(cycle);
  }
  if (!["deliver", "return-empty"].includes(order.phase)) return kit.block(cycle, "review", "Invalid corporation shipment phase.");
  const home = await kit.travel(cycle, bot, cycle.stationID);
  if (home) return home;
  if (order.phase === "deliver") return delivered(cycle, order, bot, inventory, kit);
  cycle.corporateProcurement = null;
  cycle.stage = "acquire-materials";
  if (order.failure) {
    cycle.corporateRetryAtMs = Date.now() + 300_000;
    return kit.block(cycle, "holding", order.failure);
  }
  await kit.save(cycle);
  return { delayMs: routeDelayMs };
}

module.exports = { selectSource, advance, hasUnsettledShipment };
