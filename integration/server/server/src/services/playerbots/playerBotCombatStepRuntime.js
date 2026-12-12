"use strict";

// One combat step for every fight a bot is in (fight back, intruders, hunts,
// anomalies, patrols, local defense, fleet attacks). The fit decides the role:
//
//   logistics  remote repairs: repairs the most hurt friendly on grid
//   tackle     scrambler/disruptor/web: holds the target, orbits close
//   sniper     guns that reach 30 km or more: sits at the guns' optimal
//   kiter      falloff guns or missiles with a microwarpdrive: sits at optimal
//              plus half falloff (missiles: most of their flight) and stays fast
//   drone      no guns: sits at about half its drone control range
//   brawler    everything else: orbits at the guns' optimal
//
// Each step: lock, load the ammo that reaches, fire guns and launchers,
// launch and send drones, run tackle and propulsion modules, move for the
// role. A fight between two bots no player can see (no player within 3
// jumps) is decided from damage and tank instead, with a real kill at the end.
// The older drone-only routines stay as the fallback: they only act when this
// step could not.

const STEP_EVERY_MS = 4_000;
const ROLE_CACHE_MS = 60_000;
const TACKLE_SCRAM_ORBIT = 7_500;
const TACKLE_POINT_ORBIT = 18_000;
const lazy = (path) => { let cached; return () => (cached ||= require(path)); };
const deps = {
  space: lazy("./playerBotSpaceRuntime"),
  spaceRuntime: lazy("../../space/runtime"),
  ranges: lazy("./playerBotCombatRangeRuntime"),
  fleet: lazy("./playerBotFleetCommandRuntime"),
  combat: lazy("./playerBotCombatRuntime"),
  drones: lazy("../drone/droneRuntime"),
  fitting: lazy("../fitting/liveFittingState"),
  itemStore: lazy("../inventory/itemStore"),
  registry: lazy("../inventory/itemTypeRegistry"),
  bots: lazy("./playerBotRuntime"),
  fidelity: lazy("./playerBotFidelityRuntime"),
  operations: lazy("./playerBotOperationRuntime"),
  fit: lazy("./playerBotCombatFitRuntime"),
};

const lastStep = new Map(); // `${botID}:${targetID}` -> ms
const stayMemory = new Map(); // botID -> policy memory
const LOADED_STEP_MS = 15_000; // a bot nobody watches steps slower when the server is busy
let shipService = null;

// Movement, as the engagement runtime does it: follow while the target is
// clearly beyond the orbit (1.5x), orbit once clearly inside (1.2x), keep the
// current order in between, and never resend an order the ship already flies
// (a resend right after the call is throttled; the ship's mode updates a
// moment later). Distances are hull to hull (state.distanceTo).
function maneuver(bot, attached, targetID, meters, distance) {
  const { scene, entity, session } = attached;
  if (!Number.isFinite(distance) || scene.hasQueuedMovementChange?.(entity)) return null;
  const orbit = Math.max(1_000, Math.trunc(meters));
  const mode = distance > orbit * 1.5 ? "FOLLOW" : distance <= orbit * 1.2 ? "ORBIT" : null;
  if (!mode) return null;
  const current = mode === "FOLLOW" ? entity.followRange : entity.orbitDistance;
  if (entity.mode === mode && Number(entity.targetEntityID) === targetID && Math.abs(Number(current) - orbit) <= 1) return null;
  try {
    if (mode === "FOLLOW") {
      deps.space().approach(bot, targetID, orbit);
    } else {
      if (!shipService) shipService = new (require("../ship/beyonceService"))();
      shipService.Handle_CmdOrbit([targetID, orbit], session);
    }
  } catch (error) {
    if (![error && error.message, error && error.code, error && error.msg].includes("ThrottleGeneric")) return null;
  }
  return mode;
}

// Weapons cycling on an old target are told to stop; the next step fires
// them at the new one.
function retargetWeapons(bot, attached, modules, targetID) {
  const active = attached.entity.activeModuleEffects instanceof Map ? attached.entity.activeModuleEffects : new Map();
  const fitting = deps.fitting();
  let stopped = 0;
  for (const item of modules) {
    const effect = active.get(Number(item.itemID));
    if (!effect || !Number(effect.targetID) || Number(effect.targetID) === targetID) continue;
    if (!(fitting.typeHasEffectName(positive(item.typeID), "turretFitted") || fitting.typeHasEffectName(positive(item.typeID), "launcherFitted"))) continue;
    try {
      if (!dogma) dogma = new (require("../dogma/dogmaService"))();
      dogma.Handle_Deactivate([Number(item.itemID), effect.effectName || activationEffect(item.typeID)], attached.session);
      stopped += 1;
    } catch (_) { /* stops at the end of its cycle anyway */ }
  }
  return stopped;
}

const FIGHTER_TUBE_FLAGS = Object.freeze([159, 160, 161, 162, 163]);
const fighterTubeCountCache = new Map(); // shipTypeID -> tube count

function fighterTubeCount(shipTypeID) {
  const id = positive(shipTypeID);
  if (!id) return 0;
  if (fighterTubeCountCache.has(id)) return fighterTubeCountCache.get(id);
  let count = 0;
  try {
    const fitting = deps.fitting();
    const raw = fitting && typeof fitting.getTypeAttributeValue === "function"
      ? Number(fitting.getTypeAttributeValue(id, "fighterTubes")) || 0
      : 0;
    count = Number.isFinite(raw) && raw > 0 ? Math.min(FIGHTER_TUBE_FLAGS.length, Math.trunc(raw)) : 0;
  } catch (_) { count = 0; }
  if (fighterTubeCountCache.size > 4_096) fighterTubeCountCache.clear();
  fighterTubeCountCache.set(id, count);
  return count;
}

function hasFighterTubes(shipTypeID) {
  return fighterTubeCount(shipTypeID) > 0;
}

function controlledFightersInSpace(scene, shipID) {
  const sid = positive(shipID);
  if (!sid || !scene) return [];
  const out = [];
  const seen = new Set();
  if (scene.dynamicEntities && typeof scene.dynamicEntities.values === "function") {
    for (const entity of scene.dynamicEntities.values()) {
      if (!entity || positive(entity.controllerID || entity.ownerShipID) !== sid) continue;
      if (!/fighter/i.test(String(entity.kind || ""))) continue;
      const eid = positive(entity.itemID);
      if (eid && !seen.has(eid)) {
        seen.add(eid);
        out.push(entity);
      }
    }
  }
  if (!out.length) {
    try {
      const fr = require("../fighter/fighterRuntime");
      if (fr && typeof fr.buildFightersInSpaceRowsForShip === "function") {
        for (const row of fr.buildFightersInSpaceRowsForShip(scene, sid) || []) {
          const eid = positive(row && row[1]);
          if (eid && !seen.has(eid)) {
            seen.add(eid);
            out.push({ itemID: eid, tubeFlagID: positive(row[0]), typeID: positive(row[2]), kind: "fighter", controllerID: sid });
          }
        }
      }
    } catch (_) { /* no fighterRuntime */ }
  }
  return out;
}

function shipFighterStackCount(bot, shipID) {
  const sid = positive(shipID);
  if (!bot || !sid) return 0;
  try {
    const store = deps.itemStore();
    const bayFlag = Number((store && store.ITEM_FLAGS && store.ITEM_FLAGS.FIGHTER_BAY) || 158);
    const charID = positive(bot.characterID);
    const items = store && typeof store.listContainerItems === "function"
      ? (store.listContainerItems(charID, sid) || [])
      : (store && typeof store.listCharacterItems === "function"
        ? (store.listCharacterItems(charID, { locationID: sid }) || [])
        : []);
    return items.filter((item) => {
      if (!item) return false;
      const flag = Number(item.flagID);
      return flag === bayFlag || FIGHTER_TUBE_FLAGS.includes(flag);
    }).length;
  } catch (_) { return 0; }
}

function recallAllFighters(attached) {
  const out = controlledFightersInSpace(attached && attached.scene, attached && attached.entity && attached.entity.itemID);
  if (!out.length) return 0;
  try {
    require("../fighter/fighterRuntime").recallFightersToTubes(attached.session, out.map((entity) => positive(entity.itemID)));
  } catch (_) { /* best effort */ }
  return out.length;
}

function recallHurtFighters(attached) {
  const out = controlledFightersInSpace(attached && attached.scene, attached && attached.entity && attached.entity.itemID);
  if (!out.length) return 0;
  const hurt = [];
  for (const entity of out) {
    const state = entity.conditionState || {};
    const health = 1 - Number(state.damage || state.structureDamage || 0);
    if (health < 0.3) hurt.push(positive(entity.itemID));
  }
  if (hurt.length) {
    try {
      require("../fighter/fighterRuntime").recallFightersToTubes(attached.session, hurt);
    } catch (_) { /* best effort */ }
  }
  return hurt.length;
}

// Out of ammunition: nothing loaded, nothing in the hold for the guns, no
// fighters or drones in space or in the bay. Reloading (a charge in the hold)
// is only a pause.
function isDry(bot, attached, profile, modules) {
  const list = Array.isArray(modules) ? modules : [];
  if ((!profile || !profile.weapons.length) && !list.length) return false;
  if (hasFighterTubes(attached && attached.entity && attached.entity.typeID)) {
    if (controlledFightersInSpace(attached.scene, attached.entity.itemID).length > 0) return false;
    if (shipFighterStackCount(bot, attached.entity.itemID) > 0) return false;
  }
  const weapons = list.filter((item) => deps.fitting().typeHasEffectName(positive(item.typeID), "turretFitted") ||
    deps.fitting().typeHasEffectName(positive(item.typeID), "launcherFitted"));
  if (!weapons.length) return false;
  const loaded = weapons.some((item) => {
    try { return Boolean(deps.fitting().getLoadedChargeByFlag(positive(bot.characterID), positive(attached.entity.itemID), item.flagID)); } catch (_) { return true; }
  });
  if (loaded) return false;
  const inHold = weapons.some((item) => deps.ranges().ammoOptions(bot, positive(attached.entity.itemID), item).length > 0);
  if (inHold) return false;
  // Primary gunships (4+ fitted turrets/launchers: Battleships, Marauders, BCs)
  // with ALL guns/launchers dry must dock to rearm instead of trying to clear
  // high-tier sites with 5 light drones.
  if (weapons.length >= 4) return true;
  if (deps.combat().getControlledDrones(attached.scene, attached.entity.itemID).length > 0) return false;
  // Drones still in the bay count: the ship fights on with them.
  try {
    const store = require("../inventory/itemStore");
    const bay = store.listCharacterItems(positive(bot.characterID), { locationID: positive(attached.entity.itemID), flagID: store.ITEM_FLAGS.DRONE_BAY }) || [];
    if (bay.length > 0) return false;
  } catch (_) { /* no bay to read */ }
  return true;
}

// One rule for staying, whether the bot started the fight or was shot at:
// the engagement policy (tank under 35% for 3 s or under 20%, hull damage,
// capacitor) with guns, fighters and logistics role accounted for.
function stayVerdict(bot, attached, role = "", modules = null) {
  try {
    const state = deps.space().getSpaceState(bot);
    const fit = deps.fit().buildCombatFitSnapshot(bot, attached.entity).fit || {};
    const tankLayer = Number(fit.armorHP) > Number(fit.shieldCapacity) * 1.2 ? "armor" : "shield";
    const drones = deps.combat().getControlledDrones(attached.scene, attached.entity.itemID);
    const id = positive(bot.characterID);
    const fitted = Array.isArray(modules) ? modules : fittedModules(bot, attached.entity.itemID);
    const fitting = deps.fitting();
    const guns = fitted.filter((item) =>
      fitting.isEffectivelyOnlineModule(item) &&
      (fitting.typeHasEffectName(positive(item.typeID), "turretFitted") || fitting.typeHasEffectName(positive(item.typeID), "launcherFitted")),
    ).length;
    const fighters = hasFighterTubes(attached && attached.entity && attached.entity.typeID)
      ? controlledFightersInSpace(attached.scene, attached.entity.itemID).length +
        shipFighterStackCount(bot, attached.entity.itemID)
      : 0;
    const isLogi = role === "logistics";
    let op = null;
    try {
      const ops = deps.operations();
      op = typeof ops.peekOperation === "function"
        ? ops.peekOperation(id)
        : (typeof ops.getOperation === "function" ? ops.getOperation(id) : null);
    } catch (_) { op = null; }
    const inQrfOrGang = Boolean(
      op && (["gang", "hunt", "capital", "fleet-attack"].includes(op.kind) || positive(op.defensiveTargetID)),
    );
    const verdict = require("./playerBotEngagementPolicy").decide(
      { state, fit, tankLayer, engaged: true, deployed: drones.length + fighters, guns: guns + fighters, fighters, isLogi, inQrfOrGang },
      stayMemory.get(id),
      Date.now(),
    );
    stayMemory.set(id, verdict.memory);
    if (stayMemory.size > 10_000) stayMemory.delete(stayMemory.keys().next().value);
    return verdict;
  } catch (_) { return { action: "continue" }; }
}

function busyServer(scene) {
  try {
    const human = require("./playerBotUnobservedScenePolicy").sceneHasHumanPilot(scene);
    if (human) return false;
    return require("./playerBotLoadController").getPlayerBotLoadController().shouldPauseLowPriorityWork() === true;
  } catch (_) { return false; }
}
const roles = new Map(); // `${botID}:${shipID}` -> { at, signature, role }
const oosFights = new Map(); // `${low}:${high}` -> { endsAt, winner, loser }
let dogma = null;

function positive(value) {
  const number = Math.trunc(Number(value) || 0);
  return number > 0 ? number : 0;
}

function typeName(typeID) {
  return String((deps.registry().resolveItemByTypeID(positive(typeID)) || {}).name || "");
}

function fittedModules(bot, shipID) {
  try { return deps.fitting().getFittedModuleItems(positive(bot.characterID), positive(shipID)) || []; } catch (_) { return []; }
}

function classify(modules, profile) {
  const names = modules.map((item) => typeName(item.typeID));
  const has = (pattern) => names.some((name) => pattern.test(name));
  if (has(/Remote (Armor Repairer|Shield Booster)/)) return "logistics";
  const weapons = profile ? profile.weapons : [];
  if (has(/Warp Scrambler|Warp Disruptor|Stasis Webifier/) && (!weapons.length || (profile.weaponOptimal || 0) < 15_000)) return "tackle";
  if (!weapons.length) {
    // No range could be read (no charges anywhere): judge by the module names.
    if (!has(/Launcher|Blaster|Railgun|Rail Gun|AutoCannon|Autocannon|Artillery|Pulse Laser|Beam Laser|Disintegrator|Entropic|Vorton/)) return "drone";
    return has(/Microwarpdrive|MicroWarpdrive/) ? "kiter" : "brawler";
  }
  if ((profile.weaponOptimal || 0) >= 30_000) return "sniper";
  const falloffGuns = weapons.some((weapon) => !weapon.missile && weapon.falloff > weapon.optimal);
  if (has(/Microwarpdrive|MicroWarpdrive/) && (profile.hasMissiles || falloffGuns)) return "kiter";
  return "brawler";
}

function roleOf(bot, shipID, profile) {
  const key = `${positive(bot.characterID)}:${positive(shipID)}`;
  const modules = fittedModules(bot, shipID);
  const signature = modules.map((item) => item.typeID).sort().join(",");
  const cached = roles.get(key);
  if (cached && cached.signature === signature && Date.now() - cached.at < ROLE_CACHE_MS) return cached.role;
  const role = classify(modules, profile);
  roles.set(key, { at: Date.now(), signature, role });
  if (roles.size > 10_000) roles.delete(roles.keys().next().value);
  return role;
}

// Where to sit for the role.
function orbitFor(role, profile, modules) {
  if (!profile) return 9_000;
  const lockCap = profile.lockRange ? profile.lockRange * 0.9 : Infinity;
  if (role === "tackle") {
    const scram = modules.some((item) => /Warp Scrambler/.test(typeName(item.typeID)));
    return scram ? TACKLE_SCRAM_ORBIT : Math.min(TACKLE_POINT_ORBIT, lockCap);
  }
  if (role === "kiter") return Math.max(1_000, Math.min(lockCap, profile.weaponRange || profile.orbitRange));
  return Math.max(1_000, profile.orbitRange || 9_000);
}

function activationEffect(typeID) {
  try {
    const record = require("../../space/runtime/moduleActivationEffectRecord").resolveDefaultActivationEffect(positive(typeID));
    return String(record && record.name || "");
  } catch (_) { return ""; }
}

function activate(attached, item, targetID = null) {
  const active = attached.entity.activeModuleEffects instanceof Map ? attached.entity.activeModuleEffects : new Map();
  if (active.get(Number(item.itemID))) return true;
  const effect = activationEffect(item.typeID);
  if (!effect) return false;
  try {
    if (!dogma) dogma = new (require("../dogma/dogmaService"))();
    dogma.Handle_Activate([Number(item.itemID), effect, targetID, null], attached.session);
    return true;
  } catch (_) { return false; }
}

// Tackle and propulsion: points and webs on the target inside their range,
// the prop module when the role moves fast or the target is far.
function runModules(attached, modules, role, targetID, distance, orbit) {
  const fitting = deps.fitting();
  for (const item of modules) {
    const name = typeName(item.typeID);
    if (/Warp Scrambler|Warp Disruptor|Stasis Webifier/.test(name)) {
      const reach = Number(fitting.getTypeAttributeValue(positive(item.typeID), "maxRange")) || 0;
      if (Number.isFinite(distance) && reach > 0 && distance <= reach) activate(attached, item, targetID);
    } else if (/Afterburner|Microwarpdrive|MicroWarpdrive/.test(name)) {
      if (role === "kiter" || role === "tackle" || (Number.isFinite(distance) && distance > orbit * 1.4)) activate(attached, item, null);
    }
  }
}

// Logistics: lock and repair the most hurt friendly (same corporation or
// fleet) on grid, orbiting it inside repair range.
function repairStep(bot, attached, modules) {
  const scene = attached.scene;
  const corporationID = positive(bot.corporationID);
  let fleetID = 0;
  try { fleetID = positive((require("../fleets/fleetRuntime").getFleetForCharacter(positive(bot.characterID)) || {}).fleetID); } catch (_) { fleetID = 0; }
  const reps = modules.filter((item) => /Remote (Armor Repairer|Shield Booster)/.test(typeName(item.typeID)));
  if (!reps.length || !scene || typeof scene.getShipEntities !== "function" && !scene.dynamicEntities) return 0;
  const reach = Math.max(1_000, ...reps.map((item) => Number(deps.fitting().getTypeAttributeValue(positive(item.typeID), "maxRange")) || 0));
  const ships = typeof scene.getShipEntities === "function" ? scene.getShipEntities() : [...scene.dynamicEntities.values()];
  let best = null;
  let worst = 1;
  for (const ship of ships) {
    if (!ship || String(ship.kind || "").toLowerCase() !== "ship" || positive(ship.itemID) === positive(attached.entity.itemID) || !ship.session) continue;
    const friendly = positive(ship.session.corporationID || ship.session.corpid) === corporationID ||
      (fleetID && positive(ship.session.fleetid || ship.session.fleetID) === fleetID);
    if (!friendly) continue;
    const state = ship.conditionState || {};
    const health = Math.min(Number(state.shieldCharge ?? 1), 1 - Number(state.armorDamage || 0));
    if (health < worst) { worst = health; best = ship; }
  }
  if (!best || worst > 0.85) return 0;
  const targetID = positive(best.itemID);
  try { deps.space().lockTarget(bot, targetID); } catch (_) { /* locking */ }
  let repaired = 0;
  for (const item of reps) if (activate(attached, item, targetID)) repaired += 1;
  let distance = null;
  try { distance = deps.space().getSpaceState(bot).distanceTo(targetID); } catch (_) { distance = null; }
  maneuver(bot, attached, targetID, Math.max(1_000, reach * 0.7), distance);
  return repaired;
}

// ------------------------------------------------- out of sight: the math
// A fight between bots with no player within 3 jumps runs as 10-second damage
// rounds instead of live steps: each bot's damage per second (guns, missiles,
// drones) times the round goes onto its target through the game's own damage
// path (resists, destruction, wreck, killmail). Friendly logistics on grid
// soak part of it. Because the damage is real, a player who arrives finds the
// survivors carrying what they took, and a finished fight keeps its kill.
const OOS_ROUND_MS = 10_000;
const lastRound = new Map(); // `${botID}:${targetID}` -> ms

function dpsOf(bot, attached) {
  const profile = deps.ranges().profile(bot, attached.entity.itemID, attached.entity) || { weapons: [] };
  let fighterDps = 0;
  const tubes = fighterTubeCount(attached && attached.entity && attached.entity.typeID);
  if (tubes > 0) {
    const launchedFighters = controlledFightersInSpace(attached.scene, attached.entity.itemID);
    if (launchedFighters.length > 0) {
      fighterDps = launchedFighters.length * 180;
    } else {
      const bayFighterStacks = shipFighterStackCount(bot, attached.entity.itemID);
      fighterDps = Math.min(tubes, bayFighterStacks) * 180;
    }
  }
  return profile.weapons.reduce((sum, weapon) => sum + (Number(weapon.dps) || 0), 0) +
    deps.combat().getControlledDrones(attached.scene, attached.entity.itemID).length * 25 +
    fighterDps;
}

function logiOnGrid(scene, corporationID) {
  let count = 0;
  for (const ship of scene.dynamicEntities ? scene.dynamicEntities.values() : []) {
    if (!ship || String(ship.kind || "").toLowerCase() !== "ship" || !ship.session) continue;
    if (positive(ship.session.corporationID || ship.session.corpid) !== corporationID) continue;
    const groupID = positive((deps.registry().resolveItemByTypeID(positive(ship.typeID)) || {}).groupID);
    if (LOGI_GROUPS.has(groupID)) count += 1;
  }
  return count;
}

function outOfSight(bot, attached, target) {
  const session = target.session;
  const targetIsBot = Boolean(session && session._playerBotActor === true);
  if (!targetIsBot) return false; // a player in the fight means it is live
  const systemID = positive(attached.scene && attached.scene.systemID);
  let simulate = false;
  try { simulate = deps.fidelity().shouldSimulate(systemID, { characterID: positive(bot.characterID) }); } catch (_) { simulate = false; }
  if (!simulate) return false;
  const key = `${positive(bot.characterID)}:${positive(target.itemID)}`;
  const now = Date.now();
  const last = Number(lastRound.get(key) || 0);
  if (last && now - last < OOS_ROUND_MS) return true;
  lastRound.set(key, now);
  if (lastRound.size > 20_000) lastRound.clear();
  if (!last) return true; // the first round starts the clock
  const seconds = Math.min(30, (now - last) / 1000);
  const soak = 1 + Math.min(1, 0.25 * logiOnGrid(attached.scene, positive(session.corporationID || session.corpid)));
  const damage = dpsOf(bot, attached) * seconds / soak;
  if (damage <= 0) return true;
  try {
    require("../../space/runtime/targetDamageApplication").applyWeaponDamageToTarget(attached.scene, attached.entity, target,
      { em: damage * 0.25, thermal: damage * 0.25, kinetic: damage * 0.25, explosive: damage * 0.25 }, now);
  } catch (_) { /* the next round */ }
  return true;
}

// Damage on its way to each target, so a gang can stop piling onto a ship
// that is already going to die.
const incoming = new Map(); // targetID -> Map(botID -> { dps, until })
function noteIncoming(targetID, botID, dps) {
  if (!incoming.has(targetID)) incoming.set(targetID, new Map());
  incoming.get(targetID).set(botID, { dps, until: Date.now() + 10_000 });
  if (incoming.size > 5_000) incoming.delete(incoming.keys().next().value);
}

function incomingDps(targetID, exceptBotID = 0) {
  const entries = incoming.get(positive(targetID));
  if (!entries) return 0;
  let total = 0;
  for (const [botID, entry] of entries) {
    if (entry.until < Date.now()) { entries.delete(botID); continue; }
    if (botID !== exceptBotID) total += entry.dps;
  }
  return total;
}

// A target is doomed when the damage already heading at it over the next
// 6 seconds is at least 120% of what it has left.
function isDoomed(scene, target, exceptBotID = 0) {
  if (!target) return false;
  let ehp = 0;
  try { ehp = Number(deps.combat().estimateEffectiveHitPoints(positive(target.typeID), target)) || 0; } catch (_) { ehp = 0; }
  return ehp > 0 && incomingDps(positive(target.itemID), exceptBotID) * 6 >= ehp * 1.2;
}

// Missiles: fire only if the target will still be in reach when the volley
// gets there (radial speed times flight time added to the distance).
function missileWillReach(attached, target, profile, distance) {
  const missiles = (profile && profile.weapons || []).filter((weapon) => weapon.missile);
  if (!missiles.length || !Number.isFinite(distance)) return true;
  const reach = Math.min(...missiles.map((weapon) => weapon.range));
  const a = attached.entity.position || {};
  const b = target.position || {};
  const va = attached.entity.velocity || {};
  const vb = target.velocity || {};
  const dx = (b.x || 0) - (a.x || 0), dy = (b.y || 0) - (a.y || 0), dz = (b.z || 0) - (a.z || 0);
  const span = Math.hypot(dx, dy, dz) || 1;
  const closing = ((vb.x || 0) - (va.x || 0)) * dx / span + ((vb.y || 0) - (va.y || 0)) * dy / span + ((vb.z || 0) - (va.z || 0)) * dz / span;
  const speed = Math.max(1, reach / 0.9 / Math.max(1, Math.min(...missiles.map((weapon) => Number(weapon.flightSeconds) || 10))));
  const flight = distance / speed;
  return distance + Math.max(0, closing) * flight <= reach;
}

// Fast steps (2 s) only where a player can see, for at most 12 bots at once,
// and only while the server is not overloaded.
const FAST_STEP_MS = 2_000;
const FAST_SLOTS = Math.max(1, Number(process.env.EVEJS_PLAYER_BOTS_ENGAGEMENT_FAST_SLOTS) || 12);
const fastSlots = new Map(); // botID -> last ms
function stepInterval(bot, scene) {
  const id = positive(bot.characterID);
  for (const [other, at] of fastSlots) if (Date.now() - at > 10_000) fastSlots.delete(other);
  let human = false;
  try { human = require("./playerBotUnobservedScenePolicy").sceneHasHumanPilot(scene) === true; } catch (_) { human = false; }
  if (human && !busyServer(scene) && (fastSlots.has(id) || fastSlots.size < FAST_SLOTS)) {
    fastSlots.set(id, Date.now());
    return FAST_STEP_MS;
  }
  fastSlots.delete(id);
  return busyServer(scene) ? LOADED_STEP_MS : STEP_EVERY_MS;
}

// One line per pilot every 10 minutes while it fights: what it has, what it
// did and why it stopped, so a log export shows why a pilot is not shooting.
const DIAG_EVERY_MS = 10 * 60_000;
const diagAt = new Map(); // botID -> ms
function diagnose(bot, attached, modules, result) {
  const id = positive(bot && bot.characterID);
  const now = Date.now();
  if (!id || now - Number(diagAt.get(id) || 0) < DIAG_EVERY_MS) return;
  diagAt.set(id, now);
  if (diagAt.size > 2_000) diagAt.delete(diagAt.keys().next().value);
  try {
    const fitting = deps.fitting();
    const weapons = modules.filter((item) => fitting.typeHasEffectName(positive(item.typeID), "turretFitted") ||
      fitting.typeHasEffectName(positive(item.typeID), "launcherFitted"));
    const online = weapons.filter((item) => fitting.isEffectivelyOnlineModule(item));
    const loaded = online.filter((item) => {
      try { return Boolean(fitting.getLoadedChargeByFlag(id, positive(attached.entity.itemID), item.flagID)); } catch (_) { return false; }
    });
    require("../../utils/logger").info(`[PlayerBots] Combat step char=${id} ship=${typeName(attached.entity.typeID) || attached.entity.typeID} ` +
      `role=${result.role || "?"} guns=${weapons.length} online=${online.length} loaded=${loaded.length} fired=${Number(result.fired) || 0} ` +
      `drones=${Number(result.drones) || 0}${Number(result.fighters) > 0 ? ` fighters=${Number(result.fighters)}` : ""}${result.withdraw ? ` withdraw=${result.withdraw}` : ""}${result.pursuit ? ` pursuit=${result.pursuit}` : ""}.`);
  } catch (_) { /* diagnostics only */ }
}

// ---------------------------------------------------------------- the step

// Returns { handled, role } — handled false means the caller's own (drone)
// routine should act.
function stepInner(bot, targetEntityID, options = {}) {
  const targetID = positive(targetEntityID);
  if (!bot || !targetID) return { handled: false };
  const key = `${bot.characterID}:${targetID}`;
  let attached;
  try { attached = deps.space().getActorSpace(bot); } catch (_) { return { handled: false }; }
  if (!attached || !attached.entity || !attached.session || !attached.scene) return { handled: false };
  const every = stepInterval(bot, attached.scene);
  if (!options.force && Date.now() - Number(lastStep.get(key) || 0) < every) {
    let tacticalAiOn = false;
    try { tacticalAiOn = require("./playerBotFitDoctrines").isEnabled() === true; } catch (_) { tacticalAiOn = false; }
    if (tacticalAiOn) return { handled: false, throttled: true };
    return { handled: true, throttled: true };
  }
  lastStep.set(key, Date.now());
  if (lastStep.size > 20_000) lastStep.clear();
  const target = attached.scene.getEntityByID(targetID);
  if (!target) return { handled: false };
  try {
    if (outOfSight(bot, attached, target)) return { handled: true, outOfSight: true };
    // Offline guns and tackle cannot fire: bring them online first.
    try { require("./playerBotModuleOnlineRuntime").ensureShipModulesOnline(bot, attached.session, attached.entity.itemID); } catch (_) { /* skipped while offline */ }
    let profile = deps.ranges().profile(bot, attached.entity.itemID, attached.entity);
    const modules = fittedModules(bot, attached.entity.itemID);
    const role = roleOf(bot, attached.entity.itemID, profile);
    const verdict = stayVerdict(bot, attached, role, modules);
    if (verdict.action === "withdraw") {
      // Withdrawing: drones and fighters home while the ship aligns (the retreat
      // waits for them a few seconds when it can), tackle and combat modules off,
      // the micro jump drive and ECM burst on (playerBotModuleUseRuntime).
      try {
        const out = deps.combat().getControlledDrones(attached.scene, attached.entity.itemID);
        if (out.length) deps.drones().commandReturnBay(attached.session, out.map((drone) => Number(drone.itemID)));
      } catch (_) { /* best effort */ }
      if (hasFighterTubes(attached.entity.typeID)) {
        try { recallAllFighters(attached); } catch (_) { /* best effort */ }
      }
      try { require("./playerBotModuleUseRuntime").useModules(bot, attached, { target, mode: options.mode, withdrawing: true, force: true }); } catch (_) { /* modules */ }
      try { deps.operations().requestThreatRetreat(positive(bot.characterID), targetID, `combat: ${verdict.reason}`); } catch (_) { /* no job to retreat */ }
      return { handled: true, role, withdraw: verdict.reason };
    }
    if (isDry(bot, attached, profile, modules)) {
      const dronesInSpace = (() => {
        try { return deps.combat().getControlledCombatDrones(attached.scene, attached.entity.itemID) || []; } catch (_) { return []; }
      })();
      const bayDrones = dronesInSpace.length > 0 ? 0 : (() => {
        try {
          const store = deps.itemStore();
          const bayFlag = Number(store && store.ITEM_FLAGS && store.ITEM_FLAGS.DRONE_BAY);
          const charID = positive(bot.characterID);
          const shipID = positive(attached.entity.itemID);
          const bay = store && typeof store.listContainerItems === "function"
            ? (store.listContainerItems(charID, shipID, bayFlag) || [])
            : (store && typeof store.listCharacterItems === "function"
              ? (store.listCharacterItems(charID, { locationID: shipID, flagID: bayFlag }) || [])
              : []);
          return bay.filter((item) => {
            if (!item || Number(item.flagID) !== bayFlag) return false;
            try { return typeof deps.combat().isCombatDroneType === "function" ? deps.combat().isCombatDroneType(item.typeID) : true; } catch (_) { return true; }
          }).length;
        } catch (_) { return 0; }
      })();
      if (dronesInSpace.length === 0 && bayDrones === 0) {
        try { deps.operations().requestThreatRetreat(positive(bot.characterID), targetID, "combat: out of ammunition"); } catch (_) { /* no job */ }
        return { handled: true, role, withdraw: "out-of-ammunition" };
      }
    }
    retargetWeapons(bot, attached, modules, targetID);
    if (role === "logistics" && repairStep(bot, attached, modules) > 0) return { handled: true, role };
    let distance = null;
    try { distance = deps.space().getSpaceState(bot).distanceTo(targetID); } catch (_) { distance = null; }
    if (!Number.isFinite(distance) || !profile || !profile.lockRange || distance <= profile.lockRange) {
      try { deps.space().lockTarget(bot, targetID); } catch (_) { /* locking */ }
      fireWhenLocked(bot, attached, target);
    }
    // With the tactical AI on, firing goes through it (fleet kit fireWeapons)
    // and it picks charges by range and damage type; picking here too would
    // swap charges back and forth.
    let tacticalAi = false;
    try { tacticalAi = require("./playerBotFitDoctrines").isEnabled() === true; } catch (_) { tacticalAi = false; }
    if (profile && profile.weapons.length && !tacticalAi) {
      try {
        if (deps.ranges().pickAmmo(bot, attached, Number.isFinite(distance) ? distance : 0)) {
          profile = deps.ranges().profile(bot, attached.entity.itemID, attached.entity) || profile;
        }
      } catch (_) { /* keeps the loaded charge */ }
    }
    // Beyond 150 km: bring the drones home first, then warp after the target
    // (an emergency retreat leaves them; that is the retreat's call).
    if (Number.isFinite(distance) && distance > 150_000) {
      const out = deps.combat().getControlledDrones(attached.scene, attached.entity.itemID);
      const recalledFighters = hasFighterTubes(attached.entity.typeID) ? recallAllFighters(attached) : 0;
      if (out.length) {
        try { deps.drones().commandReturnBay(attached.session, out.map((drone) => Number(drone.itemID))); } catch (_) { /* retried */ }
        return { handled: true, role, pursuit: "recalling-drones" };
      }
      if (recalledFighters > 0) {
        return { handled: true, role, pursuit: "recalling-fighters" };
      }
      try { deps.space().warp(bot, targetID); } catch (_) { /* retried */ }
      return { handled: true, role, pursuit: "warping" };
    }
    const orbit = orbitFor(role, profile, modules);
    runModules(attached, modules, role, targetID, distance, orbit);
    // Every other active module for the situation: EWAR, boosts, capacitor,
    // siege and bastion, smartbombs, remote assistance (playerBotModuleUseRuntime).
    try {
      require("./playerBotModuleUseRuntime").useModules(bot, attached, { target, distance, mode: options.mode || (target && target.session ? "war" : "security"),
        weaponReach: profile && (profile.weaponRange || profile.weaponOptimal) || 0 });
    } catch (_) { /* modules */ }
    let fired = 0;
    const onlyMissiles = profile && profile.weapons.length && profile.weapons.every((weapon) => weapon.missile);
    if (!onlyMissiles || missileWillReach(attached, target, profile, distance)) {
      const combatMode = options.mode || (target && target.session ? "war" : "security");
      try { fired = deps.fleet()._combatKit.fireWeapons(bot, attached, targetID, combatMode); } catch (_) { fired = 0; }
    }
    let fighters = 0;
    if (hasFighterTubes(attached.entity.typeID)) {
      try { fighters = Number(deps.fleet()._combatKit.useFighters(bot, attached, targetID)) || 0; } catch (_) { fighters = 0; }
      try { recallHurtFighters(attached); } catch (_) { /* fighters fly on */ }
    }
    const weaponIncoming = fired && profile ? profile.weapons.reduce((sum, weapon) => sum + (Number(weapon.dps) || 0), 0) : 0;
    const totalIncoming = weaponIncoming + (fighters > 0 ? fighters * 180 : 0);
    if (totalIncoming > 0) noteIncoming(targetID, positive(bot.characterID), totalIncoming);
    let drones = deps.combat().getControlledCombatDrones(attached.scene, attached.entity.itemID);
    const controlRange = (profile && profile.droneControlRange) || 20_000;
    if (!drones.length && (!Number.isFinite(distance) || distance <= controlRange)) {
      try {
        const launched = deps.combat().launchDrones(bot, attached.session, attached.scene, attached.entity.itemID);
        if (launched && launched.success) drones = launched.drones || [];
      } catch (_) { /* bay empty */ }
    }
    const idle = drones.filter((drone) => positive(drone.targetID) !== targetID);
    if (idle.length) {
      try { deps.drones().commandEngage(attached.session, idle.map((drone) => Number(drone.itemID)), targetID); } catch (_) { /* retried */ }
    }
    const movement = maneuver(bot, attached, targetID, orbit, distance);
    return { handled: fired > 0 || drones.length > 0 || fighters > 0 || role === "tackle" || role === "ewar", role, orbit, movement, fired, drones: drones.length, fighters };
  } catch (_) {
    return { handled: false };
  }
}

// Guns fire only at a locked target. A lock takes a few seconds (scan
// resolution against signature), so the first volley used to wait for the
// next step (4 s, or 15 s on a busy server). Step again as the lock lands.
const LOCK_FOLLOW_UP_MAX_MS = 8_000;
const lockFollowUps = new Set(); // `${botID}:${targetID}`
function fireWhenLocked(bot, attached, target) {
  const entity = attached && attached.entity;
  const targetID = positive(target && target.itemID);
  if (!entity || !targetID) return;
  if (entity.lockedTargets instanceof Map && entity.lockedTargets.has(targetID)) return;
  const key = `${positive(bot.characterID)}:${targetID}`;
  if (lockFollowUps.has(key) || lockFollowUps.size > 5_000) return;
  let ms = 2_500;
  try { ms = Number(require("../../space/runtime/targeting").computeTargetLockDurationMs(entity, target)) || ms; } catch (_) { /* default */ }
  lockFollowUps.add(key);
  const timer = setTimeout(() => {
    lockFollowUps.delete(key);
    try { stepInner(bot, targetID, { force: true }); } catch (_) { /* the next step fires */ }
  }, Math.max(600, Math.min(LOCK_FOLLOW_UP_MAX_MS, ms + 300)));
  if (timer.unref) timer.unref();
}

function step(bot, targetEntityID, options = {}) {
  const result = stepInner(bot, targetEntityID, options);
  if (result && !result.throttled && !result.outOfSight && result.role &&
      Date.now() - Number(diagAt.get(positive(bot && bot.characterID)) || 0) >= DIAG_EVERY_MS) {
    try {
      const attached = deps.space().getActorSpace(bot);
      if (attached && attached.entity) diagnose(bot, attached, fittedModules(bot, attached.entity.itemID), result);
    } catch (_) { /* diagnostics only */ }
  }
  return result;
}

// Target order for a group of hostiles: logistics first, then tackle, then
// the rest, nearest first within each.
const LOGI_GROUPS = new Set([832, 1527]);
const TACKLE_GROUPS = new Set([831, 541, 894, 324, 25, 893]);
function priority(entity) {
  const groupID = positive((deps.registry().resolveItemByTypeID(positive(entity && entity.typeID)) || {}).groupID);
  return LOGI_GROUPS.has(groupID) ? 0 : TACKLE_GROUPS.has(groupID) ? 1 : 2;
}

function prioritize(entities, distanceOf = () => 0) {
  return [...entities].sort((a, b) => priority(a) - priority(b) || distanceOf(a) - distanceOf(b));
}

module.exports = {
  prioritize,
  roleOf,
  step,
  incomingDps,
  isDoomed,
  maneuver,
  _testing: { stayVerdict, missileWillReach, stepInterval, fastSlots, incoming, classify, orbitFor, priority, deps, oosFights, isDry, dpsOf, hasFighterTubes, fighterTubeCount, controlledFightersInSpace, recallAllFighters, recallHurtFighters, maneuver, reset() { diagAt.clear(); lastStep.clear(); roles.clear(); oosFights.clear(); stayMemory.clear(); fighterTubeCountCache.clear(); } },
};
