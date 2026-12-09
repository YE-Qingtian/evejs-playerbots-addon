"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const root = path.resolve(__dirname, "../integration/server/server/src/services/playerbots");
const BWF = 1030000000001;
const OIJANEN = 1030000000000;
const CORP = 98000001;
const bot = { characterID: 101, corporationID: CORP, specialty: "trade", characterName: "Hauler" };

function world(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evejs-loot-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { EVEJS_DATA_DIR: dir, EVEJS_PLAYER_BOTS_LOOT_SORTING: "1" };
  const villager = { isPlayerManaged: (id) => id === CORP };
  const offices = new Map([[BWF, 501], [OIJANEN, 502]]);
  const hangars = {
    officeAt: (corp, station) => corp === CORP && offices.has(station) ? { officeID: offices.get(station) } : null,
    officeLocationID: (office) => office?.officeID || 0,
  };
  const items = new Map();
  const flags = { HANGAR: 4, CARGO_HOLD: 5, CORP_DELIVERIES: 62 };
  const store = {
    ITEM_FLAGS: flags,
    findItemById: (id) => items.get(id),
    listContainerItems: (owner, location, flag) => [...items.values()].filter(
      (item) => item.ownerID === owner && item.locationID === location && item.flagID === flag),
    moveItemToLocation(id, locationID, flagID) {
      Object.assign(items.get(id), { locationID, flagID });
      return { success: true };
    },
    transferItemToOwnerLocation(id, ownerID, locationID, flagID, quantity) {
      const row = items.get(id);
      let moved = row;
      if (quantity && quantity < row.quantity) {
        row.quantity -= quantity;
        moved = { ...row, itemID: id + 100, quantity };
        items.set(moved.itemID, moved);
      }
      Object.assign(moved, { ownerID, locationID, flagID });
      return { success: true, data: { changes: [{ item: moved }] } };
    },
  };
  const receipts = new Map();
  store.getIdempotentGrantReceipt = (key) => ({ success: true, found: receipts.has(key) });
  store.transferItemToOwnerLocationIdempotent = (id, owner, location, flag, quantity, { receiptKey }) => {
    if (receipts.has(receiptKey)) {
      return { success: true, data: { changes: [], committedChanges: receipts.get(receiptKey) } };
    }
    const result = store.transferItemToOwnerLocation(id, owner, location, flag, quantity);
    receipts.set(receiptKey, structuredClone(result.data.changes));
    return result;
  };
  const addItem = (itemID, typeID, locationID = 501, flagID = 121, quantity = 1, ownerID = CORP) => {
    items.set(itemID, { itemID, typeID, locationID, flagID, quantity, ownerID });
  };
  const inventory = {
    unitsOf: (item) => item.quantity,
    getUnitVolume: () => 2,
    getCargoBayFree: () => 5,
    listCargo: () => store.listContainerItems(bot.characterID, 700, flags.CARGO_HOLD),
    loadToCargo: (_bot, itemID) => store.moveItemToLocation(itemID, 700, flags.CARGO_HOLD),
  };
  const types = {
    10: { name: "Scordite", categoryID: 25 },
    11: { name: "Tritanium", categoryID: 4 },
    42830: { name: "Doctrine charge", categoryID: 8 },
    13: { name: "Old module", categoryID: 7 },
    14: { name: "Meta module", categoryID: 7 },
    15: { name: "Caldari Navy module", categoryID: 7 },
    16: { name: "Salvage", categoryID: 4, groupID: 754 },
  };
  const refined = [];
  const active = [];
  const mocks = {
    "./playerBotVillagerEconomyRuntime": villager,
    "./playerBotCorpHangarRuntime": hangars,
    "./playerBotOperationRuntime": { listActiveOperations: () => active },
    "./playerBotInventoryRuntime": inventory,
    "../inventory/itemStore": store,
    "../inventory/itemTypeRegistry": { resolveItemByTypeID: (id) => types[id] },
    "./playerBotVillagerStockPolicy": { valuation: () => 20 },
    "../reprocessing/reprocessingRuntime": {
      buildReprocessingQuoteForItem: (row) => row.typeID === 13 ? { outputs: [{ typeID: 11, quantity: 1 }] } : null,
      reprocessItems: async (_session, request) => {
        refined.push(request);
        return { success: true, data: { processedItemIDs: request.itemIDs } };
      },
    },
  };
  function load(name) {
    const file = path.join(root, name + ".js");
    const module = { exports: {} };
    const localRequire = (id) => mocks[id] || (id.startsWith(".") ? require(path.join(root, id)) : require(id));
    vm.runInNewContext(fs.readFileSync(file, "utf8"), {
      module, require: localRequire, process: { env }, __dirname: root,
    }, { filename: file });
    return module.exports;
  }
  const loot = load("playerBotLootSortingRuntime");
  mocks["./playerBotLootSortingRuntime"] = loot;
  loot._resetForTests();
  return { load, loot, env, addItem, items, offices, refined, active };
}

test("exploration and combat send player-corp loot to the industry office", (t) => {
  const { load, loot, offices } = world(t);
  const exploration = load("playerBotExplorationRuntime");
  assert.deepEqual({ ...exploration._testing.decideDropoff(bot) }, { mode: "deposit", stationID: BWF });
  assert.equal(loot.playerCombatDropoffStationID(CORP), BWF);
  offices.delete(BWF);
  assert.equal(loot.playerCombatDropoffStationID(CORP), 0);
});

test("BWF files reserves, refines decayed stock, and stages sale goods; Keepstar lists", async (t) => {
  const { loot, addItem, items, refined } = world(t);
  for (let typeID = 10; typeID <= 16; typeID += 1) addItem(typeID, typeID);
  addItem(12, 42830);
  addItem(17, 14, 502);
  loot.recordListingAttempt(CORP, BWF, 13, 1);
  const listed = [];
  const session = { corporationID: CORP, structureID: BWF };
  const deps = {
    space: () => ({ getActorSession: () => session }),
    economy: () => ({ getJitaReferencePrice: () => 100 }),
    trade: () => ({ listSellOrder: async (_name, id) => {
      assert.equal(session._villagerLootSortingOrder, true);
      listed.push(id);
      return { success: true };
    } }),
  };
  const bwf = await loot.runLootSortingPass([bot], deps);
  assert.deepEqual(listed, []);
  assert.equal(bwf.stagedForMarket, 1);
  assert.equal(bwf.reprocessed, 1);
  assert.deepEqual([10, 11, 12, 14, 15, 16].map((id) => items.get(id).flagID), [115, 117, 119, 120, 121, 117]);
  assert.deepEqual([...refined[0].itemIDs], [13]);
  assert.equal(refined[0].outputFlagID, 117);
  assert.equal(refined[0].outputLocationID, 501);

  session.structureID = OIJANEN;
  assert.equal((await loot.runLootSortingPass([bot], deps)).listed, 1);
  assert.deepEqual(listed, [17]);
});

for (const hasMarketOffice of [true, false]) {
  test(`market haul respects capacity and concurrency and files at Keepstar (office: ${hasMarketOffice})`, async (t) => {
    const { load, loot, addItem, items, offices, active } = world(t);
    if (!hasMarketOffice) offices.delete(OIJANEN);
    addItem(1, 14, 501, loot.OUTGOING_MARKET_FLAG_ID, 4);
    addItem(2, 14, 700, 5, 1, bot.characterID);
    const tradeRun = load("playerBotTradeRunRuntime");
    active.push({ corporationID: CORP + 1, playerCorpMarketHaul: true });
    const plan = tradeRun.planPlayerCorpMarketHaul(bot);
    assert.deepEqual(
      [plan.kind, plan.playerCorpMarketHaul, plan.sourceStationID, plan.hubStationID, plan.sourceFlagID, plan.destFlagID],
      ["trade-run", true, BWF, OIJANEN, 120, 121],
    );
    assert.equal(plan.items[0].quantity, 2);
    const op = { ...plan, operationID: "test-haul", stage: "to-source" };
    active.push(op);
    assert.equal(tradeRun.planPlayerCorpMarketHaul(bot), null);
    const stops = [];
    const kit = {
      travelToStation: async (_op, _bot, id) => { stops.push(id); },
      save() {},
      block: (_op, _status, reason) => assert.fail(reason),
      finish: () => "done",
    };
    await tradeRun.advance(op, bot, kit);
    assert.equal(op.stage, "to-market");
    assert.equal(await tradeRun.advance(op, bot, kit), "done");
    assert.deepEqual(stops, [BWF, OIJANEN]);
    assert.equal(items.get(1).quantity, 2);
    assert.equal(items.get(2).locationID, 700);
    assert.deepEqual(items.get(101), {
      itemID: 101, typeID: 14, ownerID: CORP, locationID: hasMarketOffice ? 502 : OIJANEN,
      flagID: hasMarketOffice ? 121 : 62, quantity: 2,
    });
  });
}

test("player-managed corporations are excluded from home market eligibility", (t) => {
  const { load } = world(t);
  const market = load("playerBotCorpMarketRuntime");
  const deps = market._testing.deps;
  deps.styles = () => ({ isBotCorporation: () => true });
  deps.corporations = () => ({ getCorporationRecord: () => ({ stationID: 60000001 }) });
  deps.world = () => ({ getStationByID: () => ({ solarSystemID: 30000001 }), getSolarSystemByID: () => ({ security: 0.1 }) });
  deps.economy = () => ({ REGIONAL_HUB_STATION_IDS: {} });
  assert.ok(market.marketFor(CORP + 1));
  assert.equal(market.marketFor(CORP), null);
  assert.equal(market.planFor(bot), null);
});

test("a full-stack pickup can resume from its inventory receipt after an interrupted save", async (t) => {
  const { load, addItem, items } = world(t);
  addItem(1, 14, 501, 120);
  const tradeRun = load("playerBotTradeRunRuntime");
  const op = { ...tradeRun.planPlayerCorpMarketHaul(bot), operationID: "recover-haul", stage: "to-source" };
  let saved;
  const kit = {
    travelToStation: async () => null,
    save(current) {
      if (current.items[0].haulItemID) throw new Error("interrupted");
      saved = structuredClone(current);
    },
    block: (_op, _status, reason) => assert.fail(reason),
    finish: () => "done",
  };
  await assert.rejects(tradeRun.advance(op, bot, kit), /interrupted/);
  assert.equal(items.get(1).ownerID, bot.characterID);
  assert.equal(items.get(1).locationID, BWF);

  kit.save = () => {};
  await tradeRun.advance(saved, bot, kit);
  assert.equal(await tradeRun.advance(saved, bot, kit), "done");
  assert.equal(items.get(1).ownerID, CORP);
  assert.equal(items.get(1).locationID, 502);
  assert.equal(items.size, 1);
});
