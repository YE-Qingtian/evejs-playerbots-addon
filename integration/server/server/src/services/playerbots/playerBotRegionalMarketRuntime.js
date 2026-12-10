"use strict";

const world = require("../../space/worldData");
const economy = require("./playerBotEconomyRuntime");
const { isBidOrderInRange } = require("../market/marketTopology");
const { roundOrderPriceToTick } = require("../market/marketRules");
const SALES_TAX_RESERVE = 0.075;

function stationSystemID(stationID) {
  const station = world.getStationByID(Number(stationID)) || world.getStructureByID?.(Number(stationID));
  return Number(station?.solarSystemID) || 0;
}

function canFillAt(order, stationID) {
  return Boolean(order && isBidOrderInRange(order, Number(stationID), stationSystemID(stationID)));
}

function fillQuantity(order, available) {
  const remaining = Math.max(0, Math.trunc(Number(order?.vol_remaining) || 0));
  const quantity = Math.min(remaining, Math.max(0, Math.trunc(Number(available) || 0)));
  return quantity >= Math.min(remaining, Math.max(1, Number(order?.min_volume) || 1)) ? quantity : 0;
}

function tripCost(hops, cubicMeters) {
  return Math.max(0, Number(hops) || 0) * (1_500 + Math.max(0, Number(cubicMeters) || 0) * 0.2);
}

function deliveredPrice(price, fromStationID, toStationID) {
  const home = require("./playerBotHomeBaseRuntime");
  const hops = home.jumpsBetween(stationSystemID(fromStationID), stationSystemID(toStationID));
  return Number.isFinite(hops) ? Number(price) * (1 + Math.min(0.15, hops * 0.005)) : Infinity;
}

function priceCeiling(typeID, stationID) {
  const seed = economy.getJitaReferencePrice(typeID);
  if (!seed) return 0;
  const delivered = deliveredPrice(seed, economy.JITA_BUY_STATION_ID, stationID);
  return Math.floor(((Number.isFinite(delivered) ? delivered : seed) + 1e-8) * 100) / 100;
}

function listingPrice(typeID, stationID, minimumUnitPrice = 0, ownerID = 0) {
  if (Number(ownerID) >= 98_000_000 && Number(ownerID) < 99_000_000 &&
      require("./playerBotVillagerEconomyRuntime").enabled()) {
    const price = require("./playerBotVillagerStockPolicy").askPrice(typeID, stationID, Number(ownerID));
    return price >= minimumUnitPrice ? price : 0;
  }
  const ceiling = priceCeiling(typeID, stationID);
  const botOwners = economy.getBotOwnerIDs();
  const localAsk = economy.listSellOffers(typeID).reduce((best, offer) =>
    Number(offer.stationID) === Number(stationID) && Number(offer.ownerID) !== Number(ownerID) &&
    !botOwners.has(Number(offer.ownerID)) && Number(offer.quantity) > 0 && Number(offer.price) > 0
      ? Math.min(best, Number(offer.price)) : best, Infinity);
  const ask = Number.isFinite(localAsk) ? Math.max(0.01, localAsk - 0.01) : 0;
  const reference = ceiling && ask ? Math.min(ceiling, ask) : ceiling || ask;
  const floor = Math.ceil((Number(minimumUnitPrice) || 0) * 100 - 1e-8) / 100;
  if (reference <= 0 || floor > reference) return 0;
  const price = roundOrderPriceToTick(reference, true);
  return price >= floor ? price : 0;
}

function buyPrice(typeID, stationID) {
  const ask = listingPrice(typeID, stationID);
  const seedBid = economy.getJitaBidPrice(typeID);
  if (!(ask > seedBid)) return 0;
  const resaleCap = ask * (1 - SALES_TAX_RESERVE - 0.10);
  if (!(resaleCap > seedBid)) return 0;
  return roundOrderPriceToTick(seedBid + (resaleCap - seedBid) * 0.8, true);
}

module.exports = { SALES_TAX_RESERVE, buyPrice, canFillAt, deliveredPrice, fillQuantity, listingPrice, priceCeiling, tripCost };
