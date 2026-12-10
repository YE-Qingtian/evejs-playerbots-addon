"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");

const mode = process.env.VILLAGER_05_RUN;
const load = (name) => require("/app/server/src/" + name);
const initializers = [
  { system: "Oijanen", region: 10000002, name: "Oijanen Keepstar", typeID: 35834 },
  { system: "BWF-ZZ", region: 10000029, name: "BWF-ZZ Sotiyo", typeID: 35827 },
];
const receiptPath = "/_villagerPlayerBase05";
const tables = ["playerBots", "skills", "skillQueues", "characters", "structures", "structureProfiles", "accessGroups"];

function requireSuccess(result) {
  assert.ok(result?.success, result?.errorMsg || result?.message || "EveJS operation failed");
  return result.data;
}

async function apply(db) {
  const skillState = load("services/skills/skillState");
  const queue = load("services/skills/training/skillQueueState");
  const world = load("space/worldData");
  const state = load("services/structure/structureState");
  const profiles = load("services/structure/structureProfilesState");
  const groups = load("services/character/accessGroupStore");
  const access = load("services/structure/structurePayloads");
  const { validateDeploymentPlacement } = load("services/structure/structureDeploymentPlacement");
  const { STRUCTURE_STATE, STRUCTURE_SERVICE_ID } = load("services/structure/structureConstants");
  const { STRUCTURE_SETTING_ID } = load("services/structure/structureServiceAuthority");
  const corporations = load("services/corporation/corporationState");
  const accounts = load("services/login/accountStore");
  const characters = load("services/character/characterState");
  const { createTableRepository } = load("gameStore/tableRepository");
  const repo = createTableRepository("service:playerbots", { strict: true });

  const roster = requireSuccess(db.read("playerBots", "/_villagerFixedRoster04"));
  assert.equal(roster.status, "complete");
  const corporation = corporations.findCorporationByFoundingOperationID("villager04:corp:1");
  const corporationID = corporation.corporationID;
  const characterID = corporation.ceoID;
  const chief = characters.getCharacterRecord(characterID);
  const account = accounts.getAccountByUserName("villager9");
  assert.equal(chief.characterName, "Villager9");
  assert.equal(Number(chief.accountId), Number(account.id));
  assert.equal(account.isGM, false);
  assert.equal(corporation.stationID, 60000529);
  const outsiderCorp = corporations.findCorporationByFoundingOperationID("evejs-playerbots:industry:villager04:6");
  const outsider = characters.getCharacterRecord(outsiderCorp.ceoID);
  assert.notEqual(outsider.allianceID, chief.allianceID);
  const chiefSession = { charid: characterID, corpid: corporationID, role: 0n };
  const outsiderSession = { charid: outsiderCorp.ceoID, corpid: outsiderCorp.corporationID, shipTypeID: 603, role: 0n };

  const source = JSON.parse(fs.readFileSync(process.env.VILLAGER_05_SKILLS || "/villager05/skills.json", "utf8"));
  assert.equal(source.character, chief.characterName);
  assert.equal(source.skills.length, 195);
  const total = source.skills.reduce((sum, skill) => sum + skill.sp, 0);
  assert.equal(total, 105884728);
  assert.equal(new Set(source.skills.map(({ typeID }) => typeID)).size, 195);
  const expected = source.skills.map(({ typeID, level, sp }) => {
    const type = skillState.getSkillTypeByID(typeID);
    assert.ok(type && Number.isInteger(level) && level >= 0 && level <= 5 && Number.isInteger(sp), "Invalid skill " + typeID);
    return {
      ...skillState.buildSkillRecord(characterID, type, level),
      skillPoints: sp, trainedSkillPoints: sp, trainingStartSP: sp, trainingDestinationSP: sp,
    };
  });

  function verifySkills(skillRows) {
    assert.equal(skillRows.length, expected.length);
    const byType = new Map(skillRows.map((row) => [row.typeID, row]));
    for (const skill of expected) assert.deepEqual(byType.get(skill.typeID), skill, "Skill differs: " + skill.typeID);
  }

  const persisted = db.read("playerBots", receiptPath);
  const prior = persisted.success ? persisted.data : null;
  if (mode === "restart") assert.ok(prior?.complete, "Step 05 must be applied offline first");

  const counts = { skills: 0, structures: 0, profileTests: 0 };
  if (!prior?.complete) {
    verifySkills(requireSuccess(skillState.replaceCharacterSkillRecords(characterID, expected)));
    requireSuccess(queue.setCharacterQueueState(characterID, { queue: [], active: false, activeStartTime: null,
      updatedAt: String(BigInt(Date.now()) * 10000n + 116444736000000000n) }));
    counts.skills = expected.length;
  }
  verifySkills(Object.values(requireSuccess(db.read("skills", "/" + characterID))));
  assert.equal(characters.getCharacterRecord(characterID).skillPoints, total);
  assert.equal(queue.getCharacterQueueState(characterID).active, false);
  assert.equal(queue.getCharacterQueueState(characterID).queue.length, 0);

  const getSystem = (name) => world.getSolarSystems().find((system) => system.solarSystemName === name || system.name === name);
  const airaken = world.getStationByID(60000529).solarSystemID;
  const hqNeighbors = world.getStargatesForSystem(airaken);
  const buildings = [];
  for (const spec of initializers) {
    const system = getSystem(spec.system);
    assert.ok(system && system.regionID === spec.region, "Wrong base system " + spec.system);
    const solarSystemID = system.solarSystemID;
    if (spec.system === "Oijanen") {
      assert.equal(world.getStationsForSystem(solarSystemID).length, 0);
      assert.ok(hqNeighbors.some((gate) => gate.destinationSolarSystemID === solarSystemID || gate.destinationSystemID === solarSystemID),
        "Oijanen is not one jump from the HQ");
    }
    const matches = state.listStructuresForSystem(solarSystemID).filter((entry) => entry.name === spec.name);
    assert.ok(matches.length <= 1, "Duplicate structure " + spec.name);
    let structure = matches[0];
    if (!structure) {
      assert.ok(!prior?.complete, "Missing already seeded structure");
      const gate = world.getStargatesForSystem(solarSystemID)[0];
      assert.ok(gate?.position);
      const positions = [5000000, -5000000, 10000000].map((x) => ({ ...gate.position, x: gate.position.x + x }));
      const position = positions.find((candidate) => validateDeploymentPlacement({
        solarSystemID, typeID: spec.typeID, position: candidate,
      }).success);
      assert.ok(position, "No valid placement for " + spec.name);
      const profile = profiles.ensureCorporationDefaultProfile(corporationID);
      const type = state.getStructureTypeByID(spec.typeID);
      structure = requireSuccess(state.createStructure({
        name: spec.name, typeID: spec.typeID, solarSystemID, position,
        ownerCorpID: corporationID, allianceID: corporation.allianceID, profileID: profile.profileID,
        state: STRUCTURE_STATE.SHIELD_VULNERABLE, hasQuantumCore: true,
        quantumCoreItemTypeID: type.defaultQuantumCoreTypeID,
        devFlags: { seeded: true, villagerPlayerBase: true },
      }));
      counts.structures++;
    }
    assert.equal(structure.typeID, spec.typeID);
    assert.equal(structure.ownerCorpID, corporationID);
    assert.equal(structure.solarSystemID, solarSystemID);
    assert.ok(profiles.getProfileForCorporation(corporationID, structure.profileID));
    assert.ok(state.canCharacterDockAtStructure(chiefSession, structure).success);
    buildings.push({ name: spec.name, structureID: structure.structureID, typeID: structure.typeID,
      solarSystemID, corporationID, profileID: structure.profileID });
  }
  const starterBases = state.listOwnedStructures(corporationID).filter((structure) => structure.devFlags?.villagerPlayerBase === true);
  assert.equal(starterBases.length, 2);

  const test = [];
  if (!prior?.complete) {
    const initialProfile = profiles.getProfileForCorporation(corporationID, buildings[0].profileID);
    assert.equal(buildings[0].profileID, buildings[1].profileID);
    assert.deepEqual(initialProfile.settingsBySettingID, {});
    const group = groups.createGroup(characterID, "Villager base access acceptance", "");
    try {
      assert.deepEqual(groups.addMembers(group.groupID, { [outsiderCorp.ceoID]: groups.MEMBERSHIP_TYPE_MEMBER }), []);
      const attempt = (building, phase, docking, fitting, offices) => {
        const structure = state.getStructureByID(building.structureID);
        const result = {
          docking: state.canCharacterDockAtStructure(outsiderSession, structure).success,
          fitting: access.characterHasStructureService(outsiderSession, structure, STRUCTURE_SERVICE_ID.FITTING),
          offices: access.characterHasStructureService(outsiderSession, structure, STRUCTURE_SERVICE_ID.OFFICES),
        };
        assert.deepEqual(result, { docking, fitting, offices }, building.name + " " + phase);
        test.push({ structureID: building.structureID, phase, ...result });
      };
      for (const building of buildings) attempt(building, "owner only", false, false, false);
      const dock = [STRUCTURE_SETTING_ID.HOUSING_CAN_DOCK, true, group.groupID];
      const office = [STRUCTURE_SETTING_ID.CORP_RENT_OFFICE, 0, group.groupID];
      assert.ok(profiles.saveProfileSettingsForCorporation(corporationID, initialProfile.profileID, [dock]));
      for (const building of buildings) attempt(building, "docking granted", true, true, false);
      assert.ok(profiles.saveProfileSettingsForCorporation(corporationID, initialProfile.profileID, [dock, office]));
      for (const building of buildings) attempt(building, "office service granted", true, true, true);
      counts.profileTests = test.length;
    } finally {
      assert.ok(profiles.saveProfileSettingsForCorporation(corporationID, initialProfile.profileID, []));
      groups.removeGroup(group.groupID);
      assert.equal(groups.getGroup(group.groupID), null);
    }
    requireSuccess(repo.write("playerBots", receiptPath, { complete: true, buildings, test }));
    requireSuccess(db.flushTablesSync(tables));
    verifySkills(Object.values(requireSuccess(db.readPersisted("skills", "/" + characterID))));
  } else {
    assert.deepEqual(buildings, prior.buildings);
  }
  return {
    mode, characterID, skillSourceCharacterID: source.characterID, skillCount: expected.length, total,
    administrativeHq: corporation.stationID, skills: source.skills, buildings,
    outsiderCharacterID: outsiderCorp.ceoID, accessChecks: prior?.test || test, counts,
  };
}

async function run() {
  assert.equal(process.env.VILLAGER_05_VOLUME, "evejs-villager-candidate-261130-2-data");
  assert.equal(process.env.EVEJS_GAMESTORE_DATA_DIR, "/var/lib/evejs/gameStore/data");
  assert.equal(process.env.EVEJS_PLAYER_BOTS_ROSTER_SEED_ENABLED, "0");
  assert.equal(process.env.EVEJS_PLAYER_BOTS_AUTOWORK, "0");
  const db = load("gameStore");
  if (mode === "offline") {
    db.acquirePersistenceOwnerLease({ recover: false });
    try {
      console.log("[Villager05-result] " + JSON.stringify(await apply(db)));
    } finally {
      await db.shutdown("villager-05-player-base");
    }
  } else {
    const { runDeploymentHealthcheck } = load("utils/deploymentHealthcheck");
    for (let attempt = 0; ; attempt++) {
      try { await runDeploymentHealthcheck({ timeoutMs: 2000 }); break; }
      catch (error) {
        if (attempt === 89) throw error;
        await new Promise((resolve) => setTimeout(resolve, 2000));
      }
    }
    console.log("[Villager05-result] " + JSON.stringify(await apply(db)));
  }
}

function report(error) {
  console.error("[Villager05-error] " + (error.stack || String(error)));
  process.exitCode = 1;
}

if (require.main === module && ["offline", "restart"].includes(mode)) run().catch(report);
