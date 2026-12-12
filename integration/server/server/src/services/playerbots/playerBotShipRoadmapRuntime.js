"use strict";

// Ship roadmap: every ship progression lane the bots climb, who is flying
// each hull now, who is already skill-ready for the next rung, and what
// corporation industry is building, queuing or short of for those hulls.
// Read-only: pilots are attributed to at most one roadmap node, skill
// readiness is operations.canUseRung against the next rung (strict — a
// pilot the ship-readiness top-up could rescue still counts as training),
// and supply figures are deduplicated by (corporation, hull) so a hull
// shared by several lanes is never counted twice in the totals.

const lazy = (file) => { let cached; return () => (cached ??= require(file)); };
const deps = {
  bots: lazy("./playerBotRuntime"),
  characters: lazy("../character/characterState"),
  corporations: lazy("../corporation/corporationState"),
  registry: lazy("../inventory/itemTypeRegistry"),
  wallet: lazy("../account/walletState"),
  fitting: lazy("../fitting/liveFittingState"),
  world: lazy("../../space/worldData"),
  structures: lazy("../structure/structureState"),
  operations: lazy("./playerBotOperationRuntime"),
  progression: lazy("./playerBotFitProgression"),
  explorationFits: lazy("./playerBotExplorationFits"),
  capital: lazy("./playerBotCapitalRuntime"),
  corpDoctrine: lazy("./playerBotCorpDoctrineRuntime"),
  resolver: lazy("./playerBotFitResolver"),
  styles: lazy("./playerBotCorpShipStylesRuntime"),
  fitCatalog: lazy("./playerBotFitCatalogRuntime"),
  industry: lazy("./playerBotIndustryChainRuntime"),
  corpShipStock: lazy("./playerBotCorpShipStockRuntime"),
  doctrineMiss: lazy("./playerBotDoctrineMissRuntime"),
};

const MIN_CACHE_MS = 5_000;
const MAX_CACHE_MS = 30_000;
const CACHE_COST_FACTOR = 20;
const DOCTRINES = ["drone", "missile", "projectile", "hybrid", "laser"];
const TRADE_RACE_NAMES = { 1: "Caldari", 2: "Minmatar", 4: "Amarr", 8: "Gallente" };
const CAPITAL_GROUPS = new Set([485, 547, 1538, 30, 659, 4594]);
const FACTION_HULLS = new Set([33468, 33470, 44993, 44995, 44996]);
const FACTION_NAME = /(Navy Issue|Guristas|Serpentis|Sansha|Blood|Angel|Syndicate|Mordu|CONCORD|Imperial Navy|Federation Navy|Republic Fleet)/;
const SPEC_ORDER = ["security", "mining", "trade", "piracy", "exploration", "sovlogi"];
const CUSTOM_LANE_ID = "sec-corp-custom";

let cache = null; // { at, ttl, model }
let baseLaddersCache = null; // { ops, ladders }
const assembledCache = new WeakMap(); // model -> Map(scopeCorpID -> snapshot)
const customDoctrineRungCache = new Map();
const rorqualCommandRungCache = new WeakMap();

function stableBaseShipLadders(operations) {
  if (baseLaddersCache && baseLaddersCache.ops === operations) {
    return baseLaddersCache.ladders;
  }
  const raw = attempt(() => operations.getBaseShipLadders(), null);
  if (!raw || typeof raw !== "object") return {};
  const frozen = {};
  for (const [role, rungs] of Object.entries(raw)) {
    frozen[role] = Object.freeze(
      (Array.isArray(rungs) ? rungs : []).map((rung) => (rung && typeof rung === "object" ? Object.freeze({ ...rung }) : rung)),
    );
  }
  const ladders = Object.freeze(frozen);
  baseLaddersCache = { ops: operations, ladders };
  return ladders;
}

function stableCustomDoctrineRung(spec) {
  const key = `${spec.hullTypeID}|${spec.moduleTypeIDs.join(",")}\u001f${spec.droneTypeIDs.join(",")}\u001f${spec.cargoTypeIDs.join(",")}\u001f${spec.minBalance}\u001f${spec.name}`;
  let cached = customDoctrineRungCache.get(key);
  if (!cached) {
    if (customDoctrineRungCache.size > 4_096) customDoctrineRungCache.clear();
    cached = Object.freeze({
      name: spec.name,
      hullTypeID: spec.hullTypeID,
      moduleTypeIDs: Object.freeze(spec.moduleTypeIDs),
      droneTypeIDs: Object.freeze(spec.droneTypeIDs),
      cargoTypeIDs: Object.freeze(spec.cargoTypeIDs),
      minBalance: spec.minBalance,
    });
    customDoctrineRungCache.set(key, cached);
  }
  return cached;
}

function stableRorqualCommandRung(rorqual) {
  let cached = rorqualCommandRungCache.get(rorqual);
  if (!cached) {
    cached = Object.freeze({ ...rorqual, miningBranch: "command", miningTier: 5 });
    rorqualCommandRungCache.set(rorqual, cached);
  }
  return cached;
}

function invalidate() {
  cache = null;
  baseLaddersCache = null;
}

function positive(value) {
  const number = Math.trunc(Number(value) || 0);
  return number > 0 ? number : 0;
}

function attempt(fn, fallback) {
  try { return fn(); } catch (_) { return fallback; }
}

function typeInfo(typeID) {
  return attempt(() => deps.registry().resolveItemByTypeID(positive(typeID)) || {}, {}) || {};
}

function typeName(typeID, fallback = "") {
  const info = typeInfo(typeID);
  return String(info.name || fallback || "").trim() || `Type ${positive(typeID)}`;
}

function resolveName(name) {
  const hit = attempt(() => deps.registry().resolveItemByName(String(name || ""), { exactOnly: true }), null);
  return hit && hit.success ? positive(hit.match && hit.match.typeID) : 0;
}

function techOf(typeID, rung) {
  const info = typeInfo(typeID);
  if (rung && rung.capitalClass === true) return "CAP";
  if (CAPITAL_GROUPS.has(positive(info.groupID))) return "CAP";
  if (FACTION_HULLS.has(typeID) || FACTION_NAME.test(String(info.name || ""))) return "NVY";
  if (positive(info.metaGroupID) === 2) return "T2";
  return "T1";
}

function needText(kind) {
  const need = attempt(() => (deps.capital().NEEDS || {})[kind], null);
  if (!need) return "";
  const space = need.space === "low" ? "Low/Null HQ" : need.space === "sov" ? "Held null sov" : "Any space";
  return `${space} · ≥${need.members} members${need.per ? ` · 1 per ${need.per} pilots` : ""}`;
}

function botRaceID(bot, char) {
  const raceID = positive(bot && bot.raceID) || positive(char && char.raceID);
  return [1, 2, 4, 8].includes(raceID) ? raceID : 1;
}

function slug(text) {
  return String(text || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "lane";
}

// ------------------------------------------------------------------ graph

// Slot family per module type, from the fitting authority (hiPower/medPower/
// loPower/rigSlot effects). Cached: the answer never changes for a type.
const slotFamilyCache = new Map();
function slotFamilyOf(typeID) {
  const id = positive(typeID);
  if (slotFamilyCache.has(id)) return slotFamilyCache.get(id);
  let family = attempt(() => deps.fitting().getRequiredSlotFamily(id), null) || null;
  if (!family) family = /rig/i.test(typeName(id)) ? "rig" : "high";
  slotFamilyCache.set(id, family);
  return family;
}

// The standard template is pure Tech I: a T2 or faction module pilots may
// buy as a personal replacement is a derivative fit, not the template. Map
// each module/drone/charge to its Tech I counterpart (same kind, " I") via
// the progression module's variant finder; charges have no " I" form, so
// their faction prefix is stripped instead ("Caldari Navy X" -> "X").
const displayIDCache = new Map();
const FACTION_PREFIX = /^(?:Imperial Navy|Federation Navy|Republic Fleet|Caldari Navy|Ammatar Navy|Khanid Navy|Syndicate|Thukker|Guristas|Serpentis|Sansha|True Sansha|Blood|Dark Blood|Angel|Domination|Shadow|Dread Guristas|Mordu's|CONCORD)\s+/;
function displayTypeID(typeID) {
  const id = positive(typeID);
  if (!id) return 0;
  if (displayIDCache.has(id)) return displayIDCache.get(id);
  let shown = attempt(() => deps.progression().techOneVariant(id), 0) || 0;
  if (!shown || shown === id) {
    const name = typeName(id);
    if (FACTION_PREFIX.test(name)) {
      const stripped = resolveName(name.replace(FACTION_PREFIX, ""));
      if (stripped) shown = stripped;
    }
  }
  if (!shown) shown = id;
  displayIDCache.set(id, shown);
  return shown;
}

// A hull's fitting template grouped by slot, for the detail drawer: fitted
// modules by slot family (a reviewed rung's fitSlotPlan wins when it has
// one), then drones, fighters and cargo (charges and fuel) with counts.
// Every entry is shown in its pure Tech I form (see displayTypeID).
function fittingOf(rung) {
  const groups = { high: new Map(), med: new Map(), low: new Map(), rig: new Map(), subsystem: new Map(), service: new Map() };
  const add = (family, typeID, count = 1, kind = undefined) => {
    const id = displayTypeID(typeID);
    if (!id || !(count > 0)) return;
    const bucket = groups[family] || groups.high;
    const kept = bucket.get(id) || { typeID: id, name: typeName(id), count: 0 };
    kept.count += count;
    if (kind) kept.kind = kind;
    bucket.set(id, kept);
  };
  if (Array.isArray(rung.fitSlotPlan) && rung.fitSlotPlan.length) {
    for (const slot of rung.fitSlotPlan) {
      const family = ["high", "med", "low", "rig", "subsystem", "service"].includes(slot.family)
        ? slot.family : slotFamilyOf(slot.typeID);
      add(family, slot.typeID);
    }
  } else {
    for (const typeID of rung.moduleTypeIDs || []) add(slotFamilyOf(displayTypeID(typeID)), typeID);
  }
  const drones = new Map();
  const addDrone = (typeID, count, kind) => {
    const id = displayTypeID(typeID);
    if (!id || !(count > 0)) return;
    const kept = drones.get(`${kind}:${id}`) || { typeID: id, name: typeName(id), count: 0, kind };
    kept.count += count;
    drones.set(`${kind}:${id}`, kept);
  };
  for (const typeID of rung.droneTypeIDs || []) addDrone(typeID, 1, "drone");
  for (const typeID of rung.fighterTypeIDs || []) addDrone(typeID, 1, "fighter");
  for (const entry of rung.fitCargoPlan || []) {
    if (entry && positive(entry.typeID) && positive(entry.quantity)) addDrone(entry.typeID, positive(entry.quantity), "cargo");
  }
  for (const typeID of rung.cargoTypeIDs || []) addDrone(typeID, 1, "cargo");
  const list = (bucket) => [...bucket.values()];
  return {
    high: list(groups.high), med: list(groups.med), low: list(groups.low), rig: list(groups.rig),
    subsystem: list(groups.subsystem), service: list(groups.service), drones: [...drones.values()],
  };
}

function makeNode(specId, laneId, rung, classes = {}) {
  const typeID = positive(rung && rung.hullTypeID);
  if (!typeID) return null;
  const info = typeInfo(typeID);
  const fallbackName = rung.hull || String(rung.name || "").split(" (")[0].trim();
  return {
    key: `${laneId}-${typeID}`,
    specId,
    laneId,
    typeID,
    name: String(info.name || fallbackName || `Type ${typeID}`).trim() || `Type ${typeID}`,
    classLabel: classes.classLabel || String(info.groupName || classes.tierLabel || ""),
    tech: techOf(typeID, rung),
    minBalance: Math.max(0, Number(rung.minBalance) || 0),
    gate: classes.gate || "",
    capitalKind: classes.capitalKind || "",
    customKind: classes.customKind || "",
    rung,
    nextKeys: [],
    apex: true,
  };
}

function connectChain(nodes, nextKeysOf = null) {
  nodes.forEach((node, index) => {
    if (!node) return;
    const next = nextKeysOf ? nextKeysOf(node, index) : (nodes[index + 1] ? [nodes[index + 1].key] : []);
    node.nextKeys = (next || []).filter(Boolean);
  });
}

function customLaneForCorp(corporationID) {
  // A corporation's own security fits (playerBotCorpDoctrineRuntime), else
  // its ship-style fits (playerBotFitCatalogRuntime styledRungs).
  const described = attempt(() => deps.corpDoctrine().describe(corporationID), null);
  const role = described && (described.roles || []).find((entry) => entry.role === "security");
  const own = role && Array.isArray(role.corp) ? role.corp : [];
  if (own.length) {
    const rungs = [];
    for (const entry of own) {
      const hullTypeID = positive(entry.hullTypeID) || resolveName(entry.hull);
      if (!hullTypeID) continue;
      const ids = (names) => (names || []).map((name) => positive(name) || resolveName(name)).filter(Boolean);
      rungs.push(stableCustomDoctrineRung({
        name: entry.name || entry.hull || "",
        hullTypeID,
        moduleTypeIDs: ids(entry.modules || entry.moduleTypeIDs),
        droneTypeIDs: ids(entry.drones || entry.droneTypeIDs),
        cargoTypeIDs: ids(entry.charges || entry.cargoTypeIDs),
        minBalance: Number(entry.minBalance) || 0,
      }));
    }
    if (rungs.length) return { kind: "doctrine", rungs };
  }
  const styled = attempt(() => deps.fitCatalog().styledRungs(positive(corporationID), "security") || [], []) || [];
  if (styled.length) {
    // One representative per hull (the highest tier offering it), ascending.
    const byHull = new Map();
    for (const rung of styled) {
      const typeID = positive(rung.hullTypeID);
      if (!typeID) continue;
      const kept = byHull.get(typeID);
      if (!kept || (Number(rung.tier) || 0) > (Number(kept.tier) || 0)) byHull.set(typeID, rung);
    }
    const rungs = [...byHull.values()].sort((a, b) =>
      (Number(a.tier) || 0) - (Number(b.tier) || 0) || String(a.name || "").localeCompare(String(b.name || "")));
    if (rungs.length) return { kind: "style", rungs };
  }
  return null;
}

function buildGraph(corpIDs) {
  const nodes = [];
  const byKey = new Map();
  const addNode = (node) => {
    if (!node || byKey.has(node.key)) return node && byKey.get(node.key);
    nodes.push(node);
    byKey.set(node.key, node);
    return node;
  };
  const lanesOf = (spec) => (spec.lanes || []);
  const specs = [];
  const operations = deps.operations();
  const ladders = stableBaseShipLadders(operations);
  const catalog = attempt(() => deps.progression().getDoctrineCatalog(), {}) || {};
  const doctrines = attempt(() => deps.progression().DOCTRINES, null) || DOCTRINES;

  // ------------------------------------------------------------- security
  const security = {
    id: "security", label: "Security", icon: "shield",
    description: "Weapon doctrines (T1–T7 subcapitals with a T8 capital fork), corporation doctrine and ship-style lanes, and strategic capitals.",
    tree: null, lanes: [],
  };
  // Corporation custom / style lanes: one per corporation that has one,
  // each its own chain. Merging hulls across corporations would link one
  // corporation's last hull to another's first (polluting readyForNext)
  // and show other corporations' hulls in a single-corporation view.
  const customByCorp = new Map();
  for (const corpID of corpIDs) {
    const custom = customLaneForCorp(corpID);
    if (!custom || !custom.rungs.length) continue;
    customByCorp.set(corpID, new Set(custom.rungs.map((rung) => positive(rung.hullTypeID)).filter(Boolean)));
    const laneId = `${CUSTOM_LANE_ID}-${corpID}`;
    const customNodes = custom.rungs.map((rung) => addNode(makeNode("security", laneId, rung, {
      customKind: custom.kind,
      tierLabel: custom.kind === "doctrine" ? "Corporation fit" : (rung.tier ? `T${rung.tier}` : "Corporation style"),
    }))).filter(Boolean);
    connectChain(customNodes);
    security.lanes.push({
      id: laneId, corporationID: corpID,
      tag: custom.kind === "doctrine" ? "CORP DOCTRINE" : "CORP STYLE",
      tagKind: "style",
      title: custom.kind === "doctrine" ? "Corporation doctrine fits" : "Corporation ship style",
      subtitle: custom.kind === "doctrine"
        ? "Fits set on this corporation's Corporations page, climbed in order."
        : "Hulls from the corporation's ship style, smallest tier first.",
      rungs: customNodes.map((node) => node.key), fork: [],
    });
  }

  const doctrineSubtitles = {
    drone: "Drone hulls · T1–T7 subcapitals + T8 capital fork",
    missile: "Missile hulls · T1–T7 subcapitals + T8 capital fork",
    projectile: "Projectile hulls · T1–T7 subcapitals + T8 capital fork",
    hybrid: "Hybrid turret hulls · T1–T7 subcapitals + T8 capital fork",
    laser: "Laser hulls · T1–T7 subcapitals + T8 capital fork",
  };
  for (const doctrine of doctrines) {
    const line = (catalog.security || []).filter((rung) => rung.weaponDoctrine === doctrine);
    const subcaps = line.filter((rung) => !rung.capitalClass).sort((a, b) => (a.weaponTier || 0) - (b.weaponTier || 0));
    const forkRungs = line.filter((rung) => rung.capitalClass)
      .sort((a, b) => String(a.capitalBranch).localeCompare(String(b.capitalBranch)));
    const laneId = `sec-${slug(doctrine)}`;
    const rungNodes = subcaps.map((rung) => addNode(makeNode("security", laneId, rung,
      { tierLabel: `T${rung.weaponTier || 1}`, classLabel: "" }))).filter(Boolean);
    const t7 = rungNodes[rungNodes.length - 1];
    if (t7) t7.classLabel = t7.classLabel || `T${subcaps[subcaps.length - 1].weaponTier || 7}`;
    for (const node of rungNodes) {
      const tier = node.rung.weaponTier || 1;
      const group = String(typeInfo(node.typeID).groupName || "");
      node.classLabel = group ? `T${tier} ${group}` : `T${tier}`;
    }
    const forkNodes = forkRungs.map((rung) => {
      const kind = rung.capitalBranch === "dreadnought" ? "dread" : "carrier";
      const node = addNode(makeNode("security", laneId, rung, {
        capitalKind: kind, gate: needText(kind),
        tierLabel: "T8", classLabel: `T8 ${rung.capitalBranch === "dreadnought" ? "Dreadnought" : "Carrier"}`,
      }));
      return node;
    }).filter(Boolean);
    connectChain(rungNodes, (node, index) =>
      index < rungNodes.length - 1 ? [rungNodes[index + 1].key]
        : forkNodes.map((fork) => fork.key));
    security.lanes.push({
      id: laneId, tag: String(doctrine).toUpperCase(), tagKind: "",
      title: `${String(doctrine)[0].toUpperCase()}${String(doctrine).slice(1)} doctrine`,
      subtitle: doctrineSubtitles[doctrine] || "T1–T7 subcapitals + T8 capital fork",
      rungs: rungNodes.map((node) => node.key),
      fork: forkNodes.map((node) => node.key),
    });
  }
  const capitalKinds = [
    ["carrier", "Carrier"], ["fax", "Force Auxiliary"], ["dread", "Dreadnought"],
    ["super", "Supercarrier"], ["titan", "Titan"],
  ];
  const capitalNodes = [];
  for (const [kind, label] of capitalKinds) {
    const rung = attempt(() => deps.capital().capitalRung(kind), null);
    if (!rung || !positive(rung.hullTypeID)) continue;
    const node = addNode(makeNode("security", "sec-capitals", rung,
      { capitalKind: kind, gate: needText(kind), classLabel: label }));
    if (node) capitalNodes.push(node);
  }
  if (capitalNodes.length) {
    connectChain(capitalNodes);
    security.lanes.push({
      id: "sec-capitals", tag: "STRATEGIC CAPITALS", tagKind: "cap",
      title: "Corporation & alliance strategic capitals",
      subtitle: "Force auxiliaries, supercarriers and titans, gated by membership, home security space and held sovereignty.",
      rungs: capitalNodes.map((node) => node.key), fork: [],
    });
  }
  specs.push(security);

  // --------------------------------------------------------------- mining
  const miningCatalog = catalog.mining || [];
  const byBranch = (branch) => miningCatalog.filter((rung) => rung.miningBranch === branch)
    .sort((a, b) => (a.miningTier || 0) - (b.miningTier || 0));
  const miningClass = (branch, tier) => {
    if (branch === "starter") return "Mining Frigate";
    if (branch === "command") return tier >= 4 ? "Capital Industrial Ship" : "Industrial Command Ship";
    return tier >= 3 ? "Exhumer" : "Mining Barge";
  };
  const branchDefs = [
    ["yield", "Yield line", "Solo belt and moon mining"],
    ["tank", "Tank line", "Low/null-sec belts"],
    ["fleet", "Fleet yield line", "Mining with a command ship"],
    ["command", "Command line", "Foreman bursts and compression"],
  ];
  const starterRung = byBranch("starter")[0] || null;
  const starterNode = starterRung ? addNode(makeNode("mining", "mining-main", starterRung, { classLabel: miningClass("starter", 1) })) : null;
  const branches = [];
  for (const [branch, label, hint] of branchDefs) {
    let rungs = byBranch(branch);
    if (branch === "command") {
      // The Rorqual tops the command line (the mining-command ladder).
      const rorqual = (ladders["mining-command"] || []).find((rung) => positive(rung.hullTypeID) === 28352)
        || (ladders["mining-command"] || [])[1];
      if (rorqual && !rungs.some((rung) => positive(rung.hullTypeID) === positive(rorqual.hullTypeID))) {
        rungs = [...rungs, stableRorqualCommandRung(rorqual)];
      }
    }
    const branchNodes = rungs.map((rung, index) => addNode(makeNode("mining", `mining-${branch}`, rung,
      { classLabel: miningClass(branch, rung.miningTier || index + 2),
        capitalKind: positive(rung.hullTypeID) === 28352 ? "rorqual" : "",
        gate: positive(rung.hullTypeID) === 28352 ? needText("rorqual") : "" }))).filter(Boolean);
    connectChain(branchNodes);
    branches.push({ id: branch, label, hint, rungs: branchNodes.map((node) => node.key) });
  }
  if (starterNode) {
    starterNode.nextKeys = branches.filter((branch) => branch.rungs.length).map((branch) => branch.rungs[0]);
  }
  const mining = {
    id: "mining", label: "Mining & support", icon: "ore",
    description: "The Venture branches into yield, tank, fleet and industrial command lines, plus ore hauling and salvage.",
    tree: starterNode ? {
      id: "mining-main", title: "Mining progression tree",
      subtitle: "Pilots take the branch their home space and hash give them; low/null-sec miners start with the tank line.",
      starter: starterNode.key, branches,
    } : null,
    lanes: [],
  };
  const supportLane = (laneId, tag, title, subtitle, rungs) => {
    const laneNodes = rungs.map((rung) => addNode(makeNode("mining", laneId, rung, {}))).filter(Boolean);
    connectChain(laneNodes);
    if (laneNodes.length) mining.lanes.push({
      id: laneId, tag, tagKind: "", title, subtitle,
      rungs: laneNodes.map((node) => node.key), fork: [],
    });
  };
  supportLane("min-ore-hauler", "ORE HAULER", "Fleet ore hauler", "Carries compressed ore from the command ship's fleet hold to the hub.", ladders["ore-hauler"] || []);
  supportLane("min-salvage", "SALVAGE", "Anomaly salvage", "Tractors and salvages cleared combat sites.", ladders.salvage || []);
  specs.push(mining);

  // ---------------------------------------------------------------- trade
  const trade = {
    id: "trade", label: "Trade & hauling", icon: "cargo",
    description: "Each trader climbs its own empire race's hauler line: industrial, deep space transport, freighter, jump freighter.",
    tree: null, lanes: [],
  };
  const tradeTierNames = ["", "Industrial", "Deep Space Transport", "Freighter", "Jump Freighter"];
  for (const raceID of [1, 2, 4, 8]) {
    const rungs = (ladders.trade || []).filter((rung) => Number(rung.raceID) === raceID)
      .sort((a, b) => (a.tier || 0) - (b.tier || 0));
    if (!rungs.length) continue;
    const laneId = `trd-${slug(TRADE_RACE_NAMES[raceID])}`;
    const laneNodes = rungs.map((rung) => addNode(makeNode("trade", laneId, rung, {
      classLabel: tradeTierNames[rung.tier] || "",
      gate: rung.tier === 3 ? needText("freighter") : rung.tier === 4 ? needText("jump-freighter") : "",
      capitalKind: rung.tier === 3 ? "freighter" : rung.tier === 4 ? "jump-freighter" : "",
    }))).filter(Boolean);
    connectChain(laneNodes);
    trade.lanes.push({
      id: laneId, tag: String(TRADE_RACE_NAMES[raceID]).toUpperCase(), tagKind: "",
      title: `${TRADE_RACE_NAMES[raceID]} hauler line`,
      subtitle: `Race ${raceID} traders · T1 Industrial to T4 Jump Freighter`,
      rungs: laneNodes.map((node) => node.key), fork: [],
    });
  }
  specs.push(trade);

  // --------------------------------------------------------------- piracy
  const piracy = {
    id: "piracy", label: "Piracy", icon: "target",
    description: "Tackle and roaming lines ending in pirate faction cruisers.",
    tree: null, lanes: [],
  };
  for (const doctrine of doctrines) {
    const rungs = (catalog.piracy || []).filter((rung) => rung.weaponDoctrine === doctrine)
      .sort((a, b) => (a.weaponTier || 0) - (b.weaponTier || 0));
    if (!rungs.length) continue;
    const laneId = `pir-${slug(doctrine)}`;
    const laneNodes = rungs.map((rung) => addNode(makeNode("piracy", laneId, rung, { tierLabel: `T${rung.weaponTier || 1}` }))).filter(Boolean);
    for (const node of laneNodes) {
      const group = String(typeInfo(node.typeID).groupName || "");
      node.classLabel = group ? `T${node.rung.weaponTier || 1} ${group}` : `T${node.rung.weaponTier || 1}`;
    }
    connectChain(laneNodes);
    piracy.lanes.push({
      id: laneId, tag: String(doctrine).toUpperCase(), tagKind: "",
      title: `${String(doctrine)[0].toUpperCase()}${String(doctrine).slice(1)} tackle line`,
      subtitle: "T1–T4 piracy roam hulls",
      rungs: laneNodes.map((node) => node.key), fork: [],
    });
  }
  specs.push(piracy);

  // ---------------------------------------------------------- exploration
  const exploration = {
    id: "exploration", label: "Exploration", icon: "world",
    description: "Racial scan frigates converge into the Sisters of EVE Astero and Stratios.",
    tree: null, lanes: [],
  };
  {
    const starterNodes = [1, 2, 4, 8]
      .map((raceID) => attempt(() => deps.explorationFits().starterForRace(raceID), null))
      .filter(Boolean)
      .map((rung) => addNode(makeNode("exploration", "exp-soe", rung, { classLabel: "Exploration Frigate" })))
      .filter(Boolean);
    const soeRungs = ladders.exploration || [];
    const soeNodes = soeRungs.map((rung) => addNode(makeNode("exploration", "exp-soe", rung, {
      classLabel: positive(rung.hullTypeID) === 33470 ? "CovOps Cruiser" : "CovOps Frigate",
    }))).filter(Boolean);
    connectChain(soeNodes);
    for (const starter of starterNodes) starter.nextKeys = soeNodes.length ? [soeNodes[0].key] : [];
    if (starterNodes.length || soeNodes.length) {
      exploration.lanes.push({
        id: "exp-soe", tag: "SISTERS OF EVE", tagKind: "",
        title: "Racial scan frigates → Astero → Stratios",
        subtitle: "Core probe launcher with relic and data analyzers, taken from the pilot's own race starter.",
        starters: starterNodes.map((node) => node.key),
        rungs: soeNodes.map((node) => node.key), fork: [],
      });
    }
  }
  specs.push(exploration);

  // -------------------------------------------------------------- sovlogi
  const sovlogi = {
    id: "sovlogi", label: "Sovereignty & logistics", icon: "flag",
    description: "Fleet remote-repair logistics hulls, entosis capture ships, structure haulers and cyno frigates.",
    tree: null, lanes: [],
  };
  {
    const table = attempt(() => deps.fitCatalog().doctrine("logistics"), null) || [];
    const seen = new Set();
    const logiNodes = [];
    table.forEach((row, index) => {
      const rung = row && row.logistics;
      if (!rung || !positive(rung.hullTypeID) || seen.has(positive(rung.hullTypeID))) return;
      seen.add(positive(rung.hullTypeID));
      const node = addNode(makeNode("sovlogi", "logi-fleet", rung,
        { classLabel: index < 2 ? "Logistics Frigate" : "Logistics Cruiser" }));
      if (node) logiNodes.push(node);
    });
    connectChain(logiNodes);
    if (logiNodes.length) sovlogi.lanes.push({
      id: "logi-fleet", tag: "FLEET LOGISTICS", tagKind: "",
      title: "Fleet remote-repair logistics ladder",
      subtitle: "Assigned to combat, war and freighter escort fleets.",
      rungs: logiNodes.map((node) => node.key), fork: [],
    });
  }
  const utilityNodes = [
    ["sov-entosis", "SOV", "Entosis capture ship", "Carries the entosis link that captures and defends sovereignty structures.", (ladders.sovereignty || [])[0]],
    ["sov-structure", "STRUCTURE", "Upwell structure hauler", "Hauls structure packages and cores for the corporation.", (ladders.logistics || [])[0]],
    ["sov-cyno", "CYNO", "Cyno beacon frigate", "Lights cynosural fields for capital fleets.", attempt(() => deps.capital().cynoRung(), null)],
  ];
  for (const [laneId, tag, title, subtitle, rung] of utilityNodes) {
    if (!rung) continue;
    const node = addNode(makeNode("sovlogi", laneId, rung, {}));
    if (!node) continue;
    sovlogi.lanes.push({
      id: laneId, tag, tagKind: "", title, subtitle, rungs: [node.key], fork: [],
    });
  }
  specs.push(sovlogi);

  // Shared hulls and next labels, once every lane exists.
  const laneByNodeKey = new Map();
  for (const spec of specs) {
    const note = (key, laneId) => laneByNodeKey.set(key, { spec, laneId });
    if (spec.tree) {
      note(spec.tree.starter, spec.tree.id);
      for (const branch of spec.tree.branches) for (const key of branch.rungs) note(key, spec.tree.id);
    }
    for (const lane of spec.lanes || []) {
      for (const key of [...(lane.starters || []), ...lane.rungs, ...(lane.fork || [])]) note(key, lane.id);
    }
  }
  const typeCounts = new Map();
  for (const node of nodes) typeCounts.set(node.typeID, (typeCounts.get(node.typeID) || 0) + 1);
  // Fitting templates: the ship-style lane's rungs are community catalog
  // fits (faction/T2 replacements pilots may buy themselves), so those
  // nodes show the hull's standard progression/ladder template instead.
  // Corporation doctrine fits are that corporation's own standard and keep
  // their modules (still shown in pure Tech I form by fittingOf).
  const standardPools = {
    security: catalog.security || [], piracy: catalog.piracy || [], mining: catalog.mining || [],
  };
  const ladderPool = ["security", "piracy", "mining", "exploration", "trade", "sovereignty", "logistics", "mining-command", "salvage", "ore-hauler"]
    .flatMap((role) => ladders[role] || []);
  const standardRungFor = (node) => {
    const pools = [standardPools[node.specId], standardPools.security, standardPools.piracy, standardPools.mining, ladderPool]
      .filter(Boolean);
    for (const pool of pools) {
      const found = pool.find((rung) => positive(rung.hullTypeID) === node.typeID);
      if (found) return found;
    }
    return null;
  };
  let resolver = null;
  try { resolver = deps.resolver(); } catch (_) { resolver = null; }
  for (const node of nodes) {
    // The pure-T1 master fit for this exact node (or hull) is the template;
    // ship-style lanes fall back to the standard progression/ladder rung,
    // and corporation doctrine fits keep their own modules (still shown
    // in pure Tech I form by fittingOf).
    const isCustomDoctrine = node.laneId.startsWith(CUSTOM_LANE_ID) && node.customKind === "doctrine";
    const master = isCustomDoctrine ? null
      : attempt(() => resolver?.getMasterFitByNodeKey?.(node.key), null)
        || attempt(() => resolver?.getMasterFitForHull?.(node.specId, node.typeID, {
          doctrine: node.rung && node.rung.weaponDoctrine,
          branch: node.rung && node.rung.miningBranch,
          capitalBranch: node.rung && node.rung.capitalBranch,
          raceID: node.rung && node.rung.raceID,
        }), null);
    const displayRung = master
      || (node.laneId.startsWith(CUSTOM_LANE_ID) && node.customKind !== "doctrine"
        ? (standardRungFor(node) || node.rung) : node.rung);
    node.fitting = fittingOf(displayRung);
  }
  for (const node of nodes) {
    node.sharedHull = (typeCounts.get(node.typeID) || 0) > 1;
    node.apex = !node.nextKeys.length;
    node.nextHullLabel = node.nextKeys.map((key) => (byKey.get(key) || {}).name || "").filter(Boolean).join(" / ");
    if (node.classLabel && node.specId === "security" && node.laneId.startsWith("sec-") && !node.capitalKind) {
      // keep the T-tier class label built above
    } else if (!node.classLabel) {
      node.classLabel = String(typeInfo(node.typeID).groupName || "");
    }
  }
  return { specs, nodes, byKey, customByCorp, laneByNodeKey };
}

// ------------------------------------------------------------ attribution

function laneOfNode(graph, node) {
  return graph.laneByNodeKey.get(node.key) || { spec: null, laneId: node.laneId };
}

function attributePilot(graph, nodesByType, pilot) {
  const candidates = (nodesByType.get(pilot.shipTypeID) || []).filter((node) => {
    // A corporation's custom lane only counts for that corporation's pilots.
    if (!node.laneId.startsWith(CUSTOM_LANE_ID)) return true;
    const owned = graph.customByCorp.get(pilot.corporationID);
    return Boolean(owned && owned.has(node.typeID)
      && node.laneId === `${CUSTOM_LANE_ID}-${pilot.corporationID}`);
  });
  if (!candidates.length) return null;
  const specialtySpec = {
    security: "security", piracy: "piracy", trade: "trade", mining: "mining",
    industry: "mining", planetary: "mining", exploration: "exploration", sovereignty: "sovlogi",
  }[pilot.specialty];
  const doctrine = attempt(() => deps.progression().doctrineForPilot(pilot.botRef), "") || "";
  const raceName = slug(TRADE_RACE_NAMES[pilot.raceID] || "Caldari");
  const laneRank = (node) => {
    const { spec, laneId } = laneOfNode(graph, node);
    const specIndex = SPEC_ORDER.indexOf(node.specId);
    const order = (specIndex >= 0 ? specIndex : 99) * 0.01;
    if (!specialtySpec || !spec || spec.id !== specialtySpec) return 50 + order;
    let rank = 0;
    if (node.laneId.startsWith(CUSTOM_LANE_ID) && (pilot.specialty === "security" || pilot.specialty === "sovereignty")) rank = -10;
    if (node.specId === "security" && laneId === `sec-${slug(doctrine)}`) rank = Math.min(rank, -5);
    if (node.specId === "piracy" && laneId === `pir-${slug(doctrine)}`) rank = Math.min(rank, -5);
    if (node.specId === "trade" && laneId === `trd-${raceName}`) rank = Math.min(rank, -5);
    return rank + order;
  };
  return candidates.slice().sort((a, b) => laneRank(a) - laneRank(b))[0] || null;
}

// ------------------------------------------------------------------ model

function buildModel(now) {
  const roster = attempt(() => deps.bots().getPlanningRoster(), null)
    || attempt(() => deps.bots().listBots(), []) || [];
  const pilots = [];
  const corpIDsSet = new Set();
  for (const bot of roster) {
    if (!bot || !positive(bot.characterID)) continue;
    const char = attempt(() => {
      const characters = deps.characters();
      const read = characters.peekCharacterRecord || characters.readSharedCharacterRecord || characters.getCharacterRecord;
      return (typeof read === "function" ? read(positive(bot.characterID)) : null) || {};
    }, {}) || {};
    const corporationID = positive(char.corporationID) || positive(bot.corporationID) || positive(bot.specialtyCorporationID);
    if (!corporationID) continue;
    corpIDsSet.add(corporationID);
    pilots.push({
      bot,
      characterID: positive(bot.characterID),
      characterName: String(char.characterName || bot.characterName || ""),
      corporationID,
      specialty: String(bot.specialty || ""),
      raceID: botRaceID(bot, char),
      shipTypeID: positive(char.shipTypeID),
      botRef: { ...bot, characterID: positive(bot.characterID), raceID: botRaceID(bot, char), corporationID },
    });
  }
  const corpIDs = [...corpIDsSet].sort((a, b) => a - b);
  const graph = buildGraph(corpIDs);
  const nodesByType = new Map();
  for (const node of graph.nodes) {
    if (!nodesByType.has(node.typeID)) nodesByType.set(node.typeID, []);
    nodesByType.get(node.typeID).push(node);
  }

  const operations = deps.operations();
  const pilotAgg = new Map(); // nodeKey -> Map corpID -> agg
  const waitingHullByCorpType = new Map(); // `${corp}:${nextTypeID}` -> count
  const unmappedPilotsList = []; // { corporationID, typeID } for scoped rollups
  const aggFor = (nodeKey, corpID) => {
    if (!pilotAgg.has(nodeKey)) pilotAgg.set(nodeKey, new Map());
    const byCorp = pilotAgg.get(nodeKey);
    if (!byCorp.has(corpID)) byCorp.set(corpID, { pilots: 0, readyForNext: 0, upgradingNow: 0, waitingIsk: 0, waitingHull: 0, training: 0 });
    return byCorp.get(corpID);
  };
  for (const pilot of pilots) {
    if (!pilot.shipTypeID) continue;
    const node = attributePilot(graph, nodesByType, pilot);
    if (!node) {
      unmappedPilotsList.push({ corporationID: pilot.corporationID, typeID: pilot.shipTypeID });
      continue;
    }
    const agg = aggFor(node.key, pilot.corporationID);
    agg.pilots += 1;
    const nextRungs = node.nextKeys.map((key) => (graph.byKey.get(key) || {}).rung).filter(Boolean);
    if (!nextRungs.length) continue;
    const readyRung = nextRungs.find((rung) => attempt(() => operations.canUseRung(pilot.botRef, rung) === true, false));
    if (!readyRung) { agg.training += 1; continue; }
    agg.readyForNext += 1;
    const operation = attempt(() => (typeof operations.peekOperation === "function"
      ? operations.peekOperation(pilot.characterID) : operations.getOperation(pilot.characterID)), null);
    if (operation && ["upgrade", "capital-purchase"].includes(String(operation.kind || ""))) {
      agg.upgradingNow += 1;
      continue;
    }
    const balance = attempt(() => Number(deps.wallet().getCharacterWallet(pilot.characterID)?.balance) || 0, 0);
    if (balance < Math.max(0, Number(readyRung.minBalance) || 0)) {
      agg.waitingIsk += 1;
    } else {
      agg.waitingHull += 1;
      const key = `${pilot.corporationID}:${positive(readyRung.hullTypeID)}`;
      waitingHullByCorpType.set(key, (waitingHullByCorpType.get(key) || 0) + 1);
    }
  }

  // Industry, stock and demand per (corporation, hull type).
  const industry = deps.industry();
  const hullTypes = new Set(graph.nodes.map((node) => node.typeID));
  const supplyByCorpType = new Map(); // corpID -> Map typeID -> supply
  const membersByCorp = new Map();
  for (const pilot of pilots) {
    if (!membersByCorp.has(pilot.corporationID)) membersByCorp.set(pilot.corporationID, []);
    membersByCorp.get(pilot.corporationID).push(pilot.bot);
  }
  for (const corpID of corpIDs) {
    const members = membersByCorp.get(corpID) || [];
    const plan = attempt(() => industry.getPlan(corpID), null) || null;
    const queue = attempt(() => industry.getQueue(corpID), []) || [];
    const stock = {};
    const stations = new Set();
    const hqStation = attempt(() => industry.headquarters(corpID), 0);
    const hubStation = positive(plan && plan.hubStationID) || attempt(() => industry.hubFor(corpID), 0);
    if (positive(hqStation)) stations.add(positive(hqStation));
    if (positive(hubStation)) stations.add(positive(hubStation));
    const offices = new Set();
    for (const stationID of stations) {
      const officeID = attempt(() => industry.officeLocationID(corpID, stationID), 0);
      if (positive(officeID)) offices.add(positive(officeID));
    }
    for (const officeID of offices) {
      const held = attempt(() => industry.corpStock(corpID, officeID), {}) || {};
      for (const [typeID, units] of Object.entries(held)) {
        stock[typeID] = (stock[typeID] || 0) + Math.max(0, Number(units) || 0);
      }
    }
    const inProduction = {};
    const queuedJobs = {};
    for (const job of plan && plan.jobs || []) {
      const typeID = positive(job.productTypeID || job.typeID);
      if (!typeID) continue;
      if (job.activity && job.activity !== "manufacturing") continue;
      const units = positive(job.units || job.quantity)
        || positive(job.runs) * Math.max(1, positive(job.outputPerRun || 1));
      if (!units) continue;
      if (job.status === "running" || job.status === "claimed") {
        inProduction[typeID] = (inProduction[typeID] || 0) + units;
      } else if (job.status === "queued" && job.reason !== "queue") {
        queuedJobs[typeID] = (queuedJobs[typeID] || 0) + units;
      }
    }
    const queuedManual = {};
    for (const entry of queue) {
      const typeID = positive(entry.typeID);
      if (!typeID || entry.status === "done") continue;
      const remaining = Math.max(0, positive(entry.quantity) - positive(entry.built));
      if (remaining) queuedManual[typeID] = (queuedManual[typeID] || 0) + remaining;
    }
    const demand = {};
    const stockTargets = attempt(() => deps.corpShipStock().stockTargets(corpID, members), []) || [];
    for (const target of stockTargets) {
      const typeID = positive(target.typeID);
      if (!typeID) continue;
      demand[typeID] = Math.max(demand[typeID] || 0, positive(target.units));
    }
    for (const target of (plan && plan.targets) || []) {
      if (!["doctrine", "stock"].includes(String(target.reason || ""))) continue;
      const typeID = positive(target.typeID);
      if (!typeID) continue;
      demand[typeID] = Math.max(demand[typeID] || 0, positive(target.units));
    }
    const byType = new Map();
    const supplyFor = (typeID) => {
      if (!byType.has(typeID)) {
        byType.set(typeID, {
          stock: positive(stock[String(typeID)]),
          inProduction: positive(inProduction[typeID]),
          queued: positive(queuedJobs[typeID]) + positive(queuedManual[typeID]),
          demand: positive(demand[typeID]),
          shortage: 0,
        });
      }
      return byType.get(typeID);
    };
    for (const typeID of hullTypes) {
      const supply = supplyFor(typeID);
      supply.shortage = Math.max(0, supply.demand - supply.stock - supply.inProduction);
    }
    // Market misses with nothing in stock or building are real shortages:
    // pilots who are skill- and ISK-ready are waiting on this hull.
    const miss = deps.doctrineMiss();
    for (const [key, waiting] of waitingHullByCorpType) {
      const [corpKey, typeKey] = key.split(":");
      if (positive(corpKey) !== corpID) continue;
      const typeID = positive(typeKey);
      const status = attempt(() => miss.getHullMissStatus(typeID, now), null);
      if (!status || !(status.count > 0)) continue;
      const supply = supplyFor(typeID);
      if (supply.stock === 0 && supply.inProduction === 0) {
        supply.shortage = Math.max(supply.shortage, Math.min(waiting, status.count));
      }
    }
    supplyByCorpType.set(corpID, byType);
  }

  // Corporation directory entries (all corporations, every scope).
  const corporations = corpIDs.map((corpID) => {
    const record = attempt(() => deps.corporations().getCorporationRecord(corpID), {}) || {};
    const members = membersByCorp.get(corpID) || [];
    const specialtyCounts = new Map();
    for (const bot of members) {
      const specialty = String(bot.specialty || "");
      if (specialty) specialtyCounts.set(specialty, (specialtyCounts.get(specialty) || 0) + 1);
    }
    const specialty = [...specialtyCounts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0];
    const hqStation = attempt(() => industry.headquarters(corpID), 0);
    let hqName = "";
    if (positive(hqStation)) {
      const station = attempt(() => deps.world().getStationByID(positive(hqStation)), null);
      const structure = station ? null : attempt(() => deps.structures().getStructureByID(positive(hqStation), { refresh: false }), null);
      hqName = String((station && (station.stationName || station.name)) || (structure && (structure.itemName || structure.name)) || "");
    }
    const styleRows = attempt(() => deps.styles().describe(corpID), []) || [];
    const shipStyle = (Array.isArray(styleRows) ? styleRows : [])
      .map((row) => String(row.text || "")).filter(Boolean).join("; ");
    return {
      corporationID: corpID,
      corporationName: String(record.corporationName || record.name || `Corporation ${corpID}`),
      ticker: String(record.tickerName || record.ticker || ""),
      botRun: Boolean(record && record.isNPC === false && record.ceoID
        && attempt(() => deps.bots().hasBotProfile(record.ceoID) === true, false)),
      specialty: specialty ? specialty[0] : "",
      specialtyLabel: specialty ? `${specialty[0][0].toUpperCase()}${specialty[0].slice(1)}` : "",
      hqName,
      shipStyle,
      pilots: members.length,
    };
  });

  return {
    generatedAt: new Date(now).toISOString(),
    graph, pilots, corpIDs, corporations, pilotAgg, supplyByCorpType, unmappedPilotsList, hullTypes, waitingHullByCorpType,
  };
}

// ---------------------------------------------------------------- assembly

const ZERO_AGG = Object.freeze({ pilots: 0, readyForNext: 0, upgradingNow: 0, waitingIsk: 0, waitingHull: 0, training: 0 });
function zeroAgg() {
  return { pilots: 0, readyForNext: 0, upgradingNow: 0, waitingIsk: 0, waitingHull: 0, training: 0 };
}

function aggForCorp(model, nodeKey, corpID) {
  const byCorp = model.pilotAgg.get(nodeKey);
  return (byCorp && byCorp.get(corpID)) || ZERO_AGG;
}

function sumAgg(model, nodeKey, corpFilter) {
  const out = zeroAgg();
  const byCorp = model.pilotAgg.get(nodeKey);
  if (!byCorp) return out;
  if (corpFilter && corpFilter.size === 1) {
    const onlyCorpID = corpFilter.values().next().value;
    const agg = byCorp.get(onlyCorpID);
    if (!agg) return out;
    out.pilots = agg.pilots;
    out.readyForNext = agg.readyForNext;
    out.upgradingNow = agg.upgradingNow;
    out.waitingIsk = agg.waitingIsk;
    out.waitingHull = agg.waitingHull;
    out.training = agg.training;
    return out;
  }
  for (const [corpID, agg] of byCorp) {
    if (corpFilter && !corpFilter.has(corpID)) continue;
    out.pilots += agg.pilots;
    out.readyForNext += agg.readyForNext;
    out.upgradingNow += agg.upgradingNow;
    out.waitingIsk += agg.waitingIsk;
    out.waitingHull += agg.waitingHull;
    out.training += agg.training;
  }
  return out;
}

function supplySum(model, typeID, corpFilter) {
  const out = { stock: 0, inProduction: 0, queued: 0, shortage: 0 };
  for (const corpID of model.corpIDs) {
    if (corpFilter && !corpFilter.has(corpID)) continue;
    const byType = model.supplyByCorpType.get(corpID);
    const supply = byType && byType.get(typeID);
    if (!supply) continue;
    out.stock += supply.stock;
    out.inProduction += supply.inProduction;
    out.queued += supply.queued;
    out.shortage += supply.shortage;
  }
  return out;
}

function dedupedSupplyTotals(model, typeIDs, corpFilter) {
  const uniqueTypes = typeIDs instanceof Set ? typeIDs : new Set(typeIDs);
  const out = { inProduction: 0, queued: 0, shortage: 0, shortageHulls: 0 };
  for (const corpID of model.corpIDs) {
    if (corpFilter && !corpFilter.has(corpID)) continue;
    const byType = model.supplyByCorpType.get(corpID);
    if (!byType) continue;
    for (const typeID of uniqueTypes) {
      const supply = byType.get(typeID);
      if (!supply) continue;
      out.inProduction += supply.inProduction;
      out.queued += supply.queued;
      out.shortage += supply.shortage;
      if (supply.shortage > 0) out.shortageHulls += 1;
    }
  }
  return out;
}

function gateFor(model, node, scopeCorpID) {
  if (!node.gate) return { gate: "", gateBlocked: false };
  let blocked = false;
  if (scopeCorpID > 0 && node.capitalKind) {
    const verdict = attempt(() => deps.capital().allowed(scopeCorpID, node.capitalKind), null);
    if (verdict && verdict.ok === false) blocked = true;
  }
  return { gate: node.gate, gateBlocked: blocked };
}

function nodeJson(model, node, corpFilter, scopeCorpID) {
  const agg = sumAgg(model, node.key, corpFilter);
  const supply = supplySum(model, node.typeID, corpFilter);
  const miss = attempt(() => deps.doctrineMiss().getHullMissStatus(node.typeID, Date.parse(model.generatedAt) || Date.now()),
    { count: 0, locked: false }) || { count: 0, locked: false };
  const byCorporation = [];
  const ZERO_SUPPLY = { inProduction: 0, queued: 0, stock: 0, shortage: 0 };
  for (const corp of model.corporations) {
    if (corpFilter && !corpFilter.has(corp.corporationID)) continue;
    const corpAgg = aggForCorp(model, node.key, corp.corporationID);
    const byType = model.supplyByCorpType.get(corp.corporationID);
    const corpSupply = (byType && byType.get(node.typeID)) || ZERO_SUPPLY;
    if (!corpAgg.pilots && !corpAgg.readyForNext && !corpSupply.inProduction && !corpSupply.queued
      && !corpSupply.stock && !corpSupply.shortage) continue;
    byCorporation.push({
      corporationID: corp.corporationID,
      ticker: corp.ticker,
      corporationName: corp.corporationName,
      pilots: corpAgg.pilots,
      readyForNext: corpAgg.readyForNext,
      inProduction: corpSupply.inProduction,
      queued: corpSupply.queued,
      stock: corpSupply.stock,
      shortage: corpSupply.shortage,
    });
  }
  byCorporation.sort((a, b) => b.pilots - a.pilots || a.corporationName.localeCompare(b.corporationName));
  const { gate, gateBlocked } = gateFor(model, node, scopeCorpID);
  return {
    key: node.key,
    typeID: node.typeID,
    name: node.name,
    classLabel: node.classLabel,
    tech: node.tech,
    minBalance: node.minBalance,
    apex: node.apex,
    gate,
    gateBlocked,
    sharedHull: node.sharedHull === true,
    nextHullLabel: node.nextHullLabel || "",
    pilots: agg.pilots,
    readyForNext: agg.readyForNext,
    readiness: {
      upgradingNow: agg.upgradingNow,
      waitingIsk: agg.waitingIsk,
      waitingHull: agg.waitingHull,
      training: node.apex ? 0 : agg.training,
    },
    inProduction: supply.inProduction,
    queued: supply.queued,
    stock: supply.stock,
    shortage: supply.shortage,
    doctrineMiss: { count: miss.count, locked: miss.locked === true },
    fitting: node.fitting,
    byCorporation,
  };
}

function assemble(model, scopeCorpID) {
  const corpFilter = scopeCorpID > 0 ? new Set([scopeCorpID]) : null;
  const inScope = (corpID) => !corpFilter || corpFilter.has(corpID);
  const scopeCorp = scopeCorpID > 0
    ? model.corporations.find((corp) => corp.corporationID === scopeCorpID) || null : null;

  const specTypeIDs = new Map();
  const specializations = model.graph.specs.map((spec) => {
    const typeIDs = new Set();
    const laneJson = (lane) => {
      const rungs = (lane.rungs || []).map((key) => model.graph.byKey.get(key)).filter(Boolean);
      const fork = (lane.fork || []).map((key) => model.graph.byKey.get(key)).filter(Boolean);
      const starters = (lane.starters || []).map((key) => model.graph.byKey.get(key)).filter(Boolean);
      for (const node of [...starters, ...rungs, ...fork]) typeIDs.add(node.typeID);
      const out = {
        id: lane.id, tag: lane.tag || "", tagKind: lane.tagKind || "",
        title: lane.title, subtitle: lane.subtitle || "",
        rungs: rungs.map((node) => nodeJson(model, node, corpFilter, scopeCorpID)),
        fork: fork.map((node) => nodeJson(model, node, corpFilter, scopeCorpID)),
      };
      if (starters.length) out.starters = starters.map((node) => nodeJson(model, node, corpFilter, scopeCorpID));
      return out;
    };
    let tree = null;
    if (spec.tree) {
      const starter = model.graph.byKey.get(spec.tree.starter);
      if (starter) typeIDs.add(starter.typeID);
      tree = {
        id: spec.tree.id, title: spec.tree.title, subtitle: spec.tree.subtitle || "",
        starter: starter ? nodeJson(model, starter, corpFilter, scopeCorpID) : null,
        branches: spec.tree.branches.map((branch) => {
          const branchNodes = branch.rungs.map((key) => model.graph.byKey.get(key)).filter(Boolean);
          for (const node of branchNodes) typeIDs.add(node.typeID);
          return {
            id: branch.id, label: branch.label, hint: branch.hint || "",
            rungs: branchNodes.map((node) => nodeJson(model, node, corpFilter, scopeCorpID)),
          };
        }),
      };
    }
    const lanes = (spec.lanes || [])
      .filter((lane) => !lane.id.startsWith(CUSTOM_LANE_ID) || scopeCorpID === 0
        || lane.corporationID === scopeCorpID)
      .map(laneJson);
    // Pilots and readiness come from attribution (each pilot once); supply
    // totals deduplicate hulls shared inside the specialization.
    const specNodeKeys = [];
    if (spec.tree) {
      if (spec.tree.starter) specNodeKeys.push(spec.tree.starter);
      for (const branch of spec.tree.branches) specNodeKeys.push(...branch.rungs);
    }
    for (const lane of spec.lanes || []) {
      if (lane.id.startsWith(CUSTOM_LANE_ID) && scopeCorpID > 0
        && lane.corporationID !== scopeCorpID) continue;
      specNodeKeys.push(...(lane.starters || []), ...lane.rungs, ...(lane.fork || []));
    }
    let pilots = 0;
    let readyForNext = 0;
    for (const key of specNodeKeys) {
      const agg = sumAgg(model, key, corpFilter);
      pilots += agg.pilots;
      readyForNext += agg.readyForNext;
    }
    const supply = dedupedSupplyTotals(model, [...typeIDs], corpFilter);
    specTypeIDs.set(spec.id, typeIDs);
    return {
      id: spec.id, label: spec.label, icon: spec.icon, description: spec.description || "",
      totals: {
        pilots, readyForNext,
        inProduction: supply.inProduction, queued: supply.queued, shortage: supply.shortage,
      },
      tree, lanes,
    };
  });

  let pilots = 0;
  let readyForNext = 0;
  for (const node of model.graph.nodes) {
    const agg = sumAgg(model, node.key, corpFilter);
    pilots += agg.pilots;
    readyForNext += agg.readyForNext;
  }
  const unmappedScoped = new Map();
  for (const entry of model.unmappedPilotsList) {
    if (scopeCorpID > 0 && entry.corporationID !== scopeCorpID) continue;
    unmappedScoped.set(entry.typeID, (unmappedScoped.get(entry.typeID) || 0) + 1);
  }
  const unmappedPilots = [...unmappedScoped.values()].reduce((sum, count) => sum + count, 0);
  const allSupply = dedupedSupplyTotals(model, [...model.hullTypes], corpFilter);
  // A doctrine-miss lock only matters to a corporation that flies, demands
  // or is waiting on that hull; server-wide scope counts every lock.
  const corpLockedTypes = scopeCorpID > 0 ? new Set() : null;
  if (corpLockedTypes) {
    const byType = model.supplyByCorpType.get(scopeCorpID) || new Map();
    for (const [typeID, supply] of byType) if (supply.demand > 0) corpLockedTypes.add(typeID);
    for (const node of model.graph.nodes) {
      if (aggForCorp(model, node.key, scopeCorpID).pilots > 0) corpLockedTypes.add(node.typeID);
    }
    for (const key of model.waitingHullByCorpType?.keys() || []) {
      const [corpKey, typeKey] = String(key).split(":");
      if (positive(corpKey) === scopeCorpID) corpLockedTypes.add(positive(typeKey));
    }
  }
  let lockedHulls = 0;
  for (const typeID of model.hullTypes) {
    if (corpLockedTypes && !corpLockedTypes.has(typeID)) continue;
    const miss = attempt(() => deps.doctrineMiss().getHullMissStatus(typeID, Date.parse(model.generatedAt) || Date.now()), null);
    if (miss && miss.locked === true) lockedHulls += 1;
  }
  const rosterPilots = model.pilots.filter((pilot) => inScope(pilot.corporationID)).length;
  const readyByCorp = new Map();
  for (const node of model.graph.nodes) {
    const byCorp = model.pilotAgg.get(node.key);
    if (!byCorp) continue;
    for (const [corpID, agg] of byCorp) {
      if (agg.readyForNext) readyByCorp.set(corpID, (readyByCorp.get(corpID) || 0) + agg.readyForNext);
    }
  }
  const corporations = model.corporations.map((corp) => {
    const byType = model.supplyByCorpType.get(corp.corporationID);
    let inProduction = 0;
    let queued = 0;
    let shortage = 0;
    let shortageHulls = 0;
    let topBottleneck = null;
    if (byType) {
      for (const typeID of model.hullTypes) {
        const entry = byType.get(typeID);
        if (!entry) continue;
        inProduction += entry.inProduction;
        queued += entry.queued;
        shortage += entry.shortage;
        if (entry.shortage > 0) {
          shortageHulls += 1;
          if (!topBottleneck || entry.shortage > topBottleneck.shortage) {
            topBottleneck = { typeID, name: typeName(typeID), shortage: entry.shortage };
          }
        }
      }
    }
    return {
      corporationID: corp.corporationID,
      corporationName: corp.corporationName,
      ticker: corp.ticker,
      botRun: corp.botRun,
      specialty: corp.specialty,
      specialtyLabel: corp.specialtyLabel,
      hqName: corp.hqName,
      shipStyle: corp.shipStyle,
      pilots: corp.pilots,
      readyForNext: readyByCorp.get(corp.corporationID) || 0,
      inProduction,
      queued,
      shortage,
      shortageHulls,
      topBottleneck,
    };
  }).sort((a, b) => b.pilots - a.pilots || a.corporationName.localeCompare(b.corporationName));

  return {
    generatedAt: model.generatedAt,
    scope: {
      corporationID: scopeCorpID,
      corporationName: scopeCorp ? scopeCorp.corporationName : "",
      ticker: scopeCorp ? scopeCorp.ticker : "",
    },
    totals: {
      pilots,
      unmappedPilots,
      rosterPilots,
      readyForNext,
      inProduction: allSupply.inProduction,
      queued: allSupply.queued,
      shortage: allSupply.shortage,
      shortageHulls: allSupply.shortageHulls,
      lockedHulls,
    },
    corporations,
    unmappedHulls: [...unmappedScoped.entries()]
      .map(([typeID, count]) => ({ typeID, name: typeName(typeID), pilots: count }))
      .sort((a, b) => b.pilots - a.pilots)
      .slice(0, 50),
    specializations,
  };
}

function getSnapshot(options = {}) {
  const scopeCorpID = positive(options.corporationID);
  const now = positive(Number(options.now)) || Date.now();
  if (!cache || now - cache.at >= cache.ttl) {
    const startedAt = Date.now();
    const model = buildModel(now);
    const elapsed = Math.max(0, Date.now() - startedAt);
    const ttl = Math.min(MAX_CACHE_MS, Math.max(MIN_CACHE_MS, elapsed * CACHE_COST_FACTOR));
    cache = { at: now, ttl, model };
  }
  let byScope = assembledCache.get(cache.model);
  if (!byScope) {
    byScope = new Map();
    assembledCache.set(cache.model, byScope);
  }
  if (byScope.has(scopeCorpID)) return byScope.get(scopeCorpID);
  const snapshot = assemble(cache.model, scopeCorpID);
  byScope.set(scopeCorpID, snapshot);
  return snapshot;
}

module.exports = {
  getSnapshot,
  invalidate,
  _testing: {
    deps,
    reset: invalidate,
    buildModel: (now = Date.now()) => buildModel(now),
    buildGraph: (corpIDs) => buildGraph(corpIDs),
  },
};
