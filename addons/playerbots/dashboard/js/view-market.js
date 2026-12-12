// Market: open buy and sell orders and completed wallet trades for the bot
// pilots and their corporations, with one commodity's order-book depth.
// Read-only: nothing here places or changes an order. Trade price and
// volume figures are the bots' wallet fills; a listing alone is not a sale.

import { getJSON } from "./api.js";
import { $, coalesce, corpLogo, emptyState, esc, icon, num, pageHead, pager, skeleton, stat, when } from "./ui.js";

const tabs = { buy: "Buy orders", sell: "Sell orders", trades: "Trade history" };
const pageSize = 30;
const state = {
  view: "buy", page: 0, search: "", station: "", corporation: "", item: "",
  commodityTypeID: 0,
};
const money = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const moneyCell = (value) => `${money.format(Number(value) || 0)} ISK`;
const hasFilters = () => Boolean(state.search || state.station || state.corporation || state.item);

function partyCell(party) {
  if (!party) return "—";
  const parts = [];
  let logo = "";
  if (party.kind === "corporation") {
    logo = corpLogo(party.id, 14, "corp-logo inline");
    if (party.pilotName) parts.push(`via ${party.pilotName}`);
    parts.push("Corporation wallet");
  } else {
    logo = corpLogo(party.corporationID, 14, "corp-logo inline");
    if (party.corporationName) parts.push(`${party.corporationTicker ? `[${party.corporationTicker}] ` : ""}${party.corporationName}`);
    parts.push("Pilot");
  }
  if (party.bot) parts.push("Bot");
  return `<strong>${esc(party.name)}</strong><span class="sub">${logo}${esc(parts.filter(Boolean).join(" · "))}</span>`;
}

function itemCell(row) {
  return `<a href="#market/commodity/${row.typeID}"><strong>${esc(row.item)}</strong></a>`;
}

function tradesTable(rows) {
  return `<div class="table-wrap"><table>
    <thead><tr>
      <th scope="col">Traded</th><th scope="col">Item</th><th scope="col">Station</th>
      <th scope="col">Buyer</th><th scope="col">Seller</th>
      <th scope="col" class="num">Quantity</th><th scope="col" class="num">Unit price</th><th scope="col" class="num">Total</th>
    </tr></thead>
    <tbody>${rows.map((row) => `<tr>
      <td class="nowrap">${when(row.time) || "—"}</td>
      <td>${itemCell(row)}</td>
      <td>${esc(row.station)}</td>
      <td>${partyCell(row.buyer)}</td>
      <td>${partyCell(row.seller)}</td>
      <td class="num nowrap">${num(row.quantity)}</td>
      <td class="num nowrap">${moneyCell(row.price)}</td>
      <td class="num nowrap">${moneyCell(row.total ?? row.price * row.quantity)}</td>
    </tr>`).join("")}</tbody>
  </table></div>`;
}

function ordersTable(rows) {
  return `<div class="table-wrap"><table>
    <thead><tr>
      <th scope="col">Listed</th><th scope="col">Item</th><th scope="col">Station</th>
      <th scope="col">Placed by</th>
      <th scope="col" class="num">Remaining</th><th scope="col" class="num">Unit price</th>
    </tr></thead>
    <tbody>${rows.map((row) => `<tr>
      <td class="nowrap">${when(row.time) || "—"}</td>
      <td>${itemCell(row)}</td>
      <td>${esc(row.station)}</td>
      <td>${partyCell(row.owner)}</td>
      <td class="num nowrap">${num(row.quantity)}${row.enteredQuantity > row.quantity ? `<span class="sub">of ${num(row.enteredQuantity)} listed</span>` : ""}</td>
      <td class="num nowrap">${moneyCell(row.price)}</td>
    </tr>`).join("")}</tbody>
  </table></div>`;
}

function coverageLine(data) {
  const at = data.generatedAt ? new Date(data.generatedAt).toLocaleString() : "";
  if (data.view === "trades" && data.history) {
    const history = data.history;
    const span = `${new Date(history.from).toLocaleDateString()} to ${new Date(history.to).toLocaleDateString()}`;
    const seen = history.earliestAt
      ? `oldest trade shown ${new Date(history.earliestAt).toLocaleString()}`
      : "no trades in this period";
    return `<p class="muted panel-body">${esc(data.coverage?.scope || "Wallet trades")} · last ${num(history.windowDays)} days (${esc(span)}; ${esc(seen)}) · generated ${esc(at)}</p>`;
  }
  return `<p class="muted panel-body">${esc(data.coverage?.scope || "Open orders")} · generated ${esc(at)}</p>`;
}

function setFacetOptions(select, facets, current, allLabel) {
  if (!select) return;
  const options = [`<option value="">${esc(allLabel)}</option>`];
  for (const facet of facets || []) {
    const label = facet.ticker ? `[${facet.ticker}] ${facet.name}` : facet.name;
    options.push(`<option value="${esc(facet.name)}"${facet.name === current ? " selected" : ""}>${esc(label)}</option>`);
  }
  if (current && !(facets || []).some((facet) => facet.name === current)) {
    options.push(`<option value="${esc(current)}" selected>${esc(current)}</option>`);
  }
  select.innerHTML = options.join("");
  select.value = current || "";
}

const draw = coalesce(async () => {
  const panel = $("market-results");
  if (!panel) return;
  const { view, search, station, corporation, item, page } = state;
  const query = new URLSearchParams({ view, offset: page * pageSize, limit: pageSize });
  if (search) query.set("search", search);
  if (station) query.set("station", station);
  if (corporation) query.set("corporation", corporation);
  if (item) query.set("item", item);
  try {
    const data = await getJSON(`/api/market?${query}`);
    if (panel !== $("market-results") || view !== state.view || search !== state.search || page !== state.page) return;
    state.page = Math.floor((Number(data.offset) || 0) / pageSize);
    const form = $("market-search");
    if (form) {
      setFacetOptions(form.elements.station, data.facets?.stations, state.station, "All stations");
      setFacetOptions(form.elements.corporation, data.facets?.corporations, state.corporation, "All corporations");
    }
    let body;
    if (!data.rows.length) {
      const message = hasFilters()
        ? emptyState("briefcase", "No results match these filters", "Try clearing a filter.")
        : view === "trades"
          ? emptyState("briefcase", "No wallet trades in this period", "Completed fills by bot pilots and their corporations appear here; listings alone are not sales.")
          : emptyState("briefcase", `No open ${view} orders`, view === "buy" ? "Bot pilots and their corporations have no buy orders open right now." : "Bot pilots and their corporations have no sell orders open right now.");
      body = message;
    } else {
      body = view === "trades" ? tradesTable(data.rows) : ordersTable(data.rows);
    }
    panel.innerHTML = coverageLine(data) + body + (data.total > 0 ? pager(state.page, pageSize, data.total, "market") : "");
  } catch (error) {
    if (panel === $("market-results")) {
      panel.innerHTML = `<div class="panel-body"><div class="notice error" role="alert">${esc(error.message)}</div></div>`;
    }
  }
});

function depthTable(levels, emptyText) {
  if (!levels.length) return emptyState("briefcase", emptyText, "");
  return `<div class="table-wrap"><table>
    <thead><tr><th scope="col" class="num">Unit price</th><th scope="col" class="num">Quantity</th><th scope="col" class="num">Orders</th></tr></thead>
    <tbody>${levels.map((level) => `<tr>
      <td class="num nowrap">${moneyCell(level.price)}</td>
      <td class="num nowrap">${num(level.quantity)}</td>
      <td class="num nowrap">${num(level.orders)}</td>
    </tr>`).join("")}</tbody>
  </table></div>`;
}

async function drawCommodity(ctx, typeID) {
  const query = new URLSearchParams({ typeID: String(typeID) });
  if (state.station) query.set("station", state.station);
  if (state.corporation) query.set("corporation", state.corporation);
  try {
    const data = await getJSON(`/api/market-commodity?${query}`);
    if (state.commodityTypeID !== typeID) return;
    const trades = data.trades || {};
    const history = data.history || {};
    const scope = [
      data.coverage?.orders?.scope,
      data.coverage?.trades?.scope,
    ].filter(Boolean).join(" · ");
    const historyLine = history.from
      ? `Wallet trades: last ${num(history.windowDays)} days, ${new Date(history.from).toLocaleDateString()} to ${new Date(history.to).toLocaleDateString()}${history.earliestAt ? `; oldest trade shown ${new Date(history.earliestAt).toLocaleString()}` : "; no trades in this period"}.`
      : "";
    const filtered = state.station || state.corporation
      ? `<p class="muted">Filtered by ${[state.station && `station ${state.station}`, state.corporation && `corporation ${state.corporation}`].filter(Boolean).join(" · ")}. <button class="btn small" type="button" data-market-clear>Clear filters</button></p>`
      : "";
    $("view").innerHTML = `
      <p><a href="#market/${state.view === "trades" ? "trades" : state.view}">${icon("arrow-left")} Back to Market</a></p>
      ${pageHead("briefcase", esc(data.item || "Commodity"), "Open orders and wallet trades for this item.")}
      ${filtered}
      <div class="stats">
        ${stat("Best bid", data.bestBid === null || data.bestBid === undefined ? "No buy orders" : moneyCell(data.bestBid), `${num(data.bidOrders)} buy order${data.bidOrders === 1 ? "" : "s"}`)}
        ${stat("Best ask", data.bestAsk === null || data.bestAsk === undefined ? "No sell orders" : moneyCell(data.bestAsk), `${num(data.askOrders)} sell order${data.askOrders === 1 ? "" : "s"}`)}
        ${stat("Stock listed", `${num(data.askQuantity)} units`, "Total quantity on open sell orders")}
        ${stat("Bid quantity", `${num(data.bidQuantity)} units`, data.spread === null ? "No two-sided market" : `Spread ${moneyCell(data.spread)} (${num(data.spreadPercent)}%)`)}
        ${stat("Traded volume", `${num(trades.volume)} units`, `${num(trades.count)} wallet trades in the period${trades.vwap ? ` · VWAP ${moneyCell(trades.vwap)}` : ""}`)}
        ${stat("Last trade", trades.lastPrice ? moneyCell(trades.lastPrice) : "None in this period", trades.lastAt ? new Date(trades.lastAt).toLocaleString() : "Listings are not sales")}
      </div>
      <div class="panel"><div class="panel-head"><h2>${icon("briefcase")}Sell orders, lowest ask first</h2>
        <p>${num(data.askQuantity)} units listed.</p></div>
        ${depthTable(data.depth?.asks || [], "No sell orders")}
      </div>
      <div class="panel"><div class="panel-head"><h2>${icon("briefcase")}Buy orders, highest bid first</h2>
        <p>${num(data.bidQuantity)} units wanted.</p></div>
        ${depthTable(data.depth?.bids || [], "No buy orders")}
      </div>
      <div class="panel"><div class="panel-head"><h2>${icon("history")}Recent wallet trades</h2>
        <p>${esc(historyLine)}${scope ? ` ${esc(scope)}.` : ""}</p></div>
        ${(data.recentTrades || []).length
          ? tradesTable(data.recentTrades)
          : emptyState("history", "No wallet trades in this period", "No completed fill for this item was recorded in a bot or bot-corporation wallet. Open listings do not count as sales.")}
        <p class="muted panel-body">${num(trades.volume)} units for ${moneyCell(trades.value)} in the window${trades.high ? ` · high ${moneyCell(trades.high)} · low ${moneyCell(trades.low)}` : ""}.</p>
      </div>`;
    if (ctx?.setCrumbs) ctx.setCrumbs([{ label: "Market", href: "#market" }, { label: data.item || "Commodity" }]);
    const clear = $("view").querySelector("[data-market-clear]");
    if (clear) clear.addEventListener("click", () => {
      state.search = ""; state.station = ""; state.corporation = ""; state.item = ""; state.page = 0;
      location.hash = "#market";
    });
  } catch (error) {
    if (state.commodityTypeID !== typeID) return;
    $("view").innerHTML = `<div class="notice error" role="alert">${esc(error.message)}</div>`;
  }
}

export async function render(ctx) {
  const param = String(ctx.param || "");
  if (param.startsWith("commodity/")) {
    const typeID = Math.trunc(Number(param.slice("commodity/".length).split("/")[0]) || 0);
    if (typeID > 0) {
      state.commodityTypeID = typeID;
      await drawCommodity(ctx, typeID);
      return;
    }
  }
  state.commodityTypeID = 0;
  const view = param === "sell" || param === "trades" ? param : "buy";
  const viewChanged = view !== state.view;
  if (viewChanged) state.page = 0;
  state.view = view;
  if (ctx.fresh || !$("market-results")) {
    $("view").innerHTML = `${pageHead("briefcase", "Market", "Open orders and completed wallet trades for bot pilots and their corporations.")}
      <nav class="tabs" aria-label="Market views">${Object.entries(tabs).map(([key, label]) =>
        `<a href="#market${key === "buy" ? "" : `/${key}`}"${key === view ? ' class="active" aria-current="page"' : ""}>${label}</a>`).join("")}</nav>
      <section class="panel" aria-label="${tabs[view]}">
        <div class="panel-head">
          <form class="toolbar" id="market-search">
            <input class="field" type="search" name="search" maxlength="80" aria-label="Search by item, station, pilot or corporation"
              placeholder="Item, station, pilot or corporation" value="${esc(state.search)}">
            <input class="field" type="search" name="item" maxlength="80" aria-label="Filter by item"
              placeholder="Item" value="${esc(state.item)}">
            <select class="field" name="station" aria-label="Filter by station"><option value="">All stations</option></select>
            <select class="field" name="corporation" aria-label="Filter by corporation"><option value="">All corporations</option></select>
            <button class="btn" type="submit">Search</button>
            <button class="btn ghost" type="button" data-market-reset>Reset</button>
          </form>
        </div>
        <div id="market-results">${skeleton(3)}</div>
      </section>`;
    const form = $("market-search");
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const fields = new FormData(event.currentTarget);
      state.search = String(fields.get("search") || "").trim();
      state.item = String(fields.get("item") || "").trim();
      state.station = String(fields.get("station") || "").trim();
      state.corporation = String(fields.get("corporation") || "").trim();
      state.page = 0;
      void draw();
    });
    form.querySelector("[data-market-reset]").addEventListener("click", () => {
      state.search = ""; state.item = ""; state.station = ""; state.corporation = ""; state.page = 0;
      form.reset();
      void draw();
    });
    $("market-results").addEventListener("click", (event) => {
      const button = event.target.closest("[data-page^='market:']");
      if (button && !button.disabled) {
        state.page = Math.max(0, state.page + (button.dataset.page === "market:prev" ? -1 : 1));
        void draw();
      }
    });
  }
  await draw();
}
