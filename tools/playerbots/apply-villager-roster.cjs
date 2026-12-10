"use strict";

// One-shot new-save initializer. Run with the named isolated volume and the
// approved fixed roster inputs. The same run verifies a completed receipt.
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const mode = process.env.VILLAGER_04_RUN;
const root = "/app/server/src";
const api = (name) => require(root + "/" + name);
const input = "/villager04/roster.json";
const table = "playerBots";
const receiptKey = "/_villagerFixedRoster04";
const accountName = "Villager9";
const allowedCounts = [63, 75, 71, 71];
const allianceExecutors = new Map([
  ["Vixen Group", 1], ["Anal Vids", 12], ["Fuck You Cash", 6], ["Sticky Dollars", 9],
]);

function check(result, context) {
  assert.ok(result && result.success !== false, `${context}: ${result?.errorMsg || result?.message || "failed"}`);
  return result;
}

async function apply(db) {
  assert.equal(process.env.VILLAGER_04_ISOLATED_VOLUME, "evejs-villager-candidate-261130-2-data");
  assert.equal(process.env.EVEJS_PLAYER_BOTS_ROSTER_SEED_ENABLED, "0");
  assert.equal(process.env.EVEJS_PLAYER_BOTS_AUTOWORK, "0");
  assert.equal(process.env.EVEJS_PLAYER_BOTS_PI_ENABLED, "0");

  const raw = fs.readFileSync(input);
  const digest = crypto.createHash("sha256").update(raw).digest("hex");
  const plan = JSON.parse(raw);
  const allCorps = plan.alliances.flatMap((entry) => entry.corporations);
  const allActors = allCorps.flatMap((entry) => entry.actors);
  const actorKeys = new Set(allActors.map((entry) => String(entry.stashId)));
  const actorNames = new Set(allActors.map((entry) => entry.eveName.toLowerCase()));
  assert.deepEqual(plan.alliances.map((entry) => entry.count), allowedCounts);
  assert.equal(plan.botCount, 280);
  assert.equal(allActors.length, 280);
  assert.equal(actorKeys.size, 280);
  assert.equal(actorNames.size, 280);
  assert.equal(allCorps.length, 14);
  assert.equal(new Set(allCorps.map((entry) => entry.groupID)).size, 14);

  const world = api("space/worldData");
  const corporations = api("services/corporation/corporationState");
  const corpRuntime = api("services/corporation/corporationRuntimeState");
  const orders = api("services/playerbots/playerBotCorpOrdersRuntime");
  const stash = api("services/playerbots/playerBotStashCatalog");
  const portrait = api("services/playerbots/playerBotPortraitRuntime");
  const portraits = api("services/character/portraitImageStore");
  const corpLogos = api("services/playerbots/playerBotCorporationLogoStore");
  const allianceLogos = api("services/corporation/allianceImageStore");
  const { resolveRuntimeImagesDir } = api("gameStore/storeRoot");
  const characters = api("services/character/characterState");
  const charNames = api("services/character/characterNameRuntime");
  const CharService = api("services/character/charService");
  const accounts = api("services/login/accountStore");
  const roles = api("services/account/accountRoleProfiles");
  const { reserveAccountID } = api("services/_shared/identityAllocator");
  const logoFiles = JSON.parse(fs.readFileSync("/villager04/logos.json"));
  const repo = api("gameStore/tableRepository").createTableRepository("service:playerbots", { strict: true });

  const accountKey = accountName.toLowerCase();
  const read = (name, key = "/") => {
    const result = db.read(name, key);
    return result.success ? result.data : null;
  };
  const existing = new Map(Object.entries(read("characters") || {})
    .filter(([, entry]) => entry?.characterName && !entry.isDeleted)
    .map(([id, entry]) => [entry.characterName.toLowerCase(), { ...entry, characterID: Number(id) }]));
  const stored = read(table, receiptKey);
  const currentBots = () => Object.entries(read(table) || {}).filter(([, value]) => Number(value?.characterID) > 0);
  const counts = { accounts: 0, humans: 0, bots: 0, corporations: 0, alliances: 0, affiliations: 0, logos: 0 };
  function exactLogo(file, encoded) {
    return fs.existsSync(file) && fs.readFileSync(file).equals(Buffer.from(encoded, "base64"));
  }

  function verifyLogo(id, inputPath, file, storeLogo) {
    const images = logoFiles[inputPath];
    const matches = () => Object.entries(images).every(([size, encoded]) => exactLogo(file(id, size), encoded));
    if (mode === "offline" && !matches()) {
      storeLogo(images);
      counts.logos++;
    }
    assert.ok(matches(), "Logo data differs from the roster input: " + inputPath);
  }

  const allowedRegions = new Set([10000002, 10000029]);
  for (const corp of allCorps) {
    const station = world.getStationByID(corp.hq.stationID);
    assert.ok(station?.officeRentalCost > 0, "HQ lacks an NPC office: " + corp.name);
    assert.equal(station.solarSystemID, corp.hq.systemID);
    assert.ok(allowedRegions.has(world.getSolarSystemByID(station.solarSystemID)?.regionID));
    if (corp.logo) assert.ok(logoFiles[corp.logo], "Missing corporation logo input: " + corp.name);
    for (const entry of corp.actors) {
      const match = stash.getPortraitSources(entry.eveName);
      assert.equal(String(match?.entry.stashId), String(entry.stashId), "Stash catalog mismatch");
      assert.ok(match?.path512 && match?.path256, "Portrait size missing: " + entry.stashId);
    }
  }
  for (const alliance of plan.alliances) {
    assert.ok(logoFiles[alliance.logo], "Missing alliance logo input: " + alliance.name);
    assert.ok(alliance.corporations.some((corp) => corp.groupID === allianceExecutors.get(alliance.name)));
  }

  if (stored) {
    assert.equal(stored.planSha256, digest, "The approved roster input differs from the original run");
    assert.ok(currentBots().every(([, bot]) => actorKeys.has(String(bot.stashId)) &&
      actorNames.has(String(bot.characterName).toLowerCase())), "The save contains unrelated bots");
  } else {
    assert.equal(mode, "offline", "Initial roster creation needs the offline game store");
    assert.equal(currentBots().length, 0, "Expected the empty candidate roster");
    assert.ok(!accounts.getAccountByUserName(accountKey) && !existing.has(accountKey), "Villager9 already exists without the roster receipt");
    for (const name of allActors.map((entry) => entry.eveName).concat(accountName)) {
      assert.ok(!existing.has(name.toLowerCase()), "Existing character would conflict with " + name);
      assert.equal(charNames.validateCharacterName(name), charNames.VALIDATION_CODE.VALID, "Invalid character name " + name);
    }
    for (const corp of allCorps) assert.ok(!corporations.findCorporationByName(corp.name), "Existing corporation " + corp.name);
    for (const alliance of plan.alliances) assert.ok(!corporations.findAllianceByExactName(alliance.name), "Existing alliance " + alliance.name);
    check(repo.write(table, receiptKey, { planSha256: digest, status: "running" }), "persist initialization receipt");
    db.flushTablesSync([table]);
  }

  const corpRows = [];
  const allianceRows = [];
  const memberRows = [];
  const joinAtInitialization = (characterID, corporationID, allianceID) => {
    const record = characters.getCharacterRecord(characterID);
    if (Number(record.corporationID) !== corporationID || Number(record.allianceID || 0) !== Number(allianceID || 0)) {
      check(corporations.setCharacterAffiliation(characterID, corporationID, allianceID), "affiliate " + characterID);
      counts.affiliations++;
    }
    assert.ok(corpRuntime.ensureCharacterMemberState(corporationID, characterID), "Missing corporation membership");
  };
  const corpFoundingKey = (corp) => corp.groupID === 1 ? "villager04:corp:1" : `evejs-playerbots:industry:villager04:${corp.groupID}`;
  function botCharacter(actor, corp, specialty) {
    const name = actor.eveName.toLowerCase();
    let player = existing.get(name);
    if (!player) {
      const result = check(CharService.createPlayerBotCharacter(actor.eveName, specialty, {
        stationID: corp.hq.stationID, gender: 0,
      }), "create fixed bot");
      assert.ok(result.data.shipProvisioned, result.data.shipError);
      player = characters.getCharacterRecord(result.data.characterID);
      existing.set(name, { ...player, characterID: result.data.characterID });
      counts.bots++;
      return result.data.characterID;
    }
    assert.equal(player.characterName, actor.eveName);
    assert.equal(player.isPlayerBot, true);
    return player.characterID;
  }

  async function materialize() {
    let account = accounts.getAccountByUserName(accountKey);
    if (!account) {
      account = roles.buildPersistedAccountRoleRecord({ id: reserveAccountID(), passwordhash: "", isGM: false, banned: false });
      check(accounts.writeAccountRecord(accountKey, account), "create normal player account");
      counts.accounts++;
    }
    let player = existing.get(accountKey);
    if (!player) {
      const id = new CharService().Handle_CreateCharacterWithDoll([accountName, 1, 0, 1, null, null, 11, 1],
        { userid: account.id, role: 0n });
      player = { ...characters.getCharacterRecord(id), characterID: id };
      existing.set(accountKey, player);
      counts.humans++;
    }
    assert.equal(Number(player.accountId), Number(account.id));
    assert.ok(!player.isPlayerBot);
    const corpsByGroup = new Map();
    for (const specification of allCorps) {
      const ceoID = specification.groupID === 1 ? player.characterID : botCharacter(specification.actors[0], specification, "industry");
      const key = corpFoundingKey(specification);
      let corp = corporations.findCorporationByFoundingOperationID(key);
      if (!corp) {
        corp = check(corporations.createCustomCorporation(ceoID, specification.name,
          { stationID: specification.hq.stationID, foundingOperationID: key }), "found corporation " + specification.name).data.corporationRecord;
        counts.corporations++;
      }
      assert.equal(corp.corporationName, specification.name);
      assert.equal(corp.ceoID, ceoID);
      assert.equal(corp.stationID, specification.hq.stationID);
      const updates = {};
      if (corp.memberLimit < specification.actors.length + Number(specification.groupID === 1)) {
        updates.memberLimit = specification.actors.length + Number(specification.groupID === 1);
      }
      if (process.env.EVEJS_PLAYER_BOTS_VILLAGER_CORP_ECONOMY === "1" && corp.taxRate !== 0.5) updates.taxRate = 0.5;
      if (Object.keys(updates).length) check(corpRuntime.updateCorporationRecord(corp.corporationID, updates),
        "set fixed corporation policy");
      corpsByGroup.set(specification.groupID, corp);
      joinAtInitialization(ceoID, Number(corp.corporationID), Number(corp.allianceID || 0));
    }
    for (const name of plan.alliances) {
      const executor = corpsByGroup.get(allianceExecutors.get(name.name));
      const key = `villager04:alliance:${allianceExecutors.get(name.name)}`;
      let alliance = corporations.findAllianceByExactName(name.name);
      if (!alliance) {
        alliance = check(corporations.createCustomAllianceForCorporation(executor.ceoID, executor.corporationID,
          name.name, { foundingOperationID: key }), "found alliance " + name.name).data.allianceRecord;
        counts.alliances++;
      }
      assert.equal(alliance.foundingOperationID, key);
      for (const specification of name.corporations) {
        const corp = corpsByGroup.get(specification.groupID);
        const liveCorp = corporations.getCorporationRecord(corp.corporationID);
        if (!liveCorp.allianceID) check(corporations.setCorporationAlliance(corp.corporationID, alliance.allianceID), "join alliance");
        else assert.equal(liveCorp.allianceID, alliance.allianceID);
        const available = orders.jobTargets(corp.corporationID, specification.actors.length);
        assert.ok(available.industry > 0 && !available.planetary);
        available.industry--;
        const specialties = ["industry", ...Object.entries(available).flatMap(([job, count]) => Array(count).fill(job))];
        for (const [index, actor] of specification.actors.entries()) {
          const specialty = specialties[index];
          const id = botCharacter(actor, specification, specialty);
          joinAtInitialization(id, corp.corporationID, alliance.allianceID);
          const old = read(table, "/" + id);
          if (!old) {
            const record = characters.getCharacterRecord(id);
            check(repo.write(table, "/" + id, {
              characterID: id, characterName: actor.eveName, stashId: actor.stashId,
              specialty, specialtyCorporationID: corp.corporationID, corporationID: corp.corporationID,
              raceID: record.raceID, hubStationID: specification.hq.stationID, status: "idle",
              currentTask: null, createdAt: new Date().toISOString(), founder: specification.groupID !== 1 && index === 0,
              ...(index === 0 && { starterCommandPilot: true }),
            }), "register fixed Stash bot");
          } else {
            assert.equal(String(old.stashId), String(actor.stashId));
            assert.equal(old.corporationID, corp.corporationID);
          }
          await portrait.ensurePortrait(id);
        }
        db.flushTablesSync([table, "characters", "corporations", "alliances", "corporationRuntime", "items", "accounts"]);
        console.log("[Villager04] " + JSON.stringify({ corporation: specification.name, actors: specification.actors.length, id: corp.corporationID }));
      }
    }
  }

  if (stored?.status !== "complete") {
    assert.equal(mode, "offline", "Resume a partially created roster offline");
    await materialize();
  }

  const accountsNow = accounts.getAccountByUserName(accountKey);
  const player = existing.get(accountKey);
  assert.ok(accountsNow && player && !player.isPlayerBot && accountsNow.isGM === false);
  assert.equal(Number(player.accountId), Number(accountsNow.id));
  const liveIDs = new Set();
  for (const group of plan.alliances) {
    const alliance = corporations.findAllianceByExactName(group.name);
    assert.ok(alliance);
    assert.equal(alliance.foundingOperationID, `villager04:alliance:${allianceExecutors.get(group.name)}`);
    const expectedCorps = [];
    let members = 0;
    for (const specification of group.corporations) {
      const corp = corporations.findCorporationByFoundingOperationID(corpFoundingKey(specification));
      assert.ok(corp);
      assert.equal(corp.corporationName, specification.name);
      assert.equal(corp.stationID, specification.hq.stationID);
      assert.equal(corp.solarSystemID, specification.hq.systemID);
      assert.equal(corp.allianceID, alliance.allianceID);
      const ceo = specification.groupID === 1 ? player : existing.get(specification.actors[0].eveName.toLowerCase());
      assert.equal(corp.ceoID, ceo.characterID);
      assert.ok(corpRuntime.getCorporationMember(corp.corporationID, corp.ceoID));
      const expectedIDs = [];
      for (const actor of specification.actors) {
        const id = existing.get(actor.eveName.toLowerCase())?.characterID;
        const character = characters.getCharacterRecord(id);
        const profile = read(table, "/" + id);
        assert.ok(profile && character && character.isPlayerBot && !character.isDeleted && !liveIDs.has(id));
        assert.equal(profile.characterName, actor.eveName);
        assert.equal(character.characterName, actor.eveName);
        assert.equal(String(profile.stashId), String(actor.stashId));
        assert.equal(profile.corporationID, corp.corporationID);
        assert.equal(profile.specialtyCorporationID, corp.corporationID);
        assert.equal(character.corporationID, corp.corporationID);
        assert.equal(character.allianceID, alliance.allianceID);
        assert.notEqual(profile.specialty, "planetary");
        assert.ok(corpRuntime.getCorporationMember(corp.corporationID, id));
        assert.ok(fs.existsSync(portraits.getCharacterPortraitFilePath(id, 512, "jpg")));
        assert.ok(fs.existsSync(portraits.getCharacterPortraitFilePath(id, 256, "jpg")));
        liveIDs.add(id);
        expectedIDs.push(id);
        memberRows.push({ stashId: actor.stashId, characterID: id, corporationID: corp.corporationID,
          allianceID: alliance.allianceID, specialty: profile.specialty, commandPilot: profile.starterCommandPilot === true });
      }
      const command = memberRows.filter((row) => row.corporationID === corp.corporationID && row.commandPilot);
      assert.equal(command.length, 1);
      assert.equal(command[0].specialty, "industry");
      if (specification.groupID === 1) {
        expectedIDs.push(player.characterID);
        assert.equal(characters.getCharacterRecord(player.characterID).corporationID, corp.corporationID);
        assert.equal(characters.getCharacterRecord(player.characterID).allianceID, alliance.allianceID);
      }
      const membersOfCorp = corpRuntime.listCorporationMembers(corp.corporationID)
        .filter((member) => !member.deleted).map((member) => Number(member.characterID)).sort((a,b) => a-b);
      assert.deepEqual(membersOfCorp, expectedIDs.sort((a,b) => a-b), "Corporation membership mismatch: " + corp.corporationName);
      const corpLogoFile = (id, size) => path.join(resolveRuntimeImagesDir(), "Corporation", id + "_" + size + ".png");
      if (specification.logo) {
        verifyLogo(corp.corporationID, specification.logo, corpLogoFile,
          (images) => check(corpLogos.getCorporationLogoStore().store(corp.corporationID, images), "install corporation logo"));
      } else {
        for (const size of corpLogos.LOGO_SIZES) assert.ok(!fs.existsSync(corpLogoFile(corp.corporationID, size)));
      }
      members += specification.actors.length;
      expectedCorps.push(corp.corporationID);
      corpRows.push({ groupID: specification.groupID, corporationID: corp.corporationID, name: corp.corporationName,
        ceoID: corp.ceoID, ceo: ceo.characterName, hqStationID: corp.stationID, hq: specification.hq.system,
        members: expectedIDs.length, bots: specification.actors.length, commandPilotID: command[0].characterID, allianceID: alliance.allianceID });
    }
    assert.equal(alliance.executorCorporationID, corpRows.find((corp) => corp.groupID === allianceExecutors.get(group.name)).corporationID);
    assert.deepEqual([...corporations.getAllianceCorporationIDs(alliance.allianceID)].map(Number).sort((a,b)=>a-b), expectedCorps.sort((a,b)=>a-b));
    verifyLogo(alliance.allianceID, group.logo, allianceLogos.getAllianceLogoFilePath, (images) => {
      for (const [size, encoded] of Object.entries(images)) {
        check(allianceLogos.storeAllianceLogo(alliance.allianceID, Buffer.from(encoded, "base64"), { sizes: [Number(size)] }),
          "install alliance logo");
      }
    });
    assert.equal(members, group.count);
    allianceRows.push({ name: group.name, allianceID: alliance.allianceID, executorCorporationID: alliance.executorCorporationID, bots: members });
  }
  assert.equal(liveIDs.size, 280);
  assert.deepEqual(currentBots().map(([id]) => Number(id)).sort((a,b)=>a-b), [...liveIDs].sort((a,b)=>a-b));
  const snapshot = { planSha256: digest, player: { name: accountName, id: player.characterID, accountID: accountsNow.id },
    alliances: allianceRows, corporations: corpRows, members: memberRows, missingLogos: plan.missingLogos };
  const fingerprint = crypto.createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");
  if (stored?.status === "complete") {
    assert.equal(stored.fingerprint, fingerprint, "Fixed membership, CEO, HQ or IDs changed after restart");
    if (mode === "restart") assert.ok(Object.values(counts).every((count) => count === 0), "Verified rerun must have no writes");
  } else {
    check(repo.write(table, receiptKey, { planSha256: digest, status: "complete", fingerprint }), "commit verification receipt");
    db.flushTablesSync([table, "characters", "corporations", "alliances", "corporationRuntime", "items", "accounts"]);
  }
  return { ...snapshot, fingerprint, counts, mode };
}

async function run() {
  const db = api("gameStore");
  if (mode === "offline") {
    db.acquirePersistenceOwnerLease({ recover: false });
    try {
      const result = await apply(db);
      console.log("[Villager04-result] " + JSON.stringify(result));
    } finally { await db.shutdown("villager-04-roster"); }
  } else {
    const probe = api("utils/deploymentHealthcheck").runDeploymentHealthcheck;
    for (let attempt = 0; ; attempt++) {
      try { await probe({ timeoutMs: 2000 }); break; }
      catch (error) {
        if (attempt === 89) throw error;
        await new Promise((resolve) => setTimeout(resolve, 2000));
      }
    }
    const result = await apply(db);
    console.log("[Villager04-result] " + JSON.stringify(result));
  }
}

function reportError(error) {
  console.error("[Villager04-error] " + (error.stack || String(error)));
  if (mode === "offline") process.exitCode = 1;
}

if (mode === "offline" && require.main === module) {
  run().catch(reportError);
} else if (mode === "restart" && path.resolve(process.argv[1] || "/") === "/app/server") {
  // Let the server entry point configure the GameStore owner before importing it.
  setImmediate(() => run().catch(reportError));
}
