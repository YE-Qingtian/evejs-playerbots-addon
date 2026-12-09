"use strict";

/**
 * Periodically scans outstanding private Item Exchange contracts (type 1)
 * assigned to any managed Playerbot and accepts them when valid and affordable.
 */

const DEFAULT_INTERVAL_MS = 60_000;
const MIN_INTERVAL_MS = 5_000;
const FAILURE_COOLDOWN_MS = 5 * 60_000;
const CONTRACT_STATUS_OUTSTANDING = 0;
const CONTRACT_TYPE_ITEM_EXCHANGE = 1;

let timer = null;
let running = false;
const failedUntil = new Map();

function getIntervalMs() {
  const raw = Number(process.env.EVEJS_PLAYER_BOTS_AUTO_ACCEPT_CONTRACTS_MS);
  if (Number.isFinite(raw) && raw > 0) {
    return Math.max(MIN_INTERVAL_MS, Math.trunc(raw));
  }
  return DEFAULT_INTERVAL_MS;
}

function isEnabled() {
  return String(process.env.EVEJS_PLAYER_BOTS_AUTO_ACCEPT_CONTRACTS ?? "1").trim() !== "0";
}

async function sweepOnce() {
  if (running || !isEnabled()) return;
  const log = require("../../utils/logger");
  running = true;
  try {
    const contractRuntime = require("../contracts/contractRuntimeState");
    const playerBots = require("./playerBotRuntime");
    const space = require("./playerBotSpaceRuntime");
    const nowMs = Date.now();

    for (const [contractID, until] of failedUntil.entries()) {
      if (until <= nowMs) failedUntil.delete(contractID);
    }

    const records = contractRuntime.listContractRecords();
    if (!Array.isArray(records) || records.length === 0) return;

    for (const contract of records) {
      if (!contract || typeof contract !== "object") continue;
      const contractID = Number(contract.contractID || 0);
      if (!contractID) continue;
      if (Number(contract.status) !== CONTRACT_STATUS_OUTSTANDING) continue;
      if (Number(contract.type) !== CONTRACT_TYPE_ITEM_EXCHANGE) continue;
      if (contractRuntime.isContractExpired(contract)) continue;

      const assigneeID = Number(contract.assigneeID || contract.assigneeid || 0);
      const issuerID = Number(contract.issuerID || contract.issuerid || 0);
      if (!assigneeID || assigneeID === issuerID) continue;

      const cooldown = failedUntil.get(contractID) || 0;
      if (cooldown > Date.now()) continue;

      const bot = playerBots.getBotByCharacterID(assigneeID);
      if (!bot) continue;

      try {
        const session = space.getActorSession(bot);
        if (!contractRuntime.canAcceptContract(contract, session)) {
          failedUntil.set(contractID, Date.now() + FAILURE_COOLDOWN_MS);
          continue;
        }
        const accepted = await contractRuntime.acceptContract(contractID, session, false);
        if (accepted && Number(accepted.status) === 4) {
          failedUntil.delete(contractID);
          log.info(
            `[PlayerBotsAutoContract] ${bot.characterName} (${bot.characterID}) accepted contract ${contractID} (price=${Number(contract.price || 0)} ISK)`,
          );
        } else {
          failedUntil.set(contractID, Date.now() + FAILURE_COOLDOWN_MS);
        }
      } catch (error) {
        failedUntil.set(contractID, Date.now() + FAILURE_COOLDOWN_MS);
        log.warn(
          `[PlayerBotsAutoContract] ${bot.characterName} (${bot.characterID}) could not accept contract ${contractID}: ${String(error && error.message || error).slice(0, 180)}`,
        );
      }
    }
  } catch (error) {
    log.warn(`[PlayerBotsAutoContract] Sweep error: ${String(error && error.message || error).slice(0, 180)}`);
  } finally {
    running = false;
  }
}

function start() {
  if (!isEnabled() || timer) return;
  const intervalMs = getIntervalMs();
  timer = setInterval(() => {
    void sweepOnce();
  }, intervalMs);
  if (typeof timer.unref === "function") timer.unref();
  require("../../utils/logger").info(`[PlayerBotsAutoContract] Started (intervalMs=${intervalMs})`);
}

function stop() {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}

module.exports = { start, stop, sweepOnce };
