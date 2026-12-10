"use strict";

const assert = require("node:assert/strict");
const root = "/app/server/src/";
const load = (name) => require(root + name);
const stake = 1_000_000_000;
const receiptKey = "/_villagerStarterAssets07";
const journalDescription = "Villager corporation opening capital";

function requireSuccess(result, context) {
  assert.ok(result?.success, context + ": " + (result?.errorMsg || result?.message || "failed"));
  return result.data;
}

async function apply(db, mode) {
  const prior = db.read("playerBots", receiptKey);
  const allowWrites = mode === "apply";
  if (!allowWrites) assert.ok(prior.success && prior.data.status === "complete");
  const corps = load("services/corporation/corporationState");
  const wallets = load("services/corporation/corpWalletState");
  const characters = load("services/character/characterState");
  const items = load("services/inventory/itemStore");
  const fittings = load("services/fitting/liveFittingState");
  const ships = load("services/playerbots/playerBotFitResolver");
  const operations = load("services/playerbots/playerBotOperationRuntime");
  const space = load("services/playerbots/playerBotSpaceRuntime");
  const skills = load("services/skills/skillState");
  const { collectRequiredSkills } = load("services/playerbots/playerBotStarterOrcaRuntime");
  const { jumpSessionToDockableLocation } = load("space/transitions");
  const { getUpgradePackageNeeds } = operations._testing;
  const rungs = new Map([
    ["porpoise", ships.getRungs("mining-command").find((entry) => entry.id === "porpoise")],
    ["venture-safe", ships.getRungs("mining").find((entry) => entry.id === "venture-safe")],
    ["iteron-mark-v", ships.getRungs("trade", 8).find((entry) => entry.id === "iteron-mark-v")],
    ["drake", ships.getRungs("security", 1).find((entry) => entry.id === "drake")],
  ]);
  assert.ok([...rungs.values()].every(Boolean));
  const orcaGrants = db.read("playerBots", "/_starterOrcaGrants");
  assert.equal(Object.keys(orcaGrants.success ? orcaGrants.data : {}).length, 0);
  const roster = Object.values(requireSuccess(db.read("playerBots", "/"), "read fixed profiles"))
    .filter((entry) => Number(entry?.characterID) > 0);
  assert.equal(roster.length, 280);
  const groups = new Map();
  for (const profile of roster) {
    const group = groups.get(profile.corporationID) || [];
    group.push(profile);
    groups.set(profile.corporationID, group);
  }
  assert.equal(groups.size, 14);
  const storedState = prior.success ? prior.data : { status: "running", pilots: {} };
  const pilots = storedState.pilots;
  const checkOpeningLoad = storedState.status !== "complete";
  function save() {
    requireSuccess(db.write("playerBots", receiptKey, { ...storedState, pilots }), "record starter assets");
    requireSuccess(db.flushTablesSync(["playerBots"]), "flush pilot receipts");
  }
  const walletRows = [];
  let balanceGrants = 0;
  let packageGrants = 0;
  const fittingRows = [];
  const support = [[3426,5], [3413,5], [3425,5], [3318,5], [11207,4], [3449,4], [3436,5]];
  const lineup = (profile) => {
    if (profile.starterCommandPilot) return rungs.get("porpoise");
    if (profile.specialty === "industry" || profile.specialty === "mining") return rungs.get("venture-safe");
    if (profile.specialty === "trade") return rungs.get("iteron-mark-v");
    assert.ok(["security", "sovereignty", "piracy"].includes(profile.specialty));
    return rungs.get("drake");
  };
  const requirements = new Map();
  for (const [id, rung] of rungs) {
    requirements.set(id, collectRequiredSkills({
      hullTypeID: rung.hullTypeID, slots: rung.fitSlotPlan,
      drones: rung.droneTypeIDs.map((typeID) => ({ typeID })),
      cargo: rung.fitCargoPlan, supportSkills: support,
    }));
  }

  for (const [corporationID, members] of groups) {
    const corp = corps.getCorporationRecord(corporationID);
    assert.ok(corp && members.every((entry) => entry.hubStationID === corp.stationID));
    assert.equal(members.filter((entry) => entry.starterCommandPilot).length, 1);
    const key = `villager:07:capital:${corporationID}`;
    const getReceipt = () => wallets.getCorporationWalletDivision(corporationID, 1000)?.adjustmentReceipts?.[key];
    if (!getReceipt() && allowWrites && storedState.status !== "complete") {
      requireSuccess(await wallets.adjustCorporationWalletDivisionBalanceAsync(corporationID, 1000, stake, {
        description: journalDescription, idempotencyKey: key, requireExactCredit: true,
      }, { source: "villager-starter-assets", idempotencyKey: key }), "credit corporation " + corporationID);
      requireSuccess(db.flushTablesSync(["corporationRuntime"]), "persist corporate wallet");
      balanceGrants++;
    }
    const receipt = getReceipt();
    assert.ok(receipt && JSON.parse(receipt.fingerprint).delta === stake, "Missing corporation capital receipt");
    const journal = wallets.getCorporationWalletJournal(corporationID, { accountKey: 1000 });
    const postings = journal.filter((entry) => entry.description === journalDescription);
    assert.equal(postings.length, 1, "Expected one starter capital posting for " + corporationID);
    assert.equal(postings[0].amount, stake);
    walletRows.push({ corporationID, amount: stake, balance: wallets.getCorporationWalletBalance(corporationID, 1000),
      journalEntryID: postings[0].transactionID ?? postings[0].entryID ?? postings[0].referenceID });
  }

  // Verify a complete block early before working through all members.
  const sorted = [...roster].sort((a, b) => Number(a.corporationID) - Number(b.corporationID) || Number(a.characterID) - Number(b.characterID));
  const representatives = [...rungs.keys()].map((id) => sorted.find((entry) => lineup(entry).id === id));
  const firstIDs = new Set(representatives.map((entry) => entry.characterID));
  for (const profile of [...representatives, ...sorted.filter((entry) => !firstIDs.has(entry.characterID))]) {
    const id = profile.characterID;
    const rung = lineup(profile);
    const stationID = profile.hubStationID;
    const kitKey = `villager:07:ship:${id}:${rung.id}`;
    let saved = pilots[id];
    let character = characters.getCharacterRecord(id);
    assert.ok(character.isPlayerBot);
    if (!saved && allowWrites && storedState.status !== "complete") {
      const session = space.getActorSession(profile);
      if (character.stationID !== stationID) {
        assert.ok(character.stationID && !operations.hasActiveOperation(id), "Pilot is not available for starter relocation");
        requireSuccess(jumpSessionToDockableLocation(session, stationID), "rebase " + id);
        character = characters.getCharacterRecord(id);
      }
      assert.equal(character.stationID, stationID);
      const trained = skills.getCharacterBaseSkillMap(id);
      const missing = requirements.get(rung.id).filter(({ typeID, level }) => (trained.get(typeID)?.skillLevel || 0) < level);
      if (missing.length) skills.grantCharacterSkillLevels(id, missing);
      const entries = getUpgradePackageNeeds(rung).map(({ typeID, quantity }) => ({
        itemType: typeID, quantity, options: typeID === rung.hullTypeID ? { singleton: 1 } : {},
      }));
      const granted = items.grantItemsToOwnerLocationIdempotent(id, stationID, items.ITEM_FLAGS.HANGAR, entries, { receiptKey: kitKey });
      const grantedItems = requireSuccess(granted, "issue starter ship kit " + id).items;
      if (!granted.duplicate) packageGrants++;
      const hull = grantedItems.find((item) => item.typeID === rung.hullTypeID);
      assert.ok(hull, "Missing starter hull receipt for " + id);
      let operation = operations.getOperation(id);
      if (!operation || operation.reviewedFitID !== rung.id || operation.status === "cancelled") {
        operation = requireSuccess({
          ...operations.startSeededShipUpgrade(profile.characterName, rung.role, rung, stationID),
          get data() { return operations.getOperation(id); },
        }, "start native ship upgrade " + id);
      }
      for (let attempt = 0; operation.status === "active" && attempt < 8; attempt++) {
        await operations._testing.advanceUpgrade(operation, profile);
        operation = operations.getOperation(id);
      }
      assert.equal(operation.status, "completed", JSON.stringify({
        id, rung: rung.id, stage: operation.stage, message: operation.lastAction,
      }));
      character = characters.getCharacterRecord(id);
      assert.equal(character.shipID, hull.itemID);
      saved = { characterID: id, shipID: hull.itemID, hullTypeID: rung.hullTypeID,
        corporationID: profile.corporationID, stationID, fitting: rung.id };
      pilots[id] = saved;
      if (firstIDs.has(id) || Object.keys(pilots).length % 10 === 0) {
        save();
        console.log("[Villager07] " + JSON.stringify({ fitted: Object.keys(pilots).length, last: saved }));
      }
    }
    assert.ok(saved && saved.fitting === rung.id);
    const trained = skills.getCharacterBaseSkillMap(id);
    for (const { typeID, level } of requirements.get(rung.id)) assert.ok(trained.get(typeID)?.skillLevel >= level);
    assert.equal(character.shipID, saved.shipID);
    assert.equal(character.shipTypeID, saved.hullTypeID);
    const hulls = items.listCharacterItems(id).filter((item) => item.typeID === saved.hullTypeID);
    assert.equal(hulls.length, 1);
    const installed = items.listCharacterItems(id, { locationID: saved.shipID });
    for (const slot of rung.fitSlotPlan) {
      const item = installed.find((entry) => entry.flagID === slot.flagID && entry.typeID === slot.typeID);
      assert.ok(item && fittings.isEffectivelyOnlineModule(item), `Missing online ${slot.typeID} in slot ${slot.flagID} on ${id}`);
      assert.deepEqual(fittings.getMissingRequiredSkills(id, item.typeID), []);
    }
    const droneCount = installed.filter((item) => item.flagID === 87).reduce((sum, item) => sum + item.stacksize, 0);
    assert.equal(droneCount, rung.droneTypeIDs.length);
    const cargoProof = rung.fitCargoPlan.map((cargo) => {
      const count = installed.filter((item) => item.typeID === cargo.typeID &&
        (!cargo.flagID || item.flagID === cargo.flagID)).reduce((sum, item) => sum + item.stacksize, 0);
      if (checkOpeningLoad) assert.ok(count >= cargo.quantity, `Missing cargo ${cargo.typeID} on ${id} (${count})`);
      return { typeID: cargo.typeID, units: count, ...(cargo.flagID && { flagID: cargo.flagID }) };
    });
    const chargeProof = [];
    for (const [flagID, typeID] of rung.chargePlan || []) {
      const charge = fittings.getLoadedChargeByFlag(id, saved.shipID, flagID);
      assert.equal(charge?.typeID, typeID, `Wrong charge in slot ${flagID} on ${id}`);
      assert.ok(charge.stacksize > 0);
      chargeProof.push({ flagID, typeID, units: charge.stacksize });
    }
    fittingRows.push({ ...saved, modules: rung.fitSlotPlan.length, drones: droneCount, cargo: cargoProof, charges: chargeProof });
  }
  assert.equal(fittingRows.filter((entry) => entry.hullTypeID === 42244).length, 14);
  assert.equal(walletRows.reduce((sum, entry) => sum + entry.amount, 0), 14_000_000_000);
  if (allowWrites && storedState.status !== "complete") {
    storedState.status = "complete";
    save();
    requireSuccess(db.flushTablesSync(["items", "characters", "skills", "corporationRuntime", "playerBots"]), "persist starter assets");
  }
  return { balanceGrants, packageGrants, capital: walletRows, ships: fittingRows };
}

async function run() {
  const mode = process.env.VILLAGER_07_RUN;
  assert.ok(["apply", "verify"].includes(mode));
  assert.equal(process.env.VILLAGER_07_VOLUME, "evejs-villager-candidate-261130-2-data");
  assert.equal(process.env.EVEJS_PLAYER_BOTS_AUTOWORK, "0");
  assert.equal(process.env.EVEJS_PLAYER_BOTS_STARTING_CAPITAL, "0");
  assert.equal(process.env.EVEJS_PLAYER_BOTS_TRADER_CAPITAL, "0");
  const db = load("gameStore");
  if (mode === "apply") {
    assert.equal(process.env.EVEJS_GAMESTORE_OWNER_ROLE, "maintenance");
    db.acquirePersistenceOwnerLease({ recover: false });
  }
  try {
    console.log("[Villager07-result] " + JSON.stringify(await apply(db, mode)));
  } finally {
    if (mode === "apply") await db.shutdown("villager-07-provision");
  }
}

if (require.main === module) run().then(() => process.exit(0)).catch((error) => {
  console.error(error.stack || error);
  process.exit(1);
});
