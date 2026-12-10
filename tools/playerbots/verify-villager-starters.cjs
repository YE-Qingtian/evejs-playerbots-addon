"use strict";

const path = require("node:path");
if (process.env.VILLAGER_02A_SCENARIO === "1" && path.resolve(process.argv[1] || "/") === "/app/server") {
  const { setTimeout: delay } = require("node:timers/promises");
  const assert = require("node:assert/strict");
  const fs = require("node:fs");
  const root = "/app/server/src";
  const api = (name) => require(root + "/" + name);
  const write = (value) => console.log("[Villager02a] " + JSON.stringify(value));

  async function run() {
    const probe = api("utils/deploymentHealthcheck").runDeploymentHealthcheck;
    for (let attempt = 0; ; attempt++) {
      try { await probe({ timeoutMs: 2000 }); break; }
      catch (error) {
        if (attempt === 60) throw error;
        await delay(2000);
      }
    }
    const roster = api("services/playerbots/playerBotRuntime");
    const operations = api("services/playerbots/playerBotOperationRuntime");
    const resolver = api("services/playerbots/playerBotFitResolver");
    const items = api("services/inventory/itemStore");
    const fitting = api("services/fitting/liveFittingState");
    const skills = api("services/skills/skillState");
    const characters = api("services/character/characterState");
    const space = api("services/playerbots/playerBotSpaceRuntime");
    const world = api("space/worldData");
    const transfer = api("space/transitions");
    const drone = api("services/drone/droneRuntime");
    const station = 60000529;
    const destination = 60002362;
    const system = world.getStationByID(station).solarSystemID;
    const marker = "/var/lib/evejs/villager-02a-fixtures.json";
    let bots = fs.existsSync(marker) ? JSON.parse(fs.readFileSync(marker, "utf8")) : {};
    const units = (row) => Math.max(1, Number(row.stacksize || row.quantity));
    const at = (bot, locationID, flagID) => items.listCharacterItems(bot.characterID, { locationID, flagID });
    const ship = (bot) => characters.getCharacterRecord(bot.characterID);
    const grant = (bot, typeID, quantity, options) => {
      const result = items.grantItemsToCharacterLocation(bot.characterID, station, 4,
        [{ itemType: typeID, quantity, options }]);
      assert.equal(result.success, true, JSON.stringify(result));
    };
    const accepted = (result) => {
      assert.equal(result.success, true, JSON.stringify(result));
      return result;
    };
    const fitSource = {};
    for (const [label, specialty] of [["command", "industry"], ["hauler", "trade"]]) {
      if (!bots[label]) {
        const profile = roster.SPECIALTIES.find((entry) => entry.id === specialty);
        bots[label] = roster.createBotInTeam(profile, null, true, 941);
        fs.writeFileSync(marker, JSON.stringify(bots));
      }
      const bot = bots[label];
      const role = label === "command" ? "mining-command" : "trade";
      const rung = resolver.getRungs(role)[0];
      fitSource[label] = rung;
      const requirements = new Map([[3426, 5], [3413, 5], [3418, 5], [3425, 5], [3436, 5], [3311, 5]]);
      function add(typeID) {
        for (const [id, level] of operations.requiredSkillsForType(typeID)) {
          if ((requirements.get(id) || 0) >= level) continue;
          requirements.set(id, level);
          add(id);
        }
      }
      for (const typeID of [rung.hullTypeID, ...rung.moduleTypeIDs, ...rung.droneTypeIDs, ...rung.fitCargoPlan.map((entry) => entry.typeID)]) add(typeID);
      skills.grantCharacterSkillLevels(bot.characterID, [...requirements].map(([typeID, level]) => ({ typeID, level })));
      if (ship(bot).shipTypeID !== rung.hullTypeID || !operations.hasRoleShipFit(bot, role)) {
        const previous = operations.getOperation(bot.characterID);
        if (previous && ["active", "holding", "blocked", "review"].includes(previous.status)) operations.stopOperation(bot.characterName);
        if (ship(bot).stationID !== station) accepted(transfer.jumpSessionToStation(space.getActorSession(bot), station));
        const needs = new Map();
        for (const typeID of [...rung.moduleTypeIDs, ...rung.droneTypeIDs]) needs.set(typeID, (needs.get(typeID) || 0) + 1);
        for (const entry of rung.fitCargoPlan) needs.set(entry.typeID, (needs.get(entry.typeID) || 0) + entry.quantity);
        if (!at(bot, station, 4).some((item) => item.typeID === rung.hullTypeID) && ship(bot).shipTypeID !== rung.hullTypeID) {
          grant(bot, rung.hullTypeID, 1, { singleton: 1 });
        }
        for (const [typeID, count] of needs) {
          const carried = [...at(bot, station, 4), ...at(bot, ship(bot).shipID)]
            .filter((entry) => entry.typeID === typeID).reduce((sum, item) => sum + units(item), 0);
          if (carried < count) grant(bot, typeID, count - carried);
        }
        accepted(operations.startSeededShipUpgrade(bot.characterName, role, rung, station,
          { replenishOnly: ship(bot).shipTypeID === rung.hullTypeID }));
        for (let step = 0; step < 20; step++) {
          const result = await operations.advanceOperation(bot.characterID);
          const op = operations.getOperation(bot.characterID);
          write({ label, phase: "fitting", step, stage: op.stage, status: op.status, message: op.lastAction, error: op.lastError });
          if (result.done || ["blocked", "review", "holding"].includes(op.status)) break;
          await delay(500);
        }
        assert.equal(operations.getOperation(bot.characterID).status, "completed");
      }
      const chosen = operations.getRoleShipFitProfile(bot, role);
      const character = ship(bot);
      const hull = items.findItemById(character.shipID);
      const modules = at(bot, character.shipID).filter(fitting.isFittedModuleItem);
      const resources = fitting.buildShipResourceState(bot.characterID, hull, { fittedItems: modules, includeActiveImplantModifiers: false, hiddenModifierItems: [] });
      const bay = at(bot, character.shipID, 87).map((row) => [row.typeID, units(row)]);
      const fuel = at(bot, character.shipID, 133).reduce((sum, row) => sum + units(row), 0);
      const loaded = fitting.getLoadedChargeItems(bot.characterID, character.shipID).map((row) => [row.flagID, row.typeID, units(row)]);
      write({ label, phase:"fitted", characterID:bot.characterID, shipID: character.shipID, hull:character.shipTypeID,
        reviewedFit:chosen?.id, modules:modules.map((row) => [row.flagID,row.typeID,fitting.isEffectivelyOnlineModule(row)]),
        cpu:[resources.cpuLoad,resources.cpuOutput], pg:[resources.powerLoad,resources.powerOutput],
        calibration:[resources.upgradeLoad,resources.upgradeCapacity], bay,fuel,loaded });
      assert.equal(character.shipTypeID, rung.hullTypeID);
      assert.equal(chosen?.id, rung.id);
      assert.equal(modules.length, rung.fitSlotPlan.length);
      assert.ok(modules.every(fitting.isEffectivelyOnlineModule));
      assert.ok(operations.hasRoleShipFit(bot, role));
      if (label === "command") {
        assert.ok(fuel > 0 && fuel <= 12000);
        for (const { typeID, quantity } of Object.values(rung.droneFlights)) {
          assert.equal(bay.filter(([type]) => typeID === type).reduce((sum, [, qty]) => sum + qty, 0), quantity);
        }
        for (const [flagID, typeID] of rung.chargePlan) assert.ok(loaded.some(([flag,type]) => flag === flagID && type === typeID));
      }
    }

    const command = bots.command;
    const hauler = bots.hauler;
    const previousHaul = operations.getOperation(hauler.characterID);
    if (!(previousHaul?.kind === "haul" && previousHaul.status === "completed" && previousHaul.moved === 400 &&
        ship(hauler).stationID === destination)) {
      if (ship(hauler).stationID !== station) accepted(transfer.jumpSessionToStation(space.getActorSession(hauler), station));
      const available = at(hauler, station, 4).filter((row) => row.typeID === 34).reduce((sum, row) => sum + units(row), 0);
      if (available < 400) grant(hauler, 34, 400 - available);
      accepted(operations.startHaul(hauler.characterName, 34, station, destination, 400));
    }
    if (ship(command).stationID !== station) accepted(transfer.jumpSessionToStation(space.getActorSession(command), station));
    const previousMining = operations.getOperation(command.characterID);
    if (previousMining && ["active", "holding", "blocked", "review"].includes(previousMining.status)) operations.stopOperation(command.characterName);
    const mining = accepted(operations.startMining(command.characterName, 1,
      { stationID: station, refine: false, sell: false })).operation;
    mining.miningThreatPolicyVersion = 2;
    mining.dangerousBelts = {};
    const dungeon = api("services/dungeon/dungeonRuntime");
    const neighbours = world.getStargatesForSystem(system).map((gate) => gate.destinationSolarSystemID);
    for (const sys of [system, ...neighbours].filter(Boolean)) {
      for (const anomaly of dungeon.listActiveInstancesBySystem(sys)) {
        if (anomaly.siteFamily === "ore") mining.dangerousBelts[anomaly.metadata?.siteID] = Date.now();
      }
    }
    operations.saveOperation(mining);

    let droneStage = 0;
    let defenseReady = false;
    let activated = false;
    let arrived = false;
    let miningAt = 0;
    let firstGroup;
    const observations = {};
    for (let i = 0; i < 180; i++) {
      for (const [label, bot] of Object.entries(bots)) {
        const op = operations.getOperation(bot.characterID);
        if (["active","holding"].includes(op.status)) await operations.advanceOperation(bot.characterID);
        const after = operations.getOperation(bot.characterID);
        const rec = ship(bot);
        const key = [after.stage, after.status, rec.stationID, after.lastError].join("/");
        if (observations[label] !== key) {
          observations[label] = key;
          write({label, phase:"dispatch", stage:after.stage,status:after.status,station:rec.stationID,system:rec.solarSystemID,
            lastAction:after.lastAction,error:after.lastError,belt:after.beltID,moved:after.moved});
        }
      }
      const haul = operations.getOperation(hauler.characterID);
      if (haul.status === "completed" && !arrived) {
        assert.equal(ship(hauler).stationID, destination);
        const delivered = at(hauler, destination, 4).filter((row) => row.typeID === 34).reduce((sum,row) => sum + units(row),0);
        assert.equal(haul.moved, 400);
        assert.equal(delivered, 400);
        arrived = true;
        write({label:"hauler",phase:"verified-delivery",station:destination,units:delivered});
      }
      const current = operations.getOperation(command.characterID);
      if (current.stage === "mining" && !defenseReady) {
        const { session, entity, scene } = space.getActorSpace(command);
        const active = () => [...scene.dynamicEntities.values()].filter((row) =>
          drone.isDroneEntity(row) && Number(row.controllerID) === Number(entity.itemID));
        const launch = (group) => {
          const typeID = fitSource.command.droneFlights[group].typeID;
          const stack = at(command, entity.itemID, 87).find((row) => row.typeID === typeID);
          assert.ok(stack);
          const result = drone.launchDronesForSession(session, [[Number(stack.itemID), 5]]);
          write({label:"command",phase:"launch",group,result,active:active().map((row)=>row.typeID)});
          return active();
        };
        if (droneStage === 0) {
          firstGroup = launch("mining");
          assert.equal(firstGroup.length, 5);
          const targets = api("services/mining/miningNpcOperations").resolveAvailableMineableTargetEntries(scene, null, entity, { localGridOnly: true });
          const rock = targets.find((entry) => entry.state?.yieldKind === "ore" && entry.state.remainingQuantity > 0);
          assert.ok(rock, "live belt has mineable ore");
          const result = drone.commandMineRepeatedly(session, firstGroup.map((row) => Number(row.itemID)), Number(rock.entity.itemID));
          write({label:"command",phase:"mine-order",rock:rock.entity.itemID,result});
          miningAt = Date.now();
          droneStage = 1;
        } else if (droneStage === 1 && Date.now() - miningAt >= 8000) {
          const response = drone.commandReturnBay(session, firstGroup.map((row) => Number(row.itemID)));
          write({label:"command",phase:"recall",response});
          droneStage = 2;
        } else if (droneStage === 2 && active().length === 0) {
          assert.equal(launch("defense").length, 5);
          defenseReady = true;
          const dogma = new (api("services/dogma/dogmaService"))();
          const modules = at(command, entity.itemID).filter(fitting.isFittedModuleItem);
          const effects = [
            [27, "industrialCompactCoreEffect2"], [28, "industrialItemCompression"],
            [29, "moduleBonusWarfareLinkMining"], [30, "moduleBonusWarfareLinkMining"],
          ];
          const records = [];
          for (const [flagID, effect] of effects) {
            const module = modules.find((row) => row.flagID === flagID);
            assert.ok(module, "module in slot " + flagID);
            try {
              const result = await dogma.Handle_Activate([Number(module.itemID), effect, 0, null], session);
              records.push({ flagID, typeID: module.typeID, effect, result, active: entity.activeModuleEffects?.has(Number(module.itemID)) === true });
            } catch (error) {
              records.push({ flagID, typeID: module.typeID, effect, error: space.describeError(error) });
            }
          }
          write({label:"command",phase:"activations",records,
            fuel:at(command,entity.itemID,133).reduce((sum,row)=>sum+units(row),0),
            loaded:fitting.getLoadedChargeItems(command.characterID,entity.itemID).map((row)=>[row.flagID,row.typeID,units(row)])});
          activated = records.every((entry) => entry.active);
          drone.commandReturnBay(session, active().map((row) => Number(row.itemID)));
        }
      }
      if (arrived && defenseReady) {
        write({phase:"dispatch-pass",arrived,defenseReady,activated});
        return;
      }
      await delay(3000);
    }
    throw Error("Dispatch deadline: " + JSON.stringify({arrived, defenseReady, droneStage}));
  }

  run().catch((error) => write({ phase:"error", error:error.stack || String(error) }));
}
