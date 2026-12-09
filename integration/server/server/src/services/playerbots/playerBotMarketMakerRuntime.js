"use strict";

// Trade pilots keep real market orders where they work, so the market
// outside Jita has visible bids and asks made by the bots themselves. A
// trader docked at a station outside Jita keeps one standing buy order per
// mineral there, paid from its own wallet into market escrow, and resells
// that stock below the cost of comparable imports. Miners and other pilots
// sell into those bids through the normal market. Nothing is created: every
// order is placed and filled by the EveJS market authority.

const MINERAL_TYPE_IDS = Object.freeze([34, 35, 36, 37, 38, 39, 40]);
const ORDER_DAYS = 14;
const MAX_TRADERS_PER_PASS = 8;
const MAX_ORDERS_PER_TRADER = MINERAL_TYPE_IDS.length;
const MAX_ESCROW_SHARE = 0.25;
const MAX_ORDER_ISK = 25_000_000;
const MIN_ORDER_ISK = 50_000;
const WALLET_RESERVE_ISK = 20_000_000;

function enabled(env = process.env) {
  return String(env.EVEJS_PLAYER_BOTS_MARKET_MAKING ?? "1").trim() !== "0";
}

function roundIsk(value) {
  return Math.round(Number(value) * 100) / 100;
}

// How many units to bid for, given the wallet and what is already in escrow.
function planBid(unitPrice, balance, escrowed) {
  const price = roundIsk(unitPrice);
  if (!(price > 0)) return null;
  const spendable = Math.min(
    MAX_ORDER_ISK,
    Math.max(0, balance - WALLET_RESERVE_ISK),
    Math.max(0, (balance + escrowed) * MAX_ESCROW_SHARE - escrowed),
  );
  if (spendable < MIN_ORDER_ISK) return null;
  const units = Math.floor(spendable / price);
  return units > 0 ? { price, units } : null;
}

function defaultDeps() {
  return {
    playerBots: () => require("./playerBotRuntime"),
    trade: () => require("./playerBotTradeRuntime"),
    economy: () => require("./playerBotEconomyRuntime"),
    inventory: () => require("./playerBotInventoryRuntime"),
    operations: () => require("./playerBotOperationRuntime"),
    space: () => require("./playerBotSpaceRuntime"),
    wallet: () => require("../account/walletState"),
  };
}

let cursor = 0;
let repriceCursor = 0;
const repriceAfter = new Map();
const MAX_REPRICES_PER_PASS = 24;
let repricingTimer = null;

function scheduleRepricing() {
  if (repricingTimer || !enabled()) return;
  const deps = defaultDeps();
  const run = async () => {
    try {
      const summary = await repriceStandingOrders(deps.playerBots().listBots(), deps);
      if (summary.repriced || summary.failures) {
        require("../../utils/logger").info(`[PlayerBots] Regional order maintenance ${JSON.stringify(summary)}`);
      }
    } catch (error) {
      require("../../utils/logger").warn(`[PlayerBots] Regional order maintenance: ${error.message}`);
    } finally {
      repricingTimer = setTimeout(run, 20_000);
      repricingTimer.unref();
    }
  };
  repricingTimer = setTimeout(run, 5_000);
  repricingTimer.unref();
}

async function repriceStandingOrders(bots, deps) {
  const economy = deps.economy();
  const regional = require("./playerBotRegionalMarketRuntime");
  const orderOwners = new Map(bots.map(bot => [Number(bot.characterID), bot]));
  const rows = economy.listStandingOrders();
  const reserved = new Set(deps.operations().listActiveOperations().map(operation => Number(operation.saleRoute?.orderID)).filter(Boolean));
  const summary = { repriced: 0, deferred: 0, skipped: 0, failures: 0 };
  const now = Date.now();
  for (const [id, at] of repriceAfter) if (at <= now) repriceAfter.delete(id);
  let examined = 0;
  while (rows.length && examined < rows.length &&
      summary.repriced + summary.deferred + summary.failures + summary.skipped < MAX_REPRICES_PER_PASS) {
    const row = rows[repriceCursor++ % rows.length];
    examined += 1;
    if (repriceAfter.has(row.order_id) || reserved.has(Number(row.order_id)) ||
        Number(row.solar_system_id) === economy.JITA_SYSTEM_ID) continue;
    const escrow = require("../market/marketEscrowState").getEscrowRecord(row.order_id);
    const bot = orderOwners.get(Number(escrow?.ownerId));
    if (!bot || escrow.pendingFill) continue;
    if (require("./playerBotVillagerEconomyRuntime").enabled() && escrow.isCorp) continue;
    const floor = Number(row.bid) ? 0 : require("./playerBotIndustryCycleRuntime").openOrderPriceFloor(row.order_id);
    const price = Number(row.bid) ? regional.buyPrice(row.type_id, row.station_id)
      : regional.listingPrice(row.type_id, row.station_id, floor, row.owner_id);
    // Old sell orders without a viable price stay in custody. New inventory can
    // sell at the station or move to a funded order when conditions allow.
    if (!price) { summary.skipped += 1; repriceAfter.set(row.order_id, now + 30 * 60_000); continue; }
    if (Math.abs(price - Number(row.price)) / Number(row.price) < 0.01 ||
        (!Number(row.bid) && price > Number(row.price))) {
      repriceAfter.set(row.order_id, now + 30 * 60_000);
      continue;
    }
    await new Promise(resolve => setImmediate(resolve));
    const result = await deps.trade().repriceOwnedOrder(bot, row.order_id, price);
    if (result.success) summary.repriced += 1;
    else if (result.deferred) summary.deferred += 1;
    else {
      summary.failures += 1;
      summary.lastError = String(result.message || "market did not confirm the new price").slice(0, 180);
    }
    repriceAfter.set(row.order_id, now + (result.success ? 30 * 60_000 : 5 * 60_000));
  }
  return summary;
}

// One pass over a few docked traders. Returns counts for the cycle summary.
async function runMarketMakerPass(bots, deps = defaultDeps()) {
  const summary = { traders: 0, buyOrdersPlaced: 0, unitsListed: 0, failures: 0 };
  if (!enabled()) return summary;
  const economy = deps.economy();
  const traders = (bots || []).filter((bot) => bot && bot.specialty === "trade" &&
    !require("./playerBotVillagerEconomyRuntime").isPlayerManaged(bot.corporationID) &&
    bot.status !== "paused" && bot.autonomyPaused !== true);
  if (!traders.length) return summary;
  const start = cursor % traders.length;
  const slice = [...traders.slice(start), ...traders.slice(0, start)].slice(0, MAX_TRADERS_PER_PASS);
  cursor = (start + slice.length) % Math.max(1, traders.length);
  for (const bot of slice) {
    try {
      const operation = deps.operations().getOperation(bot.characterID);
      // Leave pilots alone while they travel or settle another market action.
      if (operation && ["active", "holding"].includes(operation.status) && operation.stage !== "done") continue;
      const session = deps.space().getActorSession(bot);
      const stationID = Number(session && (session.stationID || session.structureID)) || 0;
      if (!stationID || economy.isJitaStation(stationID)) continue;
      summary.traders += 1;
      await listBoughtStock(bot, stationID, deps, summary);
      await keepBids(bot, stationID, deps, summary);
    } catch (error) {
      summary.failures += 1;
      summary.lastError = String(error && error.message || error).slice(0, 180);
    }
  }
  try {
    summary.lootSorting = await require("./playerBotLootSortingRuntime").runLootSortingPass(bots, deps);
  } catch (error) {
    summary.failures += 1;
    summary.lastError = String(error && error.message || error).slice(0, 180);
  }
  return summary;
}

async function keepBids(bot, stationID, deps, summary) {
  const economy = deps.economy();
  const options = require("./playerBotVillagerEconomyRuntime").enabled() ? { corporationID: bot.corporationID } : {};
  const own = economy.listOpenBuyOrders(options.corporationID || bot.characterID);
  if (!own.success) return;
  if (options.corporationID) return keepVillagerBids(bot, stationID, deps, summary, own.orders);
  if (own.orders.length >= MAX_ORDERS_PER_TRADER) return;
  const escrowed = own.orders.reduce((total, order) => total + Number(order.price) * Number(order.vol_remaining), 0);
  const covered = new Set(own.orders.filter((order) => Number(order.station_id) === stationID)
    .map((order) => Number(order.type_id)));
  for (const typeID of MINERAL_TYPE_IDS) {
    if (covered.has(typeID)) continue;
    const reference = require("./playerBotRegionalMarketRuntime").buyPrice(typeID, stationID);
    if (!reference) continue;
    const balance = options.corporationID
      ? require("../corporation/corpWalletState").getCorporationWalletBalance(options.corporationID, 1000)
      : Number(deps.wallet().getCharacterWallet(bot.characterID)?.balance) || 0;
    const plan = planBid(reference, balance, escrowed);
    if (!plan) return;
    const result = await deps.trade().placeBuyOrder(bot.characterName, typeID, plan.units, plan.price, ORDER_DAYS, options);
    if (result.success) {
      summary.buyOrdersPlaced += 1;
      // One new order per trader per pass keeps escrow growth gradual.
      return;
    }
    summary.failures += 1;
    summary.lastError = String(result.message || "").slice(0, 180);
    return;
  }
}

function localWarehouse(corporationID, stationID) {
  const hangars = require("./playerBotCorpHangarRuntime");
  const officeID = hangars.officeLocationID(hangars.officeAt(corporationID, stationID));
  const items = require("../inventory/itemStore");
  return {
    officeID,
    stacks: officeID ? items.listOwnedItems(corporationID, { locationID: officeID }) : [],
    delivered: items.listOwnedItems(corporationID, { locationID: stationID, flagID: 62 }),
  };
}

async function keepVillagerBids(bot, stationID, deps, summary, orders) {
  const corporationID = Number(bot.corporationID);
  const depot = require("./playerBotCorpDepositRuntime").resolveDepot(corporationID);
  if (depot?.stationID !== stationID) return;
  const policy = require("./playerBotVillagerStockPolicy");
  const { reserve, committed, cash } = policy.limits(corporationID);
  const budget = Math.min(MAX_ORDER_ISK, Math.max(0, cash - policy.RESERVE));
  if (budget < MIN_ORDER_ISK || orders.length >= 30) return;
  const warehouse = localWarehouse(corporationID, stationID);
  const stock = [...warehouse.stacks, ...warehouse.delivered];
  for (const [type, target] of Object.entries(reserve)) {
    const typeID = Number(type);
    if (orders.some(order => Number(order.type_id) === typeID)) continue;
    const owned = stock.filter(item => item.typeID === typeID).reduce((sum, item) => sum + Number(item.stacksize || 0), 0);
    const missing = Math.max(0, target + (committed[typeID] || 0) - owned);
    const value = policy.valuation(typeID, corporationID).price;
    const price = value ? require("../market/marketRules").roundOrderPriceToTick(value * 0.8, true) : 0;
    if (!(missing > 0 && price > 0)) continue;
    const quantity = Math.min(missing, Math.floor(budget / (price * 1.08)));
    if (!quantity) continue;
    const result = await deps.trade().placeBuyOrder(bot.characterName, typeID, quantity, price, ORDER_DAYS, { corporationID });
    if (result.success) summary.buyOrdersPlaced += 1;
    else {
      summary.failures += 1;
      summary.lastError = result.message;
    }
    return;
  }
  const refiner = require("../reprocessing/reprocessingRuntime");
  const context = refiner.resolveReprocessingContext(deps.space().getActorSession(bot));
  if (!context.success) return;
  const inventory = deps.inventory();
  for (const item of warehouse.stacks) {
    if (![7, 18, 32].includes(Number(item.categoryID)) || orders.some(order => Number(order.type_id) === item.typeID)) continue;
    const volume = inventory.getUnitVolume(item);
    if (!(volume > 0)) continue;
    const capacity = Math.floor(inventory.getCargoBayFree(bot) / volume);
    const quantity = Math.min(capacity, Math.max(0, 20 - inventory.unitsOf(item)));
    if (!quantity) continue;
    const quote = refiner.buildReprocessingQuoteForItem({ ...item, stacksize: quantity }, context.data);
    if (!(quote?.quantityToProcess > 0)) continue;
    const recoverable = policy.saleDecision({ quote, units: quote.quantityToProcess, price: 0,
      valueOf: typeID => policy.valuation(typeID, corporationID).price }).recover;
    const price = require("../market/marketRules").roundOrderPriceToTick(recoverable / quote.quantityToProcess / 1.08, true);
    const ask = policy.askPrice(item.typeID, stationID, corporationID);
    if (!(price > 0 && ask > 0 && price > ask)) continue;
    const units = Math.min(quote.quantityToProcess, Math.floor(budget / (price * 1.08)));
    if (!units) continue;
    const result = await deps.trade().placeBuyOrder(bot.characterName, item.typeID, units, price, 1, { corporationID });
    if (result.success) summary.buyOrdersPlaced += 1;
    else {
      summary.failures += 1;
      summary.lastError = result.message;
    }
    return;
  }
}

async function listBoughtStock(bot, stationID, deps, summary) {
  const inventory = deps.inventory();
  const corporationID = require("./playerBotVillagerEconomyRuntime").enabled() ? Number(bot.corporationID) : 0;
  if (corporationID) return listVillagerStock(bot, stationID, deps, summary);
  const stock = inventory.listHangar(bot, stationID) || [];
  for (const stack of stock) {
    const typeID = Number(stack.typeID);
    if (!MINERAL_TYPE_IDS.includes(typeID)) continue;
    const price = require("./playerBotRegionalMarketRuntime").listingPrice(typeID, stationID, 0, bot.characterID);
    if (!price) continue;
    const result = await deps.trade().listSellOrder(bot.characterName, stack.itemID, null, price, ORDER_DAYS);
    if (result.success) summary.unitsListed += Number(result.listed || 0) + Number(result.sold || 0);
    else {
      summary.failures += 1;
      summary.lastError = String(result.message || "").slice(0, 180);
    }
  }
}

async function listVillagerStock(bot, stationID, deps, summary) {
  const corporationID = Number(bot.corporationID);
  const { stacks } = localWarehouse(corporationID, stationID);
  if (!stacks.length) return;
  const policy = require("./playerBotVillagerStockPolicy");
  const limits = policy.limits(corporationID);
  const view = deps.economy().listOpenOrdersForOwner(corporationID);
  const already = new Set(view.filter(row => !row.bid && Number(row.station_id) === stationID).map(row => Number(row.type_id)));
  const refiner = require("../reprocessing/reprocessingRuntime");
  const refinery = refiner.resolveReprocessingContext(deps.space().getActorSession(bot));
  const orderedStacks = stacks.slice().sort((left, right) =>
    Number(MINERAL_TYPE_IDS.includes(Number(right.typeID))) - Number(MINERAL_TYPE_IDS.includes(Number(left.typeID))));
  let listedThisPass = 0;
  for (const item of orderedStacks) {
    if (listedThisPass >= 3) break;
    if (![115, 117, 118, 119].includes(item.flagID) || already.has(item.typeID) ||
        item.categoryID === 9 || item.categoryID === 25 || item.categoryID === 65 ||
        item.groupID === 4086 || item.typeID === 56201 || (item.categoryID === 6 && item.singleton)) continue;
    const equipment = [6, 7, 18, 32].includes(item.categoryID);
    const quantity = policy.surplus({ units: item.stacksize, committed: limits.committed[item.typeID],
      reserve: limits.reserve[item.typeID], equipment, cash: limits.cash });
    if (!quantity) continue;
    const price = policy.askPrice(item.typeID, stationID, corporationID);
    if (!price) continue;
    const quote = refinery.success ? refiner.buildReprocessingQuoteForItem({ ...item, stacksize: quantity }, refinery.data) : null;
    if (quote?.quantityToProcess > 0 && !policy.saleDecision({ quote, units: quantity, price,
      valueOf: typeID => policy.valuation(typeID, corporationID).price }).sell) continue;
    const result = await deps.trade().listSellOrder(bot.characterName, item.itemID, quantity, price, 1,
      { corporationID, hangarDivision: item.flagID - 114 });
    if (result.success) {
      summary.unitsListed += Number(result.listed || 0) + Number(result.sold || 0);
      already.add(item.typeID);
      listedThisPass += 1;
    } else {
      summary.failures += 1;
      summary.lastError = result.message;
    }
  }
}

module.exports = {
  MINERAL_TYPE_IDS,
  scheduleRepricing,
  enabled,
  planBid,
  runMarketMakerPass,
  _testing: { resetCursor: () => { cursor = 0; } },
};
