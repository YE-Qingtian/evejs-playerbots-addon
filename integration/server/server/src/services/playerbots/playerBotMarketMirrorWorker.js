"use strict";

const fs = require("node:fs");
const { isMainThread, parentPort, workerData } = require("node:worker_threads");
const { DatabaseSync } = require("node:sqlite");

const DEFAULT_POLL_MS = 2500;
const DEFAULT_SEED_POLL_MS = 30_000;
const SQL_DATA_VERSION = "PRAGMA data_version";
const SQL_OPEN_ORDERS =
  "SELECT order_id, owner_id, is_corp, station_id, solar_system_id, region_id, type_id, price, vol_entered, " +
  "vol_remaining, min_volume, escrow, updated_at, bid, state, issued_at FROM market_orders WHERE state = 'open' ORDER BY order_id ASC";
const SQL_ORDER_BY_ID =
  "SELECT order_id, owner_id, is_corp, station_id, solar_system_id, region_id, type_id, price, vol_entered, " +
  "vol_remaining, min_volume, escrow, updated_at, bid, state, issued_at FROM market_orders WHERE order_id = ?";
const SQL_MAX_ORDER_EVENT_ID =
  "SELECT COALESCE(MAX(event_id), 0) AS max_event_id FROM market_order_events";
const SQL_ORDER_EVENTS_AFTER =
  "SELECT event_id, order_id FROM market_order_events WHERE event_id > ? ORDER BY event_id ASC";
const SQL_JITA_SEED_PRICES =
  "SELECT type_id, MIN(price) AS price FROM seed_stock WHERE solar_system_id = 30000142 AND quantity > 0 GROUP BY type_id";
const SQL_JITA_SEED_SUMMARIES =
  "SELECT type_id, best_ask_price AS price FROM system_seed_summaries WHERE solar_system_id = 30000142 AND total_ask_quantity > 0 AND best_ask_price IS NOT NULL";

function safeStat(filePath) {
  try {
    return fs.statSync(filePath);
  } catch (_) {
    return null;
  }
}

/**
 * Computes a cross-connection freshness fingerprint from the main database
 * file and its WAL sidecar so main-thread readers detect external commits
 * immediately without comparing connection-local PRAGMA data_version values.
 */
function computeDbStatKey(dbPath) {
  if (typeof dbPath !== "string" || !dbPath) return null;
  const mainStat = safeStat(dbPath);
  if (!mainStat || !mainStat.isFile()) return null;
  const walStat = safeStat(`${dbPath}-wal`);
  const walPart = walStat ? `${walStat.mtimeMs}:${walStat.size}` : "none";
  return `${mainStat.mtimeMs}:${mainStat.size}|${walPart}`;
}

function isBusyError(error) {
  if (!error) return false;
  if (error.errcode === 5 || error.code === "SQLITE_BUSY") return true;
  const message = String(error.message || "");
  return message.includes("SQLITE_BUSY") || message.includes("database is locked");
}

function isSameOrderRow(a, b) {
  return (
    Object.is(a.vol_remaining, b.vol_remaining) &&
    Object.is(a.price, b.price) &&
    Object.is(a.updated_at, b.updated_at) &&
    Object.is(a.escrow, b.escrow) &&
    Object.is(a.state, b.state) &&
    Object.is(a.vol_entered, b.vol_entered) &&
    Object.is(a.min_volume, b.min_volume) &&
    Object.is(a.owner_id, b.owner_id) &&
    Object.is(a.is_corp, b.is_corp) &&
    Object.is(a.station_id, b.station_id) &&
    Object.is(a.solar_system_id, b.solar_system_id) &&
    Object.is(a.region_id, b.region_id) &&
    Object.is(a.type_id, b.type_id) &&
    Object.is(a.bid, b.bid) &&
    Object.is(a.issued_at, b.issued_at) &&
    Object.is(a.order_id, b.order_id)
  );
}

function getTableColumns(db, tableName) {
  try {
    const rows = db.prepare(`PRAGMA table_info(${tableName})`).all();
    if (!Array.isArray(rows) || rows.length === 0) return null;
    const cols = new Set();
    for (const row of rows) {
      if (row && typeof row.name === "string") {
        cols.add(row.name.toLowerCase());
      }
    }
    return cols;
  } catch (_) {
    return null;
  }
}

function resolveSeedPollMs(workerConfig) {
  const fromWorker = Number(workerConfig && workerConfig.seedPollMs);
  if (Number.isFinite(fromWorker) && fromWorker >= 10) {
    return Math.trunc(fromWorker);
  }
  const fromEnv = Number(process.env.EVEJS_PLAYER_BOTS_MARKET_MIRROR_SEED_POLL_MS);
  if (Number.isFinite(fromEnv) && fromEnv >= 10) {
    return Math.trunc(fromEnv);
  }
  return DEFAULT_SEED_POLL_MS;
}

function startWorker() {
  const dbPath = workerData && workerData.dbPath;
  const pollMs = Math.max(10, Math.trunc(Number(workerData && workerData.pollMs) || DEFAULT_POLL_MS));
  const seedPollMs = resolveSeedPollMs(workerData);

  let db = null;
  let stmts = null;
  let openedFileId = null;
  let generation = 0;
  let hasSnapshot = false;
  let lastDataVersion = null;
  let lastStatKey = null;
  let lastEventId = null;
  let lastSeedPollAtMs = 0;
  let seedDirty = false;
  let didInitialShrink = false;
  let prevOrders = null;
  let prevSeeds = null;
  let pendingForceSnapshot = false;
  let shuttingDown = false;
  let timer = null;

  function closeDb() {
    if (db) {
      try { db.close(); } catch (_) {}
    }
    db = null;
    stmts = null;
    openedFileId = null;
    lastDataVersion = null;
    lastEventId = null;
    lastSeedPollAtMs = 0;
    seedDirty = false;
    didInitialShrink = false;
    hasSnapshot = false;
    prevOrders = null;
    prevSeeds = null;
  }

  function ensureDb(mainStat) {
    const fileId = `${mainStat.dev}:${mainStat.ino}`;
    if (db && openedFileId !== fileId) {
      closeDb();
    }
    if (!db) {
      db = new DatabaseSync(dbPath, { readOnly: true });
      try { db.exec("PRAGMA busy_timeout = 25"); } catch (_) {}
      try { db.exec("PRAGMA cache_size = -16384"); } catch (_) {}
      try { db.exec("PRAGMA temp_store = MEMORY"); } catch (_) {}
      try { db.exec("PRAGMA mmap_size = 0"); } catch (_) {}

      const eventCols = getTableColumns(db, "market_order_events");
      const hasOrderEvents = Boolean(
        eventCols && eventCols.has("event_id") && eventCols.has("order_id"),
      );
      const summaryCols = getTableColumns(db, "system_seed_summaries");
      const hasSeedSummaries = Boolean(
        summaryCols &&
          summaryCols.has("solar_system_id") &&
          summaryCols.has("type_id") &&
          summaryCols.has("total_ask_quantity") &&
          summaryCols.has("best_ask_price"),
      );

      stmts = {
        dv: db.prepare(SQL_DATA_VERSION),
        open: db.prepare(SQL_OPEN_ORDERS),
        seed: db.prepare(SQL_JITA_SEED_PRICES),
        seedSummary: hasSeedSummaries ? db.prepare(SQL_JITA_SEED_SUMMARIES) : null,
        maxEventId: hasOrderEvents ? db.prepare(SQL_MAX_ORDER_EVENT_ID) : null,
        eventsAfter: hasOrderEvents ? db.prepare(SQL_ORDER_EVENTS_AFTER) : null,
        orderById: hasOrderEvents ? db.prepare(SQL_ORDER_BY_ID) : null,
      };
      openedFileId = fileId;
      lastDataVersion = null;
      lastEventId = null;
      lastSeedPollAtMs = 0;
      seedDirty = false;
      didInitialShrink = false;
      hasSnapshot = false;
      prevOrders = null;
      prevSeeds = null;
    }
  }

  function readSeedRows() {
    if (stmts.seedSummary) {
      try {
        const summaryRows = stmts.seedSummary.all();
        if (Array.isArray(summaryRows) && summaryRows.length > 0) {
          return { rows: summaryRows, source: "summary" };
        }
      } catch (_) {
        // Fall back to seed_stock on schema mismatch or transient error.
      }
    }
    return { rows: stmts.seed.all(), source: "seed_stock" };
  }

  function readConsistentBatch({ needFullOrders, needSeeds }) {
    // Capture statBefore before starting the single WAL read transaction so
    // any concurrent commit cannot be mistaken for an up-to-date match.
    const statBefore = computeDbStatKey(dbPath);
    if (!statBefore) return null;

    let dataVersion = 0;
    let orderReadMode = "full-scan";
    let fullOpenOrders = null;
    let deltaOrderRows = null;
    let nextEventId = lastEventId;
    let seedRows = null;
    let seedSource = "cached";

    db.exec("BEGIN");
    try {
      let useFullOrderScan = needFullOrders || !stmts.maxEventId || lastEventId === null;
      if (!useFullOrderScan) {
        const maxRow = stmts.maxEventId.get();
        const maxEventId = Number(maxRow && maxRow.max_event_id) || 0;
        if (maxEventId < lastEventId) {
          // Database events were reset/truncated — reload full open order table.
          useFullOrderScan = true;
          nextEventId = maxEventId;
        } else if (maxEventId === lastEventId) {
          if (lastEventId > 0) {
            orderReadMode = "events-noop";
            deltaOrderRows = [];
            nextEventId = maxEventId;
          } else {
            // Table exists with 0 events recorded so far; fall back to scan in
            // case writers mutated market_orders without writing event rows.
            useFullOrderScan = true;
            nextEventId = 0;
          }
        } else {
          const eventRows = stmts.eventsAfter.all(lastEventId);
          const maxDeltaBudget = Math.max(512, prevOrders ? prevOrders.size : 0);
          if (eventRows.length > maxDeltaBudget) {
            useFullOrderScan = true;
            nextEventId = maxEventId;
          } else {
            orderReadMode = "events-delta";
            const affectedOrderIds = new Set();
            for (let i = 0; i < eventRows.length; i += 1) {
              const oid = Number(eventRows[i] && eventRows[i].order_id);
              if (Number.isFinite(oid)) affectedOrderIds.add(oid);
            }
            deltaOrderRows = [];
            for (const oid of affectedOrderIds) {
              const liveRow = stmts.orderById.get(oid) || null;
              deltaOrderRows.push({ orderId: oid, row: liveRow });
            }
            nextEventId = maxEventId;
          }
        }
      }

      if (useFullOrderScan) {
        orderReadMode = "full-scan";
        if (stmts.maxEventId) {
          const maxRow = stmts.maxEventId.get();
          nextEventId = Number(maxRow && maxRow.max_event_id) || 0;
        }
        fullOpenOrders = stmts.open.all();
      }

      if (needSeeds) {
        const seedResult = readSeedRows();
        seedRows = seedResult.rows;
        seedSource = seedResult.source;
      }

      dataVersion = Number(stmts.dv.get()?.data_version) || 0;
      db.exec("COMMIT");
    } catch (txErr) {
      try { db.exec("ROLLBACK"); } catch (_) {}
      throw txErr;
    }

    return {
      dbStatKey: statBefore,
      dataVersion,
      orderReadMode,
      fullOpenOrders,
      deltaOrderRows,
      nextEventId,
      seedRows,
      seedSource,
    };
  }

  function poll(force = false, forceSnapshot = false, refreshSeedsNow = false) {
    if (forceSnapshot) {
      pendingForceSnapshot = true;
    }
    if (shuttingDown) return { generation, changed: false };
    const mainStat = safeStat(dbPath);
    if (!mainStat || !mainStat.isFile()) {
      closeDb();
      lastStatKey = null;
      return { generation, changed: false };
    }
    const statKeyNow = computeDbStatKey(dbPath);
    if (!statKeyNow) {
      closeDb();
      lastStatKey = null;
      return { generation, changed: false };
    }
    try {
      ensureDb(mainStat);
      const nowMs = Date.now();
      const needForceSnapshot = pendingForceSnapshot || !hasSnapshot || !prevOrders || !prevSeeds;
      const dvNow = Number(stmts.dv.get()?.data_version) || 0;
      const dbChanged = dvNow !== lastDataVersion || statKeyNow !== lastStatKey;
      const seedCooldownElapsed =
        lastSeedPollAtMs === 0 || nowMs - lastSeedPollAtMs >= seedPollMs;
      const seedDue =
        needForceSnapshot ||
        lastSeedPollAtMs === 0 ||
        ((dbChanged || seedDirty) && (refreshSeedsNow || seedCooldownElapsed));
      if (!force && !needForceSnapshot && !dbChanged && !seedDue) {
        return { generation, changed: false };
      }

      const batch = readConsistentBatch({
        needFullOrders: needForceSnapshot,
        needSeeds: seedDue,
      });
      if (!batch) {
        closeDb();
        lastStatKey = null;
        return { generation, changed: false };
      }

      const oldOrders = prevOrders;
      const oldSeeds = prevSeeds;
      const oldOrderCount = oldOrders ? oldOrders.size : 0;
      let nextOrders;
      let upsertedOrders = [];
      let removedOrderIds = [];
      let removedOrderCount = 0;
      let fullOrdersForSnapshot = batch.fullOpenOrders;

      if (batch.orderReadMode === "events-noop") {
        nextOrders = oldOrders;
      } else if (batch.orderReadMode === "events-delta") {
        nextOrders = new Map(oldOrders);
        for (let i = 0; i < batch.deltaOrderRows.length; i += 1) {
          const { orderId, row } = batch.deltaOrderRows[i];
          const prevRow = nextOrders.get(orderId);
          if (row && row.state === "open") {
            if (prevRow === undefined || !isSameOrderRow(prevRow, row)) {
              nextOrders.set(orderId, row);
              upsertedOrders.push(row);
            }
          } else if (prevRow !== undefined) {
            nextOrders.delete(orderId);
            removedOrderIds.push(orderId);
          }
        }
        removedOrderCount = removedOrderIds.length;
      } else {
        nextOrders = new Map();
        let matchedPrevOrders = 0;
        const openRows = batch.fullOpenOrders || [];
        for (let i = 0; i < openRows.length; i += 1) {
          const row = openRows[i];
          const orderId = row.order_id !== null && row.order_id !== undefined ? Number(row.order_id) : NaN;
          if (!Number.isFinite(orderId) || nextOrders.has(orderId)) continue;
          if (!needForceSnapshot) {
            const prevRow = oldOrders.get(orderId);
            if (prevRow !== undefined) {
              matchedPrevOrders += 1;
              if (isSameOrderRow(prevRow, row)) {
                nextOrders.set(orderId, prevRow);
              } else {
                nextOrders.set(orderId, row);
                upsertedOrders.push(row);
              }
            } else {
              nextOrders.set(orderId, row);
              upsertedOrders.push(row);
            }
          } else {
            nextOrders.set(orderId, row);
          }
        }
        removedOrderCount = needForceSnapshot ? 0 : (oldOrderCount - matchedPrevOrders);
      }

      let nextSeeds;
      const upsertedSeedPrices = [];
      let removedSeedCount = 0;
      let seedRowsForSnapshot = batch.seedRows;

      if (batch.seedRows !== null) {
        nextSeeds = new Map();
        let matchedPrevSeeds = 0;
        const seedRows = batch.seedRows;
        for (let i = 0; i < seedRows.length; i += 1) {
          const seedRow = seedRows[i];
          const typeId = seedRow.type_id !== null && seedRow.type_id !== undefined ? Number(seedRow.type_id) : NaN;
          const price = seedRow.price !== null && seedRow.price !== undefined ? Number(seedRow.price) : NaN;
          if (!Number.isFinite(typeId) || !Number.isFinite(price) || price <= 0 || nextSeeds.has(typeId)) continue;
          nextSeeds.set(typeId, price);
          if (!needForceSnapshot) {
            const prevPrice = oldSeeds.get(typeId);
            if (prevPrice !== undefined) {
              matchedPrevSeeds += 1;
              if (!Object.is(prevPrice, price)) {
                upsertedSeedPrices.push([typeId, price]);
              }
            } else {
              upsertedSeedPrices.push([typeId, price]);
            }
          }
        }
        removedSeedCount = needForceSnapshot ? 0 : (oldSeeds.size - matchedPrevSeeds);
        lastSeedPollAtMs = Date.now();
        seedDirty = false;
      } else {
        nextSeeds = oldSeeds;
        if (dbChanged) {
          seedDirty = true;
        }
      }

      const totalChanges =
        upsertedOrders.length + removedOrderCount + upsertedSeedPrices.length + removedSeedCount;
      const eventResetForcedSnapshot =
        batch.orderReadMode === "full-scan" &&
        stmts.maxEventId !== null &&
        lastEventId !== null &&
        batch.nextEventId !== null &&
        batch.nextEventId < lastEventId;
      const sendFullSnapshot =
        needForceSnapshot ||
        eventResetForcedSnapshot ||
        (oldOrderCount > 64 && totalChanges * 2 > oldOrderCount);

      const baseGeneration = generation;
      generation += 1;
      hasSnapshot = true;
      lastDataVersion = batch.dataVersion;
      lastStatKey = batch.dbStatKey;
      lastEventId = batch.nextEventId;
      prevOrders = nextOrders;
      prevSeeds = nextSeeds;

      if (sendFullSnapshot) {
        pendingForceSnapshot = false;
        if (!fullOrdersForSnapshot) {
          fullOrdersForSnapshot = [...nextOrders.values()].sort(
            (a, b) => Number(a.order_id) - Number(b.order_id),
          );
        }
        if (!seedRowsForSnapshot) {
          seedRowsForSnapshot = [...nextSeeds.entries()].map(([type_id, price]) => ({
            type_id,
            price,
          }));
        }
        parentPort.postMessage({
          type: "snapshot",
          dbPath,
          generation,
          dataVersion: batch.dataVersion,
          dbStatKey: batch.dbStatKey,
          openOrders: fullOrdersForSnapshot,
          jitaMinSeedPrices: seedRowsForSnapshot,
          orderReadMode: batch.orderReadMode,
          seedRefreshed: batch.seedRows !== null,
          seedSource: batch.seedSource,
        });
        if (!didInitialShrink) {
          didInitialShrink = true;
          try { db.exec("PRAGMA shrink_memory"); } catch (_) {}
        }
      } else {
        if (batch.orderReadMode === "full-scan" && removedOrderCount > 0) {
          removedOrderIds = [];
          for (const prevOrderId of oldOrders.keys()) {
            if (!nextOrders.has(prevOrderId)) {
              removedOrderIds.push(prevOrderId);
            }
          }
        }
        const removedSeedTypeIds = [];
        if (removedSeedCount > 0) {
          for (const prevTypeId of oldSeeds.keys()) {
            if (!nextSeeds.has(prevTypeId)) {
              removedSeedTypeIds.push(prevTypeId);
            }
          }
        }
        parentPort.postMessage({
          type: "delta",
          dbPath,
          baseGeneration,
          generation,
          dataVersion: batch.dataVersion,
          dbStatKey: batch.dbStatKey,
          upsertedOrders,
          removedOrderIds,
          upsertedSeedPrices,
          removedSeedTypeIds,
          orderReadMode: batch.orderReadMode,
          seedRefreshed: batch.seedRows !== null,
          seedSource: batch.seedSource,
        });
      }
      return { generation, changed: true };
    } catch (error) {
      if (!isBusyError(error)) {
        closeDb();
      }
      return {
        generation,
        changed: false,
        error: String((error && error.message) || error),
      };
    }
  }

  parentPort.on("message", (message) => {
    if (!message || typeof message !== "object") return;
    if (message.type === "shutdown") {
      shuttingDown = true;
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      closeDb();
      try {
        parentPort.close();
      } catch (_) {}
      return;
    }
    if (message.type === "sync" || message.type === "syncNow") {
      const forceSnapshot = Boolean(message.forceSnapshot);
      const force = Boolean(message.force) || forceSnapshot;
      const refreshSeedsNow =
        message.type === "sync" ? message.respectSeedCadence !== true : false;
      const result = poll(force, forceSnapshot, refreshSeedsNow);
      if (message.type === "sync") {
        parentPort.postMessage({
          type: "synced",
          requestId: message.requestId ?? null,
          generation: result.generation,
          ...(result.error ? { error: result.error } : {}),
        });
      }
    }
  });

  poll(false, false, true);
  timer = setInterval(() => {
    poll(false, false, false);
  }, pollMs);
  if (typeof timer.unref === "function") timer.unref();
}

module.exports = { computeDbStatKey, DEFAULT_POLL_MS, DEFAULT_SEED_POLL_MS };

if (!isMainThread && parentPort) {
  startWorker();
}
