"use strict";

const catalog = require("./data/bot-progression-fits.json");
const combatBudget = [4_000_000, 12_000_000, 60_000_000, 160_000_000, 500_000_000];
const combatProfit = [0, 3_000_000, 15_000_000, 80_000_000, 250_000_000];
const VENTURE_TYPE_ID = 32880;
const VENTURE_KIT_BUDGET = 3_000_000;
const miningBudget = [VENTURE_KIT_BUDGET, 60_000_000, 600_000_000];
const miningProfit = [0, 0, 150_000_000];
const MINING_HULL_IDS = new Set([32880, 17480, 17478, 17476, 22548, 22546, 22544, 42244, 28606]);
const SLOT_BASES = Object.freeze({ high: 27, mid: 19, low: 11, rig: 92 });

function fallback(base) {
  const fromCatalog = catalog.variants[base] || [];
  let extra = 0;
  try {
    const sub = require("./playerBotFitProgression").T2_TO_T1_SUBSTITUTION;
    if (sub && sub[base]) extra = Number(sub[base]);
  } catch (_) {}
  if (extra > 0 && !fromCatalog.includes(extra)) return [...fromCatalog, extra];
  return fromCatalog;
}

function ensureFitSlotPlan(rung) {
  if (!rung) return [];
  if (Array.isArray(rung.fitSlotPlan) && rung.fitSlotPlan.length) return rung.fitSlotPlan;
  const fitting = require("../fitting/liveFittingState");
  const nextFlag = { ...SLOT_BASES };
  const plan = [];
  for (const rawID of (rung.moduleTypeIDs || [])) {
    const typeID = Number(rawID);
    if (!(typeID > 0)) continue;
    const family = fitting.getRequiredSlotFamily(typeID) || "high";
    const flagID = nextFlag[family] ?? 27;
    nextFlag[family] = flagID + 1;
    plan.push({ typeID, flagID, family });
  }
  return plan;
}
const rungCache = new Map();
const techTwoDrones = new Map([[2454, 2456], [2486, 2488]]);

function routes(role, raceID) {
  return catalog.fittings.filter(fit => fit.role === role && (raceID === undefined || fit.raceID === undefined || fit.raceID === raceID));
}

function getRungs(role, raceID) {
  const key = role + ":" + raceID;
  if (rungCache.has(key)) return rungCache.get(key);
  const selected = routes(role, raceID);
  if (!selected.length) return [];
  const fitting = require("../fitting/liveFittingState");
  const rungs = selected.map(fit => {
    const budget = role === "mining" ? miningBudget : combatBudget;
    const profit = role === "mining" ? miningProfit : combatProfit;
    const limits = role === "security" ? require("./playerBotFitProgression").COMBAT_TIERS[fit.tier] : null;
    const minBalance = fit.minBalance ?? budget[fit.tier - 1] ?? limits?.minBalance;
    const minEarnedProfit = fit.minEarnedProfit ?? profit[fit.tier - 1] ?? limits?.minEarnedProfit;
    if (!Number.isFinite(minBalance) || !Number.isFinite(minEarnedProfit) || (role === "security" && !limits)) {
      throw new Error(`Invalid progression tier ${fit.tier} for ${fit.name} (${role})`);
    }
    return {
      ...fit,
      progressionFit: true,
      minBalance,
      minEarnedProfit,
      ...(limits && {
        maxSiteDifficulty: limits.maxSiteDifficulty,
        maxWaveHostiles: limits.maxWaveHostiles,
        maxWaveThreatScore: limits.maxWaveThreatScore,
        maxSiteWaves: limits.maxSiteWaves,
      }),
      moduleTypeIDs: fit.slots.map(([id]) => id),
      fitSlotPlan: fit.slots.map(([typeID, flagID]) => ({ typeID, flagID, family: fitting.getRequiredSlotFamily(typeID) })),
      fitCargoPlan: fit.cargo.map(([typeID, quantity, flagID]) => ({ typeID, quantity, ...(flagID && { flagID }) })),
    };
  });
  rungCache.set(key, rungs);
  return rungs;
}

function isProgressionHull(hullID, role) {
  if (role === "mining" && MINING_HULL_IDS.has(Number(hullID))) return true;
  return catalog.fittings.some(fit => fit.role === role && fit.hullTypeID === Number(hullID));
}

function onlineSlots(fitted, plan, isOnline) {
  const byFlag = new Map(fitted.filter(isOnline).map(item => [Number(item.flagID), item]));
  return plan.map(slot => {
    const actual = byFlag.get(slot.flagID);
    const typeID = Number(actual?.typeID);
    return typeID === slot.typeID || fallback(slot.typeID).includes(typeID) ? actual : null;
  });
}

function chooseSlots(plan, options) {
  const byType = new Map();
  for (const [index, slot] of plan.entries()) {
    if (!byType.has(slot.typeID)) byType.set(slot.typeID, []);
    byType.get(slot.typeID).push(index);
  }
  const groups = [...byType].map(([base, indices]) => {
    const candidates = [...fallback(base), base].filter(id => options.compatible(base, id)).map(id => ({
      id, cost: options.cost(id, indices.length),
    })).filter(candidate => Number.isFinite(candidate.cost));
    return { indices, candidates, minimum: Math.min(...candidates.map(candidate => candidate.cost)) };
  });
  let reserve = groups.reduce((sum, group) => sum + group.minimum, 0);
  if (reserve > options.budget) return null;
  const resolved = plan.map(slot => ({ ...slot }));
  let remaining = options.budget;
  for (const group of groups) {
    reserve -= group.minimum;
    const pick = group.candidates.find(({id, cost}) => {
      if (cost + reserve > remaining + 1e-6) return false;
      const candidate = resolved.map((slot, index) =>
        group.indices.includes(index) ? { ...slot, typeID: id } : slot);
      return options.valid(candidate);
    });
    if (!pick) return null;
    for (const index of group.indices) resolved[index].typeID = pick.id;
    remaining -= pick.cost;
  }
  return resolved;
}

function quoteCost(offers, quantity) {
  let needed = Math.max(0, quantity);
  let cost = 0;
  for (const offer of [...offers].sort((a, b) => a.price - b.price)) {
    const units = Math.min(needed, Number(offer.quantity));
    if (!(units > 0 && Number(offer.price) > 0)) continue;
    needed -= units;
    cost += units * Number(offer.price);
  }
  return needed > 0 ? Infinity : cost;
}

function resolveAtStation(operation, bot, inventory, budget) {
  const fitting = require("../fitting/liveFittingState");
  const registry = require("../inventory/itemTypeRegistry");
  const economy = require("./playerBotEconomyRuntime");
  const { getCachedCharacterSkillMap } = require("../skills/skillState");
  const stationID = Number(operation.marketStationID);
  const hull = registry.resolveItemByTypeID(operation.hullTypeID);
  const id = Number(bot.characterID);
  const skillMap = getCachedCharacterSkillMap(id);
  const ship = { ...hull, itemID: Number.MAX_SAFE_INTEGER - 100, ownerID: id };
  const stock = new Map();
  const shared = require("./playerBotVillagerEconomyRuntime").enabled() ? require("./playerBotIndustryStock") : null;
  const cost = (typeID, quantity) => {
    if (!stock.has(typeID)) {
      const offers = economy.listSellOffers(typeID).filter(row =>
        Number(row.stationID) === stationID && Number(row.ownerID) !== id);
      stock.set(typeID, { offers, owned: inventory.countHangar(bot, stationID, typeID) +
        (shared?.isSupplyType(typeID) ? shared.countIssueStock(bot, stationID, typeID) || 0 : 0) });
    }
    const { offers, owned } = stock.get(typeID);
    return quoteCost(offers, quantity - owned);
  };
  const drones = new Map();
  for (const type of operation.droneTypeIDs) drones.set(type, (drones.get(type) || 0) + 1);
  for (const [typeID, qty] of [
    ...(operation.replenishOnly ? [] : [[operation.hullTypeID, 1]]),
    ...drones,
    ...operation.fitCargoPlan.map(({ typeID, quantity }) => [typeID, quantity]),
  ]) budget -= cost(Number(typeID), qty);
  const options = {
    budget, cost,
    compatible(base, candidate) {
      const plannedCharges = operation.fitCargoPlan.filter(({ typeID }) =>
        fitting.isChargeCompatibleWithModule(base, typeID));
      return fitting.getRequiredSlotFamily(base) === fitting.getRequiredSlotFamily(candidate) &&
        fitting.getMissingRequiredSkills(id, candidate).length === 0 &&
        plannedCharges.every(({ typeID }) => fitting.isChargeCompatibleWithModule(candidate, typeID));
    },
    valid(plan) {
      const fittedItems = [];
      for (const slot of plan) {
        const item = {
          ...registry.resolveItemByTypeID(slot.typeID),
          itemID: ship.itemID + slot.flagID, ownerID: id, flagID: slot.flagID, locationID: ship.itemID,
          stacksize: 1, quantity: -1, moduleState: { online: true },
        };
        if (!fitting.validateFitForShip(id, ship, item, slot.flagID, fittedItems).success) return false;
        fittedItems.push(item);
      }
      const result = fitting.buildShipResourceState(id, ship, {
        fittedItems, skillMap, includeActiveImplantModifiers: false, hiddenModifierItems: [],
      });
      return result.cpuLoad <= result.cpuOutput && result.powerLoad <= result.powerOutput &&
        result.upgradeLoad <= result.upgradeCapacity;
    },
  };
  const slots = chooseSlots(operation.fitSlotPlan, options);
  if (!slots) return null;
  const demand = require("./playerBotProductionDemand");
  const byBase = new Map();
  const selected = new Map();
  for (const [index, slot] of operation.fitSlotPlan.entries()) {
    if (!byBase.has(slot.typeID)) byBase.set(slot.typeID, []);
    byBase.get(slot.typeID).push(index);
    selected.set(slots[index].typeID, (selected.get(slots[index].typeID) || 0) + 1);
  }
  let remaining = budget - [...selected].reduce((sum, [typeID, units]) => sum + cost(typeID, units), 0);
  for (const [base, indices] of byBase) {
    const wanted = fallback(base).find(candidate => Number(fitting.getTypeAttributeValue(candidate, "techLevel")) === 2 &&
      options.compatible(base, candidate));
    if (!wanted || wanted === slots[indices[0]].typeID) continue;
    const replacement = slots.map((slot, index) => indices.includes(index) ? { ...slot, typeID: wanted } : slot);
    if (options.valid(replacement)) demand.recordReplenishment(id, stationID, wanted, indices.length);
  }
  const upgradedDrones = new Map();
  for (const [base, units] of drones) {
    const wanted = techTwoDrones.get(base);
    if (!wanted || fitting.getMissingRequiredSkills(id, wanted).length) continue;
    const extra = cost(wanted, units) - cost(base, units);
    if (extra > remaining) demand.recordReplenishment(id, stationID, wanted, units);
    else {
      remaining -= extra;
      upgradedDrones.set(base, wanted);
    }
  }
  return { slots, droneTypeIDs: operation.droneTypeIDs.map(typeID => upgradedDrones.get(typeID) || typeID) };
}

module.exports = {
  VENTURE_TYPE_ID,
  getRungs, isProgressionHull, onlineSlots, resolveAtStation, quoteCost, ensureFitSlotPlan,
  _testing: { chooseSlots, quoteCost, ensureFitSlotPlan },
};
