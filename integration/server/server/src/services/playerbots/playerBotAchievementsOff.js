"use strict";

// Achievements are skipped for playerbot actors by default while preserving
// native achievements for human players. Every chat line, jump, kill, mining
// cycle, market order and fleet join from thousands of bots would otherwise go
// through the achievement catalog (matching, checkpoints, rewards), costing
// game-loop time for bots that do not use achievements.
//
// Pure helpers (faction-war enemy checks, the killmail's faction-war winner,
// location values, method IDs) are kept: killmails still use them.
//
// EVEJS_PLAYER_BOTS_ACHIEVEMENTS=1 keeps achievements on for bots too.
// EVEJS_PLAYER_BOTS_ACHIEVEMENTS_DISABLE_HUMANS=1 disables achievements for
// both bots and human players (setting ELYSIAN_EVE_NATIVE_ACHIEVEMENTS_ENABLED=false).

const NOTHING = Object.freeze({ success: true, data: Object.freeze({ changed: false, disabled: true }) });
const KEEP = new Set([
  "METHOD_IDS",
  "_helpers",
  "buildLocationValues",
  "snapshotFactionWarfareWinner",
  "areFactionWarfareEnemies",
]);

let installed = false;

function enabled() {
  return String(process.env.EVEJS_PLAYER_BOTS_ACHIEVEMENTS || "0").trim() === "1";
}

function disableHumans() {
  return String(process.env.EVEJS_PLAYER_BOTS_ACHIEVEMENTS_DISABLE_HUMANS || "0").trim() === "1";
}

function positiveID(value) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : 0;
}

function isBotCharacter(characterID, botRuntime = null) {
  const id = positiveID(characterID);
  if (!id) return false;
  let rt = botRuntime;
  if (!rt) {
    try { rt = require("./playerBotRuntime"); } catch (_) { rt = null; }
  }
  if (!rt) return false;
  if (typeof rt.isBotCharacterID === "function") return Boolean(rt.isBotCharacterID(id));
  if (typeof rt.hasBotProfile === "function") return Boolean(rt.hasBotProfile(id));
  if (typeof rt.getBotByCharacterID === "function") return Boolean(rt.getBotByCharacterID(id));
  return false;
}

function isBotSessionOrActor(obj, botRuntime = null) {
  if (!obj || typeof obj !== "object") return false;
  if (obj.isPlayerBot === true || obj._playerBotActor === true) return true;
  if (obj.session && typeof obj.session === "object") {
    if (obj.session.isPlayerBot === true || obj.session._playerBotActor === true) return true;
    const sid = positiveID(obj.session.characterID || obj.session.charid);
    if (sid) return isBotCharacter(sid, botRuntime);
  }
  const id = positiveID(obj.pilotCharacterID || obj.characterID || obj.charid);
  if (id) return isBotCharacter(id, botRuntime);
  return false;
}

function shouldSkipAchievementCall(args, botRuntime = null) {
  if (!args || args.length === 0) return false;
  const first = args[0];
  if (typeof first === "number" || (typeof first === "string" && /^\s*\d+\s*$/.test(first))) {
    return isBotCharacter(first, botRuntime);
  }
  if (!first || typeof first !== "object") return false;
  if (first.isPlayerBot === true || first._playerBotActor === true) return true;
  if (first.session && typeof first.session === "object") {
    if (isBotSessionOrActor(first.session, botRuntime)) return true;
    if (positiveID(first.session.characterID || first.session.charid)) return false;
  }
  if (first.characterID !== undefined || first.charid !== undefined) {
    return isBotCharacter(first.characterID ?? first.charid, botRuntime);
  }
  if (first.source && typeof first.source === "object") {
    return isBotSessionOrActor(first.source, botRuntime);
  }
  if (first.achievementFwWinnerCharacterID !== undefined) {
    return isBotCharacter(first.achievementFwWinnerCharacterID, botRuntime);
  }
  if (first.finalAttacker !== undefined || first.victimIdentity !== undefined) {
    const attackerID = positiveID(first.finalAttacker && first.finalAttacker.characterID);
    const victimID = positiveID(first.victimIdentity && first.victimIdentity.victimCharacterID);
    const attackerIsBot = attackerID > 0 && isBotCharacter(attackerID, botRuntime);
    const victimIsBot = victimID > 0 && isBotCharacter(victimID, botRuntime);
    if ((attackerID > 0 || victimID > 0) &&
        (attackerID === 0 || attackerIsBot) &&
        (victimID === 0 || victimIsBot)) {
      return true;
    }
  }
  return false;
}

function install(options = {}) {
  if (installed && !options.force) return { installed: true, already: true };
  if (enabled()) return { installed: false, reason: "achievements are on (EVEJS_PLAYER_BOTS_ACHIEVEMENTS=1)" };
  const allOff = options.disableHumans !== undefined ? Boolean(options.disableHumans) : disableHumans();
  if (allOff) {
    process.env.ELYSIAN_EVE_NATIVE_ACHIEVEMENTS_ENABLED = "false";
  }
  let runtime = options.runtime || null;
  if (!runtime) {
    try { runtime = require("../achievement/achievementRuntime"); } catch (_) { runtime = null; }
  }
  const botRuntime = options.botRuntime || null;
  const replaced = [];
  if (runtime && typeof runtime === "object") {
    for (const [name, value] of Object.entries(runtime)) {
      if (KEEP.has(name) || typeof value !== "function") continue;
      if (!/^(record|reconcile)/.test(name)) continue;
      const orig = typeof value.__pbAchievementsOrig === "function" ? value.__pbAchievementsOrig : value;
      try {
        const wrapped = allOff
          ? function achievementsOff() { return NOTHING; }
          : function achievementsOffBotsOnly(...args) {
              if (shouldSkipAchievementCall(args, botRuntime)) return NOTHING;
              return orig.apply(this, args);
            };
        wrapped.__pbAchievementsOrig = orig;
        runtime[name] = wrapped;
        replaced.push(name);
      } catch (_) { /* a frozen export keeps working behind the catalog's own switch */ }
    }
  }
  if (!allOff) {
    let state = options.state || null;
    if (!state && !options.runtime) {
      try { state = require("../achievement/achievementState"); } catch (_) { state = null; }
    }
    if (state && typeof state === "object") {
      for (const fnName of ["recordContribution", "recordLegacyWarp"]) {
        const value = state[fnName];
        if (typeof value !== "function") continue;
        const orig = typeof value.__pbAchievementsOrig === "function" ? value.__pbAchievementsOrig : value;
        try {
          const wrapped = function achievementsStateBotsOnly(characterID, ...rest) {
            if (isBotCharacter(characterID, botRuntime)) return NOTHING;
            return orig.call(this, characterID, ...rest);
          };
          wrapped.__pbAchievementsOrig = orig;
          state[fnName] = wrapped;
        } catch (_) { /* ignore non-writable export */ }
      }
    }
  }
  installed = true;
  try {
    require("../../utils/logger").info(
      allOff
        ? `[PlayerBots] Achievements are off (${replaced.length} recorders skipped); EVEJS_PLAYER_BOTS_ACHIEVEMENTS=1 turns them back on.`
        : `[PlayerBots] Achievements are off for bots only (${replaced.length} recorders guarded; human players keep native achievements). EVEJS_PLAYER_BOTS_ACHIEVEMENTS=1 enables for bots; EVEJS_PLAYER_BOTS_ACHIEVEMENTS_DISABLE_HUMANS=1 disables for humans too.`,
    );
  } catch (_) { /* logging is a bonus */ }
  return { installed: true, mode: allOff ? "all-off" : "bots-only", replaced };
}

module.exports = {
  install,
  enabled,
  disableHumans,
  NOTHING,
  _testing: {
    reset() { installed = false; },
    isBotCharacter,
    shouldSkipAchievementCall,
  },
};
