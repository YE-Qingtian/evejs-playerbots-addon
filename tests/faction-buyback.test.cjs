"use strict";

// The Jita faction buyback counter: bots may fill infinite seed buy orders
// for storyline/faction/deadspace/officer modules and charges in Jita, and
// nothing else there. Trader haul + BPC production hook into the existing
// trade-run and industry-chain planners.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "../integration/server/server/src/services");
const policy = require(path.join(ROOT, "playerbots/playerBotMarketPolicy"));
const villager = require(path.join(ROOT, "playerbots/playerBotVillagerEconomyRuntime"));

test("buyback classification is modules/charges in meta groups 3-6 only", () => {
  assert.equal(policy.isFactionBuybackType(1, { categoryID: 7, metaGroupID: 4 }), true);
  assert.equal(policy.isFactionBuybackType(2, { categoryID: 8, metaGroupID: 6 }), true);
  assert.equal(policy.isFactionBuybackType(3, { categoryID: 7, metaGroupID: 3 }), true);
  assert.equal(policy.isFactionBuybackType(4, { categoryID: 7, metaGroupID: 5 }), true);
  assert.equal(policy.isFactionBuybackType(5, { categoryID: 7, metaGroupID: 2 }), false);
  assert.equal(policy.isFactionBuybackType(6, { categoryID: 6, metaGroupID: 4 }), false);
  assert.equal(policy.isFactionBuybackType(7, { categoryID: 9, metaGroupID: 4 }), false);
  assert.equal(policy.isFactionBuybackType(8, null), false);
});

test("stack records without metaGroupID still classify through the type registry", () => {
  const Module = require("node:module");
  const originalLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (String(request).endsWith("itemTypeRegistry")) {
      return { resolveItemByTypeID: (typeID) => typeID === 14767 ? { categoryID: 7, metaGroupID: 5 } : null };
    }
    return originalLoad.apply(this, arguments);
  };
  try {
    // Real hangar stacks carry categoryID but no metaGroupID (NaN trap).
    assert.equal(policy.isFactionBuybackType(14767, { typeID: 14767, categoryID: 7 }), true);
    assert.equal(policy.isFactionBuybackType(99999, { typeID: 99999, categoryID: 7 }), false);
  } finally {
    Module._load = originalLoad;
  }
});

test("the Jita sale exemption needs a bot actor, Jita system, a seed order and a buyback type", () => {
  const bot = { _playerBotActor: true, sessionType: "playerbot-actor" };
  const itemType = { categoryID: 7, metaGroupID: 4 };
  assert.equal(policy.isPlayerbotBuybackSale(bot, { typeID: 1, itemType, solarSystemID: 30000142, isSeedOrder: true }), true);
  assert.equal(policy.isPlayerbotBuybackSale(bot, { typeID: 1, itemType, solarSystemID: 30000142, isSeedOrder: false }), false);
  assert.equal(policy.isPlayerbotBuybackSale(bot, { typeID: 1, itemType, solarSystemID: 30000001, isSeedOrder: true }), false);
  assert.equal(policy.isPlayerbotBuybackSale({ characterID: 5 }, { typeID: 1, itemType, solarSystemID: 30000142, isSeedOrder: true }), false);
});

test("the entry gate allows only flagged duration-0 buyback sales in Jita", () => {
  const flagged = { _playerBotActor: true, sessionType: "playerbot-actor", _villagerFactionBuybackSale: true };
  const itemType = { categoryID: 7, metaGroupID: 4 };
  assert.equal(policy.canSellInJitaBuyback(flagged, 1, 0), false); // registry has no type 1 here
  assert.equal(policy.canSellInJitaBuyback({ ...flagged, _villagerFactionBuybackSale: false }, 1, 0), false);
  assert.equal(policy.canSellInJitaBuyback(flagged, 1, 1), false);
  assert.equal(policy.isFactionBuybackType(1, itemType), true);
});

test("a flagged buyback sale may submit a duration-0 corporation sell at Jita", (t) => {
  t.mock.method(villager, "enabled", () => true);
  t.mock.method(villager, "isPlayerManaged", (id) => id === 98_000_003);
  const blacked = { isCorp: true, id: 98_000_003 };
  const bot = { _playerBotActor: true, sessionType: "playerbot-actor" };
  assert.equal(policy.canSubmitOrder(bot, blacked, 0, true), false);
  const flagged = { ...bot, _villagerFactionBuybackSale: true };
  assert.equal(policy.canSubmitOrder(flagged, blacked, 0, true), true);
  assert.equal(policy.canSubmitOrder(flagged, blacked, 1, true), false);
});

test("market, trade, haul and production wiring stays narrow", () => {
  const proxy = fs.readFileSync(path.join(ROOT, "market/marketProxyService.js"), "utf8");
  assert.match(proxy, /isPlayerbotBuybackSale\(session, \{/);
  assert.match(proxy, /canSellInJitaBuyback\(session, typeID, durationDays\)/);
  const trade = fs.readFileSync(path.join(ROOT, "playerbots/playerBotTradeRuntime.js"), "utf8");
  assert.match(trade, /_villagerFactionBuybackSale = true/);
  assert.match(trade, /isFactionBuybackType\(Number\(peeked\.typeID\), peeked\)/);
  const runs = fs.readFileSync(path.join(ROOT, "playerbots/playerBotTradeRunRuntime.js"), "utf8");
  assert.match(runs, /function planFactionBuybackHaul\(bot\)/);
  assert.match(runs, /operation\.factionBuybackHaul === true\) return advanceFactionBuybackHaul/);
  const director = fs.readFileSync(path.join(ROOT, "playerbots/playerBotDirectorRuntime.js"), "utf8");
  assert.ok((director.match(/planFactionBuybackHaul\(bot\)/g) || []).length >= 2);
  const operations = fs.readFileSync(path.join(ROOT, "playerbots/playerBotOperationRuntime.js"), "utf8");
  assert.match(operations, /run\.factionBuybackHaul \? \{\s*factionBuybackHaul: true,/);
  assert.match(operations, /run\.factionBuybackHaul \? \{ price: Number\(item\.price\) \|\| 0 \}/);
  const chain = fs.readFileSync(path.join(ROOT, "playerbots/playerBotIndustryChainRuntime.js"), "utf8");
  assert.match(chain, /reason: "buyback"/);
  assert.match(chain, /EVEJS_PLAYER_BOTS_FACTION_BUYBACK_PRODUCTION/);
});
