"use strict";

// Corporation industry chains: bot corporations plan and build the full
// production tree, T1 to capitals, the way a player industrial corp does.
//
// Planning (per bot-run corporation with a headquarters office):
//   - Demand comes from the corp's own pilots first: the hulls, modules and
//     drones of the ship ladder rungs its members fly, kept stocked so losses
//     can be replaced. Then profit: a rotating sample of everything buildable
//     is priced (product value against the cost of its whole input tree) and
//     the best margin is added.
//   - Each target is expanded by playerBotIndustryGraph into jobs, deepest
//     first (reactions, components, invention, then the product), netted
//     against what the corporation already holds at headquarters.
//   - What the tree needs but nobody builds (minerals, planetary goods, moon
//     materials, gas, salvage, datacores, relics) is the corp's raw demand.
//     Miners and PI pilots deliver to headquarters while there is demand
//     (playerBotCorpDepositRuntime), gatherers fill the rest, and builders buy
//     any shortfall on the market.
//
// Building (industry pilots, operation kind "industry-chain"):
//   - The builder works docked at headquarters, from corporation hangar
//     division 3 (Industry), with corporation-owned blueprints, paying job
//     fees from the master wallet. It gets the Factory Manager role and that
//     wallet's take role.
//   - Full science: originals are bought and researched (material efficiency
//     first), copied for invention, and T2/T3 copies are invented from
//     datacores or ancient relics.
//   - Inputs come from the corp's hangars first; the rest is bought with a
//     corp advance (or the builder's own ISK) and filed in division 3.
//   - Jobs run through the server's normal industry authority. Bot jobs are
//     finished early by EVEJS_PLAYER_BOTS_INDUSTRY_SPEED (default 10x), so the
//     chains keep moving; player jobs are untouched.
//   - Finished targets are listed for sale at headquarters from the corp
//     hangar: doctrine items near cost (members buy their replacements
//     there), profit items at market value.
//
// Anything the corp cannot build where it is (a reaction or capital with no
// suitable facility, a blueprint nobody sells) is remembered for a day and
// bought instead.

const TABLE = "playerBots";
const ROW_PREFIX = "_playerBotIndustryChain_";
const INDUSTRY_DIVISION = 3;
const WALLET_DIVISION = 1;
const FLAG_CORP_HANGAR_1 = 115;
const REPLAN_MS = 30 * 60_000;
const IDLE_REPLAN_MS = 10 * 60_000;
const UNBUILDABLE_MS = 24 * 60 * 60_000;
const SKILL_UNBUILDABLE_MS = 15 * 60_000;
const MAX_JOBS_PER_PLAN = 60;
const MAX_TARGETS = 16;
const DOCTRINE_SHARE = 0.2;
const PROFIT_SAMPLE = 20;
const MIN_MARGIN = 0.12;
const CORP_BUDGET_SHARE = 0.3;
const JOBS_PER_OPERATION = 6;
const STEP_MS = 5_000;
const WAIT_MS = 60_000;
const PRICE_CACHE_MS = 15 * 60_000;
const TARGET_ME = 10;
const RESEARCH_LEVELS_PER_JOB = 5;
const BUILDER_ROLES = 1024n | 134217728n | 1125899906842624n | 2251799813685248n;

const lazy = (path) => { let cached; return () => (cached ||= require(path)); };
const deps = {
  graph: lazy("./playerBotIndustryGraph"),
  industry: lazy("../industry/industryRuntimeState"),
  industryStaticData: lazy("../industry/industryStaticData"),
  skillState: lazy("../skills/skillState"),
  itemStore: lazy("../inventory/itemStore"),
  registry: lazy("../inventory/itemTypeRegistry"),
  economy: lazy("./playerBotEconomyRuntime"),
  trade: lazy("./playerBotTradeRuntime"),
  space: lazy("./playerBotSpaceRuntime"),
  bots: lazy("./playerBotRuntime"),
  corporations: lazy("../corporation/corporationState"),
  corpRuntime: lazy("../corporation/corporationRuntimeState"),
  corpWallet: lazy("../corporation/corpWalletState"),
  hangars: lazy("./playerBotCorpHangarRuntime"),
  engineering: lazy("./playerBotEngineeringRuntime"),
  deposit: lazy("./playerBotCorpDepositRuntime"),
  character: lazy("../character/characterState"),
  operations: lazy("./playerBotOperationRuntime"),
  account: (() => {
    let service = null;
    return () => {
      if (!service) {
        const AccountService = require("../account/accountService");
        service = new AccountService();
      }
      return service;
    };
  })(),
};

let repo = null;
const memory = { plans: null, prices: new Map(), profitCursor: 0, demand: new Map(), noPlan: new Map(), builders: new Map() };

function positive(value) {
  const number = Math.trunc(Number(value) || 0);
  return number > 0 ? number : 0;
}

function speed() {
  // Faster jobs for bots need GM assistance (dashboard switch, off by default).
  let gm = false;
  try { gm = require("./playerBotConfigurationRuntime").getSettings().gmAssistEnabled === true; } catch (_) { gm = false; }
  if (!gm) return 1;
  const value = Number(process.env.EVEJS_PLAYER_BOTS_INDUSTRY_SPEED);
  return Number.isFinite(value) && value >= 1 ? Math.min(1000, value) : 10;
}

function enabled() {
  return String(process.env.EVEJS_PLAYER_BOTS_INDUSTRY_CHAINS ?? "1").trim() !== "0";
}

const MINERAL_RESERVE_BASELINE = Object.freeze({
  34: 1_000_000,    // Tritanium
  35: 1_000_000,    // Pyerite
  36: 1_000_000,    // Mexallon
  37: 10_000,       // Isogen
  38: 10_000,       // Nocxium
  39: 10_000,       // Zydrine
  40: 10_000,       // Megacyte
  11399: 10_000,    // Morphite
});

function mineralReserveMultiplier() {
  try {
    const value = Number(require("./playerBotConfigurationRuntime").getSettings().mineralReserveMultiplier);
    return Number.isFinite(value) && value >= 1 ? Math.min(20, Math.trunc(value)) : 1;
  } catch (_) {
    return 1;
  }
}

// ---------------------------------------------------------------- storage

function store() {
  if (!repo) {
    repo = require("../../gameStore/tableRepository").createTableRepository("service:playerbots", { strict: true });
    repo.ensureTable(TABLE);
  }
  return repo;
}

// One row per corporation, the same layout as industry cycle records.
function readPlans() {
  memory.plans ||= {};
  return memory.plans;
}

function savePlan(plan) {
  readPlans()[String(plan.corporationID)] = plan;
  const result = store().write(TABLE, `/${ROW_PREFIX}${plan.corporationID}`, { playerBotIndustryChain: plan });
  if (result && result.success === false) {
    require("../../utils/logger").warn(`[PlayerBots] Industry plan for ${plan.corporationID} was not saved: ${result.errorMsg || "write failed"}`);
  }
}

function reserveShipKit(plan, kit, needs) {
  kit.reservedAt = Date.now();
  kit.reservedNeeds = needs;
  savePlan(plan);
}

function getPlan(corporationID) {
  const key = String(positive(corporationID));
  const plans = readPlans();
  if (!(key in plans)) {
    const result = store().read(TABLE, `/${ROW_PREFIX}${key}`);
    plans[key] = result && result.success && result.data && result.data.playerBotIndustryChain || null;
  }
  return plans[key];
}

function note(plan, message) {
  plan.history = [...(plan.history || []), { at: new Date().toISOString(), message: String(message).slice(0, 300) }].slice(-40);
}

// ---------------------------------------------------------------- build queue
// A corporation's build queue, set on the dashboard's Industry tab: items and
// quantities the corporation builds before anything else, in order. Each is
// expanded into its whole production tree like any target (components,
// reactions, invention), its raw needs go to the corp's miners and PI pilots
// and the rest is bought with corp funds; the finished items stay in the
// corporation hangar at headquarters (division 3, Industry) and are never
// put up for sale. An entry is done once the hangar holds its quantity.

const QUEUE_PREFIX = "_playerBotIndustryQueue_";
const MAX_QUEUE = 120;
const MAX_QUEUE_UNITS = 100_000;
const queues = new Map(); // corporationID -> { entries, nextID }

function readQueue(corporationID) {
  const id = positive(corporationID);
  if (!queues.has(id)) {
    let stored = null;
    try {
      const result = store().read(TABLE, `/${QUEUE_PREFIX}${id}`);
      stored = result && result.success && result.data && result.data.playerBotIndustryQueue || null;
    } catch (_) { stored = null; }
    queues.set(id, { entries: Array.isArray(stored && stored.entries) ? stored.entries : [], nextID: Number(stored && stored.nextID) || 1 });
  }
  return queues.get(id);
}

function saveQueue(corporationID, queue) {
  const id = positive(corporationID);
  queues.set(id, queue);
  try { store().write(TABLE, `/${QUEUE_PREFIX}${id}`, { playerBotIndustryQueue: queue }); } catch (_) { /* kept in memory */ }
  // The next plan puts the queue first at once.
  memory.noPlan.delete(id);
  memory.replanSoon = memory.replanSoon || new Set();
  memory.replanSoon.add(id);
}

function typeLabel(typeID) {
  try { return String((deps.registry().resolveItemByTypeID(positive(typeID)) || {}).name || `type ${positive(typeID)}`); } catch (_) { return `type ${positive(typeID)}`; }
}

function getQueue(corporationID) {
  return readQueue(corporationID).entries.map((entry) => ({ ...entry, name: entry.name || typeLabel(entry.typeID) }));
}

function queueAdd(corporationID, item, quantity, options = {}) {
  const id = positive(corporationID);
  if (!id) return { success: false, message: "A corporation is required." };
  const count = Math.trunc(Number(quantity) || 0);
  if (count <= 0 || count > MAX_QUEUE_UNITS) return { success: false, message: `Choose a quantity from 1 to ${MAX_QUEUE_UNITS.toLocaleString("en-US")}.` };
  let match = null;
  try {
    const registry = deps.registry();
    match = /^\d+$/.test(String(item).trim()) ? registry.resolveItemByTypeID(positive(item)) : null;
    if (!match) {
      const found = registry.resolveItemByName(String(item || ""));
      if (!found || !found.success) {
        const hint = found && found.suggestions && found.suggestions.length ? ` Did you mean: ${found.suggestions.slice(0, 5).join(", ")}?` : "";
        return { success: false, message: `No single item matches "${String(item).slice(0, 60)}".${hint}` };
      }
      match = found.match;
    }
  } catch (_) { match = null; }
  const typeID = positive(match && match.typeID);
  if (!typeID) return { success: false, message: "That item was not found." };
  let buildable = false;
  try {
    const graph = deps.graph().getServerGraph();
    buildable = Boolean(graph && graph.producers && graph.producers.get(typeID));
  } catch (_) { buildable = false; }
  if (!buildable) return { success: false, message: `${typeLabel(typeID)} has no blueprint or reaction the corporation can use, so it cannot be queued.` };
  const queue = readQueue(id);
  if (queue.entries.filter((entry) => entry.status !== "done").length >= MAX_QUEUE) return { success: false, message: `The queue holds at most ${MAX_QUEUE} open items.` };
  // What the hangar already holds is not counted: the queue builds new ones
  // on top of it (done when the hangar holds that much more).
  let baseline = 0;
  try {
    const hub = hubFor(id);
    const officeID = hub ? officeLocationID(id, hub) : 0;
    baseline = officeID ? Number(corpStock(id, officeID)[String(typeID)] || 0) : 0;
  } catch (_) { baseline = 0; }
  const entry = { id: queue.nextID++, typeID, name: typeLabel(typeID), quantity: count, baseline, status: "queued", addedAt: new Date().toISOString(),
    setBy: options.setBy || "dashboard", ...(options.fit ? { fit: String(options.fit).slice(0, 80) } : {}), ...(options.why ? { why: options.why } : {}) };
  queue.entries.push(entry);
  saveQueue(id, queue);
  return { success: true, message: `Queued ${count.toLocaleString("en-US")} x ${entry.name}. Builders start on it at the next plan.`, entry };
}

function queueRemove(corporationID, entryID) {
  const id = positive(corporationID);
  const queue = readQueue(id);
  const before = queue.entries.length;
  queue.entries = queue.entries.filter((entry) => entry.id !== positive(entryID));
  if (queue.entries.length === before) return { success: false, message: "That queue item is gone already." };
  saveQueue(id, queue);
  return { success: true, message: "Removed from the queue. Jobs already running finish; nothing new starts for it." };
}

function queueMove(corporationID, entryID, direction) {
  const id = positive(corporationID);
  const queue = readQueue(id);
  const index = queue.entries.findIndex((entry) => entry.id === positive(entryID));
  const to = index + (String(direction) === "up" ? -1 : 1);
  if (index < 0 || to < 0 || to >= queue.entries.length) return { success: false, message: "It cannot move further." };
  [queue.entries[index], queue.entries[to]] = [queue.entries[to], queue.entries[index]];
  saveQueue(id, queue);
  return { success: true, message: "Queue order changed." };
}

function queueClear(corporationID, onlyDone = false) {
  const id = positive(corporationID);
  const queue = readQueue(id);
  queue.entries = onlyDone ? queue.entries.filter((entry) => entry.status !== "done") : [];
  saveQueue(id, queue);
  return { success: true, message: onlyDone ? "Finished items cleared from the queue." : "Queue cleared." };
}

// Open queue entries as plan targets, first in line; entries whose quantity
// is in the hangar are marked done.
function queueTargets(corporationID, stock) {
  const id = positive(corporationID);
  const queue = readQueue(id);
  let changed = false;
  const targets = [];
  for (const entry of queue.entries) {
    if (entry.status === "done") continue;
    const have = Number(stock[String(entry.typeID)] || 0);
    const wanted = Number(entry.baseline || 0) + entry.quantity;
    entry.inHangar = have;
    entry.built = Math.max(0, Math.min(entry.quantity, have - Number(entry.baseline || 0)));
    if (have >= wanted) {
      entry.status = "done";
      entry.doneAt = new Date().toISOString();
      changed = true;
      continue;
    }
    targets.push({ typeID: entry.typeID, units: wanted, reason: "queue", queueID: entry.id, wanted });
  }
  if (changed) saveQueue(id, queue);
  return targets;
}

// What can be queued, for the Industry tab's dropdowns: every product with a
// blueprint or reaction, as category > group > item. Built once per graph.
const CATEGORY_NAMES = Object.freeze({
  4: "Materials", 6: "Ships", 7: "Modules", 8: "Charges", 17: "Commodities and components", 18: "Drones", 20: "Implants",
  22: "Deployables", 23: "Starbase", 24: "Reactions", 32: "Subsystems", 35: "Decryptors", 39: "Infrastructure upgrades",
  40: "Sovereignty structures", 41: "Planetary industry", 43: "Planetary commodities", 46: "Orbitals", 63: "Special edition",
  65: "Structures", 66: "Structure modules", 87: "Fighters", 91: "SKINs",
});
function buildCatalog() {
  let graph = null;
  try { graph = deps.graph().getServerGraph(); } catch (_) { graph = null; }
  if (!graph || !graph.producers) return { categories: [], fits: [] };
  if (memory.catalog && memory.catalogGraph === graph) return memory.catalog;
  const tree = new Map(); // categoryID -> { name, groups: Map(groupID -> { name, items: [] }) }
  for (const producer of graph.producers.values()) {
    const type = deps.registry().resolveItemByTypeID(positive(producer.productTypeID)) || {};
    if (!positive(type.typeID) || type.published === false) continue;
    const categoryID = positive(type.categoryID);
    if (!tree.has(categoryID)) tree.set(categoryID, { id: categoryID, name: CATEGORY_NAMES[categoryID] || `Category ${categoryID}`, groups: new Map() });
    const category = tree.get(categoryID);
    const groupID = positive(type.groupID);
    if (!category.groups.has(groupID)) category.groups.set(groupID, { id: groupID, name: type.groupName || `Group ${groupID}`, items: [] });
    category.groups.get(groupID).items.push({ typeID: positive(type.typeID), name: String(type.name || "") });
  }
  const byName = (a, b) => a.name.localeCompare(b.name);
  let fits = [];
  try { fits = require("./playerBotFitCatalogRuntime").listFits(); } catch (_) { fits = []; }
  memory.catalog = {
    fits,
    categories: [...tree.values()].sort(byName).map((category) => ({
      id: category.id, name: category.name,
      groups: [...category.groups.values()].sort(byName).map((group) => ({ id: group.id, name: group.name, items: group.items.sort(byName) })),
    })),
  };
  memory.catalogGraph = graph;
  return memory.catalog;
}

// The corporation's fits: every rung of the ladders its pilots fly (hull,
// modules, drones and charges), flown rungs first, so a whole fit can be
// queued at once.
function corpFits(corporationID) {
  return corpLadderRungs(corporationID, corpMembers(corporationID)).slice(0, 60).map(({ key, role, rung }) => ({
    key, role, name: String(rung.name || typeLabel(rung.hullTypeID)), hullTypeID: positive(rung.hullTypeID), hullName: typeLabel(rung.hullTypeID),
    moduleTypeIDs: (rung.moduleTypeIDs || []).map(positive).filter(Boolean), droneTypeIDs: (rung.droneTypeIDs || []).map(positive).filter(Boolean),
    charges: chargesOf(rung),
  }));
}

function chargesOf(rung) {
  const counts = new Map();
  for (const entry of rung.fitCargoPlan || []) {
    const id = positive(entry && entry.typeID);
    if (id) counts.set(id, (counts.get(id) || 0) + Math.max(0, Math.trunc(Number(entry.quantity) || 0)));
  }
  for (const typeID of rung.cargoTypeIDs || []) if (positive(typeID)) counts.set(positive(typeID), (counts.get(positive(typeID)) || 0) + 1);
  return [...counts].filter(([, quantity]) => quantity > 0).map(([typeID, quantity]) => ({ typeID, quantity }));
}

// A whole corporation fit: the hull and every module and drone, times count.
function queueAddFit(corporationID, fitKey, count) {
  const key = String(fitKey || "");
  const catalogIndex = /^catalog:(\d+)$/.exec(key);
  let fit = null;
  if (catalogIndex) {
    try { fit = require("./playerBotFitCatalogRuntime").fitParts(Number(catalogIndex[1])); } catch (_) { fit = null; }
    if (!fit) return { success: false, message: "That community fit could not be read." };
  } else {
    fit = corpFits(corporationID).find((entry) => entry.key === key);
    if (!fit) return { success: false, message: "That fit is not on this corporation's ladders any more." };
  }
  const copies = Math.max(1, Math.min(50, Math.trunc(Number(count) || 1)));
  const wanted = new Map();
  for (const typeID of [fit.hullTypeID, ...fit.moduleTypeIDs, ...fit.droneTypeIDs]) wanted.set(typeID, (wanted.get(typeID) || 0) + copies);
  // Charges the fit was flown with, when they can be built.
  for (const charge of fit.charges || []) {
    const type = deps.registry().resolveItemByTypeID(charge.typeID) || {};
    if (Number(type.categoryID) === 8) wanted.set(charge.typeID, (wanted.get(charge.typeID) || 0) + charge.quantity * copies);
  }
  // One fit may be 20 or more items: the queue makes room for it.
  const openNow = readQueue(corporationID).entries.filter((entry) => entry.status !== "done").length;
  if (openNow + wanted.size > MAX_QUEUE) {
    return { success: false, message: `This fit needs ${wanted.size} queue places and ${MAX_QUEUE - openNow} are free (of ${MAX_QUEUE}). Clear finished or older items first.` };
  }
  const added = [];
  const skipped = [];
  for (const [typeID, quantity] of wanted) {
    const result = queueAdd(corporationID, String(typeID), quantity, { fit: fit.name, quiet: true });
    (result.success ? added : skipped).push(typeLabel(typeID));
  }
  return added.length
    ? { success: true, message: `Queued ${copies} x ${fit.name}: ${added.length} item(s)${skipped.length ? `; not buildable here: ${skipped.slice(0, 5).join(", ")}` : ""}.` }
    : { success: false, message: `Nothing in ${fit.name} can be built (${skipped.slice(0, 5).join(", ")}).` };
}

// The brain's hourly industry pass (playerBotBrainBridge "corp-industry"):
// it may queue at most two items a pass and keep at most five of its own
// open; it never touches what you queued.
function brainQueue(corporationID, picks) {
  const id = positive(corporationID);
  if (!id || !isBotRun(id)) return { success: false, message: "bot corporations only" };
  // Only what the plan itself listed: the corporation's needs or its priced shortlist.
  const plan = getPlan(id) || {};
  const allowed = new Set([...(plan.needs || []), ...(plan.shortlist || [])].map((row) => positive(row.typeID)));
  const queue = readQueue(id);
  let open = queue.entries.filter((entry) => entry.setBy === "brain" && entry.status !== "done").length;
  let added = 0;
  for (const pick of (Array.isArray(picks) ? picks : []).slice(0, 2)) {
    if (open >= 5) break;
    const typeID = positive(pick && pick.typeID);
    if (!typeID || !allowed.has(typeID) || queue.entries.some((entry) => entry.typeID === typeID && entry.status !== "done")) continue;
    const result = queueAdd(id, String(typeID), Math.max(1, Math.min(100, Math.trunc(Number(pick.quantity) || 1))), { setBy: "brain", why: String(pick.why || "").slice(0, 120) });
    if (result.success) { added += 1; open += 1; }
  }
  return { success: added > 0, added };
}

function markQueue(corporationID, queueID, status) {
  const queue = readQueue(corporationID);
  const entry = queue.entries.find((row) => row.id === positive(queueID));
  if (!entry || entry.status === status || entry.status === "done") return;
  entry.status = status;
  if (status === "done") entry.doneAt = new Date().toISOString();
  saveQueue(corporationID, queue);
}

// ---------------------------------------------------------------- prices

function priceOf(typeID) {
  const id = positive(typeID);
  const cached = memory.prices.get(id);
  if (cached && Date.now() - cached.at < PRICE_CACHE_MS) return cached.price;
  let price = 0;
  try { price = Number(deps.economy().getJitaReferencePrice(id)) || 0; } catch (_) { price = 0; }
  if (!(price > 0)) price = Number((deps.registry().resolveItemByTypeID(id) || {}).basePrice) || 0;
  memory.prices.set(id, { at: Date.now(), price });
  return price;
}

function costOf(leaves) {
  return Object.entries(leaves || {}).reduce((sum, [typeID, units]) => sum + priceOf(typeID) * Number(units), 0);
}

// ---------------------------------------------------------------- corporation context

function isBotRun(corporationID) {
  const corporation = deps.corporations().getCorporationRecord(positive(corporationID));
  return Boolean(corporation && !corporation.deleted && corporation.isNPC === false &&
    deps.bots().hasBotProfile(corporation.ceoID));
}

// Player corporations build too, for their own queue only: their bot members
// work it with the corporation's wallet and hangars. Bot corporations also
// build doctrine and profit targets.
const memberCache = new Map(); // corporationID -> { at, count }
function botMemberCount(corporationID) {
  const id = positive(corporationID);
  const hit = memberCache.get(id);
  if (hit && Date.now() - hit.at < 60_000) return hit.count;
  let count = 0;
  for (const bot of roster()) if (positive(bot.corporationID) === id) count += 1;
  memberCache.set(id, { at: Date.now(), count });
  if (memberCache.size > 2_000) memberCache.delete(memberCache.keys().next().value);
  return count;
}

function queueOnlyCorp(corporationID) {
  const id = positive(corporationID);
  if (!id || isBotRun(id)) return false;
  const corporation = deps.corporations().getCorporationRecord(id);
  if (!corporation || corporation.deleted || corporation.isNPC === true) return false;
  return readQueue(id).entries.some((entry) => entry.status !== "done") && botMemberCount(id) > 0;
}

function canBuild(corporationID) {
  return isBotRun(corporationID) || queueOnlyCorp(corporationID) ||
    Boolean(require("./playerBotIndustryStock").isPlayerCorpAutoSupply?.(corporationID));
}

function headquarters(corporationID) {
  try {
    if (require("./playerBotVillagerEconomyRuntime").isPlayerManaged(corporationID)) {
      return positive(require("./playerBotCorpCommands").getHeadquarters(corporationID)?.stationID);
    }
    const depot = deps.deposit().resolveDepot(corporationID);
    return depot ? positive(depot.stationID) : 0;
  } catch (_) {
    return 0;
  }
}

// Where a corporation's industry works (Luna, 2026-12-06): a bot-run
// corporation builds at its own engineering complex nearest headquarters
// (none yet: nowhere, and it builds one); a player corporation's queue is
// built at its headquarters as before.
function hubFor(corporationID) {
  const corp = positive(corporationID);
  if (!corp) return 0;
  if (!isBotRun(corp)) return headquarters(corp);
  try {
    const complex = deps.engineering().complexFor(corp);
    if (!complex) return 0;
    // The office there could not be opened lately: build at headquarters
    // meanwhile instead of holding every builder (tried again in an hour).
    const failedAt = Number(memory.officeFailedAt && memory.officeFailedAt.get(corp)) || 0;
    if (failedAt && Date.now() - failedAt < OFFICE_RETRY_MS && !officeLocationID(corp, complex.structureID)) return headquarters(corp);
    return positive(complex.structureID);
  } catch (_) { return 0; }
}
const OFFICE_RETRY_MS = 60 * 60_000;

function officeLocationID(corporationID, stationID) {
  const offices = deps.corpRuntime().getCorporationOffices(positive(corporationID)) || [];
  const list = Array.isArray(offices) ? offices : Object.values(offices);
  const office = list.find((entry) => entry && positive(entry.stationID) === positive(stationID) && !entry.impounded);
  return office ? positive(office.officeID) || positive(office.officeFolderID) || positive(office.itemID) : 0;
}

function corpItems(corporationID, officeID, flagID = null) {
  if (!officeID) return [];
  return deps.itemStore().listContainerItems(null, officeID, flagID)
    .filter((item) => positive(item.ownerID) === positive(corporationID) &&
      (flagID ? true : Number(item.flagID) >= FLAG_CORP_HANGAR_1 && Number(item.flagID) <= FLAG_CORP_HANGAR_1 + 6));
}

function units(item) {
  return Math.max(1, Number(item && (item.stacksize ?? item.quantity)) || 1);
}

function corpStock(corporationID, officeID) {
  const stock = {};
  const flagID = require("./playerBotVillagerEconomyRuntime").isPlayerManaged(corporationID)
    ? FLAG_CORP_HANGAR_1 + INDUSTRY_DIVISION - 1 : null;
  for (const item of corpItems(corporationID, officeID, flagID)) {
    if (item.singleton && isBlueprintItem(item)) continue;
    stock[String(item.typeID)] = (stock[String(item.typeID)] || 0) + units(item);
  }
  return stock;
}

function isBlueprintItem(item) {
  const type = deps.registry().resolveItemByTypeID(Number(item && item.typeID)) || {};
  return Number(type.categoryID) === 9 || Number(type.categoryID) === 34;
}

function roster() {
  const bots = deps.bots();
  return typeof bots.getPlanningRoster === "function" ? bots.getPlanningRoster() : bots.listBots();
}

function corpMembers(corporationID) {
  return roster().filter((bot) => positive(bot.corporationID) === positive(corporationID));
}

function ceoBot(corporationID) {
  const corporation = deps.corporations().getCorporationRecord(positive(corporationID)) || {};
  return deps.bots().getBotByCharacterID ? deps.bots().getBotByCharacterID(corporation.ceoID) : roster().find((bot) => positive(bot.characterID) === positive(corporation.ceoID)) || null;
}

function corpBalance(corporationID) {
  const balance = Number(deps.corpWallet().getCorporationWalletBalance(positive(corporationID), 999 + WALLET_DIVISION));
  return Number.isFinite(balance) ? balance : 0;
}

// Factory Manager and master-wallet take for an industry pilot, persisted and
// applied to its live session so the industry authority sees them now.
function ensureBuilderRoles(bot) {
  const corporationID = positive(bot.corporationID);
  const characterID = positive(bot.characterID);
  if (!corporationID || !characterID || !canBuild(corporationID)) return false;
  if (require("./playerBotVillagerEconomyRuntime").isPlayerManaged(corporationID) &&
      String(process.env.EVEJS_PLAYER_BOTS_PLAYER_CORP_HANGAR_ROLES || "0").trim() !== "1") {
    // The native quote checks persisted player-granted factory, wallet and
    // hangar access for the selected division.
    return true;
  }
  try { deps.hangars().grantHangarRoles(corporationID, characterID); } catch (_) { /* next pass */ }
  const runtime = deps.corpRuntime();
  const member = runtime.getCorporationMember(corporationID, characterID);
  if (!member) return false;
  const locations = ["rolesAtHQ", "rolesAtBase", "rolesAtOther"];
  const mask = (value) => { try { return BigInt(String(value ?? "0")); } catch (_) { return 0n; } };
  if ((mask(member.roles) & BUILDER_ROLES) !== BUILDER_ROLES ||
      locations.some(field => (mask(member[field]) & BUILDER_ROLES) !== 0n)) {
    runtime.updateCorporationRuntime(corporationID, (corporation) => {
      const row = corporation.members && corporation.members[String(characterID)];
      if (row) {
        row.roles = (mask(row.roles) | BUILDER_ROLES).toString();
        for (const field of locations) row[field] = (mask(row[field]) & ~BUILDER_ROLES).toString();
      }
      return corporation;
    });
    try { runtime.syncMemberStateToCharacterRecord(corporationID, characterID); } catch (_) { /* runtime record wins */ }
    deps.bots().forgetBotCorporationRoleState?.(characterID);
  }
  const session = deps.space().getActorSession(bot);
  for (const field of ["corprole", "rolesAtAll"]) {
    if (session[field] === undefined) continue;
    const merged = mask(session[field]) | BUILDER_ROLES;
    session[field] = typeof session[field] === "bigint" ? merged : merged.toString();
  }
  return true;
}

// ---------------------------------------------------------------- demand

function readCharacter(characterID) {
  const cs = deps.character();
  const fn = cs.peekCharacterRecord || cs.readSharedCharacterRecord || cs.getCharacterRecord;
  return (typeof fn === "function" ? fn(characterID) : null) || {};
}

// Every ladder of the roles a corp's members fly (the corporation's own fits
// from Settings > Ship fits merged with the usual ladder), hull and modules
// (Luna, 2026-12-07: "Every ladder hull and its modules"). Flown rungs are
// kept stocked for replacements first, then the next rung up, then the rest
// of the ladder one hull at a time. Capitals the corporation may not add
// (playerBotCapitalRuntime gates) are left out.
const LADDER_ROLES = Object.freeze(["mining", "mining-command", "ore-hauler", "salvage", "trade", "exploration", "security", "piracy", "sovereignty", "logistics"]);

function roleRungs(bot, role, memo = null) {
  const key = `${role}:${positive(bot && bot.corporationID)}:${role === "trade" ? positive(bot && (bot.raceID || bot.characterID)) : ""}`;
  if (memo && memo.has(key)) return memo.get(key);
  const rungs = roleRungsUncached(bot, role);
  if (memo) memo.set(key, rungs);
  return rungs;
}

function roleRungsUncached(bot, role) {
  try {
    const own = require("./playerBotCorpDoctrineRuntime").ladderFor(bot, role) || [];
    if (own.length) return own;
  } catch (_) { /* usual ladder */ }
  const operations = deps.operations();
  try { if (typeof operations.roleLadder === "function") return operations.roleLadder(role, bot) || []; } catch (_) { /* combat ladder */ }
  return ((operations._testing || {}).combatShipLadder || {})[role] || [];
}

function capitalOk(corporationID, hullTypeID) {
  try {
    const capitals = require("./playerBotCapitalRuntime");
    const kind = capitals._testing.kindOfHull(hullTypeID);
    return !kind || !capitals.NEEDS[kind] || capitals.allowed(corporationID, kind).ok;
  } catch (_) { return true; }
}

const rungKey = (role, rung) => `${role}:${positive(rung.hullTypeID)}:${String(rung.name || "")}`;

// The corporation's ladders as [{ key, role, rung, pilots, order }].
function corpLadderRungs(corporationID, members) {
  const rows = new Map();
  const put = (role, rung, order, pilots = 0) => {
    if (!positive(rung && rung.hullTypeID) || !capitalOk(corporationID, rung.hullTypeID)) return;
    const key = rungKey(role, rung);
    const row = rows.get(key);
    if (!row) rows.set(key, { key, role, rung, pilots, order });
    else { row.pilots += pilots; row.order = Math.min(row.order, order); }
  };
  const ladders = new Map(); // role -> ladder (from the first pilot who flies it)
  const memo = new Map(); // one ladder per role (and race, for traders) per pass
  for (const bot of members) {
    const hull = positive(readCharacter(bot.characterID).shipTypeID);
    if (!hull) continue;
    for (const role of LADDER_ROLES) {
      const ladder = roleRungs(bot, role, memo);
      const index = ladder.findIndex((rung) => positive(rung.hullTypeID) === hull);
      if (index < 0) continue;
      put(role, ladder[index], 0, 1);
      if (ladder[index + 1]) put(role, ladder[index + 1], 1);
      if (!ladders.has(role)) ladders.set(role, ladder);
      break;
    }
  }
  for (const [role, ladder] of ladders) for (const rung of ladder) put(role, rung, 2);
  return [...rows.values()].sort((a, b) => a.order - b.order || b.pilots - a.pilots);
}

function doctrineTargets(corporationID, members, stock = {}) {
  const targets = new Map();
  const add = (typeID, quantity) => {
    const id = positive(typeID);
    if (id) targets.set(id, (targets.get(id) || 0) + quantity);
  };
  for (const row of corpLadderRungs(corporationID, members)) {
    const hulls = row.pilots ? Math.max(1, Math.ceil(row.pilots * DOCTRINE_SHARE)) : 1;
    add(row.rung.hullTypeID, hulls);
    for (const moduleTypeID of row.rung.moduleTypeIDs || []) add(moduleTypeID, hulls);
    for (const droneTypeID of row.rung.droneTypeIDs || []) add(droneTypeID, hulls);
  }
  // Already in the hangar or on sale: the next item gets the build slot.
  return [...targets].filter(([typeID, quantity]) => Number(stock[String(typeID)] || 0) < quantity)
    .map(([typeID, quantity]) => ({ typeID, units: quantity, reason: "doctrine" }));
}

// The most profitable of a rotating sample of buildable products.
function profitCandidates(graph) {
  if (memory.candidates && memory.candidatesGraph === graph) return memory.candidates;
  const candidates = [];
  for (const producer of graph.producers.values()) {
    if (producer.activity !== "manufacturing") continue;
    const type = deps.registry().resolveItemByTypeID(producer.productTypeID) || {};
    if (![6, 7, 8, 18, 87].includes(Number(type.categoryID)) || type.published === false) continue;
    candidates.push(producer);
  }
  memory.candidates = candidates;
  memory.candidatesGraph = graph;
  return candidates;
}

function profitTarget(graph, budget, isBuildable) {
  const candidates = profitCandidates(graph);
  if (!candidates.length) return null;
  let best = null;
  const shortlist = [];
  for (let index = 0; index < Math.min(PROFIT_SAMPLE, candidates.length); index += 1) {
    const producer = candidates[(memory.profitCursor + index) % candidates.length];
    const value = priceOf(producer.productTypeID);
    if (!(value > 0)) continue;
    const plan = deps.graph().expand(graph, producer.productTypeID, producer.outputPerRun, { buildable: isBuildable });
    const cost = costOf(plan.raw) + costOf(plan.buy) +
      plan.blueprints.filter((bp) => bp.source === "market").reduce((sum, bp) => sum + priceOf(bp.blueprintTypeID) * 0.05, 0);
    const margin = cost > 0 ? (value * producer.outputPerRun * 0.95 - cost) / cost : 0;
    if (margin < MIN_MARGIN || cost <= 0) continue;
    shortlist.push({ typeID: producer.productTypeID, margin: Math.round(margin * 100) / 100, unitCost: Math.round(cost / producer.outputPerRun) });
    const batches = Math.max(1, Math.min(20, Math.floor(budget / cost)));
    if (!best || margin > best.margin) {
      best = { typeID: producer.productTypeID, units: batches * producer.outputPerRun, reason: "profit", margin, unitCost: cost / producer.outputPerRun };
    }
  }
  memory.profitCursor = (memory.profitCursor + PROFIT_SAMPLE) % Math.max(1, candidates.length);
  // Kept across samples: the best few seen lately.
  memory.lastShortlist = [...shortlist, ...(memory.lastShortlist || [])]
    .filter((row, index, all) => all.findIndex((other) => other.typeID === row.typeID) === index)
    .sort((a, b) => b.margin - a.margin).slice(0, 12);
  return best;
}

function buildableFor(plan) {
  const now = Date.now();
  return (producer) => {
    const ban = plan.unbuildable?.[producer.productTypeID];
    return !(Number(ban?.until ?? ban) > now);
  };
}

function estimatedBuildCost(graph, target, unitsNeeded, buildable, blueprintME) {
  const graphRuntime = deps.graph();
  const root = graph.producers.get(target.typeID);
  if (!root || !buildable(root)) return null;
  const recipe = graphRuntime.expand(graph, target.typeID, unitsNeeded, { buildable, blueprintME });
  const inputs = costOf(recipe.raw) + costOf(recipe.buy);
  if (!(inputs > 0) || !recipe.jobs.length) return null;
  const last = recipe.jobs.find(job => job.productTypeID === target.typeID && job.activity !== "invention");
  return inputs * 1.03 / ((last?.runs || 1) * root.outputPerRun);
}

function economySettings() {
  try { return require("./playerBotConfigurationRuntime").getSettings(); } catch (_) { return {}; }
}

function blueprintPurchaseDecision(corporationID, blueprintTypeID, bpoPrice, options = {}) {
  const cfg = economySettings();
  const tier = bpoPrice <= (cfg.corpBpoCheapMaxMillions ?? 2) * 1e6 ? "cheap"
    : bpoPrice <= (cfg.corpBpoMidMaxMillions ?? 50) * 1e6 ? "mid" : "expensive";
  if (options.reason === "queue" || require("./playerBotVillagerEconomyRuntime").isPlayerManaged(corporationID)) {
    return { allowed: true, tier, reason: "exempt", partnerHasBpo: Boolean(options.partnerHasBpo) };
  }
  const balance = Number(options.balance ?? corpBalance(corporationID)) || 0;
  const minReserve = (cfg.corpMinOperatingReserveMillions ?? 20) * 1e6;
  const midReserve = (cfg.corpBpoMidReserveMillions ?? 100) * 1e6;
  const expensiveReserve = (cfg.corpBpoExpensiveReserveMillions ?? 300) * 1e6;
  const partnerHasBpo = Boolean(options.partnerHasBpo ??
    require("./playerBotTradeDealsRuntime").hasNearbyBlueprintSupplier(corporationID, blueprintTypeID));
  const preferPartner = partnerHasBpo && (cfg.tradeDealPreferPartnerOverBpo ?? true);
  let allowed = balance - bpoPrice >= minReserve;
  if (tier === "mid") {
    const reserve = preferPartner ? Math.max(midReserve * 2.5, 250_000_000) : midReserve;
    allowed &&= balance - bpoPrice >= reserve && bpoPrice <= balance * (preferPartner ? 0.10 : 0.15);
  } else if (tier === "expensive") {
    allowed &&= balance - bpoPrice >= expensiveReserve && bpoPrice <= balance * 0.10 &&
      (!preferPartner || balance >= 1_000_000_000);
  }
  return { allowed, tier, reason: allowed ? "within spending limits" :
    preferPartner && tier !== "cheap" ? "prefer nearby supplier" : "blueprint spending limit", partnerHasBpo };
}

function canProcure(corporationID, job, item, cost) {
  const balance = corpBalance(corporationID);
  const policy = require("./playerBotVillagerEconomyRuntime");
  if (job?.reason === "queue") {
    const reserve = policy.enabled() ? require("./playerBotVillagerStockPolicy").RESERVE : 0;
    return balance - cost >= reserve;
  }
  if (policy.isPlayerManaged(corporationID)) return balance >= cost;
  const reserve = (economySettings().corpMinOperatingReserveMillions ?? 20) * 1e6;
  return balance - cost >= reserve &&
    (!item.blueprint || blueprintPurchaseDecision(corporationID, item.typeID, cost, { balance }).allowed);
}

// (Re)plan a corporation. Keeps jobs in progress; rebuilds the queue.
function planCorporation(corporationID, options = {}) {
  const corp = positive(corporationID);
  if (!enabled() || !corp) return null;
  // Corporations without a headquarters office are rechecked every 10 minutes.
  if (!options.force && Number(memory.noPlan.get(corp) || 0) > Date.now()) return null;
  const botRun = isBotRun(corp);
  const playerAutoSupply = Boolean(require("./playerBotIndustryStock").isPlayerCorpAutoSupply?.(corp));
  const playerIndustryStation = (queueOnlyCorp(corp) || playerAutoSupply ||
    require("./playerBotVillagerEconomyRuntime").isPlayerManaged(corp))
    ? positive(require("./playerBotLootSortingRuntime").playerIndustryStationID())
    : 0;
  const hubStationID = playerIndustryStation && officeLocationID(corp, playerIndustryStation)
    ? playerIndustryStation
    : (botRun || queueOnlyCorp(corp) || playerAutoSupply ? (hubFor(corp) || headquarters(corp)) : 0);
  const officeID = hubStationID ? officeLocationID(corp, hubStationID) : 0;
  // The engineering complex has no corporation office yet: a builder goes
  // there and opens it (playerBotCorpHangarRuntime.ensureOffice).
  if (botRun && hubStationID && !officeID) {
    return { corporationID: corp, hubStationID, officeID: 0, needsOffice: true, targets: [], jobs: [], plannedAt: new Date().toISOString() };
  }
  if (!hubStationID || !officeID) {
    memory.noPlan.set(corp, Date.now() + IDLE_REPLAN_MS);
    return null;
  }
  const previous = getPlan(corp);
  // Moved to a new hub (the engineering complex came online): plan afresh there.
  if (previous && positive(previous.hubStationID) !== hubStationID) options = { ...options, force: true };
  if (memory.replanSoon && memory.replanSoon.has(corp)) {
    memory.replanSoon.delete(corp);
    options = { ...options, force: true };
  }
  let graph;
  let members = options.members;
  const now = Date.now();
  const unbuildable = {};
  const clearedSkillBans = new Set();
  for (const [typeID, ban] of Object.entries(previous?.unbuildable || {})) {
    const until = Number(ban?.until ?? ban);
    // Older plans only saved a timestamp. Treat those bans as potentially
    // skill-related when the blueprint actually has manufacturing requirements.
    let qualified = false;
    if (until > now && ban?.skill !== false) {
      graph ||= deps.graph().getServerGraph();
      const producer = graph.producers.get(Number(typeID));
      if (producer?.activity === "manufacturing") {
        members ||= corpMembers(corp);
        qualified = members.some(bot => {
          if (bot.specialty !== "industry" || bot.paused || bot.status === "paused" || bot.autonomyPaused) return false;
          const check = characterMeetsJobSkills(bot.characterID, producer);
          return check.ok && check.hasRequirements;
        });
      }
    }
    if (qualified || (ban?.skill && until <= now)) clearedSkillBans.add(typeID);
    else if (until > now) unbuildable[typeID] = ban;
  }
  graph ||= deps.graph().getServerGraph();
  if (previous && !options.force) {
    const age = Date.now() - (Date.parse(previous.plannedAt || 0) || 0);
    const queued = (previous.jobs || []).some((job) => job.status === "queued");
    const needsShipKitPlan = (botRun || playerAutoSupply) && require("./playerBotShipKitRuntime").enabled() &&
      (!Array.isArray(previous.shipKits) || previous.shipKits.some(kit =>
        kit.role === "exploration" && !kit.rung.fitCargoPlan?.length));
    if (!needsShipKitPlan && !clearedSkillBans.size && age < (queued ? REPLAN_MS : IDLE_REPLAN_MS) &&
        Number(previous.hubStationID) === hubStationID) return previous;
  }
  const demand = require("./playerBotProductionDemand");
  const policy = require("./playerBotVillagerEconomyRuntime");
  const villager = policy.enabled() && (botRun || playerAutoSupply);
  const activeQueue = getQueue(corp).filter((entry) => entry && entry.status !== "done");
  const activeQueueIDs = new Set(activeQueue.map((entry) => Number(entry.id)));
  const activeQueueTypes = new Set(activeQueue.map((entry) => Number(entry.typeID)));
  const plan = {
    corporationID: corp,
    hubStationID,
    officeID,
    plannedAt: new Date().toISOString(),
    unbuildable,
    dropped: Object.fromEntries(Object.entries((previous && previous.dropped) || {})
      .filter(([typeID, until]) => Number(until) > now && !clearedSkillBans.has(typeID))),
    jobs: ((previous && previous.jobs) || []).filter((job) => {
      if (job.industryJobID && job.status === "queued") return true;
      if (job.status === "running") return true;
      const keepStatus = job.status === "claimed" ||
        ((job.marketPurchase || (villager && job.haulerProcurement)) && job.status === "queued");
      if (!keepStatus) return false;
      if (job.reason === "queue") {
        const qid = Number(job.queueID) || 0;
        const ttype = Number(job.targetTypeID || job.target) || 0;
        if ((qid > 0 && !activeQueueIDs.has(qid)) || (ttype > 0 && !activeQueueTypes.has(ttype))) {
          return false;
        }
      }
      return true;
    }),
    targets: [],
    raw: {},
    buy: {},
    history: (previous && previous.history) || [],
    sold: (previous && previous.sold) || [],
    nextJobID: Number(previous && previous.nextJobID) || 1,
    ...(villager ? { restockMarkup: {}, decisions: [], reserve: {} } : {}),
  };
  const permitted = buildableFor(plan);
  const activities = villager
    ? require("../industry/industryStaticData").getFacilityPayloadByID(hubStationID)?.activities || {} : null;
  const isBuildable = (producer) => permitted(producer) && (!villager ||
    (producer.activity === "manufacturing" && Boolean(activities[producer.activityID])));
  const held = corpStock(corp, officeID);
  let stock = { ...held };
  try {
    const orders = deps.economy().listOpenOrdersForOwner(corp).filter(order => positive(order.station_id) === hubStationID);
    if (villager) {
      const cycles = require("./playerBotIndustryCycleRuntime").listActiveCycleRecords().filter(row =>
        Number(row.assetOwnerID) === corp && Number(row.stationID) === hubStationID);
      const shipments = (deps.operations().listActiveOperationRecords?.() || []).filter(row =>
        row.corporationID === corp && !row.saleRoute && row.miningShipment?.destinationStationID === hubStationID)
        .map(row => row.miningShipment);
      const jobs = plan.jobs.map(job => job.marketPurchase && job.status === "queued" ? { ...job, status: "claimed" } : job);
      const coverage = require("./playerBotIndustryStock").committedStock(held, jobs, orders, cycles, shipments);
      plan.incoming = coverage.incoming;
      stock = coverage.free;
      for (const [typeID, quantity] of Object.entries(coverage.incoming)) stock[typeID] = (stock[typeID] || 0) + quantity;
    } else for (const order of orders) {
      if (!order.bid) stock[order.type_id] = (stock[order.type_id] || 0) + Number(order.vol_remaining || 0);
    }
  } catch (_) { /* market unavailable: plan from hangar stock */ }
  members ||= corpMembers(corp);
  // The corporation's own build queue comes first.
  const queued = queueTargets(corp, villager || policy.isPlayerManaged(corp) ? held : stock);
  // A player corporation with auto-supply enabled plans doctrine/replenishment
  // targets after its manual build queue, matching bot-run corporations.
  let shipStock = [];
  if (botRun && !villager) {
    try { shipStock = require("./playerBotCorpShipStockRuntime").stockTargets(corp, members); } catch (_) { /* no stock targets */ }
  }
  const targets = botRun ? [...queued, ...(villager ? (options.productionTargets || [
    ...require("./playerBotStructureRuntime").operatingStockTargets(corp), ...demand.corporationTargets(members)])
    : [...shipStock, ...doctrineTargets(corp, members, stock)])] : [...queued];
  if (!botRun && playerAutoSupply) {
    targets.push(...(options.productionTargets || demand.corporationTargets(members)));
  }
  if (villager && (botRun || playerAutoSupply) && !options.productionTargets) {
    const kits = require("./playerBotShipKitRuntime");
    plan.shipKits = kits.planKits(plan, previous, members);
    const kitTargets = kits.stockTargets(plan, members);
    for (const { typeID } of kitTargets) {
      const reserved = kits.reservedStock(plan, hubStationID, typeID);
      if (reserved) stock[typeID] = Math.max(0, (stock[typeID] || 0) - reserved);
    }
    const byType = new Map(kitTargets.map(target => [target.typeID, target]));
    for (let index = targets.length - 1; index >= queued.length; index--) {
      const kitTarget = byType.get(targets[index].typeID);
      if (!kitTarget) continue;
      kitTarget.units = Math.max(kitTarget.units, targets[index].units);
      targets.splice(index, 1);
    }
    targets.splice(queued.length, 0, ...kitTargets);
  }
  const deals = require("./playerBotTradeDealsRuntime");
  const tradeDemand = new Map();
  for (const order of deals.openSellerOrdersFor(corp)) {
    const root = graph.producers.get(order.typeID);
    if (!root || !isBuildable(root)) continue;
    tradeDemand.set(order.typeID, (tradeDemand.get(order.typeID) || 0) + order.quantity - order.delivered);
  }
  targets.unshift(...Array.from(tradeDemand, ([typeID, units]) => ({ typeID, units, reason: "trade-deal" })));
  if (villager) {
    for (const target of targets) plan.reserve[target.typeID] = Math.max(plan.reserve[target.typeID] || 0, target.units);
    for (const job of plan.jobs) {
      const markup = previous?.restockMarkup?.[job.target];
      if (markup !== undefined) plan.restockMarkup[job.target] = markup;
    }
  }
  const budget = corpBalance(corp) * CORP_BUDGET_SHARE;
  const profit = botRun && !villager ? profitTarget(graph, budget, isBuildable) : null;
  if (profit) targets.push(profit);
  // The brain's hourly industry pass reads these: what the corporation still
  // needs, and a priced shortlist of products for when it needs nothing.
  plan.needs = targets.filter((target) => target.reason === "doctrine").slice(0, 8).map((target) => ({ typeID: target.typeID, units: target.units }));
  plan.shortlist = botRun ? (memory.lastShortlist || []).slice(0, 8) : [];
  const meByType = blueprintMEs(corp, officeID);
  const blueprintME = (blueprintTypeID) => meByType.get(positive(blueprintTypeID)) || 0;
  const copyRuns = new Map();
  for (const item of corpItems(corp, officeID)) {
    if (!isBlueprintItem(item)) continue;
    const state = deps.industry().getBlueprintState(item.itemID, item);
    if (!state?.original && !state?.jobID && Number(state?.runsRemaining) > 0) {
      copyRuns.set(item.typeID, (copyRuns.get(item.typeID) || 0) + Number(state.runsRemaining));
    }
  }
  const autonomous = botRun && !policy.isPlayerManaged(corp);
  // Faction buyback production (lowest priority): an autonomous corporation
  // holding faction/storyline BPC copies builds them only when its manual
  // queue is empty and the Jita buyback price clears build cost with margin.
  // Finished output joins the loot the buyback haul later collects.
  if (autonomous && !queued.length &&
      String(process.env.EVEJS_PLAYER_BOTS_FACTION_BUYBACK_PRODUCTION ?? "1").trim() !== "0") {
    try {
      const buybackPolicy = require("./playerBotMarketPolicy");
      const economy = deps.economy();
      const byBlueprint = new Map();
      for (const [productTypeID, root] of graph.producers) {
        if (root && root.blueprintTypeID) byBlueprint.set(positive(root.blueprintTypeID), { productTypeID: positive(productTypeID), root });
      }
      let bestBuyback = null;
      for (const [blueprintTypeID, runs] of copyRuns) {
        const hit = byBlueprint.get(positive(blueprintTypeID));
        if (!hit || !isBuildable(hit.root) || !buybackPolicy.isFactionBuybackType(hit.productTypeID)) continue;
        const bid = Number(economy.getJitaBidPrice && economy.getJitaBidPrice(hit.productTypeID)) || 0;
        const reference = Number(economy.getJitaReferencePrice(hit.productTypeID)) || 0;
        const buyPrice = bid > 0 ? bid : reference / 1.01;
        if (!(buyPrice > 0)) continue;
        let perRun = 1;
        try {
          perRun = Number(deps.graph().getServerGraph().blueprints.get(positive(blueprintTypeID))
            ?.activities?.manufacturing?.products?.[0]?.quantity) || 1;
        } catch (_) { perRun = 1; }
        const units = Math.min(Math.max(1, Math.trunc(runs) * perRun), 100 * perRun);
        const unitCost = estimatedBuildCost(graph, { typeID: hit.productTypeID, units }, units, isBuildable, blueprintME);
        if (!(unitCost > 0) || buyPrice < unitCost * 1.2) continue;
        const ratio = buyPrice / unitCost;
        if (!bestBuyback || ratio > bestBuyback.ratio) bestBuyback = { typeID: hit.productTypeID, units, ratio };
      }
      if (bestBuyback) targets.push({ typeID: bestBuyback.typeID, units: bestBuyback.units, reason: "buyback" });
    } catch (_) { /* the buyback target is best-effort */ }
  }
  const operatingReserve = autonomous ? (economySettings().corpMinOperatingReserveMillions ?? 20) * 1e6 : 0;
  const eligible = targets.filter(entry => (entry.reason === "trade-deal" || !(Number(plan.dropped[String(entry.typeID)]) > Date.now())) &&
    (!villager || entry.reason === "queue" || entry.reason === "buyback" || entry.units > (stock[entry.typeID] || 0)));
  const purchaseReservations = new Map();
  for (const job of plan.jobs) {
    if (!job.marketPurchase) continue;
    const key = `${job.productTypeID}:${job.marketPurchase.stationID}:${job.marketPurchase.price}`;
    purchaseReservations.set(key, (purchaseReservations.get(key) || 0) + job.units);
  }
  let budgetLeft = Math.min(budget, Math.max(0, corpBalance(corp) - operatingReserve));
  for (const target of eligible.slice(0, Math.max(MAX_TARGETS, queued.length + 2))) {
    let remaining = target.units;
    const shortage = Math.max(0, remaining - (stock[target.typeID] || 0));
    const root = graph.producers.get(target.typeID);
    const restrained = autonomous && target.reason !== "queue" && shortage > 0 && root?.blueprintTypeID &&
      !meByType.has(root.blueprintTypeID) && !blueprintPurchaseDecision(corp, root.blueprintTypeID,
        priceOf(root.blueprintTypeID)).allowed;
    if (restrained && target.reason !== "trade-deal" &&
        deals.orderFromPartnerWithBlueprint(corp, target.typeID, shortage, { blueprintTypeID: root.blueprintTypeID })?.success) {
      note(plan, `Delegated production of ${typeLabel(target.typeID)} to a trade partner.`);
      continue;
    }
    if ((villager || restrained) && target.reason !== "queue" &&
        (target.reason !== "trade-deal" || restrained)) {
      const markup = plan.restockMarkup?.[target.typeID] ?? previous?.restockMarkup?.[target.typeID] ??
        demand.lockMarkup(previous?.jobs?.filter(job => !["done", "bought", "failed"].includes(job.status)).length);
      const unitCost = restrained ? null : estimatedBuildCost(graph, target, shortage, isBuildable, blueprintME);
      if (plan.restockMarkup) plan.restockMarkup[target.typeID] = markup;
      const byQuote = new Map();
      for (const offer of shortage > 0 ? demand.landedOffers(corp, hubStationID, target.typeID, shortage, options.market) : []) {
        const key = `${target.typeID}:${offer.stationID}:${offer.price}`;
        const prior = byQuote.get(key);
        byQuote.set(key, { ...offer, key, quantity: (prior?.quantity || 0) + offer.quantity });
      }
      const offers = [...byQuote.values()].map(offer => ({
        ...offer, quantity: Math.max(0, offer.quantity - (purchaseReservations.get(offer.key) || 0)),
      }));
      const quote = demand.chooseSupply(shortage, unitCost, markup, offers);
      let buying = 0;
      for (const lot of quote.buy) {
        if (plan.jobs.length >= MAX_JOBS_PER_PLAN) break;
        const quantity = Math.min(lot.quantity, Math.floor(budgetLeft / (restrained ? lot.deliveredUnit : lot.price)));
        if (!quantity) continue;
        purchaseReservations.set(lot.key, (purchaseReservations.get(lot.key) || 0) + quantity);
        budgetLeft -= quantity * (restrained ? lot.deliveredUnit : lot.price);
        buying += quantity;
        plan.jobs.push({ id: plan.nextJobID++, target: target.typeID, productTypeID: target.typeID,
          reason: target.reason, activity: "purchase", buyInstead: true, marketPurchase: { ...lot, quantity, markup },
          units: quantity, runs: 1, status: "queued" });
      }
      remaining -= buying;
      plan.decisions?.push({ typeID: target.typeID, markup, unitCost, quantity: shortage, buy: buying,
        build: unitCost === null ? 0 : shortage - buying });
      if (restrained) continue;
    }
    const expanded = deps.graph().expand(graph, target.typeID, remaining, {
      stock,
      consumeStock: true,
      buildable: isBuildable,
      blueprintME,
      existingCopiesOnly: villager,
      takeCopyRuns(typeID, wanted) {
        const available = copyRuns.get(typeID) || 0;
        const used = Math.min(available, wanted);
        copyRuns.set(typeID, available - used);
        return used;
      },
      blueprintRuns(typeID) {
        const available = copyRuns.get(typeID) || 0;
        copyRuns.delete(typeID);
        return available;
      },
    });
    // Nothing left to build: done when the hangar covers it, otherwise it is
    // waiting on something the corporation cannot build here (bought instead).
    // Nothing left to build means the hangar covers it (done) or it waits on
    // something the corporation cannot build here (bought instead).
    if (target.reason === "queue") {
      const held = Number(stock[String(target.typeID)] || 0);
      markQueue(corp, target.queueID, expanded.jobs.length ? "building" : Object.keys(expanded.buy || {}).length || held < target.wanted ? "waiting" : "done");
    }
    if (!expanded.jobs.length) continue;
    // Expansion consumed stock; carry the remainder to the next target.
    plan.targets.push({ ...target, jobs: expanded.jobs.length });
    for (const job of expanded.jobs) {
      if (plan.jobs.length >= MAX_JOBS_PER_PLAN) break;
      if (villager && plan.jobs.some(entry => entry.haulerProcurement &&
        entry.productTypeID === job.productTypeID && entry.target === target.typeID && entry.activity === job.activity)) continue;
      plan.jobs.push({ ...job, id: plan.nextJobID++, target: target.typeID, reason: target.reason, status: "queued" });
    }
    for (const [typeID, quantity] of Object.entries(expanded.raw)) plan.raw[typeID] = (plan.raw[typeID] || 0) + quantity;
    for (const [typeID, quantity] of Object.entries(expanded.buy)) plan.buy[typeID] = (plan.buy[typeID] || 0) + quantity;
  }
  if (villager) {
    for (const decision of previous?.decisions || []) {
      if (plan.restockMarkup[decision.typeID] !== undefined && !plan.decisions.some(row => row.typeID === decision.typeID)) {
        plan.decisions.push(decision);
      }
    }
  }
  memory.demand.delete(corp);
  if (memory.prices.size > 10_000) memory.prices.clear();
  if (memory.noPlan.size > 2_000) memory.noPlan.clear();
  if (memory.demand.size > 2_000) memory.demand.clear();
  note(plan, `Planned ${plan.targets.length} target(s), ${plan.jobs.length} job(s): ${plan.targets.map((t) => `${t.units}x${t.typeID} (${t.reason})`).join(", ") || "nothing needed"}.`);
  savePlan(plan);
  return plan;
}

// Best material efficiency the corp holds per blueprint type.
function blueprintMEs(corporationID, officeID) {
  const best = new Map();
  for (const item of corpItems(corporationID, officeID)) {
    if (!isBlueprintItem(item)) continue;
    const state = deps.industry().getBlueprintState(item.itemID, item);
    const me = Number(state && state.materialEfficiency) || 0;
    best.set(positive(item.typeID), Math.max(best.get(positive(item.typeID)) || 0, me));
  }
  return best;
}

// What the corporation's plan still needs of each raw kind, after stock.
// Cached for a minute: the director asks for every miner and patroller.
function rawDemand(corporationID) {
  const key = positive(corporationID);
  const cached = memory.demand.get(key);
  if (cached && Date.now() - cached.at < 60_000) return cached.value;
  const value = computeRawDemand(key);
  memory.demand.set(key, { at: Date.now(), value });
  return value;
}

function computeRawDemand(corporationID) {
  const plan = getPlan(corporationID);
  if (!plan || !(plan.jobs || []).some((job) => job.status !== "done" && job.status !== "bought")) return {};
  const stock = corpStock(plan.corporationID, plan.officeID);
  const grouped = deps.graph().groupLeaves(deps.graph().getServerGraph(), plan.raw);
  const out = {};
  for (const [kind, leaves] of Object.entries(grouped)) {
    for (const [typeID, quantity] of Object.entries(leaves)) {
      const missing = quantity - (Number(stock[typeID]) || 0);
      if (missing > 0) {
        out[kind] ||= {};
        out[kind][typeID] = missing;
      }
    }
  }
  return out;
}

// True when a corp's plan wants what this kind of work delivers.
function wantsDelivery(corporationID, operationKind) {
  const demand = rawDemand(corporationID);
  const LEAF = deps.graph().LEAF;
  if (operationKind === "mine") return Boolean(demand[LEAF.MINERAL] || demand[LEAF.ICE]);
  if (operationKind === "pi-collect") return Boolean(demand[LEAF.PLANETARY]);
  return false;
}

function hasWork(corporationID) {
  if (!enabled()) return false;
  let plan = null;
  try { plan = planCorporation(corporationID); } catch (error) {
    memory.planErrors = memory.planErrors || new Map();
    memory.planErrors.set(positive(corporationID), String(error && (error.stack || error.message) || error).split("\n").slice(0, 2).join(" ").slice(0, 240));
    memory.noPlan.set(positive(corporationID), Date.now() + IDLE_REPLAN_MS);
    return false;
  }
  const now = Date.now();
  return Boolean(plan && (plan.needsOffice || plan.jobs.some(job =>
    (!job.haulerProcurement && job.status === "queued" && Number(job.retryAt || 0) <= now) ||
    (job.status === "running" && job.industryJobID && Number(job.deliveryRetryAt || 0) <= now))));
}

// ---------------------------------------------------------------- job queue

function characterMeetsJobSkills(characterID, job) {
  let blueprint;
  try {
    const staticData = deps.industryStaticData();
    blueprint = (staticData.getBlueprintByTypeID || staticData.getBlueprintDefinitionByTypeID)
      .call(staticData, job.blueprintTypeID);
  } catch (_) { /* Static data can be absent in an isolated runtime. */ }
  const skills = blueprint?.activities?.[job.activity]?.skills || [];
  if (!skills.length) return { ok: true, missing: [] };
  const skillMap = deps.skillState().getCharacterSkillMap(characterID);
  const missing = skills.filter(({ typeID, level }) => {
    const record = skillMap?.get ? skillMap.get(typeID) : skillMap?.[typeID];
    return (Number(record?.trainedSkillLevel ?? record?.skillLevel) || 0) < level;
  });
  return { ok: missing.length === 0, missing, hasRequirements: true };
}

function findClaimableJob(plan, characterID, haulOnly, recordSkills = false) {
  const closed = (job) => ["done", "bought", "failed"].includes(job.status);
  const pending = new Set(plan.jobs.filter((job) => !closed(job))
    .map((job) => job.productTypeID));
  for (const job of plan.jobs) {
    if (job.status !== "queued" || job.industryJobID || Number(job.retryAt || 0) > Date.now()) continue;
    if (Boolean(job.haulerProcurement) !== haulOnly) continue;
    // Inputs another open job makes must be finished first.
    const blocked = (job.materials || []).some((material) => pending.has(material.typeID) &&
      plan.jobs.some((other) => other !== job && other.productTypeID === material.typeID && !closed(other)));
    if (blocked) continue;
    if (job.activity === "manufacturing" && plan.jobs.some((other) => !closed(other) &&
        other.activity === "invention" && other.productTypeID === job.blueprintTypeID)) continue;
    if (!haulOnly) {
      const check = characterMeetsJobSkills(characterID, job);
      if (!check.ok) {
        if (recordSkills) job.missingSkills = check.missing;
        continue;
      }
    }
    return job;
  }
  return null;
}

function claimJob(plan, characterID, haulOnly = false) {
  const job = findClaimableJob(plan, characterID, haulOnly, true);
  if (!job) return null;
  if (!haulOnly) delete job.missingSkills;
  job.status = "claimed";
  job.claimedBy = positive(characterID);
  job.claimedAt = Date.now();
  savePlan(plan);
  return job;
}

function releaseJob(plan, job, status, message) {
  job.status = status;
  job.error = message ? String(message).slice(0, 240) : null;
  if (status === "queued") {
    job.claimedBy = null;
    const isHandoff = message && /awaiting a corporation trader|delivered the order/i.test(message);
    if (message && !isHandoff && !(Number(job.retryAt || 0) > Date.now())) {
      job.retryAt = Date.now() + 10 * 60_000;
    }
  }
  note(plan, `Job ${job.id} (${job.activity} ${job.productTypeID}x${job.runs}) ${status}${message ? `: ${message}` : ""}.`);
  savePlan(plan);
}

// Buy the item while production is blocked.
function markUnbuildable(plan, job, reason, duration = UNBUILDABLE_MS) {
  plan.unbuildable ||= {};
  const ban = { until: Date.now() + duration, skill: duration === SKILL_UNBUILDABLE_MS };
  // Research and copies are optional: skip them and build unresearched.
  if (job.science) {
    releaseJob(plan, job, "done", `skipped (${reason})`);
    return;
  }
  // A blueprint that cannot be invented makes what it builds unbuildable.
  if (job.activity === "invention") {
    for (const other of plan.jobs) {
      if (other.blueprintTypeID !== job.productTypeID || other.status !== "queued") continue;
      plan.unbuildable[String(other.productTypeID)] = ban;
      other.buyInstead = true;
    }
    releaseJob(plan, job, "done", `cannot invent here (${reason}); buying the product instead`);
    return;
  }
  plan.unbuildable[String(job.productTypeID)] = ban;
  job.buyInstead = true;
  releaseJob(plan, job, "queued", `cannot be built here (${reason}); buying it instead`);
}

// ---------------------------------------------------------------- inventory helpers

function moveToIndustry(plan, item, quantity, receipt) {
  const flagID = FLAG_CORP_HANGAR_1 + INDUSTRY_DIVISION - 1;
  if (positive(item.ownerID) === plan.corporationID && positive(item.locationID) === plan.officeID &&
      Number(item.flagID) === flagID) return true;
  const result = deps.itemStore().transferItemToOwnerLocationIdempotent(
    Number(item.itemID), plan.corporationID, plan.officeID, flagID,
    quantity && quantity < units(item) ? quantity : null,
    { receiptKey: `playerbot-industry:${receipt}:${item.itemID}`, fingerprint: { itemID: Number(item.itemID), corporationID: plan.corporationID, locationID: plan.officeID, flagID } },
  );
  return Boolean(result && result.success);
}

function industryUnits(plan, typeID) {
  return corpItems(plan.corporationID, plan.officeID, FLAG_CORP_HANGAR_1 + INDUSTRY_DIVISION - 1)
    .filter((item) => positive(item.typeID) === positive(typeID) && !(item.singleton && isBlueprintItem(item)))
    .reduce((sum, item) => sum + units(item), 0);
}

// Pull a material into division 3 from the corp's other divisions and the
// builder's own hangar at headquarters. Returns units still missing.
function gather(plan, bot, typeID, wanted, receipt) {
  let missing = wanted - industryUnits(plan, typeID);
  if (missing <= 0) return 0;
  const playerManaged = require("./playerBotVillagerEconomyRuntime").isPlayerManaged(plan.corporationID);
  const sources = playerManaged
    ? corpItems(plan.corporationID, plan.officeID).filter(item => [115, 116, 119].includes(Number(item.flagID)))
    : [
    ...corpItems(plan.corporationID, plan.officeID).filter((item) => Number(item.flagID) !== FLAG_CORP_HANGAR_1 + INDUSTRY_DIVISION - 1),
    ...deps.itemStore().listCharacterItems(bot.characterID, { locationID: plan.hubStationID, flagID: deps.itemStore().ITEM_FLAGS.HANGAR }),
  ];
  for (const item of sources) {
    if (positive(item.typeID) !== positive(typeID) || (item.singleton && isBlueprintItem(item))) continue;
    if (missing <= 0) break;
    const take = Math.min(missing, units(item));
    if (moveToIndustry(plan, item, take, `${receipt}:${typeID}`)) missing -= take;
  }
  return Math.max(0, missing);
}

// Blueprints the builder bought land in its own hangar: file them with the corp.
function adoptPersonalBlueprints(plan, bot, blueprintTypeID, receipt) {
  if (require("./playerBotVillagerEconomyRuntime").isPlayerManaged(plan.corporationID)) return;
  const items = deps.itemStore().listCharacterItems(bot.characterID, { locationID: plan.hubStationID, flagID: deps.itemStore().ITEM_FLAGS.HANGAR })
    .filter((item) => positive(item.typeID) === positive(blueprintTypeID));
  for (const item of items) moveToIndustry(plan, item, null, `adopt:${receipt}`);
}

// Corporation blueprints of a type at headquarters, best first.
function corpBlueprints(plan, blueprintTypeID) {
  const flagID = require("./playerBotVillagerEconomyRuntime").isPlayerManaged(plan.corporationID)
    ? FLAG_CORP_HANGAR_1 + INDUSTRY_DIVISION - 1 : null;
  return corpItems(plan.corporationID, plan.officeID, flagID)
    .filter((item) => positive(item.typeID) === positive(blueprintTypeID))
    .map((item) => ({ item, state: deps.industry().getBlueprintState(item.itemID, item) || {} }))
    .filter((entry) => !entry.state.jobID && (entry.state.original === true || Number(entry.state.runsRemaining) > 0 || entry.state.relic === true))
    .sort((left, right) => (Number(right.state.materialEfficiency) || 0) - (Number(left.state.materialEfficiency) || 0) ||
      Number(right.state.original === true) - Number(left.state.original === true));
}

// ---------------------------------------------------------------- funding and buying

async function advanceFunds(plan, bot, amount, kit, operation) {
  const needed = Math.ceil(amount - personalBalance(bot));
  if (needed <= 0) return true;
  const ceo = ceoBot(plan.corporationID);
  if (!ceo || positive(ceo.characterID) === positive(bot.characterID)) return false;
  if (corpBalance(plan.corporationID) < needed * 1.1) return false;
  try {
    await deps.account().Handle_GiveCashFromCorpAccount(
      [Number(bot.characterID), needed, 999 + WALLET_DIVISION],
      deps.space().getActorSession(ceo),
      { reason: `Industry advance for job ${operation.chainJobID || ""}`.slice(0, 100) },
    );
    kit.record(operation, `Corp advanced ${needed.toLocaleString("en-US")} ISK for industry inputs.`);
    return true;
  } catch (error) {
    kit.record(operation, `Corp advance refused: ${String(error && error.message || error).slice(0, 160)}.`);
    return false;
  }
}

function personalBalance(bot) {
  return Number(require("../account/walletState").getCharacterWallet(bot.characterID)?.balance) || 0;
}

// Buy at the bot's current station, up to the market limits per call.
async function buyHere(bot, typeID, quantity, checkLot) {
  const trade = deps.trade();
  let bought = 0;
  let spent = 0;
  let remaining = quantity;
  for (let attempt = 0; attempt < 5 && remaining > 0; attempt += 1) {
    const quote = await trade.readQuote(bot.characterName, typeID).catch(() => ({ success: false }));
    const ask = quote && quote.success && quote.bestAsk;
    if (!ask) break;
    const price = Number(ask.price);
    const batch = Math.max(1, Math.min(remaining, Number(ask.quantity) || remaining, trade.MAX_TRADE_QUANTITY || 1_000_000_000,
      Math.floor(900_000_000 / Math.max(0.01, price))));
    const limit = Math.round(price * 1.02 * 100) / 100;
    if (!checkLot(batch * limit)) break;
    const result = await trade.buy(bot.characterName, typeID, batch, limit);
    if (!result || !result.success || !result.bought) break;
    bought += result.bought;
    spent += Number(result.spent) || 0;
    remaining -= result.bought;
  }
  return { bought, spent };
}

// ---------------------------------------------------------------- industry jobs

function filetimeToMs(value) {
  try { return Number(BigInt(String(value)) / 10_000n) - 11_644_473_600_000; } catch (_) { return 0; }
}

function buildRequest(plan, bot, job, blueprint) {
  const industry = deps.industry();
  const session = deps.space().getActorSession(bot);
  const flagID = FLAG_CORP_HANGAR_1 + INDUSTRY_DIVISION - 1;
  const locations = industry.resolveFacilityLocations(plan.hubStationID, plan.corporationID, blueprint, session) || [];
  const location = locations.find((entry) => Number(entry && entry.flagID) === flagID &&
    positive(entry && entry.ownerID) === plan.corporationID && entry.canTake !== false);
  if (!location) return { success: false, accessDenied: true, message: `no access to corporation hangar ${INDUSTRY_DIVISION} at ${plan.hubStationID}` };
  const request = {
    blueprintID: Number(blueprint.itemID),
    blueprintTypeID: Number(blueprint.typeID),
    activityID: job.activityID,
    facilityID: plan.hubStationID,
    solarSystemID: Number(session.solarsystemid2 || session.solarsystemid) || 0,
    characterID: Number(bot.characterID),
    corporationID: plan.corporationID,
    account: [plan.corporationID, 999 + WALLET_DIVISION],
    runs: Math.max(1, Math.trunc(job.runs)),
    cost: 0,
    tax: 0,
    time: 0,
    materials: {},
    inputLocation: location,
    outputLocation: location,
    licensedRuns: job.licensedRuns || 1,
    productTypeID: Number(job.productTypeID) || 0,
  };
  const quote = industry.quoteIndustryJob(session, request);
  if (!quote || quote.success !== true) {
    const errors = (quote && (quote.errors || quote.data && quote.data.errors)) || [];
    const codes = errors.map((error) => Number(error && (error.code ?? (Array.isArray(error) ? error[0] : error))) || 0);
    return { success: false, codes, message: `quote refused${codes.length ? ` (codes ${codes.join(", ")})` : quote && quote.errorMsg ? ` (${quote.errorMsg})` : ""}` };
  }
  return { success: true, session, request, quote: quote.quote || quote.data };
}

// Science jobs the plan inserts ahead of a job that needs them.
function scienceJob(plan, base, fields) {
  const job = { ...base, ...fields, id: plan.nextJobID++, status: "queued", materials: [], science: true };
  const index = plan.jobs.indexOf(base);
  plan.jobs.splice(Math.max(0, index), 0, job);
  return job;
}

// Make sure the blueprint this job runs on is in division 3. Returns
// { blueprint } or a step result (buying, waiting for science).
async function prepareBlueprint(plan, bot, job, operation, kit) {
  const graph = deps.graph();
  const industry = deps.industry();
  if (job.activity === "invention" && job.sourceIsRelic) {
    const relics = corpBlueprints(plan, job.blueprintTypeID);
    if (relics.length) return { blueprint: industry.getBlueprintByItemID(relics[0].item.itemID) || relics[0].item };
    return { missing: [{ typeID: job.blueprintTypeID, quantity: job.runs }] };
  }
  const blueprintTypeID = job.blueprintTypeID;
  adoptPersonalBlueprints(plan, bot, blueprintTypeID, job.id);
  const owned = corpBlueprints(plan, blueprintTypeID);
  const source = graph.blueprintSource(graph.getServerGraph(), blueprintTypeID);
  if (job.activity === "invention") {
    // Invention runs on a copy; copy the original first.
    const copy = owned.find((entry) => entry.state.original !== true && Number(entry.state.runsRemaining) > 0);
    if (copy) {
      for (const entry of [copy]) moveToIndustry(plan, entry.item, null, `bpc:${job.id}`);
      return { blueprint: industry.getBlueprintByItemID(copy.item.itemID) || copy.item };
    }
    if (owned.some((entry) => entry.state.original === true) && !job.copyQueued) {
      job.copyQueued = true;
      const definition = graph.getServerGraph().blueprints.get(blueprintTypeID) || {};
      const limit = Math.max(1, Number(definition.maxProductionLimit) || job.runs);
      scienceJob(plan, job, { activity: "copying", activityID: 5, productTypeID: blueprintTypeID, runs: 1, licensedRuns: Math.min(job.runs, limit) });
      job.status = "queued";
      job.claimedBy = null;
      savePlan(plan);
      return { requeued: "copy the original for invention" };
    }
    if (!owned.length) return { missing: [{ typeID: blueprintTypeID, quantity: 1, blueprint: true }] };
    const copyOpen = plan.jobs.some((other) => other.activity === "copying" && other.productTypeID === blueprintTypeID &&
      ["queued", "claimed", "running"].includes(other.status));
    if (!copyOpen) {
      markUnbuildable(plan, job, "no copy could be made for invention");
      return { requeued: "no copy for invention" };
    }
    return { requeued: "waiting for the copy" };
  }
  if (job.science) {
    const original = owned.find((entry) => entry.state.original === true);
    if (original) {
      moveToIndustry(plan, original.item, null, `bpo:${job.id}`);
      return { blueprint: industry.getBlueprintByItemID(original.item.itemID) || original.item };
    }
    return { missing: [{ typeID: blueprintTypeID, quantity: 1, blueprint: true }] };
  }
  if (owned.length) {
    const best = owned[0];
    // Full science: research an original before building with it (skip at 1x real-time speed so manufacturing isn't blocked for days).
    if (job.activity === "manufacturing" && best.state.original === true && speed() > 1 &&
        require("../industry/industryStaticData").getFacilityPayloadByID(plan.hubStationID)?.activities?.[4] &&
        (Number(best.state.materialEfficiency) || 0) < TARGET_ME && !job.researchQueued && source.kind === "market") {
      job.researchQueued = true;
      const levels = Math.min(RESEARCH_LEVELS_PER_JOB, TARGET_ME - (Number(best.state.materialEfficiency) || 0));
      scienceJob(plan, job, { activity: "research_material", activityID: 4, productTypeID: blueprintTypeID, runs: levels });
      job.status = "queued";
      job.claimedBy = null;
      savePlan(plan);
      return { requeued: "research the original first" };
    }
    moveToIndustry(plan, best.item, null, `bp:${job.id}`);
    return { blueprint: industry.getBlueprintByItemID(best.item.itemID) || best.item };
  }
  if (require("./playerBotVillagerEconomyRuntime").enabled() &&
      plan.jobs.some(entry => entry !== job && entry.blueprintTypeID === blueprintTypeID && entry.status === "running")) {
    job.retryAt = Date.now() + STEP_MS;
    releaseJob(plan, job, "queued", "waiting for the corporation blueprint already in use");
    return { requeued: "waiting for the existing blueprint" };
  }
  if (source.kind === "invention") return { requeued: "waiting for invention" };
  return { missing: [{ typeID: blueprintTypeID, quantity: 1, blueprint: true }] };
}

// ---------------------------------------------------------------- the operation
//
// A builder keeps up to SLOTS jobs running at once, the way a player fills
// their job slots: claim, prepare and install until the slots are full, then
// look after the running jobs, delivering each as it finishes.

const SLOTS = 5;
const UNBUILDABLE_CODES = new Set([10, 12, 15, 21, 30, 33, 34, 41, 48]);
const ROLE_CODES = new Set([13, 20, 22, 43]);

async function advance(operation, bot, kit) {
  if (!enabled()) return kit.finish(operation, "Industry chains are turned off.");
  const plan = planCorporation(operation.corporationID);
  if (!plan) return kit.finish(operation, "The corporation has no industry plan (no headquarters office).");
  operation.hubStationID = plan.hubStationID;
  operation.runningJobs = Array.isArray(operation.runningJobs) ? operation.runningJobs : [];
  noteBuilder(plan.corporationID, bot.characterID);

  if (plan.needsOffice) {
    const step = await kit.travelToStation(operation, bot, plan.hubStationID);
    if (step) return step;
    const office = await deps.hangars().ensureOffice(bot, plan.corporationID, plan.hubStationID, { anyMember: true });
    if (!office) {
      memory.officeFailedAt = memory.officeFailedAt || new Map();
      memory.officeFailedAt.set(plan.corporationID, Date.now());
      memory.noPlan.delete(plan.corporationID);
      return kit.finish(operation, `Could not open the corporation office at engineering complex ${plan.hubStationID}; building at headquarters for now and trying again in an hour.`);
    }
    kit.record(operation, `Opened the corporation office at engineering complex ${plan.hubStationID}; the industry hub is here now.`);
    memory.noPlan.delete(plan.corporationID);
    operation.stage = "claim";
    kit.save(operation);
    return { delayMs: 5_000 };
  }

  if (operation.stage === "corporate-procure") return advanceCorporatePurchase(operation, bot, kit, plan);
  if (operation.stage === "procure") {
    if (require("./playerBotVillagerEconomyRuntime").isPlayerManaged(plan.corporationID)) {
      return startProcure(operation, kit, operation.procure || []);
    }
    return procure(operation, bot, kit, plan);
  }

  if (operation.stage === "to-hub") {
    const step = await kit.travelToStation(operation, bot, plan.hubStationID);
    if (step) return step;
    ensureBuilderRoles(bot);
    operation.stage = "claim";
    kit.save(operation);
  }

  const job = operation.chainJobID ? plan.jobs.find((entry) => entry.id === operation.chainJobID) : null;
  if (operation.stage !== "claim" && !job) {
    operation.stage = "claim";
    operation.chainJobID = null;
  }

  if (operation.stage === "claim") {
    if (operation.haulOnly) {
      const shipment = claimJob(plan, bot.characterID, true);
      if (!shipment) return kit.finish(operation, "No corporation procurement shipment is waiting.");
      operation.chainJobID = shipment.id;
      return startProcure(operation, kit, shipment.haulerProcurement.map(item => ({ ...item })));
    }
    adoptOrphanedJobs(operation, plan, bot);
    const soonest = serviceRunningJobs(operation, bot, kit, plan);
    const shiftOver = Number(operation.jobsDone || 0) >= JOBS_PER_OPERATION;
    const slotsFull = operation.runningJobs.length >= SLOTS || Number(operation.slotsFullUntil || 0) > Date.now();
    const next = shiftOver || slotsFull ? null : claimJob(plan, bot.characterID);
    if (!next) {
      if (operation.runningJobs.length) return { delayMs: Math.min(WAIT_MS * 5, Math.max(STEP_MS, soonest - Date.now())) };
      return sellFinished(operation, bot, kit, plan);
    }
    operation.chainJobID = next.id;
    operation.stage = next.buyInstead ? "buy-instead" : "prepare";
    kit.record(operation, `Claimed job ${next.id}: ${next.activity} ${next.productTypeID} x${next.runs} for ${next.reason}.`);
    kit.save(operation);
    return { delayMs: STEP_MS };
  }

  if (operation.stage === "buy-instead") {
    if (job.marketPurchase) return startProcure(operation, kit, [{
      typeID: job.productTypeID, quantity: job.marketPurchase.quantity, lot: job.marketPurchase,
    }]);
    const missing = gather(plan, bot, job.productTypeID, Math.max(1, Number(job.units) || job.runs * (Number(job.outputPerRun) || 1)), `buy:${job.id}`);
    if (missing > 0) return startProcure(operation, kit, [{ typeID: job.productTypeID, quantity: missing }]);
    releaseJob(plan, job, "bought", "bought instead of built");
    return nextJob(operation, kit);
  }

  if (operation.stage === "prepare") {
    const prepared = await prepareBlueprint(plan, bot, job, operation, kit);
    if (prepared.requeued) {
      kit.record(operation, `Job ${job.id}: ${prepared.requeued}.`);
      return nextJob(operation, kit, false);
    }
    const missing = [...(prepared.missing || [])];
    for (const material of job.materials || []) {
      const short = gather(plan, bot, material.typeID, material.quantity, `mat:${job.id}`);
      if (short > 0) missing.push({ typeID: material.typeID, quantity: short });
    }
    if (missing.length) return startProcure(operation, kit, missing);
    return install(operation, bot, kit, plan, job, prepared.blueprint);
  }

  return nextJob(operation, kit);
}

async function install(operation, bot, kit, plan, job, blueprint) {
  const state = deps.industry().getBlueprintState(blueprint.itemID, blueprint) || {};
  // Invention runs on a copy: no more runs than the copy has.
  if (job.activity === "invention" && !job.sourceIsRelic && Number(state.runsRemaining) > 0) {
    job.runs = Math.max(1, Math.min(job.runs, Number(state.runsRemaining)));
  }
  if (job.activity === "manufacturing" && state.original === false &&
      Number(state.runsRemaining) > 0 && job.runs > state.runsRemaining) {
    const total = job.runs;
    const originalMaterials = job.materials || [];
    job.runs = Number(state.runsRemaining);
    const remainder = { ...job, id: plan.nextJobID++, runs: total - job.runs, status: "queued", claimedBy: null };
    const portion = (runs) => originalMaterials.map(material => ({
      ...material, quantity: Math.ceil(material.quantity * runs / total),
    }));
    job.materials = portion(job.runs);
    remainder.materials = portion(remainder.runs);
    plan.jobs.splice(plan.jobs.indexOf(job) + 1, 0, remainder);
    savePlan(plan);
  }
  const built = buildRequest(plan, bot, job, blueprint);
  if (!built.success) {
    const codes = built.codes || [];
    kit.record(operation, `Job ${job.id} could not be quoted: ${built.message}.`);
    if ((built.accessDenied || codes.some((code) => ROLE_CODES.has(code))) &&
        require("./playerBotVillagerEconomyRuntime").isPlayerManaged(plan.corporationID)) {
      releaseJob(plan, job, "queued", built.message);
      return kit.finish(operation, "The queued job needs corporation industry permissions.");
    }
    if (codes.includes(31)) {
      operation.slotsFullUntil = Date.now() + WAIT_MS * 5;
      releaseJob(plan, job, "queued", "job slots are full");
    } else if (codes.includes(38) && job.runs > 1) {
      // Too long for one job: split it.
      const half = Math.ceil(job.runs / 2);
      const rest = { ...job, id: plan.nextJobID++, runs: job.runs - half, status: "queued", claimedBy: null,
        materials: (job.materials || []).map((material) => ({ ...material, quantity: Math.ceil(material.quantity * (job.runs - half) / job.runs) })) };
      job.materials = (job.materials || []).map((material) => ({ ...material, quantity: Math.ceil(material.quantity * half / job.runs) }));
      job.runs = half;
      plan.jobs.splice(plan.jobs.indexOf(job) + 1, 0, rest);
      releaseJob(plan, job, "queued", "split into shorter jobs");
    } else if (codes.some((code) => ROLE_CODES.has(code)) && !job.roleRetry) {
      job.roleRetry = true;
      ensureBuilderRoles(bot);
      releaseJob(plan, job, "queued", built.message);
    } else if (codes.includes(19)) {
      releaseJob(plan, job, "queued", "the corporation wallet cannot cover the job fee");
      operation.slotsFullUntil = Date.now() + WAIT_MS * 10;
    } else {
      job.failures = Number(job.failures || 0) + 1;
      const hardFailure = codes.some((code) => UNBUILDABLE_CODES.has(code));
      const skillFailure = !hardFailure && (codes.includes(39) || codes.includes(5));
      if (skillFailure || hardFailure || job.failures >= 3) {
        markUnbuildable(plan, job, built.message, skillFailure ? SKILL_UNBUILDABLE_MS : UNBUILDABLE_MS);
      } else {
        releaseJob(plan, job, "queued", built.message);
      }
    }
    return nextJob(operation, kit, false);
  }
  job.unpaidInstallFee = Number(built.quote?.totalCost) || 0;
  if (job.unpaidInstallFee > 0) savePlan(plan);
  let installed;
  try {
    installed = await deps.industry().installIndustryJob(built.session, built.request);
  } catch (error) {
    releaseJob(plan, job, "queued", `install refused: ${String(error && error.message || error).slice(0, 160)}`);
    return nextJob(operation, kit, false);
  }
  const jobID = positive(installed && installed.data && installed.data.jobID);
  if (!jobID) {
    releaseJob(plan, job, "queued", "install returned no job");
    return nextJob(operation, kit, false);
  }
  delete job.unpaidInstallFee;
  job.status = "running";
  job.industryJobID = jobID;
  savePlan(plan);
  operation.runningJobs = [...operation.runningJobs.filter((id) => id !== job.id), job.id];
  kit.record(operation, `Installed ${job.activity} job ${jobID} (${job.productTypeID} x${job.runs}).`);
  operation.chainJobID = null;
  operation.stage = "claim";
  kit.save(operation);
  return { delayMs: STEP_MS };
}

// Finish and deliver running jobs that are due; returns when the next is due.
function serviceRunningJobs(operation, bot, kit, plan) {
  let soonest = Date.now() + WAIT_MS * 5;
  const keep = [];
  const industry = deps.industry();
  for (const planJobID of operation.runningJobs) {
    const job = plan.jobs.find((entry) => entry.id === planJobID);
    if (!job) continue;
    const jobID = job.industryJobID;
    const industryJob = jobID ? industry.getJobByID(jobID) : null;
    if (!industryJob && !jobID) {
      releaseJob(plan, job, "queued", "No industry job was installed");
      continue;
    }
    const status = Number(industryJob?.status);
    if (status === 102 || status === 103) {
      delete job.industryJobID;
      delete job.deliveryRetryAt;
      releaseJob(plan, job, "queued", "industry job was cancelled");
      continue;
    }
    if (status >= 100) {
      finishJob(operation, kit, plan, job);
      continue;
    }
    keep.push(planJobID);
    const retryAt = Number(job.deliveryRetryAt || 0);
    if (Date.now() < retryAt) {
      soonest = Math.min(soonest, retryAt);
      continue;
    }
    if (!industryJob) {
      deferDelivery(plan, job, "Original industry job could not be read");
      continue;
    }
    if (status === 1) {
      const start = filetimeToMs(industryJob.startDate);
      const end = filetimeToMs(industryJob.endDate);
      const fastEnd = start + Math.max(0, end - start) / speed();
      if (Date.now() < fastEnd) {
        soonest = Math.min(soonest, fastEnd);
        continue;
      }
      industry.markIndustryJobReady(jobID);
    }
    if (status === 2) continue;
    let message = "Delivery did not complete";
    try {
      const delivered = industry.deliverIndustryJob(deps.space().getActorSession(bot), jobID);
      if (delivered?.success === true) {
        keep.pop();
        finishJob(operation, kit, plan, job);
        continue;
      }
      message = delivered?.errorMsg || message;
    } catch (error) {
      if (Number(industry.getJobByID(jobID)?.status) === 101) {
        keep.pop();
        finishJob(operation, kit, plan, job);
        continue;
      }
      message = deps.space().describeError?.(error) || String(error?.message || error?.errorMsg || error);
    }
    deferDelivery(plan, job, message);
  }
  if (keep.length !== operation.runningJobs.length) {
    operation.runningJobs = keep;
    kit.save(operation);
  }
  deliverOrphanedCorpJobs(operation, bot, kit, plan);
  return soonest;
}

// Deliver any finished corporation industry jobs that lost their plan.jobs link
// (or whose installer stopped running), freeing both finished goods and locked BPOs.
function deliverOrphanedCorpJobs(operation, bot, kit, plan) {
  const industry = deps.industry();
  if (typeof industry.listJobsByOwner !== "function") return 0;
  memory.orphanDeliveryRetry ||= new Map();
  const activeRunIDs = new Set(
    (operation.runningJobs || [])
      .map((planJobID) => plan.jobs.find((entry) => entry.id === planJobID)?.industryJobID)
      .filter(Boolean)
      .map(positive),
  );
  const now = Date.now();
  let deliveredCount = 0;
  let corpJobs = [];
  try {
    corpJobs = industry.listJobsByOwner(plan.corporationID, false) || [];
  } catch (_) {
    return 0;
  }
  for (const industryJob of corpJobs) {
    const jobID = positive(industryJob?.jobID);
    if (!jobID || activeRunIDs.has(jobID)) continue;
    const rawStatus = Number(industryJob.status);
    if (rawStatus >= 100 || rawStatus === 2) continue;
    if (now < Number(memory.orphanDeliveryRetry.get(jobID) || 0)) continue;
    const liveStatus = typeof industry.getJobStatus === "function" ? Number(industry.getJobStatus(industryJob)) : rawStatus;
    if (liveStatus === 2 || liveStatus >= 100) continue;
    if (liveStatus === 1) {
      const start = filetimeToMs(industryJob.startDate);
      const end = filetimeToMs(industryJob.endDate);
      const fastEnd = start + Math.max(0, end - start) / speed();
      if (now < fastEnd) continue;
      try { industry.markIndustryJobReady(jobID); } catch (_) { /* deliver will validate */ }
    }
    const tryDeliver = (pilot) => {
      try {
        const res = industry.deliverIndustryJob(deps.space().getActorSession(pilot), jobID);
        return res?.success === true;
      } catch (_) {
        return Number(industry.getJobByID?.(jobID)?.status) === 101;
      }
    };
    let ok = tryDeliver(bot);
    if (!ok && positive(industryJob.installerID) && positive(industryJob.installerID) !== positive(bot.characterID)) {
      const installerBot = deps.bots().getBotByCharacterID?.(positive(industryJob.installerID));
      if (installerBot) ok = tryDeliver(installerBot);
    }
    if (ok) {
      memory.orphanDeliveryRetry.delete(jobID);
      deliveredCount += 1;
      const matched = (plan.jobs || []).find((entry) => positive(entry.industryJobID) === jobID && entry.status !== "done");
      if (matched) {
        finishJob(operation, kit, plan, matched);
      } else {
        memory.demand.delete(plan.corporationID);
        operation.jobsDone = Number(operation.jobsDone || 0) + 1;
        kit.record(operation, `Delivered orphaned corporation job ${jobID} (${industryJob.productTypeID} x${industryJob.runs}).`);
      }
    } else {
      memory.orphanDeliveryRetry.set(jobID, now + 10 * 60_000);
    }
  }
  return deliveredCount;
}

function deferDelivery(plan, job, message) {
  job.deliveryRetryAt = Date.now() + 10 * 60_000;
  releaseJob(plan, job, "running", `Delivery of original job ${job.industryJobID}: ${message}`);
}

// Jobs left behind by a builder whose shift ended: running ones are looked
// after by whoever comes next; stale claims go back to the queue.
function adoptOrphanedJobs(operation, plan, bot) {
  const now = Date.now();
  let changed = false;
  for (const job of plan.jobs) {
    if (operation.runningJobs.includes(job.id)) continue;
    const mine = positive(job.claimedBy) === positive(bot.characterID);
    const stale = now - Number(job.claimedAt || 0) > 2 * 60 * 60_000;
    if ((job.status === "running" || (job.status === "queued" && job.industryJobID)) && (mine || stale)) {
      job.status = "running";
      job.claimedBy = positive(bot.characterID);
      job.claimedAt = now;
      operation.runningJobs.push(job.id);
      changed = true;
    } else if (job.status === "claimed" && job.id !== operation.chainJobID && (mine || stale)) {
      job.status = "queued";
      job.claimedBy = null;
      changed = true;
    }
  }
  if (changed) savePlan(plan);
}

function finishJob(operation, kit, plan, job) {
  delete job.deliveryRetryAt;
  releaseJob(plan, job, "done");
  memory.demand.delete(plan.corporationID);
  operation.jobsDone = Number(operation.jobsDone || 0) + 1;
  kit.record(operation, `Delivered job ${job.industryJobID}: ${job.activity} ${job.productTypeID} x${job.runs}.`);
}

function nextJob(operation, kit, done = true) {
  operation.chainJobID = null;
  operation.stage = "claim";
  if (!done) operation.idlePasses = Number(operation.idlePasses || 0) + 1;
  kit.save(operation);
  return { delayMs: STEP_MS };
}

// ---------------------------------------------------------------- procurement

function startProcure(operation, kit, items) {
  if (require("./playerBotVillagerEconomyRuntime").isPlayerManaged(operation.corporationID) &&
      String(process.env.EVEJS_PLAYER_BOTS_PLAYER_CORP_BUY_INPUTS || "0").trim() !== "1") {
    const plan = getPlan(operation.corporationID);
    const job = plan?.jobs.find((entry) => entry.id === operation.chainJobID && entry.status === "claimed");
    const missing = items.filter((item) => item.quantity > 0).map((item) => `${item.quantity}x${item.typeID}`).join(", ");
    const message = missing ? `The corporation's Industry division needs ${missing} from the player.`
      : "The corporation's Industry division needs player-provided inputs.";
    if (job) releaseJob(plan, job, "queued", message);
    return kit.finish(operation, message);
  }
  operation.procure = items.map((item) => ({ typeID: positive(item.typeID), quantity: Math.ceil(item.quantity),
    blueprint: item.blueprint === true, ...(item.lot ? { lot: item.lot } : {}) }));
  const allowPlayerCorpBuy = String(process.env.EVEJS_PLAYER_BOTS_PLAYER_CORP_BUY_INPUTS || "0").trim() === "1";
  const stock = require("./playerBotIndustryStock");
  const corpSupplyManaged = stock.isSupplyManaged ? stock.isSupplyManaged(operation.corporationID) : stock.isAutonomous(operation.corporationID);
  operation.stage = (items.some(item => item.lot) || corpSupplyManaged ||
    (allowPlayerCorpBuy && queueOnlyCorp(operation.corporationID))) ? "corporate-procure" : "procure";
  operation.procureStationID = null;
  kit.record(operation, `Buying ${operation.procure.map((item) => `${item.quantity}x${item.typeID}`).join(", ")}.`);
  kit.save(operation);
  return { delayMs: STEP_MS };
}

async function advanceCorporatePurchase(operation, bot, kit, plan) {
  const save = kit.saveDurable || kit.save;
  const item = operation.procure?.[0];
  const job = plan.jobs.find(entry => entry.id === operation.chainJobID);
  const pending = operation.purchaseCycle?.corporateProcurement;
  if (job?.status === "queued" && pending &&
      Number(operation.purchaseCycle.assetOwnerID) === plan.corporationID &&
      Number(pending.typeID) === Number(item?.typeID) &&
      (job.blueprintTypeID === item.typeID || job.productTypeID === item.typeID ||
        (job.materials || []).some(row => row.typeID === item.typeID))) {
    job.status = "claimed";
    job.claimedBy = bot.characterID;
    job.claimedAt = Date.now();
    savePlan(plan);
    await save(operation);
  }
  if (job?.status !== "claimed" || Number(job.claimedBy) !== Number(bot.characterID)) {
    const cycle = operation.purchaseCycle;
    if (pending?.phase === "deliver" && !pending.pending && Number(pending.remainingUnits) > 0 &&
        Number(cycle.assetOwnerID) === Number(operation.corporationID)) {
      const result = await require("./playerBotCorporateProcurement").advance(cycle, bot, {
        travel: (_cycle, pilot, station) => kit.travelToStation(operation, pilot, station),
        record: (_cycle, message) => kit.record(operation, message),
        save: () => save(operation),
        block: (_cycle, status, message) => kit.block(operation, status, message),
      });
      if (cycle.corporateProcurement) return result;
      delete operation.purchaseCycle;
      return kit.finish(operation, "Delivered the existing corporation cargo after its production job was replanned.");
    }
    const inFlight = Boolean(operation.purchaseCycle?.corporateProcurement?.pending ||
      Number(operation.purchaseCycle?.corporateProcurement?.remainingUnits) > 0);
    if (!inFlight) {
      return kit.finish(operation, "The corporation procurement job was released or replanned; freeing pilot for new work.");
    }
    return kit.block(operation, "review", "The corporation purchase no longer has a claimed production job for this pilot.");
  }
  if (!item) {
    if (operation.haulOnly) {
      delete job.haulerProcurement;
      releaseJob(plan, job, job.buyInstead ? "bought" : "queued", "corporation hauler delivered the order");
      return kit.finish(operation, "Delivered the corporation procurement shipment to headquarters.");
    }
    if (job.buyInstead) {
      releaseJob(plan, job, "bought", "corporation order received");
      return nextJob(operation, kit);
    }
    operation.stage = "prepare";
    await save(operation);
    return { delayMs: STEP_MS };
  }
  const retryLater = (message) => {
    delete job.unpaidPurchase;
    delete job.awaitingBlueprint;
    if (job.marketPurchase) {
      releaseJob(plan, job, "failed", message);
      memory.replanSoon ||= new Set();
      memory.replanSoon.add(plan.corporationID);
    } else {
      job.retryAt = Date.now() + WAIT_MS;
      releaseJob(plan, job, "queued", message);
    }
    return kit.finish(operation, message);
  };
  const procurement = require("./playerBotCorporateProcurement");
  if (!operation.purchaseCycle) {
    if (item.blueprint && corpBlueprints(plan, item.typeID).length) {
      operation.procure.shift();
      await save(operation);
      return { delayMs: STEP_MS };
    }
    if (item.blueprint && plan.jobs.some(entry => entry !== job && entry.status === "claimed" && entry.awaitingBlueprint === item.typeID)) {
      return retryLater("Another builder is receiving this blueprint.");
    }
    const playerMaterials = !item.blueprint && require("./playerBotVillagerEconomyRuntime").isPlayerManaged(plan.corporationID);
    let internal = null;
    if (playerMaterials) {
      if (plan.jobs.some(other => other !== job && other.status === "claimed" && other.transferTypeID === item.typeID)) {
        return retryLater("A corporation hauler is already moving this material.");
      }
      const offices = deps.corpRuntime().getCorporationOffices(plan.corporationID) || [];
      for (const office of Object.values(offices)) {
        if (office.impounded || Number(office.stationID) === plan.hubStationID) continue;
        const officeID = deps.hangars().officeLocationID(office);
        const quantity = corpItems(plan.corporationID, officeID)
          .filter(row => [115,116,117,119].includes(Number(row.flagID)) && Number(row.typeID) === item.typeID)
          .reduce((sum, row) => sum + units(row), 0);
        if (quantity > 0) { internal = { stationID: Number(office.stationID), officeID, quantity }; break; }
      }
    }
    const offers = internal ? [internal] : item.lot ? [item.lot] : require("./playerBotProductionDemand").landedOffers(
      plan.corporationID, plan.hubStationID, item.typeID, item.quantity,
    ).sort((a, b) => a.deliveredUnit - b.deliveredUnit);
    const lot = offers[0];
    if (!lot) return retryLater(`No deliverable offer for ${item.typeID}.`);
    if (!internal && !operation.haulOnly && lot.stationID !== plan.hubStationID && !isProcurementHauler(bot)) {
      try { require("./playerBotOperationRuntime").boardBestOwnedHaulerShip(bot); } catch (_) { /* keep current ship */ }
    }
    if (!operation.haulOnly && lot.stationID !== plan.hubStationID && (internal || !isProcurementHauler(bot))) {
      job.haulerProcurement = operation.procure.map(entry => ({ ...entry }));
      releaseJob(plan, job, "queued", "awaiting a corporation hauler");
      const flushed = require("../../gameStore").flushTablesSync([TABLE]);
      if (!flushed.success) throw new Error(flushed.errorMsg || "Could not persist the hauler handoff.");
      const message = "Deferred the off-site procurement to a corporation hauler.";
      if (!(operation.runningJobs || []).length) return kit.finish(operation, message);
      kit.record(operation, message);
      return nextJob(operation, kit, false);
    }
    let desiredQty = item.quantity;
    if (!item.blueprint) {
      let jobsRequired = 0;
      for (const entry of plan.jobs || []) {
        if (entry.status !== "queued" && entry.status !== "claimed") continue;
        for (const mat of entry.materials || []) {
          if (Number(mat.typeID) === Number(item.typeID)) {
            jobsRequired += Math.max(0, Number(mat.quantity) || 0);
          }
        }
      }
      const baseFloor = require("./playerBotVillagerEconomyRuntime").enabled()
        ? (MINERAL_RESERVE_BASELINE[Number(item.typeID)] || 0)
        : 0;
      const mult = MINERAL_RESERVE_BASELINE[Number(item.typeID)] ? mineralReserveMultiplier() : 1;
      const totalRequired = Math.max(Number(plan.reserve?.[item.typeID]) || 0, Math.max(baseFloor, jobsRequired) * mult);
      const corpShortage = Math.max(0, Math.ceil(totalRequired) - industryUnits(plan, item.typeID));
      desiredQty = Math.max(desiredQty, corpShortage);
    }
    const unitVolume = Number(require("../inventory/itemStore").getPackagedVolumeForType(item.typeID)) || 0;
    const cargoCap = lot.stationID !== plan.hubStationID && unitVolume > 0
      ? Math.max(1, Math.floor(require("./playerBotInventoryRuntime").getCargoBayCapacity(bot) / unitVolume))
      : Infinity;
    const count = Math.min(internal ? item.quantity : desiredQty, lot.quantity, cargoCap);
    if (internal) job.transferTypeID = item.typeID;
    if (item.blueprint) job.awaitingBlueprint = item.typeID;
    operation.purchaseSequence = (Number(operation.purchaseSequence) || 0) + 1;
    operation.purchaseCycle = {
      cycleID: `${operation.operationID}:${operation.purchaseSequence}`,
      stationID: plan.hubStationID, assetOwnerID: plan.corporationID,
      hangarDivision: INDUSTRY_DIVISION, walletDivision: WALLET_DIVISION,
      materialRequirements: { [item.typeID]: industryUnits(plan, item.typeID) + count },
      bought: 0,
      corporateProcurement: { sourceStationID: lot.stationID, typeID: item.typeID,
        ...(internal ? { phase: "load", corporateDelivery: true, internalOfficeID: internal.officeID,
          remainingUnits: count, sourceStock: {} } : { phase: "buy", maxPrice: lot.maxPrice ?? lot.price }), trip: 1 },
    };
    savePlan(plan);
    await save(operation);
  }
  const cycle = operation.purchaseCycle;
  const result = cycle.corporateProcurement ? await procurement.advance(cycle, bot, {
    balance: () => corpBalance(plan.corporationID),
    transactions: () => deps.corpWallet().getCorporationMarketTransactions(plan.corporationID, { accountKey: 1000 }),
    tradeOptions: () => ({ corporationID: plan.corporationID, hangarDivision: INDUSTRY_DIVISION, walletDivision: WALLET_DIVISION }),
    count: (_cycle, typeID) => industryUnits(plan, typeID),
    checkLot: (_cycle, order, quantity, price) => {
      if (price > order.maxPrice) return false;
      return canProcure(plan.corporationID, job, item, quantity * price);
    },
    travel: (_cycle, pilot, station) => kit.travelToStation(operation, pilot, station),
    applyPurchase: (_cycle, _typeID, quantity) => { cycle.bought += quantity; },
    record: (_cycle, message) => kit.record(operation, message),
    save: async () => {
      job.unpaidPurchase = Number(cycle.corporateProcurement?.pending?.quotedCost) || 0;
      savePlan(plan);
      if (job.unpaidPurchase) {
        const flushed = require("../../gameStore").flushTablesSync([TABLE]);
        if (!flushed.success) throw new Error(flushed.errorMsg || "Could not persist the purchase commitment.");
      }
      await save(operation);
    },
    block: (_cycle, status, message) => {
      if (cycle.corporateProcurement) return kit.block(operation, status, message);
      delete operation.purchaseCycle;
      return retryLater(message);
    },
  }) : { delayMs: STEP_MS };
  if (cycle.corporateProcurement || !operation.purchaseCycle) return result;
  delete operation.purchaseCycle;
  delete job.transferTypeID;
  delete job.unpaidPurchase;
  delete job.awaitingBlueprint;
  if (operation.haulOnly && !job.marketPurchase && cycle.bought < item.quantity) item.quantity -= cycle.bought;
  else operation.procure.shift();
  if (operation.haulOnly && job.haulerProcurement) {
    job.haulerProcurement = operation.procure.map(entry => ({ ...entry }));
  }
  if (job.marketPurchase && cycle.bought < item.quantity) {
    memory.replanSoon ||= new Set();
    memory.replanSoon.add(plan.corporationID);
    delete job.haulerProcurement;
    releaseJob(plan, job, "bought", `received ${cycle.bought} units; remaining demand will be replanned`);
    return operation.haulOnly ? kit.finish(operation, "Delivered a partial corporation shipment; the rest will be replanned.") : nextJob(operation, kit);
  }
  savePlan(plan);
  await save(operation);
  return result;
}

async function procure(operation, bot, kit, plan) {
  const items = (operation.procure || []).filter((item) => item.quantity > 0);
  const job = plan.jobs.find((entry) => entry.id === operation.chainJobID);
  const character = readCharacter(bot.characterID);
  const dockedAt = positive(character.stationID || character.structureID);
  const inventory = require("./playerBotInventoryRuntime");

  // Back at headquarters with goods: file them and resume the job. Goods
  // that did not fit the hold are fetched in further trips.
  if (!items.length) {
    const stranded = positive(operation.strandedStationID);
    if (stranded && dockedAt === stranded) {
      for (const stack of inventory.listHangar(bot, stranded)) {
        if ((operation.strandedTypeIDs || []).includes(positive(stack.typeID))) inventory.loadToCargo(bot, stack.itemID);
      }
      const left = inventory.listHangar(bot, stranded).some((stack) => (operation.strandedTypeIDs || []).includes(positive(stack.typeID)));
      if (!left || Number(operation.strandedTrips || 0) >= 10) operation.strandedStationID = null;
      operation.strandedTrips = Number(operation.strandedTrips || 0) + 1;
      kit.save(operation);
    }
    if (dockedAt !== plan.hubStationID) {
      const step = await kit.travelToStation(operation, bot, plan.hubStationID);
      if (step) return step;
    }
    inventory.unloadCargo(bot);
    if (positive(operation.strandedStationID)) {
      const step = await kit.travelToStation(operation, bot, operation.strandedStationID);
      if (step) return step;
      return { delayMs: STEP_MS };
    }
    operation.strandedTrips = 0;
    operation.stage = job ? (job.buyInstead ? "buy-instead" : "prepare") : "claim";
    kit.save(operation);
    return { delayMs: STEP_MS };
  }

  // Where to buy: here, the nearest non-Jita seller, or the Jita seed market.
  if (!operation.procureStationID) {
    const first = items[0];
    let stationID = plan.hubStationID;
    // The corporation's own market at home first, when it has the goods.
    let home = 0;
    try { home = require("./playerBotCorpMarketRuntime").stocks(bot, items.map((item) => ({ typeID: item.typeID, quantity: item.quantity }))); } catch (_) { home = 0; }
    const local = home ? null : await deps.trade().readQuote(bot.characterName, first.typeID).catch(() => null);
    if (home) stationID = home;
    else if (!(dockedAt === plan.hubStationID && local && local.success && local.bestAsk)) {
      const regional = await deps.trade().readBestAskOutsideJita(bot.characterName, first.typeID).catch(() => null);
      stationID = regional && regional.success && regional.bestAsk ? positive(regional.bestAsk.stationID)
        : positive(deps.economy().findBestJitaSeedStation([{ typeID: first.typeID, units: first.quantity }])) ||
          deps.economy().JITA_BUY_STATION_ID;
    }
    operation.procureStationID = stationID;
    kit.save(operation);
  }
  if (dockedAt !== operation.procureStationID) {
    const step = await kit.travelToStation(operation, bot, operation.procureStationID);
    if (step) return step;
  }

  const estimate = items.reduce((sum, item) => sum + priceOf(item.typeID) * item.quantity, 0) * 1.1;
  if (personalBalance(bot) < estimate && canProcure(plan.corporationID, job, {}, estimate) &&
      items.every(item => !item.blueprint || canProcure(plan.corporationID, job, item, priceOf(item.typeID) * item.quantity))) {
    await advanceFunds(plan, bot, estimate, kit, operation);
  }
  let progress = false;
  for (const item of items) {
    const { bought } = await buyHere(bot, item.typeID, item.quantity,
      cost => canProcure(plan.corporationID, job, item, cost));
    if (bought > 0) progress = true;
    item.quantity -= bought;
  }
  // Goods bought away from headquarters ride home in the cargo hold.
  if (operation.procureStationID !== plan.hubStationID) {
    for (const stack of inventory.listHangar(bot, operation.procureStationID)) {
      if (items.some((item) => item.typeID === positive(stack.typeID)) || operation.procure.some((item) => item.typeID === positive(stack.typeID))) {
        inventory.loadToCargo(bot, stack.itemID);
      }
    }
  }
  if (operation.procureStationID !== plan.hubStationID) {
    const typeIDs = operation.procure.map((item) => item.typeID);
    if (inventory.listHangar(bot, operation.procureStationID).some((stack) => typeIDs.includes(positive(stack.typeID)))) {
      operation.strandedStationID = operation.procureStationID;
      operation.strandedTypeIDs = typeIDs;
    }
  }
  const unbought = items.filter((item) => item.quantity > 0);
  if (unbought.length && !progress) {
    operation.procureFailures = Number(operation.procureFailures || 0) + 1;
    if (operation.procureFailures >= 3 || operation.procureStationID === deps.economy().JITA_BUY_STATION_ID) {
      operation.procureFailures = 0;
      if (job) {
        if (job.buyInstead) {
          const ban = plan.unbuildable?.[job.productTypeID];
          const until = ban?.skill ? ban.until : Date.now() + UNBUILDABLE_MS;
          plan.dropped = { ...(plan.dropped || {}), [String(job.target)]: until };
          for (const other of plan.jobs) if (other.target === job.target && other.status === "queued") other.status = "failed";
          releaseJob(plan, job, "failed", `nobody sells ${job.productTypeID}; target ${job.target} dropped until ${new Date(until).toISOString()}`);
        } else if (unbought.some((item) => item.blueprint)) {
          markUnbuildable(plan, job, `no seller for blueprint ${unbought.find((item) => item.blueprint).typeID}`);
        } else {
          releaseJob(plan, job, "queued", `no seller for ${unbought.map((item) => item.typeID).join(", ")}`);
        }
      }
      operation.procure = [];
      operation.chainJobID = null;
      kit.record(operation, `Could not buy ${unbought.map((item) => `${item.quantity}x${item.typeID}`).join(", ")}; leaving the job for later.`);
      kit.save(operation);
      return { delayMs: STEP_MS };
    }
    operation.procureStationID = null; // try the next source
  }
  operation.procure = unbought;
  kit.save(operation);
  if (!unbought.length || operation.procureStationID !== plan.hubStationID) {
    // Head home (or finish) with what was bought; any remainder is bought next pass.
    operation.procure = unbought.length && operation.procureStationID === plan.hubStationID ? unbought : [];
    const step = await kit.travelToStation(operation, bot, plan.hubStationID);
    if (step) return step;
  }
  return { delayMs: STEP_MS };
}

// ---------------------------------------------------------------- sales

async function sellFinished(operation, bot, kit, plan) {
  const character = readCharacter(bot.characterID);
  const policy = require("./playerBotVillagerEconomyRuntime");
  const villager = policy.enabled();
  if (positive(character.stationID || character.structureID) === plan.hubStationID &&
      !policy.isPlayerManaged(plan.corporationID) && isBotRun(plan.corporationID)) {
    const done = new Map();
    for (const target of plan.targets || []) {
      const open = plan.jobs.some((job) => job.target === target.typeID && job.status !== "done" && job.status !== "bought");
      if (!open) done.set(target.typeID, target);
    }
    let listed = 0;
    const tradeTypes = new Set(require("./playerBotTradeDealsRuntime").openSellerOrdersFor(plan.corporationID)
      .map(order => order.typeID));
    for (const [typeID, target] of done) {
      // Queued builds and the ship stock stay in the corporation hangar for its members.
      if (target.reason === "queue" || target.reason === "stock") continue;
      if (tradeTypes.has(typeID)) continue;
      if (target.reason === "doctrine" && (target.listed || 0) >= 1) continue;
      const stacks = corpItems(plan.corporationID, plan.officeID, FLAG_CORP_HANGAR_1 + INDUSTRY_DIVISION - 1)
        .filter((item) => positive(item.typeID) === positive(typeID) && !(item.singleton && isBlueprintItem(item)));
      const required = (plan.jobs || []).filter(job => ["queued", "claimed"].includes(job.status) && !job.industryJobID)
        .flatMap(job => job.materials || []).filter(material => material.typeID === typeID)
        .reduce((total, material) => total + Number(material.quantity), 0);
      const baseFloor = MINERAL_RESERVE_BASELINE[Number(typeID)] || 0;
      const reserveMult = baseFloor ? mineralReserveMultiplier() : 1;
      const protectedUnits = Math.max(1, Number(plan.reserve?.[typeID]) || 0, Math.max(baseFloor, required) * reserveMult);
      const totalUnits = stacks.reduce((sum, item) => sum + units(item), 0);
      let sellable = villager
        ? (protectedUnits > 0 && totalUnits < Math.ceil(protectedUnits * 1.2) ? 0 : Math.max(0, totalUnits - protectedUnits))
        : Infinity;
      for (const stack of stacks) {
        if (!sellable) break;
        const reference = priceOf(typeID);
        const unitCost = Number(target.unitCost) || reference * 0.8;
        const price = target.reason === "doctrine"
          ? Math.max(0.01, Math.round(Math.max(unitCost * 1.05, reference * 0.85) * 100) / 100)
          : Math.max(0.01, Math.round(Math.max(unitCost * 1.1, reference * 0.97) * 100) / 100);
        const quantity = Math.min(units(stack), sellable);
        const result = await deps.trade().listSellOrder(bot.characterName, stack.itemID, quantity, price, 90, {
          corporationID: plan.corporationID, hangarDivision: INDUSTRY_DIVISION, walletDivision: WALLET_DIVISION,
        }).catch((error) => ({ success: false, message: String(error && error.message || error) }));
        if (result && result.success) {
          sellable -= Number(result.listed || 0) + Number(result.sold || 0);
          listed += 1;
          target.listed = (target.listed || 0) + 1;
          plan.sold = [...(plan.sold || []), { at: new Date().toISOString(), typeID, quantity, price }].slice(-50);
        }
      }
    }
    if (listed) {
      note(plan, `Listed ${listed} finished stack(s) for sale at headquarters.`);
      savePlan(plan);
    }
  }
  return kit.finish(operation, `Industry shift done: ${Number(operation.jobsDone || 0)} job(s) delivered.`);
}

// Finished stacks waiting at an engineering complex (no market there) to be
// hauled to headquarters and sold: the same targets sellFinished lists.
// [{ itemID, typeID, quantity }] (playerBotConvoyRuntime).
function finishedForSale(corporationID) {
  const plan = getPlan(positive(corporationID));
  if (!plan || !plan.officeID || !isBotRun(plan.corporationID) || plan.hubStationID === headquarters(plan.corporationID)) return [];
  const tradeTypes = new Set(require("./playerBotTradeDealsRuntime").openSellerOrdersFor(plan.corporationID)
    .map(order => order.typeID));
  const out = [];
  for (const target of plan.targets || []) {
    if (tradeTypes.has(target.typeID) || ["queue", "stock", "doctrine"].includes(target.reason)) continue;
    if (plan.jobs.some((job) => job.target === target.typeID && job.status !== "done" && job.status !== "bought")) continue;
    for (const stack of corpItems(plan.corporationID, plan.officeID, FLAG_CORP_HANGAR_1 + INDUSTRY_DIVISION - 1)) {
      if (positive(stack.typeID) !== positive(target.typeID) || (stack.singleton && isBlueprintItem(stack))) continue;
      out.push({ itemID: positive(stack.itemID), typeID: positive(stack.typeID), quantity: units(stack) });
    }
  }
  return out;
}

// ---------------------------------------------------------------- director hooks

// Industry pilots build whenever their corp has work; other pilots help when
// there is more queued work than builders (about one per three open jobs).
function isProcurementHauler(bot) {
  const typeID = positive(readCharacter(bot.characterID)?.shipTypeID);
  return require("./playerBotTransportHulls").HAULER_TYPE_IDS.includes(typeID);
}

function shouldAssignHauler(bot) {
  const allowPlayerBuy = String(process.env.EVEJS_PLAYER_BOTS_PLAYER_CORP_BUY_INPUTS || "0").trim() === "1";
  const stock = require("./playerBotIndustryStock");
  const corpSupplyManaged = stock.isSupplyManaged ? stock.isSupplyManaged(bot?.corporationID) : stock.isAutonomous(bot?.corporationID);
  if (bot?.specialty !== "industry" || (!corpSupplyManaged && !(allowPlayerBuy && queueOnlyCorp(bot.corporationID))) ||
      !isProcurementHauler(bot)) return false;
  return getPlan(bot.corporationID)?.jobs.some(job => job.status === "queued" &&
    job.haulerProcurement && Number(job.retryAt || 0) <= Date.now()) === true;
}

const EMPTY_INDUSTRY_SHIFT_COOLDOWN_MS = 10 * 60_000;

function shouldAssign(bot, options = {}) {
  if (!enabled() || !bot) return false;
  // Miners only mine; traders only trade. Neither builds for the corporation
  // production tree (player-corporation build queues are unaffected).
  if (bot.specialty === "mining") return false;
  if (bot.specialty === "trade" && !queueOnlyCorp(bot.corporationID)) return false;
  if (bot.specialty !== "industry" && options.anySpecialty !== true && !queueOnlyCorp(bot.corporationID)) return false;
  const corporationID = positive(bot.corporationID);
  if (!(corporationID > 0 && canBuild(corporationID) && hasWork(corporationID))) return false;
  try {
    const ops = deps.operations();
    const lastOp = typeof ops.peekOperation === "function" ? ops.peekOperation(bot.characterID) : ops.getOperation?.(bot.characterID);
    if (lastOp && lastOp.kind === "industry-chain" && lastOp.status === "completed" &&
        Number(lastOp.jobsDone || 0) === 0 &&
        Date.now() - (Date.parse(lastOp.completedAt || lastOp.updatedAt || "") || 0) < EMPTY_INDUSTRY_SHIFT_COOLDOWN_MS) {
      return false;
    }
  } catch (_) { /* ignore */ }
  if (require("./playerBotVillagerEconomyRuntime").enabled() &&
      require("./playerBotPorpoiseRuntime").isPorpoise(bot)) {
    const operations = deps.operations();
    const availableBuilder = corpMembers(corporationID).some(peer => peer.specialty === "industry" &&
      peer.status !== "paused" && !peer.autonomyPaused && isProcurementHauler(peer) &&
      !["active", "holding", "review"].includes(operations.getOperation(peer.characterID)?.status));
    if (availableBuilder) return false;
  }
  const plan = getPlan(corporationID);
  const now = Date.now();
  const queued = (plan && plan.jobs || []).filter((job) =>
    job.status === "queued" && !job.haulerProcurement && Number(job.retryAt || 0) <= now).length;
  if (bot.specialty === "industry") {
    const canService = plan?.needsOffice || plan?.jobs.some(job => job.industryJobID &&
      ((job.status === "running" && Number(job.deliveryRetryAt || 0) <= now) || job.status === "queued"));
    return activeBuilders(corporationID) < Math.max(1, Math.min(3, Math.ceil(queued / 4))) &&
      Boolean(canService || (plan && findClaimableJob(plan, bot.characterID, false)));
  }
  return activeBuilders(corporationID) < Math.ceil(queued / 3);
}

function noteBuilder(corporationID, characterID) {
  const corp = positive(corporationID);
  if (!memory.builders.has(corp)) memory.builders.set(corp, new Map());
  memory.builders.get(corp).set(positive(characterID), Date.now());
}

function activeBuilders(corporationID) {
  const builders = memory.builders.get(positive(corporationID));
  if (!builders) return 0;
  let count = 0;
  for (const [characterID, seenAt] of builders) {
    if (Date.now() - seenAt < 10 * 60_000) count += 1;
    else builders.delete(characterID);
  }
  return count;
}

function describe(corporationID) {
  const plan = getPlan(corporationID);
  if (!plan) return "No industry plan.";
  const counts = {};
  for (const job of plan.jobs || []) counts[job.status] = (counts[job.status] || 0) + 1;
  return `Industry plan for ${plan.corporationID} at ${plan.hubStationID}: ${plan.targets.length} target(s); jobs ${JSON.stringify(counts)}; planned ${plan.plannedAt}.`;
}

// Why a corporation has no plan, in plain words ("" when nothing is wrong).
function planProblem(corporationID) {
  const id = positive(corporationID);
  try {
    if (!enabled()) return "Industry chains are off on this server.";
    const botRun = isBotRun(id);
    if (!botRun) {
      if (!botMemberCount(id)) return "No bots are members of this corporation, so nobody can build for it.";
      if (!readQueue(id).entries.some((entry) => entry.status !== "done")) return "";
    }
    if (botRun && !hubFor(id)) {
      return "No engineering complex with a manufacturing plant online yet: the corporation builds one (a Raitaru near headquarters) and its builders wait until it is online.";
    }
    const hub = hubFor(id);
    if (!hub) return "The corporation has no usable headquarters. Set one on the Corporations page.";
    if (!officeLocationID(id, hub)) {
      const offices = deps.corpRuntime().getCorporationOffices(id) || [];
      const list = Array.isArray(offices) ? offices : Object.values(offices);
      const elsewhere = list.filter((office) => office && !office.impounded).map((office) => positive(office.stationID)).filter(Boolean);
      return `It has no office at its headquarters (${hub})${elsewhere.length ? `; its offices are at ${elsewhere.slice(0, 4).join(", ")}. Set the headquarters to one of those on the Corporations page, or rent an office at the headquarters` : ". Rent one there (a bot CEO does it when docked there)"}.`;
    }
  } catch (error) { return `The plan could not be checked: ${String(error && error.message || error).slice(0, 120)}`; }
  return "";
}

// Everything the Industry tab shows for one corporation.
function overview(corporationID) {
  const id = positive(corporationID);
  // A corporation with work waiting and no plan is planned now instead of
  // when a pilot next asks for work.
  let plan = getPlan(id);
  if (!plan || (memory.replanSoon && memory.replanSoon.has(id))) {
    try {
      plan = planCorporation(id) || plan;
      if (memory.planErrors) memory.planErrors.delete(id);
    } catch (error) {
      memory.planErrors = memory.planErrors || new Map();
      memory.planErrors.set(id, String(error && (error.stack || error.message) || error).split("\n").slice(0, 2).join(" ").slice(0, 240));
    }
  }
  const label = (typeID) => typeLabel(typeID);
  const jobs = ((plan && plan.jobs) || []).slice(0, 200).map((job) => ({
    id: job.id, status: job.status, activity: job.activity || "manufacturing", typeID: positive(job.productTypeID || job.typeID),
    name: label(job.productTypeID || job.typeID), runs: Number(job.runs) || 0, units: Number(job.units || job.quantity) || 0,
    target: positive(job.target), targetName: job.target ? label(job.target) : "", reason: job.reason || "",
    builderID: positive(job.claimedBy || job.characterID), message: String(job.message || "").slice(0, 160),
    markup: job.marketPurchase?.markup ?? plan.restockMarkup?.[job.target] ?? null,
  }));
  const counts = {};
  for (const job of jobs) counts[job.status] = (counts[job.status] || 0) + 1;
  const listOf = (map) => Object.entries(map || {}).map(([typeID, quantity]) => ({ typeID: positive(typeID), name: label(typeID), quantity: Number(quantity) || 0 }))
    .sort((a, b) => b.quantity - a.quantity).slice(0, 60);
  let botRun = false;
  try { botRun = isBotRun(id); } catch (_) { botRun = false; }
  const policy = require("./playerBotVillagerEconomyRuntime");
  let warehouse;
  if (policy.enabled()) {
    const storage = botRun ? corpStock(id, plan?.officeID || officeLocationID(id, headquarters(id))) : {};
    const incoming = plan?.incoming || {};
    const reserve = plan?.reserve || {};
    const types = Object.keys({ ...storage, ...incoming, ...reserve });
    warehouse = { playerManaged: policy.isPlayerManaged(id), committedISK: botRun ? policy.unpaidCommitments(id) : 0,
      stock: types.map(typeID => ({ typeID: Number(typeID), name: label(typeID), held: storage[typeID] || 0,
        target: reserve[typeID] || 0, incoming: incoming[typeID] || 0,
        shortage: Math.max(0, (reserve[typeID] || 0) - (storage[typeID] || 0) - (incoming[typeID] || 0)) }))
        .sort((a, b) => b.shortage - a.shortage || a.name.localeCompare(b.name)).slice(0, 100),
    };
  }
  return {
    enabled: enabled(),
    botRun,
    hubStationID: positive(plan && plan.hubStationID),
    plannedAt: plan ? plan.plannedAt : null,
    targets: ((plan && plan.targets) || []).map((target) => ({ ...target, name: label(target.typeID) })),
    decisions: (plan?.decisions || []).map(row => ({ ...row, name: label(row.typeID) })),
    warehouse,
    jobs,
    counts,
    raw: listOf(plan && plan.raw),
    buy: listOf(plan && plan.buy),
    history: ((plan && plan.history) || []).slice(-20).reverse(),
    sold: ((plan && plan.sold) || []).slice(-15).reverse().map((row) => ({ ...row, name: label(row.typeID) })),
    builders: activeBuilders(id),
    queue: getQueue(id),
    maxQueue: MAX_QUEUE,
    problem: plan ? "" : ((memory.planErrors && memory.planErrors.get(id)) ? `Planning failed: ${memory.planErrors.get(id)}` : planProblem(id)),
    canBuild: canBuild(id) || (!botRun && botMemberCount(id) > 0),
    botMembers: botMemberCount(id),
    fits: corpFits(id).map((fit) => ({ key: fit.key, name: fit.name, hullName: fit.hullName, role: fit.role, items: 1 + fit.moduleTypeIDs.length + fit.droneTypeIDs.length })),
    needs: ((plan && plan.needs) || []).map((row) => ({ ...row, name: label(row.typeID) })),
    shortlist: ((plan && plan.shortlist) || []).map((row) => ({ ...row, name: label(row.typeID) })),
  };
}

// Compact industry state for the brain's snapshot, bot corporations only.
function brainView(corporationID) {
  const id = positive(corporationID);
  const plan = getPlan(id);
  if (!plan) return null;
  const queue = readQueue(id).entries.filter((entry) => entry.status !== "done");
  return {
    queued: queue.map((entry) => ({ typeID: entry.typeID, name: entry.name, quantity: entry.quantity, by: entry.setBy || "dashboard" })).slice(0, 10),
    needs: (plan.needs || []).map((row) => ({ typeID: row.typeID, name: typeLabel(row.typeID), units: row.units })),
    products: (plan.shortlist || []).map((row) => ({ typeID: row.typeID, name: typeLabel(row.typeID), margin: row.margin })),
  };
}

module.exports = {
  INDUSTRY_DIVISION,
  overview,
  brainView,
  brainQueue,
  buildCatalog,
  corpFits,
  queueAddFit,
  getQueue,
  queueAdd,
  queueClear,
  queueMove,
  queueRemove,
  advance,
  describe,
  ensureBuilderRoles,
  getPlan,
  corpStock,
  headquarters,
  officeLocationID,
  reserveShipKit,
  miningReserve: () => Object.fromEntries(Object.entries(MINERAL_RESERVE_BASELINE)
    .map(([id, units]) => [id, units * mineralReserveMultiplier()])),
  hasWork,
  planCorporation,
  rawDemand,
  finishedForSale,
  hubFor,
  shouldAssign,
  shouldAssignHauler,
  speed,
  wantsDelivery,
  _testing: {
    blueprintPurchaseDecision,
    claimJob,
    serviceRunningJobs,
    priceOf,
    doctrineTargets,
    corpLadderRungs,
    filetimeToMs,
    memory,
    deps,
    setRepo(value) { repo = value; },
    reset() { queues.clear(); memberCache.clear(); memory.catalog = null; memory.lastShortlist = null; memory.plans = null; memory.prices.clear(); memory.demand.clear(); memory.noPlan.clear(); memory.profitCursor = 0; memory.candidates = null; repo = null; },
  },
};
