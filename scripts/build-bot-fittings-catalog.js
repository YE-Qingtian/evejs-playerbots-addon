"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { parseArgs } = require("node:util");
const { combat, weapons, phaseOne, mining } = require("./bot-fitting-blueprints");

const ROOT = path.resolve(__dirname, "..");
const FITALL = path.join(ROOT, "integration/server/server/assets/fittings/fitall.json");
const TIER_NAMES = ["护卫", "驱逐", "巡洋", "战巡", "战列"];
const RACE_NAMES = { Amarr: "艾玛", Caldari: "加达里", Gallente: "盖伦特", Minmatar: "米玛塔尔" };
const DRONES = {
  Amarr: ["Acolyte I", "Infiltrator I", "Praetor I"],
  Caldari: ["Hornet I", "Vespa I", "Wasp I"],
  Gallente: ["Hobgoblin I", "Hammerhead I", "Ogre I"],
  Minmatar: ["Warrior I", "Valkyrie I", "Berserker I"],
};
const CPU_GRID_PROFILE = {
  "CPU Management": 4, "Power Grid Management": 4, "Weapon Upgrades": 4, "Mining Upgrades": 3,
};
const SLOT_ORDER = ["low", "med", "high", "rig"];
const BLOCKED = /warp (scrambler|disruptor)|stasis web|interdiction|cynosural|cyno generator|smartbomb|bomb launcher|bombs?\b|energy (neutralizer|nosferatu)|tracking disruptor|sensor dampener|ecm|sphere launcher|bastion|entosis|cloak|burst jammer|capacit(or|ance) warfare/i;
const PILOT_ID = 100000007;
const HULL_ID = 100000008;
const TARGET_FIT_RATIO = 0.90;
const MAX_FIT_RATIO = 0.98;

function argumentsForRun() {
  const { values } = parseArgs({ options: { engine: { type: "string" }, data: { type: "string" }, out: { type: "string" } } });
  if (!values.engine || !values.out) {
    throw Error("Usage: node scripts/build-bot-fittings-catalog.js --engine <EveJS tree> --out <review folder> [--data <generated static data>]");
  }
  const engine = path.resolve(values.engine);
  const data = path.resolve(values.data || path.join(engine, "_local/gameStore/data"));
  for (const table of ["itemTypes", "shipTypes", "typeDogma"]) {
    if (!fs.existsSync(path.join(data, table, "data.json"))) throw Error("Generated static data missing: " + table);
  }
  return { engine, data, out: path.resolve(values.out) };
}

function hashFile(filename) {
  return createHash("sha256").update(fs.readFileSync(filename)).digest("hex");
}

function addStack(stacks, name, quantity) {
  if (quantity > 0) stacks.set(name, (stacks.get(name) || 0) + quantity);
}

function rounded(value) {
  return Number(value.toFixed(2));
}

function makeCatalog({ engine, data }) {
  // All stateful modules see a disposable store. Only their static JSON reader
  // reaches the supplied data. The copied skill getter is scoped to our audit pilot.
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "evejs-fit-review-"));
  const store = path.join(scratch, "gameStore");
  const staticLink = path.join(store, "data");
  fs.mkdirSync(store);
  fs.symlinkSync(data, staticLink, process.platform === "win32" ? "junction" : "dir");
  process.env.EVEJS_DATA_ROOT = scratch;
  process.env.EVEJS_GAMESTORE_DATA_DIR = staticLink;
  process.env.EVEJS_GAMESTORE_OWNER_ROLE = "reader";

  const sqlite = require(path.join(engine, "server/src/gameStore/sqliteStore"));
  try {
    require(path.join(engine, "server/src/gameStore/startupSharedStore")).prepareSharedStore();
    const service = name => require(path.join(engine, "server/src/services", name));
    const registry = service("inventory/itemTypeRegistry");
    const skillState = service("skills/skillState");
    const getSkillMap = skillState.getCachedCharacterSkillMap;
    let auditSkills = new Map();
    skillState.getCachedCharacterSkillMap = id => id === PILOT_ID ? auditSkills : getSkillMap(id);
    const fitting = service("fitting/liveFittingState");
    const planner = service("playerbots/playerBotFitPlanner");
    const itemFlags = service("inventory/itemStore").ITEM_FLAGS;
    const typeCache = new Map();
    const skillCache = new Map();
    const seeds = new Map();
    for (const row of JSON.parse(fs.readFileSync(FITALL))) {
      const sameHull = seeds.get(row.shipTypeID) || [];
      sameHull.push(row);
      seeds.set(row.shipTypeID, sameHull);
    }

    function typeByName(name) {
      if (!typeCache.has(name)) {
        const item = registry.listExactItemMatchesByName(name).find(row => row.published && row.name === name);
        if (!item) throw Error("Published type not found in generated data: " + name);
        typeCache.set(name, item);
      }
      return typeCache.get(name);
    }

    function skillsFor(items, flightSize) {
      const levels = new Map();
      function include(id, level) {
        if ((levels.get(id) || 0) >= level) return;
        levels.set(id, level);
        for (const req of fitting.getRequiredSkillRequirements(id)) include(req.skillTypeID, req.level);
      }
      for (const [name, level] of Object.entries(CPU_GRID_PROFILE)) include(typeByName(name).typeID, level);
      for (const item of items) {
        for (const req of fitting.getRequiredSkillRequirements(item.typeID)) include(req.skillTypeID, req.level);
      }
      if (flightSize) include(typeByName("Drones").typeID, flightSize);
      const key = JSON.stringify([...levels].sort(([a], [b]) => a - b));
      if (!skillCache.has(key)) {
        skillCache.set(key, new Map([...levels].map(([typeID, trainedSkillLevel]) => [
          typeID, { typeID, trainedSkillLevel },
        ])));
      }
      return skillCache.get(key);
    }

    function check(hull, layout, droneBay, flight, charge) {
      const slots = fitting.getShipSlotCounts(hull.typeID);
      const ship = { ...hull, itemID: HULL_ID, ownerID: PILOT_ID };
      const items = [];
      for (const family of SLOT_ORDER) {
        const names = layout[family] || [];
        if (names.length > slots[family]) return { error: "槽位不足 " + family };
        const flags = fitting.getSlotFlagsForFamily(family, hull.typeID, [], HULL_ID);
        for (const [index, name] of names.entries()) {
          const type = typeByName(name);
          if (BLOCKED.test(type.name + " " + type.groupName) || fitting.getRequiredSlotFamily(type.typeID) !== family) {
            return { error: "禁止或不匹配的槽位项目 " + name };
          }
          items.push({
            ...type, itemID: HULL_ID + items.length + 1, ownerID: PILOT_ID, locationID: HULL_ID,
            flagID: flags[index], stacksize: 1, quantity: -1, moduleState: { online: true },
          });
        }
      }
      const armed = items.filter(item =>
        (fitting.typeHasEffectName(item.typeID, "turretFitted") || fitting.typeHasEffectName(item.typeID, "launcherFitted")) &&
        fitting.getModuleChargeGroupIDs(item.typeID).size > 0);
      const chargeType = charge && typeByName(charge[0]);
      if (armed.length && (!chargeType || armed.some(item => !fitting.isChargeCompatibleWithModule(item.typeID, chargeType.typeID)))) {
        return { error: "弹药和武器不兼容" };
      }
      if (chargeType?.categoryID !== 8 && chargeType) return { error: "货舱弹药类型错误" };
      let cargoQuantity = 0;
      if (chargeType) {
        const oneLoad = armed.reduce((n, item) => n + fitting.getModuleChargeCapacity(item.typeID, chargeType.typeID), 0);
        if (oneLoad <= 0) return { error: "无有效装填容量" };
        cargoQuantity = charge[1] || 3 * oneLoad;
        if (cargoQuantity < 2 * oneLoad || cargoQuantity * chargeType.volume > hull.capacity) {
          return { error: "弹药舱不足或低于两次完整装填" };
        }
      }
      const droneTypes = [...droneBay].map(([name]) => typeByName(name));
      if (droneTypes.some(drone => drone.categoryID !== 18)) return { error: "无人机舱含有非法物品" };
      const bayVolume = [...droneBay].reduce((n, [name, qty]) => n + typeByName(name).volume * qty, 0);
      const flightSize = [...flight].reduce((n, [, qty]) => n + qty, 0);
      const flightBandwidth = [...flight].reduce((n, [name, qty]) =>
        n + Number(fitting.getTypeAttributeValue(typeByName(name).typeID, "droneBandwidthUsed")) * qty, 0);
      const bayCapacity = Number(fitting.getShipBaseAttributeValue(hull.typeID, "droneCapacity")) || 0;
      const bandwidth = Number(fitting.getShipBaseAttributeValue(hull.typeID, "droneBandwidth")) || 0;
      if (bayVolume > bayCapacity || flightBandwidth > bandwidth || flightSize > 5 ||
          [...flight].some(([name, qty]) => (droneBay.get(name) || 0) < qty)) {
        return { error: "无人机舱或出战带宽不足" };
      }
      auditSkills = skillsFor([hull, ...items, ...droneTypes, ...(chargeType ? [chargeType] : [])], flightSize);
      const accepted = [];
      for (const item of items) {
        const native = fitting.validateFitForShip(PILOT_ID, ship, item, item.flagID, accepted);
        if (!native.success) return { error: item.name + " " + native.errorMsg };
        accepted.push(item);
      }
      const context = fitting.resolveFitEvaluationContext(PILOT_ID, ship, {
        fittedItems: items, skillMap: auditSkills, hiddenModifierItems: [], includeActiveImplantModifiers: false,
      });
      const resource = fitting.evaluateFitResourceState(context, { pilotSecurityStatus: 0 });
      const { cpuLoad, cpuOutput, powerLoad, powerOutput, upgradeLoad, upgradeCapacity } = resource;
      if (!(cpuOutput > 0 && powerOutput > 0)) throw Error("Engine returned invalid resource totals for " + hull.name);
      const ratio = Math.max(cpuLoad / cpuOutput, powerLoad / powerOutput);
      const fitData = [
        ...items.map(row => [row.typeID, row.flagID, 1]),
        ...[...droneBay].map(([name, qty]) => [typeByName(name).typeID, itemFlags.DRONE_BAY, qty]),
        ...(chargeType ? [[chargeType.typeID, itemFlags.CARGO_HOLD, cargoQuantity]] : []),
      ];
      return {
        ratio, fitData, charge: chargeType ? [chargeType.name, cargoQuantity] : null,
        skills: [...auditSkills.values()].map(({ typeID, trainedSkillLevel }) =>
          ({ typeID, name: registry.resolveItemByTypeID(typeID).name, level: trainedSkillLevel })).sort((a, b) => a.typeID - b.typeID),
        validation: {
          cpuUsed: cpuLoad, cpuAvailable: cpuOutput, gridUsed: powerLoad, gridAvailable: powerOutput,
          calibrationUsed: upgradeLoad, calibrationAvailable: upgradeCapacity,
          turretUsed: resource.baseTurretSlots - resource.turretSlotsLeft, turretAvailable: resource.baseTurretSlots,
          launcherUsed: resource.baseLauncherSlots - resource.launcherSlotsLeft, launcherAvailable: resource.baseLauncherSlots,
          slotsUsed: Object.fromEntries(SLOT_ORDER.map(key => [key, (layout[key] || []).length])),
          slotsAvailable: Object.fromEntries(SLOT_ORDER.map(key => [key, slots[key]])),
          cargoUsed: chargeType ? rounded(chargeType.volume * cargoQuantity) : 0,
          cargoAvailable: hull.capacity,
          droneBayUsed: bayVolume, droneBayAvailable: bayCapacity, flightSize, flightBandwidth, droneBandwidthAvailable: bandwidth,
        },
      };
    }

    function rawSeed(hullTypeID) {
      const rows = seeds.get(hullTypeID) || [];
      const safe = new Map();
      let removed = 0;
      for (const seed of rows) {
        for (const [typeID, flagID, quantity] of seed.fitData) {
          const type = registry.resolveItemByTypeID(typeID);
          if (!type?.published || BLOCKED.test(type.name + " " + type.groupName) ||
              !fitting.isShipFittingFlag(flagID) || !fitting.getRequiredSlotFamily(typeID)) {
            removed++;
            continue;
          }
          addStack(safe, type.name, quantity);
        }
      }
      return { rows: rows.length, removed, safe };
    }

    function makeDrones(hull, race, primaryTier, miningYield = false) {
      const [light, medium, heavy] = DRONES[race];
      const capacity = Number(fitting.getShipBaseAttributeValue(hull.typeID, "droneCapacity")) || 0;
      const bandwidth = Number(fitting.getShipBaseAttributeValue(hull.typeID, "droneBandwidth")) || 0;
      const droneBay = new Map();
      const flight = new Map();
      const lightType = typeByName(light);
      const lightRate = fitting.getTypeAttributeValue(lightType.typeID, "droneBandwidthUsed");
      let lightCount = Math.min(5, Math.floor(bandwidth / lightRate), Math.floor(capacity / lightType.volume));
      let unusedBandwidth = bandwidth - lightCount * lightRate;
      let unusedVolume = capacity - lightCount * lightType.volume;
      const upgrades = primaryTier >= 4 && bandwidth >= 95 ? [heavy, medium] : primaryTier >= 3 ? [medium] : [];
      for (const name of upgrades) {
        const upgraded = typeByName(name);
        const rateDelta = fitting.getTypeAttributeValue(upgraded.typeID, "droneBandwidthUsed") - lightRate;
        const volumeDelta = upgraded.volume - lightType.volume;
        const qty = Math.min(lightCount, Math.floor(unusedBandwidth / rateDelta), Math.floor(unusedVolume / volumeDelta));
        if (qty <= 0) continue;
        addStack(flight, name, qty);
        addStack(droneBay, name, qty);
        lightCount -= qty;
        unusedVolume -= qty * volumeDelta;
        unusedBandwidth -= qty * rateDelta;
      }
      addStack(flight, light, lightCount);
      addStack(droneBay, light, lightCount);
      if (miningYield) {
        const drone = typeByName("Mining Drone I");
        const qty = Math.min(5, Math.floor(unusedVolume / drone.volume),
          Math.floor(bandwidth / fitting.getTypeAttributeValue(drone.typeID, "droneBandwidthUsed")));
        addStack(droneBay, drone.name, qty);
        unusedVolume -= qty * drone.volume;
      }
      if (primaryTier) addStack(droneBay, light, Math.min(5, Math.floor(unusedVolume / lightType.volume)));
      return { droneBay, flight };
    }

    function ammunition(family, race) {
      if (family === "drones") return null;
      const size = family.slice(-1);
      if (/^(pulse|beam)/.test(family)) return ["Standard " + size];
      if (/^rail/.test(family)) return ["Lead Charge " + size];
      if (/^blaster/.test(family)) return ["Antimatter Charge " + size];
      if (/^(auto|arty)/.test(family)) return ["Titanium Sabot " + size];
      const missile = { rocket: "Rocket", light: "Light Missile", rapid: "Light Missile", heavy: "Heavy Missile", cruise: "Cruise Missile" }[family];
      return [(race === "Minmatar" ? "Nova " : "Scourge ") + missile];
    }

    function finishFit(hull, mandatory, options, droneBay, flight, charge, ceiling = TARGET_FIT_RATIO) {
      const slots = fitting.getShipSlotCounts(hull.typeID);
      const layout = Object.fromEntries(SLOT_ORDER.map(key => [key, [...(mandatory[key] || [])]]));
      for (const [family, candidates] of Object.entries(options)) {
        for (const name of candidates) {
          if (layout[family].length >= slots[family]) break;
          layout[family].push(name);
          const result = check(hull, layout, droneBay, flight, charge);
          if (result.error || result.ratio > ceiling) layout[family].pop();
        }
      }
      const fit = check(hull, layout, droneBay, flight, charge);
      return { layout, fit };
    }

    function fitCombat(hull, spec, seed) {
      const { family, tank, race, tier } = spec;
      if (spec.phaseOne) {
        const { high, med, low, drones, flight, charge } = phaseOne[hull.name];
        const layout = { high: Array(high[1]).fill(high[0]), med, low, rig: [] };
        const droneBay = new Map(drones || []);
        const active = new Map(flight || []);
        return { layout, droneBay, flight: active, fit: check(hull, layout, droneBay, active, charge || null) };
      }
      const charge = ammunition(family, race);
      const { droneBay, flight } = makeDrones(hull, race, family === "drones" ? tier : 0);
      const size = tier <= 2 ? "Small" : tier <= 4 ? "Medium" : "Large";
      const prop = tier <= 2 ? "1MN Afterburner I" : tier <= 4 ? "10MN Afterburner I" : "100MN Afterburner I";
      const hard = fitting.getShipHardpointCounts(hull.typeID);
      const slots = fitting.getShipSlotCounts(hull.typeID);
      const guns = (weapons[family] || []).map(typeByName);
      const hardpoints = Math.min(slots.high, guns[0] && fitting.typeHasEffectName(guns[0].typeID, "launcherFitted") ? hard.launcher : hard.turret);
      const primaryDamage = family === "drones" ? "Drone Damage Amplifier I" :
        /^(pulse|beam)/.test(family) ? "Heat Sink I" :
        /^(rail|blaster)/.test(family) ? "Magnetic Field Stabilizer I" :
        /^(auto|arty)/.test(family) ? "Gyrostabilizer I" : "Ballistic Control System I";
      const tankModule = tank === "armor" ? size + " Armor Repairer I" :
        tank === "boost" ? size + " Shield Booster I" : size + " Shield Extender I";
      const firstTank = tank === "armor" ? "Multispectrum Energized Membrane I" :
        tank === "boost" ? "Multispectrum Shield Hardener I" : "EM Shield Amplifier I";
      const secondTank = tank === "armor" ? "Multispectrum Coating I" : "Thermal Shield Amplifier I";
      const racing = family === "drones" ? [] :
        /^(rail|blaster|pulse|beam|auto|arty)/.test(family) && tier >= 3 ? ["Tracking Computer I"] : [];
      const painter = hull.name === "Bellicose" || hull.name === "Typhoon" || hull.name === "Raven" ? ["Target Painter I"] : [];
      const friendlyUtility = family === "drones" && tier >= 3 ? ["Drone Link Augmentor I"] : [];
      const fittingOrder = [
        null, size + " Ancillary Current Router I", size + " Processor Overclocking Unit I",
        "Reactor Control Unit I", "Co-Processor I",
      ];
      const mandatoryLayout = (high, aid) => ({
        high,
        med: tank === "armor" ? [prop] : [prop, tankModule],
        low: [...(tank === "armor" ? [tankModule] : []), "Damage Control I", primaryDamage,
          ...(["Reactor Control Unit I", "Co-Processor I"].includes(aid) ? [aid] : [])],
        rig: aid && /Router I$|Overclocking Unit I$/.test(aid) ? [aid] : [],
      });
      const orderRigSecondary = tank === "armor" ? [size + " Auxiliary Nano Pump I", size + " Capacitor Control Circuit I"] :
        tank === "passive" ? [size + " Core Defense Field Purger I", size + " EM Shield Reinforcer I"] :
          [size + " Capacitor Control Circuit I", size + " EM Shield Reinforcer I"];
      const rig = [...orderRigSecondary].sort((a, b) => Number(seed.safe.has(b)) - Number(seed.safe.has(a)));
      rig.push(orderRigSecondary[0]);
      const options = {
        low: [
          ...(tank === "armor" ? [firstTank] : []),
          ...(tank === "armor" ? [secondTank] : []), primaryDamage,
          ...(tank === "passive" ? ["Shield Power Relay I", "Shield Power Relay I"] :
            tank === "boost" ? ["Power Diagnostic System I"] : ["Capacitor Power Relay I"]),
          primaryDamage,
        ],
        med: [
          ...(tank === "armor" ? [] : [firstTank]), ...painter, ...racing,
          ...(tank === "armor" ? ["Cap Recharger I", "Cap Recharger I"] : [secondTank]),
          ...(tank === "boost" ? ["Cap Recharger I", "Cap Recharger I"] : tank === "passive" ? [tankModule, "Kinetic Shield Amplifier I"] : []),
        ],
        rig,
        high: friendlyUtility,
      };
      let last = "no candidate";
      const counts = guns.length ? [hardpoints, hardpoints - 1].filter(count => count > 0) : [0];
      for (const count of counts) {
        for (const ceiling of [TARGET_FIT_RATIO, MAX_FIT_RATIO]) {
          for (const gun of guns.length ? guns : [null]) {
            const high = gun ? Array(count).fill(gun.name) : [];
            for (const aid of fittingOrder) {
              const base = mandatoryLayout(high, aid);
              const mandatory = check(hull, base, droneBay, flight, charge);
              if (mandatory.error || mandatory.ratio > ceiling) {
                last = mandatory.error || "CPU/PG at " + rounded(100 * mandatory.ratio) + "%";
                continue;
              }
              const fitted = finishFit(hull, base, options, droneBay, flight, charge, ceiling);
              return { ...fitted, droneBay, flight, tradeoff: count < hardpoints && guns.length ? "预留一个主武器挂点以满足装配预算" : "" };
            }
          }
        }
      }
      throw Error("Cannot fit " + hull.name + ": " + last);
    }

    function fitMining(hull, spec) {
      const venture = spec.tier === "frigate";
      const yieldFit = spec.variant === "yield";
      const { droneBay, flight } = makeDrones(hull, "Gallente", 0, yieldFit && !venture);
      const hullSize = venture ? "Small" : "Medium";
      const mandatory = {
        high: Array(2).fill(venture ? "Miner I" : "Strip Miner I"),
        med: [hullSize + " Shield Extender I"],
        low: [spec.variant === "safe" ? "Damage Control I" : "Mining Laser Upgrade I"],
      };
      const options = {
        med: [
          ...(venture ? ["1MN Afterburner I"] : []),
          "EM Shield Amplifier I", "Thermal Shield Amplifier I", "Kinetic Shield Amplifier I",
          "Multispectrum Shield Hardener I",
        ],
        low: yieldFit ? ["Mining Laser Upgrade I", "Damage Control I"] :
          spec.variant === "hold" ? ["Damage Control I", "Mining Laser Upgrade I"] :
            ["Shield Power Relay I", "Mining Laser Upgrade I"],
        rig: [
          hullSize + " Core Defense Field Extender I", hullSize + " EM Shield Reinforcer I",
          hullSize + " Core Defense Field Purger I",
        ],
      };
      return { ...finishFit(hull, mandatory, options, droneBay, flight, null), droneBay, flight };
    }

    const entries = [];
    function add(hullName, spec) {
      const hull = typeByName(hullName);
      const seed = rawSeed(hull.typeID);
      const built = spec.role === "combat" ? fitCombat(hull, spec, seed) : fitMining(hull, spec);
      const { fit, layout, droneBay, flight } = built;
      if (fit.error || fit.ratio > 1) throw Error(hullName + " failed validation: " + (fit.error || rounded(100 * fit.ratio) + "%"));
      const slug = hullName.toLowerCase().replace(/\W+/g, "-") + (spec.role === "mining" ? "-" + spec.variant : "");
      const name = "BOT PVE Draft - " + hullName + (spec.role === "mining" ? " " + spec.variant : "");
      const result = planner.buildFitPlan({ name, shipTypeID: hull.typeID, fitData: fit.fitData });
      if (!result.success) throw Error(hullName + " planner rejected: " + result.message);
      const plannedAmmo = result.plan.cargoPlan.reduce((n, row) => n + row.quantity, 0);
      const requestedAmmo = fit.charge?.[1] || 0;
      const retained = new Map();
      for (const name of SLOT_ORDER.flatMap(key => layout[key] || [])) {
        if ((retained.get(name) || 0) < (seed.safe.get(name) || 0)) addStack(retained, name, 1);
      }
      const v = fit.validation;
      const notes = [];
      if (spec.phaseOne) notes.push("沿用 Phase 1 实机模块布局");
      if (hullName === "Rupture") notes.push("炮弹加至三轮完整装填");
      if (built.tradeoff) notes.push(built.tradeoff);
      if (v.cpuUsed / v.cpuAvailable >= 0.90 || v.gridUsed / v.gridAvailable >= 0.90) notes.push("CPU 或电网余量低于约 10%");
      if (spec.role === "mining" && spec.variant === "hold") notes.push("依赖船体原生矿舱，使用防御装而非货舱扩展器");
      if (droneBay.has("Mining Drone I")) notes.push("采矿无人机随船，默认出战组仍是防御无人机");
      entries.push({
        id: slug, name, shipName: hull.name, shipTypeID: hull.typeID, ...spec, ...fit,
        modules: Object.fromEntries(SLOT_ORDER.map(key => [key, layout[key] || []])),
        droneBay: [...droneBay], flight: [...flight],
        miningFlight: droneBay.has("Mining Drone I") ? [["Mining Drone I", droneBay.get("Mining Drone I")]] : undefined,
        plannerAmmo: {
          planned: plannedAmmo, requested: requestedAmmo,
          hullCapacityReadByPlanner: Number(fitting.getTypeAttributeValue(hull.typeID, "capacity")) || 0,
        },
        miningHoldBaseM3: spec.role === "mining"
          ? Number(fitting.getShipBaseAttributeValue(hull.typeID, "generalMiningHoldCapacity")) : undefined,
        source: { fitallVariants: seed.rows, removedRows: seed.removed, retainedFittedItems: [...retained] },
        reviewNotes: notes,
      });
    }

    for (const [race, tiers] of Object.entries(combat)) {
      tiers.forEach((tier, index) => tier.forEach(([hull, family, tank, purpose, fixture], slot) =>
        add(hull, { role: "combat", race, tier: index + 1, variant: slot ? "alternative" : "main",
          family, tank, purpose, phaseOne: Boolean(fixture) })));
    }
    for (const [hull, tier, variant, purpose] of mining) add(hull, { role: "mining", tier, variant, purpose });
    if (entries.length !== 48 || new Set(entries.map(e => e.id)).size !== 48) throw Error("Unexpected catalogue coverage");
    return entries;
  } finally {
    sqlite.close();
    // Unlink the junction first so removal can never touch the external static data.
    fs.unlinkSync(staticLink);
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

function eft(entry) {
  const groups = SLOT_ORDER.map(key => entry.modules[key]);
  for (const group of [entry.droneBay, entry.charge ? [entry.charge] : []]) {
    groups.push(group.map(([name, qty]) => name + " x" + qty));
  }
  const header = "[" + entry.shipName + ", " + entry.name + "]";
  return header + "\n" + groups.filter(group => group.length).map(group => group.join("\n")).join("\n\n") + "\n";
}

function review(entries) {
  const ammoWarnings = entries.filter(e => e.plannerAmmo.planned !== e.plannerAmmo.requested).length;
  const seedsUsed = entries.filter(e => e.source.retainedFittedItems.length > 0).length;
  const lines = [
    "# Phase 2 母版装配审核稿",
    "",
    "共 48 套、47 个舰体。战斗线为四族 × 五级 × 两个舰体，采掘线覆盖 Venture、三种驳船和三种 T2 采掘舰。",
    "装备采用普通 T1。装配校验用 CPU Management IV、Power Grid Management IV、Weapon Upgrades IV、Mining Upgrades III、各件装备的实际前置，以及出战组所需的无人机技能。校验排除了 AWU、植入体和舰队加成。",
    "",
    "每套经过 EveJS 261126.2 Dogma 的槽位、挂点、校准值及 CPU/电网校验。另核对了武器弹药、普通货舱、无人机舱和出战带宽。CPU/PG 百分比为已用比可用。",
    "",
    "FitALL 中每个入选船体都有参考记录。" + seedsUsed + " 套保留了至少一件可用的原装模块，其余模块按 PvE 或采掘角色补齐。审核稿未做市场库存、成本、实战电容续航或任务难度承诺。",
    "",
    "**接入发现**　现有 PlayerBots 规划器接受这批装配的槽位布局，但在 " + ammoWarnings + " 套武器装配里将普通货舱容量读为 0，因此生成的采购清单遗漏了弹药。EFT 和母版数据保留了按实际货舱校验的弹药。这个差异需要在接入采购前修正。",
    "",
  ];
  const headings = [
    ...Object.entries(RACE_NAMES).map(([race, label]) => [label + " T1 战斗线", entries.filter(e => e.race === race)]),
    ["采掘线", entries.filter(e => e.role === "mining")],
  ];
  for (const [title, rows] of headings) {
    lines.push("## " + title, "", "| 舰体与 EFT | 级别 | 用途 | CPU / PG | 审核备注 |", "|---|---|---|---:|---|");
    for (const entry of rows) {
      const v = entry.validation;
      const ratios = [v.cpuUsed / v.cpuAvailable, v.gridUsed / v.gridAvailable].map(r => Math.round(r * 100) + "%");
      const tier = entry.role === "combat" ? TIER_NAMES[entry.tier - 1] + (entry.variant === "main" ? " · 主推荐" : " · 备选") :
        { frigate: "矿护卫", barge: "采掘驳船", exhumer: "T2 采掘舰" }[entry.tier];
      const purpose = entry.miningHoldBaseM3
        ? entry.purpose + "（基础矿舱 " + entry.miningHoldBaseM3.toLocaleString("en-US") + " m³）" : entry.purpose;
      lines.push("| [" + entry.shipName + "](eft/" + entry.id + ".eft) | " + tier + " | " + purpose +
        " | " + ratios.join(" / ") + " | " + (entry.reviewNotes.join("，") || "—") + " |");
    }
    lines.push("");
  }
  lines.push("## 希望你先确认的取舍", "",
    "- 每个战斗级别各保留两个舰体。Gallente 的 Thorax 走近炮主线，Vexor 作为无人机备选。",
    "- 四艘 Phase 1 船保留已测模块布局。Caracal、Omen 和 Rupture 的空槽留给审核。Rupture 的备弹按三轮完整装填补齐。",
    "- 采掘线按防护、矿舱和产量择船。T2 采掘舰继续使用 T1 采掘模块，便于缺货时维持同一套母版。",
    "- 运输、重突、掠夺舰和势力船在路线图里另有分支，此稿范围是四族 T1 和采掘线。",
    "",
    "详细槽位、数值、技能等级和 FitALL 溯源见同目录 `catalog.review.json`。");
  return lines.join("\n") + "\n";
}

function main() {
  const options = argumentsForRun();
  const entries = makeCatalog(options);
  const eftDir = path.join(options.out, "eft");
  fs.mkdirSync(eftDir, { recursive: true });
  for (const entry of entries) fs.writeFileSync(path.join(eftDir, entry.id + ".eft"), eft(entry), "utf8");
  const manifest = {
    status: "review",
    formatVersion: 1,
    evejsVersion: require(path.join(options.engine, "server/package.json")).version,
    fitallSha256: hashFile(FITALL),
    typeDogmaSha256: hashFile(path.join(options.data, "typeDogma/data.json")),
    fittingSkills: CPU_GRID_PROFILE,
    count: entries.length,
    fittings: entries,
  };
  fs.writeFileSync(path.join(options.out, "catalog.review.json"), JSON.stringify(manifest, null, 2) + "\n", "utf8");
  fs.writeFileSync(path.join(options.out, "REVIEW.md"), review(entries), "utf8");
  console.log("Generated " + entries.length + " validated review fittings in " + options.out);
}

main();
