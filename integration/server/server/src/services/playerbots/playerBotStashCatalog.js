"use strict";

const fs = require("node:fs");
const path = require("node:path");

const DEFAULT_PACK_DIR = "/opt/evejs-stash-pack";
let cached = null;

function getPackDir() {
  return String(process.env.EVEJS_STASH_PACK_DIR || DEFAULT_PACK_DIR).trim() || DEFAULT_PACK_DIR;
}

function getCatalogPath() {
  return path.join(getPackDir(), "catalog.json");
}

function loadCatalog() {
  const catalogPath = getCatalogPath();
  let stat;
  try {
    stat = fs.statSync(catalogPath);
  } catch {
    cached = null;
    return { performers: [], byName: new Map() };
  }

  if (cached && cached.path === catalogPath && cached.mtimeMs === stat.mtimeMs) {
    return cached.data;
  }

  const parsed = JSON.parse(fs.readFileSync(catalogPath, "utf8"));
  const performers = Array.isArray(parsed && parsed.performers) ? parsed.performers : [];
  const byName = new Map();
  for (const entry of performers) {
    const key = String(entry && entry.eveName || "").trim().toLowerCase();
    if (key && !byName.has(key)) {
      byName.set(key, entry);
    }
  }
  const data = { performers, byName };
  cached = { path: catalogPath, mtimeMs: stat.mtimeMs, data };
  return data;
}

function isStrictModeEnabled() {
  if (String(process.env.EVEJS_PLAYER_BOTS_STASH_STRICT ?? "1").trim() === "0") {
    return false;
  }
  return loadCatalog().performers.length > 0;
}

function getCatalogCount() {
  return loadCatalog().performers.length;
}

function pickUnusedPerformer(existingNames = [], isValid = () => true) {
  const used = new Set(
    (existingNames || [])
      .map((name) => String(name || "").trim().toLowerCase())
      .filter(Boolean),
  );
  const { performers } = loadCatalog();
  for (const entry of performers) {
    const candidate = String(entry && entry.eveName || "").trim();
    if (!candidate) continue;
    if (used.has(candidate.toLowerCase())) continue;
    if (!isValid(candidate)) continue;
    return entry;
  }
  return null;
}

function findPerformerByName(characterName) {
  const key = String(characterName || "").trim().toLowerCase();
  if (!key) return null;
  return loadCatalog().byName.get(key) || null;
}

function getPortraitSources(characterName) {
  const entry = findPerformerByName(characterName);
  if (!entry) return null;
  const packDir = getPackDir();
  const rel512 = String(entry.file512 || `portraits/${entry.stashId}_512.jpg`);
  const rel256 = String(entry.file256 || `portraits256/${entry.stashId}_256.jpg`);
  const path512 = path.join(packDir, rel512);
  const path256 = path.join(packDir, rel256);
  return {
    entry,
    path512: fs.existsSync(path512) ? path512 : null,
    path256: fs.existsSync(path256) ? path256 : null,
  };
}

module.exports = {
  findPerformerByName,
  getCatalogCount,
  getPackDir,
  getPortraitSources,
  isStrictModeEnabled,
  pickUnusedPerformer,
};
