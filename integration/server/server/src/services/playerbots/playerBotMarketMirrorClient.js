"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { Worker, isMainThread } = require("node:worker_threads");
const { computeDbStatKey } = require("./playerBotMarketMirrorWorker");

const WORKER_PATH = path.join(__dirname, "playerBotMarketMirrorWorker.js");
const JITA_SYSTEM_ID = 30000142;
const DEFAULT_POLL_MS = 2500;
const DEFAULT_SEED_POLL_MS = 30_000;
const MIN_NUDGE_INTERVAL_MS = 1500;
const DEFAULT_SYNC_TIMEOUT_MS = 5000;
const MAX_BUY_BUCKETS_PER_SNAPSHOT = 32;
const MAX_WORKER_FAILURES = 5;

const entries = new Map();
const dbCanonicalCache = new WeakMap();

function resolveCanonical(filePath) {
  let resolved;
  try {
    resolved = fs.realpathSync(filePath);
  } catch (_) {
    resolved = path.resolve(filePath);
  }
  const key = process.platform === "win32" ? resolved.toLowerCase() : resolved;
  return { key, dbPath: resolved };
}

function getCanonicalInfo(db) {
  let cached = dbCanonicalCache.get(db);
  if (cached && cached.filePath === db.filePath) return cached;
  const { key, dbPath } = resolveCanonical(db.filePath);
  cached = { filePath: db.filePath, key, dbPath };
  dbCanonicalCache.set(db, cached);
  return cached;
}

function isMirrorEligibleDb(db) {
  if (!isMainThread) return false;
  if (process.env.EVEJS_PLAYER_BOTS_MARKET_MIRROR === "0") return false;
  if (!db || db.isRealSqlite !== true) return false;
  if (typeof db.filePath !== "string" || !db.filePath || db.filePath === ":memory:") return false;
  return true;
}

function sqliteStorageRank(value) {
  if (value === null || value === undefined) return 0;
  const t = typeof value;
  if (t === "number" || t === "bigint") {
    return Number.isNaN(value) ? 0 : 1;
  }
  if (t === "string") return 2;
  if (value instanceof Uint8Array) return 3;
  return 2;
}

function compareSqliteAsc(a, b) {
  if (a === b) return 0;
  if (typeof a === "number" && typeof b === "number") {
    if (a !== a) return b !== b ? 0 : -1;
    if (b !== b) return 1;
    return a < b ? -1 : 1;
  }
  if (typeof a === "string" && typeof b === "string") {
    return a < b ? -1 : 1;
  }
  const rankA = sqliteStorageRank(a);
  const rankB = sqliteStorageRank(b);
  if (rankA !== rankB) return rankA - rankB;
  if (rankA === 0) return 0;
  if (rankA === 1) return a < b ? -1 : a > b ? 1 : 0;
  if (rankA === 3) return Buffer.compare(a, b);
  const sa = String(a);
  const sb = String(b);
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

function compareNonJitaBuyEntries(a, b) {
  if (a.price !== b.price) {
    const priceCmp = compareSqliteAsc(b.price, a.price);
    if (priceCmp !== 0) return priceCmp;
  }
  if (a.issuedAt !== b.issuedAt) {
    const issuedCmp = compareSqliteAsc(a.issuedAt, b.issuedAt);
    if (issuedCmp !== 0) return issuedCmp;
  }
  return a.orderId < b.orderId ? -1 : a.orderId > b.orderId ? 1 : 0;
}

function projectOpenOrderRow(raw) {
  return {
    order_id: raw.order_id,
    owner_id: raw.owner_id,
    is_corp: raw.is_corp,
    station_id: raw.station_id,
    solar_system_id: raw.solar_system_id,
    region_id: raw.region_id,
    type_id: raw.type_id,
    price: raw.price,
    vol_entered: raw.vol_entered,
    vol_remaining: raw.vol_remaining,
    min_volume: raw.min_volume,
    escrow: raw.escrow,
    updated_at: raw.updated_at,
    bid: raw.bid,
    state: raw.state,
  };
}

function isJitaOpenSellRow(raw) {
  return (
    raw.state === "open" &&
    raw.bid !== null &&
    raw.bid !== undefined &&
    Number(raw.bid) === 0 &&
    raw.solar_system_id !== null &&
    raw.solar_system_id !== undefined &&
    Number(raw.solar_system_id) === JITA_SYSTEM_ID
  );
}

function projectJitaSellRow(raw) {
  return {
    order_id: raw.order_id,
    owner_id: raw.owner_id,
    station_id: raw.station_id,
    type_id: raw.type_id,
    vol_remaining: raw.vol_remaining,
  };
}

function isSameJitaSellRow(prevSell, raw) {
  return (
    Object.is(prevSell.vol_remaining, raw.vol_remaining) &&
    Object.is(prevSell.owner_id, raw.owner_id) &&
    Object.is(prevSell.station_id, raw.station_id) &&
    Object.is(prevSell.type_id, raw.type_id) &&
    Object.is(prevSell.order_id, raw.order_id)
  );
}

function isNonJitaOpenBuyRow(raw) {
  return (
    raw.state === "open" &&
    raw.bid !== null &&
    raw.bid !== undefined &&
    Number(raw.bid) === 1 &&
    raw.vol_remaining !== null &&
    raw.vol_remaining !== undefined &&
    Number(raw.vol_remaining) > 0 &&
    raw.solar_system_id !== null &&
    raw.solar_system_id !== undefined &&
    Number(raw.solar_system_id) !== JITA_SYSTEM_ID
  );
}

function projectNonJitaBuyEntry(raw, orderId) {
  return {
    row: {
      order_id: raw.order_id,
      owner_id: raw.owner_id,
      is_corp: raw.is_corp,
      station_id: raw.station_id,
      solar_system_id: raw.solar_system_id,
      region_id: raw.region_id,
      type_id: raw.type_id,
      price: raw.price,
      vol_remaining: raw.vol_remaining,
      min_volume: raw.min_volume,
    },
    price: raw.price,
    issuedAt: raw.issued_at,
    orderId,
  };
}

function isSameNonJitaBuyEntry(prevEntry, raw) {
  const r = prevEntry.row;
  return (
    Object.is(r.vol_remaining, raw.vol_remaining) &&
    Object.is(r.price, raw.price) &&
    Object.is(prevEntry.issuedAt, raw.issued_at) &&
    Object.is(r.min_volume, raw.min_volume) &&
    Object.is(r.owner_id, raw.owner_id) &&
    Object.is(r.is_corp, raw.is_corp) &&
    Object.is(r.station_id, raw.station_id) &&
    Object.is(r.solar_system_id, raw.solar_system_id) &&
    Object.is(r.region_id, raw.region_id) &&
    Object.is(r.type_id, raw.type_id) &&
    Object.is(r.order_id, raw.order_id)
  );
}

function buildSortedOrderArrayFromMap(map) {
  const arr = Array.from(map.values());
  let sorted = true;
  for (let i = 1; i < arr.length; i += 1) {
    if (Number(arr[i - 1].order_id) > Number(arr[i].order_id)) {
      sorted = false;
      break;
    }
  }
  if (!sorted) {
    arr.sort((a, b) => Number(a.order_id) - Number(b.order_id));
  }
  return arr;
}

function rebuildSortedNonJitaBuyArray(nonJitaBuyByOrderId) {
  const entriesList = Array.from(nonJitaBuyByOrderId.values());
  entriesList.sort(compareNonJitaBuyEntries);
  const rows = new Array(entriesList.length);
  for (let i = 0; i < entriesList.length; i += 1) {
    rows[i] = entriesList[i].row;
  }
  return rows;
}

/**
 * Indexes non-Jita open buy orders into all/type/region/typeRegion buckets
 * after filtering out bot-owned orders for a specific owner signature.
 */
function buildBuyOrderBuckets(openBuyOrdersOutsideJita, botOwnersSet) {
  const all = [];
  const byType = new Map();
  const byRegion = new Map();
  const byTypeRegion = new Map();
  for (let i = 0; i < openBuyOrdersOutsideJita.length; i += 1) {
    const row = openBuyOrdersOutsideJita[i];
    if (botOwnersSet && botOwnersSet.has(Number(row.owner_id))) continue;
    all.push(row);
    const rowTypeID = Math.trunc(Number(row.type_id)) || 0;
    const rowRegionID = Math.trunc(Number(row.region_id)) || 0;
    let typeBucket = byType.get(rowTypeID);
    if (!typeBucket) {
      typeBucket = [];
      byType.set(rowTypeID, typeBucket);
    }
    typeBucket.push(row);
    let regionBucket = byRegion.get(rowRegionID);
    if (!regionBucket) {
      regionBucket = [];
      byRegion.set(rowRegionID, regionBucket);
    }
    regionBucket.push(row);
    const typeRegionKey = `${rowTypeID}:${rowRegionID}`;
    let typeRegionBucket = byTypeRegion.get(typeRegionKey);
    if (!typeRegionBucket) {
      typeRegionBucket = [];
      byTypeRegion.set(typeRegionKey, typeRegionBucket);
    }
    typeRegionBucket.push(row);
  }
  return {
    all,
    byType,
    byRegion,
    byTypeRegion,
    seenKeys: new Set(),
  };
}

function createSnapshotView(state, meta) {
  let cachedOpenOrders = null;
  return {
    dbPath: meta.dbPath,
    generation: meta.generation,
    dataVersion: meta.dataVersion,
    dbStatKey: meta.dbStatKey,
    openBuyOrdersOutsideJita: state.openBuyOrdersOutsideJita,
    openSellOrdersJita: state.openSellOrdersJita,
    get openOrders() {
      if (cachedOpenOrders === null) {
        cachedOpenOrders = state.getOpenOrdersArray();
      }
      return cachedOpenOrders;
    },
    openByOrderId: state.openByOrderId,
    openByOwner: state.openByOwner,
    jitaSeedPriceByType: state.jitaSeedPriceByType,
    buyBucketsByOwnerSig: state.buyBucketsByOwnerSig,
    getBuyBucket: state.getBuyBucket,
  };
}

function applySnapshot(entry, msg) {
  const rawOrders = Array.isArray(msg.openOrders) ? msg.openOrders : [];
  const rawSeeds = Array.isArray(msg.jitaMinSeedPrices) ? msg.jitaMinSeedPrices : [];

  const openByOrderId = new Map();
  const ownerOrderMaps = new Map();
  const openByOwner = new Map();
  const jitaSellByOrderId = new Map();
  const nonJitaBuyByOrderId = new Map();
  const nonJitaBuyEntries = [];

  for (let i = 0; i < rawOrders.length; i += 1) {
    const raw = rawOrders[i];
    if (!raw || typeof raw !== "object") continue;
    const orderId = raw.order_id !== null && raw.order_id !== undefined ? Number(raw.order_id) : NaN;
    if (!Number.isFinite(orderId)) continue;

    const openRow = projectOpenOrderRow(raw);
    openByOrderId.set(orderId, openRow);

    const ownerId = openRow.owner_id !== null && openRow.owner_id !== undefined ? Number(openRow.owner_id) : NaN;
    if (Number.isFinite(ownerId)) {
      let ownerMap = ownerOrderMaps.get(ownerId);
      if (!ownerMap) {
        ownerMap = new Map();
        ownerOrderMaps.set(ownerId, ownerMap);
      }
      ownerMap.set(orderId, openRow);
    }

    if (isJitaOpenSellRow(raw)) {
      jitaSellByOrderId.set(orderId, projectJitaSellRow(raw));
    }

    if (isNonJitaOpenBuyRow(raw)) {
      const buyEntry = projectNonJitaBuyEntry(raw, orderId);
      nonJitaBuyByOrderId.set(orderId, buyEntry);
      nonJitaBuyEntries.push(buyEntry);
    }
  }

  for (const [ownerId, ownerMap] of ownerOrderMaps) {
    openByOwner.set(ownerId, buildSortedOrderArrayFromMap(ownerMap));
  }

  const openSellOrdersJita = buildSortedOrderArrayFromMap(jitaSellByOrderId);

  nonJitaBuyEntries.sort(compareNonJitaBuyEntries);
  const openBuyOrdersOutsideJita = new Array(nonJitaBuyEntries.length);
  for (let i = 0; i < nonJitaBuyEntries.length; i += 1) {
    openBuyOrdersOutsideJita[i] = nonJitaBuyEntries[i].row;
  }

  const jitaSeedPriceByType = new Map();
  for (let i = 0; i < rawSeeds.length; i += 1) {
    const item = rawSeeds[i];
    if (!item) continue;
    const typeID = Array.isArray(item) ? Number(item[0]) : Number(item.type_id);
    const price = Array.isArray(item) ? Number(item[1]) : Number(item.price);
    if (Number.isFinite(typeID) && Number.isFinite(price) && price > 0) {
      jitaSeedPriceByType.set(typeID, price);
    }
  }

  const buyBucketsByOwnerSig = new Map();
  const state = {
    openByOrderId,
    ownerOrderMaps,
    openByOwner,
    jitaSellByOrderId,
    openSellOrdersJita,
    nonJitaBuyByOrderId,
    openBuyOrdersOutsideJita,
    jitaSeedPriceByType,
    buyBucketsByOwnerSig,
    openOrdersCache: null,
    getOpenOrdersArray() {
      if (state.openOrdersCache === null) {
        state.openOrdersCache = buildSortedOrderArrayFromMap(state.openByOrderId);
      }
      return state.openOrdersCache;
    },
    getBuyBucket(ownerSig, botOwnersSet) {
      const sig = String(ownerSig || "");
      let bucketSnapshot = state.buyBucketsByOwnerSig.get(sig);
      if (bucketSnapshot) return bucketSnapshot;
      bucketSnapshot = buildBuyOrderBuckets(state.openBuyOrdersOutsideJita, botOwnersSet);
      if (state.buyBucketsByOwnerSig.size >= MAX_BUY_BUCKETS_PER_SNAPSHOT) {
        state.buyBucketsByOwnerSig.delete(state.buyBucketsByOwnerSig.keys().next().value);
      }
      state.buyBucketsByOwnerSig.set(sig, bucketSnapshot);
      return bucketSnapshot;
    },
  };

  entry.state = state;
  entry.generation = Number(msg.generation) || 0;
  entry.snapshot = createSnapshotView(state, msg);
  entry.healingSync = false;
  entry.snapshotCount += 1;
  entry.lastMessageType = "snapshot";
}

function applyDelta(entry, msg) {
  const baseGen = Number(msg.baseGeneration);
  if (!entry.state || !Number.isFinite(baseGen) || baseGen !== entry.generation) {
    entry.snapshot = null;
    entry.state = null;
    if (!entry.healingSync && entry.worker && !entry.closed) {
      entry.healingSync = true;
      entry.resyncCount += 1;
      try {
        entry.worker.postMessage({ type: "syncNow", force: true, forceSnapshot: true });
      } catch (_) {}
    }
    return false;
  }

  const upsertedOrders = Array.isArray(msg.upsertedOrders) ? msg.upsertedOrders : [];
  const removedOrderIds = Array.isArray(msg.removedOrderIds) ? msg.removedOrderIds : [];
  const upsertedSeedPrices = Array.isArray(msg.upsertedSeedPrices) ? msg.upsertedSeedPrices : [];
  const removedSeedTypeIds = Array.isArray(msg.removedSeedTypeIds) ? msg.removedSeedTypeIds : [];

  const state = entry.state;
  if (
    upsertedOrders.length === 0 &&
    removedOrderIds.length === 0 &&
    upsertedSeedPrices.length === 0 &&
    removedSeedTypeIds.length === 0
  ) {
    entry.generation = Number(msg.generation) || entry.generation;
    entry.snapshot = createSnapshotView(state, msg);
    entry.deltaCount += 1;
    entry.noopDeltaCount += 1;
    entry.lastMessageType = "delta";
    return true;
  }

  if (upsertedOrders.length > 0 || removedOrderIds.length > 0) {
    state.openOrdersCache = null;
    const touchedOwners = new Set();
    let jitaSellDirty = false;
    let nonJitaBuyDirty = false;

    for (let i = 0; i < removedOrderIds.length; i += 1) {
      const orderId = Number(removedOrderIds[i]);
      if (!Number.isFinite(orderId)) continue;
      const prevOpen = state.openByOrderId.get(orderId);
      if (prevOpen) {
        state.openByOrderId.delete(orderId);
        const prevOwnerId = prevOpen.owner_id !== null && prevOpen.owner_id !== undefined ? Number(prevOpen.owner_id) : NaN;
        if (Number.isFinite(prevOwnerId)) {
          const ownerMap = state.ownerOrderMaps.get(prevOwnerId);
          if (ownerMap) {
            ownerMap.delete(orderId);
            if (ownerMap.size === 0) state.ownerOrderMaps.delete(prevOwnerId);
          }
          touchedOwners.add(prevOwnerId);
        }
      }
      if (state.jitaSellByOrderId.delete(orderId)) {
        jitaSellDirty = true;
      }
      if (state.nonJitaBuyByOrderId.delete(orderId)) {
        nonJitaBuyDirty = true;
      }
    }

    for (let i = 0; i < upsertedOrders.length; i += 1) {
      const raw = upsertedOrders[i];
      if (!raw || typeof raw !== "object") continue;
      const orderId = raw.order_id !== null && raw.order_id !== undefined ? Number(raw.order_id) : NaN;
      if (!Number.isFinite(orderId)) continue;

      const prevOpen = state.openByOrderId.get(orderId);
      const openRow = projectOpenOrderRow(raw);
      state.openByOrderId.set(orderId, openRow);

      const prevOwnerId = prevOpen && prevOpen.owner_id !== null && prevOpen.owner_id !== undefined
        ? Number(prevOpen.owner_id) : NaN;
      const nextOwnerId = openRow.owner_id !== null && openRow.owner_id !== undefined
        ? Number(openRow.owner_id) : NaN;

      if (Number.isFinite(prevOwnerId) && prevOwnerId !== nextOwnerId) {
        const prevOwnerMap = state.ownerOrderMaps.get(prevOwnerId);
        if (prevOwnerMap) {
          prevOwnerMap.delete(orderId);
          if (prevOwnerMap.size === 0) state.ownerOrderMaps.delete(prevOwnerId);
        }
        touchedOwners.add(prevOwnerId);
      }

      if (Number.isFinite(nextOwnerId)) {
        let ownerMap = state.ownerOrderMaps.get(nextOwnerId);
        if (!ownerMap) {
          ownerMap = new Map();
          state.ownerOrderMaps.set(nextOwnerId, ownerMap);
        }
        ownerMap.set(orderId, openRow);
        touchedOwners.add(nextOwnerId);
      }

      if (isJitaOpenSellRow(raw)) {
        const prevSell = state.jitaSellByOrderId.get(orderId);
        if (!prevSell || !isSameJitaSellRow(prevSell, raw)) {
          state.jitaSellByOrderId.set(orderId, projectJitaSellRow(raw));
          jitaSellDirty = true;
        }
      } else if (state.jitaSellByOrderId.delete(orderId)) {
        jitaSellDirty = true;
      }

      if (isNonJitaOpenBuyRow(raw)) {
        const prevBuy = state.nonJitaBuyByOrderId.get(orderId);
        if (!prevBuy || !isSameNonJitaBuyEntry(prevBuy, raw)) {
          state.nonJitaBuyByOrderId.set(orderId, projectNonJitaBuyEntry(raw, orderId));
          nonJitaBuyDirty = true;
        }
      } else if (state.nonJitaBuyByOrderId.delete(orderId)) {
        nonJitaBuyDirty = true;
      }
    }

    for (const ownerId of touchedOwners) {
      const ownerMap = state.ownerOrderMaps.get(ownerId);
      if (!ownerMap || ownerMap.size === 0) {
        state.openByOwner.delete(ownerId);
      } else {
        state.openByOwner.set(ownerId, buildSortedOrderArrayFromMap(ownerMap));
      }
    }

    if (jitaSellDirty) {
      state.openSellOrdersJita = buildSortedOrderArrayFromMap(state.jitaSellByOrderId);
    }

    if (nonJitaBuyDirty) {
      state.openBuyOrdersOutsideJita = rebuildSortedNonJitaBuyArray(state.nonJitaBuyByOrderId);
      state.buyBucketsByOwnerSig.clear();
    }
  }

  for (let i = 0; i < removedSeedTypeIds.length; i += 1) {
    const typeID = Number(removedSeedTypeIds[i]);
    if (Number.isFinite(typeID)) {
      state.jitaSeedPriceByType.delete(typeID);
    }
  }

  for (let i = 0; i < upsertedSeedPrices.length; i += 1) {
    const pair = upsertedSeedPrices[i];
    if (!Array.isArray(pair) || pair.length < 2) continue;
    const typeID = Number(pair[0]);
    const price = Number(pair[1]);
    if (Number.isFinite(typeID)) {
      if (Number.isFinite(price) && price > 0) {
        state.jitaSeedPriceByType.set(typeID, price);
      } else {
        state.jitaSeedPriceByType.delete(typeID);
      }
    }
  }

  entry.generation = Number(msg.generation) || entry.generation;
  entry.snapshot = createSnapshotView(state, msg);
  entry.deltaCount += 1;
  entry.lastMessageType = "delta";
  return true;
}

function createEntry(key, dbPath) {
  return {
    key,
    dbPath,
    worker: null,
    state: null,
    snapshot: null,
    generation: 0,
    healingSync: false,
    snapshotCount: 0,
    deltaCount: 0,
    noopDeltaCount: 0,
    resyncCount: 0,
    eventDeltaCount: 0,
    fullScanCount: 0,
    seedRefreshCount: 0,
    nudgeCount: 0,
    lastOrderReadMode: null,
    lastSeedSource: null,
    lastMessageType: null,
    pendingSyncs: new Map(),
    syncSeq: 0,
    lastNudgedStatKey: null,
    lastNudgeAtMs: 0,
    restartAfterMs: 0,
    failures: 0,
    disabled: false,
    closed: false,
  };
}

function rejectPendingSyncs(entry, error) {
  for (const [reqId, pending] of entry.pendingSyncs) {
    clearTimeout(pending.timer);
    entry.pendingSyncs.delete(reqId);
    pending.reject(error);
  }
}

function resolvePollMs() {
  const configured = Number(process.env.EVEJS_PLAYER_BOTS_MARKET_MIRROR_POLL_MS);
  if (Number.isFinite(configured) && configured >= 10) {
    return Math.trunc(configured);
  }
  return DEFAULT_POLL_MS;
}

function resolveSeedPollMs() {
  const configured = Number(process.env.EVEJS_PLAYER_BOTS_MARKET_MIRROR_SEED_POLL_MS);
  if (Number.isFinite(configured) && configured >= 10) {
    return Math.trunc(configured);
  }
  return DEFAULT_SEED_POLL_MS;
}

function resolveMinNudgeIntervalMs() {
  const configured = Number(process.env.EVEJS_PLAYER_BOTS_MARKET_MIRROR_NUDGE_INTERVAL_MS);
  if (Number.isFinite(configured) && configured >= 0) {
    return Math.trunc(configured);
  }
  return MIN_NUDGE_INTERVAL_MS;
}

function spawnWorker(entry) {
  const worker = new Worker(WORKER_PATH, {
    execArgv: [],
    env: {
      ...process.env,
      NODE_OPTIONS: "",
    },
    resourceLimits: {
      maxOldGenerationSizeMb: Math.max(
        64,
        Math.trunc(Number(process.env.EVEJS_PLAYER_BOTS_MARKET_MIRROR_MAX_OLD_SPACE_MB) || 128),
      ),
    },
    workerData: {
      dbPath: entry.dbPath,
      pollMs: resolvePollMs(),
      seedPollMs: resolveSeedPollMs(),
    },
  });
  worker.unref();
  entry.worker = worker;
  entry.closed = false;

  const recordWorkerMeta = (msg) => {
    if (msg.orderReadMode) {
      entry.lastOrderReadMode = msg.orderReadMode;
      if (msg.orderReadMode === "events-delta" || msg.orderReadMode === "events-noop") {
        entry.eventDeltaCount += 1;
      } else if (msg.orderReadMode === "full-scan") {
        entry.fullScanCount += 1;
      }
    }
    if (msg.seedRefreshed === true) {
      entry.seedRefreshCount += 1;
    }
    if (msg.seedSource) {
      entry.lastSeedSource = msg.seedSource;
    }
  };

  worker.on("message", (msg) => {
    if (!msg || typeof msg !== "object" || entry.closed || entry.worker !== worker) return;
    if (msg.type === "snapshot") {
      applySnapshot(entry, msg);
      recordWorkerMeta(msg);
      entry.failures = 0;
      entry.restartAfterMs = 0;
      entry.lastNudgedStatKey = null;
      return;
    }
    if (msg.type === "delta") {
      if (applyDelta(entry, msg)) {
        recordWorkerMeta(msg);
        entry.failures = 0;
        entry.restartAfterMs = 0;
        entry.lastNudgedStatKey = null;
      }
      return;
    }
    if (msg.type === "synced") {
      const pending = entry.pendingSyncs.get(msg.requestId);
      if (pending) {
        if (entry.healingSync && entry.worker === worker && !entry.closed && !pending.retriedAfterHeal) {
          pending.retriedAfterHeal = true;
          try {
            worker.postMessage({ type: "sync", requestId: msg.requestId });
            return;
          } catch (_) {}
        }
        clearTimeout(pending.timer);
        entry.pendingSyncs.delete(msg.requestId);
        pending.resolve(entry.snapshot);
      }
    }
  });

  worker.on("error", (error) => {
    if (entry.worker !== worker) return;
    rejectPendingSyncs(entry, error);
  });

  worker.on("exit", (code) => {
    if (entry.worker === worker) {
      entry.worker = null;
    }
    rejectPendingSyncs(entry, new Error(`Market mirror worker exited (${code})`));
    if (!entry.closed) {
      entry.snapshot = null;
      entry.state = null;
      entry.generation = 0;
      entry.healingSync = false;
      entry.failures += 1;
      if (entry.failures >= MAX_WORKER_FAILURES) {
        entry.disabled = true;
      } else {
        entry.restartAfterMs = Date.now() + Math.min(30_000, 500 * (2 ** (entry.failures - 1)));
      }
    }
  });

  return worker;
}

/**
 * Returns the latest main-thread indexed snapshot if it matches the live file
 * stat fingerprint; returns null when warming up, disabled, or stale so the
 * caller falls back synchronously to SQLite without stale reads.
 */
function getMirrorForDb(db) {
  if (!isMirrorEligibleDb(db)) return null;
  const { key, dbPath } = getCanonicalInfo(db);
  let entry = entries.get(key);
  if (!entry) {
    if (!fs.existsSync(dbPath)) return null;
    entry = createEntry(key, dbPath);
    entries.set(key, entry);
  }
  if (entry.disabled || entry.closed) return null;
  if (!entry.worker) {
    if (Date.now() < entry.restartAfterMs) return null;
    if (!fs.existsSync(entry.dbPath)) return null;
    try {
      spawnWorker(entry);
    } catch (_) {
      entry.failures += 1;
      entry.restartAfterMs = Date.now() + 5000;
      return null;
    }
  }
  const snapshot = entry.snapshot;
  if (!snapshot) return null;
  const currentStatKey = computeDbStatKey(entry.dbPath);
  if (!currentStatKey || currentStatKey !== snapshot.dbStatKey) {
    const nowMs = Date.now();
    const minNudgeIntervalMs = resolveMinNudgeIntervalMs();
    if (
      currentStatKey &&
      entry.lastNudgedStatKey !== currentStatKey &&
      nowMs - (entry.lastNudgeAtMs || 0) >= minNudgeIntervalMs &&
      entry.worker
    ) {
      entry.lastNudgedStatKey = currentStatKey;
      entry.lastNudgeAtMs = nowMs;
      entry.nudgeCount += 1;
      try {
        entry.worker.postMessage({ type: "syncNow" });
      } catch (_) {}
    }
    return null;
  }
  return snapshot;
}

/**
 * Requests an immediate snapshot check from the mirror worker for `db` and
 * resolves with the resulting snapshot (or null when mirror is unavailable).
 */
async function waitForMirrorSync(dbOrPath, timeoutMs = DEFAULT_SYNC_TIMEOUT_MS, options = undefined) {
  const db = typeof dbOrPath === "string"
    ? { isRealSqlite: true, filePath: dbOrPath }
    : dbOrPath;
  if (!isMirrorEligibleDb(db)) return null;
  const { key, dbPath } = resolveCanonical(db.filePath);
  if (!fs.existsSync(dbPath)) return null;
  let entry = entries.get(key);
  if (!entry) {
    entry = createEntry(key, dbPath);
    entries.set(key, entry);
  }
  if (entry.disabled || entry.closed) return null;
  if (!entry.worker) {
    spawnWorker(entry);
  }
  const requestId = ++entry.syncSeq;
  const effectiveTimeout = Math.max(50, Math.trunc(Number(timeoutMs) || DEFAULT_SYNC_TIMEOUT_MS));
  const forceSnapshot = Boolean(options && options.forceSnapshot);
  const force = Boolean(options && options.force) || forceSnapshot;
  const respectSeedCadence = Boolean(options && options.respectSeedCadence);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      entry.pendingSyncs.delete(requestId);
      reject(new Error(`Market mirror sync timed out after ${effectiveTimeout}ms`));
    }, effectiveTimeout);
    if (typeof timer.unref === "function") timer.unref();
    entry.pendingSyncs.set(requestId, { resolve, reject, timer, retriedAfterHeal: false });
    try {
      entry.worker.postMessage({ type: "sync", requestId, force, forceSnapshot, respectSeedCadence });
    } catch (error) {
      clearTimeout(timer);
      entry.pendingSyncs.delete(requestId);
      reject(error);
    }
  });
}

function getMirrorDiagnostics(dbOrPath) {
  const filePath = typeof dbOrPath === "string" ? dbOrPath : (dbOrPath && dbOrPath.filePath);
  if (typeof filePath !== "string" || !filePath) return null;
  const { key } = resolveCanonical(filePath);
  const entry = entries.get(key);
  if (!entry) return null;
  return {
    generation: entry.generation,
    snapshotCount: entry.snapshotCount,
    deltaCount: entry.deltaCount,
    noopDeltaCount: entry.noopDeltaCount,
    resyncCount: entry.resyncCount,
    eventDeltaCount: entry.eventDeltaCount,
    fullScanCount: entry.fullScanCount,
    seedRefreshCount: entry.seedRefreshCount,
    nudgeCount: entry.nudgeCount,
    lastOrderReadMode: entry.lastOrderReadMode,
    lastSeedSource: entry.lastSeedSource,
    lastMessageType: entry.lastMessageType,
  };
}

function _setEntryGenerationForTest(dbOrPath, fakeGeneration) {
  const filePath = typeof dbOrPath === "string" ? dbOrPath : (dbOrPath && dbOrPath.filePath);
  if (typeof filePath !== "string" || !filePath) return false;
  const { key } = resolveCanonical(filePath);
  const entry = entries.get(key);
  if (!entry) return false;
  entry.generation = fakeGeneration;
  return true;
}

async function closeAllMirrors() {
  const activeEntries = [...entries.values()];
  entries.clear();
  await Promise.all(activeEntries.map((entry) => {
    entry.closed = true;
    rejectPendingSyncs(entry, new Error("Market mirror closed"));
    const worker = entry.worker;
    if (!worker) return Promise.resolve();
    return new Promise((resolve) => {
      let settled = false;
      let forceTimer = null;
      const finish = () => {
        if (settled) return;
        settled = true;
        if (forceTimer) clearTimeout(forceTimer);
        if (entry.worker === worker) entry.worker = null;
        resolve();
      };
      worker.once("exit", finish);
      forceTimer = setTimeout(() => {
        worker.terminate().catch(() => {}).finally(finish);
      }, 250);
      if (typeof forceTimer.unref === "function") forceTimer.unref();
      try {
        worker.postMessage({ type: "shutdown" });
      } catch (_) {
        worker.terminate().catch(() => {}).finally(finish);
      }
    });
  }));
}

module.exports = {
  DEFAULT_POLL_MS,
  DEFAULT_SEED_POLL_MS,
  MIN_NUDGE_INTERVAL_MS,
  getMirrorForDb,
  waitForMirrorSync,
  closeAllMirrors,
  getMirrorDiagnostics,
  _setEntryGenerationForTest,
};
