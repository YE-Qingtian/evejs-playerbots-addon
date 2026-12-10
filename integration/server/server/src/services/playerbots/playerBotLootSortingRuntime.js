"use strict";

const fs = require("fs");
const path = require("path");

const LOOT_DIVISION = 7;
const LOOT_FLAG_ID = 121; // 115 + 7 - 1
const OUTGOING_MARKET_DIVISION = Math.max(1, Math.min(7,
  Math.trunc(Number(process.env.EVEJS_PLAYER_BOTS_OUTGOING_MARKET_DIVISION || 6)) || 6));
const OUTGOING_MARKET_FLAG_ID = 115 + OUTGOING_MARKET_DIVISION - 1;
const MINING_FLAG_ID = 115;
const INDUSTRY_FLAG_ID = 117;
const COMBAT_FLAG_ID = 119;

const INITIAL_MINERAL_MULTIPLIER = 4.0;
const DECAY_FACTOR = 0.95;
const MIN_LISTING_MULTIPLIER = 1.0;
const ONE_DAY_MS = 24 * 60 * 60 * 1000;
const PROTECTED_META_GROUPS = new Set([3, 4, 5, 6]); // Storyline, Faction, Officer, Deadspace
const PROTECTED_CATEGORIES = new Set([9, 16, 20, 65, 87, 91]); // Blueprint, Skill, Implant, Structure, Fighter, SKIN
const RESERVE_CATEGORIES = new Set([4, 25]); // Material/Mineral, Asteroid
const SALVAGE_GROUP_ID = 754;
const ANCIENT_SALVAGE_GROUP_ID = 966;
const DATACORE_GROUP_ID = 333;
const DECRYPTOR_CATEGORY_ID = 35;
const DECRYPTOR_GROUP_ID = 1304;
const HEAVY_WATER_TYPE_ID = 16272;
const T1_SALVAGE_RESERVE_BASELINE = 150;
const T2_SALVAGE_RESERVE_BASELINE = 50;
const INVENTION_MATERIAL_RESERVE_BASELINE = 50;
const T2_SALVAGE_TYPE_IDS = new Set([
  25604, 25607, 25608, 25609, 25611, 25612, 25613,
  25614, 25615, 25616, 25617, 25622, 25624, 25625,
]);

let cachedDoctrineTypeIDs = null;
let decayState = null;

function enabled() {
  return String(process.env.EVEJS_PLAYER_BOTS_LOOT_SORTING ?? "0").trim() === "1";
}

function playerMarketStationID() {
  return Math.trunc(Number(process.env.EVEJS_PLAYER_BOTS_PLAYER_MARKET_STATION ||
    process.env.EVEJS_PLAYER_BOTS_PLAYER_LOOT_STATION || 1030000000000)) || 0;
}

function playerIndustryStationID() {
  return Math.trunc(Number(process.env.EVEJS_PLAYER_BOTS_PLAYER_INDUSTRY_STATION || 1030000000001)) || 0;
}

function playerCombatDropoffStationID(corpID) {
  if (!enabled() || !require("./playerBotVillagerEconomyRuntime").isPlayerManaged(corpID)) return 0;
  const stationID = playerIndustryStationID();
  return stationID > 0 && findCorpOfficeAtStation(corpID, stationID) ? stationID : 0;
}

function targetStationsForCorp(corpID, villager) {
  if (villager.isPlayerManaged(corpID)) {
    return [...new Set([playerIndustryStationID(), playerMarketStationID()].filter((id) => id > 0))];
  }
  const depotID = Number(require("./playerBotCorpDepositRuntime").resolveDepot(corpID)?.stationID) || 0;
  return depotID > 0 ? [depotID] : [];
}

function stateFilePath() {
  const dir = process.env.EVEJS_DATA_DIR || "/var/lib/evejs/gameStore/data";
  return path.join(dir, "villagerLootSortingDecay.json");
}

function loadDecayState() {
  if (decayState) return decayState;
  try {
    const raw = fs.readFileSync(stateFilePath(), "utf8");
    const parsed = JSON.parse(raw);
    decayState = parsed && typeof parsed === "object" ? parsed : {};
  } catch (_) {
    decayState = {};
  }
  return decayState;
}

function saveDecayState() {
  if (!decayState) return;
  try {
    const file = stateFilePath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(decayState, null, 2));
  } catch (_) { /* best effort persistence */ }
}

function decayKey(corporationID, stationID, typeID) {
  return `${Number(corporationID)}:${Number(stationID)}:${Number(typeID)}`;
}

function getDoctrineTypeIDs() {
  if (cachedDoctrineTypeIDs) return cachedDoctrineTypeIDs;
  const ids = new Set([HEAVY_WATER_TYPE_ID, 42830, 90733]); // Heavy Water + Mining Foreman charges
  try {
    const raw = fs.readFileSync(path.join(__dirname, "data", "bot-progression-fits.json"), "utf8");
    const data = JSON.parse(raw);
    for (const fit of data.fits || []) {
      if (fit.hullTypeID) ids.add(Number(fit.hullTypeID));
      for (const m of fit.moduleTypeIDs || []) ids.add(Number(m));
      for (const d of fit.droneTypeIDs || []) ids.add(Number(d));
      for (const c of fit.cargoTypeIDs || []) ids.add(Number(c));
      for (const entry of fit.fitCargoPlan || []) {
        if (entry && entry.typeID) ids.add(Number(entry.typeID));
      }
    }
  } catch (_) { /* ignore */ }
  cachedDoctrineTypeIDs = ids;
  return ids;
}

function isProtectedHighValueItem(typeID, itemType) {
  const catID = Number(itemType && itemType.categoryID) || 0;
  if (PROTECTED_CATEGORIES.has(catID)) return true;
  if (catID === 6 && Number(itemType && itemType.groupID) === 0) return true;
  try {
    const catalog = require("./playerBotFitCatalogRuntime");
    if (typeof catalog.metaGroupOf === "function") {
      const mg = Number(catalog.metaGroupOf(typeID)) || 0;
      if (PROTECTED_META_GROUPS.has(mg)) return true;
    }
  } catch (_) { /* fallback below */ }
  const name = String((itemType && itemType.name) || "");
  if (/\b(Deadspace|Officer|Faction|Dread Guristas|Domination|Dark Blood|True Sansha|Shadow Serpentis|Syndicate|Caldari Navy|Federation Navy|Imperial Navy|Republic Fleet|Pith|Pithum|Pithi|Gist|Gistum|Gisti|Core|Corelum|Coreli|Corpus|Corpum|Corpii|Centus|Centum|Centii|Mizuro|Tobias|Estamel|Vepas|Tuvan|Brynn|Cormack|Setele|Chelm|Selynne|Ahremen|Draclira|Brokara|Gotan|Hakim)\b/i.test(name)) {
    return true;
  }
  return false;
}

function classifyLootItem(typeID, itemType) {
  if (!itemType) return { action: "keep", reason: "unknown-type" };
  if (isProtectedHighValueItem(typeID, itemType)) {
    return { action: "keep", reason: "protected-high-value" };
  }
  const catID = Number(itemType.categoryID) || 0;
  const groupID = Number(itemType.groupID) || 0;
  if (catID === 25) return { action: "reserve", targetFlagID: MINING_FLAG_ID, reason: "ore" };
  if (groupID === SALVAGE_GROUP_ID || groupID === ANCIENT_SALVAGE_GROUP_ID) {
    const isT2 = groupID === ANCIENT_SALVAGE_GROUP_ID || T2_SALVAGE_TYPE_IDS.has(Number(typeID));
    return {
      action: "reserve-capped",
      targetFlagID: INDUSTRY_FLAG_ID,
      cap: isT2 ? T2_SALVAGE_RESERVE_BASELINE : T1_SALVAGE_RESERVE_BASELINE,
      reason: isT2 ? "t2-salvage" : "t1-salvage",
    };
  }
  if (groupID === DATACORE_GROUP_ID || catID === DECRYPTOR_CATEGORY_ID || groupID === DECRYPTOR_GROUP_ID) {
    return {
      action: "reserve-capped",
      targetFlagID: INDUSTRY_FLAG_ID,
      cap: INVENTION_MATERIAL_RESERVE_BASELINE,
      reason: groupID === DATACORE_GROUP_ID ? "datacore" : "decryptor",
    };
  }
  if (RESERVE_CATEGORIES.has(catID) || Number(typeID) === HEAVY_WATER_TYPE_ID) {
    return { action: "reserve", targetFlagID: INDUSTRY_FLAG_ID, reason: "material" };
  }
  const doctrineIDs = getDoctrineTypeIDs();
  if (doctrineIDs.has(Number(typeID))) {
    const targetFlagID = (catID === 8 || catID === 18) ? COMBAT_FLAG_ID : INDUSTRY_FLAG_ID;
    return { action: "reserve", targetFlagID, reason: "doctrine-useful" };
  }
  // Non-faction/officer/deadspace meta items AND unused T1 junk (modules, charges, drones, ships, etc.)
  return { action: "sell-or-reprocess", reason: "junk-or-meta" };
}

function computeUnitMineralValue(item, stationID, session) {
  try {
    const reprocessing = require("../reprocessing/reprocessingRuntime");
    const stockPolicy = require("./playerBotVillagerStockPolicy");
    const corpID = Number(session && session.corporationID) || 0;
    const ctxRes = typeof reprocessing.resolveReprocessingContext === "function"
      ? reprocessing.resolveReprocessingContext(session)
      : null;
    const context = (ctxRes && ctxRes.success && ctxRes.data) || {
      stationID,
      characterID: Number(session && session.characterID) || 0,
      corporationID: corpID,
    };
    const quote = reprocessing.buildReprocessingQuoteForItem(item, context);
    const rows = (quote && (quote.recoverables || quote.outputs)) || [];
    if (!Array.isArray(rows) || !rows.length) return 0;
    const qty = Math.max(1, Number(quote.quantityToProcess || item.stacksize || item.quantity) || 1);
    let total = 0;
    for (const out of rows) {
      const outQty = Number(out.client ?? out.quantity) || 0;
      if (outQty <= 0) continue;
      const val = typeof stockPolicy.valuation === "function"
        ? stockPolicy.valuation(out.typeID, corpID)
        : null;
      const unitPrice = typeof val === "number" ? val : (Number(val && val.price) || 0);
      total += outQty * unitPrice;
    }
    const net = total - (Number(quote && quote.totalISKCost) || 0);
    return net > 0 ? net / qty : 0;
  } catch (_) {
    return 0;
  }
}

function computeMarketReferenceValue(typeID, itemType, economy, reason = "") {
  let ref = 0;
  try {
    if (economy && typeof economy.getJitaReferencePrice === "function") {
      ref = Number(economy.getJitaReferencePrice(typeID)) || 0;
    }
  } catch (_) { ref = 0; }
  if (!(ref > 0)) {
    try {
      const offers = economy && typeof economy.listSellOffers === "function" ? (economy.listSellOffers(typeID) || []) : [];
      const sorted = offers.filter((o) => Number(o && o.price) > 0 && Number(o && o.quantity) > 0)
        .sort((a, b) => Number(a.price) - Number(b.price));
      if (sorted.length) ref = Number(sorted[0].price) || 0;
    } catch (_) { ref = 0; }
  }
  if (!(ref > 0)) ref = Number(itemType && itemType.basePrice) || 0;
  if (!(ref > 0)) {
    if (reason === "t2-salvage" || reason === "datacore" || reason === "decryptor") ref = 250_000;
    else if (reason === "t1-salvage") ref = 15_000;
  }
  return ref;
}

function computeMarketListingDecision(corporationID, stationID, typeID, refPrice, hasOpenOrder, now = Date.now()) {
  if (hasOpenOrder) return { action: "wait", reason: "already-listed" };
  if (!(refPrice > 0)) return { action: "skip", reason: "no-reference-price" };
  const state = loadDecayState();
  const key = decayKey(corporationID, stationID, typeID);
  const entry = state[key];
  let multiplier = 1.15;
  if (entry && Number.isFinite(Number(entry.multiplier))) {
    multiplier = Math.max(0.5, Number(entry.multiplier) * DECAY_FACTOR);
  }
  const unitPrice = Math.max(0.01, Math.round(refPrice * multiplier * 100) / 100);
  return { action: "list", multiplier, unitPrice, refPrice, key, now };
}

function computeNextListingDecision(corporationID, stationID, typeID, mineralValue, hasOpenOrder, now = Date.now()) {
  if (hasOpenOrder) return { action: "wait", reason: "already-listed" };
  if (!(mineralValue > 0)) return { action: "skip", reason: "no-mineral-value" };
  const state = loadDecayState();
  const key = decayKey(corporationID, stationID, typeID);
  const entry = state[key];
  let multiplier = INITIAL_MINERAL_MULTIPLIER;
  if (entry && Number.isFinite(Number(entry.multiplier))) {
    // Previous 1-day listing expired/cleared while stock remains -> step down by 5%
    multiplier = Number(entry.multiplier) * DECAY_FACTOR;
  }
  if (multiplier < MIN_LISTING_MULTIPLIER) {
    return { action: "reprocess", multiplier, mineralValue };
  }
  const unitPrice = Math.max(0.01, Math.round(mineralValue * multiplier * 100) / 100);
  return { action: "list", multiplier, unitPrice, mineralValue, key, now };
}

function recordListingAttempt(corporationID, stationID, typeID, multiplier, now = Date.now()) {
  const state = loadDecayState();
  state[decayKey(corporationID, stationID, typeID)] = {
    multiplier,
    lastListedAt: now,
  };
  saveDecayState();
}

function clearDecayEntry(corporationID, stationID, typeID) {
  const state = loadDecayState();
  const key = decayKey(corporationID, stationID, typeID);
  if (state[key]) {
    delete state[key];
    saveDecayState();
  }
}

function findCorpOfficeAtStation(corporationID, stationID) {
  try {
    const hangars = require("./playerBotCorpHangarRuntime");
    const office = hangars.officeAt(corporationID, stationID);
    const officeID = hangars.officeLocationID(office);
    return officeID ? { officeID, stationID } : null;
  } catch (_) {
    return null;
  }
}

async function runLootSortingPass(bots, deps = {}) {
  const summary = { movedToReserve: 0, stagedForMarket: 0, listed: 0, reprocessed: 0, keptProtected: 0, skipped: 0, failures: 0 };
  if (!enabled()) return summary;
  const itemStore = require("../inventory/itemStore");
  const itemTypes = require("../inventory/itemTypeRegistry");
  const villager = require("./playerBotVillagerEconomyRuntime");
  const economy = deps.economy ? deps.economy() : require("./playerBotEconomyRuntime");
  const trade = deps.trade ? deps.trade() : require("./playerBotTradeRuntime");
  const space = deps.space ? deps.space() : require("./playerBotSpaceRuntime");

  // Group docked eligible bots by (corporationID, targetStationID)
  const botByCorpStation = new Map();
  for (const bot of bots || []) {
    if (!bot || bot.status === "paused" || bot.autonomyPaused === true) continue;
    const corpID = Number(bot.corporationID) || 0;
    if (!corpID) continue;
    const session = space.getActorSession(bot);
    if (!session) continue;
    const dockedAt = Number(session.stationID || session.structureID) || 0;
    if (!dockedAt) continue;
    const key = `${corpID}:${dockedAt}`;
    if (botByCorpStation.has(key)) continue;
    const targets = targetStationsForCorp(corpID, villager);
    if (targets.includes(dockedAt)) {
      botByCorpStation.set(key, { corpID, bot, session, stationID: dockedAt });
    }
  }

  for (const { corpID, bot, session, stationID } of botByCorpStation.values()) {
    const office = findCorpOfficeAtStation(corpID, stationID);
    const officeID = Number(office && (office.officeID || office.itemID)) || 0;
    if (!officeID) continue;

    const lootItems = (itemStore.listContainerItems(corpID, officeID, LOOT_FLAG_ID) || [])
      .filter((item) => item && Number(item.typeID) > 0 && Number(item.stacksize ?? item.quantity) > 0);
    if (!lootItems.length) continue;

    // Fetch open corp sell orders at this station
    const openSellTypes = new Set();
    let hasBulkOpenOrders = false;
    try {
      if (typeof economy.listOpenOrdersForOwner === "function") {
        const orders = economy.listOpenOrdersForOwner(corpID);
        if (Array.isArray(orders)) {
          hasBulkOpenOrders = true;
          for (const o of orders) {
            if (Number(o.bid) === 0 && Number(o.station_id || o.stationID) === stationID) {
              openSellTypes.add(Number(o.type_id || o.typeID));
            }
          }
        }
      }
    } catch (_) { /* fallback below */ }
    const hasOpenSellOrder = (typeID) => {
      if (openSellTypes.has(typeID)) return true;
      if (hasBulkOpenOrders || typeof economy.listOpenSellOrders !== "function") return false;
      try {
        const open = economy.listOpenSellOrders(corpID, stationID, typeID);
        if (open && open.success && Array.isArray(open.orders) && open.orders.length > 0) {
          openSellTypes.add(typeID);
          return true;
        }
      } catch (_) { /* ignore */ }
      return false;
    };

    const isPlayerCorp = villager.isPlayerManaged(corpID);
    const atIndustry = isPlayerCorp && stationID === playerIndustryStationID();
    const stageForMarket = atIndustry && stationID !== playerMarketStationID();
    let actionsThisCorp = 0;
    for (const item of lootItems) {
      if (actionsThisCorp >= 25) break; // bound per pass
      const typeID = Number(item.typeID);
      const itemType = itemTypes.resolveItemByTypeID(typeID);
      const cls = classifyLootItem(typeID, itemType);

      if (cls.action === "keep") {
        summary.keptProtected += 1;
        continue;
      }

      if (isPlayerCorp && !atIndustry && cls.action !== "sell-or-reprocess") continue;

      if (cls.action === "reserve") {
        try {
          itemStore.moveItemToLocation(item.itemID, officeID, cls.targetFlagID);
          summary.movedToReserve += 1;
          actionsThisCorp += 1;
        } catch (_) {
          summary.failures += 1;
        }
        continue;
      }

      if (cls.action === "reserve-capped") {
        let needsReserve = isPlayerCorp;
        let inIndustry = 0;
        let reserveTarget = Number(cls.cap) || 0;
        if (!isPlayerCorp) {
          inIndustry = (itemStore.listContainerItems(corpID, officeID, cls.targetFlagID) || [])
            .filter((row) => Number(row && row.typeID) === typeID)
            .reduce((sum, row) => sum + Math.max(0, Number(row.stacksize ?? row.quantity) || 0), 0);
          let corpDemand = 0;
          try {
            const raw = require("./playerBotIndustryChainRuntime").rawDemand(corpID) || {};
            corpDemand = Math.max(
              Number(raw.salvage && raw.salvage[typeID]) || 0,
              Number(raw.datacores && raw.datacores[typeID]) || 0,
              Number(raw.relics && raw.relics[typeID]) || 0,
            );
          } catch (_) { corpDemand = 0; }
          reserveTarget = Math.max(Number(cls.cap) || 0, corpDemand);
          needsReserve = inIndustry < reserveTarget;
        }
        if (needsReserve) {
          try {
            itemStore.moveItemToLocation(item.itemID, officeID, cls.targetFlagID);
            summary.movedToReserve += 1;
            actionsThisCorp += 1;
          } catch (_) {
            summary.failures += 1;
          }
          continue;
        }
        const qty = Math.max(1, Math.trunc(Number(item.stacksize ?? item.quantity) || 1));
        if (reserveTarget > 0 && inIndustry + qty < Math.ceil(reserveTarget * 1.2)) {
          summary.skipped += 1;
          continue;
        }
        // Autonomous corp exceeded reserve by >= 20% -> list excess on market
        const refPrice = computeMarketReferenceValue(typeID, itemType, economy, cls.reason);
        const decision = computeMarketListingDecision(corpID, stationID, typeID, refPrice, hasOpenSellOrder(typeID));
        if (decision.action !== "list") {
          summary.skipped += 1;
          continue;
        }
        const prevFlag = session._villagerLootSortingOrder;
        session._villagerLootSortingOrder = true;
        try {
          if (villager.isPlayerManaged(corpID) && stationID !== playerMarketStationID()) continue;
          const res = await trade.listSellOrder(bot.characterName, item.itemID, qty, decision.unitPrice, 1, {
            corporationID: corpID,
            hangarDivision: LOOT_DIVISION,
            walletDivision: 1,
          });
          if (res && res.success) {
            recordListingAttempt(corpID, stationID, typeID, decision.multiplier, decision.now);
            openSellTypes.add(typeID);
            summary.listed += 1;
            actionsThisCorp += 1;
          } else {
            summary.failures += 1;
            summary.lastError = String((res && (res.message || res.errorMsg)) || "listSellOrder failed").slice(0, 180);
          }
        } catch (err) {
          summary.failures += 1;
          summary.lastError = String(err && err.message || err).slice(0, 180);
        } finally {
          session._villagerLootSortingOrder = prevFlag;
        }
        continue;
      }

      // sell-or-reprocess
      const mineralValue = computeUnitMineralValue(item, stationID, session);
      let decision = computeNextListingDecision(
        corpID,
        stationID,
        typeID,
        mineralValue,
        !stageForMarket && hasOpenSellOrder(typeID),
      );
      if (decision.action === "skip" && decision.reason === "no-mineral-value") {
        const refPrice = computeMarketReferenceValue(typeID, itemType, economy, cls.reason);
        decision = computeMarketListingDecision(corpID, stationID, typeID, refPrice, !stageForMarket && hasOpenSellOrder(typeID));
      }
      if (decision.action === "wait" || decision.action === "skip") {
        summary.skipped += 1;
        continue;
      }
      if (decision.action === "reprocess" && (!isPlayerCorp || atIndustry)) {
        try {
          const reprocessing = require("../reprocessing/reprocessingRuntime");
          const res = await reprocessing.reprocessItems(session, {
            itemIDs: [item.itemID],
            fromLocationID: officeID,
            outputLocationID: officeID,
            outputFlagID: INDUSTRY_FLAG_ID,
            ownerID: corpID,
          });
          const processed = Array.isArray(res && res.data && res.data.processedItemIDs)
            ? res.data.processedItemIDs.length
            : 0;
          if (res && res.success !== false && processed > 0) {
            clearDecayEntry(corpID, stationID, typeID);
            summary.reprocessed += 1;
            actionsThisCorp += 1;
          } else {
            summary.failures += 1;
            summary.lastError = String((res && (res.errorMsg || res.message)) || "reprocessItems processed 0 items").slice(0, 180);
          }
        } catch (err) {
          summary.failures += 1;
          summary.lastError = String(err && err.message || err).slice(0, 180);
        }
        continue;
      }
      // Decay at the sales hub bottoms out at the mineral value. Refining
      // takes place at the industry station.
      if (decision.action === "reprocess" && isPlayerCorp) {
        if (hasOpenSellOrder(typeID)) continue;
        decision = { ...decision, action: "list", unitPrice: mineralValue, multiplier: MIN_LISTING_MULTIPLIER };
      }
      if (decision.action === "list" && atIndustry) {
        if (!stageForMarket || OUTGOING_MARKET_FLAG_ID === LOOT_FLAG_ID) continue;
        try {
          const moved = itemStore.moveItemToLocation(item.itemID, officeID, OUTGOING_MARKET_FLAG_ID);
          if (!moved?.success) throw new Error(moved?.errorMsg || "Could not stage market loot");
          summary.stagedForMarket += 1;
          actionsThisCorp += 1;
        } catch (error) {
          summary.failures += 1;
          summary.lastError = String(error.message || error).slice(0, 180);
        }
        continue;
      }
      if (decision.action === "list") {
        const qty = Math.max(1, Math.trunc(Number(item.stacksize ?? item.quantity) || 1));
        const prevFlag = session._villagerLootSortingOrder;
        session._villagerLootSortingOrder = true;
        try {
          if (villager.isPlayerManaged(corpID) && stationID !== playerMarketStationID()) continue;
          const res = await trade.listSellOrder(bot.characterName, item.itemID, qty, decision.unitPrice, 1, {
            corporationID: corpID,
            hangarDivision: LOOT_DIVISION,
            walletDivision: 1,
          });
          if (res && res.success) {
            recordListingAttempt(corpID, stationID, typeID, decision.multiplier);
            openSellTypes.add(typeID);
            summary.listed += 1;
            actionsThisCorp += 1;
          } else {
            summary.failures += 1;
            summary.lastError = String((res && (res.message || res.errorMsg)) || "listSellOrder failed").slice(0, 180);
          }
        } catch (err) {
          summary.failures += 1;
          summary.lastError = String(err && err.message || err).slice(0, 180);
        } finally {
          session._villagerLootSortingOrder = prevFlag;
        }
      }
    }
  }
  if (summary.failures > 0 || summary.listed + summary.reprocessed + summary.movedToReserve + summary.stagedForMarket > 0) {
    try {
      const logger = require("../../utils/logger");
      const msg = `[PlayerBots][LootSorting] moved=${summary.movedToReserve} staged=${summary.stagedForMarket} listed=${summary.listed} reprocessed=${summary.reprocessed} kept=${summary.keptProtected} skipped=${summary.skipped} failures=${summary.failures}${summary.lastError ? ` lastError=${summary.lastError}` : ""}`;
      if (summary.failures > 0) logger.warn(msg);
      else logger.info(msg);
    } catch (_) { /* ignore */ }
  }
  return summary;
}

module.exports = {
  LOOT_DIVISION,
  LOOT_FLAG_ID,
  OUTGOING_MARKET_DIVISION,
  OUTGOING_MARKET_FLAG_ID,
  playerIndustryStationID,
  playerCombatDropoffStationID,
  playerMarketStationID,
  playerLootStationID: playerMarketStationID,
  INITIAL_MINERAL_MULTIPLIER,
  DECAY_FACTOR,
  MIN_LISTING_MULTIPLIER,
  ONE_DAY_MS,
  enabled,
  isProtectedHighValueItem,
  classifyLootItem,
  computeUnitMineralValue,
  computeNextListingDecision,
  recordListingAttempt,
  clearDecayEntry,
  runLootSortingPass,
  _resetForTests() { decayState = {}; cachedDoctrineTypeIDs = null; },
};
