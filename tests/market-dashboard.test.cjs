"use strict";

// The read-only Market dashboard board: orders from the market reader,
// trades only from wallet fills. Covers partial fills, counterpart
// duplicates, distinct identical fills in the same second, empty states,
// pagination, filtering and both HTTP routes.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const dir = path.join(__dirname, "../integration/server/server/src/services/playerbots");
const market = require(path.join(dir, "playerBotMarketDashboardRuntime.js"));

const NOW = Date.parse("2026-12-10T12:00:00.000Z");
const DAY_MS = 24 * 60 * 60 * 1_000;
const filetime = (ms) => String(BigInt(ms) * 10_000n + 116444736000000000n);

const BOTS = [
  { characterID: 1001, characterName: "Ana Trader", corporationID: 980001 },
  { characterID: 1002, characterName: "Ben Miner", corporationID: 980001 },
  { characterID: 1003, characterName: "Cora Hauler", corporationID: 980002 },
];
const PILOT_NAMES = { 1001: "Ana Trader", 1002: "Ben Miner", 1003: "Cora Hauler" };
const PILOT_CORPS = { 1001: 980001, 1002: 980001, 1003: 980002 };
const CORPS = {
  980001: { corporationName: "Alpha Corp", tickerName: "ALP" },
  980002: { corporationName: "Beta Corp", tickerName: "BET" },
};
const STATIONS = { 6001: "Alpha Station", 6002: "Beta Station" };
const ITEMS = { 34: "Tritanium", 35: "Pyerite", 44992: "PLEX" };

let data;
function setup() {
  data = { orders: new Map(), charTx: new Map(), corpTx: new Map(), escrow: new Map() };
  const d = market._testing.deps;
  d.playerBots = () => ({ listBots: () => BOTS });
  d.characters = () => ({
    peekCharacterRecord: (id) => (PILOT_NAMES[id]
      ? { characterID: id, characterName: PILOT_NAMES[id], corporationID: PILOT_CORPS[id] }
      : null),
  });
  d.corporations = () => ({ getCorporationRecord: (id) => CORPS[id] || null });
  d.world = () => ({
    getStationByID: (id) => (STATIONS[id] ? { stationName: STATIONS[id] } : null),
    getStructureByID: () => null,
  });
  d.structures = () => ({ getStructureByID: () => null });
  d.registry = () => ({ resolveItemByTypeID: (id) => (ITEMS[id] ? { name: ITEMS[id] } : null) });
  d.economy = () => ({ listOpenOrdersForOwnerDetailed: (owner) => data.orders.get(owner) || [] });
  d.wallet = () => ({ getCharacterMarketTransactions: (id) => data.charTx.get(id) || [] });
  d.corpWallet = () => ({ getCorporationMarketTransactions: (id) => data.corpTx.get(id) || [] });
  d.escrow = () => ({ getEscrowRecord: (id) => data.escrow.get(String(id)) || null });
  d.now = () => NOW;
  market._testing.reset();
}

function order(owner, fields) {
  const rows = data.orders.get(owner) || [];
  rows.push({
    order_id: fields.id, bid: fields.bid ? 1 : 0, station_id: fields.station || 6001,
    type_id: fields.typeID || 34, price: fields.price,
    vol_entered: fields.entered, vol_remaining: fields.remaining,
    issued_at: new Date(NOW - (fields.ageMs || DAY_MS)).toISOString(),
  });
  data.orders.set(owner, rows);
}

function tx(owner, fields) {
  const rows = data.charTx.get(owner) || [];
  rows.push({
    transactionID: fields.id,
    transactionDate: filetime(NOW + (fields.atOffsetMs ?? -60_000)),
    typeID: fields.typeID || 34, quantity: fields.quantity, price: fields.price,
    stationID: fields.station || 6001,
    buyerID: fields.buyer, sellerID: fields.seller,
    accountID: 1000, buyerAccountID: 1000, sellerAccountID: 1000,
  });
  data.charTx.set(owner, rows);
}

test("partial fills: a partly filled listing is one order, and each wallet fill is a trade", () => {
  setup();
  order(1001, { id: "S1", bid: false, entered: 100, remaining: 30, price: 5 });
  order(1002, { id: "S2", bid: false, entered: 10, remaining: 10, price: 5 });
  order(1002, { id: "B1", bid: true, entered: 50, remaining: 50, price: 4 });
  tx(1001, { id: 501, buyer: 9001, seller: 1001, quantity: 40, price: 5, atOffsetMs: -120_000 });
  tx(1001, { id: 502, buyer: 9001, seller: 1001, quantity: 30, price: 5, atOffsetMs: -60_000 });

  const sells = market.getMarketPage({ view: "sell", limit: 10 });
  const first = sells.rows.find((row) => row.orderID === "S1");
  assert.equal(first.quantity, 30);
  assert.equal(first.enteredQuantity, 100);
  assert.equal(first.filledQuantity, 70);

  const commodity = market.getCommodityDetail({ typeID: 34 });
  assert.equal(commodity.bestAsk, 5);
  assert.equal(commodity.bestBid, 4);
  assert.equal(commodity.spread, 1);
  assert.equal(commodity.askQuantity, 40);
  assert.equal(commodity.bidQuantity, 50);
  assert.deepEqual(commodity.depth.asks, [{ price: 5, quantity: 40, orders: 2 }]);
  assert.deepEqual(commodity.depth.bids, [{ price: 4, quantity: 50, orders: 1 }]);
  assert.equal(commodity.trades.count, 2, "two fills, not the 100 units originally listed");
  assert.equal(commodity.trades.volume, 70);
  assert.equal(commodity.trades.value, 350);
  assert.equal(commodity.trades.vwap, 5);
  assert.equal(commodity.trades.lastAt, new Date(NOW - 60_000).toISOString());
});

test("a listing with no fills is stock, never a sale", () => {
  setup();
  order(1001, { id: "S9", bid: false, entered: 25, remaining: 25, price: 9, typeID: 35 });
  const commodity = market.getCommodityDetail({ typeID: 35 });
  assert.equal(commodity.askQuantity, 25);
  assert.equal(commodity.trades.count, 0);
  assert.equal(commodity.trades.volume, 0);
  assert.equal(commodity.trades.vwap, null);
  assert.equal(commodity.trades.lastPrice, null);
});

test("counterpart copies of one fill count once, including a repeated wallet entry", () => {
  setup();
  const fill = { buyer: 1001, seller: 1002, quantity: 10, price: 7, atOffsetMs: -30_000 };
  tx(1001, { id: 601, ...fill });
  tx(1001, { id: 601, ...fill }); // the same entry read twice
  tx(1002, { id: 602, ...fill });
  const page = market.getMarketPage({ view: "trades" });
  assert.equal(page.total, 1);
  assert.deepEqual([...page.rows[0].transactionIDs].sort((a, b) => a - b), [601, 602]);
  assert.equal(page.rows[0].buyer.name, "Ana Trader");
  assert.equal(page.rows[0].seller.name, "Ben Miner");
  assert.equal(page.rows[0].total, 70);
});

test("identical fills in the same second stay distinct trades", () => {
  setup();
  const fill = { buyer: 1001, seller: 1002, quantity: 10, price: 7, atOffsetMs: -30_000 };
  tx(1001, { id: 701, ...fill });
  tx(1001, { id: 702, ...fill });
  tx(1002, { id: 703, ...fill });
  tx(1002, { id: 704, ...fill });
  let page = market.getMarketPage({ view: "trades" });
  assert.equal(page.total, 2);
  assert.equal(market.getCommodityDetail({ typeID: 34 }).trades.volume, 20);

  // A third buy copy whose sell copy is outside the scanned wallets is a
  // third trade, not merged into either of the identical fills.
  setup();
  tx(1001, { id: 701, ...fill });
  tx(1001, { id: 702, ...fill });
  tx(1001, { id: 705, ...fill });
  tx(1002, { id: 703, ...fill });
  tx(1002, { id: 704, ...fill });
  page = market.getMarketPage({ view: "trades" });
  assert.equal(page.total, 3);
});

test("corporation wallets and pilots are distinguished, and filters match each", () => {
  setup();
  order(980001, { id: "C1", bid: false, entered: 200, remaining: 200, price: 9, typeID: 35, station: 6002 });
  data.escrow.set("C1", { ownerId: 1003, walletOwnerId: 980001 });
  order(1001, { id: "P1", bid: true, entered: 5, remaining: 5, price: 8, typeID: 35, station: 6002 });
  data.corpTx.set(980001, [{
    transactionID: 801, transactionDate: filetime(NOW - 30_000), typeID: 35,
    quantity: 5, price: 11, stationID: 6002,
    buyerID: 1003, sellerID: 9002,
    accountID: 980001 * 16 + 1, buyerAccountID: 980001 * 16 + 1, sellerAccountID: 9002 * 16,
  }]);

  const sells = market.getMarketPage({ view: "sell", item: "pyerite" });
  assert.equal(sells.total, 1);
  assert.equal(sells.rows[0].owner.kind, "corporation");
  assert.equal(sells.rows[0].owner.name, "Alpha Corp");
  assert.equal(sells.rows[0].owner.pilotName, "Cora Hauler");

  const buys = market.getMarketPage({ view: "buy", corporation: "Alpha" });
  assert.equal(buys.total, 1);
  assert.equal(buys.rows[0].owner.kind, "pilot");
  assert.equal(buys.rows[0].owner.corporationName, "Alpha Corp");

  const trades = market.getMarketPage({ view: "trades", station: "Beta Station", corporation: "980001" });
  assert.equal(trades.total, 1);
  assert.equal(trades.rows[0].buyer.kind, "corporation");
  assert.equal(trades.rows[0].buyer.pilotName, "Cora Hauler");
  assert.equal(trades.rows[0].seller.kind, "pilot");

  const searched = market.getMarketPage({ view: "sell", search: "Cora" });
  assert.equal(searched.total, 1, "search finds the pilot acting for the corporation");
  assert.equal(market.getMarketPage({ view: "sell", station: "6001" }).total, 0);
});

test("a corporation fill paired with a personal copy keeps the acting pilot", () => {
  setup();
  tx(1002, { id: 811, buyer: 980001, seller: 1002, quantity: 6, price: 12, atOffsetMs: -30_000 });
  data.corpTx.set(980001, [{
    transactionID: 812, transactionDate: filetime(NOW - 30_000), typeID: 34,
    quantity: 6, price: 12, stationID: 6001,
    buyerID: 1003, sellerID: 1002,
    accountID: 980001 * 16 + 1, buyerAccountID: 980001 * 16 + 1, sellerAccountID: 1002 * 16,
  }]);
  const page = market.getMarketPage({ view: "trades" });
  assert.equal(page.total, 1);
  assert.equal(page.rows[0].buyer.kind, "corporation");
  assert.equal(page.rows[0].buyer.pilotName, "Cora Hauler");
  assert.equal(page.rows[0].seller.name, "Ben Miner");
});

test("pagination is stable and an out-of-range offset clamps to the last page", () => {
  setup();
  for (let index = 0; index < 7; index += 1) {
    order(1001, { id: `S${index}`, bid: false, entered: 1, remaining: 1, price: 10 + index, ageMs: (index + 1) * 1000 });
  }
  const first = market.getMarketPage({ view: "sell", limit: 3, offset: 0 });
  assert.deepEqual(first.rows.map((row) => row.price), [10, 11, 12]);
  assert.equal(first.total, 7);
  const second = market.getMarketPage({ view: "sell", limit: 3, offset: 3 });
  assert.deepEqual(second.rows.map((row) => row.price), [13, 14, 15]);
  const last = market.getMarketPage({ view: "sell", limit: 3, offset: 999 });
  assert.equal(last.offset, 6);
  assert.deepEqual(last.rows.map((row) => row.price), [16]);
  assert.deepEqual(last.facets.stations, [{ id: 6001, name: "Alpha Station" }]);
});

test("empty board: no orders, no trades, truthful history", () => {
  setup();
  const buys = market.getMarketPage({ view: "buy" });
  assert.equal(buys.total, 0);
  assert.deepEqual(buys.rows, []);
  const trades = market.getMarketPage({ view: "trades" });
  assert.equal(trades.total, 0);
  assert.equal(trades.history.earliestAt, null);
  assert.equal(trades.history.latestAt, null);
  assert.equal(trades.history.walletsScanned, 5, "three pilots and two corporations");
  const commodity = market.getCommodityDetail({ typeID: 34 });
  assert.equal(commodity.found, true);
  assert.equal(commodity.bestBid, null);
  assert.equal(commodity.trades.count, 0);
});

test("history is the stated seven-day window and says what it scanned", () => {
  setup();
  tx(1001, { id: 901, buyer: 9001, seller: 1001, quantity: 1, price: 2, atOffsetMs: -8 * DAY_MS });
  tx(1001, { id: 902, buyer: 9001, seller: 1001, quantity: 3, price: 2, atOffsetMs: -DAY_MS });
  const page = market.getMarketPage({ view: "trades" });
  assert.equal(page.total, 1, "the eight-day-old fill is outside the window");
  assert.equal(page.history.windowDays, 7);
  assert.equal(page.history.from, new Date(NOW - 7 * DAY_MS).toISOString());
  assert.equal(page.history.to, new Date(NOW).toISOString());
  assert.equal(page.history.earliestAt, new Date(NOW - DAY_MS).toISOString());
  assert.equal(page.history.entriesScanned, 2);
  assert.equal(page.history.entriesKept, 1);
  assert.match(page.coverage.scope, /bot pilots/);
});

test("the board is served through the token-protected dashboard routes and stays read-only", async (t) => {
  setup();
  order(1001, { id: "S1", bid: false, entered: 10, remaining: 10, price: 5 });

  const { createPlayerBotAddonApiRuntime } = require(path.join(dir, "playerBotAddonApiRuntime.js"));
  const TOKEN = "market-dashboard-test-token-000000";
  const api = createPlayerBotAddonApiRuntime({
    host: "127.0.0.1", port: 0, token: TOKEN,
    playerBots: {}, autonomy: {}, configuration: { getSettings: () => ({}) }, director: {},
    dashboard: { getSnapshot: () => ({ generatedAt: "now" }) },
    logger: { info() {}, warn() {} },
    telemetry: { recordWork() {}, start() {}, stop() {} },
  });
  t.after(() => api.shutdown());
  await api.start();
  const base = `http://127.0.0.1:${api.getDiagnostics().port}`;
  assert.equal((await fetch(`${base}/v1/dashboard/market?view=sell`)).status, 401, "no token, no board");
  const listed = await fetch(`${base}/v1/dashboard/market?view=sell&limit=5`, { headers: { authorization: `Bearer ${TOKEN}` } });
  assert.equal(listed.status, 200);
  const listedBody = await listed.json();
  assert.equal(listedBody.total, 1);
  assert.equal(listedBody.rows[0].orderID, "S1");
  const commodity = await fetch(`${base}/v1/dashboard/market-commodity?typeID=34`, { headers: { authorization: `Bearer ${TOKEN}` } });
  assert.equal(commodity.status, 200);
  assert.equal((await commodity.json()).item, "Tritanium");
  const missing = await fetch(`${base}/v1/dashboard/market-commodity`, { headers: { authorization: `Bearer ${TOKEN}` } });
  assert.equal(missing.status, 400);

  const { createDashboardServer } = require("../addons/playerbots/dashboard-server");
  const calls = [];
  const dashboard = createDashboardServer({
    host: "127.0.0.1", port: 0, token: TOKEN, apiURL: "http://evejs.invalid",
    fetch: async (url, init) => {
      calls.push({ url: String(url), init });
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
    },
  });
  await dashboard.start();
  t.after(() => dashboard.shutdown());
  const dashBase = `http://127.0.0.1:${dashboard.getDiagnostics().port}`;
  const proxied = await fetch(`${dashBase}/api/market?view=trades&station=Alpha&offset=30&limit=10`);
  assert.equal(proxied.status, 200);
  assert.match(calls[0].url, /^http:\/\/evejs\.invalid\/v1\/dashboard\/market\?/);
  assert.match(calls[0].url, /view=trades/);
  assert.match(calls[0].url, /station=Alpha/);
  assert.equal(calls[0].init.headers.authorization, `Bearer ${TOKEN}`);
  const proxiedCommodity = await fetch(`${dashBase}/api/market-commodity?typeID=34`);
  assert.equal(proxiedCommodity.status, 200);
  assert.match(calls[1].url, /\/v1\/dashboard\/market-commodity\?typeID=34/);
  assert.equal((await fetch(`${dashBase}/api/market`, { method: "POST" })).status, 405, "the board has no writes");
  assert.equal((await fetch(`${dashBase}/api/market-commodity`, { method: "POST" })).status, 405);

  const app = fs.readFileSync(path.join(__dirname, "../addons/playerbots/dashboard/js/app.js"), "utf8");
  assert.match(app, /view: "market"/);
  assert.match(app, /import \* as market from "\.\/view-market\.js"/);
  const view = fs.readFileSync(path.join(__dirname, "../addons/playerbots/dashboard/js/view-market.js"), "utf8");
  assert.match(view, /\/api\/market\?/);
  assert.match(view, /\/api\/market-commodity\?/);
  assert.doesNotMatch(view, /postJSON|method:\s*"POST"/, "the Market page never writes");
  assert.match(view, /No open \$\{view\} orders/);
  assert.match(view, /commodity\//);
});
