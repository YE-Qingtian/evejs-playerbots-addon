"use strict";

// Trade runs: what a market importer does. A trader flying a hauler buys the
// modules, drones and charges bot pilots fit to their ships, and the minerals
// and fuel blocks builders and caretakers need, at the Jita seed market or at
// another empire hub that undercuts it, hauls them to its own trade hub and
// lists them there, so pilots
// upgrading at that hub find stock without flying to Jita. Bots never list in
// Jita, and a Jita purchase is refused while the item is sold anywhere else
// in the region (playerBotTradeRuntime.buy), so those items are skipped.
//
// Stages: to-source -> buy -> load -> to-market -> list -> done.
// A trader in a Freighter or Jump Freighter takes an escort fleet along
// (playerBotFleetCommandRuntime.js).

const FITS_TO_STOCK = 10; // the hub holds enough of each item for ten fits
const RESTOCK_SHARE = 0.5; // restock once the hub is below half of that
const MAX_TYPES_PER_RUN = 15;
const SPEND_SHARE = 0.25; // of the trader's wallet per run
const MAX_SPEND_ISK = 2_000_000_000;
const MIN_SPEND_ISK = 1_000_000;
const MARKUP = 1.15; // listed at the seed price plus 15%
const MAX_PRICE_OVER_PLAN = 1.5; // skip an item whose price jumped since planning
const ARBITRAGE_PRICE_SLIPPAGE = 1.15; // tighter slippage guard for arbitrage buys
const MAX_TRADE_QUANTITY = 1_000_000_000; // per-call sanity cap in playerBotTradeRuntime
const MIN_ARBITRAGE_PROFIT_ISK = 100_000;
const MIN_ARBITRAGE_MARGIN = 0.05;
const ARBITRAGE_MAX_HOPS = 20;
const CARGO_SAFETY_SHARE = 0.95;
const STEP_DELAY_MS = 2_000;
const LISTING_DAYS = 90;

function positive(value) {
  const number = Math.trunc(Number(value));
  return Number.isSafeInteger(number) && number > 0 ? number : 0;
}

function lazy(path) {
  let cached;
  return () => (cached ||= require(path));
}

const deps = {
  economy: lazy("./playerBotEconomyRuntime"),
  operations: lazy("./playerBotOperationRuntime"),
  trade: lazy("./playerBotTradeRuntime"),
  inventory: lazy("./playerBotInventoryRuntime"),
  itemStore: lazy("../inventory/itemStore"),
  hangars: lazy("./playerBotCorpHangarRuntime"),
  villager: lazy("./playerBotVillagerEconomyRuntime"),
  regional: lazy("./playerBotRegionalMarketRuntime"),
  home: lazy("./playerBotHomeBaseRuntime"),
  space: lazy("./playerBotSpaceRuntime"),
  worldData: lazy("../../space/worldData"),
  types: lazy("../inventory/itemTypeRegistry"),
  wallet: lazy("../account/walletState"),
};

function round(value) {
  return Math.round(Number(value) * 100) / 100;
}

function balanceOf(bot) {
  try {
    return Number(deps.wallet().getCharacterWallet(bot.characterID)?.balance) || 0;
  } catch {
    return 0;
  }
}

// Staples every hub should hold besides fittings: minerals for builders and
// fuel blocks for structure caretakers. [typeID, units to hold]
const STAPLES = Object.freeze([
  [34, 500_000], [35, 150_000], [36, 40_000], [37, 10_000], [38, 2_500], [39, 1_000], [40, 250], // minerals
  [4051, 2_000], [4246, 2_000], [4247, 2_000], [4312, 2_000], // fuel blocks
]);

// The wanted stock: ladder fittings for ten fits each, then the staples.
function demand() {
  const fittings = deps.operations().listShipLadderItemDemand()
    .map(({ typeID, perFit }) => ({ typeID: positive(typeID), target: Math.max(1, Number(perFit) || 1) * FITS_TO_STOCK }));
  // A market shock (playerBotStoryRuntime): traders stock up on a scarce
  // staple and hold off a glutted one.
  let factor = () => 1;
  try { const story = require("./playerBotStoryRuntime"); factor = (typeID) => story.demandFactor(typeID); } catch (_) { /* no story */ }
  return [...fittings, ...STAPLES.map(([typeID, target]) => ({ typeID, target: Math.round(target * factor(typeID)) }))];
}

function canAccessStation(bot, stationID, { allowLowsec = false } = {}) {
  const id = positive(stationID);
  if (!id) return false;
  try {
    const worldData = deps.worldData();
    if (!worldData || typeof worldData.getStationByID !== "function") return true;
    const station = worldData.getStationByID(id);
    if (station) {
      if (!allowLowsec && typeof worldData.getSolarSystemByID === "function") {
        const sys = worldData.getSolarSystemByID(positive(station.solarSystemID));
        if (sys && Number(sys.security) < 0.45) return false;
      }
      return true;
    }
    if (typeof worldData.getStructureByID !== "function") return false;
    const structure = worldData.getStructureByID(id);
    if (!structure) return false;
    if (!allowLowsec && typeof worldData.getSolarSystemByID === "function") {
      const sys = worldData.getSolarSystemByID(positive(structure.solarSystemID));
      if (sys && Number(sys.security) < 0.45) return false;
    }
    try {
      const structureState = require("../structure/structureState");
      const session = deps.space().getActorSession(bot);
      const access = structureState.canCharacterDockAtStructure(session, structure, {
        shipTypeID: Number(session && session.shipTypeID) || 0,
      });
      return Boolean(access && access.success === true);
    } catch (_) {
      return false;
    }
  } catch (_) {
    return true;
  }
}

// Where an item is cheapest away from the trader's own hub: any dockable
// non-Jita station/structure in the allowed region (or another empire hub)
// that undercuts Jita, falling back to the Jita seed market.
function cheapestSource(economy, offers, hubStationID, otherHubIDs, options = {}) {
  const botCharacterID = positive(options.botCharacterID);
  const canAccess = typeof options.canAccess === "function" ? options.canAccess : null;
  const usable = offers.filter((offer) => {
    const stationID = positive(offer.stationID);
    if (!stationID || stationID === hubStationID) return false;
    if (!(Number(offer.price) > 0) || !(Number(offer.quantity) > 0)) return false;
    if (botCharacterID && positive(offer.ownerID) === botCharacterID) return false;
    if (canAccess && !economy.isJitaStation(stationID) && !canAccess(stationID)) return false;
    return true;
  });
  const seed = usable.filter((offer) => economy.isJitaStation(positive(offer.stationID)))
    .sort((left, right) => Number(left.price) - Number(right.price))[0] || null;
  const regional = usable.filter((offer) => !economy.isJitaStation(positive(offer.stationID)) &&
      (!seed || Number(offer.price) < Number(seed.price)))
    .sort((left, right) => Number(left.price) - Number(right.price))[0] || null;
  return regional || seed;
}

function collectReservedBuyOrderIDs() {
  const reserved = new Set();
  try {
    const ops = deps.operations();
    const active = typeof ops.listActiveOperationRecords === "function"
      ? ops.listActiveOperationRecords()
      : [];
    for (const entry of active) {
      if (!entry) continue;
      if (positive(entry.saleRoute?.orderID)) reserved.add(positive(entry.saleRoute.orderID));
      if (positive(entry.arbitrage?.orderID)) reserved.add(positive(entry.arbitrage.orderID));
      if (Array.isArray(entry.items)) {
        for (const item of entry.items) {
          if (positive(item?.targetOrderID)) reserved.add(positive(item.targetOrderID));
        }
      }
    }
  } catch (_) {
    // Best-effort reservation scan.
  }
  return reserved;
}

function planArbitrageRun(bot) {
  const villager = require("./playerBotVillagerEconomyRuntime");
  const villagerMode = villager.enabled();
  const corpID = positive(bot && bot.corporationID);
  if (villagerMode && (!corpID || villager.isPlayerManaged(corpID))) return null;
  const economy = deps.economy();
  if (!economy || typeof economy.listAllFundedBuyOrders !== "function") return null;
  const botID = positive(bot && bot.characterID);
  if (!botID) return null;
  let availableFunds = balanceOf(bot);
  if (villagerMode) {
    try {
      const corpCash = Number(require("../corporation/corpWalletState").getCorporationWalletBalance(corpID, 1000)) || 0;
      availableFunds = Math.max(0, corpCash - 100_000_000);
    } catch (_) {
      availableFunds = 0;
    }
  }
  const maxSpend = Math.min(MAX_SPEND_ISK, Math.floor(availableFunds * SPEND_SHARE));
  if (maxSpend < MIN_SPEND_ISK) return null;
  const cargoCapacity = Number(deps.inventory().getCargoCapacity(bot)?.capacity) || 0;
  if (cargoCapacity <= 0) return null;

  let regionPolicy = null;
  let allowedRegionIDs = null;
  try {
    const policy = require("./playerBotRegionPolicy");
    if (policy.isConvergenceActiveForWorld()) {
      regionPolicy = policy;
      allowedRegionIDs = typeof policy.getAllowedRegionIDs === "function"
        ? [...policy.getAllowedRegionIDs()]
        : null;
    }
  } catch (_) {
    regionPolicy = null;
  }

  const buyOrders = economy.listAllFundedBuyOrders(allowedRegionIDs, botID, botID) || [];
  if (!buyOrders.length) return null;
  const reservedOrderIDs = collectReservedBuyOrderIDs();
  const regional = deps.regional();
  const home = deps.home();
  const taxRate = Number(regional && regional.SALES_TAX_RESERVE) || 0.075;

  const ordersByType = new Map();
  for (const order of buyOrders) {
    const orderID = positive(order && order.order_id);
    const typeID = positive(order && order.type_id);
    const destStationID = positive(order && order.station_id);
    if (!orderID || !typeID || !destStationID) continue;
    if (reservedOrderIDs.has(orderID)) continue;
    if (positive(order.owner_id) === botID || (villagerMode && positive(order.owner_id) === corpID)) continue;
    if (!canAccessStation(bot, destStationID)) continue;
    if (!ordersByType.has(typeID)) ordersByType.set(typeID, []);
    ordersByType.get(typeID).push(order);
  }
  if (!ordersByType.size) return null;

  let best = null;
  for (const [typeID, typeBuyOrders] of ordersByType) {
    const sellOffers = (economy.listSellOffers(typeID) || []).filter((offer) => {
      const stationID = positive(offer && offer.stationID);
      if (!stationID || economy.isJitaStation(stationID)) return false;
      // Never arbitrage NPC Jita seed stock; only real player/bot sell orders.
      if (!(positive(offer.ownerID) > 0) || positive(offer.ownerID) === botID || (villagerMode && positive(offer.ownerID) === corpID)) return false;
      if (!(Number(offer.price) > 0) || !(Number(offer.quantity) > 0)) return false;
      if (regionPolicy && !regionPolicy.isRegionAllowed(offer.regionID)) return false;
      if (!canAccessStation(bot, stationID)) return false;
      return true;
    });
    if (!sellOffers.length) continue;

    const unitVol = unitVolume(typeID);
    const maxByCargo = Math.floor((cargoCapacity * CARGO_SAFETY_SHARE) / unitVol);
    if (maxByCargo <= 0) continue;

    for (const offer of sellOffers) {
      const buyPrice = Number(offer.price);
      const sourceStationID = positive(offer.stationID);
      const sourceSystemID = positive(offer.solarSystemID);
      const maxByBudget = Math.floor(maxSpend / buyPrice);
      if (maxByBudget <= 0) continue;

      for (const order of typeBuyOrders) {
        const sellPrice = Number(order.price);
        if (sellPrice * (1 - taxRate) <= buyPrice) continue;
        const canFillAtSource = typeof regional.canFillAt === "function" && regional.canFillAt(order, sourceStationID);
        const destStationID = canFillAtSource ? sourceStationID : positive(order.station_id);
        const destSystemID = canFillAtSource ? sourceSystemID : positive(order.solar_system_id);
        const hops = sourceSystemID && destSystemID && sourceSystemID !== destSystemID
          ? Number(home.jumpsBetween(sourceSystemID, destSystemID))
          : 0;
        if (!Number.isFinite(hops) || hops < 0) continue;

        const supply = Math.floor(Number(offer.quantity) || 0);
        const demandUnits = Math.floor(Number(order.vol_remaining) || 0);
        const quantity = Math.min(maxByCargo, maxByBudget, supply, demandUnits);
        const minVol = Math.max(1, Math.trunc(Number(order.min_volume) || 1));
        if (quantity <= 0 || quantity < Math.min(demandUnits, minVol)) continue;

        const purchaseCost = quantity * buyPrice;
        const netRevenue = quantity * sellPrice * (1 - taxRate);
        const tripFee = typeof regional.tripCost === "function" ? regional.tripCost(hops, quantity * unitVol) : 0;
        const netProfit = netRevenue - purchaseCost - tripFee;
        if (netProfit < MIN_ARBITRAGE_PROFIT_ISK) continue;
        if (!(purchaseCost > 0) || (netProfit / purchaseCost) < MIN_ARBITRAGE_MARGIN) continue;

        const score = netProfit / Math.max(1, hops + 1);
        if (!best || score > best.score) {
          best = {
            score,
            sourceStationID,
            destStationID,
            typeID,
            quantity,
            buyPrice,
            sellPrice,
            orderID: positive(order.order_id),
            netProfit: round(netProfit),
          };
        }
      }
    }
  }
  if (!best) return null;
  return {
    arbitrage: true,
    villagerCorpArbitrage: villagerMode,
    corporationID: villagerMode ? corpID : 0,
    hubStationID: best.destStationID,
    sourceStationID: best.sourceStationID,
    maxSpend,
    items: [{
      typeID: best.typeID,
      quantity: best.quantity,
      referencePrice: best.buyPrice,
      targetOrderID: best.orderID,
      targetSellPrice: best.sellPrice,
      minSellPrice: round(best.buyPrice * (1 + taxRate + 0.02)),
      expectedProfit: best.netProfit,
    }],
  };
}

// What the trader's hub is short of, from the one source that covers the
// most of it: { hubStationID, sourceStationID, maxSpend,
// items: [{ typeID, quantity, referencePrice }] }, or null.
const TRADE_POOL_SYMBOL = Symbol.for("evejs.playerbots.computePool.v1");
const TRADE_HUB_CACHE_TTL_MS = 10_000;
let tradeHubPlanCache = { economy: null, at: 0, byHub: new Map(), inFlight: false };

function getTradeComputePool() {
  try {
    const pool = require("./playerBotWorkerPool").getSharedPool();
    return pool && typeof pool.isEnabled === "function" && pool.isEnabled() && typeof pool.run === "function"
      ? pool
      : null;
  } catch (_) {
    return null;
  }
}

function clearHubPlanCache() {
  tradeHubPlanCache = { economy: null, at: 0, byHub: new Map(), inFlight: false };
}

function collectTradePrecomputePayload(economy, targetHubIDs) {
  const itemsDemand = demand();
  const allHubStationIDs = [...new Set(
    Object.values(economy.REGIONAL_HUB_STATION_IDS || {}).map(positive).filter(Boolean),
  )];
  const hubStationIDs = [...new Set(
    (Array.isArray(targetHubIDs) && targetHubIDs.length ? targetHubIDs : allHubStationIDs)
      .map(positive)
      .filter((id) => id && !economy.isJitaStation(id)),
  )];
  if (!hubStationIDs.length || !itemsDemand.length) return null;
  const offersByType = {};
  const jitaStationSet = new Set();
  for (const entry of itemsDemand) {
    const offers = economy.listSellOffers(entry.typeID) || [];
    const serialized = [];
    for (const offer of offers) {
      const stationID = positive(offer && offer.stationID);
      const price = Number(offer && offer.price);
      const quantity = Number(offer && offer.quantity);
      if (!stationID || !(price > 0) || !(quantity > 0)) continue;
      const isJita = Boolean(economy.isJitaStation(stationID));
      if (isJita) jitaStationSet.add(stationID);
      serialized.push({ stationID, price, quantity, isJita });
    }
    offersByType[entry.typeID] = serialized;
  }
  return {
    hubStationIDs,
    allHubStationIDs,
    jitaStationIDs: [...jitaStationSet],
    jitaBuyStationID: positive(economy.JITA_BUY_STATION_ID),
    demand: itemsDemand,
    offersByType,
    restockShare: RESTOCK_SHARE,
    maxTypesPerRun: MAX_TYPES_PER_RUN,
  };
}

function prewarmHubPlans(targetHubIDs = null) {
  const pool = getTradeComputePool();
  if (!pool) return false;
  const economy = deps.economy();
  const now = Date.now();
  if (tradeHubPlanCache.economy !== economy) {
    tradeHubPlanCache = { economy, at: 0, byHub: new Map(), inFlight: false };
  }
  if (tradeHubPlanCache.inFlight) return false;
  if (now - tradeHubPlanCache.at < TRADE_HUB_CACHE_TTL_MS &&
      (!Array.isArray(targetHubIDs) || targetHubIDs.every((id) => tradeHubPlanCache.byHub.has(positive(id))))) {
    return false;
  }
  const payload = collectTradePrecomputePayload(economy, targetHubIDs);
  if (!payload) return false;
  const snapshotEconomy = economy;
  tradeHubPlanCache.inFlight = true;
  Promise.resolve(pool.run("tradePrecomputeHubPlans", payload)).then((result) => {
    if (tradeHubPlanCache.economy !== snapshotEconomy) return;
    const plans = result && result.plansByHub;
    if (!plans || typeof plans !== "object") return;
    tradeHubPlanCache.at = Date.now();
    for (const [hubKey, plan] of Object.entries(plans)) {
      const hubID = positive(hubKey);
      if (!hubID) continue;
      tradeHubPlanCache.byHub.set(hubID, plan ? {
        hubStationID: positive(plan.hubStationID),
        sourceStationID: positive(plan.sourceStationID),
        items: Array.isArray(plan.items) ? plan.items.map((item) => ({
          typeID: positive(item.typeID),
          quantity: Math.max(0, Number(item.quantity) || 0),
          referencePrice: Number(item.referencePrice) || 0,
        })) : [],
      } : null);
    }
  }).catch(() => {}).finally(() => {
    if (tradeHubPlanCache.economy === snapshotEconomy) {
      tradeHubPlanCache.inFlight = false;
    }
  });
  return true;
}

function planTradeRun(bot) {
  if (require("./playerBotVillagerEconomyRuntime").enabled()) return planArbitrageRun(bot);
  const arbitragePlan = planArbitrageRun(bot);
  if (arbitragePlan) return arbitragePlan;
  const economy = deps.economy();
  const hubStationID = positive(economy.getHubStationIDForBot(bot));
  if (!hubStationID || economy.isJitaStation(hubStationID)) return null;
  const maxSpend = Math.min(MAX_SPEND_ISK, Math.floor(balanceOf(bot) * SPEND_SHARE));
  if (maxSpend < MIN_SPEND_ISK) return null;
  const computePool = typeof getTradeComputePool === "function" ? getTradeComputePool() : null;
  if (computePool) {
    const now = Date.now();
    if (tradeHubPlanCache.economy !== economy) {
      tradeHubPlanCache = { economy, at: 0, byHub: new Map(), inFlight: false };
    }
    if (now - tradeHubPlanCache.at < TRADE_HUB_CACHE_TTL_MS && tradeHubPlanCache.byHub.has(hubStationID)) {
      const cached = tradeHubPlanCache.byHub.get(hubStationID);
      return cached ? {
        hubStationID: cached.hubStationID,
        sourceStationID: cached.sourceStationID,
        maxSpend,
        items: cached.items.map((item) => ({ ...item })),
      } : null;
    }
  }
  const otherHubIDs = new Set(Object.values(economy.REGIONAL_HUB_STATION_IDS || {}).map(positive)
    .filter((id) => id && id !== hubStationID));
  let regionPolicy = null;
  try {
    const policy = require("./playerBotRegionPolicy");
    if (policy.isConvergenceActiveForWorld()) regionPolicy = policy;
  } catch (_) {
    regionPolicy = null;
  }
  const bySource = new Map();
  for (const { typeID, target } of demand()) {
    const allOffers = economy.listSellOffers(typeID) || [];
    const offers = regionPolicy
      ? allOffers.filter((offer) => regionPolicy.isRegionAllowed(offer.regionID))
      : allOffers;
    const hubStock = offers.filter((offer) => positive(offer.stationID) === hubStationID)
      .reduce((total, offer) => total + (Number(offer.quantity) || 0), 0);
    if (hubStock >= target * RESTOCK_SHARE) continue;
    const source = cheapestSource(economy, offers, hubStationID, otherHubIDs, {
      botCharacterID: positive(bot && bot.characterID),
      canAccess: (sid) => canAccessStation(bot, sid),
    });
    if (!source) continue;
    // Jita counts as one market: the seed station is chosen below.
    const key = economy.isJitaStation(positive(source.stationID)) ? "jita" : positive(source.stationID);
    if (!bySource.has(key)) bySource.set(key, { items: [], value: 0 });
    const group = bySource.get(key);
    const quantity = target - hubStock;
    group.items.push({ typeID, quantity, referencePrice: Number(source.price) });
    group.value += quantity * Number(source.price);
  }
  const best = [...bySource.entries()].sort((left, right) => right[1].value - left[1].value)[0];
  if (!best) {
    if (computePool) {
      tradeHubPlanCache.at = Date.now();
      tradeHubPlanCache.byHub.set(hubStationID, null);
      prewarmHubPlans();
    }
    return null;
  }
  const items = best[1].items.slice(0, MAX_TYPES_PER_RUN);
  const sourceStationID = best[0] === "jita"
    ? positive(economy.findBestJitaSeedStation(items.map(({ typeID, quantity }) => ({ typeID, quantity })))) || positive(economy.JITA_BUY_STATION_ID)
    : best[0];
  if (!sourceStationID) {
    if (computePool) {
      tradeHubPlanCache.at = Date.now();
      tradeHubPlanCache.byHub.set(hubStationID, null);
      prewarmHubPlans();
    }
    return null;
  }
  if (computePool) {
    tradeHubPlanCache.at = Date.now();
    tradeHubPlanCache.byHub.set(hubStationID, {
      hubStationID,
      sourceStationID,
      items: items.map((item) => ({ ...item })),
    });
    prewarmHubPlans();
  }
  return { hubStationID, sourceStationID, maxSpend, items };
}

function describeType(typeID) {
  try {
    const type = deps.types().resolveItemByTypeID(typeID);
    return String(type && type.name || `type ${typeID}`);
  } catch {
    return `type ${typeID}`;
  }
}

function unitVolume(typeID) {
  try {
    return Math.max(0.01, Number(deps.types().resolveItemByTypeID(typeID)?.volume) || 0.01);
  } catch {
    return 0.01;
  }
}

function nextItem(operation) {
  return (operation.items || []).find((item) => !item.done) || null;
}

// One purchase per step, so a long shopping list never holds the tick.
async function buyNext(operation, bot, kit) {
  const item = nextItem(operation);
  if (!item) return false;
  const trade = deps.trade();
  const inventory = deps.inventory();
  const remainingSpend = Number(operation.maxSpend) - Number(operation.spent || 0);
  const capacity = inventory.getCargoCapacity(bot);
  const freeVolume = Math.max(0, Number(capacity.capacity || 0) - Number(operation.volume || 0));
  const volume = unitVolume(item.typeID);
  const wantedBase = Math.min(Number(item.quantity) - Number(item.bought || 0), Math.floor(freeVolume / volume));
  let wanted = wantedBase;
  if (wanted <= 0) {
    item.done = true;
    item.note = freeVolume < volume ? "hold full" : "bought";
    return true;
  }
  const quote = await trade.readQuote(bot.characterName, item.typeID);
  const ask = quote && quote.success ? quote.bestAsk : null;
  const slippageCap = operation.arbitrage === true ? ARBITRAGE_PRICE_SLIPPAGE : MAX_PRICE_OVER_PLAN;
  if (!ask || Number(ask.price) > Number(item.referencePrice) * slippageCap) {
    item.done = true;
    item.note = ask ? "price jumped" : "no stock";
    return true;
  }
  if (operation.arbitrage === true && positive(item.targetOrderID)) {
    const economy = deps.economy();
    const regional = deps.regional();
    const taxRate = Number(regional && regional.SALES_TAX_RESERVE) || 0.075;
    const liveOrder = typeof economy.getFundedBuyOrder === "function"
      ? economy.getFundedBuyOrder(item.targetOrderID, bot.characterID, bot.characterID)
      : null;
    if (!liveOrder || Number(liveOrder.price) * (1 - taxRate) <= Number(ask.price)) {
      item.done = true;
      item.note = "buy order gone";
      return true;
    }
    const remainingDemand = Math.max(0, Math.floor(Number(liveOrder.vol_remaining) || 0) - Number(item.bought || 0));
    wanted = Math.min(wanted, remainingDemand);
    if (wanted <= 0) {
      item.done = true;
      item.note = "buy order filled";
      return true;
    }
  }
  const affordable = Math.floor((remainingSpend + 0.0001) / Number(ask.price));
  const quantity = Math.min(wanted, Number(ask.quantity) || 0, affordable, MAX_TRADE_QUANTITY);
  if (quantity <= 0) {
    item.done = true;
    item.note = affordable <= 0 ? "budget spent" : "no stock";
    return true;
  }
  const buyOpts = operation.villagerCorpArbitrage === true && positive(operation.corporationID)
    ? { corporationID: positive(operation.corporationID), walletDivision: 1 }
    : undefined;
  const result = await trade.buy(bot.characterName, item.typeID, quantity, Number(ask.price), buyOpts);
  if (!result || !result.success) {
    if (result && result.outcomeUnknown) {
      kit.block(operation, "review", result.message);
      return "blocked";
    }
    // Sold elsewhere in the region (Jita is the fallback only) or refused.
    item.done = true;
    item.note = result && result.sourceAvailable ? "sold elsewhere in the region" : String(result && result.message || "refused").slice(0, 120);
    return true;
  }
  const bought = Number(result.bought) || 0;
  item.bought = Number(item.bought || 0) + bought;
  operation.spent = round(Number(operation.spent || 0) + (Number(result.spent) || 0));
  operation.volume = Number(operation.volume || 0) + bought * volume;
  if (bought <= 0 || item.bought >= item.quantity) item.done = true;
  if (bought > 0) kit.record(operation, `Bought ${bought} ${describeType(item.typeID)} for ${(Number(result.spent) || 0).toFixed(2)} ISK.`);
  return true;
}

function hasActivePlayerCorpMarketHaul(corporationID) {
  return require("./playerBotOperationRecords").listReadOnlyActiveOperations(deps.operations())
    .some((operation) => operation.playerCorpMarketHaul === true &&
      Number(operation.corporationID) === Number(corporationID));
}

function planPlayerCorpMarketHaul(bot) {
  const loot = require("./playerBotLootSortingRuntime");
  const corporationID = positive(bot?.corporationID);
  if (!loot.enabled() || !corporationID || !deps.villager().isPlayerManaged(corporationID)) return null;
  const sourceStationID = loot.playerIndustryStationID();
  const hubStationID = loot.playerMarketStationID();
  if (sourceStationID <= 0 || hubStationID <= 0 || sourceStationID === hubStationID ||
      hasActivePlayerCorpMarketHaul(corporationID)) return null;
  const hangars = deps.hangars();
  const officeID = hangars.officeLocationID(hangars.officeAt(corporationID, sourceStationID));
  if (!officeID) return null;
  const sourceFlagID = loot.OUTGOING_MARKET_FLAG_ID;
  if (sourceFlagID === loot.LOOT_FLAG_ID) return null;
  const stacks = deps.itemStore().listContainerItems(corporationID, officeID, sourceFlagID) || [];
  if (!stacks.length) return null;

  const inventory = deps.inventory();
  let free = Number(inventory.getCargoBayFree(bot)) || 0;
  const items = [];
  for (const stack of stacks) {
    const volume = inventory.getUnitVolume(stack);
    const fitting = volume > 0 ? Math.floor((free + 1e-9) / volume) : Infinity;
    const quantity = Math.min(inventory.unitsOf(stack), fitting);
    if (quantity <= 0) continue;
    items.push({ itemID: stack.itemID, typeID: stack.typeID, quantity });
    free -= quantity * volume;
    if (items.length >= MAX_TYPES_PER_RUN) break;
  }
  return items.length ? { kind: "trade-run", playerCorpMarketHaul: true, corporationID,
    sourceStationID, hubStationID, sourceFlagID, destFlagID: loot.LOOT_FLAG_ID, items, maxSpend: 0 } : null;
}

async function advancePlayerCorpMarketHaul(operation, bot, kit) {
  const { corporationID, sourceStationID, hubStationID, sourceFlagID, destFlagID } = operation;
  if (Number(bot.corporationID) !== corporationID) {
    return kit.block(operation, "review", "The hauler's corporation changed during the market run.");
  }
  const save = kit.saveDurable || kit.save;
  const inventory = deps.inventory();
  const store = deps.itemStore();
  const hangars = deps.hangars();
  if (operation.stage === "to-source") {
    const step = await kit.travelToStation(operation, bot, sourceStationID);
    if (step) return step;
    operation.stage = "buy";
    await save(operation);
  }
  if (operation.stage === "buy" || operation.stage === "load") {
    const officeID = hangars.officeLocationID(hangars.officeAt(corporationID, sourceStationID));
    const { HANGAR, CARGO_HOLD } = store.ITEM_FLAGS;
    for (const item of operation.items) {
      if (item.done) continue;
      if (!item.pickupQuantity) {
        const stack = store.findItemById(item.itemID);
        if (!officeID || stack?.ownerID !== corporationID || stack.locationID !== officeID ||
            stack.flagID !== sourceFlagID || stack.typeID !== item.typeID) continue;
        const volume = inventory.getUnitVolume(stack);
        const fitting = volume > 0 ? Math.floor((inventory.getCargoBayFree(bot) + 1e-9) / volume) : Infinity;
        item.pickupQuantity = Math.min(item.quantity, inventory.unitsOf(stack), fitting);
        if (item.pickupQuantity <= 0) continue;
        item.pickupOfficeID = officeID;
        await save(operation);
      }
      if (!item.haulItemID) {
        // Changing owner as well as location keeps the stack visible to the
        // personal inventory service. A receipt recovers split stack IDs.
        const receiptKey = `playerbot-market-haul:pickup:${operation.operationID}:${item.itemID}`;
        const source = store.findItemById(item.itemID);
        if (source?.ownerID !== corporationID || source.locationID !== item.pickupOfficeID ||
            source.flagID !== sourceFlagID || source.typeID !== item.typeID ||
            inventory.unitsOf(source) < item.pickupQuantity) {
          const receipt = store.getIdempotentGrantReceipt(receiptKey);
          if (!receipt.success) return kit.block(operation, "review", "Could not reconcile the staged goods pickup.");
          if (!receipt.found) continue;
        }
        const pickup = store.transferItemToOwnerLocationIdempotent(
          item.itemID, bot.characterID, sourceStationID, HANGAR, item.pickupQuantity, {
            receiptKey,
            fingerprint: { corporationID, officeID: item.pickupOfficeID, sourceFlagID,
              characterID: bot.characterID, sourceStationID, quantity: item.pickupQuantity },
          });
        if (pickup?.ambiguous) return kit.block(operation, "review", "The staged goods pickup could not be confirmed.");
        const changes = pickup?.data?.committedChanges || pickup?.data?.changes || [];
        const moved = changes.find(({ item: stack }) =>
          stack?.ownerID === bot.characterID && stack.locationID === sourceStationID && stack.flagID === HANGAR)?.item;
        if (!pickup?.success) continue;
        if (!moved) return kit.block(operation, "review", "The pickup receipt did not identify a hauler stack.");
        item.haulItemID = moved.itemID;
        await save(operation);
      }
      let stack = store.findItemById(item.haulItemID);
      if (stack?.ownerID === bot.characterID && stack.locationID === sourceStationID && stack.flagID === HANGAR) {
        const unitVolume = inventory.getUnitVolume(stack);
        const fits = inventory.unitsOf(stack) * unitVolume <= inventory.getCargoBayFree(bot) + 1e-9;
        if (fits) inventory.loadToCargo(bot, stack.itemID);
        stack = store.findItemById(item.haulItemID);
        if (stack?.locationID === sourceStationID && stack.flagID === HANGAR &&
            inventory.unitsOf(stack) === item.pickupQuantity) {
          const returned = store.transferItemToOwnerLocation(
            stack.itemID, corporationID, item.pickupOfficeID, sourceFlagID);
          if (!returned?.success) return kit.block(operation, "review", "Could not return the unloaded stack to the staging division.");
          item.done = true;
          await save(operation);
          continue;
        }
      }
      if (stack?.ownerID !== bot.characterID || stack.flagID !== CARGO_HOLD ||
          inventory.unitsOf(stack) !== item.pickupQuantity ||
          !inventory.listCargo(bot).some((entry) => entry.itemID === stack.itemID)) {
        return kit.block(operation, "review", "The market haul could not verify the picked-up stack in cargo.");
      }
      item.bought = item.pickupQuantity;
      item.done = true;
      await save(operation);
    }
    if (!operation.items.some((item) => item.bought > 0)) return kit.finish(operation, "No staged goods could be loaded.");
    operation.stage = "to-market";
    await save(operation);
    return { delayMs: STEP_DELAY_MS };
  }
  if (operation.stage === "to-market") {
    const step = await kit.travelToStation(operation, bot, hubStationID);
    if (step) return step;
    operation.stage = "deliver";
    await save(operation);
  }
  if (operation.stage === "deliver" || operation.stage === "list") {
    const officeID = hangars.officeLocationID(hangars.officeAt(corporationID, hubStationID));
    const flagID = officeID ? destFlagID : store.ITEM_FLAGS.CORP_DELIVERIES;
    const destinationID = officeID || hubStationID;
    const cargoIDs = new Set(inventory.listCargo(bot).map((stack) => stack.itemID));
    for (const item of operation.items) {
      if (!item.bought || item.delivered) continue;
      const stack = store.findItemById(item.haulItemID);
      const atDestination = stack?.ownerID === corporationID && stack.locationID === destinationID && stack.flagID === flagID;
      // Unload directly to the corporation so only this run's cargo is filed.
      if (!atDestination && (!cargoIDs.has(item.haulItemID) ||
          !store.transferItemToOwnerLocation(item.haulItemID, corporationID, destinationID, flagID)?.success)) {
        return kit.block(operation, "review", "Could not verify the market haul delivery.");
      }
      item.delivered = true;
      await save(operation);
    }
    return kit.finish(operation, `Staged market goods delivered at ${hubStationID}.`);
  }
  return kit.block(operation, "blocked", `Unknown market haul stage ${operation.stage}.`);
}

// Faction buyback出口: storyline/faction/deadspace/officer loot sits protected
// in the corporation loot division. A trader hauls it to Jita 4-4 and fills
// the infinite seed buyback orders there (see seed-jita-custom.py). Planned
// only when the stack is worth a trip, and only for types the buyback book
// actually prices (Jita reference price / 1.01 = the buyback price).
const FACTION_BUYBACK_STATION_ID = 60003760;

function factionBuybackEnabled() {
  return String(process.env.EVEJS_PLAYER_BOTS_FACTION_BUYBACK ?? "1").trim() !== "0";
}

function factionBuybackMinValue() {
  const value = Number(process.env.EVEJS_PLAYER_BOTS_FACTION_BUYBACK_MIN_VALUE);
  return Number.isFinite(value) && value >= 0 ? value : 5_000_000;
}

function buybackUnitPrice(typeID) {
  try {
    const economy = deps.economy();
    // The buyback book itself is the price: the infinite seed bid at Jita.
    // (Shelf stock turns over dynamically now, so reference/1.01 is only a
    // fallback for books still carrying static stock.)
    const bid = Number(economy.getJitaBidPrice && economy.getJitaBidPrice(typeID)) || 0;
    if (bid > 0) return Math.floor(bid * 100) / 100;
    const reference = Number(economy.getJitaReferencePrice(typeID)) || 0;
    return reference > 0 ? Math.floor((reference / 1.01) * 100) / 100 : 0;
  } catch (_) {
    return 0;
  }
}

function hasActiveFactionBuybackHaul(corporationID) {
  return require("./playerBotOperationRecords").listReadOnlyActiveOperations(deps.operations())
    .some((operation) => operation.factionBuybackHaul === true &&
      Number(operation.corporationID) === Number(corporationID));
}

const buybackDebugAt = new Map();
const buybackFailureAt = new Map();
const BUYBACK_FAILURE_COOLDOWN_MS = 30 * 60 * 1000;
function buybackDebug(corporationID, message) {
  if (String(process.env.EVEJS_PLAYER_BOTS_FACTION_BUYBACK_DEBUG || "0").trim() !== "1") return;
  const now = Date.now();
  if (now - (buybackDebugAt.get(corporationID) || 0) < 60_000) return;
  buybackDebugAt.set(corporationID, now);
  try { require("../../utils/logger").info(`[PlayerBots][FactionBuyback] corp ${corporationID}: ${message}`); } catch (_) { /* ignore */ }
}

function planFactionBuybackHaul(bot) {
  if (!factionBuybackEnabled()) return null;
  const loot = require("./playerBotLootSortingRuntime");
  if (!loot.enabled()) return null;
  const corporationID = positive(bot && bot.corporationID);
  if (!corporationID || hasActiveFactionBuybackHaul(corporationID)) return null;
  if (Date.now() - (buybackFailureAt.get(corporationID) || 0) < BUYBACK_FAILURE_COOLDOWN_MS) {
    buybackDebug(corporationID, "skipped: recent buyback run sold nothing");
    return null;
  }
  const hangars = deps.hangars();
  const inventory = deps.inventory();
  const policy = require("./playerBotMarketPolicy");
  let depotStationID = 0;
  try {
    depotStationID = deps.villager().isPlayerManaged(corporationID)
      ? loot.playerIndustryStationID()
      : Number(require("./playerBotCorpDepositRuntime").resolveDepot(corporationID)?.stationID) || 0;
  } catch (_) { depotStationID = 0; }
  let best = null;
  const debugCounts = { stacks: 0, classified: 0, priced: 0 };
  for (const stationID of new Set([depotStationID, FACTION_BUYBACK_STATION_ID].filter((id) => id > 0))) {
    const officeID = hangars.officeLocationID(hangars.officeAt(corporationID, stationID));
    if (!officeID) continue;
    const stacks = deps.itemStore().listContainerItems(corporationID, officeID, loot.LOOT_FLAG_ID) || [];
    const rows = [];
    let value = 0;
    for (const stack of stacks) {
      debugCounts.stacks++;
      const typeID = positive(stack.typeID);
      if (!typeID || !policy.isFactionBuybackType(typeID, stack)) continue;
      debugCounts.classified++;
      const price = buybackUnitPrice(typeID);
      if (!(price > 0)) continue;
      debugCounts.priced++;
      const quantity = Math.max(0, Number(inventory.unitsOf(stack)) || 0);
      if (!quantity) continue;
      rows.push({ stack, typeID, quantity: Math.trunc(quantity), price });
      value += quantity * price;
    }
    if (rows.length && (!best || value > best.value)) best = { stationID, rows, value };
  }
  if (!best || best.value < factionBuybackMinValue()) {
    buybackDebug(corporationID, best
      ? `best stack value ${round(best.value)} ISK below threshold ${factionBuybackMinValue()} at ${best.stationID} (${best.rows.length} buyback stacks); loot stacks=${debugCounts.stacks} classified=${debugCounts.classified} priced=${debugCounts.priced}`
      : `no priced buyback stacks; loot stacks=${debugCounts.stacks} classified=${debugCounts.classified} priced=${debugCounts.priced} depot=${depotStationID}`);
    return null;
  }
  let free = Number(inventory.getCargoBayFree(bot)) || 0;
  if (free <= 0) {
    buybackDebug(corporationID, `value ${round(best.value)} ISK but no free cargo on ${bot.characterName || bot.characterID}`);
    return null;
  }
  const items = [];
  for (const row of best.rows) {
    const volume = inventory.getUnitVolume(row.stack);
    const fitting = volume > 0 ? Math.floor((free + 1e-9) / volume) : Infinity;
    const quantity = Math.min(row.quantity, fitting);
    if (quantity <= 0) continue;
    items.push({ itemID: row.stack.itemID, typeID: row.typeID, quantity, price: row.price });
    free -= quantity * volume;
    if (items.length >= MAX_TYPES_PER_RUN) break;
  }
  buybackDebug(corporationID, items.length
    ? `planning haul of ${items.length} stack(s) worth ${round(best.value)} ISK from ${best.stationID}`
    : `value ${round(best.value)} ISK but nothing fits the hauler cargo`);
  return items.length ? { kind: "trade-run", factionBuybackHaul: true, corporationID,
    sourceStationID: best.stationID, hubStationID: FACTION_BUYBACK_STATION_ID,
    sourceFlagID: loot.LOOT_FLAG_ID, items, maxSpend: 0, buybackValue: round(best.value) } : null;
}

async function advanceFactionBuybackHaul(operation, bot, kit) {
  const { corporationID, sourceStationID, hubStationID, sourceFlagID } = operation;
  if (Number(bot.corporationID) !== corporationID) {
    return kit.block(operation, "review", "The hauler's corporation changed during the buyback run.");
  }
  const save = kit.saveDurable || kit.save;
  const inventory = deps.inventory();
  const store = deps.itemStore();
  const hangars = deps.hangars();
  if (operation.stage === "to-source") {
    const step = await kit.travelToStation(operation, bot, sourceStationID);
    if (step) return step;
    operation.stage = "buy";
    await save(operation);
  }
  if (operation.stage === "buy" || operation.stage === "load") {
    const officeID = hangars.officeLocationID(hangars.officeAt(corporationID, sourceStationID));
    const { HANGAR, CARGO_HOLD } = store.ITEM_FLAGS;
    for (const item of operation.items) {
      if (item.done) continue;
      if (!item.pickupQuantity) {
        const stack = store.findItemById(item.itemID);
        if (!officeID || stack?.ownerID !== corporationID || stack.locationID !== officeID ||
            stack.flagID !== sourceFlagID || stack.typeID !== item.typeID) continue;
        const volume = inventory.getUnitVolume(stack);
        const fitting = volume > 0 ? Math.floor((inventory.getCargoBayFree(bot) + 1e-9) / volume) : Infinity;
        item.pickupQuantity = Math.min(item.quantity, inventory.unitsOf(stack), fitting);
        if (item.pickupQuantity <= 0) continue;
        item.pickupOfficeID = officeID;
        await save(operation);
      }
      if (!item.haulItemID) {
        const receiptKey = `playerbot-buyback-haul:pickup:${operation.operationID}:${item.itemID}`;
        const source = store.findItemById(item.itemID);
        if (source?.ownerID !== corporationID || source.locationID !== item.pickupOfficeID ||
            source.flagID !== sourceFlagID || source.typeID !== item.typeID ||
            inventory.unitsOf(source) < item.pickupQuantity) {
          const receipt = store.getIdempotentGrantReceipt(receiptKey);
          if (!receipt.success) return kit.block(operation, "review", "Could not reconcile the buyback pickup.");
          if (!receipt.found) continue;
        }
        const pickup = store.transferItemToOwnerLocationIdempotent(
          item.itemID, bot.characterID, sourceStationID, HANGAR, item.pickupQuantity, {
            receiptKey,
            fingerprint: { corporationID, officeID: item.pickupOfficeID, sourceFlagID,
              characterID: bot.characterID, sourceStationID, quantity: item.pickupQuantity },
          });
        if (pickup?.ambiguous) return kit.block(operation, "review", "The buyback pickup could not be confirmed.");
        const changes = pickup?.data?.committedChanges || pickup?.data?.changes || [];
        const moved = changes.find(({ item: stack }) =>
          stack?.ownerID === bot.characterID && stack.locationID === sourceStationID && stack.flagID === HANGAR)?.item;
        if (!pickup?.success) continue;
        if (!moved) return kit.block(operation, "review", "The pickup receipt did not identify a hauler stack.");
        item.haulItemID = moved.itemID;
        await save(operation);
      }
      let stack = store.findItemById(item.haulItemID);
      if (stack?.ownerID === bot.characterID && stack.locationID === sourceStationID && stack.flagID === HANGAR) {
        const unitVolume = inventory.getUnitVolume(stack);
        const fits = inventory.unitsOf(stack) * unitVolume <= inventory.getCargoBayFree(bot) + 1e-9;
        if (fits) inventory.loadToCargo(bot, stack.itemID);
        stack = store.findItemById(item.haulItemID);
        if (stack?.locationID === sourceStationID && stack.flagID === HANGAR &&
            inventory.unitsOf(stack) === item.pickupQuantity) {
          const returned = store.transferItemToOwnerLocation(
            stack.itemID, corporationID, item.pickupOfficeID, sourceFlagID);
          if (!returned?.success) return kit.block(operation, "review", "Could not return the unloaded stack to the loot division.");
          item.done = true;
          await save(operation);
          continue;
        }
      }
      if (stack?.ownerID !== bot.characterID || stack.flagID !== CARGO_HOLD ||
          inventory.unitsOf(stack) !== item.pickupQuantity ||
          !inventory.listCargo(bot).some((entry) => entry.itemID === stack.itemID)) {
        return kit.block(operation, "review", "The buyback haul could not verify the picked-up stack in cargo.");
      }
      item.bought = item.pickupQuantity;
      item.done = true;
      await save(operation);
    }
    if (!operation.items.some((item) => item.bought > 0)) return kit.finish(operation, "No buyback goods could be loaded.");
    operation.stage = "to-market";
    await save(operation);
    return { delayMs: STEP_DELAY_MS };
  }
  if (operation.stage === "to-market") {
    const step = await kit.travelToStation(operation, bot, hubStationID);
    if (step) return step;
    operation.stage = "sell";
    await save(operation);
  }
  if (operation.stage === "sell") {
    // A bot-run corporation rents its Jita office on first use; a
    // player-managed one uses an office the player already holds, and falls
    // back to a personal sale when it has none.
    let officeID = 0;
    try {
      const office = await hangars.ensureOffice(bot, corporationID, hubStationID, { anyMember: true });
      officeID = office ? hangars.officeLocationID(office) : 0;
    } catch (_) { officeID = 0; }
    const { HANGAR } = store.ITEM_FLAGS;
    let soldUnits = 0;
    let credited = 0;
    for (const item of operation.items) {
      if (!item.bought || item.delivered) continue;
      let stack = store.findItemById(item.haulItemID);
      if (!stack?.itemID) { item.delivered = true; continue; }
      const price = Number(item.price) || 0;
      let sellOptions;
      if (officeID) {
        if (Number(stack.ownerID) !== corporationID || Number(stack.locationID) !== officeID ||
            Number(stack.flagID) !== sourceFlagID) {
          const moved = store.transferItemToOwnerLocation(stack.itemID, corporationID, officeID, sourceFlagID);
          if (!moved?.success) return kit.block(operation, "review", "Could not file buyback goods at Jita.");
          stack = store.findItemById(item.haulItemID) || stack;
        }
        sellOptions = { corporationID, hangarDivision: 7, walletDivision: 1 };
      } else {
        const moved = store.transferItemToOwnerLocation(stack.itemID, bot.characterID, hubStationID, HANGAR);
        if (!moved?.success) return kit.block(operation, "review", "Could not unload buyback goods at Jita.");
        stack = store.findItemById(item.haulItemID) || stack;
      }
      const available = Math.max(0, Number(inventory.unitsOf(stack)) || 0);
      const result = available > 0 && price > 0
        ? await deps.trade().sell(bot.characterName, stack.itemID, available, price, sellOptions)
        : { success: false, message: "no stock or price" };
      if (result?.success) {
        item.sold = Number(result.sold) || 0;
        soldUnits += item.sold;
        credited += Number(result.credited) || 0;
        kit.record(operation, `Buyback sold ${item.sold} ${describeType(item.typeID)} for ${(Number(result.credited) || 0).toFixed(2)} ISK.`);
      } else {
        item.note = String((result && result.message) || "buyback sale refused").slice(0, 120);
        try {
          require("../../utils/logger").warn(
            `[PlayerBots][FactionBuyback] sale refused for ${describeType(item.typeID)} x${available} at ${price}: ${item.note}`);
        } catch (_) { /* ignore */ }
      }
      item.delivered = true;
      await save(operation);
    }
    operation.unitsSold = soldUnits;
    if (soldUnits === 0 && operation.items.some((item) => item.bought > 0)) {
      buybackFailureAt.set(corporationID, Date.now());
    }
    return kit.finish(operation, `Faction buyback run complete: sold ${soldUnits} unit(s), credited ${round(credited).toFixed(2)} ISK${officeID ? " to the corporation" : " to the trader (no Jita office)"}.`);
  }
  return kit.block(operation, "blocked", `Unknown buyback stage ${operation.stage}.`);
}

async function advance(operation, bot, kit) {
  if (operation.playerCorpMarketHaul === true) return advancePlayerCorpMarketHaul(operation, bot, kit);
  if (operation.factionBuybackHaul === true) return advanceFactionBuybackHaul(operation, bot, kit);
  const inventory = deps.inventory();
  if (operation.stage === "to-source") {
    const step = await kit.travelToStation(operation, bot, operation.sourceStationID);
    if (step) return step;
    operation.stage = "buy";
    kit.record(operation, `At the market in ${operation.sourceStationID}: buying ${operation.items.length} kind(s) of goods for the hub.`);
    kit.save(operation);
  }
  if (operation.stage === "buy" && operation.deal?.fromCorpStock) {
    const deals = require("./playerBotTradeDealsRuntime");
    const moved = await deals.pickUpCorpStock(operation, bot, kit);
    if (moved === null) return kit.block(operation, "review", "Could not reconcile the trade-deal stock pickup.");
    if (!moved) {
      deals.releaseOrder(operation.deal);
      return kit.finish(operation, "Trade deal stock was unavailable. The order is open again.");
    }
    operation.items[0].bought = moved;
    operation.stage = "load";
    await (kit.saveDurable || kit.save)(operation);
  }
  // A corporation stock haul picking up its own goods: no purchase.
  if (operation.stage === "buy" && operation.stock && operation.stock.pickupOfficeStationID) {
    const moved = require("./playerBotCorpShipStockRuntime").pickUp(operation, bot);
    kit.record(operation, `Picked up ${moved} units of the corporation's goods at ${operation.sourceStationID}.`);
    if (!moved) return kit.finish(operation, "Stock haul: the corporation's goods were no longer there; the run is called off.");
    operation.stage = "load";
    kit.save(operation);
  }
  if (operation.stage === "buy") {
    const progressed = await buyNext(operation, bot, kit);
    if (progressed === "blocked") return undefined;
    kit.save(operation);
    if (nextItem(operation)) return { delayMs: STEP_DELAY_MS };
    if (!(operation.items || []).some((item) => Number(item.bought) > 0)) {
      if (operation.deal) { try { require("./playerBotTradeDealsRuntime").releaseOrder(operation.deal); } catch (_) { /* stays assigned until it goes stale */ } }
      return kit.finish(operation, "Trade run: nothing worth hauling could be bought; the run is called off.");
    }
    operation.stage = "load";
    kit.save(operation);
  }
  if (operation.stage === "load") {
    for (const item of operation.items) {
      if (!(Number(item.bought) > 0)) continue;
      for (const stack of inventory.listHangar(bot, operation.sourceStationID, item.typeID)) {
        if (operation.deal?.fromCorpStock && !item.pickups.some(row => row.haulItemID === stack.itemID)) continue;
        const loaded = inventory.loadToCargo(bot, stack.itemID);
        if (!loaded || !loaded.success) {
          if (operation.deal?.fromCorpStock) return kit.block(operation, "review", "Could not load the trade-deal stock.");
          break;
        }
      }
    }
    operation.stage = "to-market";
    kit.record(operation, `Loaded ${Math.round(Number(operation.volume || 0)).toLocaleString("en-US")} m³ of goods; hauling to the hub ${operation.hubStationID}.`);
    kit.save(operation);
    return { delayMs: STEP_DELAY_MS };
  }
  if (operation.stage === "to-market") {
    const step = await kit.travelToStation(operation, bot, operation.hubStationID);
    if (step) return step;
    inventory.unloadCargo(bot);
    operation.stage = operation.arbitrage === true ? "sell" : "list";
    kit.save(operation);
  }
  if (operation.stage === "sell") {
    const trade = deps.trade();
    let soldNow = 0;
    let listedNow = 0;
    let proceedsNow = 0;
    let hasMoreChunks = false;
    for (const item of operation.items) {
      if (!(Number(item.bought) > 0)) continue;
      const minSellPrice = Math.max(0.01, Number(item.minSellPrice) || round(Number(item.referencePrice) * 1.05));
      for (const stack of inventory.listHangar(bot, operation.hubStationID, item.typeID)) {
        const units = inventory.unitsOf(stack);
        if (units <= 0) continue;
        const chunk = Math.min(units, MAX_TRADE_QUANTITY);
        let result = null;
        const sellCorpOpts = operation.villagerCorpArbitrage === true && positive(operation.corporationID)
          ? { corporationID: positive(operation.corporationID), walletDivision: 1 }
          : {};
        if (positive(item.targetOrderID) && typeof trade.sell === "function") {
          result = await trade.sell(bot.characterName, stack.itemID, chunk, minSellPrice, {
            targetOrderID: positive(item.targetOrderID),
            fundedRegionalOrder: true,
            ...sellCorpOpts,
          });
        }
        if ((!result || !result.success || !(Number(result.sold) > 0)) && typeof trade.sell === "function") {
          result = await trade.sell(bot.characterName, stack.itemID, chunk, minSellPrice, sellCorpOpts);
        }
        if (result && result.success && Number(result.sold) > 0) {
          soldNow += Number(result.sold);
          proceedsNow += Number(result.credited || 0);
          if (units > Number(result.sold)) {
            hasMoreChunks = true;
            break;
          }
          continue;
        }
        // Fallback: list at profitable price if the target buy order vanished before arrival (never create personal sell orders in Villager mode).
        if (operation.villagerCorpArbitrage === true) {
          kit.record(operation, `Skipped personal listing fallback for ${describeType(item.typeID)} in Villager mode.`);
          continue;
        }
        const fallbackPrice = Math.max(minSellPrice, round(Number(item.referencePrice) * MARKUP));
        const listed = await trade.listSellOrder(bot.characterName, stack.itemID, units, fallbackPrice, LISTING_DAYS);
        if (listed && listed.success) {
          listedNow += Number(listed.listed || 0) + Number(listed.sold || 0);
        } else {
          kit.record(operation, `Could not sell or list ${describeType(item.typeID)}: ${String(listed && listed.message || "refused").slice(0, 120)}`);
        }
      }
      if (hasMoreChunks) break;
    }
    operation.unitsSold = Number(operation.unitsSold || 0) + soldNow;
    operation.unitsListed = Number(operation.unitsListed || 0) + listedNow;
    operation.proceeds = round(Number(operation.proceeds || 0) + proceedsNow);
    kit.save(operation);
    if (hasMoreChunks) return { delayMs: STEP_DELAY_MS };
    const netProfit = round(Number(operation.proceeds || 0) - Number(operation.spent || 0));
    return kit.finish(
      operation,
      `Arbitrage trade run done: sold ${operation.unitsSold} unit(s) (listed ${operation.unitsListed}) at ${operation.hubStationID}; proceeds ${Number(operation.proceeds || 0).toFixed(2)} ISK, cost ${Number(operation.spent || 0).toFixed(2)} ISK, net ${netProfit.toFixed(2)} ISK.`,
    );
  }
  if (operation.stage === "list" && operation.deal) {
    // A trade partner's order: handed to the buyer corporation, not listed.
    return require("./playerBotTradeDealsRuntime").deliver(operation, bot, kit);
  }
  if (operation.stage === "list") {
    const trade = deps.trade();
    let listed = 0;
    let value = 0;
    for (const item of operation.items) {
      if (!(Number(item.bought) > 0)) continue;
      const price = round(Number(item.referencePrice) * MARKUP);
      for (const stack of inventory.listHangar(bot, operation.hubStationID, item.typeID)) {
        const units = inventory.unitsOf(stack);
        if (units <= 0) continue;
        const result = await trade.listSellOrder(bot.characterName, stack.itemID, units, price, LISTING_DAYS);
        if (!result || !result.success) {
          kit.record(operation, `Could not list ${describeType(item.typeID)}: ${String(result && result.message || "refused").slice(0, 120)}`);
          continue;
        }
        listed += Number(result.listed || 0) + Number(result.sold || 0);
        value += units * price;
      }
    }
    operation.unitsListed = listed;
    if (tradeHubPlanCache && tradeHubPlanCache.byHub) {
      tradeHubPlanCache.byHub.delete(positive(operation.hubStationID));
    }
    return kit.finish(operation, `Trade run done: ${listed} units listed at ${operation.hubStationID} (worth about ${round(value).toFixed(2)} ISK; cost ${Number(operation.spent || 0).toFixed(2)} ISK).`);
  }
  return kit.block(operation, "blocked", `Unknown trade run stage ${operation.stage}.`);
}

module.exports = {
  FITS_TO_STOCK,
  MARKUP,
  STAPLES,
  advance,
  planArbitrageRun,
  planTradeRun,
  planPlayerCorpMarketHaul,
  planFactionBuybackHaul,
  hasActivePlayerCorpMarketHaul,
  hasActiveFactionBuybackHaul,
  prewarmHubPlans,
  _testing: { deps, buyNext, cheapestSource, clearHubPlanCache },
};
