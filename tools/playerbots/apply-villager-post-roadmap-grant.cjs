"use strict";

const path = require("path");
const fs = require("fs");

const AUTONOMOUS_CORP_IDS = [
  98000004, 98000005, 98000006, 98000007, 98000008, 98000009, 98000010,
  98000011, 98000012, 98000013, 98000014, 98000015, 98000016,
];
const ISK_TOPUP = 500_000_000;
const RAITARU_TYPE_ID = 35825;
const RAITARU_CORE_TYPE_ID = 56201;
const INDUSTRY_FLAG_ID = 117; // Div 3
const RECEIPT_FILE = "/var/lib/evejs/gameStore/data/villager-post-roadmap-grant-receipt.json";

async function main() {
  let receipt = {};
  try { receipt = JSON.parse(fs.readFileSync(RECEIPT_FILE, "utf8")); } catch (_) { receipt = {}; }

  const gameStore = require("/app/server/src/gameStore");
  gameStore.acquirePersistenceOwnerLease({ recover: false });
  const corpWallet = require("/app/server/src/services/corporation/corpWalletState");
  const hangars = require("/app/server/src/services/playerbots/playerBotCorpHangarRuntime");
  const deposit = require("/app/server/src/services/playerbots/playerBotCorpDepositRuntime");
  const itemStore = require("/app/server/src/services/inventory/itemStore");
  const chain = require("/app/server/src/services/playerbots/playerBotIndustryChainRuntime");

  // 98000004 already received its +500M ISK in the first partial run before shutdown flush.
  receipt["98000004"] = { ...(receipt["98000004"] || {}), iskGranted: true };

  try {

  for (const corpID of AUTONOMOUS_CORP_IDS) {
    const key = String(corpID);
    const entry = receipt[key] || {};

    // 1. +500M ISK to corp master wallet (division 1000)
    if (!entry.iskGranted) {
      const res = corpWallet.adjustCorporationWalletDivisionBalance(corpID, 1000, ISK_TOPUP, {
        description: "Villager post-roadmap 500M ISK unblock top-up",
        entryTypeID: 10,
      });
      entry.iskGranted = true;
      entry.newBalance = Number(corpWallet.getCorporationWalletBalance(corpID, 1000)) || 0;
      console.log(`Corp ${corpID}: +500M ISK -> ${entry.newBalance.toLocaleString("en-US")} ISK`, res && res.success !== undefined ? res.success : "ok");
    }

    // 2. Grant 1x Raitaru + 1x Raitaru Quantum Core into HQ office Industry Div 3 (flag 117)
    if (!entry.raitaruGranted) {
      const depot = deposit.resolveDepot(corpID);
      const hqStationID = Number(depot && depot.stationID) || 0;
      const office = hqStationID ? hangars.officeAt(corpID, hqStationID) : null;
      const officeID = hangars.officeLocationID(office);
      if (officeID) {
        const r = itemStore.grantItemToCharacterLocation(corpID, officeID, INDUSTRY_FLAG_ID, RAITARU_TYPE_ID, 1, { singleton: 0 });
        const c = itemStore.grantItemToCharacterLocation(corpID, officeID, INDUSTRY_FLAG_ID, RAITARU_CORE_TYPE_ID, 1, { singleton: 0 });
        entry.raitaruGranted = true;
        entry.officeID = officeID;
        entry.stationID = hqStationID;
        entry.raitaruItemID = r && r.data && r.data.itemID;
        entry.coreItemID = c && c.data && c.data.itemID;
        console.log(`Corp ${corpID}: granted Raitaru + Core in office ${officeID} (station ${hqStationID})`);
      } else {
        console.log(`Corp ${corpID}: WARNING no office found at HQ ${hqStationID}, skipped Raitaru grant`);
      }
    }

    // 3. Clear stuck Raitaru queue entry so builders immediately work on ammo/drones/ships
    try {
      const q = chain.getQueue(corpID) || [];
      for (const qEntry of q) {
        if (Number(qEntry.typeID) === RAITARU_TYPE_ID && qEntry.status !== "done") {
          chain.queueRemove(corpID, qEntry.id);
          console.log(`Corp ${corpID}: removed stuck Raitaru queue entry #${qEntry.id}`);
        }
      }
    } catch (e) {
      console.log(`Corp ${corpID}: queue cleanup note:`, e.message);
    }

    receipt[key] = entry;
  }

  fs.writeFileSync(RECEIPT_FILE, JSON.stringify(receipt, null, 2));
  if (typeof gameStore.flushTablesSync === "function") {
    gameStore.flushTablesSync(["items", "corporationRuntime", "playerBots"]);
  }
  console.log("Grant complete and flushed.");
  } finally {
    if (typeof gameStore.shutdown === "function") {
      await gameStore.shutdown("villager-post-roadmap-grant");
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
