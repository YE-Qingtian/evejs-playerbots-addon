"use strict";

const KIT_FOCUS_BATCH = 3;

function enabled() {
  return process.env.EVEJS_PLAYER_BOTS_CORPORATION_SHIP_KITS === "1" &&
    require("./playerBotVillagerEconomyRuntime").enabled();
}

function roleFor(bot) {
  return { industry: "mining", mining: "mining", planetary: "mining", exploration: "exploration",
    security: "security", piracy: "piracy", sovereignty: "sovereignty", trade: "trade" }[bot.specialty];
}

function remaining(bot, kit) {
  const inventory = require("./playerBotInventoryRuntime");
  return kit.needs.map(({ typeID, quantity }) => ({
    typeID, quantity: Math.max(0, quantity - inventory.countHangar(bot, kit.stationID, typeID)),
  })).filter(item => item.quantity > 0);
}

function planKits(plan, previous, members) {
  if (!enabled()) return [];
  const operations = require("./playerBotOperationRuntime");
  const characters = require("../character/characterState");
  const old = new Map((previous?.shipKits || []).map(kit => [kit.characterID, kit]));
  const kits = [];
  for (const bot of members) {
    const characterID = Number(bot.characterID);
    const character = characters.peekCharacterRecord(characterID);
    const role = roleFor(bot);
    if (!role || bot.paused || bot.status === "paused" || bot.autonomyPaused || !character) continue;
    const existing = old.get(characterID);
    const operation = operations.peekOperation(characterID);
    if (existing && operation?.corporationKit && ["active", "holding", "review"].includes(operation.status)) {
      kits.push(existing);
      continue;
    }
    const fromHullTypeID = Number(character.shipTypeID);
    const explorationTarget = role === "exploration"
      ? operations.progressionShipTarget(bot, role, fromHullTypeID) : null;
    if (existing && existing.stationID === plan.hubStationID && existing.role === role &&
        existing.fromHullTypeID === fromHullTypeID && (role !== "exploration" ||
          (existing.rung.hullTypeID === explorationTarget?.rung.hullTypeID && explorationKitCurrent(existing)))) {
      kits.push(existing);
      continue;
    }
    const target = role === "exploration" ? explorationTarget
      : operations.progressionShipTarget(bot, role, fromHullTypeID);
    if (!target) continue;
    kits.push({ ...target, characterID, role, fromHullTypeID, stationID: plan.hubStationID,
      needs: operations.getUpgradePackageNeeds(target.rung), plannedAt: Date.now() });
  }
  const priority = kit => kit.fromHullTypeID === 670 ? 0 : kit.rung.starterExploration ? 1 : 2;
  return kits.sort((a, b) => priority(a) - priority(b) || a.plannedAt - b.plannedAt || a.characterID - b.characterID);
}

function explorationKitCurrent(kit) {
  return kit.role !== "exploration" || kit.rung.fitCargoPlan?.some(entry => entry.typeID === 30013);
}

function stockTargets(plan, members) {
  const bots = new Map(members.map(bot => [Number(bot.characterID), bot]));
  const stock = require("./playerBotIndustryStock");
  const issueStock = new Map();
  const incomplete = [];
  for (const kit of plan.shipKits || []) {
    const bot = bots.get(kit.characterID);
    if (!bot || kit.stationID !== plan.hubStationID || kit.reservedAt) continue;
    const needs = remaining(bot, kit);
    const missing = needs.filter(({ typeID, quantity }) => {
      if (!issueStock.has(typeID)) {
        issueStock.set(typeID, stock.countIssueStock(bot, kit.stationID, typeID, { corporationKit: true }));
      }
      return quantity > (issueStock.get(typeID) || 0);
    }).length;
    if (missing) incomplete.push({ kit, needs, missing });
  }
  incomplete.sort((a, b) =>
    Number(b.kit.fromHullTypeID === 670) - Number(a.kit.fromHullTypeID === 670) ||
    a.missing - b.missing ||
    Number(Boolean(b.kit.rung.starterExploration)) - Number(Boolean(a.kit.rung.starterExploration)) ||
    a.kit.plannedAt - b.kit.plannedAt || a.kit.characterID - b.kit.characterID);
  const configured = Number(process.env.EVEJS_PLAYER_BOTS_SHIP_KIT_FOCUS_BATCH || KIT_FOCUS_BATCH);
  const limit = Number.isFinite(configured) ? Math.max(1, Math.trunc(configured)) : KIT_FOCUS_BATCH;
  const totals = new Map();
  for (const { needs } of incomplete.slice(0, limit)) {
    // Industry planning already subtracts stock from these gross requirements.
    for (const item of needs) {
      totals.set(item.typeID, (totals.get(item.typeID) || 0) + item.quantity);
    }
  }
  return [...totals].map(([typeID, units]) => ({ typeID, units, reason: "ship-kit", priority: units }));
}

function get(bot) {
  if (!bot || !enabled()) return null;
  const plan = require("./playerBotIndustryChainRuntime").getPlan(bot.corporationID);
  return plan?.shipKits?.find(kit => kit.characterID === Number(bot.characterID) && explorationKitCurrent(kit)) || null;
}

// Once a complete kit has been reserved, other supply issues cannot take it.
function reservedStock(plan, stationID, typeID, characterID = 0) {
  if (!enabled()) return 0;
  let total = 0;
  for (const kit of plan?.shipKits || []) {
    if (kit.characterID === characterID) continue;
    if (kit.stationID !== stationID || !kit.reservedAt) continue;
    const reserved = kit.reservedNeeds?.find(item => item.typeID === Number(typeID))?.quantity || 0;
    if (!reserved) continue;
    const character = require("../character/characterState").peekCharacterRecord(kit.characterID);
    if (Number(character?.shipTypeID) !== kit.fromHullTypeID) continue;
    const owned = require("./playerBotInventoryRuntime").countHangar({ characterID: kit.characterID }, stationID, typeID);
    const original = kit.needs.find(item => item.typeID === Number(typeID)).quantity;
    total += Math.min(reserved, Math.max(0, original - owned));
  }
  return total;
}

function readyFor(bot, { reserve = false } = {}) {
  const kit = get(bot);
  if (!kit) return null;
  const ops = require("./playerBotOperationRuntime");
  const operation = ops.peekOperation(bot.characterID);
  if (operation?.corporationKit && ["active", "holding", "review"].includes(operation.status)) return null;
  const character = require("../character/characterState").peekCharacterRecord(bot.characterID);
  if (Number(character?.shipTypeID) !== kit.fromHullTypeID) return null;
  const stock = require("./playerBotIndustryStock");
  if (!kit.reservedAt && !reserve) return null;
  const needs = remaining(bot, kit);
  if (!stock.isSupplyManaged(bot.corporationID) || !needs.every(({ typeID, quantity }) =>
    stock.countIssueStock(bot, kit.stationID, typeID, { corporationKit: true }) >= quantity)) return null;
  if (!kit.reservedAt) {
    const industry = require("./playerBotIndustryChainRuntime");
    industry.reserveShipKit(industry.getPlan(bot.corporationID), kit, needs);
  }
  return kit;
}

function trainingGoals(bot) {
  const kit = readyFor(bot, { reserve: true });
  if (!kit) return [];
  const goals = require("./playerBotFitSkills").requiredSkillsRecursive(kit.needs.map(item => item.typeID));
  const required = [...(kit.rung.requiredSkills || []), ...goals];
  if (!require("./playerBotFitResources").fitsResources(bot, kit.rung)) {
    required.push([3426, 5], [3413, 5], [3318, 5], [11211, 5]);
  }
  const levels = new Map();
  for (const [skillID, level] of required) levels.set(skillID, Math.max(level, levels.get(skillID) || 0));
  return [...levels];
}

module.exports = { enabled, planKits, stockTargets, get, readyFor, reservedStock, trainingGoals };
