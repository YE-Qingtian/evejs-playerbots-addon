"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const dir = path.join(__dirname, "../integration/server/server/src/services/playerbots");
const source = name => fs.readFileSync(path.join(dir, "playerBot" + name + "Runtime.js"), "utf8");
const plain = value => JSON.parse(JSON.stringify(value));

function runtime(name, mocks = {}, env = {}) {
  const file = path.join(dir, "playerBot" + name + "Runtime.js");
  const module = { exports: {} };
  const requireFromRuntime = require("node:module").createRequire(file);
  vm.runInNewContext(source(name), {
    module, __dirname: dir, process: { env },
    require: key => Object.hasOwn(mocks, key) ? mocks[key] : requireFromRuntime(key),
  }, { filename: file });
  return module.exports;
}

function functions(name, names, context) {
  const text = source(name);
  const code = names.map(name => {
    const start = text.indexOf("function " + name + "(");
    assert.ok(start >= 0);
    return text.slice(start, text.indexOf("\n}", start) + 2);
  }).join("\n");
  return vm.runInNewContext(code + "\n({" + names.join(",") + "})", context);
}

function settingsRuntime(env = {}) {
  let saved;
  return runtime("Configuration", {
    "../../gameStore/tableRepository": { createTableRepository: () => ({
      ensureTable() {},
      flushTableSync: () => ({ success: true }),
      read: () => ({ success: Boolean(saved), data: saved }),
      write: (_table, _key, value) => { saved = value; return { success: true }; },
    }) },
  }, env);
}

const fields = {
  corpMinOperatingReserveMillions: [20, 0, 10_000],
  corpCashRecoveryThresholdMillions: [50, 0, 100_000],
  corpInstantSellThresholdMillions: [5, 0, 10_000],
  corpBpoCheapMaxMillions: [2, 0, 1_000],
  corpBpoMidMaxMillions: [50, 1, 10_000],
  corpBpoMidReserveMillions: [100, 0, 100_000],
  corpBpoExpensiveReserveMillions: [300, 0, 1_000_000],
  tradeDealMaxJumps: [8, 1, 40],
  tradeDealMaxDeals: [4, 1, 12],
};

test("live economy defaults, bounds, cross-field validation and persistence", () => {
  const config = settingsRuntime();
  for (const [key, [value, min, max]] of Object.entries(fields)) {
    assert.equal(config.getSettings()[key], value);
    assert.equal(config.getSettings().defaults[key], value);
    for (const invalid of [min - 1, max + 1, value + 0.5]) {
      assert.equal(config.updateSettings({ [key]: invalid }).success, false, key);
    }
  }
  assert.equal(config.getSettings().tradeDealPreferPartnerOverBpo, true);
  assert.equal(config.updateSettings({ corpBpoCheapMaxMillions: 60 }).success, false);
  assert.equal(config.updateSettings({ corpBpoMidReserveMillions: 301 }).success, false);
  assert.equal(config.updateSettings({ tradeDealPreferPartnerOverBpo: 0 }).success, false);
  assert.equal(config.updateSettings({
    corpBpoCheapMaxMillions: 60, corpBpoMidMaxMillions: 90,
    corpBpoMidReserveMillions: 0, corpBpoExpensiveReserveMillions: 0,
    tradeDealMaxJumps: 5, tradeDealPreferPartnerOverBpo: false,
  }).success, true);
  assert.equal(config.getSettings().corpBpoCheapMaxMillions, 60);
  assert.equal(config.getSettings().tradeDealMaxJumps, 5);
  assert.equal(config.getSettings().tradeDealPreferPartnerOverBpo, false);
  const env = settingsRuntime({ EVEJS_PLAYER_BOTS_TRADE_DEAL_PREFER_PARTNER_OVER_BPO: "0",
    EVEJS_PLAYER_BOTS_CORP_MIN_OPERATING_RESERVE_M: "25" });
  assert.equal(env.getSettings().tradeDealPreferPartnerOverBpo, false);
  assert.equal(env.getSettings().corpMinOperatingReserveMillions, 25);
});

test("blueprint tiers preserve working capital and favor nearby suppliers", () => {
  const config = settingsRuntime();
  const { blueprintPurchaseDecision } = functions("IndustryChain",
    ["economySettings", "blueprintPurchaseDecision"], { require: key => ({
      "./playerBotConfigurationRuntime": config,
      "./playerBotVillagerEconomyRuntime": { isPlayerManaged: id => id === 1 },
      "./playerBotTradeDealsRuntime": { hasNearbyBlueprintSupplier: () => true },
    })[key] });
  const decide = (price, balance, partnerHasBpo) =>
    blueprintPurchaseDecision(2, 9, price * 1e6, { balance: balance * 1e6, partnerHasBpo });
  assert.equal(decide(2, 22).tier, "cheap");
  assert.equal(decide(2, 22).allowed, true);
  assert.equal(decide(2, 21).allowed, false);
  assert.equal(decide(19, 125, false).allowed, false);
  assert.equal(decide(15, 125, false).allowed, true);
  assert.equal(decide(15, 125).allowed, false);
  assert.equal(decide(50, 500).tier, "mid");
  assert.equal(decide(50, 500).allowed, true);
  assert.equal(decide(60, 900).tier, "expensive");
  assert.equal(decide(60, 900).allowed, false);
  assert.equal(decide(60, 900, false).allowed, true);
  assert.equal(decide(60, 1_000).allowed, true);
  config.updateSettings({ tradeDealPreferPartnerOverBpo: false });
  assert.equal(decide(60, 900).allowed, true);
  assert.equal(blueprintPurchaseDecision(1, 9, 500e6, { balance: 0 }).allowed, true);
  assert.equal(blueprintPurchaseDecision(2, 9, 500e6, { balance: 0, reason: "queue" }).allowed, true);
});

test("procurement rechecks wallet balance, blueprint price and the queue reserve", () => {
  const config = settingsRuntime();
  let balance = 21e6;
  const { canProcure } = functions("IndustryChain",
    ["economySettings", "blueprintPurchaseDecision", "canProcure"], {
      corpBalance: () => balance,
      require: key => ({
        "./playerBotConfigurationRuntime": config,
        "./playerBotVillagerEconomyRuntime": { enabled: () => true, isPlayerManaged: id => id === 1 },
        "./playerBotTradeDealsRuntime": { hasNearbyBlueprintSupplier: () => true },
        "./playerBotVillagerStockPolicy": { RESERVE: 1e9 },
      })[key],
    });
  const job = { reason: "trade-deal" };
  assert.equal(canProcure(2, job, {}, 1e6), true);
  assert.equal(canProcure(2, job, {}, 1e6 + 1), false);
  assert.equal(canProcure(1, job, {}, 20e6), true);
  balance = 900e6;
  assert.equal(canProcure(2, job, { blueprint: true, typeID: 9 }, 60e6), false);
  assert.equal(canProcure(2, { reason: "queue" }, {}, 1), false);
  balance = 1.06e9;
  assert.equal(canProcure(2, { reason: "queue" }, { blueprint: true, typeID: 9 }, 60e6), true);
});

function tradeWorld() {
  const config = settingsRuntime();
  const trade = runtime("TradeDeals");
  const { deps } = trade._testing;
  const wallets = { 1: 20_001_000, 2: 0, 3: 0 };
  const goods = [
    { itemID: 11, typeID: 99, flagID: 115, quantity: 1, ownerID: 2, locationID: 202 },
    { itemID: 12, typeID: 99, flagID: 115, quantity: 1, ownerID: 3, locationID: 203 },
    { itemID: 13, typeID: 42, flagID: 116, quantity: 2, ownerID: 3, locationID: 203 },
  ];
  const receipts = new Map();
  Object.assign(deps, {
    configuration: () => config,
    now: () => new Date(2026, 11, 8, 0).getTime(),
    random: () => 0.5,
    repo: () => ({ read: () => ({ success: false }), write() {} }),
    corporations: () => ({ getCorporationRecord: id => ({ stationID: 100 + id }),
      isNpcCorporationID: () => false }),
    orders: () => ({ managedSpecialty: () => "industry" }),
    bots: () => ({ listBots: () => [1, 2, 3].map(corporationID => ({ corporationID })) }),
    grievance: () => ({ atWar: () => false, isHostileCorporation: () => false }),
    depot: () => ({ resolveDepot: id => ({ stationID: id + 100 }) }),
    world: () => ({ getStationByID: id => ({ solarSystemID: id - 100 }) }),
    home: () => ({ jumpsBetween: (a, b) => a === 2 || b === 2 ? 7 : 2 }),
    graph: () => ({ getServerGraph: () => ({ producers: new Map([[42, { blueprintTypeID: 99 }]]) }) }),
    offices: () => ({ getCorporationOffices: id => [{ stationID: id + 100, officeID: id + 200 }] }),
    economy: () => ({ getJitaReferencePrice: () => 100, JITA_BUY_STATION_ID: 777 }),
    registry: () => ({ resolveItemByTypeID: typeID => ({ name: "Item", categoryID: typeID === 99 ? 9 : 7 }) }),
    mail: () => ({ isk: String, corporationLink: String, sendToLeaders() {} }),
    logger: () => ({ info() {} }),
    villager: () => ({ enabled: () => false }),
    corpWallet: () => ({
      getCorporationWalletBalance: id => wallets[id],
      adjustCorporationWalletDivisionBalance: async (id, division, delta) => {
        assert.equal(division, 1000);
        wallets[id] += delta;
      },
    }),
    wallet: () => assert.fail("corp stock must not pay the hauler"),
    inventory: () => ({
      unitsOf: item => item.quantity,
      listHangar: (bot, stationID, typeID) => goods.filter(item =>
        item.ownerID === bot.characterID && item.locationID === stationID && item.typeID === typeID),
      getUnitVolume: () => 1,
      getCargoBayFree: () => 10,
    }),
    itemStore: () => ({
      listContainerItems: (_owner, locationID) => goods.filter(item => item.locationID === locationID),
      findItemById: id => goods.find(item => item.itemID === id),
      getIdempotentGrantReceipt: key => ({ found: receipts.has(key) }),
      transferItemToOwnerLocationIdempotent: (id, ownerID, locationID, flagID, quantity, { receiptKey }) => {
        if (receipts.has(receiptKey)) return receipts.get(receiptKey);
        const item = goods.find(row => row.itemID === id);
        Object.assign(item, { ownerID, locationID, flagID, quantity: quantity ?? item.quantity });
        const result = { success: true, data: { changes: [{ item }] } };
        receipts.set(receiptKey, result);
        return result;
      },
    }),
  });
  return { trade, config, goods, wallets };
}

test("automatic deals choose the nearest eligible HQ, including the expanded range", async () => {
  const { trade, config } = tradeWorld();
  config.updateSettings({ tradeDealMaxJumps: 1, tradeDealMaxDeals: 1 });
  assert.equal(trade._testing.jumpsBetweenCorps(1, 3), 2);
  await trade.pass();
  const deals = Object.values(trade._testing.state().deals);
  assert.deepEqual(plain(deals.map(({ a, b }) => [a, b])), [[1, 3]]);
});

test("delegate to a nearby blueprint owner and deliver corporate stock for zero personal ISK", async () => {
  const { trade, config, goods, wallets } = tradeWorld();
  config.updateSettings({ tradeDealMaxJumps: 1 });
  assert.equal(trade.hasNearbyBlueprintSupplier(1, 99), false);
  config.updateSettings({ tradeDealMaxJumps: 8 });
  assert.equal(trade.hasNearbyBlueprintSupplier(1, 99), true);
  const { order } = trade.orderFromPartnerWithBlueprint(1, 42, 30, { blueprintTypeID: 99 });
  assert.equal(order.seller, 3);
  assert.equal(order.quantity, 2, "order is capped at 25% of ISK above reserve");
  assert.equal(trade.orderFromPartnerWithBlueprint(1, 42, 30, { blueprintTypeID: 99 }).order, order);
  assert.equal(trade.openSellerOrdersFor(3)[0], order);
  const bot = { characterID: 3001, corporationID: 3 };
  let dockedAt = 103;
  const kit = {
    save() {}, record() {}, finish: (_operation, msg) => msg,
    travelToStation: async (_operation, _bot, stationID) => { dockedAt = stationID; },
  };
  const stock = goods.pop();
  assert.equal(trade.planDelivery(bot, { balance: 100_000 }), null, "wait for the owned blueprint");
  goods.push(stock);
  const operation = { operationID: "deal-test", ...trade.planDelivery(bot, { balance: 0 }) };
  assert.equal(operation.maxSpend, 0);
  assert.equal(operation.sourceStationID, 103);
  assert.equal(operation.deal.fromCorpStock, true);
  assert.equal(await trade.pickUpCorpStock(operation, bot, kit), 2);
  assert.equal(await trade.pickUpCorpStock(operation, bot, kit), 2, "retry recovers the pickup receipt");
  const run = runtime("TradeRun", {
    "./playerBotTradeDealsRuntime": trade,
    "./playerBotInventoryRuntime": {
      ...trade._testing.deps.inventory(),
      loadToCargo: (_bot, itemID) => {
        assert.equal(itemID, stock.itemID);
        stock.locationID = 3002;
        return { success: true };
      },
      unloadCargo: () => { stock.locationID = dockedAt; },
    },
  });
  operation.stage = "buy";
  await run.advance(operation, bot, kit);
  assert.equal(operation.items[0].bought, 2);
  assert.equal(operation.stage, "to-market");
  await run.advance(operation, bot, kit);
  assert.equal(stock.ownerID, 1);
  assert.equal(wallets[1], 20_000_770);
  assert.equal(wallets[3], 230);
  assert.equal(trade.openSellerOrdersFor(3).length, 0);
});

test("a seller can dispatch finished goods directly from its production complex", () => {
  const { trade, goods } = tradeWorld();
  const { deps } = trade._testing;
  deps.chains = () => ({ getPlan: id => id === 3 ? { hubStationID: 130 } : null });
  const offices = deps.offices();
  deps.offices = () => ({
    getCorporationOffices: id => [...offices.getCorporationOffices(id),
      ...(id === 3 ? [{ stationID: 130, officeID: 230 }] : [])],
  });
  const stock = goods.find(item => item.typeID === 42);
  stock.locationID = 230;
  const { order } = trade.orderFromPartnerWithBlueprint(1, 42, 2, { blueprintTypeID: 99 });
  assert.equal(order.seller, 3);
  const plan = trade.planDelivery({ characterID: 3001, corporationID: 3 }, { balance: 0 });
  assert.equal(plan.sourceStationID, 130);
  assert.equal(plan.deal.pickupOfficeID, 230);
  assert.equal(plan.maxSpend, 0);
});

test("industry pilots use mining fits and sovereignty fighters can rat between objectives", () => {
  let objective = null;
  const { chooseFallbackAssignment } = functions("Director",
    ["fighterOnly", "sovereigntyPveFallback", "chooseFallbackAssignment"], {
      process: { env: {} }, combatCoolingDown: () => false,
      require: () => ({ findClaimedObjective: () => objective }),
    });
  const operations = role => ({ getOperation: () => null, hasRoleShipFit: (_bot, requested) => requested === role });
  assert.deepEqual(plain(chooseFallbackAssignment({ specialty: "industry" }, operations("mining"))), { kind: "mine" });
  assert.deepEqual(plain(chooseFallbackAssignment({ specialty: "sovereignty" }, operations("security"))),
    { kind: "combat", mode: "security" });
  objective = {};
  assert.equal(chooseFallbackAssignment({ specialty: "sovereignty" }, operations("security")), null);
});

test("cash recovery sells excess goods into funded orders while keeping blueprints and committed units", () => {
  const config = settingsRuntime();
  let wallet = 1e6;
  const items = [
    { itemID: 1, typeID: 7, categoryID: 7, flagID: 120, locationID: 203, quantity: 4 },
    { itemID: 2, typeID: 9, categoryID: 9, flagID: 120, locationID: 203, quantity: 1 },
  ];
  const modules = {
    "./playerBotConfigurationRuntime": config,
    "./playerBotVillagerEconomyRuntime": { enabled: () => false, isPlayerManaged: id => id === 1 },
    "../corporation/corpWalletState": { getCorporationWalletBalance: () => wallet },
    "./playerBotCorpHangarRuntime": { isBotRun: id => id === 3 },
    "./playerBotSpaceRuntime": { getActorSession: () => ({}) },
    "../market/marketProxyService": { canSettleBotMiningDelivery: () => true },
    "./playerBotTradeDealsRuntime": { openSellerOrdersFor: () => [{ typeID: 7, quantity: 2, delivered: 0 }] },
    "./playerBotVillagerStockPolicy": {
      limits: () => ({ cash: wallet, committed: {}, reserve: {} }),
      surplus: ({ units, committed, equipment }) => Math.max(0, units - committed - Number(equipment)),
    },
    "./playerBotInventoryRuntime": { unitsOf: item => item.quantity },
  };
  const { cashRecovery, pickMiningSale } = functions("CorpDeposit",
    ["cashRecovery", "isMiningSaleStock", "isWarehouseSaleStock", "pickMiningSale"], {
      require: key => modules[key], isEnabled: () => true,
      canHandleMiningStock: () => true, marketChecks: new Map(), MINING_MARKET_CHECK_MS: 1000,
      saleWarehouses: (_corp, _station, recovery) => recovery ? [{ locationID: 203, flagID: 120 }] : [],
    });
  assert.equal(cashRecovery(1), null);
  const ops = {
    listActiveOperationRecords: () => [],
    findBestRegionalSaleStation: (_bot, _station, { stacks, instantBuyOnly }) => {
      assert.equal(instantBuyOnly, true);
      assert.deepEqual(plain(stacks.map(item => [item.itemID, item.quantity])), [[1, 1]]);
      return { itemID: 1, stationID: 111, orderID: 21, quantity: 1 };
    },
  };
  const depot = { stationID: 103 };
  const store = { listOwnedItems: () => items };
  const result = pickMiningSale({ characterID: 4 }, ops, 3, depot, store);
  assert.equal(result.saleRoute.instantBuyOnly, true);
  assert.equal(result.saleRoute.orderID, 21);
  wallet = 10e6;
  assert.equal(cashRecovery(3).instantBuyOnly, false);
  config.updateSettings({ corpInstantSellThresholdMillions: 11 });
  assert.equal(cashRecovery(3).instantBuyOnly, true);
  wallet = 50e6;
  assert.equal(cashRecovery(3), null);
});
