// Ship roadmap (Monitor): ship progression lanes for every specialty, who
// is flying each hull, who is already skill-ready for the next rung, and
// what corporation industry is building, queuing or short of. Server-wide
// by default; pick a corporation to narrow every number to its pilots and
// its hangars. Readiness is strict: it counts pilots who meet every skill
// for the next rung today (canUseRung), not pilots a top-up could rescue.

import { getJSON, corpCommand } from "./api.js";
import {
  $, esc, icon, num, isk, pageHead, verdict, devBlock, devToggle, toast, stat,
  corpLogo, replaceKeepingFocus, coalesce,
} from "./ui.js";
import { prefs, setPref } from "./prefs.js";
import { closeDrawer } from "./drawer.js";

let ctxRef = null;
let data = null;
let corporationID = 0;
let specFilter = null; // null until the first render reads the saved pref
let nodeFilter = "all"; // all | ready | industry | shortage
let searchText = "";
let selectedKey = null;
let lastParam = null;
let viewEventsBound = false;
let imageFallbackBound = false;
let escapeBound = false;

function shipImg(typeID, size = 64) {
  const id = Math.trunc(Number(typeID) || 0);
  if (id <= 0) return `<span class="ph" style="width:100%;height:100%;font-size:10px">HULL</span>`;
  return `<img src="/api/ship-render?typeID=${id}&amp;size=${size}" alt="" loading="lazy" data-ship-img>`;
}

function techBadge(tech) {
  const cls = tech === "T2" ? "t2" : tech === "NVY" ? "navy" : tech === "CAP" ? "cap" : "";
  return `<span class="sn-tech ${cls}">${esc(tech || "T1")}</span>`;
}

function matches(node) {
  if (searchText) {
    const hay = `${node.name} ${node.classLabel || ""} ${node.tech || ""} ${node.typeID}`.toLowerCase();
    if (!hay.includes(searchText.toLowerCase())) return false;
  }
  if (nodeFilter === "ready") return node.readyForNext > 0;
  if (nodeFilter === "industry") return node.inProduction + node.queued > 0;
  if (nodeFilter === "shortage") return node.shortage > 0 || (node.doctrineMiss && node.doctrineMiss.locked);
  return true;
}

function nodeHtml(node, compact = false) {
  const pass = matches(node);
  const readyPct = node.pilots > 0 ? Math.min(100, Math.round((node.readyForNext * 100) / node.pilots)) : 0;
  const trainPct = node.pilots > 0 ? 100 - readyPct : 0;
  const readyHtml = node.apex
    ? `<span class="sn-ready apex" title="Top hull on this line">★ Top hull</span>`
    : `<span class="sn-ready${node.readyForNext === 0 ? " zero" : ""}" title="Pilots on this hull who already meet every skill for the next rung">↑ ${num(node.readyForNext)} ready</span>`;
  const shortCell = node.shortage > 0
    ? `<div class="sup-cell on-short" title="Hull demand minus HQ stock and hulls in production"><span>Short</span><b>-${num(node.shortage)}</b></div>`
    : `<div class="sup-cell on-ok" title="Packaged hulls in the corporation hangars"><span>Stock</span><b>${num(node.stock)}</b></div>`;
  const missHtml = node.doctrineMiss && node.doctrineMiss.locked
    ? `<div class="miss-banner" title="Three or more pilots missed this hull on the market within 12 hours; doctrine buying is paused"><span>Market miss lock (12h)</span><b>${num(node.doctrineMiss.count)}×</b></div>`
    : "";
  const gateHtml = node.gate
    ? `<div class="gate-banner${node.gateBlocked ? " blocked" : ""}" title="Capital gate">${esc(node.gate)}${node.gateBlocked ? " · blocked here" : ""}</div>`
    : "";
  const sub = [node.classLabel || "", node.minBalance > 0 ? isk(node.minBalance) : ""].filter(Boolean).join(" · ");
  return `<button type="button" class="ship-node${compact ? " compact" : ""}${selectedKey === node.key ? " selected" : ""}${node.shortage > 0 ? " has-shortage" : ""}${node.inProduction > 0 ? " has-production" : ""}${pass ? "" : " dimmed"}" data-ship-key="${esc(node.key)}" aria-label="${esc(node.name)} details">
    <div class="sn-head">
      <span class="sn-icon-wrap">${shipImg(node.typeID, 64)}${techBadge(node.tech)}</span>
      <span class="sn-title"><strong title="${esc(node.name)}">${esc(node.name)}</strong>${sub ? `<small>${esc(sub)}</small>` : ""}</span>
    </div>
    <div class="sn-pilots">
      <div class="sn-pilot-nums">
        <span class="sn-flying" title="Pilots currently flying this hull"><b>${num(node.pilots)}</b>flying</span>
        ${readyHtml}
      </div>
      <div class="sn-prog" title="${readyPct}% skill-ready for the next rung"><span class="sn-prog-ready" style="width:${readyPct}%"></span><span class="sn-prog-train" style="width:${trainPct}%"></span></div>
    </div>
    <div class="sn-supply">
      <div class="sup-cell${node.inProduction > 0 ? " on-build" : ""}" title="Hulls in running or claimed factory jobs"><span>Build</span><b>${num(node.inProduction)}</b></div>
      <div class="sup-cell${node.queued > 0 ? " on-queue" : ""}" title="Hulls waiting in the build queue"><span>Queue</span><b>${num(node.queued)}</b></div>
      ${shortCell}
    </div>
    ${missHtml}${gateHtml}
  </button>`;
}

function arrowHtml(ready) {
  const active = ready > 0;
  return `<div class="rung-arrow${active ? " active-flow" : ""}" title="${active ? `${num(ready)} pilot(s) skill-ready for the next hull` : "No pilots skill-ready yet"}">
    <span class="flow-pill${active ? " has-ready" : ""}">↑ ${num(ready)}</span>
    <div class="rung-arrow-line">${icon("chevron-right", { size: 16 })}</div>
  </div>`;
}

function laneTotals(nodes) {
  return nodes.reduce((acc, node) => {
    acc.pilots += node.pilots || 0;
    acc.ready += node.readyForNext || 0;
    acc.build += node.inProduction || 0;
    acc.queue += node.queued || 0;
    acc.short += node.shortage || 0;
    return acc;
  }, { pilots: 0, ready: 0, build: 0, queue: 0, short: 0 });
}

function laneHtml(lane) {
  const all = [...(lane.starters || []), ...lane.rungs, ...lane.fork];
  const totals = laneTotals(all);
  const parts = [];
  if (lane.starters && lane.starters.length) {
    parts.push(`<div class="roadmap-starters">${lane.starters.map((node) => nodeHtml(node, true)).join("")}</div>`);
    parts.push(arrowHtml(lane.starters.reduce((sum, node) => sum + (node.readyForNext || 0), 0)));
  }
  lane.rungs.forEach((node, index) => {
    parts.push(nodeHtml(node));
    if (index < lane.rungs.length - 1) {
      parts.push(arrowHtml(node.readyForNext));
    } else if (lane.fork && lane.fork.length) {
      parts.push(arrowHtml(node.readyForNext));
      parts.push(`<div class="rung-fork">
        <div class="fork-bracket" aria-hidden="true"><svg viewBox="0 0 26 220" preserveAspectRatio="none"><path d="M0 110 C13 110, 10 48, 26 48 M0 110 C13 110, 10 172, 26 172" fill="none" stroke="var(--line-strong)" stroke-width="2"/></svg></div>
        <div class="fork-stack">${lane.fork.map((fork) => nodeHtml(fork, true)).join("")}</div>
      </div>`);
    }
  });
  return `<div class="lane-row${lane.tagKind === "style" ? " custom-doctrine" : ""}">
    <div class="lane-meta">
      <div>
        <div class="lane-title">${lane.tag ? `<span class="lane-tag ${esc(lane.tagKind || "")}">${esc(lane.tag)}</span>` : ""}<span>${esc(lane.title)}</span></div>
        ${lane.subtitle ? `<div class="lane-sub mt-4">${esc(lane.subtitle)}</div>` : ""}
      </div>
      <div class="lane-stats-inline">
        <span>Pilots <b>${num(totals.pilots)}</b></span>
        <span>Skill-ready <b style="color:var(--accent)">${num(totals.ready)}</b></span>
        <span>Build/Queue <b style="color:var(--good)">${num(totals.build)}</b> / <b>${num(totals.queue)}</b></span>
        ${totals.short > 0 ? `<span>Shortage <b style="color:var(--bad-text)">-${num(totals.short)}</b></span>` : ""}
      </div>
    </div>
    <div class="roadmap-track">${parts.join("")}</div>
  </div>`;
}

function treeHtml(spec) {
  const tree = spec.tree;
  if (!tree || !tree.starter) return "";
  const branches = tree.branches.map((branch) => {
    const parts = [];
    branch.rungs.forEach((node, index) => {
      parts.push(nodeHtml(node, true));
      if (index < branch.rungs.length - 1) parts.push(arrowHtml(node.readyForNext));
    });
    return `<div class="tree-branch-row">
      <div class="branch-pill-label"><span>${esc(branch.label)}</span>${branch.hint ? `<small>${esc(branch.hint)}</small>` : ""}</div>
      ${parts.join("")}
    </div>`;
  }).join("");
  return `<div class="lane-row">
    <div class="lane-meta">
      <div>
        <div class="lane-title"><span class="lane-tag">BRANCHING TREE</span><span>${esc(tree.title)}</span></div>
        ${tree.subtitle ? `<div class="lane-sub mt-4">${esc(tree.subtitle)}</div>` : ""}
      </div>
    </div>
    <div class="tree-split">
      <div style="display:flex;align-items:center">${nodeHtml(tree.starter)}${arrowHtml(tree.starter.readyForNext)}</div>
      <div style="align-self:stretch;display:flex;align-items:center" aria-hidden="true">
        <svg width="28" height="440" viewBox="0 0 28 440" preserveAspectRatio="none" style="height:82%;width:28px">
          <path d="M0 220 C14 220, 12 20, 28 20 M0 220 C14 220, 12 153, 28 153 M0 220 C14 220, 12 286, 28 286 M0 220 C14 220, 12 420, 28 420" fill="none" stroke="var(--accent-line)" stroke-width="2"/>
        </svg>
      </div>
      <div class="tree-branches">${branches}</div>
    </div>
  </div>`;
}

function specHtml(spec) {
  const totals = spec.totals || { pilots: 0, readyForNext: 0, inProduction: 0, queued: 0, shortage: 0 };
  return `<section class="spec-panel" id="spec-${esc(spec.id)}">
    <div class="spec-head">
      <div class="spec-head-left">
        <span class="spec-badge-icon">${icon(spec.icon || "ship", { size: 19 })}</span>
        <div><h2>${esc(spec.label)}</h2>${spec.description ? `<p>${esc(spec.description)}</p>` : ""}</div>
      </div>
      <div class="spec-kpis">
        <span class="pill">${icon("users", { size: 14 })} ${num(totals.pilots)} pilots</span>
        <span class="pill" style="color:var(--accent);border-color:var(--accent-line)">${icon("upgrade", { size: 14 })} ${num(totals.readyForNext)} skill-ready</span>
        <span class="pill good">${icon("briefcase", { size: 14 })} ${num(totals.inProduction)} building · ${num(totals.queued)} queued</span>
        ${totals.shortage > 0
          ? `<span class="pill bad">${icon("alert", { size: 14 })} -${num(totals.shortage)} short</span>`
          : `<span class="pill">${icon("check", { size: 14 })} Stock OK</span>`}
      </div>
    </div>
    <div class="lanes-wrap">${treeHtml(spec)}${(spec.lanes || []).map(laneHtml).join("")}</div>
  </section>`;
}

function corpStripHtml() {
  const totals = data.totals;
  const corps = data.corporations || [];
  const card = (id, title, sub, metrics, emblem) =>
    `<button type="button" class="corp-card${corporationID === id ? " active" : ""}" data-select-corp="${id}">
      <div class="corp-card-top">${emblem}<div class="corp-card-title"><strong>${esc(title)}</strong><small>${esc(sub)}</small></div></div>
      <div class="corp-card-metrics">${metrics}</div>
    </button>`;
  const metrics = (entry) => `<span><b>${num(entry.pilots)}</b> pilots</span>
    <span class="m-ready"><b>↑${num(entry.readyForNext)}</b> ready</span>
    <span class="m-build"><b>${num(entry.inProduction)}</b>/${num(entry.queued)}</span>
    ${entry.shortage > 0 ? `<span class="m-short"><b>-${num(entry.shortage)}</b></span>` : `<span>OK</span>`}`;
  return `<div class="corp-strip" role="tablist" aria-label="Scope selector">
    ${card(0, "All server", `${corps.length} corporations · every specialization`, metrics(totals), `<span class="corp-emblem">ALL</span>`)}
    ${corps.map((corp) => card(corp.corporationID, corp.corporationName,
      [corp.specialtyLabel, corp.hqName].filter(Boolean).join(" · ") || corp.ticker || "",
      metrics(corp),
      corpLogo(corp.corporationID, 32) || `<span class="corp-emblem">${esc(corp.ticker || "—")}</span>`)).join("")}
  </div>`;
}

function corpMatrixHtml() {
  if (corporationID !== 0) return "";
  const rows = (data.corporations || []).map((corp) => {
    const readyPct = corp.pilots > 0 ? Math.round((corp.readyForNext * 100) / corp.pilots) : 0;
    const top = corp.topBottleneck;
    return `<tr class="clickable" data-select-corp="${corp.corporationID}" tabindex="0">
      <td><div class="corp-name">${corpLogo(corp.corporationID, 32) || `<span class="corp-emblem">${esc(corp.ticker || "—")}</span>`}<div><strong>${esc(corp.corporationName)}</strong><span class="sub">${esc([corp.specialtyLabel, corp.hqName].filter(Boolean).join(" · "))}</span></div></div></td>
      <td>${corp.shipStyle ? `<span class="state working">${esc(corp.shipStyle)}</span>` : `<span class="muted small">Standard doctrines</span>`}</td>
      <td class="num"><strong>${num(corp.pilots)}</strong></td>
      <td class="num" style="color:var(--accent)"><strong>${num(corp.readyForNext)}</strong> <span class="muted small">(${readyPct}%)</span></td>
      <td class="num" style="color:var(--good)"><strong>${num(corp.inProduction)}</strong></td>
      <td class="num"><strong>${num(corp.queued)}</strong></td>
      <td class="num">${corp.shortage > 0 ? `<span class="pill bad" style="padding:1px 7px">-${num(corp.shortage)} (${num(corp.shortageHulls)} hulls)</span>` : `<span class="state good">OK</span>`}</td>
      <td>${top ? `<span class="kill-ship">${shipImg(top.typeID, 32)}<span>${esc(top.name)} (-${num(top.shortage)})</span></span>` : `<span class="muted">—</span>`}</td>
    </tr>`;
  }).join("");
  return `<div class="panel">
    <div class="panel-head"><div><h2>${icon("corporations")}Per-corporation roadmap &amp; supply breakdown (click a row to inspect)</h2>
    <p>Pilots on ladders, skill-ready upgrades, active factory builds, queued hulls and HQ stock deficits across every corporation.</p></div></div>
    <div class="panel-body"><div class="table-wrap"><table>
      <thead><tr><th>Corporation</th><th>Ship style</th><th class="num">On hulls</th><th class="num">Skill-ready</th><th class="num">Building</th><th class="num">Queued</th><th class="num">Shortage</th><th>Top bottleneck</th></tr></thead>
      <tbody>${rows}</tbody></table></div></div>
  </div>`;
}

function unmappedHtml() {
  const totals = data.totals;
  if (!totals.unmappedPilots || !(data.unmappedHulls || []).length) return "";
  const rows = data.unmappedHulls.map((hull) =>
    `<span class="pill" title="Type ${esc(hull.typeID)}">${esc(hull.name)} × ${num(hull.pilots)}</span>`).join(" ");
  return `<div class="panel">
    <div class="panel-head"><div><h2>${icon("info")}Other hulls not on a roadmap lane</h2>
    <p>${num(totals.unmappedPilots)} pilot(s) fly catalog, starter or escape hulls that are not a named node above. They are counted here so the roster reconciles.</p></div></div>
    <div class="panel-body">${rows}</div>
  </div>`;
}

function verdictFor() {
  const totals = data.totals;
  const kind = totals.lockedHulls > 0 || totals.shortage > 0 ? "warn" : "good";
  const title = `${num(totals.readyForNext)} pilots are skill-ready for their next hull; ${num(totals.inProduction)} hulls building, ${num(totals.queued)} queued, and ${num(totals.shortage)} short across ${num(totals.shortageHulls)} hull(s)`;
  const text = totals.lockedHulls > 0
    ? `${num(totals.lockedHulls)} hull(s) sit in the 12-hour doctrine-miss lock after three or more pilots failed to buy them on the market. Click a red hull card and queue corporation production.`
    : "Pilots with the skills, the ISK and a hull in stock promote automatically on their next docked cycle; click any hull card to inspect readiness blockers or queue builds.";
  return verdict(kind, title, text);
}

function paint() {
  if (!data) return;
  const totals = data.totals;
  const corps = data.corporations || [];
  const specs = data.specializations || [];
  if (specFilter !== "all" && !specs.some((spec) => spec.id === specFilter)) specFilter = "all";
  if (ctxRef && typeof ctxRef.setCrumbs === "function") {
    ctxRef.setCrumbs([
      { label: "Ship roadmap", href: "#ship-roadmap" },
      ...(corporationID && data.scope && data.scope.corporationName
        ? [{ label: data.scope.ticker ? `${data.scope.corporationName} [${data.scope.ticker}]` : data.scope.corporationName }] : []),
    ]);
  }
  const corpOptions = [`<option value="0"${corporationID === 0 ? " selected" : ""}>All server (${num(corps.length)} corporations)</option>`,
    ...corps.map((corp) => `<option value="${corp.corporationID}"${corp.corporationID === corporationID ? " selected" : ""}>[${esc(corp.ticker)}] ${esc(corp.corporationName)} (${num(corp.pilots)})</option>`)].join("");
  const head = pageHead("ship", "Ship roadmap",
    corporationID && data.scope && data.scope.corporationName
      ? `${data.scope.corporationName}${data.scope.ticker ? ` [${data.scope.ticker}]` : ""} · ship progression, skill readiness, builds and shortages`
      : "Server-wide and per-corporation ship progression trees, skill-ready pilots, factory builds, queues and hull shortages.",
    `<span class="head-actions"><select class="field minw-260" id="roadmap-corp-select" aria-label="Scope">${corpOptions}</select>${devToggle(prefs().developer)}</span>`);
  const readyPct = totals.pilots > 0 ? Math.round((totals.readyForNext * 100) / totals.pilots) : 0;
  const statsHtml = `<div class="stats">
    ${stat("Pilots on hulls", num(totals.pilots), corporationID ? "This corporation's roster on roadmap hulls" : `Across ${num(corps.length)} corporations · ${num(totals.unmappedPilots)} off-ladder`, "", "users")}
    ${stat("Skill-ready for next", num(totals.readyForNext), `${readyPct}% meet every skill for the next rung`, "violet", "upgrade")}
    ${stat("In production", num(totals.inProduction), "Running or claimed factory jobs", "green", "briefcase")}
    ${stat("In build queue", num(totals.queued), "Build queue plus planned jobs", "amber", "clock")}
    ${stat("Hull shortages", totals.shortage > 0 ? `-${num(totals.shortage)}` : "0", `${num(totals.shortageHulls)} hulls short · ${num(totals.lockedHulls)} doctrine-miss locked`, "red", "alert")}
  </div>`;
  const tabsHtml = `<div class="roadmap-controls">
    <nav class="tabs" aria-label="Specializations">
      <button type="button" data-spec="all" class="${specFilter === "all" ? "active" : ""}">${icon("layers", { size: 15 })}<span>All</span><span class="tab-count">${num(totals.pilots)}</span></button>
      ${specs.map((spec) => `<button type="button" data-spec="${esc(spec.id)}" class="${specFilter === spec.id ? "active" : ""}">${icon(spec.icon || "ship", { size: 15 })}<span>${esc(spec.label)}</span><span class="tab-count">${num((spec.totals || {}).pilots || 0)}</span></button>`).join("")}
    </nav>
    <div class="chips" role="group" aria-label="Node filters">
      <button type="button" class="chip${nodeFilter === "all" ? " on" : ""}" data-filter="all">All hulls</button>
      <button type="button" class="chip${nodeFilter === "ready" ? " on" : ""}" data-filter="ready">↑ Skill-ready &gt; 0</button>
      <button type="button" class="chip${nodeFilter === "industry" ? " on" : ""}" data-filter="industry">Building / Queued</button>
      <button type="button" class="chip${nodeFilter === "shortage" ? " on" : ""}" data-filter="shortage">Shortage only</button>
    </div>
    <input class="field roadmap-search" id="roadmap-search" type="search" placeholder="Filter ship or doctrine…" value="${esc(searchText)}" aria-label="Filter ship or doctrine">
  </div>`;
  const legendHtml = `<div class="roadmap-legend-bar">
    <strong style="color:var(--text-2)">Node legend:</strong>
    <span class="lg-item"><span class="lg-dot" style="background:var(--text)"></span>Flying = pilots currently in hull</span>
    <span class="lg-item"><span class="lg-dot" style="background:var(--accent)"></span>↑ Ready = already trained for the next rung</span>
    <span class="lg-item"><span class="lg-dot" style="background:var(--good)"></span>Build = active factory runs</span>
    <span class="lg-item"><span class="lg-dot" style="background:var(--violet)"></span>Queue = build queue + planned jobs</span>
    <span class="lg-item"><span class="lg-dot" style="background:var(--bad)"></span>Short = HQ stock deficit / 12h market miss</span>
  </div>`;
  const visibleSpecs = specFilter === "all" ? specs : specs.filter((spec) => spec.id === specFilter);
  const html = `${head}${corpStripHtml()}${verdictFor()}${statsHtml}${tabsHtml}${legendHtml}
    ${visibleSpecs.map(specHtml).join("")}${corpMatrixHtml()}${unmappedHtml()}
    ${prefs().developer ? devBlock("Ship roadmap snapshot", data) : ""}`;
  replaceKeepingFocus($("view"), html);
  bindViewEvents();
  bindImageFallback();
  if (selectedKey) renderDrawer();
}

function fittingGroupHtml(label, items, withKind = false) {
  const total = (items || []).reduce((sum, item) => sum + (Number(item.count) || 0), 0);
  const body = (items || []).length
    ? `<div class="chips">${items.map((item) =>
        `<span class="chip" title="Type ${esc(item.typeID)}">${esc(item.name)} ×${num(item.count)}${withKind && item.kind && item.kind !== "drone" ? ` <span class="muted">${esc(item.kind)}</span>` : ""}</span>`).join("")}</div>`
    : `<p class="muted small">None fitted</p>`;
  return `<div class="fit-group"><div class="fit-group-label">${esc(label)} <span class="muted">· ${num(total)}</span></div>${body}</div>`;
}

function fittingHtml(fitting) {
  if (!fitting) return `<p class="muted">No fitting template recorded for this hull.</p>`;
  const groups = [
    fittingGroupHtml("High slots", fitting.high),
    fittingGroupHtml("Mid slots", fitting.med),
    fittingGroupHtml("Low slots", fitting.low),
    fittingGroupHtml("Rigs", fitting.rig),
    fittingGroupHtml("Drones & cargo", fitting.drones, true),
  ];
  if ((fitting.subsystem || []).length) groups.push(fittingGroupHtml("Subsystems", fitting.subsystem));
  if ((fitting.service || []).length) groups.push(fittingGroupHtml("Services", fitting.service));
  const any = [...(fitting.high || []), ...(fitting.med || []), ...(fitting.low || []), ...(fitting.rig || []), ...(fitting.drones || [])].length;
  return any ? groups.join("") : `<p class="muted">No fitting template recorded for this hull.</p>`;
}

function findNode(key) {
  for (const spec of data.specializations || []) {
    const scan = (node, laneTitle) => (node && node.key === key ? { node, spec, laneTitle } : null);
    if (spec.tree) {
      const starter = scan(spec.tree.starter, spec.tree.title);
      if (starter) return starter;
      for (const branch of spec.tree.branches || []) {
        for (const node of branch.rungs || []) {
          const hit = scan(node, branch.label);
          if (hit) return hit;
        }
      }
    }
    for (const lane of spec.lanes || []) {
      for (const node of [...(lane.starters || []), ...lane.rungs, ...lane.fork]) {
        const hit = scan(node, lane.title);
        if (hit) return hit;
      }
    }
  }
  return null;
}

function selectCorp(id) {
  const target = Math.trunc(Number(id) || 0);
  try { setPref("roadmapCorp", target); } catch (_) { /* per-viewer only */ }
  const hash = target > 0 ? `#ship-roadmap/${target}` : "#ship-roadmap";
  if (location.hash === hash) {
    corporationID = target;
    selectedKey = null;
    closeDrawer();
    void draw(true);
  } else {
    location.hash = hash;
  }
}

function closeHullDrawer() {
  selectedKey = null;
  const root = $("drawer-root");
  if (root) root.innerHTML = "";
  document.querySelectorAll(".ship-node.selected").forEach((el) => el.classList.remove("selected"));
}

function renderDrawer() {
  const root = $("drawer-root");
  if (!root || !selectedKey || !data) return;
  const found = findNode(selectedKey);
  if (!found) { root.innerHTML = ""; return; }
  const { node, spec, laneTitle } = found;
  const readiness = node.readiness || { upgradingNow: 0, waitingIsk: 0, waitingHull: 0, training: 0 };
  const stillTraining = node.apex ? null : readiness.training;
  closeDrawer();
  const corpOptions = corporationID === 0
    ? (data.corporations || []).filter((corp) => corp.pilots > 0)
    : (data.corporations || []).filter((corp) => corp.corporationID === corporationID);
  let defaultCorp = corporationID;
  if (!defaultCorp && corpOptions.length) {
    const withShortage = node.byCorporation.filter((row) => row.shortage > 0)
      .sort((a, b) => b.shortage - a.shortage)[0];
    const busiest = node.byCorporation.slice().sort((a, b) => b.pilots - a.pilots)[0];
    defaultCorp = (withShortage && withShortage.corporationID)
      || (busiest && busiest.corporationID) || corpOptions[0].corporationID;
  }
  const corpSelect = corporationID === 0
    ? `<select class="field" id="roadmap-queue-corp" aria-label="Corporation">${corpOptions.map((corp) =>
        `<option value="${corp.corporationID}"${corp.corporationID === defaultCorp ? " selected" : ""}>[${esc(corp.ticker)}] ${esc(corp.corporationName)}</option>`).join("")}</select>`
    : "";
  const corpRows = node.byCorporation.map((row) => `<tr>
    <td><strong>[${esc(row.ticker)}]</strong> ${esc(row.corporationName)}</td>
    <td class="num">${num(row.pilots)}</td>
    <td class="num" style="color:var(--accent)">${node.apex ? "—" : num(row.readyForNext)}</td>
    <td class="num" style="color:var(--good)">${num(row.inProduction)}</td>
    <td class="num">${num(row.queued)}</td>
    <td class="num">${row.shortage > 0 ? `<span style="color:var(--bad-text);font-weight:600">-${num(row.shortage)}</span>` : `<span class="muted">${num(row.stock)}</span>`}</td>
  </tr>`).join("");
  root.innerHTML = `<div class="drawer-backdrop" data-roadmap-close></div>
    <aside class="drawer" role="dialog" tabindex="-1" aria-label="${esc(node.name)} details">
      <div class="drawer-head">
        <strong>${esc(spec.label)} · ${esc(laneTitle)}</strong>
        <button type="button" class="close" data-roadmap-close aria-label="Close">${icon("close", { size: 18 })}</button>
      </div>
      <div class="drawer-ship-hero">
        <span class="sn-icon-wrap" style="width:72px;height:72px;flex-basis:72px">${shipImg(node.typeID, 128).replace("<img ", '<img class="ship-big-icon" ')}${techBadge(node.tech)}</span>
        <div>
          <h2>${esc(node.name)}</h2>
          <div class="handle">${esc(node.classLabel || "")} · TypeID <span class="mono">${esc(node.typeID)}</span></div>
          <div class="profile-line mt-6">
            ${node.minBalance > 0 ? `<span>Min wallet: <strong>${esc(isk(node.minBalance))}</strong></span>` : ""}
            ${node.nextHullLabel ? `<span>Next: <strong style="color:var(--accent)">${esc(node.nextHullLabel)}</strong></span>` : `<span><strong style="color:var(--violet)">★ Top of line</strong></span>`}
          </div>
          ${node.gate ? `<div class="gate-banner${node.gateBlocked ? " blocked" : ""} mt-6" title="Capital gate">${esc(node.gate)}${node.gateBlocked ? " · blocked for this corporation" : ""}</div>` : ""}
          ${node.sharedHull ? `<p class="muted small mt-6">This hull appears on more than one lane; its pilots are counted once, on the lane matching their specialty.</p>` : ""}
        </div>
      </div>
      <section>
        <h3>${icon("cpu", { size: 15 })}Fitting template · T1 standard</h3>
        ${fittingHtml(node.fitting)}
      </section>
      <section>
        <h3>${icon("users", { size: 15 })}Pilot &amp; next-rung skill readiness</h3>
        <div class="drawer-kpi-grid">
          <div class="drawer-kpi"><small>Flying this hull</small><b>${num(node.pilots)}</b></div>
          <div class="drawer-kpi"><small>Skill-ready → Next</small><b style="color:var(--accent)">${node.apex ? "—" : num(node.readyForNext)}</b></div>
          <div class="drawer-kpi"><small>Still training</small><b>${stillTraining === null ? "—" : num(stillTraining)}</b></div>
        </div>
        ${!node.apex ? `<div class="detail-grid mt-10">
          <div class="detail-row"><span>Upgrading right now</span><strong style="color:var(--good)">${num(readiness.upgradingNow)} pilots</strong></div>
          <div class="detail-row"><span>Ready, saving the ISK reserve</span><strong>${num(readiness.waitingIsk)} pilots</strong></div>
          <div class="detail-row"><span>Ready, waiting on a hull</span><strong style="color:${readiness.waitingHull ? "var(--bad-text)" : "var(--muted)"}">${num(readiness.waitingHull)} pilots</strong></div>
        </div>` : `<p class="muted mt-6">Top hull of this line: no next rung to train for.</p>`}
      </section>
      <section>
        <h3>${icon("briefcase", { size: 15 })}Production, queue &amp; shortage</h3>
        <div class="drawer-kpi-grid">
          <div class="drawer-kpi"><small>In production</small><b style="color:var(--good)">${num(node.inProduction)}</b></div>
          <div class="drawer-kpi"><small>In build queue</small><b style="color:var(--violet)">${num(node.queued)}</b></div>
          <div class="drawer-kpi"><small>${node.shortage > 0 ? "Shortage" : "HQ stock"}</small><b style="color:${node.shortage > 0 ? "var(--bad-text)" : "var(--text)"}">${node.shortage > 0 ? `-${num(node.shortage)}` : num(node.stock)}</b></div>
        </div>
        ${node.doctrineMiss && node.doctrineMiss.locked ? `<div class="notice error mt-10">${icon("alert", { size: 18 })}<div><strong>12h doctrine-miss lock:</strong> ${num(node.doctrineMiss.count)} pilots failed to buy ${esc(node.name)} on the market. Queue corporation production below or wait for a stock haul.</div></div>` : ""}
        <form class="subform" id="roadmap-queue-form">
          ${corpSelect}
          <input class="field w-60" type="number" name="quantity" min="1" max="1000" value="3" aria-label="Quantity">
          <button class="btn primary" type="submit">${icon("plus", { size: 15 })}<span>Queue in Industry</span></button>
        </form>
        <p class="muted small mt-6">Adds this hull to the corporation's industry build queue; builders start at the next plan.</p>
      </section>
      <section>
        <h3>${icon("corporations", { size: 15 })}Per-corporation breakdown</h3>
        <div class="table-wrap"><table>
          <thead><tr><th>Corp</th><th class="num">Fly</th><th class="num">Ready</th><th class="num">Build</th><th class="num">Queue</th><th class="num">Short/Stk</th></tr></thead>
          <tbody>${corpRows || `<tr><td colspan="6" class="empty">No corporation has this hull in play</td></tr>`}</tbody>
        </table></div>
      </section>
    </aside>`;
  const form = root.querySelector("#roadmap-queue-form");
  if (form) {
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const fd = new FormData(form);
      const quantity = Math.min(1000, Math.max(1, Math.trunc(Number(fd.get("quantity")) || 3)));
      const select = corporationID === 0 ? root.querySelector("#roadmap-queue-corp") : null;
      const targetCorp = corporationID > 0 ? corporationID : Number(select && select.value) || defaultCorp;
      if (!targetCorp) return toast("Pick a corporation first.", "bad");
      const button = form.querySelector("button[type=submit]");
      if (button) button.disabled = true;
      try {
        const result = await corpCommand(targetCorp, "industry-queue-add", { item: String(node.typeID), quantity });
        toast(result.message, result.success === false ? "bad" : "good");
        await draw(true);
      } catch (error) {
        toast(error.message, "bad");
        if (button) button.disabled = false;
      }
    });
  }
}

function bindImageFallback() {
  if (imageFallbackBound) return;
  imageFallbackBound = true;
  const handler = (event) => {
    const img = event.target;
    if (!img || img.tagName !== "IMG" || !img.hasAttribute("data-ship-img")) return;
    const span = document.createElement("span");
    span.className = "ph";
    span.textContent = "HULL";
    span.style.width = "100%";
    span.style.height = "100%";
    span.style.fontSize = "10px";
    img.replaceWith(span);
  };
  $("view").addEventListener("error", handler, true);
  const drawerRoot = $("drawer-root");
  if (drawerRoot) drawerRoot.addEventListener("error", handler, true);
}

function bindViewEvents() {
  if (viewEventsBound) return;
  viewEventsBound = true;
  const view = $("view");
  view.addEventListener("click", (event) => {
    if (event.target.closest("[data-roadmap-close]")) return;
    const corpEl = event.target.closest("[data-select-corp]");
    if (corpEl) { selectCorp(corpEl.dataset.selectCorp); return; }
    const specEl = event.target.closest("[data-spec]");
    if (specEl) {
      specFilter = specEl.dataset.spec;
      try { setPref("roadmapSpec", specFilter); } catch (_) { /* per-viewer only */ }
      paint();
      return;
    }
    const filterEl = event.target.closest("[data-filter]");
    if (filterEl) { nodeFilter = filterEl.dataset.filter; paint(); return; }
    const nodeEl = event.target.closest("[data-ship-key]");
    if (nodeEl) {
      selectedKey = nodeEl.dataset.shipKey;
      paint();
      const drawer = $("drawer-root").querySelector(".drawer");
      if (drawer) drawer.focus({ preventScroll: true });
    }
  });
  view.addEventListener("change", (event) => {
    if (event.target.id === "roadmap-corp-select") selectCorp(event.target.value);
  });
  view.addEventListener("input", (event) => {
    if (event.target.id !== "roadmap-search") return;
    searchText = event.target.value.trim();
    paint();
  });
  view.addEventListener("keydown", (event) => {
    const row = event.target.closest && event.target.closest("[data-select-corp]");
    if (row && (event.key === "Enter" || event.key === " ")) {
      event.preventDefault();
      selectCorp(row.dataset.selectCorp);
    }
  });
  const root = $("drawer-root");
  if (root) root.addEventListener("click", (event) => {
    if (event.target.closest("[data-roadmap-close]")) closeHullDrawer();
  });
  if (!escapeBound) {
    escapeBound = true;
    document.addEventListener("keydown", (event) => {
      if (event.key !== "Escape" || !selectedKey) return;
      const dialog = $("dialog");
      if (dialog && dialog.open) return;
      if (document.querySelector(".palette")) return;
      closeHullDrawer();
      paint();
    });
  }
}

const drawNow = coalesce(async () => {
  const path = corporationID > 0 ? `/api/ship-roadmap?corporationID=${corporationID}` : "/api/ship-roadmap";
  data = await getJSON(path);
  paint();
});

async function draw(force = false) {
  void force;
  return drawNow();
}

export async function render(ctx) {
  ctxRef = ctx;
  const param = String(ctx.param || "");
  if (param !== lastParam) {
    selectedKey = null;
    lastParam = param;
    closeDrawer();
  }
  if (specFilter === null) {
    const saved = String(prefs().roadmapSpec || "all");
    specFilter = saved || "all";
  }
  const paramCorp = Math.trunc(Number(param) || 0);
  corporationID = paramCorp || Math.trunc(Number(prefs().roadmapCorp) || 0) || 0;
  ctx.setCrumbs([{ label: "Ship roadmap" }]);
  await draw(ctx.fresh);
}
