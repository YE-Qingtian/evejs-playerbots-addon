import { getJSON } from "./api.js";
import { $, coalesce, emptyState, esc, num, pageHead, pager, skeleton, when } from "./ui.js";

const tabs = { buy: "Buy orders", sell: "Sell orders", trades: "Trade history" };
const pageSize = 30;
const state = { view: "buy", page: 0, search: "" };
const money = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const moneyCell = value => `${money.format(value)} ISK`;

function party(row) {
  const role = [row.bot ? "Bot" : "", row.corporation].filter(Boolean).join(" · ");
  return `${esc(row.name)}${role ? `<span class="sub">${esc(role)}</span>` : ""}`;
}

function table(rows, view) {
  const trades = view === "trades";
  if (!rows.length) {
    const message = state.search ? "No results match this search"
      : trades ? "No bot trades recorded in the last 7 days" : `No open bot ${view} orders`;
    return emptyState("briefcase", message);
  }
  return `<div class="table-wrap"><table>
    <thead><tr>
      <th scope="col">${trades ? "Traded" : "Listed"}</th><th scope="col">Item</th><th scope="col">Station</th>
      ${trades ? '<th scope="col">Buyer</th><th scope="col">Seller</th>' : '<th scope="col">Placed by</th>'}
      <th scope="col" class="num">${trades ? "Quantity" : "Remaining"}</th>
      <th scope="col" class="num">Unit price</th>${trades ? '<th scope="col" class="num">Total</th>' : ""}
    </tr></thead>
    <tbody>${rows.map(row => `<tr>
      <td class="nowrap">${when(row.time) || "—"}</td><td><strong>${esc(row.item)}</strong></td>
      <td>${esc(row.station)}</td>
      ${trades ? `<td>${party(row.buyer)}</td><td>${party(row.seller)}</td>` : `<td>${party(row.owner)}</td>`}
      <td class="num nowrap">${num(row.quantity)}</td><td class="num nowrap">${moneyCell(row.price)}</td>
      ${trades ? `<td class="num nowrap">${moneyCell(row.price * row.quantity)}</td>` : ""}
    </tr>`).join("")}</tbody>
  </table></div>`;
}

const draw = coalesce(async () => {
  const panel = $("bot-market-results");
  if (!panel) return;
  const { view, search, page } = state;
  const query = new URLSearchParams({ view, search, offset: page * pageSize, limit: pageSize });
  try {
    const data = await getJSON(`/api/market?${query}`);
    if (panel !== $("bot-market-results") || view !== state.view || search !== state.search || page !== state.page) return;
    state.page = Math.floor(data.offset / pageSize);
    panel.innerHTML = table(data.rows, view) + (data.total > 0 ? pager(state.page, pageSize, data.total, "market") : "");
  } catch (error) {
    if (panel === $("bot-market-results")) {
      panel.innerHTML = `<div class="panel-body"><div class="notice error" role="alert">${esc(error.message)}</div></div>`;
    }
  }
});

export async function render(ctx) {
  const view = ctx.param === "sell" || ctx.param === "trades" ? ctx.param : "buy";
  if (view !== state.view) state.page = 0;
  state.view = view;
  if (ctx.fresh || !$("bot-market-results")) {
    $("view").innerHTML = `${pageHead("briefcase", "Bot Market", "")}
      <nav class="tabs" aria-label="Market views">${Object.entries(tabs).map(([key, label]) =>
        `<a href="#market${key === "buy" ? "" : `/${key}`}"${key === view ? ' class="active" aria-current="page"' : ""}>${label}</a>`).join("")}</nav>
      <section class="panel" aria-label="${tabs[view]}">
        <div class="panel-head">
          <form class="toolbar" id="bot-market-search">
            <input class="field" type="search" name="search" maxlength="80" aria-label="Search by item, station or pilot"
              placeholder="Item, station or pilot" value="${esc(state.search)}">
            <button class="btn" type="submit">Search</button>
          </form>
          ${view === "trades" ? '<span class="muted">Last 7 days of wallet history</span>' : ""}
        </div>
        <div id="bot-market-results">${skeleton(3)}</div>
      </section>`;
    $("bot-market-search").addEventListener("submit", event => {
      event.preventDefault();
      state.search = new FormData(event.currentTarget).get("search").trim();
      state.page = 0;
      void draw();
    });
    $("bot-market-results").addEventListener("click", event => {
      const button = event.target.closest("[data-page^='market:']");
      if (button && !button.disabled) {
        state.page += button.dataset.page === "market:prev" ? -1 : 1;
        void draw();
      }
    });
  }
  await draw();
}
