"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const test = require("node:test");
const vm = require("node:vm");

const source = fs.readFileSync(require.resolve(
  "../integration/server/server/src/services/playerbots/playerBotMarketDashboardRuntime.js",
), "utf8");
const now = Date.parse("2026-11-28T19:00:00Z");
const fileTime = (at) => String(BigInt(at) * 10_000n + 116444736000000000n);
const order = (id, owner_id, bid, price, is_corp = 0) => ({
  order_id: id, owner_id, bid, price, is_corp, type_id: 34, station_id: 60003760,
  vol_remaining: 100, issued_at: "2026-11-28T18:59:00Z",
});
const entry = (buyerID, sellerID, at, fields = {}) => ({
  buyerID, sellerID, transactionDate: fileTime(at), typeID: 34, stationID: 60003760,
  quantity: 50, price: 73.42, ...fields,
});

function fixture({ orders = [], escrow = {}, characters = {}, corporations = {} } = {}) {
  const module = { exports: {} };
  const services = {
    "./playerBotRuntime": { listBots: () => [
      { characterID: 7, characterName: "Cora", corporationID: 200 },
      { characterID: 8, characterName: "Rin", corporationID: 201 },
    ] },
    "./playerBotEconomyRuntime": { listStandingOrders: () => orders },
    "../market/marketEscrowState": { getEscrowRecord: id => escrow[id] },
    "../corporation/corporationState": {
      getCorporationRecord: id => id === 200 ? { corporationName: "Prospectors" } : null,
    },
    "../character/characterState": {
      peekCharacterRecord: id => id === 9 ? { characterName: "External pilot" } : null,
    },
    "../../space/worldData": { getStationByID: () => ({ stationName: "Jita IV - Moon 4" }) },
    "../structure/structureState": { getStructureByID: () => null },
    "../inventory/itemTypeRegistry": { resolveItemByTypeID: () => ({ name: "Tritanium" }) },
    "../account/walletState": { getCharacterMarketTransactions: id => characters[id] || [] },
    "../corporation/corpWalletState": { getCorporationMarketTransactions: id => corporations[id] || [] },
  };
  class Clock extends Date { static now() { return now; } }
  vm.runInNewContext(source, { module, Date: Clock, require(key) {
    assert.ok(services[key], `Unmocked dependency ${key}`);
    return services[key];
  } });
  return (args) => JSON.parse(JSON.stringify(module.exports.getMarketPage(args)));
}

test("open orders include only bot issuers, even when humans share their corporation", () => {
  const market = fixture({
    orders: [order(1, 7, 1, 70), order(2, 9, 1, 99), order(3, 200, 1, 85, 1),
      order(4, 200, 1, 95, 1), order(5, 8, 0, 80)],
    escrow: { 3: { ownerId: 7 }, 4: { ownerId: 9 } },
  });
  const buy = market({ search: "tritanium jita", limit: 1 });
  assert.equal(buy.total, 2);
  assert.equal(buy.rows[0].orderID, "3");
  assert.equal(buy.rows[0].owner.corporation, "Prospectors");
  assert.equal(market({ search: "tritanium jita", limit: 1, offset: 1 }).rows[0].orderID, "1");
  assert.equal(market({ view: "sell" }).rows[0].orderID, "5");
  assert.equal(market({ search: "External pilot" }).total, 0);
});

test("trade history merges paired wallets and preserves identical consecutive fills", () => {
  const market = fixture({
    characters: {
      7: [entry(7, 8, now - 1700), entry(7, 8, now - 1300), entry(7, 9, now - 500),
        entry(7, 9, now - 8 * 24 * 60 * 60 * 1_000)],
      8: [entry(7, 8, now - 1800), entry(7, 8, now - 1400), entry(8, 200, now - 2000)],
    },
    corporations: {
      200: [entry(8, 7, now - 1950, { accountID: 3201, buyerAccountID: 128, sellerAccountID: 3201 }),
        entry(9, 10, now - 300, { accountID: 3201, buyerAccountID: 144, sellerAccountID: 3201 })],
    },
  });
  const all = market({ view: "trades" });
  assert.equal(all.total, 4);
  assert.equal(all.rows[0].seller.name, "External pilot");
  assert.equal(all.rows[0].seller.bot, false);
  assert.equal(all.rows[0].price, 73.42);
  const corporate = market({ view: "trades", search: "prospectors" });
  assert.equal(corporate.total, 1);
  assert.equal(corporate.rows[0].seller.name, "Cora");
  assert.equal(corporate.rows[0].buyer.name, "Rin");
});
