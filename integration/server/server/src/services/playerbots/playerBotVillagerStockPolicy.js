"use strict";

const snapshot = require("./data/villager-v2-prices.json");
const MINERALS = { 34: 1000, 35: 300, 36: 100, 37: 30, 38: 5, 39: 2, 40: 1, 11399: 1 };
const SALVAGE = {
  "Malfunctioning Shield Emitter": 40, "Burned Logic Circuit": 40, "Charred Micro Circuit": 30,
  "Ward Console": 20, "Intact Shield Emitter": 10, "Logic Circuit": 10, "Armor Plates": 40,
  "Tripped Power Circuit": 40, "Alloyed Tritanium Bar": 30, "Tangled Power Conduit": 20,
  "Intact Armor Plates": 10, "Power Circuit": 10, "Smashed Trigger Unit": 25, "Fried Interface Circuit": 25,
  "Broken Drone Transceiver": 20, "Melted Capacitor Console": 20, "Contaminated Lorentz Fluid": 20,
  "Contaminated Nanite Compound": 15,
};
const RESERVE = 1_000_000_000;
let salvageByID;

function reserveTargets(deliveredRuns) {
  const scale = Math.min(10, Math.max(1, 1 + Math.floor((Number(deliveredRuns) || 0) / 25)));
  if (!salvageByID) {
    const registry = require("../inventory/itemTypeRegistry");
    salvageByID = Object.fromEntries(Object.entries(SALVAGE).flatMap(([name, count]) => {
      const { match } = registry.resolveItemByName(name) || {};
      return match?.typeID ? [[match.typeID, count]] : [];
    }));
  }
  return Object.fromEntries([
    ...Object.entries(MINERALS).map(([id, units]) => [id, units * 100 * scale]),
    ...Object.entries(salvageByID).map(([id, units]) => [id, units * scale]),
  ]);
}

function estimate(typeID, sales, ownCorporation, resolveCorporation, minimumSample = 3) {
  const external = sales.filter(row => Number(row.typeID) === Number(typeID) && row.price > 0 && row.quantity > 0)
    .filter(row => {
      const buyer = resolveCorporation(row.buyerID);
      const seller = resolveCorporation(row.sellerID);
      return buyer && seller && buyer !== seller && (buyer === ownCorporation || seller === ownCorporation);
    });
  if (external.length >= minimumSample) {
    const sorted = external.slice().sort((a, b) => a.price - b.price);
    const halfway = sorted.reduce((total, row) => total + Number(row.quantity), 0) / 2;
    let seen = 0;
    const match = sorted.find(row => (seen += Number(row.quantity)) >= halfway);
    return { price: Number(match.price), samples: external.length, source: "external trades" };
  }
  return { price: (Number(snapshot.prices[typeID]) || 0) * 2, samples: external.length,
    source: snapshot.prices[typeID] ? snapshot.timestamp : null };
}

function valuation(typeID, corporationID) {
  const characters = require("../character/characterState");
  const corps = require("../corporation/corporationState");
  const wallet = require("../corporation/corpWalletState");
  const ledger = wallet.getCorporationMarketTransactions(corporationID, { accountKey: 1000 });
  const resolve = id => {
    const corp = corps.getCorporationRecord(Number(id));
    if (corp?.isNPC === false) return Number(id);
    const character = characters.peekCharacterRecord(Number(id));
    return character && !character.deletedAt ? Number(character.corporationID) || -Number(id) : 0;
  };
  return estimate(typeID, ledger, corporationID, resolve);
}

function externalAsk(offers, stationID, corporationID) {
  let stationRegionID = 0;
  try {
    const world = require("../../space/worldData");
    const loc = world.getStationByID(stationID) || (typeof world.getStructureByID === "function" ? world.getStructureByID(stationID) : null);
    stationRegionID = Number(loc && loc.regionID) || 0;
  } catch (_) {
    stationRegionID = 0;
  }
  let regionBest = Infinity;
  let jitaBest = Infinity;
  for (const row of offers || []) {
    if (Number(row.ownerID) === corporationID || !(row.quantity > 0 && row.price > 0)) continue;
    const price = Number(row.price);
    const sameRegion = stationRegionID > 0
      ? Number(row.regionID) === stationRegionID
      : Number(row.stationID) === Number(stationID);
    if (sameRegion && price < regionBest) regionBest = price;
    if ((Number(row.stationID) === 60003760 || Number(row.solarSystemID) === 30000142) && price < jitaBest) {
      jitaBest = price;
    }
  }
  return Number.isFinite(regionBest) ? regionBest : jitaBest;
}

function askPrice(typeID, stationID, corporationID) {
  const lowest = externalAsk(require("./playerBotEconomyRuntime").listSellOffers(typeID), stationID, corporationID);
  const price = Number.isFinite(lowest) ? lowest * 0.95 : valuation(typeID, corporationID).price;
  return price > 0 ? require("../market/marketRules").roundOrderPriceToTick(price, true) : 0;
}

const EXCESS_SELL_TRIGGER_RATIO = 1.2;

function surplus({ units, committed = 0, reserve = 0, equipment = false, cash = RESERVE }) {
  const floor = Math.max(Number(equipment), cash < RESERVE ? 0 : reserve);
  const available = Math.max(0, units - committed);
  if (floor > 0 && available < Math.ceil(floor * EXCESS_SELL_TRIGGER_RATIO)) return 0;
  return Math.max(0, available - floor);
}

function saleDecision({ quote, units, price, salesTax = 0.075, freight = 0, fees = 0, valueOf }) {
  const recover = (quote?.recoverables || []).reduce((value, row) => value + Number(row.client) * (valueOf(row.typeID) || 0), 0)
    - (Number(quote?.totalISKCost) || 0);
  const sale = Math.max(0, price * units * (1 - salesTax) - freight - fees);
  return { sell: recover <= sale || recover <= 0, recover, sale, quantity: quote?.quantityToProcess || 0 };
}

function limits(corporationID) {
  const chain = require("./playerBotIndustryChainRuntime").getPlan(corporationID);
  const cash = require("../corporation/corpWalletState").getCorporationWalletBalance(corporationID, 1000);
  const committed = {};
  for (const job of chain?.jobs || []) {
    if (!["queued", "claimed"].includes(job.status) || job.industryJobID) continue;
    for (const row of job.materials || []) committed[row.typeID] = (committed[row.typeID] || 0) + Number(row.quantity);
  }
  const nativeJobs = require("../industry/industryRuntimeState").listJobsByOwner(corporationID, true);
  const deliveredRuns = nativeJobs.reduce((total, job) => total +
    (Number(job.status) === 101 && Number(job.activityID) === 1 ? Number(job.runs) || 0 : 0), 0);
  const reserve = reserveTargets(deliveredRuns);
  for (const [type, units] of Object.entries(chain?.reserve || {})) reserve[type] = Math.max(reserve[type] || 0, units);
  return { committed, reserve, cash };
}

module.exports = { RESERVE, reserveTargets, valuation, estimate, externalAsk, askPrice, surplus, saleDecision, limits };
