"use strict";

const catalog = require("./data/bot-progression-fits.json");
const replenishment = new Map();
const ventureKits = new Map();
const replenishmentWindowMs = 6 * 60 * 60 * 1_000;
const seedTargets = new Map();

for (const fit of catalog.fittings) {
  const counts = new Map();
  for (const typeID of [fit.hullTypeID, ...fit.slots.map(([id]) => id), ...fit.droneTypeIDs]) {
    counts.set(typeID, (counts.get(typeID) || 0) + 1);
  }
  for (const [typeID, count] of fit.cargo) counts.set(typeID, (counts.get(typeID) || 0) + count);
  for (const [typeID, count] of counts) seedTargets.set(typeID, Math.max(count, seedTargets.get(typeID) || 0));
}

function recordReplenishment(botID, stationID, typeID, units, now = Date.now()) {
  if (!(Number(stationID) > 0 && Number(botID) > 0 && Number(typeID) > 0 && units > 0)) return;
  const key = `${botID}:${typeID}`;
  const previous = replenishment.get(key);
  const quantity = previous?.stationID === stationID && previous.until > now ? previous.units : 0;
  replenishment.set(key, { stationID, typeID, units: Math.max(units, quantity), until: now + replenishmentWindowMs });
}

function recordVentureKitDemand(botID, stationID, needs, now = Date.now()) {
  if (!needs.length) return ventureKits.delete(botID);
  ventureKits.set(botID, { stationID, needs, until: now + replenishmentWindowMs });
}

function clearVentureKitDemand(botID) {
  ventureKits.delete(botID);
}

function clearReplenishment(botID, typeID) {
  replenishment.delete(`${botID}:${typeID}`);
}

function corporationTargets(members, now = Date.now()) {
  const live = require("../character/characterState");
  const store = require("../inventory/itemStore");
  const registry = require("../inventory/itemTypeRegistry");
  const fit = require("../fitting/liveFittingState");
  const targets = new Map();
  const memberIDs = new Set(members.map(bot => Number(bot.characterID)));
  const add = (typeID, units) => {
    if (typeID > 0 && units > 0) targets.set(typeID, (targets.get(typeID) || 0) + units);
  };
  const isBasic = (id) => Number(fit.getTypeAttributeValue(id, "techLevel") || 1) <= 1;
  for (const id of memberIDs) {
    const pilot = live.peekCharacterRecord(id);
    const hull = registry.resolveItemByTypeID(Number(pilot?.shipTypeID));
    if (!pilot?.shipID || !hull || Number(hull.groupID) === 29) continue;
    if (isBasic(hull.typeID)) add(hull.typeID, 0.2);
    for (const item of store.listCharacterItems(id, { locationID: pilot.shipID })) {
      if (fit.isFittedModuleItem(item) && isBasic(item.typeID)) add(Number(item.typeID), 0.2);
      if (Number(item.categoryID) === 18 && isBasic(item.typeID)) add(Number(item.typeID), 1);
    }
    const baseline = catalog.fittings.find(entry => entry.hullTypeID === hull.typeID);
    for (const [typeID, units] of baseline?.cargo || []) {
      if (Number(registry.resolveItemByTypeID(typeID)?.categoryID) === 8 || typeID === 16272) add(typeID, units * 0.2);
    }
  }
  const requested = new Map();
  for (const [key, row] of replenishment) {
    if (row.until <= now) replenishment.delete(key);
    else if (memberIDs.has(Number(key.split(":")[0])) && isBasic(row.typeID)) {
      requested.set(row.typeID, (requested.get(row.typeID) || 0) + row.units);
    }
  }
  for (const [typeID, units] of requested) targets.set(typeID, Math.max(units, targets.get(typeID) || 0));
  return [...targets].map(([typeID, units]) => ({ typeID, units: Math.ceil(units), reason: "doctrine",
    priority: requested.get(typeID) || 0 })).sort((a, b) => b.priority - a.priority || a.typeID - b.typeID);
}

function lockMarkup(backlog, random = Math.random) {
  const pressure = Math.min(1, Math.max(0, Number(backlog) || 0) / 30);
  return Math.round((0.1 + 0.9 * (pressure * 0.8 + (1 - pressure * 0.8) * random())) * 100) / 100;
}

function chooseSupply(quantity, unitBuildCost, markup, offers) {
  const cap = unitBuildCost > 0 ? unitBuildCost * (1 + markup) : Infinity;
  const buy = [];
  let remaining = quantity;
  for (const offer of offers.slice().sort((a, b) => a.deliveredUnit - b.deliveredUnit || a.stationID - b.stationID)) {
    const units = Math.min(remaining, Number(offer.quantity) || 0);
    if (units <= 0 || !(offer.deliveredUnit > 0) || offer.deliveredUnit > cap) continue;
    buy.push({ ...offer, quantity: units, maxPrice: Math.floor((cap === Infinity ? offer.price : cap - (offer.deliveredUnit - offer.price)) * 100) / 100 });
    remaining -= units;
  }
  return { buy, build: remaining, cap: Number.isFinite(cap) ? cap : null };
}

function landedOffers(corporationID, stationID, typeID, quantity, options = {}) {
  const economy = require("./playerBotEconomyRuntime");
  const world = require("../../space/worldData");
  const region = require("./playerBotRegionPolicy");
  const home = require("./playerBotHomeBaseRuntime");
  const transport = require("./playerBotRegionalMarketRuntime");
  const type = require("../inventory/itemTypeRegistry").resolveItemByTypeID(typeID);
  const destination = world.getStationByID(stationID) || world.getStructureByID?.(stationID);
  if (!destination || !type) return [];
  const candidates = [];
  for (const offer of economy.listSellOffers(typeID, options)) {
    if (Number(offer.ownerID) === corporationID || !(offer.quantity > 0 && offer.price > 0)) continue;
    const source = world.getStationByID(offer.stationID) || world.getStructureByID?.(offer.stationID);
    if (!source || !region.isSystemAllowed(source.solarSystemID)) continue;
    const hops = home.jumpsBetween(source.solarSystemID, destination.solarSystemID);
    if (!Number.isFinite(hops)) continue;
    const volume = require("../inventory/itemStore").getPackagedVolumeForType(typeID, type);
    const available = Math.min(Number(offer.quantity), offer.stationID === stationID ? Infinity :
      Math.floor((options.holdCapacity || 8000) / Math.max(0.01, volume)));
    const units = Math.min(quantity, available);
    if (units <= 0) continue;
    const freight = offer.stationID === stationID ? 0 : transport.tripCost(hops, units * volume) / units;
    candidates.push({ stationID: Number(offer.stationID), quantity: available, price: Number(offer.price), deliveredUnit: Number(offer.price) + freight, ...(options.includeHops ? { hops } : {}) });
  }
  return candidates;
}

function demandAt(stationID, cycles, currentID, now = Date.now()) {
  const economy = require("./playerBotEconomyRuntime");
  const requested = new Map();
  for (const [key, row] of replenishment) {
    if (row.until <= now) replenishment.delete(key);
    else if (row.stationID === stationID) requested.set(row.typeID, (requested.get(row.typeID) || 0) + row.units);
  }
  const kitsRequested = new Map();
  for (const [botID, kit] of ventureKits) {
    if (kit.until <= now) ventureKits.delete(botID);
    else if (kit.stationID === stationID) {
      for (const { typeID, quantity } of kit.needs) {
        kitsRequested.set(typeID, (kitsRequested.get(typeID) || 0) + quantity);
      }
    }
  }
  const inProduction = new Map();
  const { getBlueprintDefinitionByTypeID } = require("../industry/industryStaticData");
  for (const cycle of cycles) {
    if (cycle.characterID === currentID || cycle.stationID !== stationID || !cycle.productTypeID ||
        cycle.ledger?.unitsProduced || cycle.deliverTo) continue;
    const batchSize = getBlueprintDefinitionByTypeID(cycle.blueprintTypeID)?.activities?.manufacturing?.products?.[0]?.quantity || 1;
    inProduction.set(cycle.productTypeID, (inProduction.get(cycle.productTypeID) || 0) + cycle.runs * batchSize);
  }
  const missing = new Map();
  const venture = new Map();
  for (const typeID of new Set([...seedTargets.keys(), ...requested.keys(), ...kitsRequested.keys()])) {
    const kitTarget = kitsRequested.get(typeID) || 0;
    const target = Math.max(seedTargets.get(typeID) || 0, requested.get(typeID) || 0, kitTarget);
    const listed = economy.listSellOffers(typeID).reduce((total, row) =>
      Number(row.stationID) === stationID ? total + Number(row.quantity || 0) : total, 0);
    const supply = listed + (inProduction.get(typeID) || 0);
    missing.set(typeID, Math.max(0, target - supply));
    if (kitTarget > supply) venture.set(typeID, kitTarget - supply);
  }
  return { missing, venture };
}

function lotCost(offers, units) {
  if (units <= 0) return 0;
  let cost = 0;
  let remaining = units;
  for (const row of offers.filter(offer => offer.quantity > 0 && offer.price > 0).sort((a, b) => a.price - b.price)) {
    const filled = Math.min(remaining, Number(row.quantity));
    cost += filled * Number(row.price);
    remaining -= filled;
    if (remaining <= 0) return cost;
  }
  return null;
}

function quoteInputs(materials, stationID, options) {
  const economy = require("./playerBotEconomyRuntime");
  let value = 0;
  for (const { typeID, quantity } of materials) {
    if (!(quantity > 0)) continue;
    const offers = economy.listSellOffers(Number(typeID), options);
    const jita = lotCost(offers.filter(row => economy.isJitaStation(row.stationID)), quantity);
    const local = lotCost(offers.filter(row => row.stationID === stationID), quantity);
    const regional = lotCost(offers.filter(row => !economy.isJitaStation(row.stationID)), quantity);
    if (options?.requireJita && jita === null) return null;
    const importPrice = jita === null ? null
      : Math.max(jita, (require("./playerBotRegionalMarketRuntime").priceCeiling(typeID, stationID) || 0) * quantity);
    const replacement = local === null ? importPrice ?? regional
      : importPrice === null ? local : Math.min(local, importPrice);
    if (replacement === null) return null;
    value += replacement;
  }
  return value;
}

function fundedMineralsAt(stationID) {
  const demand = new Map();
  for (const cycle of require("./playerBotIndustryCycleRuntime").listActiveCycleRecords()) {
    if (cycle.stationID !== stationID || cycle.stage !== "acquire-materials" ||
        !cycle.materialDeficits || !(cycle.maxSpend > 0)) continue;
    for (const [key, units] of Object.entries(cycle.materialDeficits)) {
      const typeID = Number(key);
      if (typeID >= 34 && typeID <= 40) demand.set(typeID, (demand.get(typeID) || 0) + units);
    }
  }
  return demand;
}

module.exports = { demandAt, lotCost, quoteInputs, recordReplenishment, clearReplenishment, recordVentureKitDemand,
  clearVentureKitDemand, fundedMineralsAt, corporationTargets, lockMarkup, chooseSupply, landedOffers };
