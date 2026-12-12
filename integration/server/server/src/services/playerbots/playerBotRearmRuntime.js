"use strict";

// Rearm: a combat pilot with guns or launchers but nothing to fire.
//
// A ship can pass as a combat fit with empty guns and an empty hold (a hull
// taken from a saved or catalog fit, or one that shot its hold dry). In a
// fight the combat step then says "out of ammunition" and the pilot docks.
// Docked, this gives it ammunition again: for each kind of weapon fitted it
// picks a standard charge the weapon accepts (the game's own compatibility
// check), fills up to half the free hold or ROUNDS_PER_WEAPON a weapon
// (crystals: one a weapon and two spare), and pays the market reference
// price plus MARKUP from the pilot's wallet. The charges come from the
// station's stores rather than a market order, so a pilot can rearm where
// nothing is on sale. A pilot who cannot pay gets what it can afford.
// EVEJS_PLAYER_BOTS_REARM=0 turns it off.

const ROUNDS_PER_WEAPON = 1_500;
const MARKUP = 1.2;
// Tried in order for each weapon; the first the weapon accepts is bought.
const STANDARD_CHARGES = Object.freeze([
  ...["S", "M", "L", "XL"].flatMap((size) => [`Antimatter Charge ${size}`, `EMP ${size}`, `Multifrequency ${size}`]),
  "Scourge Rocket", "Scourge Light Missile", "Scourge Heavy Assault Missile", "Scourge Heavy Missile",
  "Scourge Cruise Missile", "Scourge Torpedo", "Scourge XL Cruise Missile", "Scourge XL Torpedo",
  "Nova Rocket", "Nova Light Missile", "Nova Heavy Missile", "Nova Cruise Missile", "Nova Torpedo",
]);

const lazy = (path) => { let cached; return () => (cached ||= require(path)); };
const deps = {
  fitting: lazy("../fitting/liveFittingState"),
  itemStore: lazy("../inventory/itemStore"),
  registry: lazy("../inventory/itemTypeRegistry"),
  characters: lazy("../character/characterState"),
  inventory: lazy("./playerBotInventoryRuntime"),
  economy: lazy("./playerBotEconomyRuntime"),
  wallet: lazy("../account/walletState"),
  logger: lazy("../../utils/logger"),
};
const stats = { checks: 0, rearmed: 0, rounds: 0, spent: 0, lastNote: "" };
let chargeTypes = null;

function positive(value) {
  const number = Math.trunc(Number(value) || 0);
  return number > 0 ? number : 0;
}

function enabled() {
  return String(process.env.EVEJS_PLAYER_BOTS_REARM || "1").trim() !== "0";
}

function standardCharges() {
  if (chargeTypes) return chargeTypes;
  chargeTypes = [];
  for (const name of STANDARD_CHARGES) {
    try {
      const found = deps.registry().resolveItemByName(name);
      const match = found && found.success && found.match;
      if (match && positive(match.typeID)) chargeTypes.push({ typeID: positive(match.typeID), name: String(match.name || name), volume: Number(match.volume) || 0.01, crystal: /^Multifrequency /.test(name) });
    } catch (_) { /* not in this server's data */ }
  }
  return chargeTypes;
}

function weaponsOf(bot, shipID) {
  const fitting = deps.fitting();
  let modules = [];
  try { modules = fitting.getFittedModuleItems(positive(bot.characterID), shipID) || []; } catch (_) { modules = []; }
  return modules.filter((item) => fitting.typeHasEffectName(positive(item.typeID), "turretFitted") || fitting.typeHasEffectName(positive(item.typeID), "launcherFitted"));
}

function cargoOf(bot, shipID) {
  const store = deps.itemStore();
  try { return store.listCharacterItems(positive(bot.characterID), { locationID: shipID, flagID: store.ITEM_FLAGS.CARGO_HOLD }) || []; } catch (_) { return []; }
}

// Weapons that have nothing loaded and nothing in the hold they accept,
// grouped by weapon type: [{ typeID, count }].
function dryWeapons(bot, shipID) {
  const fitting = deps.fitting();
  const cargo = cargoOf(bot, shipID);
  const dry = new Map();
  for (const weapon of weaponsOf(bot, shipID)) {
    const typeID = positive(weapon.typeID);
    let loaded = false;
    try { loaded = Boolean(fitting.getLoadedChargeByFlag(positive(bot.characterID), shipID, weapon.flagID)); } catch (_) { loaded = true; }
    if (loaded) continue;
    const inHold = cargo.some((item) => { try { return fitting.isChargeCompatibleWithModule(typeID, positive(item.typeID)); } catch (_) { return false; } });
    if (!inHold) dry.set(typeID, (dry.get(typeID) || 0) + 1);
  }
  return [...dry].map(([typeID, count]) => ({ typeID, count }));
}

const weaponChargeCache = new Map(); // weaponTypeID -> charge | null
let dynamicT1Charges = null;
const SPECIAL_CHARGE_NAME_RE = /^(Imperial Navy|Federation Navy|Republic Fleet|Caldari Navy|Ammatar Navy|Khanid Navy|Syndicate|Thukker|Sisters|Sentient|Shadow Serpentis|Dread Guristas|True Sansha|Dark Blood|Arch Angel|Guristas|Serpentis|Sansha|Blood|Angel|Domination|Shadow|Mordu|CONCORD)\b|\b(Fury|Precision|Javelin|Rage|Void|Null|Spike|Barrage|Hail|Tremor|Quake|Scorch|Conflagration|Gleam|Aurora)\b|\s+II$|Abyssal|Mutated/;

function jitaPriceOf(typeID) {
  try {
    const eco = deps.economy();
    if (eco && typeof eco.getJitaReferencePrice === "function") {
      const p = Number(eco.getJitaReferencePrice(positive(typeID)));
      return Number.isFinite(p) && p > 0 ? p : 0;
    }
  } catch (_) { /* market db unavailable */ }
  return 0;
}

function isPureT1ChargeType(item) {
  if (!item || item.published === false || Number(item.categoryID) !== 8) return false;
  const id = positive(item.typeID);
  const name = String(item.name || "");
  if (!id || !name || SPECIAL_CHARGE_NAME_RE.test(name)) return false;
  const fitting = deps.fitting();
  try {
    const mg = Number(fitting.getTypeAttributeValue && fitting.getTypeAttributeValue(id, "metaGroupID")) || Number(item.metaGroupID) || 0;
    if (mg !== 0 && mg !== 1) return false;
    const tl = Number(fitting.getTypeAttributeValue && fitting.getTypeAttributeValue(id, "techLevel")) || 1;
    if (tl > 1) return false;
  } catch (_) { /* assume T1 */ }
  return true;
}

function isAutoTargetingMissile(item) {
  if (!item) return false;
  const gid = positive(item.groupID);
  if (gid === 394 || gid === 395 || gid === 396) return true;
  return /\bAuto-Targeting\b|\bF\.O\.F\./i.test(String(item.name || ""));
}

function listDynamicT1Charges() {
  if (dynamicT1Charges) return dynamicT1Charges;
  dynamicT1Charges = [];
  try {
    const reg = deps.registry();
    const all = typeof reg.listItemTypes === "function" ? reg.listItemTypes() : [];
    for (const item of all || []) {
      if (!isPureT1ChargeType(item)) continue;
      dynamicT1Charges.push({
        typeID: positive(item.typeID),
        groupID: positive(item.groupID),
        name: String(item.name || ""),
        volume: Number(item.volume) || 0.01,
        crystal: Number(item.groupID) === 86,
      });
    }
  } catch (_) { dynamicT1Charges = []; }
  return dynamicT1Charges;
}

function pickChargeForWeapon(weaponTypeID) {
  const id = positive(weaponTypeID);
  if (!id) return null;
  if (weaponChargeCache.has(id)) return weaponChargeCache.get(id);
  const fitting = deps.fitting();
  let stdMatches = standardCharges().filter((entry) => {
    try { return fitting.isChargeCompatibleWithModule(id, entry.typeID) === true; } catch (_) { return false; }
  });
  const stdNonFof = stdMatches.filter((entry) => !isAutoTargetingMissile(entry));
  if (stdNonFof.length) stdMatches = stdNonFof;
  let chosen = stdMatches.find((entry) => jitaPriceOf(entry.typeID) > 0) || null;
  if (!chosen) {
    let dynMatches = listDynamicT1Charges().filter((entry) => {
      try { return fitting.isChargeCompatibleWithModule(id, entry.typeID) === true; } catch (_) { return false; }
    });
    const dynNonFof = dynMatches.filter((entry) => !isAutoTargetingMissile(entry));
    if (dynNonFof.length) dynMatches = dynNonFof;
    if (dynMatches.length) {
      dynMatches.sort((a, b) =>
        (jitaPriceOf(b.typeID) > 0 ? 1 : 0) - (jitaPriceOf(a.typeID) > 0 ? 1 : 0) ||
        a.volume - b.volume ||
        a.name.localeCompare(b.name),
      );
      if (jitaPriceOf(dynMatches[0].typeID) > 0 || !stdMatches.length) {
        chosen = dynMatches[0];
      }
    }
  }
  if (!chosen && stdMatches.length) chosen = stdMatches[0];
  if (weaponChargeCache.size > 2048) weaponChargeCache.delete(weaponChargeCache.keys().next().value);
  weaponChargeCache.set(id, chosen);
  return chosen;
}

function readBotChar(characterID) {
  const cs = deps.characters();
  const reader = cs && (cs.peekCharacterRecord || cs.readSharedCharacterRecord || cs.getCharacterRecord);
  return (typeof reader === "function" ? reader(characterID) : null) || {};
}

function corpRearmAllowance(bot, corporationID) {
  const corpID = positive(corporationID);
  if (!corpID) return 0;
  let cap = 0;
  try {
    const ops = require("./playerBotOperationRuntime");
    if (ops && typeof ops.corpShipAllowance === "function") {
      cap = Math.max(0, Number(ops.corpShipAllowance(bot)) || 0);
    }
  } catch (_) { cap = 0; }
  if (!(cap > 0)) {
    try {
      const cw = require("../corporation/corpWalletState");
      const bal = Number(cw.getCorporationWalletBalance(corpID, 1000)) || 0;
      cap = Math.max(0, Math.floor(bal * 0.8));
    } catch (_) { cap = 0; }
  }
  return Math.min(cap, 50_000_000);
}

// Docked: put ammunition in the hold for every dry weapon. Returns
// { needed, rearmed, message }.
async function rearm(bot) {
  stats.checks += 1;
  if (!enabled() || !bot) return { needed: false, rearmed: false, message: "" };
  const characterID = positive(bot.characterID);
  const character = readBotChar(characterID);
  const shipID = positive(character.shipID);
  if (!shipID || !positive(character.stationID || character.structureID)) return { needed: false, rearmed: false, message: "" };
  const dry = dryWeapons(bot, shipID);
  if (!dry.length) return { needed: false, rearmed: false, message: "" };
  let free = 0;
  try { free = Number(deps.inventory().getCargoCapacity(bot).free) || 0; } catch (_) { free = 0; }
  let budget = 0;
  try { budget = Number((deps.wallet().getCharacterWallet(characterID) || {}).balance) || 0; } catch (_) { budget = 0; }
  const corpID = positive(character.corporationID || bot.corporationID);
  const corpBudget = corpID ? corpRearmAllowance(bot, corpID) : 0;
  let room = free * 0.5;
  const bought = [];
  let spent = 0;
  let corpSpent = 0;
  for (const weapon of dry) {
    const charge = pickChargeForWeapon(weapon.typeID);
    if (!charge) continue;
    let price = jitaPriceOf(charge.typeID);
    price = Math.max(1, price) * MARKUP;
    const wanted = charge.crystal ? weapon.count + 2 : weapon.count * ROUNDS_PER_WEAPON;
    const pilotAvail = Math.max(0, budget - spent);
    const corpAvail = Math.max(0, corpBudget - corpSpent);
    const units = Math.floor(Math.min(wanted, room / charge.volume, (pilotAvail + corpAvail) / price));
    if (units < 1) continue;
    const granted = deps.itemStore().grantItemsToOwnerLocation(characterID, shipID, deps.itemStore().ITEM_FLAGS.CARGO_HOLD, [{ itemType: charge.typeID, quantity: units }]);
    if (!granted || granted.success === false) continue;
    const cost = Math.round(units * price * 100) / 100;
    const pilotPay = Math.round(Math.min(cost, pilotAvail) * 100) / 100;
    const corpPay = Math.round(Math.max(0, cost - pilotPay) * 100) / 100;
    if (pilotPay > 0) {
      try {
        const w = deps.wallet();
        if (typeof w.adjustCharacterBalanceAsync === "function") {
          await w.adjustCharacterBalanceAsync(characterID, -pilotPay, { description: `Ammunition: ${units} ${charge.name}`.slice(0, 100) }, { source: "playerbot-rearm" });
        } else if (typeof w.adjustCharacterBalance === "function") {
          w.adjustCharacterBalance(characterID, -pilotPay, { description: `Ammunition: ${units} ${charge.name}`.slice(0, 100) });
        }
      } catch (_) { /* stocked; the fee could not be booked */ }
      spent += pilotPay;
    }
    if (corpPay > 0 && corpID) {
      try {
        const cw = require("../corporation/corpWalletState");
        if (typeof cw.adjustCorporationWalletDivisionBalanceAsync === "function") {
          await cw.adjustCorporationWalletDivisionBalanceAsync(
            corpID, 1000, -corpPay,
            { description: `Rearm ${bot.characterName}: ${units} ${charge.name}`.slice(0, 100) },
            { source: "playerbot-rearm" },
          );
        } else if (typeof cw.adjustCorporationWalletDivisionBalance === "function") {
          cw.adjustCorporationWalletDivisionBalance(corpID, 1000, -corpPay, {
            description: `Rearm ${bot.characterName}: ${units} ${charge.name}`.slice(0, 100),
          });
        }
      } catch (_) { /* stocked; corp debit best effort */ }
      corpSpent += corpPay;
    }
    room -= units * charge.volume;
    bought.push(`${units.toLocaleString("en-US")} ${charge.name}`);
    stats.rounds += units;
  }
  if (!bought.length) {
    const message = "No ammunition aboard and none could be bought (no ISK, no room, or no standard charge for these weapons).";
    stats.lastNote = message;
    return { needed: true, rearmed: false, message };
  }
  try {
    const space = require("./playerBotSpaceRuntime");
    const session = space && typeof space.getActorSession === "function" ? space.getActorSession(bot) : null;
    if (session) require("./playerBotCombatRangeRuntime").loadEmptyWeapons(bot, session, shipID);
  } catch (_) { /* loaded on undock or next step */ }
  const totalSpent = spent + corpSpent;
  stats.rearmed += 1;
  stats.spent += totalSpent;
  const message = `Rearmed: ${bought.join(", ")} for ${Math.round(totalSpent).toLocaleString("en-US")} ISK${corpSpent > 0 ? ` (corp covered ${Math.round(corpSpent).toLocaleString("en-US")} ISK)` : ""}.`;
  stats.lastNote = message;
  try { deps.logger().info(`[PlayerBots] Rearm char=${characterID}: ${message}`); } catch (_) { /* logging is a bonus */ }
  return { needed: true, rearmed: true, message };
}

module.exports = {
  dryWeapons,
  rearm,
  pickChargeForWeapon,
  status: () => ({ enabled: enabled(), ...stats }),
  _testing: {
    deps,
    stats,
    weaponChargeCache,
    pickChargeForWeapon,
    reset() {
      chargeTypes = null;
      weaponChargeCache.clear();
      dynamicT1Charges = null;
    },
  },
};
