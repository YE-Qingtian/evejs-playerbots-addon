"use strict";

const INTERVAL_MS = 4 * 60 * 60 * 1000;
const RESERVE = 1_000_000_000;
const TABLE = "playerBots";
const RECEIPT_PATH = "/_villagerDividendSettlements";
const MASTER_WALLET = 1000;
let settlementQueue = Promise.resolve();

function enabled() {
  return process.env.EVEJS_PLAYER_BOTS_VILLAGER_CORP_ECONOMY === "1";
}

function isPlayerManaged(corporationID) {
  return enabled() && require("../corporation/corporationState")
    .getCorporationRecord(Number(corporationID))?.foundingOperationID === "villager04:corp:1";
}

function cents(value) {
  return Math.max(0, Math.round((Number(value) || 0) * 100));
}

function allocateDividends(balance, committed, memberIDs) {
  const members = [...new Set(memberIDs)].sort((a, b) => a - b);
  const available = Math.max(0, cents(balance) - cents(committed) - cents(RESERVE));
  if (!members.length || !available) return [];
  const share = Math.floor(available / members.length);
  const remainder = available % members.length;
  return members.map((characterID, index) => ({ characterID, cents: share + Number(index < remainder) }))
    .filter((entry) => entry.cents > 0);
}

function unpaidCommitments(corporationID) {
  const chain = require("./playerBotIndustryChainRuntime").getPlan(corporationID);
  const cycles = require("./playerBotIndustryCycleRuntime").listActiveCycleRecords();
  let total = 0;
  // Paid installations and funded market orders have already reduced cash.
  for (const job of chain?.jobs || []) {
    if (job.status === "claimed" && !job.industryJobID) total += cents(job.unpaidInstallFee) + cents(job.unpaidPurchase);
  }
  for (const cycle of cycles) {
    if (Number(cycle.assetOwnerID) !== corporationID || Number(cycle.walletDivision || 1) !== 1) continue;
    if (cycle.pending?.action === "install" && !cycle.jobID) total += cents(cycle.pending.quotedCost);
    const order = cycle.corporateProcurement;
    if (order && order.phase === "buy") {
      total += cents(order.industryFee);
      if (order.pending && !order.pending.escrowed) total += cents(order.pending.quotedCost);
    }
  }
  return total / 100;
}

function readSettlement(db, corporationID) {
  const row = db.read(TABLE, RECEIPT_PATH + "/" + corporationID);
  return row.success ? row.data : null;
}

function saveSettlement(db, corporationID, record) {
  const result = db.write(TABLE, RECEIPT_PATH + "/" + corporationID, record);
  if (!result.success) throw new Error(result.errorMsg || "Could not write dividend receipt");
  const flushed = db.flushTablesSync([TABLE]);
  if (!flushed.success) throw new Error(flushed.errorMsg || "Could not persist dividend receipt");
}

async function settleCorporation(corporationID, members, period) {
  const db = require("../../gameStore");
  const wallet = require("../corporation/corpWalletState");
  const record = require("../corporation/corporationState").getCorporationRecord(corporationID);
  const bots = require("./playerBotRuntime");
  if (!record || record.deleted || !String(record.foundingOperationID).startsWith("evejs-playerbots:industry:villager04:") ||
      !bots.hasBotProfile(record.ceoID)) return null;

  const balance = () => wallet.getCorporationWalletBalance(corporationID, MASTER_WALLET);
  let receipt = readSettlement(db, corporationID);
  if (receipt?.status === "complete" && receipt.period >= period) return receipt;
  if (!receipt || receipt.status === "complete") {
    const commitments = unpaidCommitments(corporationID);
    receipt = { period, status: "pending", openingBalance: balance(), commitments,
      payments: allocateDividends(balance(), commitments, members) };
    saveSettlement(db, corporationID, receipt);
  }

  const account = new (require("../account/accountService"))();
  const { getCorporationWalletDivisionTakeRole } = require("../corporation/corporationRuntimeState");
  // This server-owned session acts for the verified bot CEO. Scope its
  // authority to this treasury division and leave persisted roles alone.
  const ceoSession = { charid: record.ceoID, characterID: record.ceoID, corpAccountKey: MASTER_WALLET,
    corpid: corporationID, corporationID, corprole: getCorporationWalletDivisionTakeRole(MASTER_WALLET) };
  for (const payment of receipt.payments) {
    if (payment.paid) continue;
    const key = `villager:08:dividend:${corporationID}:${receipt.period}:${payment.characterID}`;
    const division = wallet.getCorporationWalletDivision(corporationID, MASTER_WALLET);
    const debited = Boolean(division?.adjustmentReceipts?.[key + ":debit"]);
    // Finish an already-debited leg on restart. A fresh leg must respect the
    // reserve even when another service has spent money since the plan.
    if (!debited && cents(balance()) - payment.cents < cents(RESERVE) + cents(unpaidCommitments(corporationID))) continue;
    const result = await account.Handle_GiveCashFromCorpAccount(
      [payment.characterID, payment.cents / 100, MASTER_WALLET], ceoSession,
      { reason: `Villager 4h dividend (${receipt.period})`, idempotencyKey: key },
    );
    if (!result?.success) continue;
    payment.paid = true;
    saveSettlement(db, corporationID, receipt);
  }
  if (receipt.payments.every((payment) => payment.paid)) {
    receipt.status = "complete";
    saveSettlement(db, corporationID, receipt);
  }
  return receipt;
}

function settleDividends(bots, now = Date.now()) {
  if (!enabled()) return Promise.resolve([]);
  const run = async () => {
    const groups = new Map();
    const chars = require("../character/characterState");
    for (const bot of bots) {
      const current = chars.peekCharacterRecord(bot.characterID);
      if (!current?.isPlayerBot || !current.corporationID) continue;
      const members = groups.get(current.corporationID) || [];
      members.push(bot.characterID);
      groups.set(current.corporationID, members);
    }
    const settled = [];
    for (const [corporationID, members] of groups) {
      const receipt = await settleCorporation(corporationID, members, Math.floor(now / INTERVAL_MS));
      if (receipt) settled.push({ corporationID, ...receipt });
    }
    return settled;
  };
  const result = settlementQueue.then(run);
  settlementQueue = result.catch(() => {});
  return result;
}

module.exports = { enabled, isPlayerManaged, allocateDividends, settleDividends, unpaidCommitments };
