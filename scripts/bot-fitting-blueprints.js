"use strict";

// One suggested main hull and one alternative per race and size.
// hull, weapon family, tank, short label, optional exact Phase 1 fixture.
const combat = {
  Amarr: [
    [["Punisher", "pulseS", "armor", "近程脉冲·抗性甲"], ["Tormentor", "beamS", "armor", "远程光束·轻无人机"]],
    [["Coercer", "pulseS", "armor", "脉冲炮群"], ["Dragoon", "drones", "armor", "轻无人机"]],
    [["Omen", "pulseM", "armor", "脉冲巡洋", true], ["Arbitrator", "drones", "armor", "中型无人机"]],
    [["Harbinger", "pulseM", "armor", "脉冲战巡"], ["Prophecy", "drones", "armor", "无人机·抗性甲"]],
    [["Apocalypse", "beamL", "armor", "远程光束战列"], ["Armageddon", "drones", "armor", "重型无人机"]],
  ],
  Caldari: [
    [["Kestrel", "light", "boost", "远程轻导弹"], ["Merlin", "railS", "passive", "磁轨·缓冲盾"]],
    [["Corax", "light", "boost", "轻导弹齐射"], ["Cormorant", "railS", "passive", "长射程磁轨"]],
    [["Caracal", "rapid", "boost", "快轻导弹巡洋", true], ["Moa", "railM", "passive", "磁轨·抗性盾"]],
    [["Drake", "heavy", "passive", "重导弹·被动盾"], ["Ferox", "railM", "passive", "磁轨·被动盾"]],
    [["Raven", "cruise", "boost", "巡航导弹战列"], ["Rokh", "railL", "boost", "远程磁轨战列"]],
  ],
  Gallente: [
    [["Incursus", "blasterS", "armor", "近程疾速炮·主动甲"], ["Tristan", "drones", "passive", "轻无人机·缓冲盾"]],
    [["Catalyst", "railS", "armor", "磁轨炮群"], ["Algos", "drones", "armor", "无人机·主动甲"]],
    [["Thorax", "blasterM", "armor", "近程疾速炮"], ["Vexor", "drones", "passive", "中型无人机巡洋", true]],
    [["Brutix", "blasterM", "armor", "疾速炮战巡"], ["Myrmidon", "drones", "armor", "混编无人机·主动甲"]],
    [["Megathron", "railL", "armor", "磁轨战列"], ["Dominix", "drones", "armor", "重型无人机战列"]],
  ],
  Minmatar: [
    [["Rifter", "autoS", "armor", "近程自动炮"], ["Breacher", "rocket", "boost", "火箭·主动盾"]],
    [["Thrasher", "artyS", "passive", "小型火炮"], ["Talwar", "light", "passive", "轻导弹齐射"]],
    [["Rupture", "autoM", "boost", "自动炮巡洋", true], ["Bellicose", "rapid", "boost", "快轻导弹·目标标记"]],
    [["Hurricane", "artyM", "armor", "火炮战巡"], ["Cyclone", "heavy", "boost", "重导弹·主动盾"]],
    [["Maelstrom", "artyL", "boost", "火炮·主动盾"], ["Typhoon", "cruise", "armor", "巡航导弹·主动甲"]],
  ],
};

const weapons = {
  pulseS: ["Small Focused Pulse Laser I", "Dual Light Pulse Laser I", "Gatling Pulse Laser I"],
  beamS: ["Small Focused Beam Laser I", "Dual Light Beam Laser I"],
  pulseM: ["Heavy Pulse Laser I", "Focused Medium Pulse Laser I"],
  beamL: ["Mega Beam Laser I", "Dual Heavy Beam Laser I"],
  railS: ["150mm Railgun I", "125mm Railgun I", "75mm Gatling Rail I"],
  railM: ["250mm Railgun I", "200mm Railgun I", "Dual 150mm Railgun I"],
  railL: ["425mm Railgun I", "350mm Railgun I", "Dual 250mm Railgun I"],
  blasterS: ["Light Ion Blaster I", "Light Electron Blaster I"],
  blasterM: ["Heavy Ion Blaster I", "Heavy Electron Blaster I"],
  autoS: ["200mm AutoCannon I", "150mm Light AutoCannon I", "125mm Gatling AutoCannon I"],
  autoM: ["220mm Vulcan AutoCannon I", "Dual 180mm AutoCannon I"],
  artyS: ["280mm Howitzer Artillery I", "250mm Light Artillery Cannon I"],
  artyM: ["720mm Howitzer Artillery I", "650mm Artillery Cannon I"],
  artyL: ["1400mm Howitzer Artillery I", "1200mm Artillery Cannon I"],
  rocket: ["Rocket Launcher I"],
  light: ["Light Missile Launcher I"],
  rapid: ["Rapid Light Missile Launcher I"],
  heavy: ["Heavy Missile Launcher I"],
  cruise: ["Cruise Missile Launcher I"],
};

const phaseOne = {
  Caracal: {
    high: ["Rapid Light Missile Launcher I", 5],
    med: ["10MN Afterburner I", "Medium Shield Booster I", "Multispectrum Shield Hardener I", "EM Shield Amplifier I"],
    low: ["Damage Control I"],
    charge: ["Scourge Light Missile", 1200],
  },
  Omen: {
    high: ["Focused Medium Pulse Laser I", 5],
    med: ["10MN Afterburner I"],
    low: ["Medium Armor Repairer I", "Thermal Armor Hardener I", "Damage Control I"],
    charge: ["Standard M", 15],
  },
  Rupture: {
    high: ["220mm Vulcan AutoCannon I", 4],
    med: ["50MN Microwarpdrive I", "Small Shield Booster I", "Multispectrum Shield Hardener I"],
    low: ["Damage Control I"],
    charge: ["Titanium Sabot M", 1920],
  },
  Vexor: {
    high: ["Drone Link Augmentor I", 1],
    med: ["Medium Shield Extender I", "Medium Shield Extender I", "EM Shield Amplifier I", "Thermal Shield Amplifier I"],
    low: ["Damage Control I", "Drone Damage Amplifier I", "Drone Damage Amplifier I", "Shield Power Relay I", "Shield Power Relay I"],
    drones: [["Infiltrator I", 2], ["Hammerhead I", 2], ["Vespa I", 2], ["Valkyrie I", 2]],
    flight: [["Infiltrator I", 2], ["Hammerhead I", 2], ["Vespa I", 1]],
  },
};

const mining = [
  ["Venture", "frigate", "safe", "入门采矿·保命"],
  ["Venture", "frigate", "yield", "入门采矿·增产"],
  ["Procurer", "barge", "safe", "驳船·防护"],
  ["Retriever", "barge", "hold", "驳船·矿舱"],
  ["Covetor", "barge", "yield", "驳船·产量"],
  ["Skiff", "exhumer", "safe", "采掘舰·防护"],
  ["Mackinaw", "exhumer", "hold", "采掘舰·矿舱"],
  ["Hulk", "exhumer", "yield", "采掘舰·产量"],
];

module.exports = { combat, weapons, phaseOne, mining };
