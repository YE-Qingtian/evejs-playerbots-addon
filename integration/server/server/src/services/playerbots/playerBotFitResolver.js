"use strict";

const catalog = require("./data/bot-progression-fits.json");
const combatBudget = [4_000_000, 12_000_000, 60_000_000, 160_000_000, 500_000_000];
const combatProfit = [0, 3_000_000, 15_000_000, 80_000_000, 250_000_000];
const VENTURE_TYPE_ID = 32880;
const VENTURE_KIT_BUDGET = 3_000_000;
const miningBudget = [VENTURE_KIT_BUDGET, 60_000_000, 600_000_000];
const miningProfit = [0, 0, 150_000_000];
const MINING_HULL_IDS = new Set([32880, 17480, 17478, 17476, 22548, 22546, 22544, 42244, 28606]);
const SLOT_BASES = Object.freeze({ high: 27, med: 19, low: 11, rig: 92 });

function fallback(base) {
  const fromCatalog = catalog.variants[base] || [];
  const extra = [];
  try {
    // MODULE_SUBSTITUTIONS maps a typeID to its fallback typeIDs (arrays).
    const subs = require("./playerBotFitProgression").MODULE_SUBSTITUTIONS?.[base];
    for (const id of Array.isArray(subs) ? subs : (subs ? [subs] : [])) {
      const typeID = Number(id);
      if (typeID > 0 && !fromCatalog.includes(typeID) && !extra.includes(typeID)) extra.push(typeID);
    }
  } catch (_) {}
  return [...fromCatalog, ...extra];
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
  const selected = catalog.fittings.filter(fit => fit.role === role && (raceID === undefined || fit.raceID === undefined || fit.raceID === raceID));
  if (role === "security" && raceID !== undefined && selected.length) {
    // One doctrine line per race (the line with the most reviewed fits):
    // a pilot climbs a single racial line, not two interleaved doctrines.
    const byDoctrine = new Map();
    for (const fit of selected) {
      const key = fit.doctrine || "";
      byDoctrine.set(key, [...(byDoctrine.get(key) || []), fit]);
    }
    const best = [...byDoctrine.values()].sort((a, b) => b.length - a.length)[0];
    if (best) return best;
  }
  return selected;
}

function tierLimitsFor(fit) {
  const progression = require("./playerBotFitProgression");
  if (fit.role === "security") return progression.COMBAT_TIERS?.[fit.tier] || null;
  if (fit.role === "piracy") return progression.PIRACY_TIERS?.[fit.tier] || null;
  return null;
}

// Category 8 (Charge) items excluding non-ammo utility charges (cap boosters,
// nanite repair paste, reusable scripts) carry ammunition: true so
// ammunitionTypeIDs() and needsAmmunitionOrFighters() restock them.
// Ice products / fuel (category 4) stay non-ammunition cargo.
const NON_AMMO_CHARGE_GROUPS = new Set([
  87, 907, 908, 909, 910, 911, 916, 1153, 1400, 1549, 1551, 1559, 1569, 1701, 1702,
]);
const NON_AMMO_CARGO_FALLBACK_IDS = new Set([
  16272, 16273, 16274, 16275, 17887, 17888, 17889, 28668,
]);
function isAmmunitionCargoType(typeID) {
  const id = Number(typeID) || 0;
  if (!(id > 0)) return false;
  let info = null;
  try {
    info = require("../inventory/itemTypeRegistry").resolveItemByTypeID(id);
  } catch (_) { info = null; }
  if (info && Number(info.categoryID) > 0) {
    return Number(info.categoryID) === 8 && !NON_AMMO_CHARGE_GROUPS.has(Number(info.groupID));
  }
  return !NON_AMMO_CARGO_FALLBACK_IDS.has(id);
}

const materializedCache = new Map();
function materializeFit(fit) {
  if (materializedCache.has(fit.id)) return materializedCache.get(fit.id);
  let fitting = null;
  try { fitting = require("../fitting/liveFittingState"); } catch (_) { fitting = null; }
  const familyForSlot = (typeID, flagID) => {
    const family = fitting?.getRequiredSlotFamily?.(typeID);
    if (family) return family;
    const flag = Number(flagID) || 0;
    return flag >= 92 ? "rig" : flag >= 27 ? "high" : flag >= 19 ? "med" : "low";
  };
  const limits = tierLimitsFor(fit);
  const budget = fit.role === "mining" ? miningBudget : combatBudget;
  const profit = fit.role === "mining" ? miningProfit : combatProfit;
  const minBalance = fit.minBalance ?? limits?.minBalance ?? budget[fit.tier - 1] ?? 10_000_000;
  const minEarnedProfit = fit.minEarnedProfit ?? limits?.minEarnedProfit ?? profit[fit.tier - 1] ?? 0;
  if (!Number.isFinite(minBalance) || !Number.isFinite(minEarnedProfit) ||
      ((fit.role === "security" || fit.role === "piracy") && !limits)) {
    throw new Error(`Invalid progression tier ${fit.tier} for ${fit.name} (${fit.role})`);
  }
  const rung = {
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
    fitSlotPlan: fit.slots.map(([typeID, flagID]) => ({ typeID, flagID, family: familyForSlot(typeID, flagID) })),
    droneTypeIDs: [...(fit.droneTypeIDs || [])],
    fighterTypeIDs: [...(fit.fighterTypeIDs || [])],
    fitCargoPlan: (fit.cargo || []).map(([typeID, quantity, flagID]) => ({
      typeID,
      quantity,
      ...(flagID && { flagID }),
      ...(isAmmunitionCargoType(typeID) && { ammunition: true }),
    })),
  };
  materializedCache.set(fit.id, rung);
  return rung;
}

// Master-fit indexes: by roadmap node key, and by hull for role lookups.
const fitsByNodeKey = new Map();
const fitsByHull = new Map();
for (const fit of catalog.fittings) {
  for (const nodeKey of fit.nodeKeys || []) fitsByNodeKey.set(nodeKey, fit);
  const byHull = fitsByHull.get(fit.hullTypeID) || [];
  byHull.push(fit);
  fitsByHull.set(fit.hullTypeID, byHull);
}

function getMasterFitByNodeKey(nodeKey) {
  const fit = fitsByNodeKey.get(nodeKey);
  return fit ? materializeFit(fit) : null;
}

const ROLE_GROUPS = {
  security: ["security"], piracy: ["piracy"],
  mining: ["mining", "mining-command", "ore-hauler", "salvage"],
  "mining-command": ["mining-command"], "ore-hauler": ["ore-hauler"], salvage: ["salvage"],
  trade: ["trade"], exploration: ["exploration"],
  sovlogi: ["logistics-fleet", "sovereignty", "cyno"],
  sovereignty: ["sovereignty"], cyno: ["cyno"],
  logistics: ["logistics-fleet"], "logistics-fleet": ["logistics-fleet"],
};

function getMasterFitForHull(role, hullTypeID, options = {}) {
  const candidates = fitsByHull.get(Number(hullTypeID)) || [];
  if (!candidates.length) return null;
  const group = ROLE_GROUPS[role] || [role];
  let best = null;
  let bestScore = -Infinity;
  for (const fit of candidates) {
    let score = 0;
    if (group.includes(fit.role)) score += 40;
    if (options.doctrine && fit.doctrine === options.doctrine) score += 20;
    if (options.branch && (fit.branch === options.branch || fit.capitalBranch === options.branch)) score += 10;
    if (options.capitalBranch && fit.capitalBranch === options.capitalBranch) score += 10;
    if (options.raceID !== undefined && fit.raceID === options.raceID) score += 5;
    if (score > bestScore) { bestScore = score; best = fit; }
  }
  return best ? materializeFit(best) : null;
}

function getRungs(role, raceID) {
  const key = role + ":" + raceID;
  if (rungCache.has(key)) return rungCache.get(key);
  const rungs = routes(role, raceID).map(materializeFit);
  rungCache.set(key, rungs);
  return rungs;
}

function isProgressionHull(hullID, role) {
  if (role === "mining" && MINING_HULL_IDS.has(Number(hullID))) return true;
  return catalog.fittings.some(fit => fit.role === role && fit.hullTypeID === Number(hullID));
}

function onlineSlots(fitted, plan, isOnline) {
  const byFlag = new Map(fitted.map(item => [Number(item.flagID), item]));
  return plan.map(slot => {
    const actual = byFlag.get(slot.flagID);
    if (!actual) return null;
    const typeID = Number(actual.typeID);
    if (!(typeID === slot.typeID || fallback(slot.typeID).includes(typeID))) return null;
    // Rigs are passive: fitted in the slot is enough, no online state.
    const passiveRig = slot.family === "rig" || (Number(slot.flagID) >= 92 && Number(slot.flagID) <= 94);
    return passiveRig || isOnline(actual) ? actual : null;
  });
}

function chooseSlots(plan, options) {
  const byType = new Map();
  for (const [index, slot] of plan.entries()) {
    if (!byType.has(slot.typeID)) byType.set(slot.typeID, []);
    byType.get(slot.typeID).push(index);
  }
  const groups = [...byType].map(([base, indices]) => {
    const candidates = [...new Set([...fallback(base), base])].filter(id => options.compatible(base, id)).map(id => ({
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
  const cost = (typeID, quantity) => {
    if (!stock.has(typeID)) {
      const offers = economy.listSellOffers(typeID).filter(row =>
        Number(row.stationID) === stationID && Number(row.ownerID) !== id);
      stock.set(typeID, { offers, owned: inventory.countHangar(bot, stationID, typeID) });
    }
    const { offers, owned } = stock.get(typeID);
    return quoteCost(offers, quantity - owned);
  };
  const drones = new Map();
  for (const type of operation.droneTypeIDs || []) drones.set(type, (drones.get(type) || 0) + 1);
  for (const [typeID, qty] of [
    ...(operation.replenishOnly ? [] : [[operation.hullTypeID, 1]]),
    ...drones,
    ...(operation.fitCargoPlan || []).map(({ typeID, quantity }) => [typeID, quantity]),
  ]) budget -= cost(Number(typeID), qty);
  const options = {
    budget, cost,
    compatible(base, candidate) {
      const plannedCharges = (operation.fitCargoPlan || []).filter(({ typeID }) =>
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
  const slots = chooseSlots(operation.fitSlotPlan || [], options);
  if (!slots) return null;
  // Market-driven production (where present) learns about T2 replacements
  // pilots want; the resolver works without it.
  let demand = null;
  try { demand = require("./playerBotProductionDemand"); } catch (_) { demand = null; }
  const byBase = new Map();
  const selected = new Map();
  for (const [index, slot] of (operation.fitSlotPlan || []).entries()) {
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
    if (options.valid(replacement)) demand?.recordReplenishment?.(id, stationID, wanted, indices.length);
  }
  const upgradedDrones = new Map();
  for (const [base, units] of drones) {
    const wanted = techTwoDrones.get(base);
    if (!wanted || fitting.getMissingRequiredSkills(id, wanted).length) continue;
    const extra = cost(wanted, units) - cost(base, units);
    if (extra > remaining) demand?.recordReplenishment?.(id, stationID, wanted, units);
    else {
      remaining -= extra;
      upgradedDrones.set(base, wanted);
    }
  }
  return { slots, droneTypeIDs: (operation.droneTypeIDs || []).map(typeID => upgradedDrones.get(typeID) || typeID) };
}

module.exports = {
  VENTURE_TYPE_ID,
  getRungs, getMasterFitByNodeKey, getMasterFitForHull,
  isProgressionHull, onlineSlots, resolveAtStation, quoteCost, ensureFitSlotPlan,
  _testing: { chooseSlots, quoteCost, ensureFitSlotPlan, materializeFit },
};
