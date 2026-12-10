"use strict";

const fs = require("node:fs");
const path = require("node:path");

const [review, source] = process.argv.slice(2);
if (!review || !source) throw Error("Usage: node scripts/build-bot-progression-fits.js <catalog.review.json> <SDE types.jsonl>");
const allFits = JSON.parse(fs.readFileSync(review, "utf8"));
const combatLines = [
  ["Amarr", 4, ["punisher", "coercer", "omen", "harbinger", "apocalypse"]],
  ["Caldari", 1, ["kestrel", "corax", "caracal", "drake", "raven"]],
  ["Gallente", 8, ["incursus", "catalyst", "thorax", "brutix", "megathron"]],
  ["Minmatar", 2, ["rifter", "thrasher", "rupture", "hurricane", "maelstrom"]],
];
const approved = [
  ...combatLines.flatMap(([race, raceID, fits]) => fits.map((id, index) => ({
    id, role: "security", reviewRole: "combat", race, raceID, tier: index + 1, reviewTier: index + 1,
  }))),
  ...[
    { id: "venture-safe", tier: 1, reviewTier: "frigate" },
    { id: "procurer-safe", tier: 2, reviewTier: "barge" },
    { id: "covetor-yield", tier: 2, reviewTier: "barge", minBalance: 120_000_000, minEarnedProfit: 90_000_000,
      includeMiningFlight: true, slotOverrides: [[13, "Mining Laser Upgrade I"], [94, "Medium Processor Overclocking Unit I"]] },
    { id: "hulk-yield", tier: 3, reviewTier: "exhumer" },
  ].map(spec => ({ ...spec, role: "mining", reviewRole: "mining" })),
];
const byID = new Map(allFits.fittings.map((fit) => [fit.id, fit]));
if (byID.size !== allFits.fittings.length) throw Error("Duplicate fit IDs in the review catalog");
if (new Set(approved.map((fit) => fit.id)).size !== approved.length) throw Error("Duplicate approved fit IDs");
const selected = approved.map((spec) => {
  const fit = byID.get(spec.id);
  if (!fit || fit.role !== spec.reviewRole || fit.tier !== spec.reviewTier || fit.race !== spec.race) {
    throw Error(`Review does not match the approved role, tier and race for ${spec.id}`);
  }
  return { fit, spec };
});

const records = new Map();
for (const line of fs.readFileSync(source, "utf8").split(/\r?\n/)) {
  if (!line) continue;
  const item = JSON.parse(line);
  if (item.published) records.set(Number(item._key), item);
}
const families = new Map();
for (const [id, item] of records) {
  const parent = Number(item.variationParentTypeID);
  if (!parent || !item.marketGroupID || ![1, 2].includes(Number(item.metaGroupID))) continue;
  const list = families.get(parent) || [];
  list.push({ typeID: id, rank: Number(item.metaGroupID) === 2 ? 2 : 1 });
  families.set(parent, list);
}
const slots = flag => (flag >= 11 && flag <= 34) || (flag >= 92 && flag <= 99);
const byName = new Map([...records].map(([id, item]) => [item.name.en, id]));
function resolveReviewedSlots(fit, overrides = []) {
  const fitted = new Map(fit.fitData.filter(([, flag]) => slots(flag)).map(([typeID, flagID]) => [flagID, typeID]));
  for (const [flagID, name] of overrides) {
    if (!slots(flagID) || !byName.has(name)) throw Error(`Invalid slot override for ${fit.id}: ${name} (flag ${flagID})`);
    fitted.set(flagID, byName.get(name));
  }
  return [...fitted].sort(([left], [right]) => left - right).map(([flagID, typeID]) => [typeID, flagID]);
}
const fittings = selected.map(({ fit, spec }) => ({
  id: spec.id,
  name: fit.shipName,
  hullTypeID: fit.shipTypeID,
  raceID: spec.raceID,
  tier: spec.tier,
  role: spec.role,
  minBalance: spec.minBalance,
  minEarnedProfit: spec.minEarnedProfit,
  droneTypeIDs: [...fit.flight, ...(spec.includeMiningFlight ? fit.miningFlight : [])].flatMap(([name, qty]) => {
    if (!byName.has(name)) throw Error("Missing drone " + name);
    return Array(qty).fill(byName.get(name));
  }),
  slots: resolveReviewedSlots(fit, spec.slotOverrides),
  cargo: fit.fitData.filter(([, flag]) => flag === 5).map(([typeID, , quantity]) => [typeID, quantity]),
}));
// Starter EFT blocks are lows, mids, highs, rigs, drone bay, then cargo.
const starterSource = path.join(__dirname, "../deploy/fits");
for (const spec of [
  { id: "porpoise", role: "mining-command", hullTypeID: 42244, minBalance: 100_000_000 },
  { id: "iteron-mark-v", role: "trade", hullTypeID: 657, raceID: 8, minBalance: 10_000_000 },
]) {
  const { id, hullTypeID } = spec;
  const [header, ...blocks] = fs.readFileSync(path.join(starterSource, id + ".eft"), "utf8")
    .trim().split(/\r?\n\s*\r?\n/);
  const name = records.get(hullTypeID)?.name.en;
  if (!name || !header.startsWith("[" + name + ",") || blocks.length < 4 || blocks.length > 6) {
    throw Error("Invalid starter EFT: " + id);
  }
  const lookup = (item) => {
    const typeID = byName.get(item);
    if (!typeID) throw Error(`Unknown item in ${id}: ${item}`);
    return typeID;
  };
  const manifest = { ...spec, name, tier: 1, minEarnedProfit: 0, droneTypeIDs: [], slots: [], cargo: [] };
  const slots = [11, 19, 27, 92];
  const chargePlan = [];
  for (const [rack, block] of blocks.slice(0, 4).entries()) {
    for (const [index, line] of block.split(/\r?\n/).entries()) {
      if (line.startsWith("[Empty ")) continue;
      const [module, charge] = line.split(", ");
      const flag = slots[rack] + index;
      manifest.slots.push([lookup(module), flag]);
      if (charge) chargePlan.push([flag, lookup(charge)]);
    }
  }
  const stacks = (block) => (block ? block.split(/\r?\n/).map((line) => {
    const match = /^(.*) x([1-9]\d*)$/.exec(line);
    if (!match) throw Error(`Invalid stack in ${id}: ${line}`);
    return [lookup(match[1]), Number(match[2])];
  }) : []);
  manifest.droneTypeIDs = stacks(blocks[4]).flatMap(([typeID, count]) => Array(count).fill(typeID));
  manifest.cargo = stacks(blocks[5]);
  if (id === "porpoise") {
    manifest.cargo.push([lookup("Heavy Water"), 12_000, 133]);
    manifest.droneFlights = Object.fromEntries(["mining", "defense"].map((kind, index) => {
      const typeID = lookup(index === 0 ? "Mining Drone I" : "Vespa I");
      return [kind, { typeID, quantity: manifest.droneTypeIDs.filter((type) => type === typeID).length }];
    }));
  }
  if (chargePlan.length) manifest.chargePlan = chargePlan;
  fittings.push(manifest);
}
const canonical = new Set(fittings.flatMap(fit => fit.slots.map(([typeID]) => typeID)));
const variants = {};
for (const id of [...canonical].sort((a, b) => a - b)) {
  const item = records.get(id);
  if (!item) throw Error("Missing module " + id);
  const alternatives = (families.get(Number(item.variationParentTypeID) || id) || [])
    .filter(candidate => candidate.typeID !== id && records.get(candidate.typeID).groupID === item.groupID)
    .sort((a, b) => b.rank - a.rank || a.typeID - b.typeID);
  if (alternatives.length) variants[id] = alternatives.map(({ typeID }) => typeID);
}
const file = path.join(__dirname, "../integration/server/server/src/services/playerbots/data/bot-progression-fits.json");
fs.mkdirSync(path.dirname(file), { recursive: true });
fs.writeFileSync(file, JSON.stringify({ evejsVersion: allFits.evejsVersion, fittings, variants }, null, 2) + "\n");
