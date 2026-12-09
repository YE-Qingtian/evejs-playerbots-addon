"use strict";

const CACHE_MS = 10_000;
const HISTORY_MS = 7 * 24 * 60 * 60 * 1_000;
const COUNTERPART_DELAY_MS = 5_000;
const snapshots = new Map();

function toUnixMs(fileTime) {
  try {
    return Number((BigInt(fileTime) - 116444736000000000n) / 10000n);
  } catch {
    return 0;
  }
}

function readableNames(bots) {
  const { getCorporationRecord } = require("../corporation/corporationState");
  const { peekCharacterRecord } = require("../character/characterState");
  const { getStationByID } = require("../../space/worldData");
  const { getStructureByID } = require("../structure/structureState");
  const { resolveItemByTypeID } = require("../inventory/itemTypeRegistry");
  const people = new Map();
  const stations = new Map();
  const items = new Map();
  return {
    party(actorID, walletID = actorID) {
      const key = `${actorID}:${walletID}`;
      if (!people.has(key)) {
        const bot = bots.get(actorID);
        const corporation = getCorporationRecord(walletID);
        const pilotName = bot?.characterName || peekCharacterRecord(actorID)?.characterName;
        const corporationName = corporation?.corporationName || "";
        const name = pilotName || corporationName || (actorID ? `Owner ${actorID}` : "Market");
        people.set(key, { id: actorID, name, bot: Boolean(bot),
          corporation: pilotName && actorID !== walletID ? corporationName : "" });
      }
      return people.get(key);
    },
    station(id) {
      if (!stations.has(id)) {
        const location = getStationByID(id) || getStructureByID(id, { refresh: false });
        stations.set(id, location?.stationName || location?.itemName || location?.name || `Station ${id}`);
      }
      return stations.get(id);
    },
    item(id) {
      if (!items.has(id)) items.set(id, resolveItemByTypeID(id)?.name || `Type ${id}`);
      return items.get(id);
    },
  };
}

function collectOrders(bots, names) {
  const { listStandingOrders } = require("./playerBotEconomyRuntime");
  const { getEscrowRecord } = require("../market/marketEscrowState");
  return listStandingOrders().flatMap(order => {
    const ownerID = Number(order.owner_id);
    const escrow = order.is_corp ? getEscrowRecord(order.order_id) : null;
    const issuerID = order.is_corp ? Number(escrow?.ownerId) : ownerID;
    if (!bots.has(issuerID) || (escrow?.walletOwnerId && Number(escrow.walletOwnerId) !== ownerID)) return [];
    const typeID = Number(order.type_id);
    return [{
      time: order.issued_at, orderID: String(order.order_id), typeID,
      side: Number(order.bid) ? "buy" : "sell", item: names.item(typeID),
      station: names.station(Number(order.station_id)), owner: names.party(issuerID, ownerID),
      quantity: Number(order.vol_remaining), price: Number(order.price),
    }];
  });
}

function normalizeTrade(entry, ownerID, corporate, cutoff) {
  const at = toUnixMs(entry.transactionDate);
  if (!Number.isFinite(at) || at < cutoff || !(entry.quantity > 0) || !(entry.price > 0)) return null;
  const buyerID = Number(entry.buyerID);
  const sellerID = Number(entry.sellerID);
  const buyerWallet = (corporate && Math.floor(Number(entry.buyerAccountID) / 16)) || buyerID;
  const sellerWallet = (corporate && Math.floor(Number(entry.sellerAccountID) / 16)) || sellerID;
  const buy = corporate ? Number(entry.accountID) === Number(entry.buyerAccountID) : ownerID === buyerID;
  if ((buy ? buyerWallet : sellerWallet) !== ownerID) return null;
  return {
    at, buy, buyerID, sellerID, buyerWallet, sellerWallet, corporate,
    typeID: Number(entry.typeID), stationID: Number(entry.stationID),
    quantity: Number(entry.quantity), price: Number(entry.price),
  };
}

function mergeWalletTrades(rows) {
  const matches = new Map();
  const trades = [];
  for (const row of rows.sort((a, b) => a.at - b.at)) {
    const key = [row.buyerWallet, row.sellerWallet, row.typeID, row.stationID, row.quantity, row.price].join(":");
    const sides = matches.get(key) || { buy: [], sell: [] };
    matches.set(key, sides);
    const other = row.buy ? sides.sell : sides.buy;
    while (other.length && row.at - other[0].at > COUNTERPART_DELAY_MS) other.shift();
    if (!other.length) {
      (row.buy ? sides.buy : sides.sell).push(row);
      trades.push(row);
      continue;
    }
    // The two wallet journals can timestamp one fill differently. Match each
    // copy once, preserving consecutive identical fills. The corporate ledger
    // also identifies the pilots who traded on behalf of the corporation.
    const first = other.shift();
    if (row.corporate && !first.corporate) {
      first.buyerID = row.buyerID;
      first.sellerID = row.sellerID;
    }
  }
  return trades.reverse();
}

function collectTrades(bots, names, now) {
  const { getCharacterMarketTransactions } = require("../account/walletState");
  const { getCorporationMarketTransactions } = require("../corporation/corpWalletState");
  const cutoff = now - HISTORY_MS;
  const corporations = new Set();
  const rows = [];
  for (const [id, bot] of bots) {
    for (const entry of getCharacterMarketTransactions(id)) {
      const row = normalizeTrade(entry, id, false, cutoff);
      if (row) rows.push(row);
    }
    if (bot.corporationID) corporations.add(Number(bot.corporationID));
    if (bot.specialtyCorporationID) corporations.add(Number(bot.specialtyCorporationID));
  }
  for (const id of corporations) {
    for (const entry of getCorporationMarketTransactions(id)) {
      const row = normalizeTrade(entry, id, true, cutoff);
      if (row && (bots.has(row.buyerID) || bots.has(row.sellerID))) rows.push(row);
    }
  }
  return mergeWalletTrades(rows).map(row => ({
    time: new Date(row.at).toISOString(), typeID: row.typeID, item: names.item(row.typeID),
    station: names.station(row.stationID), buyer: names.party(row.buyerID, row.buyerWallet),
    seller: names.party(row.sellerID, row.sellerWallet), quantity: row.quantity, price: row.price,
  }));
}

function getMarketPage({ view, search, offset, limit } = {}) {
  const mode = view === "sell" || view === "trades" ? view : "buy";
  const key = mode === "trades" ? "trades" : "orders";
  const now = Date.now();
  let snapshot = snapshots.get(key);
  if (!snapshot || now - snapshot.at >= CACHE_MS) {
    const bots = new Map(require("./playerBotRuntime").listBots().map(bot => [Number(bot.characterID), bot]));
    const names = readableNames(bots);
    const rows = key === "trades" ? collectTrades(bots, names, now) : collectOrders(bots, names);
    snapshot = { at: now, rows };
    snapshots.set(key, snapshot);
  }
  const query = String(search || "").trim().slice(0, 80).toLowerCase();
  const words = query ? query.split(/\s+/) : [];
  const matching = snapshot.rows.filter(row => {
    if (mode !== "trades" && row.side !== mode) return false;
    if (!words.length) return true;
    const parties = row.owner ? [row.owner] : [row.buyer, row.seller];
    const haystack = [row.typeID, row.orderID, row.item, row.station,
      ...parties.flatMap(party => [party.name, party.corporation])].join(" ").toLowerCase();
    return words.every(word => haystack.includes(word));
  });
  if (mode !== "trades") {
    matching.sort((a, b) => (query ? (mode === "buy" ? b.price - a.price : a.price - b.price) : 0) ||
      String(b.time).localeCompare(String(a.time)));
  }
  const size = Math.min(100, Math.max(1, Math.trunc(Number(limit) || 30)));
  const requested = Math.max(0, Math.trunc(Number(offset) || 0));
  const start = Math.min(requested, Math.max(0, Math.ceil(matching.length / size) - 1) * size);
  return { view: mode, generatedAt: new Date(snapshot.at).toISOString(), total: matching.length, offset: start,
    rows: matching.slice(start, start + size) };
}

module.exports = { getMarketPage };
