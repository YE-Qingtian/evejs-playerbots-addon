"use strict";

// Corporation hangars instead of Corporation Deliveries. Deliveries cannot be
// opened in EveJS, so a corporation's goods go into its office hangar at
// headquarters, where players can see them, one division per kind of work:
//   1 Mining (ore and minerals)   2 Planetary (PI goods)   3 Industry
//   4 Trade                       5 Combat                   6 Ship (reserve hulls)
// This runtime:
//   - grants every bot in a corporation, bot-run or player-run, the roles to
//     view and take from divisions 1-5 and from deliveries (nothing else);
//   - names those divisions for corporations using the bot hangar policy;
//   - rents the office at headquarters for a bot-run corporation when its
//     bot CEO is docked there (a player corporation rents its own office).
// Without an office the goods still fall back to Corporation Deliveries.

const DIVISIONS = Object.freeze({ mining: 1, planetary: 2, industry: 3, trade: 4, combat: 5, ship: 6 });
const DIVISION_NAMES = Object.freeze({ 1: "Mining", 2: "Planetary", 3: "Industry", 4: "Trade", 5: "Combat", 6: "Ship" });
const KIND_DIVISION = Object.freeze({ mine: 1, "pi-collect": 2, industry: 3, "industry-chain": 3, gather: 3, explore: 3, "trade-run": 4, sell: 4, combat: 5 });
const FLAG_CORP_HANGAR_1 = 115;

// Role bits for divisions 1-5 (client appConst): hangar take, hangar query,
// container take; plus the three deliveries roles.
const HANGAR_TAKE = [8192n, 16384n, 32768n, 65536n, 131072n];
const HANGAR_QUERY = [1048576n, 2097152n, 4194304n, 8388608n, 16777216n];
const CONTAINER_TAKE = [4398046511104n, 8796093022208n, 17592186044416n, 35184372088832n, 70368744177664n];
const HANGAR_EXTRA_DIVS_6_7 = [262144n, 524288n, 33554432n, 67108864n, 140737488355328n, 281474976710656n];
const DELIVERIES = 2n | 4n | 8n;
const BOT_HANGAR_ROLES = [...HANGAR_TAKE, ...HANGAR_QUERY, ...CONTAINER_TAKE].reduce((mask, bit) => mask | bit, DELIVERIES);
const ALL_HANGAR_ROLES = HANGAR_EXTRA_DIVS_6_7.reduce((mask, bit) => mask | bit, BOT_HANGAR_ROLES);
const CORP_ROLE_TRADER = 18014398509481984n;
const CORP_ROLE_ACCOUNT_TAKE_1 = 134217728n;
const PLAYER_CORP_TRADE_ROLES = CORP_ROLE_TRADER | CORP_ROLE_ACCOUNT_TAKE_1;
function allowPlayerCorpHangarRoles() {
  return String(process.env.EVEJS_PLAYER_BOTS_PLAYER_CORP_HANGAR_ROLES || "0").trim() === "1";
}
function allowPlayerCorpBuyInputs() {
  return String(process.env.EVEJS_PLAYER_BOTS_PLAYER_CORP_BUY_INPUTS || "0").trim() === "1";
}
function targetHangarRoleMask() {
  return allowPlayerCorpHangarRoles() ? ALL_HANGAR_ROLES : BOT_HANGAR_ROLES;
}
const ROLE_FIELDS = ["rolesAtHQ", "rolesAtBase", "rolesAtOther"];
const CHECK_MS = 10 * 60 * 1000;

function positive(value) {
  const number = Math.trunc(Number(value));
  return Number.isSafeInteger(number) && number > 0 ? number : 0;
}

function lazy(path) {
  let cached;
  return () => (cached ||= require(path));
}

const deps = {
  runtime: lazy("../corporation/corporationRuntimeState"),
  corporations: lazy("../corporation/corporationState"),
  playerBots: lazy("./playerBotRuntime"),
  space: lazy("./playerBotSpaceRuntime"),
  offices: () => new (require("../corporation/officeManagerService"))(),
  logger: lazy("../../utils/logger"),
};

const checkedAt = new Map(); // "corp:char" -> ms

function toMask(value) {
  try { return BigInt(String(value ?? "0")); } catch { return 0n; }
}

function divisionFor(kind) {
  const key = String(kind || "");
  if ((key === "combat" || key === "explore") && String(process.env.EVEJS_PLAYER_BOTS_LOOT_SORTING || "0").trim() === "1") {
    return 7;
  }
  return KIND_DIVISION[key] || DIVISIONS.mining;
}

function isBot(characterID) {
  try {
    const runtime = deps.playerBots();
    return typeof runtime.hasBotProfile === "function" && runtime.hasBotProfile(positive(characterID)) === true;
  } catch {
    return false;
  }
}

function isBotRun(corporationID) {
  const record = deps.corporations().getCorporationRecord(positive(corporationID)) || {};
  return isBot(record.ceoID);
}

// Give a bot the hangar roles for divisions 1-5 in its corporation, keeping
// every role it already has. Returns true when something changed.
function grantHangarRoles(corporationID, characterID) {
  const corp = positive(corporationID);
  const id = positive(characterID);
  if (!corp || !id || !isBot(id)) return false;
  const playerManaged = require("./playerBotVillagerEconomyRuntime").isPlayerManaged(corp);
  if (playerManaged && !allowPlayerCorpHangarRoles()) return false;
  const key = `${corp}:${id}`;
  if (Date.now() - (checkedAt.get(key) || 0) < CHECK_MS) return false;
  checkedAt.set(key, Date.now());
  const runtime = deps.runtime();
  const member = runtime.getCorporationMember(corp, id);
  if (!member) return false;
  const roleMask = targetHangarRoleMask();
  const needsTrader = playerManaged && allowPlayerCorpHangarRoles() && allowPlayerCorpBuyInputs() &&
    (toMask(member.roles) & PLAYER_CORP_TRADE_ROLES) !== PLAYER_CORP_TRADE_ROLES;
  const hasLegacyGlobalBits = (toMask(member.roles) & roleMask) !== 0n;
  if (!hasLegacyGlobalBits && !needsTrader &&
      ROLE_FIELDS.every((field) => (toMask(member[field]) & roleMask) === roleMask)) return false;
  runtime.updateCorporationRuntime(corp, (corporation) => {
    const current = corporation.members && corporation.members[String(id)];
    if (!current) return corporation;
    if (hasLegacyGlobalBits) current.roles = (toMask(current.roles) & ~roleMask).toString();
    if (needsTrader) current.roles = (toMask(current.roles) | PLAYER_CORP_TRADE_ROLES).toString();
    for (const field of ROLE_FIELDS) current[field] = (toMask(current[field]) | roleMask).toString();
    return corporation;
  });
  try { runtime.syncMemberStateToCharacterRecord(corp, id); } catch { /* the runtime record is authoritative */ }
  return true;
}

function nameDivisions(corporationID) {
  const corp = positive(corporationID);
  if (!corp || (!require("./playerBotVillagerEconomyRuntime").isPlayerManaged(corp) && !isBotRun(corp))) return false;
  const runtime = deps.runtime();
  const names = runtime.getCorporationDivisionNames(corp) || {};
  const updates = Object.entries(DIVISION_NAMES).filter(([index, name]) =>
    !names[index] || names[index] === `Division ${index}` || names[index] === name);
  if (!updates.length) return false;
  runtime.updateCorporationRuntime(corp, (corporation) => {
    corporation.divisionNames = { ...(corporation.divisionNames || {}) };
    for (const [index, name] of updates) {
      const current = corporation.divisionNames[index];
      if (!current || current === `Division ${index}` || current === name) corporation.divisionNames[index] = `${index} - ${name}`;
    }
    return corporation;
  });
  return true;
}

function officeAt(corporationID, stationID) {
  const offices = deps.runtime().getCorporationOffices(positive(corporationID)) || [];
  const list = Array.isArray(offices) ? offices : Object.values(offices);
  return list.find((office) => office && positive(office.stationID) === positive(stationID) && !office.impounded) || null;
}

function officeLocationID(office) {
  return office ? positive(office.officeID) || positive(office.officeFolderID) || positive(office.itemID) : 0;
}

// The office at headquarters, renting it first when the bot is the bot-run
// corporation's CEO and is docked there. Returns the office or null.
// With anyMember, any bot of a bot-run corporation may rent it: it is given
// the corporation's rent-office role first (builders opening the office at
// their engineering complex, playerBotEngineeringRuntime).
const CORP_ROLE_CAN_RENT_OFFICE = 562949953421312n;
function grantRentOfficeRole(corporationID, characterID) {
  const runtime = deps.runtime();
  const member = runtime.getCorporationMember(corporationID, characterID);
  if (!member) return false;
  if ((toMask(member.roles) & CORP_ROLE_CAN_RENT_OFFICE) === CORP_ROLE_CAN_RENT_OFFICE) return true;
  runtime.updateCorporationRuntime(corporationID, (corporation) => {
    const current = corporation.members && corporation.members[String(characterID)];
    if (current) current.roles = (toMask(current.roles) | CORP_ROLE_CAN_RENT_OFFICE).toString();
    return corporation;
  });
  try { runtime.syncMemberStateToCharacterRecord(corporationID, characterID); } catch { /* the runtime record is authoritative */ }
  return true;
}

async function ensureOffice(bot, corporationID, stationID, { anyMember = false } = {}) {
  const corp = positive(corporationID);
  const station = positive(stationID);
  let office = officeAt(corp, station);
  if (office || !bot) return office;
  const record = deps.corporations().getCorporationRecord(corp) || {};
  if (!isBot(bot.characterID)) return null;
  if (positive(record.ceoID) !== positive(bot.characterID)) {
    if (!anyMember || !isBotRun(corp) || !grantRentOfficeRole(corp, positive(bot.characterID))) return null;
  }
  try {
    const session = deps.space().getActorSession(bot);
    if (positive(session.stationid || session.stationID || session.structureid || session.structureID) !== station) return null;
    // The role was just granted in the corporation record; the session the
    // office service checks carries the roles it was built with, so it gets
    // the new role too (as a session change would).
    if (positive(record.ceoID) !== positive(bot.characterID)) {
      const current = session.corprole ?? session.corpRole ?? session.rolesAtAll ?? 0;
      const mask = toMask(current) | CORP_ROLE_CAN_RENT_OFFICE;
      session.corprole = typeof current === "bigint" ? mask : mask.toString();
    }
    await deps.offices().Handle_RentOffice([], session);
    office = officeAt(corp, station);
    if (office) deps.logger().info(`[PlayerBots] Corporation ${corp} rented an office at ${station} for its hangars.`);
  } catch (error) {
    deps.logger().warn(`[PlayerBots] Corporation ${corp} could not rent an office at ${station}: ${String(error && (error.message || error)).slice(0, 160)}`);
  }
  return office;
}

// Everything a deposit needs before it files goods: the bot's roles, the
// division names and the office. Returns { locationID, flagID, division,
// label } for the office hangar, or null to use Corporation Deliveries.
async function prepareDeposit(bot, corporationID, stationID, kind) {
  const corp = positive(corporationID);
  try {
    grantHangarRoles(corp, bot && bot.characterID);
    nameDivisions(corp);
  } catch (error) {
    deps.logger().warn(`[PlayerBots] Hangar roles for corporation ${corp}: ${error.message}`);
  }
  const office = await ensureOffice(bot, corp, stationID);
  const locationID = officeLocationID(office);
  if (!locationID) return null;
  const division = divisionFor(kind);
  return {
    locationID,
    flagID: FLAG_CORP_HANGAR_1 + division - 1,
    division,
    label: `corporation hangar ${division} (${DIVISION_NAMES[division] || "Loot"})`,
  };
}

function groupBotRoleCandidates(bots = []) {
  const byCorp = new Map();
  for (const bot of bots || []) {
    try {
      const corp = positive(bot && bot.corporationID);
      const id = positive(bot && bot.characterID);
      if (!corp || !id) continue;
      let ids = byCorp.get(corp);
      if (!ids) {
        ids = [];
        byCorp.set(corp, ids);
      }
      ids.push(id);
    } catch { /* next pass */ }
  }
  return byCorp;
}

function grantRolesForCorporation(corp, candidateIDs) {
  if (!corp || !Array.isArray(candidateIDs) || !candidateIDs.length) return 0;
  const playerManaged = require("./playerBotVillagerEconomyRuntime").isPlayerManaged(corp);
  if (playerManaged && !allowPlayerCorpHangarRoles()) return 0;
  const wantTrader = playerManaged && allowPlayerCorpHangarRoles() && allowPlayerCorpBuyInputs();
  const runtime = deps.runtime();
  const now = Date.now();
  const pending = [];
  for (const id of candidateIDs) {
    try {
      if (!isBot(id)) continue;
      const key = `${corp}:${id}`;
      if (now - (checkedAt.get(key) || 0) < CHECK_MS) continue;
      checkedAt.set(key, now);
      pending.push(id);
    } catch { /* next pass */ }
  }
  if (!pending.length) return 0;
  let membersByID = null;
  if (pending.length > 1 && typeof runtime.listCorporationMembers === "function") {
    try {
      const list = runtime.listCorporationMembers(corp);
      if (Array.isArray(list)) {
        membersByID = new Map();
        for (const member of list) {
          const memberID = positive(member && member.characterID);
          if (memberID) membersByID.set(memberID, member);
        }
      }
    } catch {
      return 0;
    }
  }
  const needsGrant = [];
  for (const id of pending) {
    try {
      const member = membersByID
        ? membersByID.get(id) || null
        : runtime.getCorporationMember(corp, id);
      if (!member) continue;
      const roleMask = targetHangarRoleMask();
      const needsTrader = wantTrader && (toMask(member.roles) & PLAYER_CORP_TRADE_ROLES) !== PLAYER_CORP_TRADE_ROLES;
      if (!needsTrader && ROLE_FIELDS.every((field) => (toMask(member[field]) & roleMask) === roleMask)) continue;
      needsGrant.push(id);
    } catch { /* next pass */ }
  }
  if (!needsGrant.length) return 0;
  const grantedIDs = [];
  try {
    runtime.updateCorporationRuntime(corp, (corporation) => {
      const corpMembers = corporation && corporation.members;
      if (!corpMembers) return corporation;
      for (const id of needsGrant) {
        const current = corpMembers[String(id)];
        if (!current) continue;
        const roleMask = targetHangarRoleMask();
        const needsTrader = wantTrader && (toMask(current.roles) & PLAYER_CORP_TRADE_ROLES) !== PLAYER_CORP_TRADE_ROLES;
        if (!needsTrader && ROLE_FIELDS.every((field) => (toMask(current[field]) & roleMask) === roleMask)) continue;
        if (needsTrader) current.roles = (toMask(current.roles) | PLAYER_CORP_TRADE_ROLES).toString();
        for (const field of ROLE_FIELDS) {
          current[field] = (toMask(current[field]) | roleMask).toString();
        }
        grantedIDs.push(id);
      }
      return corporation;
    });
  } catch {
    return 0;
  }
  for (const id of grantedIDs) {
    try { runtime.syncMemberStateToCharacterRecord(corp, id); } catch { /* the runtime record is authoritative */ }
  }
  return grantedIDs.length;
}

// Director pass: every bot gets its hangar roles, batched per corporation so
// startup and periodic passes mutate each corporation runtime at most once.
function grantRolesToRoster(bots = []) {
  let changed = 0;
  for (const [corp, candidateIDs] of groupBotRoleCandidates(bots)) {
    try {
      changed += grantRolesForCorporation(corp, candidateIDs);
    } catch { /* next pass */ }
  }
  return changed;
}

async function grantRolesToRosterAsync(bots = [], checkpoint = null) {
  let changed = 0;
  for (const [corp, candidateIDs] of groupBotRoleCandidates(bots)) {
    try {
      changed += grantRolesForCorporation(corp, candidateIDs);
      nameDivisions(corp);
    } catch { /* next pass */ }
    if (typeof checkpoint === "function") await checkpoint();
  }
  return changed;
}

module.exports = {
  BOT_HANGAR_ROLES,
  DIVISIONS,
  DIVISION_NAMES,
  divisionFor,
  isBotRun,
  officeAt,
  officeLocationID,
  ensureOffice,
  officeAt,
  grantHangarRoles,
  grantRolesForCorporation,
  grantRolesToRoster,
  grantRolesToRosterAsync,
  nameDivisions,
  prepareDeposit,
  _isBotRun: isBotRun,
  _testing: { deps, reset() { checkedAt.clear(); } },
};
