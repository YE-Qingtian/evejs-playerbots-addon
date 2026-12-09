"use strict";

// Corporation hangars: bots get roles for divisions 1-5 in any corporation,
// bot-run corporations name the divisions and rent the office, and deposits
// go to the division for the kind of work.
const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");

const DIR = path.resolve(__dirname, "../integration/server/server/src/services/playerbots");
const BOT_CORP = 98000001;
const PLAYER_CORP = 98000050;
const STATION = 60003760;

function world() {
  const hangars = require(path.join(DIR, "playerBotCorpHangarRuntime.js"));
  const { deps } = hangars._testing;
  hangars._testing.reset();
  const runtimes = new Map([
    [BOT_CORP, { members: { 1: { roles: "1", rolesAtHQ: "0", rolesAtBase: "0", rolesAtOther: "0" }, 2: { roles: "0" } }, divisionNames: { 1: "Division 1", 6: "Spare" }, offices: {} }],
    [PLAYER_CORP, { members: { 3: { roles: "0" }, 900: { roles: "0" } }, divisionNames: {}, offices: {} }],
  ]);
  const calls = [];
  Object.assign(deps, {
    runtime: () => ({
      getCorporationMember: (corp, id) => JSON.parse(JSON.stringify(runtimes.get(corp).members[String(id)] || null)),
      updateCorporationRuntime: (corp, updater) => updater(runtimes.get(corp)),
      syncMemberStateToCharacterRecord: () => {},
      getCorporationDivisionNames: (corp) => ({ ...runtimes.get(corp).divisionNames }),
      getCorporationOffices: (corp) => Object.values(runtimes.get(corp).offices),
    }),
    corporations: () => ({ getCorporationRecord: (id) => ({ [BOT_CORP]: { ceoID: 1 }, [PLAYER_CORP]: { ceoID: 900 } })[id] || null }),
    playerBots: () => ({ hasBotProfile: (id) => Number(id) < 100 }),
    space: () => ({ getActorSession: (bot) => ({ characterID: bot.characterID, stationid: STATION }) }),
    offices: () => ({ Handle_RentOffice: async (args, session) => {
      calls.push(["rent", session.characterID]);
      runtimes.get(BOT_CORP).offices.o1 = { officeID: 70001, stationID: STATION };
    } }),
    logger: () => ({ info() {}, warn() {} }),
  });
  return { hangars, runtimes, calls };
}

const mask = (value) => BigInt(String(value || "0"));

test("bots get hangar roles 1-5 in bot and player corporations; people are left alone", () => {
  const { hangars, runtimes } = world();
  assert.equal(hangars.grantHangarRoles(BOT_CORP, 2), true);
  assert.equal(hangars.grantHangarRoles(PLAYER_CORP, 3), true, "a bot in a player corporation too");
  assert.equal(hangars.grantHangarRoles(PLAYER_CORP, 900), false, "never a person's roles");
  for (const field of ["rolesAtHQ", "rolesAtBase", "rolesAtOther"]) {
    assert.equal(mask(runtimes.get(PLAYER_CORP).members[3][field]) & hangars.BOT_HANGAR_ROLES, hangars.BOT_HANGAR_ROLES);
  }
  assert.equal(mask(runtimes.get(BOT_CORP).members[2].roles) & 1n, 0n, "no director role is handed out");
  assert.equal(mask(runtimes.get(PLAYER_CORP).members[3].roles) & 262144n, 0n, "division 6 stays closed");
  assert.equal(mask(runtimes.get(PLAYER_CORP).members[3].roles) & hangars.BOT_HANGAR_ROLES, 0n);
  assert.equal(hangars.grantHangarRoles(BOT_CORP, 2), false, "checked once per ten minutes");
});

test("a warehouse role refresh migrates legacy bits without losing Trader or wallet access", () => {
  const { hangars, runtimes } = world();
  const member = runtimes.get(PLAYER_CORP).members[3];
  const traderAndWallet = (1n << 54n) | 134217728n;
  member.roles = (traderAndWallet | hangars.BOT_HANGAR_ROLES).toString();
  assert.equal(hangars.grantHangarRoles(PLAYER_CORP, 3), true);
  assert.equal(mask(member.roles), traderAndWallet);
  assert.equal(mask(member.rolesAtHQ), hangars.BOT_HANGAR_ROLES);
});

test("bot corporations label the ship reserve and preserve custom hangar names", () => {
  const { hangars, runtimes } = world();
  runtimes.get(BOT_CORP).divisionNames[3] = "Our Factory";
  hangars.nameDivisions(BOT_CORP);
  assert.deepEqual(runtimes.get(BOT_CORP).divisionNames, { 1: "1 - Mining", 2: "2 - Planetary", 3: "Our Factory", 4: "4 - Trade", 5: "5 - Combat", 6: "Spare" });
  assert.equal(hangars.nameDivisions(BOT_CORP), false);
  runtimes.get(BOT_CORP).divisionNames[6] = "Division 6";
  assert.equal(hangars.nameDivisions(BOT_CORP), true);
  assert.equal(runtimes.get(BOT_CORP).divisionNames[6], "6 - Ship");
  assert.equal(hangars.nameDivisions(PLAYER_CORP), false);
});

test("the bot CEO docked at headquarters rents the office; deposits go to the division for the work", async () => {
  const { hangars, calls } = world();
  assert.equal(await hangars.prepareDeposit({ characterID: 2 }, BOT_CORP, STATION, "mine"), null, "only the CEO rents");
  const mining = await hangars.prepareDeposit({ characterID: 1 }, BOT_CORP, STATION, "mine");
  assert.deepEqual(JSON.parse(JSON.stringify(mining)), { locationID: 70001, flagID: 115, division: 1, label: "corporation hangar 1 (Mining)" });
  const planetary = await hangars.prepareDeposit({ characterID: 2 }, BOT_CORP, STATION, "pi-collect");
  assert.equal(planetary.flagID, 116, "PI goods go to hangar 2 once the office exists");
  assert.deepEqual(calls, [["rent", 1]], "rented once");
  assert.equal(await hangars.prepareDeposit({ characterID: 3 }, PLAYER_CORP, STATION, "mine"), null, "a player corporation rents its own office");
});

test("deposits use the prepared hangar, a hand-picked division, or Deliveries when chosen", () => {
  const deposit = require(path.join(DIR, "playerBotCorpDepositRuntime.js"));
  let saved = {};
  deposit.configure({
    store: () => ({ read: () => saved, write: (value) => { saved = value; } }),
    corporations: () => ({ getCorporationOffices: () => [] }),
  });
  const prepared = { locationID: 70001, flagID: 116, label: "corporation hangar 2 (Planetary)" };
  const { describeTarget } = deposit._testing;
  assert.equal(describeTarget(BOT_CORP, STATION, prepared).flagID, 116);
  saved = { [BOT_CORP]: { enabled: true, target: "deliveries", division: 1 } };
  deposit.configure({ store: () => ({ read: () => saved, write: (value) => { saved = value; } }) });
  assert.equal(describeTarget(BOT_CORP, STATION, prepared).flagID, 116, "an old saved default of Deliveries moves to hangars");
  deposit.updateSettings(BOT_CORP, { target: "hangar", division: 6 });
  assert.equal(describeTarget(BOT_CORP, STATION, prepared).flagID, 120, "a division chosen by hand wins");
  deposit.updateSettings(BOT_CORP, { target: "deliveries", deliveriesChosen: true });
  assert.equal(describeTarget(BOT_CORP, STATION, prepared).flagID, 62, "Deliveries chosen by hand");
  deposit.reset();
});

test("industrial haul transfers a 1,500 m³ mining lot with durable inventory receipts", async () => {
  const deposit = require(path.join(DIR, "playerBotCorpDepositRuntime.js"));
  const source = 60000011;
  const shipID = 10001;
  const rows = new Map([[100, { itemID: 100, ownerID: BOT_CORP, locationID: source, flagID: 62, units: 150000 }]]);
  const receipts = [];
  const credits = new Map([[100, { corporationID: BOT_CORP, characterID: 3, quantity: 150000, units: 140000 }]]);
  deposit.configure({
    store: () => ({ read: () => ({}) }),
    creditStore: () => ({ get: id => credits.get(id), set: (id, credit) => credits.set(id, credit) }),
    corporations: () => ({ getCorporationOffices: () => [] }),
    hangars: () => ({ prepareDeposit: async () => ({ locationID: 70001, flagID: 115, label: "Mining" }) }),
    itemStore: () => ({
      findItemById: id => rows.get(id),
      transferItemToOwnerLocationIdempotent(id, ownerID, locationID, flagID, quantity, opts) {
        if (!opts.fingerprint) return { success: false, errorMsg: "INVALID_IDEMPOTENCY_KEY" };
        receipts.push({ ...opts, quantity });
        const item = { ...rows.get(id), ownerID, locationID, flagID };
        rows.set(id, item);
        return { success: true, data: { quantity: item.units, changes: [{ item }] } };
      },
    }),
  });
  try {
    const operation = { operationID: "HAUL", corporationID: BOT_CORP, stage: "to-source",
      miningShipment: { sourceStationID: source, destinationStationID: STATION, itemIDs: [100] } };
    const visited = [];
    const kit = {
      inventory: { FLAG_CARGO: 5, getCargoBayFree: () => 16000, getUnitVolume: () => 0.01, unitsOf: item => item.units },
      getCharacterRecord: () => ({ corporationID: BOT_CORP, shipID }),
      travelToStation(_operation, _bot, stationID) { visited.push(stationID); return null; },
      save() {}, record() {}, block(_op, status, message) { throw new Error(status + " " + message); },
      finish(_op, message) { return message; },
    };
    assert.match(await deposit.advanceMiningShipment(operation, { characterID: 2 }, kit), /150000 units/);
    assert.deepEqual(visited, [source, STATION]);
    assert.equal(receipts[0].quantity, 150000);
    assert.equal(receipts[0].fingerprint.shipID, shipID);
    assert.equal(receipts[1].fingerprint.corporationID, BOT_CORP);
    assert.equal(rows.get(100).ownerID, BOT_CORP);
    assert.equal(rows.get(100).locationID, 70001);
    assert.equal(credits.get(100).characterID, 3);
    assert.equal(credits.get(100).units, 140000);
  } finally {
    deposit.reset();
  }
});

test("a legacy miner already docked at HQ releases its remote stock for pickup in place", async () => {
  const deposit = require(path.join(DIR, "playerBotCorpDepositRuntime.js"));
  const source = 60000011;
  const items = [{ itemID: 123, typeID: 36, ownerID: 2, locationID: source, flagID: 4, units: 13000 }];
  const pendingPickups = {};
  deposit.configure({
    store: () => ({ read: () => ({}) }),
    pickupStore: () => ({ read: () => pendingPickups, save: () => {} }),
    corporations: () => ({ getCorporationOffices: () => [] }),
    hangars: () => ({ prepareDeposit: async () => null }),
    registry: () => ({ resolveItemByTypeID: () => ({ categoryID: 4 }) }),
    itemStore: () => ({ transferItemToOwnerLocationIdempotent(id, ownerID, locationID, flagID) {
      const item = items.find(row => row.itemID === id);
      Object.assign(item, { ownerID, locationID, flagID });
      return { success: true };
    } }),
  });
  try {
    const operation = { operationID: "LEGACY", corporationID: BOT_CORP, characterID: 2,
      kind: "mine", autonomous: true, homeStationID: source, depositStationID: STATION, depositedUnits: 500 };
    const kit = {
      inventory: { listHangar: (_bot, station) => items.filter(item => item.locationID === station && item.ownerID === 2),
        unitsOf: item => item.units, listCargo: () => [] },
      getCharacterRecord: () => ({ stationID: STATION }),
      travelToStation() { throw new Error("The miner is already at HQ"); },
      record() {}, save() {},
      finish(_op, message) { return message; },
      block(_op, _status, message) { throw new Error(message); },
    };
    assert.match(await deposit.advance(operation, { characterID: 2 }, kit), /13000 remaining mining unit/);
    assert.equal(items[0].locationID, source, "the hauler still has to travel to the stock");
    assert.equal(items[0].ownerID, BOT_CORP);
    assert.equal(pendingPickups[123].stationID, source);
    assert.equal(operation.depositedUnits, 13500);
  } finally {
    deposit.reset();
  }
});

test("partial sales pay only the credited units and retain the remaining contribution", async () => {
  const fs = require("node:fs");
  const vm = require("node:vm");
  const source = fs.readFileSync(path.join(DIR, "playerBotCorpDepositRuntime.js"), "utf8");
  const extract = name => source.match(new RegExp(`(?:async )?function ${name}\\([\\s\\S]*?\\n}`))[0];
  const payments = [];
  const credits = new Map();
  const pickups = {};
  const finish = vm.runInNewContext(
    extract("creditedUnits") + "\n" + extract("finishMiningSale") + "\nfinishMiningSale",
    {
      authorizeWalletPayout: () => ({}),
      miningCredits: () => ({ set: (id, value) => credits.set(id, value) }),
      miningPickups: () => ({ read: () => pickups, save() {} }),
      require: (id) => id === "./playerBotVillagerEconomyRuntime" ? { enabled: () => false } : class {
        async Handle_GiveCashFromCorpAccount(args, _session, options) {
          payments.push([args, options.idempotencyKey]);
          return { success: true };
        }
      },
    },
  );
  const operation = { operationID: "HAUL", corporationID: BOT_CORP, unitsSold: 50, proceeds: 100,
    saleRoute: { orderID: 9 }, miningShipment: { destinationStationID: STATION, sourceStationID: 60000011 } };
  const batch = { deliveryItemID: 7, quantity: 100,
    credit: { characterID: 3, refinerID: 4, quantity: 100, units: 80, tax: 10 } };
  const kit = { save() {}, finish() {}, block(_op, status) { assert.fail(status); } };
  await finish(operation, {}, batch, kit);
  await finish(operation, {}, batch, kit);
  assert.deepEqual(JSON.parse(JSON.stringify(payments)), [
    [[4, 5, 1000], "playerbot-mining-payout:HAUL:7:tax"],
    [[3, 76, 1000], "playerbot-mining-payout:HAUL:7:miner"],
  ]);
  assert.equal(credits.get(7).quantity, 50);
  assert.equal(credits.get(7).units, 40);
  assert.equal(credits.get(7).tax, 5);
  assert.equal(pickups[7].stationID, STATION);
});
