"use strict";

// These goods are direct inputs of the selected T2 modules and drones.
const COMPONENTS = Object.freeze([9834, 9848, 11540]);
const BLUEPRINTS = Object.freeze([2405, 2457, 2489]);

function rollIndustrialLoot(source, excludedTypeIDs = new Set()) {
  const identity = [source.npcGroupName, source.profileID, source.lootTableID].join(" ").toLowerCase();
  const commander = /\b(?:commander|officer|overseer)\b|(?:belt_commander|_officer|_overseer)(?:\b|_)/.test(identity);
  const hauler = /\basteroid\b[^\n]*(?:hauler|industrial)|(?:belt_hauler|pirate_hauler)(?:\b|_)/.test(identity);
  if (!(Number(source.npcTypeID) > 0) || (!commander && !hauler)) return [];
  const results = [];
  const choose = (pool, probability) => {
    const eligible = pool.filter(id => !excludedTypeIDs.has(id));
    return eligible.length && source.random() < probability
      ? eligible[Math.floor(source.random() * eligible.length)] : 0;
  };
  const component = choose(COMPONENTS, hauler ? 0.20 : 0.10);
  if (component) results.push({ typeID: component, quantity: 1 + Math.floor(source.random() * 3) });
  const blueprint = commander ? choose(BLUEPRINTS, 0.02) : 0;
  if (blueprint) results.push({ typeID: blueprint, quantity: 1, licensedRuns: 2, materialEfficiency: 0, timeEfficiency: 0 });
  return results;
}

module.exports = { BLUEPRINTS, COMPONENTS, rollIndustrialLoot };
