"use strict";

const JITA_SOLAR_SYSTEM_ID = 30000142;

function isPlayerbotActor(session) {
  return Boolean(session && session._playerBotActor === true &&
    session.sessionType === "playerbot-actor");
}

function isPlayerbotSelfTrade(session, buyerCharacterID, sellerCharacterID, buyerOwner, sellerOwner) {
  if (!isPlayerbotActor(session)) return false;
  const buyerID = Math.trunc(Number(buyerCharacterID) || 0);
  const sellerID = Math.trunc(Number(sellerCharacterID) || 0);
  if (buyerID > 0 && buyerID === sellerID) return true;
  const buyerWalletID = Math.trunc(Number(buyerOwner && buyerOwner.id) || 0);
  const sellerWalletID = Math.trunc(Number(sellerOwner && sellerOwner.id) || 0);
  return Boolean(buyerOwner && buyerOwner.isCorp && sellerOwner && sellerOwner.isCorp &&
    buyerWalletID > 0 && buyerWalletID === sellerWalletID);
}

// Jita is a seed source for bot purchases only. The market authority can
// match regional bids at their home station while the seller is elsewhere.
function isPlayerbotJitaSale(session, solarSystemID) {
  return isPlayerbotActor(session) && Number(solarSystemID) === JITA_SOLAR_SYSTEM_ID;
}

// Faction buyback counter: storyline/faction/deadspace/officer modules and
// charges (meta groups 3-6, categories 7-8) have infinite seed buy orders at
// Jita 4-4 (tools/playerbots/seed-jita-custom.py). Playerbots may fill those
// seed orders in Jita; every other Jita sale stays blocked above.
const BUYBACK_META_GROUPS = new Set([3, 4, 5, 6]);
const BUYBACK_CATEGORY_IDS = new Set([7, 8]);

function isFactionBuybackType(typeID, itemType) {
  let type = itemType;
  // Item records carry categoryID but no metaGroupID; Number(undefined) is
  // NaN and NaN <= 0 is false, so the fallback test must be !(value > 0).
  if (!type || !(Number(type.categoryID) > 0) || !(Number(type.metaGroupID) > 0)) {
    try {
      type = require("../inventory/itemTypeRegistry").resolveItemByTypeID(Number(typeID)) || type;
    } catch (_) { /* fall through with whatever was passed */ }
  }
  if (!type) return false;
  return BUYBACK_CATEGORY_IDS.has(Number(type.categoryID)) &&
    BUYBACK_META_GROUPS.has(Number(type.metaGroupID));
}

function isPlayerbotBuybackSale(session, { typeID, itemType, solarSystemID, isSeedOrder } = {}) {
  return isPlayerbotActor(session) && Number(solarSystemID) === JITA_SOLAR_SYSTEM_ID &&
    isSeedOrder === true && isFactionBuybackType(typeID, itemType);
}

// Entry-level gate for the same sale: duration-0 (instant fill only, never a
// standing listing), flagged by TradeRuntime.sell for a buyback type.
function canSellInJitaBuyback(session, typeID, durationDays) {
  return isPlayerbotActor(session) && Number(durationDays) === 0 &&
    Boolean(session) && session._villagerFactionBuybackSale === true &&
    isFactionBuybackType(typeID);
}

function canUseMarket(session, solarSystemID, regionID) {
  if (!isPlayerbotActor(session)) return true;
  const region = require("./playerBotRegionPolicy");
  return region.isSystemAllowed(solarSystemID) && region.isRegionAllowed(regionID);
}

function needsCorporationOrder(session) {
  return isPlayerbotActor(session) && require("./playerBotVillagerEconomyRuntime").enabled();
}

function canSubmitOrder(session, owner, durationDays, isSell = false) {
  if (!needsCorporationOrder(session)) return true;
  if (!owner.isCorp) return durationDays === 0 && !isSell;
  // Instant sale into the Jita buyback counter (flag set by TradeRuntime.sell
  // only for buyback-classified types) is the one duration-0 corp sale a
  // player-managed corporation may make without a loot-sorting listing.
  if (isSell && durationDays === 0 && session && session._villagerFactionBuybackSale === true) return true;
  if (require("./playerBotVillagerEconomyRuntime").isPlayerManaged(owner.id)) {
    if (!isSell && durationDays === 0 && String(process.env.EVEJS_PLAYER_BOTS_PLAYER_CORP_BUY_INPUTS || "0").trim() === "1") {
      return true;
    }
    return Boolean(isSell && durationDays === 1 && session && session._villagerLootSortingOrder === true);
  }
  return true;
}

module.exports = {
  JITA_SOLAR_SYSTEM_ID,
  BUYBACK_META_GROUPS,
  BUYBACK_CATEGORY_IDS,
  isPlayerbotActor,
  isPlayerbotSelfTrade,
  isPlayerbotJitaSale,
  isFactionBuybackType,
  isPlayerbotBuybackSale,
  canSellInJitaBuyback,
  canUseMarket,
  needsCorporationOrder,
  canSubmitOrder,
};
