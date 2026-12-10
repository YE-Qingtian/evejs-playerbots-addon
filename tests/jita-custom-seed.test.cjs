"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { DatabaseSync } = require("node:sqlite");

const SCRIPT_PATH = path.resolve(__dirname, "../tools/playerbots/seed-jita-custom.py");

function pythonBin() {
  return process.platform === "win32" ? "python" : "python3";
}

function buildTempMarketDb(dir) {
  const dbPath = path.join(dir, "market.sqlite");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE manifest (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
    CREATE TABLE market_types (
      type_id INTEGER PRIMARY KEY, group_id INTEGER NOT NULL, category_id INTEGER NOT NULL,
      market_group_id INTEGER NOT NULL, name TEXT NOT NULL, group_name TEXT NOT NULL,
      base_price REAL, volume REAL, portion_size INTEGER NOT NULL, published INTEGER NOT NULL
    ) WITHOUT ROWID;
    CREATE TABLE seed_stock (
      station_id INTEGER NOT NULL, solar_system_id INTEGER NOT NULL, constellation_id INTEGER NOT NULL,
      region_id INTEGER NOT NULL, type_id INTEGER NOT NULL, price REAL NOT NULL,
      quantity INTEGER NOT NULL, initial_quantity INTEGER NOT NULL, price_version INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL, PRIMARY KEY (station_id, type_id)
    ) WITHOUT ROWID;
    CREATE TABLE seed_buy_orders (
      station_id INTEGER NOT NULL, solar_system_id INTEGER NOT NULL, constellation_id INTEGER NOT NULL,
      region_id INTEGER NOT NULL, type_id INTEGER NOT NULL, price REAL NOT NULL,
      quantity INTEGER NOT NULL, initial_quantity INTEGER NOT NULL, price_version INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL, PRIMARY KEY (station_id, type_id)
    ) WITHOUT ROWID;
    CREATE TABLE system_seed_summaries (
      solar_system_id INTEGER NOT NULL, type_id INTEGER NOT NULL,
      best_ask_price REAL, total_ask_quantity INTEGER NOT NULL DEFAULT 0, best_ask_station_id INTEGER,
      best_bid_price REAL, total_bid_quantity INTEGER NOT NULL DEFAULT 0, best_bid_station_id INTEGER,
      updated_at TEXT NOT NULL, PRIMARY KEY (solar_system_id, type_id)
    ) WITHOUT ROWID;
    CREATE TABLE region_summaries (
      region_id INTEGER NOT NULL, type_id INTEGER NOT NULL,
      best_ask_price REAL, total_ask_quantity INTEGER NOT NULL DEFAULT 0, best_ask_station_id INTEGER,
      best_bid_price REAL, total_bid_quantity INTEGER NOT NULL DEFAULT 0, best_bid_station_id INTEGER,
      updated_at TEXT NOT NULL, PRIMARY KEY (region_id, type_id)
    ) WITHOUT ROWID;
  `);

  const insType = db.prepare(
    "INSERT INTO market_types VALUES (?, ?, ?, 1, ?, 'Group', ?, 1.0, 1, 1)"
  );
  insType.run(40520, 1739, 5, "Large Skill Injector", 0);
  insType.run(45635, 1739, 5, "Small Skill Injector", 0);
  insType.run(2393, 1042, 43, "Bacteria", 1);
  insType.run(9832, 1034, 43, "Coolant", 1000);
  insType.run(11530, 334, 17, "Plasma Thruster", 0);
  insType.run(16670, 429, 4, "Crystalline Carbonide", 10);
  // T2 finished module (Category 7) must NOT be touched!
  insType.run(2048, 60, 7, "Damage Control II", 50000);

  const now = "2026-11-26T00:00:00Z";
  const insStock = db.prepare(
    "INSERT INTO seed_stock VALUES (60003760, 30000142, 20000020, 10000002, ?, ?, ?, ?, 1, ?)"
  );
  insStock.run(2393, 1251.75, 1000, 1000, now);
  insStock.run(9832, 32979.03, 1000, 1000, now);
  insStock.run(11530, 85419.67, 2147483647, 2147483647, now);
  insStock.run(16670, 167.68, 2147483647, 2147483647, now);

  const insBid = db.prepare(
    "INSERT INTO seed_buy_orders VALUES (60003760, 30000142, 20000020, 10000002, ?, ?, 2147483647, 2147483647, 1, ?)"
  );
  // Pre-existing injector bid (must be deleted) and inverted PI/T2 bids (must be capped < sell)
  insBid.run(40520, 500000000, now);
  insBid.run(2393, 417.25, now);
  insBid.run(9832, 10993.01, now);
  insBid.run(11530, 28473.22, now);
  insBid.run(16670, 55.89, now);
  db.close();

  const manifestPath = path.join(dir, "price-manifest.json");
  fs.writeFileSync(
    manifestPath,
    JSON.stringify({
      prices: {
        "2393": { price: 417.25 },
        "9832": { price: 10993.01 },
        "11530": { price: 28473.22 },
        "16670": { price: 55.89 },
        "2048": { price: 850000.0 },
      },
    }),
    "utf8",
  );
  return { dbPath, manifestPath };
}

test("seed-jita-custom.py seeds injectors at 0.1x, PI & T2 materials at 1x, caps inverted bids, refreshes summaries, and is idempotent", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "jita-custom-seed-"));
  try {
    const { dbPath, manifestPath } = buildTempMarketDb(tmpDir);

    // First run (--apply)
    const out1 = execFileSync(
      pythonBin(),
      [SCRIPT_PATH, dbPath, "--price-manifest", manifestPath, "--apply", "--json"],
      { encoding: "utf8" },
    );
    const summary1 = JSON.parse(out1);
    assert.equal(summary1.applied, true);
    assert.equal(summary1.counts.injector, 2);
    assert.equal(summary1.counts.pi, 2);
    assert.equal(summary1.counts.t2_material, 2);
    assert.equal(summary1.injector_buy_orders_deleted, 1);
    assert.equal(summary1.inverted_buy_orders_capped, 4);
    assert.equal(summary1.remaining_inverted_pairs, 0);

    const db = new DatabaseSync(dbPath, { readOnly: true });
    const stock = (tid) => db.prepare("SELECT price, quantity, price_version FROM seed_stock WHERE station_id = 60003760 AND type_id = ?").get(tid);
    const bid = (tid) => db.prepare("SELECT price FROM seed_buy_orders WHERE station_id = 60003760 AND type_id = ?").get(tid);
    const sysSum = (tid) => db.prepare("SELECT best_ask_price, total_ask_quantity, best_bid_price FROM system_seed_summaries WHERE solar_system_id = 30000142 AND type_id = ?").get(tid);
    const regSum = (tid) => db.prepare("SELECT best_ask_price, total_ask_quantity, best_bid_price FROM region_summaries WHERE region_id = 10000002 AND type_id = ?").get(tid);

    // Skill injectors: 0.1x, infinite stock, no buy orders
    assert.equal(stock(40520).price, 71910000);
    assert.equal(stock(40520).quantity, 2147483647);
    assert.equal(bid(40520), undefined);
    assert.equal(stock(45635).price, 14370000);
    assert.equal(stock(45635).quantity, 2147483647);
    assert.equal(bid(45635), undefined);

    // PI & T2 materials: 1x, infinite stock, bids strictly < ask
    assert.equal(stock(2393).price, 417.25);
    assert.equal(stock(2393).quantity, 2147483647);
    assert.ok(bid(2393).price < stock(2393).price);

    assert.equal(stock(9832).price, 10993.01);
    assert.equal(stock(9832).quantity, 2147483647);
    assert.ok(bid(9832).price < stock(9832).price);

    assert.equal(stock(11530).price, 28473.22);
    assert.equal(stock(11530).quantity, 2147483647);
    assert.ok(bid(11530).price < stock(11530).price);

    assert.equal(stock(16670).price, 55.89);
    assert.equal(stock(16670).quantity, 2147483647);
    assert.ok(bid(16670).price < stock(16670).price);

    // T2 finished module (2048) untouched
    assert.equal(stock(2048), undefined);

    // Summaries refreshed
    assert.equal(sysSum(40520).best_ask_price, 71910000);
    assert.equal(sysSum(40520).best_bid_price, null);
    assert.equal(regSum(9832).best_ask_price, 10993.01);
    assert.equal(regSum(9832).total_ask_quantity, 2147483647);
    const vBefore = stock(9832).price_version;
    db.close();

    // Second run is strictly idempotent (no new inverted bids, price_version unchanged)
    const out2 = execFileSync(
      pythonBin(),
      [SCRIPT_PATH, dbPath, "--price-manifest", manifestPath, "--apply", "--json"],
      { encoding: "utf8" },
    );
    const summary2 = JSON.parse(out2);
    assert.equal(summary2.injector_buy_orders_deleted, 0);
    assert.equal(summary2.inverted_buy_orders_capped, 0);
    assert.equal(summary2.remaining_inverted_pairs, 0);

    const db2 = new DatabaseSync(dbPath, { readOnly: true });
    const vAfter = db2.prepare("SELECT price_version FROM seed_stock WHERE station_id = 60003760 AND type_id = 9832").get().price_version;
    assert.equal(vAfter, vBefore);
    db2.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("the Villager overlay preserves player orders and v4 buybacks, and a rerun leaves depleted stock alone", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "villager-jita-seed-"));
  try {
    const { dbPath } = buildTempMarketDb(tmpDir);
    const db = new DatabaseSync(dbPath);
    db.exec(`
      INSERT INTO manifest VALUES ('manifest_json', '{"selection_mode":"tq_station_seed_liquidity_iron_man"}');
      CREATE TABLE market_orders (order_id INTEGER PRIMARY KEY, type_id INTEGER, station_id INTEGER, quantity INTEGER);
      INSERT INTO market_orders VALUES (45, 34, 60003760, 9);
      INSERT INTO seed_stock VALUES (60000001, 30000001, 20000001, 10000001, 34, 2, 45, 45, 1, 'original');
    `);
    const planFile = path.join(tmpDir, "villager-plan.json");
    fs.writeFileSync(planFile, JSON.stringify({
      stationID: 60003760,
      lines: [
        { typeID: 34, price: 3.96, initialQuantity: 100, unlimited: false },
        { typeID: 2393, price: 399.9, initialQuantity: null, unlimited: true },
        { typeID: 21854, price: null, initialQuantity: null, unlimited: true },
      ],
    }));
    const apply = () => JSON.parse(execFileSync(pythonBin(),
      [SCRIPT_PATH, dbPath, "--villager-plan", planFile, "--apply"], { encoding: "utf8" }));
    const first = apply();
    assert.equal(first.stockRowsWritten, 2);
    assert.equal(first.unlimitedTypes, 1);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM unlimited_seed_stock").get().n, 1);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM seed_stock WHERE type_id = 21854").get().n, 0);

    db.exec("UPDATE seed_stock SET quantity = 63 WHERE station_id = 60003760 AND type_id = 34");
    const second = apply();
    assert.equal(second.stockRowsWritten, 0);
    assert.deepEqual(second.protectedBook, first.protectedBook);
    assert.equal(db.prepare("SELECT quantity FROM seed_stock WHERE station_id = 60003760 AND type_id = 34").get().quantity, 63);
    assert.equal(db.prepare("SELECT quantity FROM seed_stock WHERE station_id = 60000001 AND type_id = 34").get().quantity, 45);
    assert.equal(db.prepare("SELECT quantity FROM market_orders WHERE order_id = 45").get().quantity, 9);
    assert.equal(db.prepare("SELECT price FROM seed_buy_orders WHERE station_id = 60003760 AND type_id = 40520").get().price, 500000000);
    db.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("faction buyback plan prices modules/charges at the v2 Jita ask and applies infinite buy+sell rows idempotently", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "jita-buyback-seed-"));
  try {
    const { dbPath } = buildTempMarketDb(tmpDir);
    const db = new DatabaseSync(dbPath);
    db.exec(`
      INSERT INTO manifest VALUES ('manifest_json', '{"selection_mode":"tq_station_seed_liquidity_iron_man"}');
      CREATE TABLE market_orders (order_id INTEGER PRIMARY KEY, type_id INTEGER, station_id INTEGER, quantity INTEGER);
      INSERT INTO market_orders VALUES (45, 34, 60003760, 9);
    `);
    const insType = db.prepare(
      "INSERT INTO market_types VALUES (?, ?, ?, 1, ?, 'Group', ?, 1.0, 1, 1)"
    );
    insType.run(1001, 60, 7, "Faction Module", 0);
    insType.run(1002, 61, 7, "Deadspace Module", 0);
    insType.run(1003, 62, 8, "Officer Charge", 0);
    insType.run(1004, 60, 7, "Tech II Module", 0);
    insType.run(1005, 29, 6, "Faction Ship", 0);
    db.close();

    const staticDir = path.join(tmpDir, "static");
    fs.mkdirSync(path.join(staticDir, "itemTypes"), { recursive: true });
    fs.writeFileSync(path.join(staticDir, "itemTypes", "data.json"), JSON.stringify({
      types: [
        { typeID: 1001, metaGroupID: 4 },
        { typeID: 1002, metaGroupID: 5 },
        { typeID: 1003, metaGroupID: 6 },
        { typeID: 1004, metaGroupID: 2 },
        { typeID: 1005, metaGroupID: 4 },
      ],
    }), "utf8");

    const snapshotPath = path.join(tmpDir, "snapshot.csv.bz2");
    const rows = [
      "http_last_modified,type_id,location_id,is_buy_order,price,volume_remain",
      "2026-12-03T13:41:26Z,1001,60003760,false,1000,5",
      "2026-12-03T13:41:26Z,1001,60003760,true,10,999",
      "2026-12-03T13:41:26Z,1002,60003760,false,2000,1",
      "2026-12-03T13:41:26Z,1004,60003760,false,3000,3",
      "2026-12-03T13:41:26Z,1005,60003760,false,4000,1",
    ];
    execFileSync(pythonBin(), ["-c",
      "import bz2,sys;bz2.open(sys.argv[1],'wt').write('\\n'.join(sys.argv[2:])+'\\n')",
      snapshotPath, ...rows], { encoding: "utf8" });

    const planOut = execFileSync(pythonBin(), [
      SCRIPT_PATH, dbPath, "--tq-snapshot", snapshotPath,
      "--faction-buyback-static-data", staticDir,
    ], { encoding: "utf8" });
    const plan = JSON.parse(planOut);
    assert.equal(plan.lines.length, 2);
    assert.deepEqual(plan.lines.map((line) => line.typeID), [1001, 1002]);
    assert.equal(plan.lines[0].buyPrice, 1000);
    assert.equal(plan.lines[0].relistPrice, 1010);
    assert.deepEqual(plan.missingPrices.map((line) => line.typeID), [1003]);

    const planFile = path.join(tmpDir, "buyback-plan.json");
    fs.writeFileSync(planFile, JSON.stringify(plan), "utf8");
    const apply = () => JSON.parse(execFileSync(pythonBin(),
      [SCRIPT_PATH, dbPath, "--faction-buyback-plan", planFile, "--apply"], { encoding: "utf8" }));

    const first = apply();
    assert.equal(first.buybackTypes, 2);
    assert.equal(first.stockRowsWritten, 2);
    assert.equal(first.buyRowsWritten, 2);

    const check = new DatabaseSync(dbPath, { readOnly: true });
    const stock = (tid) => check.prepare("SELECT price, quantity, initial_quantity FROM seed_stock WHERE station_id = 60003760 AND type_id = ?").get(tid);
    const bid = (tid) => check.prepare("SELECT price, quantity, initial_quantity FROM seed_buy_orders WHERE station_id = 60003760 AND type_id = ?").get(tid);
    assert.deepEqual({ ...stock(1001) }, { price: 1010, quantity: 2147483647, initial_quantity: 2147483647 });
    assert.deepEqual({ ...bid(1001) }, { price: 1000, quantity: 2147483647, initial_quantity: 2147483647 });
    assert.equal(stock(1002).price, 2020);
    assert.equal(stock(1003), undefined);
    assert.equal(bid(1003), undefined);
    assert.equal(stock(1005), undefined);
    assert.equal(check.prepare("SELECT best_ask_price, best_bid_price, total_ask_quantity FROM system_seed_summaries WHERE solar_system_id = 30000142 AND type_id = 1001").get().best_ask_price, 1010);
    assert.equal(check.prepare("SELECT quantity FROM market_orders WHERE order_id = 45").get().quantity, 9);
    check.close();

    const second = apply();
    assert.equal(second.stockRowsWritten, 0);
    assert.equal(second.buyRowsWritten, 0);
    assert.deepEqual(second.protectedBook, first.protectedBook);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("faction buyback dynamic mode starts shelf-empty and conversion never wipes relisted stock", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "jita-buyback-dynamic-"));
  try {
    const setup = (dir) => {
      fs.mkdirSync(dir, { recursive: true });
      const { dbPath } = buildTempMarketDb(dir);
      const db = new DatabaseSync(dbPath);
      db.exec(`
        INSERT INTO manifest VALUES ('manifest_json', '{"selection_mode":"tq_station_seed_liquidity_iron_man"}');
        CREATE TABLE market_orders (order_id INTEGER PRIMARY KEY, type_id INTEGER, station_id INTEGER, quantity INTEGER);
        INSERT INTO market_orders VALUES (45, 34, 60003760, 9);
      `);
      const insType = db.prepare("INSERT INTO market_types VALUES (?, ?, ?, 1, ?, 'Group', ?, 1.0, 1, 1)");
      insType.run(1001, 60, 7, "Faction Module", 0);
      insType.run(1002, 61, 7, "Deadspace Module", 0);
      db.close();
      return dbPath;
    };
    const planFile = path.join(tmpDir, "buyback-plan.json");
    fs.writeFileSync(planFile, JSON.stringify({
      stationID: 60003760,
      lines: [
        { typeID: 1001, name: "Faction Module", categoryID: 7, metaGroupID: 4, metaName: "faction", buyPrice: 1000, relistPrice: 1010 },
        { typeID: 1002, name: "Deadspace Module", categoryID: 7, metaGroupID: 5, metaName: "deadspace", buyPrice: 2000, relistPrice: 2020 },
      ],
      missingPrices: [],
    }), "utf8");
    const run = (dbPath, args) => JSON.parse(execFileSync(pythonBin(), [SCRIPT_PATH, dbPath, ...args], { encoding: "utf8" }));

    // Fresh dynamic apply: buy orders only, no shelf rows.
    const dynDb = setup(path.join(tmpDir, "dyn"));
    const dyn = run(dynDb, ["--faction-buyback-plan", planFile, "--faction-buyback-dynamic", "--apply"]);
    assert.equal(dyn.dynamic, true);
    assert.equal(dyn.stockRowsWritten, 0);
    assert.equal(dyn.buyRowsWritten, 2);
    let db = new DatabaseSync(dynDb, { readOnly: true });
    assert.equal(db.prepare("SELECT * FROM seed_stock WHERE station_id = 60003760 AND type_id = 1001").get(), undefined);
    assert.equal(db.prepare("SELECT price FROM seed_buy_orders WHERE station_id = 60003760 AND type_id = 1001").get().price, 1000);
    db.close();
    // Simulate the daemon relist hook after a fill of 10.
    db = new DatabaseSync(dynDb);
    db.exec("UPDATE seed_buy_orders SET quantity = quantity - 10 WHERE station_id = 60003760 AND type_id = 1001");
    db.exec("INSERT INTO seed_stock VALUES (60003760, 30000142, 20000020, 10000002, 1001, 1010, 10, 10, 1, '2026-12-09T00:00:00Z')");
    db.close();
    assert.equal(run(dynDb, ["--faction-buyback-dynamic", "--apply"]).alreadyDynamic, true);
    db = new DatabaseSync(dynDb, { readOnly: true });
    assert.equal(db.prepare("SELECT quantity FROM seed_stock WHERE station_id = 60003760 AND type_id = 1001").get().quantity, 10);
    db.close();

    // Static book converts once: shelf rows deleted, buys intact, rerun no-op.
    const staticDb = setup(path.join(tmpDir, "static"));
    assert.equal(run(staticDb, ["--faction-buyback-plan", planFile, "--apply"]).stockRowsWritten, 2);
    const converted = run(staticDb, ["--faction-buyback-dynamic", "--apply"]);
    assert.equal(converted.alreadyDynamic, false);
    assert.equal(converted.stockRowsDeleted, 2);
    db = new DatabaseSync(staticDb, { readOnly: true });
    assert.equal(db.prepare("SELECT * FROM seed_stock WHERE station_id = 60003760 AND type_id = 1001").get(), undefined);
    assert.equal(db.prepare("SELECT price FROM seed_buy_orders WHERE station_id = 60003760 AND type_id = 1002").get().price, 2000);
    db.close();
    db = new DatabaseSync(staticDb);
    db.exec("INSERT INTO seed_stock VALUES (60003760, 30000142, 20000020, 10000002, 1001, 1010, 7, 7, 1, '2026-12-09T00:00:00Z')");
    db.close();
    assert.equal(run(staticDb, ["--faction-buyback-dynamic", "--apply"]).alreadyDynamic, true);
    db = new DatabaseSync(staticDb, { readOnly: true });
    assert.equal(db.prepare("SELECT quantity FROM seed_stock WHERE station_id = 60003760 AND type_id = 1001").get().quantity, 7);
    assert.equal(db.prepare("SELECT quantity FROM market_orders WHERE order_id = 45").get().quantity, 9);
    db.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
