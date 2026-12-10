"use strict";

// A buy order paid from a corporation wallet buys for the corporation: goods
// sold into it go to Corporation Deliveries (flag 62) at the order's station.
// A personal buy order still delivers to the buyer's hangar, and a fill saga
// saved before the change (no delivery fields) finishes the old way.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const FILE = path.join(__dirname, "../integration/server/server/src/services/market/marketProxyService.js");
const text = fs.readFileSync(FILE, "utf8");

test("corporation buy orders deliver to Corporation Deliveries; personal ones to the hangar", () => {
  const build = text.slice(text.indexOf("function buildPlayerBuyFillSaga"), text.indexOf("async function compensatePlayerBuyFillSaga"));
  assert.match(build, /const corporationBuyerID = escrowRecord && escrowRecord\.isCorp\s*\?\s*normalizePositiveInteger\(escrowRecord\.walletOwnerId, 0\)\s*:\s*0;/);
  assert.match(build, /deliveryOwnerID: corporationBuyerID \|\| buyerCharacterID,/);
  assert.match(build, /deliveryFlagID: corporationBuyerID \? ITEM_FLAGS\.CORP_DELIVERIES : ITEM_FLAGS\.HANGAR,/);
});

test("the fill moves goods where the saga says, and old sagas keep the buyer's hangar", () => {
  const run = text.slice(text.indexOf("async function executePlayerBuyFillSagaUnlocked"));
  assert.match(run, /ownerID: normalizePositiveInteger\(saga\.deliveryOwnerID, 0\) \|\| saga\.buyerCharacterID,/);
  assert.match(run, /flagID: Number\.isInteger\(saga\.deliveryFlagID\) \? saga\.deliveryFlagID : ITEM_FLAGS\.HANGAR,/);
});

test("Villager bots use corporation orders and keep personal purchases immediate", (t) => {
  const dir = path.join(path.dirname(FILE), "../playerbots");
  const policy = require(path.join(dir, "playerBotMarketPolicy"));
  const villager = require(path.join(dir, "playerBotVillagerEconomyRuntime"));
  t.mock.method(villager, "enabled", () => true);
  t.mock.method(villager, "isPlayerManaged", (id) => id === 98_000_003);
  const bot = { _playerBotActor: true, sessionType: "playerbot-actor" };
  const human = { characterID: 140_000_007 };
  const personal = { isCorp: false };
  const blacked = { isCorp: true, id: 98_000_003 };
  const autonomous = { isCorp: true, id: 98_000_005 };
  assert.equal(policy.canSubmitOrder(bot, personal, 0), true);
  assert.equal(policy.canSubmitOrder(bot, personal, 14), false);
  assert.equal(policy.canSubmitOrder(bot, personal, 14, true), false);
  assert.equal(policy.canSubmitOrder(bot, personal, 0, true), false);
  assert.equal(policy.canSubmitOrder(bot, blacked, 0), false);
  assert.equal(policy.canSubmitOrder(bot, blacked, 14, true), false);
  assert.equal(policy.canSubmitOrder(bot, autonomous, 14), true);
  assert.equal(policy.canSubmitOrder(bot, autonomous, 14, true), true);
  assert.equal(policy.canSubmitOrder(human, personal, 14, true), true);
  assert.equal(policy.canSubmitOrder(human, blacked, 14), true);
});
