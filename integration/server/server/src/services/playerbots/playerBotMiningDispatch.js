"use strict";

function add(totals, typeID, units) {
  totals[typeID] = (totals[typeID] || 0) + (Number(units) || 0);
}

// Merge per-belt danger timestamps from several operation records, keeping
// the newest report per belt. The live operation row can lag a just-finished
// operation's durable write, so dispatch planning merges every source it has
// (the previous operation record plus the operation runtime's in-memory
// per-pilot danger memory) instead of trusting any single record.
function mergeDanger(...sources) {
  const merged = {};
  for (const source of sources) {
    if (!source || typeof source !== "object") continue;
    for (const [beltID, at] of Object.entries(source)) {
      const value = Number(at) || 0;
      if (value > 0) merged[beltID] = Math.max(Number(merged[beltID]) || 0, value);
    }
  }
  return merged;
}

function netDemand(jobs, reserve, held, inbound) {
  const committed = {};
  const urgent = {};
  for (const job of jobs) {
    for (const { typeID, quantity } of job.materials || []) add(committed, typeID, quantity);
  }
  const available = { ...held };
  for (const [typeID, units] of Object.entries(inbound)) add(available, typeID, units);
  const remaining = [];
  for (const job of jobs) {
    const materials = job.materials || [];
    if (!job.missingSkills?.length && materials.every(m => m.quantity <= (available[m.typeID] || 0))) {
      for (const m of materials) add(available, m.typeID, -m.quantity);
    } else {
      remaining.push(job);
    }
  }
  for (const job of remaining) {
    if (job.missingSkills?.length) continue;
    const missing = (job.materials || []).filter(m => m.quantity > (available[m.typeID] || 0));
    if (missing.length !== 1) continue;
    const need = missing[0];
    add(urgent, need.typeID, need.quantity - (available[need.typeID] || 0));
    for (const m of job.materials) available[m.typeID] = Math.max(0, (available[m.typeID] || 0) - m.quantity);
  }
  return Object.fromEntries([...new Set([...Object.keys(committed), ...Object.keys(reserve)])].map(typeID => {
    const need = Math.max(0, (committed[typeID] || 0) + (reserve[typeID] || 0) -
      (held[typeID] || 0) - (inbound[typeID] || 0));
    return [typeID, { need, urgent: Math.min(need, urgent[typeID] || 0) }];
  }));
}

function rankTrip(site, demand, prices, mining, now = Date.now()) {
  const roundTrip = site.travelSeconds * 2 + mining.handlingSeconds;
  const units = Math.floor(Math.min(site.available, mining.capacity / site.volume,
    mining.rate * mining.workSeconds / site.volume));
  if (units <= 0) return null;
  const seconds = roundTrip + units * site.volume / mining.rate;
  const eta = now + seconds * 1000;
  let value = -(site.tripCost || 0);
  const outputs = {};
  const supplies = {};
  const marketCoverage = {};
  for (const item of site.outputs) {
    const count = Math.floor(Math.floor(units / site.portion) * item.quantity);
    if (!count) continue;
    const { need = 0, urgent = 0 } = demand[item.typeID] || {};
    const price = prices(item.typeID, eta, need);
    const saved = Math.min(count, Math.max(0, need - price.timelyUnits));
    const expedited = Math.min(saved, urgent);
    const unsupplied = Math.max(0, count - saved);
    add(outputs, item.typeID, count);
    if (saved) add(supplies, item.typeID, saved);
    if (need && price.timelyUnits) marketCoverage[item.typeID] = price.timelyUnits;
    value += saved * price.replacement + expedited * price.replacement +
      price.sellValue(unsupplied);
  }
  if (!Object.keys(supplies).length || !(value > 0)) return null;
  return { ...site, outputs, supplies, marketCoverage, units, eta, seconds, score: value * 3600 / seconds };
}

function allowedSystems(world, origin, permitted) {
  const queue = [{ systemID: origin, hops: 0, risk: 0 }];
  const seen = new Set([origin]);
  for (const entry of queue) {
    if (entry.hops >= 1) continue;
    for (const gate of world.getStargatesForSystem(entry.systemID) || []) {
      const next = Number(gate.destinationSolarSystemID || world.getStargateByID(gate.destinationID)?.solarSystemID);
      const system = next && world.getSolarSystemByID(next);
      if (!system || seen.has(next) || !permitted(system)) continue;
      seen.add(next);
      queue.push({ systemID: next, hops: entry.hops + 1, risk: entry.risk + Number(system.security < 0.45) });
    }
  }
  return queue;
}

function planTrip(bot, plan, options) {
  if (!plan?.officeID || !options.capacity || !options.origin || !(options.rates.ore > 0 || options.rates.ice > 0)) return null;
  const home = require("./playerBotHomeBaseRuntime");
  const region = require("./playerBotRegionPolicy");
  const world = require("../../space/worldData");
  const items = require("../inventory/itemStore");
  const economy = require("./playerBotEconomyRuntime");
  const production = require("./playerBotProductionDemand");
  const profiles = require("../reprocessing/reprocessingStaticData");
  const miningState = require("../mining/miningRuntimeState");
  const scenes = require("../../space/runtime").scenes;
  const now = Date.now();
  const inventory = items.listContainerItems(plan.corporationID, plan.officeID, null);
  const held = {};
  for (const row of inventory) {
    if (row.flagID >= 115 && row.flagID <= 121) add(held, row.typeID, Math.max(1, row.stacksize ?? row.quantity));
  }
  const inbound = {};
  const reserved = new Map();
  for (const operation of options.operations) {
    const cycle = operation.purchaseCycle;
    const purchase = cycle?.corporateProcurement;
    if (Number(cycle?.assetOwnerID) === plan.corporationID && Number(cycle.stationID) === plan.hubStationID &&
        operation.status === "active" && purchase?.phase === "deliver" && !purchase.pending && !purchase.deposit) {
      const current = require("../character/characterState").peekCharacterRecord(operation.characterID);
      const hops = current ? home.jumpsBetween(Number(current.solarSystemID), options.origin) : Infinity;
      if (Number.isFinite(hops) && hops <= 10) add(inbound, purchase.typeID, purchase.remainingUnits);
    }
    const order = operation.miningDispatch;
    if (!order || !(order.eta > now) || operation.incomingThreat || operation.shipLost) continue;
    const key = order.siteID + ":" + (order.oreGroupID || order.oreTypeID);
    reserved.set(key, (reserved.get(key) || 0) + order.units);
    if (operation.corporationID === plan.corporationID) {
      for (const [typeID, units] of Object.entries(order.outputs)) add(inbound, typeID, units);
    }
  }
  const jobs = plan.jobs.filter(j => ["queued", "claimed"].includes(j.status) && !j.industryJobID);
  const demand = netDemand(jobs, options.reserve, held, inbound);
  const needed = Object.keys(demand).filter(id => demand[id].need > 0);
  if (!needed.length) return null;
  const prices = new Map();
  const registry = require("../inventory/itemTypeRegistry");
  const market = require("./playerBotRegionalMarketRuntime");
  const priceFor = (typeID, eta, need) => {
    if (!prices.has(typeID)) {
      const reference = Number(economy.getJitaReferencePrice(typeID)) || Number(registry.resolveItemByTypeID(typeID)?.basePrice) || 1;
      const asks = need > 0 ? production.landedOffers(plan.corporationID, plan.hubStationID, typeID, need, { includeHops: true })
        .sort((a, b) => a.deliveredUnit - b.deliveredUnit) : [];
      const bids = economy.listFundedBuyOrders(typeID, bot.characterID)
        .filter(row => market.canFillAt(row, plan.hubStationID)).sort((a, b) => b.price - a.price);
      prices.set(typeID, { reference, asks, bids });
    }
    const { reference, asks, bids } = prices.get(typeID);
    let remaining = need;
    let cost = 0;
    for (const ask of asks) {
      if (ask.deliveredUnit > reference || now + (120 + (ask.hops || 0) * 100) * 1000 > eta) continue;
      const qty = Math.min(remaining, ask.quantity);
      remaining -= qty;
      cost += qty * ask.deliveredUnit;
    }
    return {
      timelyUnits: need - remaining,
      replacement: need ? (cost + remaining * reference) / need : reference,
      sellValue(units) {
        let value = 0;
        for (const bid of bids) {
          const qty = Math.min(units, Number(bid.vol_remaining ?? bid.quantity) || 0);
          units -= qty;
          value += qty * bid.price * 0.9;
        }
        return value;
      },
    };
  };
  const floor = home.minWorkSecurity();
  const systems = allowedSystems(world, options.origin, system =>
    system.solarSystemID !== 30000142 && system.security >= floor && region.isSystemAllowed(system.solarSystemID, world));
  const dungeon = require("../dungeon/dungeonRuntime");
  const moons = require("./playerBotMoonMiningRuntime");
  let best = null;
  function consider(route, site, rocks) {
    const rate = options.rates[site.kind];
    if (!(rate > 0)) return;
    // Low/null-sec belts need a validated escort before the miner may depart.
    // If no eligible security pilot is available for this belt, choosing it
    // only burns a staging timeout and cancels the trip; pick another site.
    if (typeof options.escortAvailable === "function") {
      const tier = require("./playerBotMiningEscortRuntime").getRequiredSecurityFitTier(route.systemID);
      if (tier >= 4 && !options.escortAvailable(route.systemID, site.siteID)) return;
    }
    const groups = new Map();
    for (const [oreTypeID, quantity] of rocks) {
      const profile = profiles.getReprocessingProfile(oreTypeID);
      const volume = Number(registry.resolveItemByTypeID(oreTypeID)?.volume);
      if (!profile || !(quantity > 0) || !(volume > 0) ||
          !profile.materials?.some(m => demand[m.materialTypeID]?.need > 0)) continue;
      const key = profile.groupID || oreTypeID;
      const group = groups.get(key) || [];
      group.push({ oreTypeID, quantity, volume, profile });
      groups.set(key, group);
    }
    const reprocessing = require("../reprocessing/reprocessingRuntime");
    for (const [oreGroupID, group] of groups) {
      const { oreTypeID, volume, profile } = group[0];
      // Forecast the least productive grade in the family. Actual output can
      // exceed this when the miner reaches better rocks before filling up.
      const yields = group.map(row => {
        const efficiency = options.refiningContext
          ? reprocessing.getReprocessingYieldForType(options.refiningContext, row.oreTypeID) : 0.5;
        return Object.fromEntries(row.profile.materials.map(m =>
          [m.materialTypeID, m.quantity * efficiency / Math.max(1, row.profile.portionSize)]));
      });
      const portion = Math.max(1, profile.portionSize);
      const available = group.reduce((sum, row) => sum + row.quantity, 0) -
        (reserved.get(site.siteID + ":" + oreGroupID) || 0);
      const trip = rankTrip({ ...site, ...route, oreTypeID, oreGroupID,
        oreTypeIDs: group.map(row => row.oreTypeID), available, volume, portion,
        travelSeconds: route.hops * 50, tripCost: route.risk * options.hullValue * 0.005,
        outputs: profile.materials.map(m => ({ typeID: m.materialTypeID,
          quantity: portion * Math.min(...yields.map(yieldByType => yieldByType[m.materialTypeID] || 0)),
        })),
      }, demand, priceFor, { ...options, rate }, now);
      if (trip && (!best || trip.score > best.score)) best = trip;
    }
  }
  for (const route of systems) {
    const scene = scenes?.get(route.systemID);
    const byBelt = new Map();
    const byInstance = new Map();
    function noteRock(index, siteID, state) {
      if (!siteID || !state?.yieldTypeID) return;
      const rocks = index.get(siteID) || new Map();
      rocks.set(state.yieldTypeID, (rocks.get(state.yieldTypeID) || 0) + state.remainingQuantity);
      index.set(siteID, rocks);
    }
    for (const state of Object.values(miningState.readPersistedSystemEntities(route.systemID))) {
      noteRock(byBelt, Number(state.beltID), state);
    }
    const liveBelts = new Map();
    for (const entity of scene?.staticEntities || []) {
      const beltID = Number(entity.beltID || entity.asteroidBeltID);
      const instanceID = Number(entity.dungeonInstanceID || entity.siteInstanceID);
      if (!beltID && !instanceID) continue;
      const state = miningState.getMineableState(scene, entity.itemID);
      noteRock(liveBelts, beltID, state);
      noteRock(byInstance, instanceID, state);
    }
    for (const [beltID, rocks] of liveBelts) byBelt.set(beltID, rocks);
    for (const belt of world.getAsteroidBeltsForSystem(route.systemID) || []) {
      if (options.danger?.[belt.itemID] > now - 30 * 60_000) continue;
      const rocks = byBelt.get(Number(belt.itemID));
      if (!rocks) continue;
      consider(route, { siteID: belt.itemID, label: belt.name || "asteroid belt", kind: "ore" }, rocks);
    }
    for (const instance of dungeon.listActiveInstancesBySystem(route.systemID)) {
      const ice = instance.siteFamily === "ice";
      if (instance.instanceScope !== "shared" || instance.siteKind !== "anomaly" ||
          !(instance.siteFamily === "ore" || ice && options.iceEnabled)) continue;
      const siteID = Number(instance.metadata?.siteID);
      if (!siteID || options.danger?.[siteID] > now - 30 * 60_000) continue;
      const rocks = byInstance.get(Number(instance.instanceID)) || [];
      consider(route, { siteID, instanceID: instance.instanceID, label: instance.metadata?.label || "mining anomaly",
        kind: ice ? "ice" : "ore" }, rocks);
    }
    const moon = moons.fieldFor(bot, route.systemID);
    if (moon) consider(route, { siteID: moon.rockID, label: "moon ore field", kind: "ore", moonFieldID: moon.extractionID },
      moon.ores.map(ore => [ore.typeID, ore.weight]));
  }
  if (!best) return null;
  const profile = profiles.getReprocessingProfile(best.oreTypeID);
  const ore = profile?.groupName || registry.resolveItemByTypeID(best.oreTypeID)?.name || best.oreTypeID;
  const minerals = Object.entries(best.supplies).map(([id, units]) =>
    `${units} ${registry.resolveItemByTypeID(Number(id))?.name || id}`).join(", ");
  const unlocks = jobs.filter(job => (job.materials || []).some(m =>
    m.quantity > (held[m.typeID] || 0) + (inbound[m.typeID] || 0)) &&
    job.materials.every(m => m.quantity <= (held[m.typeID] || 0) + (inbound[m.typeID] || 0) +
      (best.outputs[m.typeID] || 0) + (best.marketCoverage[m.typeID] || 0))).length;
  return { ...best, unlocks, reason: `Mine ${ore} at ${best.label} in ${world.getSolarSystemByID(best.systemID)?.name || best.systemID} (${best.hops} jumps). Estimated delivery in ${Math.ceil(best.seconds / 60)} min covers ${minerals}.${unlocks ? ` Materials could unblock ${unlocks} job(s).` : ""}` };
}

module.exports = { netDemand, rankTrip, planTrip, mergeDanger, _testing: { allowedSystems } };
