"use strict";

// Capital ships for bot corporations: dreadnoughts, force auxiliaries,
// carriers and titans.
//
// Buying: a corporation buys a carrier, force auxiliary or dreadnought once
// its master wallet holds three times the price on top of its 20% reserve;
// the richest corporation of an alliance buys a titan the same way, at most 2
// titans per alliance and 1 of each kind per corporation. A veteran pilot
// trained for it flies it (the corporation pays, as for doctrine ships).
//
// Using: home defense (a hostile gang of 5+ or a hostile capital near home),
// structure fights, big corp gangs, and ratting high-tier anomalies at home.
// Near players the brain may say whether to commit. A lost capital makes the
// corporation cautious for a week (capitals commit only when clearly ahead).
//
// Rules in a fight:
//   dreadnought   siege only on a structure or hostile capital, with no
//                 hostile capital and no hostile gang bigger than its escort
//                 on grid, and never while the escort is losing
//   force aux.    triage when two or more friendlies are under 50% tank,
//                 repair the most valuable ships it can reach, leave triage
//                 when the fight is won or it would die
//   carrier       launch every squadron on the primary, recall a squadron
//                 under 30% before it dies, reload from the bay, pull all in
//                 before warping
//   titan         doomsday only at a hostile capital in range; bridges a gang
//                 for home defense and structure fights
//
// Corporation gates (Luna, 2026-12-07): every capital, industry capitals
// included, needs a corporation big enough and a home outside high security
// space where it says so; supercarriers and titans need null-sec sovereignty
// held by the corporation's alliance. A corporation flies at most its
// capital limit (Settings > Ship fits, 10 by default). Uses: home defense,
// structures, and carriers and supercarriers rat anomalies around home.
//
//   kind             members   space
//   freighter, JF    5         any
//   Rorqual          10        low or null
//   carrier/FAX/dread 10       low or null  (one more of each per 10 members)
//   supercarrier     25        held null sov (one per 25 members)
//   titan            40        held null sov (richest corp of the alliance)
//
// Moving: jump drive to a cyno lit by a corp cyno pilot (a Force Recon ship
// with a cynosural field generator, fuel and ozone bought on the market);
// gates when a jump is not possible.

const lazy = (path) => { let cached; return () => (cached ||= require(path)); };
const deps = {
  bots: lazy("./playerBotRuntime"),
  space: lazy("./playerBotSpaceRuntime"),
  operations: lazy("./playerBotOperationRuntime"),
  catalog: lazy("./playerBotFitCatalogRuntime"),
  gm: lazy("./playerBotGmOutfitRuntime"),
  step: lazy("./playerBotCombatStepRuntime"),
  fitting: lazy("../fitting/liveFittingState"),
  registry: lazy("../inventory/itemTypeRegistry"),
  characters: lazy("../character/characterState"),
  corpWallet: lazy("../corporation/corpWalletState"),
  wallet: lazy("../account/walletState"),
  fleetRuntime: lazy("../fleets/fleetRuntime"),
  bridge: lazy("./playerBotBrainBridge"),
  fleet: lazy("./playerBotFleetCommandRuntime"),
  world: lazy("../../space/worldData"),
  corporations: lazy("../corporation/corporationState"),
  sov: lazy("../sovereignty/sovState"),
  homeBase: lazy("./playerBotHomeBaseRuntime"),
  corpDeposit: lazy("./playerBotCorpDepositRuntime"),
  corpCommands: lazy("./playerBotCorpCommands"),
  structures: lazy("../structure/structureState"),
  economy: lazy("./playerBotEconomyRuntime"),
  repo: () => require("../../gameStore/tableRepository").createTableRepository("service:playerbots", { strict: true }),
};

const KINDS = {
  carrier: { groups: ["Carrier"], module: /Fighter Support Unit|Networked Sensor Array/ },
  fax: { groups: ["Force Auxiliary"], module: /Triage Module/ },
  dread: { groups: ["Dreadnought"], module: /Siege Module/ },
  titan: { groups: ["Titan"], module: /Doomsday|Superweapon/ },
  super: { groups: ["Supercarrier"], module: /Fighter Support Unit|Networked Sensor Array/ },
};
const CAPITAL_GROUPS = new Set([485, 547, 1538, 30, 659, 4594]); // dread, carrier, fax, titan, supercarrier, lancer
const INDUSTRY_GROUPS = new Set([883, 513, 902]); // Rorqual, freighter, jump freighter
const KIND_BY_GROUP = { 485: "dread", 4594: "dread", 547: "carrier", 1538: "fax", 30: "titan", 659: "super", 883: "rorqual", 513: "freighter", 902: "jump-freighter" };
const NEEDS = {
  freighter: { members: 5, space: "any" },
  "jump-freighter": { members: 5, space: "any" },
  rorqual: { members: 10, space: "low" },
  carrier: { members: 10, space: "low", per: 10 },
  fax: { members: 10, space: "low", per: 10 },
  dread: { members: 10, space: "low", per: 10 },
  super: { members: 25, space: "sov", per: 25 },
  titan: { members: 40, space: "sov" },
};
const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 200;
const RAT_EVERY_MS = 2 * 60_000;
const ROW = "/_playerBotCapitals";
const BUY_EVERY_MS = 60 * 60_000;
const CAUTIOUS_MS = 7 * 24 * 60 * 60_000;
const RESERVE = 0.2;
const CYNO_STAY_MS = 10 * 60_000;
const FUEL_BY_RACE = { 1: "Nitrogen Isotopes", 2: "Hydrogen Isotopes", 4: "Helium Isotopes", 8: "Oxygen Isotopes" };

let registry = null; // { corps: { corpID: { capitals: [{ pilotID, kind, hullTypeID, at }], cautiousUntil } }, lastBuyAt }
const commits = new Map(); // corpID -> { systemID, purpose, until }
const cynos = new Map(); // corpID -> { pilotID, systemID, litAt }

function positive(value) {
  const number = Math.trunc(Number(value) || 0);
  return number > 0 ? number : 0;
}

function readCharacter(characterID) {
  const chars = deps.characters();
  const fn = chars.peekCharacterRecord || chars.readSharedCharacterRecord || chars.getCharacterRecord;
  return (typeof fn === "function" ? fn(positive(characterID)) : null) || {};
}

function typeName(typeID) {
  return String((deps.registry().resolveItemByTypeID(positive(typeID)) || {}).name || "");
}

function load() {
  if (registry) return registry;
  registry = { corps: {}, lastBuyAt: 0 };
  try {
    const repo = deps.repo();
    repo.ensureTable("playerBots");
    const result = repo.read("playerBots", ROW);
    if (result.success && result.data) registry = { corps: {}, lastBuyAt: 0, ...result.data };
  } catch (_) { /* fresh */ }
  return registry;
}

function save() {
  try { deps.repo().write("playerBots", ROW, registry); } catch (_) { /* kept in memory */ }
}

function corpEntry(corporationID) {
  const data = load();
  data.corps[String(corporationID)] ||= { capitals: [], cautiousUntil: 0 };
  return data.corps[String(corporationID)];
}

function isCapitalType(typeID) {
  return CAPITAL_GROUPS.has(positive((deps.registry().resolveItemByTypeID(positive(typeID)) || {}).groupID));
}

function kindOfHull(typeID) {
  const groupID = positive((deps.registry().resolveItemByTypeID(positive(typeID)) || {}).groupID);
  return KIND_BY_GROUP[groupID] || null;
}

function anyCapital(typeID) {
  const groupID = positive((deps.registry().resolveItemByTypeID(positive(typeID)) || {}).groupID);
  return CAPITAL_GROUPS.has(groupID) || INDUSTRY_GROUPS.has(groupID);
}

// --------------------------------------------------------------- the gates

function isNpcCorporation(corporationID) {
  const id = positive(corporationID);
  if (id >= 1_000_000 && id < 2_000_000) return true;
  try { return Boolean((deps.corporations().getCorporationRecord(id) || {}).isNPC); } catch (_) { return false; }
}

let rosterCache = { at: 0, bots: [] };
function roster(now = Date.now()) {
  if (now - rosterCache.at < 60_000) return rosterCache.bots;
  let bots = [];
  try { const runtime = deps.bots(); bots = (typeof runtime.getPlanningRoster === "function" ? runtime.getPlanningRoster() : runtime.listBots()) || []; } catch (_) { bots = []; }
  rosterCache = { at: now, bots };
  return bots;
}

function members(corporationID) {
  const id = positive(corporationID);
  return roster().filter((bot) => positive(bot.corporationID) === id).length;
}

function securityOf(systemID) {
  try { const system = deps.world().getSolarSystemByID(positive(systemID)); return system ? Number(system.security) : 1; } catch (_) { return 1; }
}

function homeSystem(corporationID) {
  const id = positive(corporationID);
  if (!id) return 0;
  try {
    const hb = deps.homeBase();
    const base = hb && typeof hb.getHomeBase === "function" ? hb.getHomeBase(id) : null;
    const sys = positive(base && (base.systemID || base.solarSystemID));
    if (sys) return sys;
  } catch (_) { /* next */ }
  try {
    const dep = deps.corpDeposit();
    const resolved = dep && typeof dep.resolveDepot === "function" ? dep.resolveDepot(id) : null;
    const sys = positive(resolved && (resolved.systemID || resolved.solarSystemID));
    if (sys) return sys;
  } catch (_) { /* next */ }
  try {
    const cmd = deps.corpCommands();
    const hq = cmd && typeof cmd.getHeadquarters === "function" ? cmd.getHeadquarters(id) : null;
    if (hq && !hq.error) {
      const sys = positive(hq.systemID || hq.solarSystemID);
      if (sys) return sys;
    }
  } catch (_) { /* next */ }
  let stationID = 0;
  try {
    const corp = deps.corporations().getCorporationRecord(id) || {};
    stationID = positive(corp.stationID);
    const sys = positive(stationID && (deps.world().getStationByID(stationID) || {}).solarSystemID);
    if (sys) return sys;
  } catch (_) { /* next */ }
  if (stationID) {
    try {
      const st = deps.structures();
      const structure = st && typeof st.getStructureByID === "function" ? st.getStructureByID(stationID, { refresh: false }) : null;
      const sys = positive(structure && (structure.solarSystemID || structure.systemID));
      if (sys) return sys;
    } catch (_) { /* none */ }
  }
  return 0;
}

function homeSecurity(corporationID) {
  const home = homeSystem(corporationID);
  return home ? securityOf(home) : 1;
}

function holdsNullSov(corporationID) {
  const alliance = allianceOf(positive(corporationID));
  if (!alliance) return false;
  try { return (deps.sov().listAllianceSystems(alliance) || []).some((row) => securityOf(row.solarSystemID) <= 0); } catch (_) { return false; }
}

function limitOf(corporationID) {
  const value = Number(corpEntry(positive(corporationID)).limit);
  return Number.isFinite(value) && value >= 0 ? Math.min(MAX_LIMIT, Math.trunc(value)) : DEFAULT_LIMIT;
}

function setLimit(corporationID, value) {
  const id = positive(corporationID);
  const number = Math.trunc(Number(value));
  if (!id) return { success: false, message: "Pick a corporation." };
  if (!Number.isFinite(number) || number < 0 || number > MAX_LIMIT) return { success: false, message: `The capital limit is 0 to ${MAX_LIMIT}.` };
  corpEntry(id).limit = number;
  flownCache.delete(id);
  save();
  return { success: true, message: `Capital limit set to ${number}.` };
}

// Pilots of the corporation flying a combat capital now, or holding one it
// bought (commercial Freighters, Jump Freighters, and Rorquals are excluded
// so logistics/mining fleets never exhaust combat-capital slots).
const flownCache = new Map(); // corpID -> { at, pilots }
const COMBAT_CAPITAL_KINDS = new Set(["carrier", "fax", "dread", "super", "titan"]);
function flown(corporationID) {
  const id = positive(corporationID);
  const cached = flownCache.get(id);
  if (cached && Date.now() - cached.at < 60_000) return cached.pilots;
  const pilots = new Set(
    corpEntry(id).capitals
      .filter((cap) => !cap.lostAt && (!cap.kind || COMBAT_CAPITAL_KINDS.has(cap.kind)))
      .map((cap) => positive(cap.pilotID)),
  );
  for (const bot of roster()) {
    if (positive(bot.corporationID) !== id) continue;
    if (isCapitalType(readCharacter(bot.characterID).shipTypeID)) pilots.add(positive(bot.characterID));
  }
  pilots.delete(0);
  flownCache.set(id, { at: Date.now(), pilots });
  return pilots;
}

function flownRorquals(corporationID) {
  const id = positive(corporationID);
  const pilots = new Set();
  for (const bot of roster()) {
    if (positive(bot.corporationID) !== id) continue;
    const shipTypeID = positive(readCharacter(bot.characterID).shipTypeID);
    const groupID = positive((deps.registry().resolveItemByTypeID(shipTypeID) || {}).groupID);
    if (groupID === 883) pilots.add(positive(bot.characterID));
  }
  pilots.delete(0);
  return pilots;
}

function combatFlagshipStatus(corporationID) {
  const id = positive(corporationID);
  let hasSuper = false;
  let hasTitan = false;
  for (const cap of corpEntry(id).capitals) {
    if (cap.lostAt) continue;
    if (cap.kind === "super") hasSuper = true;
    if (cap.kind === "titan") hasTitan = true;
  }
  if (!hasSuper || !hasTitan) {
    for (const bot of roster()) {
      if (positive(bot.corporationID) !== id) continue;
      const shipTypeID = positive(readCharacter(bot.characterID).shipTypeID);
      const groupID = positive((deps.registry().resolveItemByTypeID(shipTypeID) || {}).groupID);
      if (groupID === 659) hasSuper = true;
      if (groupID === 30) hasTitan = true;
    }
  }
  return { hasSuper, hasTitan };
}

// Whether the corporation may add a capital of the kind: { ok, reason }.
function allowed(corporationID, kind, { pilotID = 0 } = {}) {
  const id = positive(corporationID);
  const need = NEEDS[kind];
  if (!need) return { ok: true, reason: "" };
  const npc = isNpcCorporation(id);
  if (npc && need.space !== "any") return { ok: false, reason: "NPC corporations fly no combat capitals." };
  if (kind === "freighter" || kind === "jump-freighter") {
    if (!npc) {
      const count = members(id);
      if (count < need.members) return { ok: false, reason: `needs ${need.members} members (has ${count})` };
    }
    return { ok: true, reason: "" };
  }
  if (kind === "rorqual") {
    if (!npc) {
      const count = members(id);
      if (count < need.members) return { ok: false, reason: `needs ${need.members} members (has ${count})` };
      const rorqCap = Math.max(1, Math.floor(count / 20));
      const rorqPilots = flownRorquals(id);
      if (!rorqPilots.has(positive(pilotID)) && rorqPilots.size >= rorqCap) {
        return { ok: false, reason: `at its rorqual limit (${rorqCap})` };
      }
    }
    if (homeSecurity(id) >= 0.45) return { ok: false, reason: "needs a home in low or null security space" };
    return { ok: true, reason: "" };
  }
  if (!npc) {
    const count = members(id);
    if (count < need.members) return { ok: false, reason: `needs ${need.members} members (has ${count})` };
    const limit = limitOf(id);
    const pilots = flown(id);
    if (!pilots.has(positive(pilotID)) && pilots.size >= limit) {
      return { ok: false, reason: `at its capital limit (${limit})` };
    }
    if (["carrier", "fax", "dread"].includes(kind) && holdsNullSov(id) && count >= 40 && limit >= 4) {
      const { hasSuper, hasTitan } = combatFlagshipStatus(id);
      const reservedForFlagships = (hasSuper ? 0 : 1) + (hasTitan ? 0 : 1);
      const standardMax = Math.max(1, limit - reservedForFlagships);
      if (!pilots.has(positive(pilotID)) && reservedForFlagships > 0 && pilots.size >= standardMax) {
        return { ok: false, reason: `reserving ${reservedForFlagships} flagship slot(s) for supercarrier/titan` };
      }
    }
  }
  if (need.space === "low" && homeSecurity(id) >= 0.45) return { ok: false, reason: "needs a home in low or null security space" };
  if (need.space === "sov" && !holdsNullSov(id)) return { ok: false, reason: "needs null-sec sovereignty held by its alliance" };
  return { ok: true, reason: "" };
}

// Ship ladders: a capital hull is a rung only while the corporation may add
// one; a pilot already in the hull keeps it.
function hullAllowed(bot, hullTypeID) {
  const kind = kindOfHull(hullTypeID);
  if (!kind || !NEEDS[kind]) return true;
  if (positive(readCharacter(bot && bot.characterID).shipTypeID) === positive(hullTypeID)) return true;
  return allowed(positive(bot && bot.corporationID), kind, { pilotID: positive(bot && bot.characterID) }).ok;
}

// For Settings > Ship fits.
function summary(corporationID) {
  const id = positive(corporationID);
  const kinds = {};
  for (const kind of Object.keys(NEEDS)) {
    const verdict = allowed(id, kind);
    kinds[kind] = verdict.ok ? "allowed" : verdict.reason;
  }
  return { limit: limitOf(id), defaultLimit: DEFAULT_LIMIT, flying: flown(id).size, members: members(id), kinds };
}

// --------------------------------------------------------------- the fits

// The best-scored catalog fit of a capital kind, normalized to pure T1 and
// stocked with ammo, booster charges, strontium/ozone and jump isotopes.
const EMPIRE_RACES = new Set([1, 2, 4, 8]);
const EMPIRE_BASE_CAPITALS = Object.freeze({
  dread: Object.freeze([19720, 19722, 19724, 19726]),   // Revelation, Naglfar, Moros, Phoenix
  carrier: Object.freeze([23757, 23915, 24483, 23911]), // Archon, Chimera, Nidhoggur, Thanatos
  fax: Object.freeze([37604, 37605, 37606, 37607]),     // Apostle, Minokawa, Lif, Ninazu
  super: Object.freeze([23919, 23917, 22852, 23913]),   // Aeon, Wyvern, Hel, Nyx
  titan: Object.freeze([11567, 3764, 23773, 671]),      // Avatar, Leviathan, Ragnarok, Erebus
});
const CAP_BOOSTER_CHARGE_CANDIDATES = Object.freeze([41489, 11289, 11287, 11285, 11283, 3554, 3552, 264, 263]);
const SPECIAL_CAPITAL_ITEM_NAME = /^(Imperial Navy|Federation Navy|Republic Fleet|Caldari Navy|Ammatar Navy|Khanid Navy|Syndicate|Thukker|Sisters|Sentient|Shadow Serpentis|Dread Guristas|True Sansha|Dark Blood|Arch Angel|Guristas|Serpentis|Sansha|Blood|Angel|Domination|Shadow|Mordu|CONCORD|Corpii|Centii|Pithi|Gisti|Coreli|Corelum|Centum|Pithum|Gistum|Corpum|Centus|Pith|Gist|Corpus)\b|\b[A-EX]-Type\b|'s Modified\b|'Guise'|Abyssal|Mutated/;
const FACTION_HULL_NAME = /\b(?:Navy|Fleet)\s+Issue\b|^Sarathiel$/i;
const fitCache = new Map();
let t1GroupIndexCache = { registry: null, byGroup: null };

function jitaPriceOf(typeID) {
  try {
    const eco = deps.economy();
    if (eco && typeof eco.getJitaReferencePrice === "function") {
      const price = Number(eco.getJitaReferencePrice(positive(typeID)));
      return Number.isFinite(price) && price > 0 ? price : 0;
    }
  } catch (_) { /* market db unavailable */ }
  return 0;
}

function itemMetaGroupOf(typeID) {
  const id = positive(typeID);
  try {
    const v = Number(deps.fitting().getTypeAttributeValue(id, "metaGroupID"));
    if (Number.isFinite(v) && v > 0) return v;
  } catch (_) { /* fallback */ }
  return Number((deps.registry().resolveItemByTypeID(id) || {}).metaGroupID) || 0;
}

function itemTechLevelOf(typeID) {
  const id = positive(typeID);
  try {
    const v = Number(deps.fitting().getTypeAttributeValue(id, "techLevel"));
    if (Number.isFinite(v) && v > 0) return v;
  } catch (_) { /* fallback */ }
  return 1;
}

function isPureT1Item(typeID) {
  const id = positive(typeID);
  if (!id) return false;
  const info = deps.registry().resolveItemByTypeID(id) || {};
  const name = String(info.name || "");
  if (!name || SPECIAL_CAPITAL_ITEM_NAME.test(name)) return false;
  const mg = itemMetaGroupOf(id);
  if (mg !== 0 && mg !== 1) return false;
  if (itemTechLevelOf(id) > 1) return false;
  if (/\s+II$/.test(name)) return false;
  return true;
}

function getT1GroupIndex() {
  const registry = deps.registry();
  if (t1GroupIndexCache.registry === registry && t1GroupIndexCache.byGroup) {
    return t1GroupIndexCache.byGroup;
  }
  const byGroup = new Map();
  try {
    const all = typeof registry.listItemTypes === "function" ? registry.listItemTypes() : [];
    for (const item of all || []) {
      if (!item || item.published === false) continue;
      const tid = positive(item.typeID);
      const gid = positive(item.groupID);
      if (!tid || !gid || !isPureT1Item(tid)) continue;
      if (!byGroup.has(gid)) byGroup.set(gid, []);
      byGroup.get(gid).push(item);
    }
  } catch (_) { /* minimal mock registry */ }
  t1GroupIndexCache = { registry, byGroup };
  return byGroup;
}

function stripSpecialItemPrefixes(rawName) {
  return String(rawName || "")
    .replace(/^[A-Z][\w-]*(?:\s+[\w-]+)*'s Modified\s+/, "")
    .replace(/^(Imperial Navy|Federation Navy|Republic Fleet|Caldari Navy|Ammatar Navy|Khanid Navy|Syndicate|Thukker|Sisters|Sentient|Shadow Serpentis|Dread Guristas|True Sansha|Dark Blood|Arch Angel|Guristas|Serpentis|Sansha|Blood|Angel|Domination|Shadow|Mordu's|CONCORD Modified|CONCORD|Corpii|Centii|Pithi|Gisti|Coreli|Corelum|Centum|Pithum|Gistum|Corpum|Centus|Pith|Gist|Corpus|Core)\s+/, "")
    .replace(/^[A-EX]-Type\s+/, "")
    .replace(/\s+'Guise'\s+/, " ")
    .replace(/\bAbyssal\s+/g, "")
    .replace(/\s+(I|II|III|IV)$/, "")
    .trim();
}

function toCapitalT1Type(typeID) {
  const originalID = positive(typeID);
  if (!originalID) return 0;
  let current = originalID;
  try {
    const catalog = deps.catalog();
    if (catalog && typeof catalog.plainTypeOf === "function") {
      const plain = positive(catalog.plainTypeOf(originalID));
      if (plain) current = plain;
    }
  } catch (_) { /* keep original */ }
  const registry = deps.registry();
  if (isPureT1Item(current)) {
    const curPrice = jitaPriceOf(current);
    if (curPrice > 0 || jitaPriceOf(originalID) <= 0) return current;
  }
  const item = registry.resolveItemByTypeID(current) || registry.resolveItemByTypeID(originalID) || {};
  const groupID = positive(item.groupID);
  const base = stripSpecialItemPrefixes(item.name || "");
  if (base && typeof registry.resolveItemByName === "function") {
    for (const candidateName of [`${base} I`, base]) {
      try {
        const hit = registry.resolveItemByName(candidateName, { exactOnly: true });
        const candID = hit && hit.success === true ? positive(hit.match && hit.match.typeID) : 0;
        if (!candID) continue;
        const candInfo = registry.resolveItemByTypeID(candID) || {};
        if (groupID && positive(candInfo.groupID) !== groupID) continue;
        if (isPureT1Item(candID)) return candID;
      } catch (_) { /* try next */ }
    }
  }
  if (groupID) {
    const groupCandidates = getT1GroupIndex().get(groupID) || [];
    if (groupCandidates.length) {
      const words = base ? base.split(/\s+/) : [];
      let best = null;
      for (const cand of groupCandidates) {
        const candID = positive(cand.typeID);
        const otherWords = String(cand.name || "").replace(/\s+I$/, "").split(/\s+/);
        let shared = 0;
        while (shared < words.length && shared < otherWords.length &&
          words[words.length - 1 - shared] === otherWords[otherWords.length - 1 - shared]) {
          shared += 1;
        }
        const hasJita = jitaPriceOf(candID) > 0 ? 1 : 0;
        const score = shared * 10 + (shared === otherWords.length && shared > 0 ? 5 : 0) - Math.abs(otherWords.length - shared) + hasJita * 2;
        if (shared > 0 && (!best || score > best.score)) best = { id: candID, score };
      }
      if (best) return best.id;
    }
  }
  return current;
}

function resolveNamedTypeID(name) {
  try {
    const hit = deps.registry().resolveItemByName(name, { exactOnly: true });
    return hit && hit.success ? positive(hit.match && hit.match.typeID) : 0;
  } catch (_) { return 0; }
}

function isAutoTargetingMissile(item) {
  if (!item) return false;
  const gid = positive(item.groupID);
  if (gid === 394 || gid === 395 || gid === 396) return true;
  return /\bAuto-Targeting\b|\bF\.O\.F\./i.test(String(item.name || ""));
}

function buildCapitalWeaponAmmo(hullTypeID, moduleTypeIDs) {
  const out = [];
  let fitting;
  try { fitting = deps.fitting(); } catch (_) { return out; }
  if (!fitting || typeof fitting.typeHasEffectName !== "function" || typeof fitting.isChargeCompatibleWithModule !== "function") {
    return out;
  }
  const weapons = [...new Set((moduleTypeIDs || []).filter((id) =>
    fitting.typeHasEffectName(id, "turretFitted") || fitting.typeHasEffectName(id, "launcherFitted"),
  ))];
  if (!weapons.length) return out;
  const registry = deps.registry();
  let allCharges = [];
  try {
    allCharges = (typeof registry.listItemTypes === "function" ? registry.listItemTypes() : [])
      .filter((t) => t && t.published !== false && Number(t.categoryID) === 8 && isPureT1Item(t.typeID));
  } catch (_) { allCharges = []; }
  if (!allCharges.length) return out;
  const hullCap = Number(fitting.getTypeAttributeValue(hullTypeID, "capacity")) || Number((registry.resolveItemByTypeID(hullTypeID) || {}).capacity) || 3_000;
  const budgetPerWeapon = Math.max(50, (hullCap * 0.25) / weapons.length);
  for (const weaponID of weapons) {
    let compat = allCharges.filter((c) => {
      try { return fitting.isChargeCompatibleWithModule(weaponID, positive(c.typeID)); } catch (_) { return false; }
    });
    if (!compat.length) continue;
    const nonFof = compat.filter((c) => !isAutoTargetingMissile(c));
    if (nonFof.length) compat = nonFof;
    compat.sort((a, b) => {
      const aJita = jitaPriceOf(a.typeID) > 0 ? 1 : 0;
      const bJita = jitaPriceOf(b.typeID) > 0 ? 1 : 0;
      if (aJita !== bJita) return bJita - aJita;
      return String(a.name || "").localeCompare(String(b.name || ""));
    });
    const pick = compat[0];
    const isCrystal = Number(pick.groupID) === 86;
    const vol = Math.max(0.01, Number(pick.volume) || 1);
    const qty = isCrystal ? Math.max(4, Math.min(16, Math.floor(budgetPerWeapon / vol))) : Math.max(20, Math.min(200, Math.floor(budgetPerWeapon / vol)));
    out.push({ typeID: positive(pick.typeID), quantity: qty, ammunition: true });
  }
  return out;
}

function buildCapitalBoosterCharges(hullTypeID, moduleTypeIDs) {
  const out = [];
  let fitting;
  try { fitting = deps.fitting(); } catch (_) { return out; }
  if (!fitting) return out;
  const registry = deps.registry();
  const boosterCounts = new Map();
  for (const rawID of moduleTypeIDs || []) {
    const modID = positive(rawID);
    if (!modID) continue;
    const gid = positive((registry.resolveItemByTypeID(modID) || {}).groupID);
    if (gid === 76 || gid === 1156) {
      boosterCounts.set(modID, (boosterCounts.get(modID) || 0) + 1);
    }
  }
  if (!boosterCounts.size) return out;
  const hullCap = Number(fitting.getTypeAttributeValue && fitting.getTypeAttributeValue(hullTypeID, "capacity")) ||
    Number((registry.resolveItemByTypeID(hullTypeID) || {}).capacity) || 3_000;
  const volBudgetPerBoosterType = Math.max(256, (hullCap * 0.15) / boosterCounts.size);
  const chargeTotals = new Map();
  for (const [modID, modCount] of boosterCounts) {
    let picked = null;
    for (const chargeID of CAP_BOOSTER_CHARGE_CANDIDATES) {
      let ok = false;
      let maxPerLoad = 0;
      try {
        if (typeof fitting.evaluateModuleChargeCompatibility === "function") {
          const res = fitting.evaluateModuleChargeCompatibility(modID, chargeID);
          ok = Boolean(res && (res.accepted === true || res.compatible === true));
          maxPerLoad = Math.max(0, Math.trunc(Number(res && res.maximumQuantity) || 0));
          if (ok && maxPerLoad < 1) ok = false;
        } else if (typeof fitting.isChargeCompatibleWithModule === "function") {
          ok = fitting.isChargeCompatibleWithModule(modID, chargeID) === true;
          if (ok) {
            const modCap = Number(fitting.getTypeAttributeValue && fitting.getTypeAttributeValue(modID, "capacity")) ||
              Number((registry.resolveItemByTypeID(modID) || {}).capacity) || 0;
            const chargeVol = Math.max(0.01, Number((registry.resolveItemByTypeID(chargeID) || {}).volume) || 0);
            if (modCap > 0 && chargeVol > 0) {
              maxPerLoad = Math.floor(modCap / chargeVol);
              if (maxPerLoad < 1) ok = false;
            } else {
              maxPerLoad = 1;
            }
          }
        }
      } catch (_) { ok = false; }
      if (ok && maxPerLoad >= 1) {
        const chargeVol = Math.max(1, Number((registry.resolveItemByTypeID(chargeID) || {}).volume) || 32);
        picked = { chargeID, maxPerLoad, chargeVol };
        break;
      }
    }
    if (!picked) continue;
    const perBooster = Math.min(20, Math.max(1, picked.maxPerLoad * 3));
    const maxByVol = Math.max(1, Math.floor(volBudgetPerBoosterType / picked.chargeVol));
    const qty = Math.max(1, Math.min(perBooster * modCount, maxByVol));
    chargeTotals.set(picked.chargeID, (chargeTotals.get(picked.chargeID) || 0) + qty);
  }
  for (const [typeID, quantity] of chargeTotals) {
    out.push({ typeID, quantity });
  }
  return out;
}

function capitalRung(kind) {
  if (fitCache.has(kind)) return fitCache.get(kind);
  const catalog = deps.catalog();
  const index = catalog._testing.index();
  const allowedHulls = EMPIRE_BASE_CAPITALS[kind] ? new Set(EMPIRE_BASE_CAPITALS[kind]) : null;
  let found = null;
  for (const group of KINDS[kind].groups) {
    for (const entry of (index.get(group) || [])) {
      const shipTypeID = positive(entry.shipTypeID);
      if (allowedHulls && !allowedHulls.has(shipTypeID)) continue;
      const hullInfo = deps.registry().resolveItemByTypeID(shipTypeID) || {};
      const hullRace = positive(hullInfo.raceID);
      if (!EMPIRE_RACES.has(hullRace)) continue;
      if (FACTION_HULL_NAME.test(String(hullInfo.name || ""))) continue;
      let plainHull = true;
      try { if (typeof catalog._testing.plainTech === "function") plainHull = catalog._testing.plainTech(shipTypeID) === true; } catch (_) { plainHull = true; }
      if (!plainHull) continue;
      const rung = catalog._testing.rungFor(entry.index, 5, "trade");
      if (!rung) continue;
      const names = (rung.moduleTypeIDs || []).map(typeName).join("|");
      const fighters = kind === "carrier" || kind === "super";
      if (!fighters && !KINDS[kind].module.test(names)) continue;
      if (fighters && !(rung.fighterTypeIDs || []).length) continue;
      found = rung;
      break;
    }
    if (found) break;
  }
  if (found) {
    let commandBurstsKept = 0;
    const keepModule = (tid) => {
      const gid = positive((deps.registry().resolveItemByTypeID(tid) || {}).groupID);
      if (gid === 1770) {
        if (commandBurstsKept >= 1) return false;
        commandBurstsKept += 1;
      }
      return true;
    };
    const normSlotPlan = Array.isArray(found.fitSlotPlan)
      ? found.fitSlotPlan
        .map((slot) => ({ ...slot, typeID: toCapitalT1Type(slot.typeID) }))
        .filter((slot) => keepModule(slot.typeID))
      : null;
    const normModuleTypeIDs = normSlotPlan
      ? normSlotPlan.map((slot) => slot.typeID)
      : (found.moduleTypeIDs || []).map(toCapitalT1Type).filter(keepModule);
    const normFighterTypeIDs = (found.fighterTypeIDs || []).map(toCapitalT1Type);
    const normDroneTypeIDs = (found.droneTypeIDs || []).map(toCapitalT1Type);
    const race = positive((deps.registry().resolveItemByTypeID(positive(found.hullTypeID)) || {}).raceID);
    const fuelName = FUEL_BY_RACE[race];
    const fuelType = fuelName ? resolveNamedTypeID(fuelName) : 0;
    const cleanCargo = [];
    const weaponAmmo = buildCapitalWeaponAmmo(positive(found.hullTypeID), normModuleTypeIDs);
    for (const ammo of weaponAmmo) cleanCargo.push(ammo);
    const boosterCharges = buildCapitalBoosterCharges(positive(found.hullTypeID), normModuleTypeIDs);
    for (const charge of boosterCharges) cleanCargo.push(charge);
    if (kind === "dread" || kind === "fax") {
      const strontType = resolveNamedTypeID("Strontium Clathrates");
      if (strontType) cleanCargo.push({ typeID: strontType, quantity: 1_000 });
    }
    if (kind === "titan") {
      const strontType = resolveNamedTypeID("Strontium Clathrates");
      if (strontType) cleanCargo.push({ typeID: strontType, quantity: 1_500 });
      const ozoneType = resolveNamedTypeID("Liquid Ozone");
      if (ozoneType) cleanCargo.push({ typeID: ozoneType, quantity: 1_000 });
    }
    // Keep jump fuel isotopes last so advanceCapital's fitCargoPlan.slice(-1)[0]
    // fuel lookup resolves the exact racial isotope typeID.
    if (fuelType) cleanCargo.push({ typeID: fuelType, quantity: kind === "titan" ? 100_000 : 6_000 });
    found = Object.freeze({
      ...found,
      capital: kind,
      maxSiteDifficulty: 5,
      tier: 5,
      moduleTypeIDs: Object.freeze(normModuleTypeIDs),
      ...(normSlotPlan ? { fitSlotPlan: Object.freeze(normSlotPlan) } : {}),
      fighterTypeIDs: Object.freeze(normFighterTypeIDs),
      droneTypeIDs: Object.freeze(normDroneTypeIDs),
      cargoTypeIDs: Object.freeze([]),
      fitCargoPlan: Object.freeze(cleanCargo),
      name: `${found.name.split(" (")[0]} (${kind}, corp capital)`,
    });
  }
  fitCache.set(kind, found);
  return found;
}

// ----------------------------------------------------------------- staging

const SUPER_CAPITAL_KINDS = new Set(["super", "titan"]);
const SUPER_CAPITAL_GROUPS = new Set([30, 659]);
const XL_STAGING_TYPES = new Set([35834, 40340]); // Keepstar, Palatine Keepstar
const LARGE_OR_XL_STAGING_TYPES = new Set([35833, 35834, 35827, 40340, 47512, 47513, 47514, 47515, 47516]); // Fortizar, Keepstar, Sotiyo, Faction Fortizars (incl. 'Prometheus' Fortizar, excl. Azbel one-way)

function capitalPartCounts(rung) {
  const counts = new Map();
  for (const typeID of [
    ...(rung.moduleTypeIDs || []),
    ...(rung.droneTypeIDs || []),
    ...(rung.fighterTypeIDs || []),
    ...(rung.cargoTypeIDs || []),
  ]) {
    const id = positive(typeID);
    if (id) counts.set(id, (counts.get(id) || 0) + 1);
  }
  for (const entry of rung.fitCargoPlan || []) {
    const id = positive(entry && entry.typeID);
    const qty = Math.max(0, Math.trunc(Number(entry && entry.quantity) || 0));
    if (id && qty > 0) counts.set(id, (counts.get(id) || 0) + qty);
  }
  return counts;
}

function allStructuresReadOnly() {
  try {
    const st = deps.structures();
    if (!st) return [];
    if (typeof st.peekStructures === "function") return st.peekStructures() || [];
    if (typeof st.listStructures === "function") return st.listStructures() || [];
  } catch (_) { /* unavailable */ }
  return [];
}

function isOwnedByCorpOrAlliance(structure, corporationID, allianceID) {
  const ownerCorp = positive(structure && (structure.ownerCorpID || structure.ownerID));
  if (!ownerCorp) return false;
  if (ownerCorp === corporationID) return true;
  if (!allianceID) return false;
  return positive(structure.allianceID) === allianceID || allianceOf(ownerCorp) === allianceID;
}

function isStructureOnlineDockable(structure) {
  if (!structure || structure.destroyedAt || structure.unanchoring || structure.dockable === false) return false;
  try {
    const st = deps.structures();
    if (st && typeof st.isDockingServiceOnline === "function") {
      return st.isDockingServiceOnline(structure) === true;
    }
  } catch (_) { /* fall through */ }
  return Number(structure.state) >= 100;
}

function canStructureDockCapital(structure, hullTypeID, kind) {
  if (!isStructureOnlineDockable(structure)) return false;
  const sysID = positive(structure.solarSystemID || structure.systemID);
  if (!sysID || securityOf(sysID) >= 0.45) return false;
  const shipID = positive(hullTypeID);
  const groupID = shipID ? positive((deps.registry().resolveItemByTypeID(shipID) || {}).groupID) : 0;
  const isSuper = SUPER_CAPITAL_KINDS.has(kind) || SUPER_CAPITAL_GROUPS.has(groupID);
  const stType = positive(structure.typeID);
  try {
    const st = deps.structures();
    if (st && shipID > 0) {
      if (typeof st.hasStructureOneWayUndockRestriction === "function") {
        if (st.hasStructureOneWayUndockRestriction(structure, shipID) === true) return false;
      } else if (stType === 35825 || stType === 35826 || (isSuper && stType === 35827)) {
        return false;
      }
      if (typeof st.canShipTypeDockAtStructure === "function") {
        const res = st.canShipTypeDockAtStructure(shipID, structure);
        if (typeof res === "boolean") return res;
        if (res && typeof res === "object") {
          if (res.success !== true) return false;
          if (res.data && res.data.oneWayUndock === true) return false;
          return true;
        }
      }
    }
  } catch (_) { /* fallback by structure typeID */ }
  if (isSuper) return XL_STAGING_TYPES.has(stType);
  if (stType === 35836) return groupID === 883;
  return LARGE_OR_XL_STAGING_TYPES.has(stType);
}

function findOwnedCapitalStructure(corporationID, hullTypeID, kind) {
  const id = positive(corporationID);
  const allianceID = allianceOf(id);
  const homeSys = homeSystem(id);
  const matches = allStructuresReadOnly()
    .filter((s) => isOwnedByCorpOrAlliance(s, id, allianceID) && canStructureDockCapital(s, hullTypeID, kind))
    .sort((a, b) => {
      const aHome = positive(a.solarSystemID) === homeSys ? 0 : 1;
      const bHome = positive(b.solarSystemID) === homeSys ? 0 : 1;
      const aOwn = positive(a.ownerCorpID || a.ownerID) === id ? 0 : 1;
      const bOwn = positive(b.ownerCorpID || b.ownerID) === id ? 0 : 1;
      return aHome - bHome || aOwn - bOwn || positive(a.structureID || a.itemID) - positive(b.structureID || b.itemID);
    });
  return matches.length ? positive(matches[0].structureID || matches[0].itemID) : 0;
}

function lowNullNeighbours(systemID) {
  const out = [];
  const world = deps.world();
  try {
    for (const gate of (world.getStargatesForSystem && world.getStargatesForSystem(systemID)) || []) {
      const dest = world.getStargateByID ? world.getStargateByID(gate.destinationID) : null;
      const next = positive(gate.destinationSolarSystemID) || positive(dest && dest.solarSystemID);
      if (next && next < 31_000_000 && securityOf(next) < 0.45) out.push(next);
    }
  } catch (_) { /* no gates */ }
  return out;
}

function firstLowNullNpcStationInSystem(systemID) {
  if (!systemID || securityOf(systemID) >= 0.45) return 0;
  try {
    const stations = deps.world().getStationsForSystem(systemID) || [];
    for (const station of stations) {
      const sid = positive(station && (station.stationID || station.itemID));
      if (sid) return sid;
    }
  } catch (_) { /* none */ }
  return 0;
}

function findCapitalStagingLocation(corporationID, hullTypeID, kind) {
  const id = positive(corporationID);
  if (!id) return 0;
  const isSuper = SUPER_CAPITAL_KINDS.has(kind) ||
    SUPER_CAPITAL_GROUPS.has(positive((deps.registry().resolveItemByTypeID(positive(hullTypeID)) || {}).groupID));
  const structureID = findOwnedCapitalStructure(id, hullTypeID, kind);
  if (structureID) return structureID;
  // Supercarriers & Titans may only dock at an owned/allied Keepstar.
  if (isSuper) return 0;
  const homeSys = homeSystem(id);
  if (!homeSys || securityOf(homeSys) >= 0.45) return 0;
  const visited = new Set([homeSys]);
  let frontier = [homeSys];
  for (let hop = 0; hop <= 24 && frontier.length; hop += 1) {
    for (const sysID of frontier) {
      const stationID = firstLowNullNpcStationInSystem(sysID);
      if (stationID) return stationID;
    }
    const next = [];
    for (const sysID of frontier) {
      for (const n of lowNullNeighbours(sysID)) {
        if (!visited.has(n)) {
          visited.add(n);
          next.push(n);
        }
      }
    }
    frontier = next;
  }
  try {
    const world = deps.world();
    const homeRec = world.getSolarSystemByID ? world.getSolarSystemByID(homeSys) : null;
    const regionID = positive(homeRec && homeRec.regionID);
    if (regionID && typeof world.getSolarSystems === "function") {
      for (const sys of world.getSolarSystems() || []) {
        const sid = positive(sys && sys.solarSystemID);
        if (!sid || sid >= 31_000_000 || positive(sys.regionID) !== regionID) continue;
        if (!(Number(sys.security) < 0.45)) continue;
        const stationID = firstLowNullNpcStationInSystem(sid);
        if (stationID) return stationID;
      }
    }
  } catch (_) { /* none */ }
  return 0;
}

// ----------------------------------------------------------------- buying

function corpBalance(corporationID) {
  try { return Number(deps.corpWallet().getCorporationWalletBalance(corporationID, 1000)) || 0; } catch (_) { return 0; }
}

function allianceOf(corporationID) {
  try { return positive((deps.corporations().getCorporationRecord(corporationID) || {}).allianceID); } catch (_) { return 0; }
}

// Hourly: corporations rich enough buy what they lack.
function buyCapitals(roster, now = Date.now()) {
  const data = load();
  if (now - Number(data.lastBuyAt || 0) < BUY_EVERY_MS) return 0;
  data.lastBuyAt = now;
  save();
  const corps = new Map();
  for (const bot of roster) {
    const id = positive(bot.corporationID);
    if (!id || !["security", "piracy"].includes(bot.specialty)) continue;
    if (!corps.has(id)) corps.set(id, []);
    corps.get(id).push(bot);
  }
  // The richest corporation of each alliance may buy titans.
  const richest = new Map();
  for (const id of corps.keys()) {
    const alliance = allianceOf(id);
    if (!alliance) continue;
    if (!richest.has(alliance) || corpBalance(id) > corpBalance(richest.get(alliance))) richest.set(alliance, id);
  }
  const titansByAlliance = new Map();
  for (const [corp, entry] of Object.entries(data.corps)) {
    const alliance = allianceOf(positive(corp));
    const titans = entry.capitals.filter((cap) => cap.kind === "titan" && !cap.lostAt).length;
    if (alliance) titansByAlliance.set(alliance, (titansByAlliance.get(alliance) || 0) + titans);
  }
  let bought = 0;
  rosterCache = { at: now, bots: roster };
  for (const [corporationID, pilots] of corps) {
    const entry = corpEntry(corporationID);
    const owned = new Map();
    for (const cap of entry.capitals.filter((row) => !row.lostAt)) owned.set(cap.kind, (owned.get(cap.kind) || 0) + 1);
    const size = members(corporationID);
    for (const kind of ["carrier", "fax", "dread", "super", "titan"]) {
      if (bought >= 2) continue;
      const most = kind === "titan" ? 1 : Math.floor(size / (NEEDS[kind].per || size || 1));
      if ((owned.get(kind) || 0) >= most) continue;
      if (!allowed(corporationID, kind).ok) continue;
      if (kind === "titan") {
        const alliance = allianceOf(corporationID);
        if (!alliance || richest.get(alliance) !== corporationID || (titansByAlliance.get(alliance) || 0) >= 2) continue;
      }
      const rung = capitalRung(kind);
      if (!rung) continue;
      if (SUPER_CAPITAL_KINDS.has(kind) && !findOwnedCapitalStructure(corporationID, rung.hullTypeID, kind)) continue;
      const price = Number(deps.gm().costOf(rung)) || 0;
      const balance = corpBalance(corporationID);
      if (!(price > 0) || balance * (1 - RESERVE) < price * 3) continue;
      const activeCapPilots = new Set(entry.capitals.filter((c) => !c.lostAt).map((c) => positive(c.pilotID)));
      const pilot = pilots.find((bot) => {
        try {
          const pid = positive(bot && bot.characterID);
          if (!pid || activeCapPilots.has(pid)) return false;
          if (bot.status === "paused" || bot.autonomyPaused === true) return false;
          if (isCapitalType(readCharacter(pid).shipTypeID)) return false;
          const ops = deps.operations();
          const busy = typeof ops.hasActiveOperation === "function" ? ops.hasActiveOperation(pid) : Boolean(ops.getOperation(pid));
          if (busy) return false;
          const canUse = typeof ops.canUseRung === "function"
            ? ops.canUseRung(bot, rung)
            : (ops._testing && typeof ops._testing.canUseRung === "function" ? ops._testing.canUseRung(bot, rung) : false);
          return Boolean(canUse);
        } catch (_) { return false; }
      });
      if (!pilot) continue;
      const transferAmount = Math.ceil(price * 1.1);
      const corpWallet = deps.corpWallet();
      const charWallet = deps.wallet();
      if (typeof corpWallet.adjustCorporationWalletDivisionBalanceAsync === "function" && typeof charWallet.adjustCharacterBalanceAsync === "function") {
        const keyBase = `playerbots.capital:${corporationID}:${positive(pilot.characterID)}:${kind}:${now}`;
        void (async () => {
          const taken = await corpWallet.adjustCorporationWalletDivisionBalanceAsync(corporationID, 1000, -transferAmount, { description: `Capital for ${pilot.characterName}`.slice(0, 100) }, { source: "playerbot-capital", idempotencyKey: `${keyBase}:debit` });
          if (!taken || taken.success === false) return;
          const credited = await charWallet.adjustCharacterBalanceAsync(pilot.characterID, transferAmount, { description: "Corporation capital purchase" }, { source: "playerbot-capital", idempotencyKey: `${keyBase}:credit` });
          if (!credited || credited.success === false) {
            await corpWallet.adjustCorporationWalletDivisionBalanceAsync(corporationID, 1000, transferAmount, { description: "Capital purchase refunded" }, { source: "playerbot-capital", idempotencyKey: `${keyBase}:refund-corp` }).catch(() => {});
            return;
          }
          const started = deps.operations().startCapitalPurchase(pilot.characterName, rung);
          if (!started || !started.success) {
            await charWallet.adjustCharacterBalanceAsync(pilot.characterID, -transferAmount, { description: "Capital purchase cancelled" }, { source: "playerbot-capital", idempotencyKey: `${keyBase}:clawback` }).catch(() => {});
            await corpWallet.adjustCorporationWalletDivisionBalanceAsync(corporationID, 1000, transferAmount, { description: "Capital purchase refunded" }, { source: "playerbot-capital", idempotencyKey: `${keyBase}:refund-fail` }).catch(() => {});
            return;
          }
          entry.capitals.push({ pilotID: positive(pilot.characterID), kind, hullTypeID: positive(rung.hullTypeID), at: now });
          flownCache.delete(positive(corporationID));
          try { deps.catalog().remember(pilot, "security", rung); } catch (_) { /* recognised later */ }
          save();
        })().catch(() => {});
        owned.set(kind, (owned.get(kind) || 0) + 1);
        if (kind === "titan") {
          const alliance = allianceOf(corporationID);
          if (alliance) titansByAlliance.set(alliance, (titansByAlliance.get(alliance) || 0) + 1);
        }
        bought += 1;
        continue;
      }
      // The corporation pays the pilot for the ship; the pilot buys it.
      try {
        const taken = corpWallet.adjustCorporationWalletDivisionBalance(corporationID, 1000, -transferAmount, { description: `Capital for ${pilot.characterName}`.slice(0, 100) });
        if (!taken || taken.success === false) continue;
        const credited = charWallet.adjustCharacterBalance(pilot.characterID, transferAmount, { description: "Corporation capital purchase" });
        if (credited && credited.success === false) {
          try { corpWallet.adjustCorporationWalletDivisionBalance(corporationID, 1000, transferAmount, { description: "Capital purchase refunded" }); } catch (_) {}
          continue;
        }
      } catch (_) { continue; }
      const started = deps.operations().startCapitalPurchase(pilot.characterName, rung);
      if (!started || !started.success) {
        try { charWallet.adjustCharacterBalance(pilot.characterID, -transferAmount, { description: "Capital purchase cancelled" }); } catch (_) {}
        try { corpWallet.adjustCorporationWalletDivisionBalance(corporationID, 1000, transferAmount, { description: "Capital purchase refunded" }); } catch (_) {}
        continue;
      }
      entry.capitals.push({ pilotID: positive(pilot.characterID), kind, hullTypeID: positive(rung.hullTypeID), at: now });
      flownCache.delete(positive(corporationID));
      owned.set(kind, (owned.get(kind) || 0) + 1);
      if (kind === "titan") {
        const alliance = allianceOf(corporationID);
        if (alliance) titansByAlliance.set(alliance, (titansByAlliance.get(alliance) || 0) + 1);
      }
      try { deps.catalog().remember(pilot, "security", rung); } catch (_) { /* recognised later */ }
      save();
      bought += 1;
      try { require("../../utils/logger").info(`[PlayerBots] Corporation ${corporationID} bought a ${kind} (${rung.name}) for ${pilot.characterName}.`); } catch (_) { /* log */ }
    }
  }
  return bought;
}

// A capital died: the corporation turns cautious until it is replaced.
function noteLoss(victimCharacterID, shipTypeID) {
  if (!isCapitalType(shipTypeID)) return false;
  const data = load();
  for (const entry of Object.values(data.corps)) {
    const cap = entry.capitals.find((row) => row.pilotID === positive(victimCharacterID) && !row.lostAt);
    if (!cap) continue;
    cap.lostAt = Date.now();
    entry.cautiousUntil = Date.now() + CAUTIOUS_MS;
    save();
    return true;
  }
  return false;
}

function cautious(corporationID) {
  return Number(corpEntry(positive(corporationID)).cautiousUntil || 0) > Date.now();
}

// ---------------------------------------------------------------- commits

// A corp sends its capitals to a fight (home defense, structures, gangs).
function commit(corporationID, systemID, purpose, strength = {}) {
  corporationID = positive(corporationID);
  const brainCall = (() => { try { return deps.bridge().capitalCommit(corporationID); } catch (_) { return null; } })();
  if (brainCall === false) return false;
  // Capitals defend home and structures; a gang fight counts only at home.
  if (purpose === "gang" && positive(systemID) !== homeSystem(corporationID)) return false;
  if (cautious(corporationID) && brainCall !== true && !(Number(strength.ours) > Number(strength.theirs) * 1.5)) return false;
  const entry = corpEntry(corporationID);
  const ready = entry.capitals.filter((cap) => !cap.lostAt);
  if (!ready.length) return false;
  const targetSystemID = positive(systemID);
  const ops = deps.operations();
  const existing = commits.get(corporationID);
  if (existing && existing.until > Date.now() && existing.systemID === targetSystemID) {
    const needCyno = ready.some((cap) => {
      const rec = readCharacter(cap.pilotID);
      if (positive(rec.shipTypeID) !== cap.hullTypeID) return false;
      const curSys = positive(rec.solarSystemID);
      return curSys !== targetSystemID;
    });
    if (needCyno) requestCyno(corporationID, targetSystemID);
    return true;
  }
  const distBySys = new Map();
  const distanceOfSys = (curSys) => {
    if (!curSys || !targetSystemID) return Infinity;
    if (curSys === targetSystemID) return 0;
    if (distBySys.has(curSys)) return distBySys.get(curSys);
    const d = jumpsBetween(curSys, targetSystemID, 32);
    distBySys.set(curSys, d);
    return d;
  };
  const rankedReady = ready
    .map((cap) => ({
      cap,
      dist: distanceOfSys(positive(readCharacter(cap.pilotID).solarSystemID)),
      pilotID: positive(cap.pilotID),
    }))
    .sort((a, b) => a.dist - b.dist || a.pilotID - b.pilotID)
    .map((entry) => entry.cap);
  commits.set(corporationID, { systemID: targetSystemID, purpose, until: Date.now() + 30 * 60_000 });
  let sent = 0;
  let anyOutsideSystem = false;
  for (const cap of rankedReady) {
    const bot = deps.bots().getBotByCharacterID(cap.pilotID);
    if (!bot) continue;
    const record = readCharacter(cap.pilotID);
    if (positive(record.shipTypeID) !== cap.hullTypeID) continue;
    const job = typeof ops.peekOperation === "function" ? ops.peekOperation(cap.pilotID) : ops.getOperation(cap.pilotID);
    if (job && job.kind === "capital" && ["active", "holding"].includes(job.status)) {
      if (positive(record.solarSystemID) !== targetSystemID) anyOutsideSystem = true;
      continue;
    }
    try {
      if (job && ["active", "holding"].includes(job.status)) {
        if (typeof ops.preemptOperationForQrf === "function") {
          ops.preemptOperationForQrf(bot.characterID, "capital QRF commitment");
        } else if (typeof ops.stopOperation === "function") {
          ops.stopOperation(bot.characterName);
        }
      }
    } catch (_) { /* idle */ }
    const started = ops.startCapital(bot.characterName, targetSystemID, purpose, cap.kind);
    if (started && started.success) {
      sent += 1;
      if (positive(record.solarSystemID) !== targetSystemID) anyOutsideSystem = true;
    }
  }
  if (anyOutsideSystem) requestCyno(corporationID, targetSystemID);
  return sent > 0;
}

const FORCE_RECON_CYNO_HULLS = Object.freeze(["Arazu", "Rapier", "Falcon", "Pilgrim"]);
const CYNO_GENERATOR_TYPE_ID = 21096;        // Cynosural Field Generator I
const COVERT_CYNO_GENERATOR_TYPE_ID = 28646; // Covert Cynosural Field Generator I

function jumpsBetween(fromSystemID, toSystemID, limit = 16) {
  const from = positive(fromSystemID);
  const to = positive(toSystemID);
  if (!from || !to) return Infinity;
  if (from === to) return 0;
  try {
    const qt = require("./playerBotQuietTravelRuntime");
    const neighbours = qt && qt._testing && typeof qt._testing.neighbours === "function" ? qt._testing.neighbours : null;
    if (!neighbours) return Infinity;
    let frontier = [from];
    const seen = new Set(frontier);
    for (let hop = 1; hop <= limit && frontier.length; hop += 1) {
      const next = [];
      for (const id of frontier) {
        for (const other of neighbours(id) || []) {
          const oid = positive(other);
          if (oid === to) return hop;
          if (oid && !seen.has(oid)) { seen.add(oid); next.push(oid); }
        }
      }
      frontier = next;
    }
  } catch (_) { /* optional quietTravel graph */ }
  return Infinity;
}

const CYNO_NEGATIVE_COOLDOWN_MS = 60_000;
const cynoNegativeCooldown = new Map(); // `${corporationID}:${targetSys}:${covert ? 1 : 0}` -> untilMs

// A corp cyno pilot (any security or piracy pilot with a matching cyno fit)
// lights in the target system. Pass { covert: true } for Black Ops Covert
// Jump Portal bridges (which require Covert Cynosural Field Generator I).
function requestCyno(corporationID, systemID, options = {}) {
  const covert = Boolean(options && options.covert === true);
  const targetSys = positive(systemID);
  const now = Date.now();
  const current = cynos.get(corporationID);
  if (current && current.systemID === targetSys && Boolean(current.covert) === covert &&
      now - Number(current.litAt || 0) < CYNO_STAY_MS) {
    return true;
  }
  const negKey = `${corporationID}:${targetSys}:${covert ? 1 : 0}`;
  if (Number(cynoNegativeCooldown.get(negKey) || 0) > now) {
    return false;
  }
  const roster = (() => { const runtime = deps.bots(); return typeof runtime.getPlanningRoster === "function" ? runtime.getPlanningRoster() : runtime.listBots(); })();
  const ops = deps.operations();
  const isBusyOp = (charID) => {
    if (typeof ops.hasActiveOperation === "function") return ops.hasActiveOperation(charID) === true;
    const op = typeof ops.peekOperation === "function" ? ops.peekOperation(charID) : ops.getOperation(charID);
    return Boolean(op && ["active", "holding"].includes(op.status));
  };
  const isPreemptibleForCyno = (charID) => {
    const op = typeof ops.peekOperation === "function" ? ops.peekOperation(charID) : ops.getOperation(charID);
    if (!op || !["active", "holding"].includes(op.status) || op.pending) return false;
    if (op.kind === "combat" && !positive(op.defensiveTargetID)) return true;
    if (op.kind === "fleet-duty" || op.kind === "relocate") return true;
    if (op.kind === "upgrade" && !op.resumeCombat && !op.capital && op.stage !== "delivering") return true;
    return false;
  };
  const cynoCandidates = roster.filter((bot) => positive(bot.corporationID) === corporationID &&
    ["security", "piracy"].includes(bot.specialty) && bot.status !== "paused" && bot.autonomyPaused !== true &&
    hasCynoFit(bot, { covert }));
  const distBySys = new Map();
  const jumpsToTarget = (sysID) => {
    const s = positive(sysID);
    if (!s || !targetSys) return Infinity;
    if (s === targetSys) return 0;
    if (distBySys.has(s)) return distBySys.get(s);
    const d = jumpsBetween(s, targetSys, 16);
    distBySys.set(s, d);
    return d;
  };
  const rankCandidates = (list) => list
    .map((bot) => {
      const rec = readCharacter(bot.characterID);
      const isRecon = positive((deps.registry().resolveItemByTypeID(positive(rec.shipTypeID)) || {}).groupID) === 833 ? 1 : 0;
      const dist = jumpsToTarget(rec.solarSystemID);
      return { bot, isRecon, dist, id: positive(bot.characterID) };
    })
    .sort((a, b) => (b.isRecon - a.isRecon) || (a.dist - b.dist) || (a.id - b.id))
    .map((entry) => entry.bot);
  const idleCyno = rankCandidates(cynoCandidates.filter((bot) => !isBusyOp(bot.characterID)));
  let pilot = idleCyno[0] || null;
  if (!pilot && typeof ops.preemptOperationForQrf === "function") {
    const preemptible = rankCandidates(cynoCandidates.filter((bot) => isPreemptibleForCyno(bot.characterID)));
    for (const candidate of preemptible) {
      try {
        const res = ops.preemptOperationForQrf(candidate.characterID, `cyno dispatch to ${targetSys}`);
        if (res && res.preempted) { pilot = candidate; break; }
      } catch (_) { /* try next */ }
    }
  }
  if (!pilot) {
    cynoNegativeCooldown.set(negKey, now + CYNO_NEGATIVE_COOLDOWN_MS);
    if (cynoNegativeCooldown.size > 1024) {
      cynoNegativeCooldown.delete(cynoNegativeCooldown.keys().next().value);
    }
    // No matching cyno pilot yet: the corporation outfits an eligible pilot for next time.
    const rung = cynoRung({ covert });
    if (rung) {
      const idleCombat = roster.filter((bot) => positive(bot.corporationID) === corporationID && ["security", "piracy"].includes(bot.specialty) &&
        bot.status !== "paused" && bot.autonomyPaused !== true && !isBusyOp(bot.characterID));
      const canUse = typeof ops.canUseRung === "function"
        ? (bot) => { try { return ops.canUseRung(bot, rung) === true; } catch (_) { return false; } }
        : ops._testing && typeof ops._testing.canUseRung === "function"
          ? (bot) => { try { return ops._testing.canUseRung(bot, rung) === true; } catch (_) { return false; } }
          : null;
      const candidate = (canUse ? idleCombat.find(canUse) : null) || idleCombat[0] || null;
      if (candidate) {
        try { ops.startShipUpgrade(candidate.characterName, "security", { rung: { ...rung, minBalance: 2_000_000 }, autonomous: true }); } catch (_) { /* next commit */ }
      }
    }
    return false;
  }
  cynoNegativeCooldown.delete(negKey);
  const started = ops.startCyno(pilot.characterName, targetSys);
  if (started && started.success) cynos.set(corporationID, { pilotID: positive(pilot.characterID), systemID: targetSys, litAt: 0, covert });
  return Boolean(started && started.success);
}

let cynoFit = null;
let covertCynoFit = null;
function cynoRung(options = {}) {
  const covert = Boolean(options && options.covert === true);
  if (covert ? covertCynoFit : cynoFit) return covert ? covertCynoFit : cynoFit;
  const id = (name) => { try { const hit = deps.registry().resolveItemByName(name, { exactOnly: true }); return hit && hit.success ? positive(hit.match.typeID) : 0; } catch (_) { return 0; } };
  // Force Recon ships (group 833: Arazu, Rapier, Falcon, Pilgrim) fit both
  // Cynosural Field Generator I (21096, usable by all combat capitals, Titan
  // portals, Black Ops, JFs & Rorquals) and Covert Cynosural Field Generator I
  // (28646, required by Black Ops Covert Jump Portal Generator I), with an
  // -80% cyno ozone consumption bonus so 1,000 Liquid Ozone fuels 4+ cynos.
  let hull = 0;
  let hullName = "";
  for (const candidateName of FORCE_RECON_CYNO_HULLS) {
    const foundID = id(candidateName);
    if (foundID) { hull = foundID; hullName = candidateName; break; }
  }
  const generatorName = covert ? "Covert Cynosural Field Generator I" : "Cynosural Field Generator I";
  const generator = id(generatorName) || (covert ? COVERT_CYNO_GENERATOR_TYPE_ID : CYNO_GENERATOR_TYPE_ID);
  const ozone = id("Liquid Ozone");
  if (!hull || !generator) return null;
  const cargohold = id("Expanded Cargohold I");
  const rig = id("Medium Cargohold Optimization I");
  const fitSlotPlan = [
    [cargohold, 11, "low"],
    [cargohold, 12, "low"],
    [id("Damage Control I"), 13, "low"],
    [id("10MN Afterburner I"), 19, "med"],
    [id("Medium Shield Extender I"), 20, "med"],
    [id("Multispectrum Shield Hardener I"), 21, "med"],
    [generator, 27, "high"],
    [rig, 92, "rig"], [rig, 93, "rig"],
  ].filter(([typeID]) => typeID > 0).map(([typeID, flagID, family]) => ({ typeID, flagID, family }));
  const built = Object.freeze({
    name: `${hullName} (${covert ? "covert cyno" : "cyno"})`,
    hullTypeID: hull,
    moduleTypeIDs: fitSlotPlan.map((slot) => slot.typeID),
    droneTypeIDs: [],
    cargoTypeIDs: [],
    fitSlotPlan,
    fitCargoPlan: ozone ? [{ typeID: ozone, quantity: 1_000 }] : [],
    maxSiteDifficulty: 1,
    ...(covert ? { covertCyno: true } : {}),
  });
  if (covert) covertCynoFit = built;
  else cynoFit = built;
  return built;
}

function hasCynoFit(bot, options = {}) {
  const covert = Boolean(options && options.covert === true);
  const shipID = positive(readCharacter(bot.characterID).shipID);
  if (!shipID) return false;
  try {
    return (deps.fitting().getFittedModuleItems(positive(bot.characterID), shipID) || []).some((item) => {
      const tid = positive(item && item.typeID);
      const name = typeName(tid);
      if (covert) {
        return tid === COVERT_CYNO_GENERATOR_TYPE_ID || /^Covert Cynosural Field Generator/i.test(name);
      }
      return tid === CYNO_GENERATOR_TYPE_ID || /^Cynosural Field Generator/i.test(name);
    });
  } catch (_) { return false; }
}

// ------------------------------------------------------------- in a fight

function activateByName(bot, attached, pattern, targetID = null) {
  const modules = deps.fitting().getFittedModuleItems(positive(bot.characterID), positive(attached.entity.itemID)) || [];
  const item = modules.find((entry) => pattern.test(typeName(entry.typeID)));
  if (!item) return false;
  const active = attached.entity.activeModuleEffects instanceof Map ? attached.entity.activeModuleEffects : new Map();
  if (active.get(Number(item.itemID))) return true;
  try {
    const record = require("../../space/runtime/moduleActivationEffectRecord").resolveDefaultActivationEffect(positive(item.typeID));
    new (require("../dogma/dogmaService"))().Handle_Activate([Number(item.itemID), String(record && record.name || ""), targetID, null], attached.session);
    return true;
  } catch (_) { return false; }
}

function deactivateByName(bot, attached, pattern) {
  const modules = deps.fitting().getFittedModuleItems(positive(bot.characterID), positive(attached.entity.itemID)) || [];
  const item = modules.find((entry) => pattern.test(typeName(entry.typeID)));
  const active = attached.entity.activeModuleEffects instanceof Map ? attached.entity.activeModuleEffects : new Map();
  const effect = item && active.get(Number(item.itemID));
  if (!effect) return false;
  try { new (require("../dogma/dogmaService"))().Handle_Deactivate([Number(item.itemID), effect.effectName], attached.session); return true; } catch (_) { return false; }
}

function shipsOnGrid(attached) {
  const out = [];
  for (const ship of attached.scene.dynamicEntities ? attached.scene.dynamicEntities.values() : []) {
    if (ship && String(ship.kind || "").toLowerCase() === "ship" && ship.session) out.push(ship);
  }
  return out;
}

function tankOf(entity) {
  const state = entity && entity.conditionState || {};
  return Math.min(Number(state.shieldCharge ?? 1), 1 - Number(state.armorDamage || 0));
}

// One capital fight step for the kind; returns the target it fought.
function fight(bot, attached, kind, gangIsLosing = false) {
  const corporationID = positive(bot.corporationID);
  const ships = shipsOnGrid(attached);
  const friendly = ships.filter((ship) => positive(ship.session.corporationID || ship.session.corpid) === corporationID);
  const hostile = ships.filter((ship) => {
    const corp = positive(ship.session.corporationID || ship.session.corpid);
    if (!corp || corp === corporationID) return false;
    try { return require("./playerBotGrievanceRuntime").isHostileCorporation(corporationID, corp) || require("./playerBotGrievanceRuntime").atWar(corporationID, corp); } catch (_) { return false; }
  });
  const hostileCapitals = hostile.filter((ship) => isCapitalType(ship.typeID));
  const gang = (() => { try { return require("./playerBotGangRuntime").gangOf(bot.characterID); } catch (_) { return null; } })();
  let target = positive(gang && gang.primaryID) || positive((hostileCapitals[0] || hostile[0] || {}).itemID);
  if (kind === "titan") {
    // Doomsday only at a hostile capital.
    if (hostileCapitals.length) {
      target = positive(hostileCapitals[0].itemID);
      activateByName(bot, attached, KINDS.titan.module, target);
    }
  } else if (kind === "dread") {
    const structureTarget = (() => { const entity = target && attached.scene.getEntityByID(target); return Boolean(entity && /structure/i.test(String(entity.kind || ""))); })();
    const safe = !hostileCapitals.some((ship) => positive(ship.itemID) !== target) && hostile.length <= Math.max(1, friendly.length - 1) && !gangIsLosing;
    if ((structureTarget || hostileCapitals.some((ship) => positive(ship.itemID) === target)) && safe) activateByName(bot, attached, KINDS.dread.module);
    else deactivateByName(bot, attached, KINDS.dread.module);
  } else if (kind === "fax") {
    const hurt = friendly.filter((ship) => tankOf(ship) < 0.5 && positive(ship.itemID) !== positive(attached.entity.itemID));
    const ownTank = tankOf(attached.entity);
    if (hurt.length >= 2 && ownTank > 0.3 && hostile.length) activateByName(bot, attached, KINDS.fax.module);
    else if (!hostile.length || ownTank <= 0.3) deactivateByName(bot, attached, KINDS.fax.module);
    // Repair the most valuable hurt ship (the step's logistics routine picks among them).
  } else if (kind === "carrier" || kind === "super") {
    try { deps.fleet()._combatKit.useFighters(bot, attached, target); } catch (_) { /* no fighters */ }
    try { recallHurtFighters(attached); } catch (_) { /* fighters fly on */ }
  }
  if (target) deps.step().step(bot, target);
  return target;
}

// Carriers and supercarriers with nothing to do rat anomalies around home
// (the combat job keeps capitals out of high security space).
let lastRatAt = 0;
function ratCapitals(now = Date.now()) {
  if (now - lastRatAt < RAT_EVERY_MS) return 0;
  lastRatAt = now;
  let started = 0;
  for (const [corp, entry] of Object.entries(load().corps)) {
    const corporationID = positive(corp);
    const commitment = commits.get(corporationID);
    if (commitment && commitment.until > now) continue;
    if (homeSecurity(corporationID) >= 0.45) continue;
    for (const cap of entry.capitals) {
      if (cap.lostAt || !["carrier", "super"].includes(cap.kind)) continue;
      const bot = deps.bots().getBotByCharacterID(cap.pilotID);
      if (!bot || positive(readCharacter(cap.pilotID).shipTypeID) !== positive(cap.hullTypeID)) continue;
      try {
        const ops = deps.operations();
        const busy = typeof ops.hasActiveOperation === "function" ? ops.hasActiveOperation(cap.pilotID) : Boolean(ops.getOperation(cap.pilotID));
        if (busy) continue;
        const result = ops.startCombat(bot.characterName, "security");
        if (result && result.success) started += 1;
      } catch (_) { /* next round */ }
    }
  }
  return started;
}

function recallHurtFighters(attached) {
  const fighterRuntime = require("../fighter/fighterRuntime");
  const hurt = [];
  for (const entity of attached.scene.dynamicEntities ? attached.scene.dynamicEntities.values() : []) {
    if (!entity || positive(entity.controllerID || entity.ownerShipID) !== positive(attached.entity.itemID)) continue;
    if (!/fighter/i.test(String(entity.kind || ""))) continue;
    const state = entity.conditionState || {};
    const health = 1 - Number(state.damage || state.structureDamage || 0);
    if (health < 0.3) hurt.push(positive(entity.itemID));
  }
  if (hurt.length) fighterRuntime.recallFightersToTubes(attached.session, hurt);
}

// ------------------------------------------------------- the operations

// Capital: get to the system (jump to the corp cyno, gates otherwise), then
// fight by the rules above until the commit ends.
async function advanceCapital(operation, bot, kit) {
  const corporationID = positive(bot.corporationID);
  const commitment = commits.get(corporationID);
  if (!commitment || commitment.until < Date.now()) return kit.finish(operation, "The capital commit is over.");
  const goal = positive(operation.targetSystemID);
  // Capitals never go into high security space.
  const security = Number(require("../../space/worldData").getSolarSystemByID(goal)?.security ?? 0);
  if (security >= 0.45) return kit.finish(operation, "Capitals do not enter high security space.");
  const here = positive(readCharacter(bot.characterID).solarSystemID);
  const state = deps.space().getSpaceState(bot);
  if (here !== goal) {
    const cyno = cynos.get(corporationID);
    if (cyno && cyno.systemID === goal && cyno.litAt && state.inSpace) {
      try {
        const session = deps.space().getActorSession(bot);
        const cynoBot = deps.bots().getBotByCharacterID(cyno.pilotID);
        if (cynoBot) ensureFleet(cynoBot, bot.characterID);
        else ensureFleet(bot, cyno.pilotID);
        getBeyonce().Handle_CmdJumpToFleetModuleBeacon([cyno.pilotID, 0, goal], session);
        kit.record(operation, `Jumped to the cyno in ${goal}.`);
        try {
          const fuel = (operation.fuelTypeID ||= positive((capitalRung(String(operation.capitalKind)) || { fitCargoPlan: [] }).fitCargoPlan.slice(-1)[0]?.typeID));
          if (fuel) require("./playerBotWarEconomyRuntime").recordFuel(positive(bot.characterID), fuel, 3_000);
        } catch (_) { /* tracking */ }
        return { delayMs: 15_000 };
      } catch (error) {
        kit.record(operation, `Jump refused (${String(error && error.message || error).slice(0, 80)}); taking the gates.`);
      }
    } else if (!state.inSpace && cyno && cyno.systemID === goal) {
      const undocked = deps.space().undock(bot, { allowOverCapacityDeparture: true });
      return { delayMs: undocked.success ? 10_000 : 20_000 };
    } else if (cyno && cyno.systemID === goal && !cyno.litAt && Date.now() - Date.parse(operation.createdAt || Date.now()) < 5 * 60_000) {
      return { delayMs: 15_000 }; // wait a few minutes for the cyno
    }
    const step = kit.travelToSystem(operation, bot, goal);
    if (step) return step;
  }
  if (!state.inSpace) {
    const undocked = deps.space().undock(bot, { allowOverCapacityDeparture: true });
    return { delayMs: undocked.success ? 5_000 : 15_000 };
  }
  const attached = deps.space().getActorSpace(bot);
  if (!attached || !attached.entity) return { delayMs: 5_000 };
  const gang = (() => { try { return require("./playerBotGangRuntime").gangOf(bot.characterID); } catch (_) { return null; } })();
  fight(bot, attached, String(operation.capitalKind || kindOfHull(attached.entity.typeID) || ""), Boolean(gang && gang.retreating));
  return { delayMs: 3_000 };
}

let cachedBeyonce = null;
function getBeyonce() {
  return (cachedBeyonce ||= new (require("../ship/beyonceService"))());
}

function ensureFleet(bot, otherID) {
  const fleets = deps.fleetRuntime();
  const session = deps.space().getActorSession(bot);
  const mine = fleets.getFleetForCharacter(positive(bot.characterID));
  const other = positive(otherID);
  if (mine && (!other || other === positive(bot.characterID) || (mine.members && mine.members.has(other)))) return mine.fleetID;
  try {
    let fleetID = positive(mine && mine.fleetID);
    if (!fleetID) {
      const created = fleets.createFleetRecord(session);
      fleets.initFleet(session, created.fleetID, { shipTypeID: positive(session.shipTypeID) || null });
      fleetID = positive(created.fleetID);
      const fleet = fleets.getFleetByID(fleetID);
      if (fleet) fleet.playerBotOwned = true;
    }
    if (other && other !== positive(bot.characterID)) {
      fleets.inviteCharacter(session, fleetID, other, null, null, null, { autoAccept: true });
    }
    return fleetID;
  } catch (_) { /* jump falls back to gates */ }
  return 0;
}

// Cyno: fly to the system, undock, light, hold until the capitals land.
async function advanceCyno(operation, bot, kit) {
  const corporationID = positive(bot.corporationID);
  const goal = positive(operation.targetSystemID);
  const here = positive(readCharacter(bot.characterID).solarSystemID);
  if (here !== goal) {
    const step = kit.travelToSystem(operation, bot, goal);
    if (step) return step;
  }
  const state = deps.space().getSpaceState(bot);
  if (!state.inSpace) {
    const undocked = deps.space().undock(bot, { allowOverCapacityDeparture: true });
    return { delayMs: undocked.success ? 8_000 : 15_000 };
  }
  const attached = deps.space().getActorSpace(bot);
  if (!attached || !attached.entity) return { delayMs: 5_000 };
  // Cyno pilot must be in a fleet before lighting so cynosuralField registers a fleet beacon.
  ensureFleet(bot, bot.characterID);
  const existingCyno = cynos.get(corporationID);
  const wantCovert = Boolean(operation.covertCyno === true || (existingCyno && existingCyno.covert === true && positive(existingCyno.pilotID) === positive(bot.characterID)));
  const cynoPattern = wantCovert ? /^Covert Cynosural Field Generator/i : /^Cynosural Field Generator/i;
  if (activateByName(bot, attached, cynoPattern)) {
    const cyno = existingCyno || { pilotID: positive(bot.characterID), systemID: goal, covert: wantCovert };
    if (!cyno.litAt) {
      cyno.litAt = Date.now();
      cynos.set(corporationID, cyno);
      kit.record(operation, `Cyno lit in ${goal}.`);
      // A lit cyno is seen (Luna, 2026-12-06: cyno sightings tell players
      // where capitals and jump freighters are going).
      try { require("./playerBotConvoyRuntime").cynoSighted(corporationID, goal); } catch (_) { /* news is optional */ }
    }
  }
  const lit = cynos.get(corporationID);
  if (lit && lit.litAt && Date.now() - lit.litAt > CYNO_STAY_MS) {
    cynos.delete(corporationID);
    return kit.finish(operation, "The cyno is done.");
  }
  const createdAtMs = Date.parse(operation.createdAt || "") || Date.now();
  if ((!lit || !lit.litAt) && Date.now() - createdAtMs > 5 * 60_000) {
    cynos.delete(corporationID);
    return kit.finish(operation, "Cyno failed to light within 5 minutes.");
  }
  return { delayMs: 5_000 };
}

// Titan bridge: the titan opens a bridge to the corp cyno for its gang.
function bridgeGang(corporationID, gang) {
  const entry = corpEntry(positive(corporationID));
  const titan = entry.capitals.find((cap) => cap.kind === "titan" && !cap.lostAt);
  const cyno = cynos.get(positive(corporationID));
  if (!titan || !cyno || !cyno.litAt || !gang) return false;
  const bot = deps.bots().getBotByCharacterID(titan.pilotID);
  if (!bot) return false;
  try {
    const cynoBot = deps.bots().getBotByCharacterID(cyno.pilotID);
    if (cynoBot) {
      ensureFleet(cynoBot, bot.characterID);
      for (const member of gang.members) ensureFleet(cynoBot, member.id);
    } else {
      for (const member of gang.members) ensureFleet(bot, member.id);
      ensureFleet(bot, cyno.pilotID);
    }
    getBeyonce().Handle_CmdBridgeToFleetModuleBeacon([cyno.pilotID, 0, cyno.systemID], deps.space().getActorSession(bot));
    return true;
  } catch (_) { return false; }
}

function status() {
  const data = load();
  const out = [];
  for (const [corp, entry] of Object.entries(data.corps)) {
    for (const cap of entry.capitals) out.push({ corporationID: positive(corp), kind: cap.kind, pilotID: cap.pilotID, lost: Boolean(cap.lostAt), cautious: Number(entry.cautiousUntil || 0) > Date.now() });
  }
  return out;
}

module.exports = {
  requestCyno,
  ensureFleet,
  advanceCapital,
  advanceCyno,
  allowed,
  homeSystem,
  homeSecurity,
  holdsNullSov,
  members,
  findCapitalStagingLocation,
  canStructureDockCapital,
  toCapitalT1Type,
  capitalPartCounts,
  bridgeGang,
  buyCapitals,
  capitalRung,
  cautious,
  cynoRung,
  commit,
  hullAllowed,
  isCapitalType,
  anyCapital,
  limitOf,
  noteLoss,
  ratCapitals,
  setLimit,
  status,
  summary,
  NEEDS,
  _testing: {
    deps,
    commits,
    cynos,
    cynoNegativeCooldown,
    fight,
    kindOfHull,
    members,
    holdsNullSov,
    homeSystem,
    homeSecurity,
    flown,
    flownRorquals,
    findCapitalStagingLocation,
    canStructureDockCapital,
    toCapitalT1Type,
    capitalPartCounts,
    buildCapitalWeaponAmmo,
    buildCapitalBoosterCharges,
    hasCynoFit,
    EMPIRE_BASE_CAPITALS,
    reset() {
      registry = { corps: {}, lastBuyAt: 0 };
      commits.clear();
      cynos.clear();
      cynoNegativeCooldown.clear();
      fitCache.clear();
      cynoFit = null;
      covertCynoFit = null;
      rosterCache = { at: 0, bots: [] };
      lastRatAt = 0;
      flownCache.clear();
      t1GroupIndexCache = { registry: null, byGroup: null };
    },
  },
};
