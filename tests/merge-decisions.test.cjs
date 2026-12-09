"use strict";

// Verification tests for Roadmap Decisions 1–7 after merging upstream cc3bed2.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const BOTS = path.resolve(__dirname, "../integration/server/server/src/services/playerbots");

test("Decision 1: cheapest compatible ammo selection and random non-laser combat ammo reload", () => {
  const supply = require(path.join(BOTS, "playerBotSupplyRuntime.js"));
  const ranges = require(path.join(BOTS, "playerBotCombatRangeRuntime.js"));

  const cheapest = supply.selectCheapestCompatibleCharges(486, 60003760, {
    maxTypes: 3,
    fitting: { isChargeCompatibleWithModule: (_w, c) => [182, 183, 184, 185].includes(c) },
    registry: {
      listItemTypes: () => [
        { typeID: 182, categoryID: 8, groupID: 83, published: true },
        { typeID: 183, categoryID: 8, groupID: 83, published: true },
        { typeID: 184, categoryID: 8, groupID: 83, published: true },
        { typeID: 185, categoryID: 8, groupID: 83, published: true },
      ],
    },
    economy: {
      listSellOffers: (id) => ({
        182: [{ stationID: 60003760, price: 40, quantity: 1000, ownerID: 1 }],
        183: [{ stationID: 60003760, price: 10, quantity: 1000, ownerID: 1 }],
        184: [{ stationID: 60003760, price: 25, quantity: 1000, ownerID: 1 }],
        185: [{ stationID: 60003760, price: 15, quantity: 1000, ownerID: 1 }],
      }[id] || []),
    },
  });
  assert.deepEqual(cheapest, [183, 185, 184], "selects 3 cheapest compatible non-laser charges");

  const opts = [
    { chargeTypeID: 183, range: 10_000, dps: 50 },
    { chargeTypeID: 185, range: 10_000, dps: 55 },
    { chargeTypeID: 184, range: 10_000, dps: 60 },
  ];
  assert.equal(ranges.chooseRandomAmmo(opts, 8_000, () => 0.0).chargeTypeID, 183);
  assert.equal(ranges.chooseRandomAmmo(opts, 8_000, () => 0.5).chargeTypeID, 185);
  assert.equal(ranges.chooseRandomAmmo(opts, 8_000, () => 0.99).chargeTypeID, 184);
});

test("Decision 2: audited fit progression fixes SDE typeIDs, Talos/Skiff/Venture fits, and fuses resolver", () => {
  const prog = require(path.join(BOTS, "playerBotFitProgression.js"));
  const resolver = require(path.join(BOTS, "playerBotFitResolver.js"));

  // Fixed DDA I (4393, not Reactive Armor Hardener 4403)
  assert.equal(prog.substituteUnavailableModule({ moduleTypeIDs: [4405] }, 4405), 4393);
  // Fixed Kinetic / Explosive Shield Amplifiers (not PI structures)
  const progSrc = fs.readFileSync(path.join(BOTS, "playerBotFitProgression.js"), "utf8");
  assert.match(progSrc, /kinShieldAmp1:\s*2545,\s*kinShieldAmp2:\s*2547/);
  assert.match(progSrc, /expShieldAmp1:\s*2529,\s*expShieldAmp2:\s*2531/);

  const catalog = prog.getDoctrineCatalog();
  const talos = catalog.piracy.find((r) => r.hullTypeID === 4308);
  assert.ok(talos && talos.moduleTypeIDs.includes(571), "Talos fits Large Hybrid Electron Blaster Cannon I (571)");
  assert.ok(talos.fitCargoPlan.some((c) => c.typeID === 238), "Talos carries Antimatter Charge L (238)");

  const skiff = catalog.mining.find((r) => r.hullTypeID === 22546);
  assert.ok(skiff && skiff.moduleTypeIDs.includes(3831) && !skiff.moduleTypeIDs.includes(3841), "Skiff fits Medium Shield Extender II");

  const venture = catalog.mining.find((r) => r.hullTypeID === 32880);
  assert.ok(venture && venture.moduleTypeIDs.includes(377) && venture.moduleTypeIDs.includes(22542), "Venture fits tank and MLU I");

  // Resolver recognizes all upstream mining hulls
  for (const id of [32880, 17480, 17478, 17476, 22548, 22546, 22544, 42244, 28606]) {
    assert.equal(resolver.isProgressionHull(id, "mining"), true, `mining hull ${id}`);
  }
});

test("Decision 3: Skill Injector wallet floor protects 350 million ISK and SKILL_PROFILE_VERSION >= 19", () => {
  const skills = require(path.join(BOTS, "playerBotFitSkills.js"));
  assert.equal(skills.computeInjectorSurplusBudget({ characterID: 1, specialty: "security" }, 349_000_000), 0);
  const prov = fs.readFileSync(path.join(BOTS, "playerBotProvisioningRuntime.js"), "utf8");
  const m = prov.match(/const SKILL_PROFILE_VERSION = (\d+);/);
  assert.ok(m && Number(m[1]) >= 19);
});

test("Decision 5: local core overlays adapted for EvEJS 261130.2", () => {
  const repro = fs.readFileSync(path.resolve(__dirname, "../integration/server/server/src/services/reprocessing/reprocessingSettlementState.js"), "utf8");
  assert.doesNotMatch(repro, /careerIndustrySources/, "removed 261130.2 deleted careerIndustrySources");
  const loot = fs.readFileSync(path.resolve(__dirname, "../integration/server/server/src/space/npc/npcLoot.js"), "utf8");
  assert.match(loot, /npcIndustryLoot/, "retained local npcIndustryLoot hook");
  assert.doesNotMatch(loot, /flushTableSync\("industryBlueprintState"\)/, "removed 261130.2 sync flush in npcLoot");
});

test("The Villager deployment disables PI work through configuration", () => {
  const wp = require(path.join(BOTS, "playerBotWorkPriorityRuntime.js"));

  const previous = process.env.EVEJS_PLAYER_BOTS_PI_ENABLED;
  try {
    delete process.env.EVEJS_PLAYER_BOTS_PI_ENABLED;
    assert.equal(wp.primaryKind({ specialty: "planetary" }), "planetary");
    process.env.EVEJS_PLAYER_BOTS_PI_ENABLED = "0";
    const pilot = { specialty: "planetary" };
    assert.equal(wp.primaryKind(pilot), "mining");
    assert.ok(!wp.workOrder(pilot, { brain: null, readOrders: () => ["planetary"],
      readPriorities: () => ({ priorityIDs: ["economy"] }) }).includes("planetary"));
  } finally {
    if (previous === undefined) delete process.env.EVEJS_PLAYER_BOTS_PI_ENABLED;
    else process.env.EVEJS_PLAYER_BOTS_PI_ENABLED = previous;
  }
});
