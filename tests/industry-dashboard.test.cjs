"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const test = require("node:test");
const vm = require("node:vm");
const operations = "../integration/server/server/src/services/playerbots/playerBotOperationRuntime";

test("industry overview totals recorded forecasts and sales without counting relisted units as production", () => {
  const source = fs.readFileSync(require.resolve(operations), "utf8");
  const functions = ["dashboardOperationFields", "industryDashboardRow", "getDashboardIndustrySnapshot", "fileTimeToMs"];
  const code = functions.map(name => source.match(new RegExp(`function ${name}\\([\\s\\S]*?\\n}`))[0]).join("\n");
  const updatedAt = "2026-11-28T01:00:00.000Z";
  const completedAt = "2026-11-28T00:00:00.000Z";
  const now = Date.parse("2026-11-28T01:10:00.000Z");
  const cycle = (cycleID, fields) => ({ cycleID, characterID: 7, productTypeID: 32880, updatedAt, ...fields });
  const cycles = [
    cycle("one", { status: "active", stage: "manufacturing", jobID: 4,
      forecast: { cost: 1000, revenue: 1400, profit: 400 }, ledger: { materialSpend: 650 } }),
    cycle("two", { status: "holding", stage: "acquire-materials", plannedProfit: 75, maxSpend: 9000 }),
    cycle("review", { status: "review", stage: "sell" }),
  ];
  const archive = [
    cycle("three", { status: "completed", completedAt,
      ledger: { unitsProduced: 4, unitsListed: 3, unitsSold: 1, proceeds: 250, industryFees: 25 } }),
    cycle("four", { status: "completed", completedAt, relistOnly: true,
      ledger: { unitsProduced: 2, unitsListed: 2 } }),
    cycle("five", { status: "completed", completedAt: "2026-11-01T01:00:00Z", ledger: { unitsSold: 50 } }),
  ];
  const mock = {
    ACTIVE_STATUSES: new Set(["active", "holding"]),
    listActiveOperationRecords: () => [{ saleRoute: { orderID: 100 } }, { miningShipment: {} }],
    require(name) {
      if (name === "./playerBotIndustryCycleRuntime") return { listCycleRecords: () => cycles };
      assert.equal(name, "../industry/industryRuntimeState");
      return { getJobByID: () => ({ endDate: "134403012000000000" }) };
    },
  };
  vm.runInNewContext(`${code}\nthis.readOverview = getDashboardIndustrySnapshot;
    function getDashboardOperationPageIndex() {
      return { rows: archive.map(cycle => ({ _createdAtMs: Date.parse(cycle.updatedAt), _industry: industryDashboardRow(cycle) })) };
    }`, Object.assign(mock, { archive }));
  const result = JSON.parse(JSON.stringify(mock.readOverview({ limit: 1, offset: 0 }, now)));
  assert.deepEqual(result.active.totals, { count: 2, manufacturing: 1, sale: 0, forecastCount: 1, cost: 1000, profit: 400 });
  assert.equal(result.active.rows[0].spent, 650);
  assert.match(result.active.rows[0].jobEndsAt, /^2026-11-/);
  assert.equal(mock.readOverview({ limit: 1, offset: 2 }, now).active.rows[0].forecast.cost, null);
  assert.equal(result.review.total, 1);
  assert.deepEqual(result.shipments, { salesInTransit: 1, miningHauls: 1, unitsSold: 0, proceeds: 0 });
  assert.deepEqual(result.recent.totals, { cycles: 2, produced: 4, sold: 1, listed: 5, retained: 0, spent: 25, proceeds: 250 });
});
