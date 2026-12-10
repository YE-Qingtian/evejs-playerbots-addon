#!/usr/bin/env python3
"""Idempotent Jita 4-4 custom seeding overlay for Phase 4 Milestone 4A.

Writes/overwrites Jita 4-4 (station_id=60003760, solar_system_id=30000142,
constellation_id=20000020, region_id=10000002) seed_stock for:
  1. Large / Small Skill Injectors (40520 / 45635):
     0.1x EU reference price, infinite quantity (2147483647), NO seed_buy_orders.
  2. PI P0-P4 (Category 42/43 published market items):
     1x EU reference price, infinite quantity (2147483647), anti-arbitrage bid cap.
  3. T2 manufacturing materials (T2 components / R.A.M. / composites / moon /
     intermediate / biochemical / polymer / molecular-forged materials; strictly
     excluding T2 finished products, minerals, ice products, and fuel blocks):
     1x EU reference price, infinite quantity (2147483647), anti-arbitrage bid cap.

Also refreshes system_seed_summaries and region_summaries for all modified types
so evejs-market serves updated prices and quantities immediately upon restart.
"""

from __future__ import annotations

import bz2
import csv
from datetime import datetime, timezone
import hashlib
import json
import math
from pathlib import Path
import sqlite3

JITA_STATION_ID = 60003760
JITA_SYSTEM_ID = 30000142
JITA_CONSTELLATION_ID = 20000020
JITA_REGION_ID = 10000002
INFINITE_QUANTITY = 2147483647
INJECTOR_MULTIPLIER = 0.1
BID_CAP_RATIO = 0.90

INJECTOR_REFERENCE_PRICES = {
    40520: 719_100_000.0,  # Large Skill Injector (TQ Jita 4-4 reference)
    45635: 143_700_000.0,  # Small Skill Injector (TQ Jita 4-4 reference)
}

PI_CATEGORY_IDS = (42, 43)

# Strictly materials / components used in T2 manufacturing; never ships/modules/drones/charges.
T2_MATERIAL_CATEGORY_GROUPS = {
    4: frozenset({
        427,   # Moon Materials
        428,   # Intermediate Materials
        429,   # Composite
        712,   # Biochemical Material
        974,   # Hybrid Polymers
        4096,  # Molecular-Forged Materials
    }),
    17: frozenset({
        332,   # Tool (R.A.M.)
        333,   # Datacores
        334,   # Construction Components
        528,   # Artifacts and Prototypes
        530,   # Materials and Compounds
        536,   # Structure Components
        873,   # Capital Construction Components
        913,   # Advanced Capital Construction Components
        964,   # Hybrid Tech Components
    }),
}

T2_EXTRA_MATERIAL_TYPE_IDS = frozenset({
    3685,  # Hydrogen Batteries (Cat 17, Group 280)
    3687,  # Electronic Parts (Cat 17, Group 280)
})

MANIFEST_APPLIED_AT_KEY = "playerbots_jita_custom_seed_applied_at"
MANIFEST_SUMMARY_KEY = "playerbots_jita_custom_seed_summary"
VILLAGER_MINERAL_IDS = frozenset({34, 35, 36, 37, 38, 39, 40, 11399})
VILLAGER_T1_AMMO_GROUPS = frozenset({
    83, 85, 86, 87, 88, 89, 90, 384, 385, 386, 387, 394, 395, 396, 476, 772, 1019,
    1769, 1771, 1772, 1773, 1774, 1987, 4062, 4808, 4905,
})
VILLAGER_RECEIPT_KEY = "villager_jita_06"

# Faction / storyline / deadspace / officer buyback (the Jita money-printer
# counter): infinite seed buy orders at the v2 Jita sell price, matched by
# infinite seed stock at buyback * 1.01. Modules and charges only; ships are
# a later phase. Types with no v2 Jita ask are listed as missing, never priced.
BUYBACK_META_GROUPS = {3: "storyline", 4: "faction", 5: "deadspace", 6: "officer"}
BUYBACK_CATEGORY_IDS = (7, 8)
BUYBACK_RELIST_MULTIPLIER = 1.01
BUYBACK_RECEIPT_KEY = "villager_jita_buyback_01"
BUYBACK_DYNAMIC_KEY = "villager_jita_buyback_dynamic_at"


def round_isk(value: float) -> float:
    return round(float(value), 2)


def load_price_manifest(manifest_path: Path | None) -> dict[int, float]:
    if manifest_path is None or not manifest_path.exists():
        return {}
    raw = json.loads(manifest_path.read_text(encoding="utf-8"))
    prices = raw.get("prices", {}) if isinstance(raw, dict) else {}
    result: dict[int, float] = {}
    for key, entry in prices.items():
        try:
            type_id = int(key)
            price = float(entry["price"] if isinstance(entry, dict) else entry)
        except (KeyError, TypeError, ValueError):
            continue
        if type_id > 0 and price > 0:
            result[type_id] = price
    return result


def load_injector_prices_from_snapshot(snapshot_path: Path | None) -> dict[int, float]:
    if snapshot_path is None or not snapshot_path.exists():
        return {}
    best: dict[int, float] = {}
    wanted = {str(tid): tid for tid in INJECTOR_REFERENCE_PRICES}
    with bz2.open(snapshot_path, "rt", encoding="utf-8", newline="") as stream:
        for row in csv.DictReader(stream):
            tid_str = row.get("type_id")
            if tid_str not in wanted:
                continue
            if row.get("location_id") != str(JITA_STATION_ID):
                continue
            if str(row.get("is_buy_order", "")).lower() != "false":
                continue
            try:
                price = float(row["price"])
            except (KeyError, TypeError, ValueError):
                continue
            if price <= 0:
                continue
            tid = wanted[tid_str]
            if tid not in best or price < best[tid]:
                best[tid] = price
    return best


def auto_discover_price_manifest(market_db: Path) -> Path | None:
    candidates = [
        Path("/app/tools/market-seederv3/data/price-manifest.json"),
        market_db.parent / "price-manifest.json",
        Path(__file__).resolve().parents[2] / "tools" / "market-seederv3" / "data" / "price-manifest.json",
    ]
    for candidate in candidates:
        if candidate.is_file():
            return candidate
    return None


def resolve_reference_price(
    type_id: int,
    base_price: float | None,
    manifest_prices: dict[int, float],
    existing_jita_bids: dict[int, float],
    existing_jita_asks: dict[int, float],
    allow_base_price: bool = False,
) -> float | None:
    if type_id in manifest_prices and manifest_prices[type_id] > 0:
        return manifest_prices[type_id]
    if type_id in existing_jita_bids and existing_jita_bids[type_id] > 0:
        return existing_jita_bids[type_id]
    if type_id in existing_jita_asks and existing_jita_asks[type_id] > 0:
        return existing_jita_asks[type_id] / 3.0
    if allow_base_price and base_price is not None and base_price > 0:
        return float(base_price)
    return None


def is_t2_material(type_id: int, category_id: int, group_id: int) -> bool:
    if type_id in T2_EXTRA_MATERIAL_TYPE_IDS:
        return True
    allowed_groups = T2_MATERIAL_CATEGORY_GROUPS.get(category_id)
    return allowed_groups is not None and group_id in allowed_groups


def refresh_summary_row(
    db: sqlite3.Connection,
    summary_table: str,
    scope_col: str,
    scope_id: int,
    type_id: int,
    updated_at: str,
) -> None:
    ask_agg = db.execute(
        f"""SELECT MIN(price), SUM(quantity)
            FROM seed_stock
            WHERE {scope_col} = ? AND type_id = ? AND quantity > 0""",
        (scope_id, type_id),
    ).fetchone()
    best_ask_price = ask_agg[0] if ask_agg else None
    total_ask_qty = int(ask_agg[1] or 0) if ask_agg and ask_agg[1] is not None else 0
    best_ask_station = None
    if best_ask_price is not None and total_ask_qty > 0:
        row = db.execute(
            f"""SELECT MIN(station_id)
                FROM seed_stock
                WHERE {scope_col} = ? AND type_id = ? AND price = ? AND quantity > 0""",
            (scope_id, type_id, best_ask_price),
        ).fetchone()
        best_ask_station = row[0] if row else None
    else:
        best_ask_price = None
        total_ask_qty = 0

    bid_agg = db.execute(
        f"""SELECT MAX(price), SUM(quantity)
            FROM seed_buy_orders
            WHERE {scope_col} = ? AND type_id = ? AND quantity > 0""",
        (scope_id, type_id),
    ).fetchone()
    best_bid_price = bid_agg[0] if bid_agg else None
    total_bid_qty = int(bid_agg[1] or 0) if bid_agg and bid_agg[1] is not None else 0
    best_bid_station = None
    if best_bid_price is not None and total_bid_qty > 0:
        row = db.execute(
            f"""SELECT MIN(station_id)
                FROM seed_buy_orders
                WHERE {scope_col} = ? AND type_id = ? AND price = ? AND quantity > 0""",
            (scope_id, type_id, best_bid_price),
        ).fetchone()
        best_bid_station = row[0] if row else None
    else:
        best_bid_price = None
        total_bid_qty = 0

    if best_ask_price is None and best_bid_price is None:
        db.execute(
            f"DELETE FROM {summary_table} WHERE {scope_col} = ? AND type_id = ?",
            (scope_id, type_id),
        )
        return

    db.execute(
        f"""INSERT INTO {summary_table}
            ({scope_col}, type_id, best_ask_price, total_ask_quantity, best_ask_station_id,
             best_bid_price, total_bid_quantity, best_bid_station_id, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT({scope_col}, type_id) DO UPDATE SET
              best_ask_price = excluded.best_ask_price,
              total_ask_quantity = excluded.total_ask_quantity,
              best_ask_station_id = excluded.best_ask_station_id,
              best_bid_price = excluded.best_bid_price,
              total_bid_quantity = excluded.total_bid_quantity,
              best_bid_station_id = excluded.best_bid_station_id,
              updated_at = excluded.updated_at""",
        (
            scope_id,
            type_id,
            best_ask_price,
            total_ask_qty,
            best_ask_station,
            best_bid_price,
            total_bid_qty,
            best_bid_station,
            updated_at,
        ),
    )


def apply_custom_seed(
    market_db: Path,
    price_manifest: Path | None = None,
    tq_snapshot: Path | None = None,
    apply: bool = False,
) -> dict:
    if price_manifest is None:
        price_manifest = auto_discover_price_manifest(market_db)
    manifest_prices = load_price_manifest(price_manifest)
    snapshot_injectors = load_injector_prices_from_snapshot(tq_snapshot)

    mode = "rw" if apply else "ro"
    uri = market_db.resolve().as_uri() + f"?mode={mode}"
    with sqlite3.connect(uri, uri=True, timeout=30) as db:
        existing_jita_bids = {
            int(tid): float(price)
            for tid, price in db.execute(
                "SELECT type_id, price FROM seed_buy_orders WHERE station_id = ?",
                (JITA_STATION_ID,),
            )
            if price is not None and float(price) > 0
        }
        existing_jita_asks = {
            int(tid): float(price)
            for tid, price in db.execute(
                "SELECT type_id, price FROM seed_stock WHERE station_id = ?",
                (JITA_STATION_ID,),
            )
            if price is not None and float(price) > 0
        }

        plan: dict[int, tuple[str, float]] = {}

        # 1. Skill injectors (0.1x EU reference price)
        for tid, default_ref in INJECTOR_REFERENCE_PRICES.items():
            ref = snapshot_injectors.get(tid, manifest_prices.get(tid, default_ref))
            plan[tid] = ("injector", max(0.01, round_isk(ref * INJECTOR_MULTIPLIER)))

        # 2. PI P0-P4 & 3. T2 manufacturing materials
        rows = db.execute(
            "SELECT type_id, group_id, category_id, base_price FROM market_types WHERE published = 1"
        ).fetchall()
        for tid_raw, gid_raw, cid_raw, base_price in rows:
            tid = int(tid_raw)
            gid = int(gid_raw)
            cid = int(cid_raw)
            if tid in plan:
                continue
            if cid in PI_CATEGORY_IDS:
                ref = resolve_reference_price(
                    tid,
                    base_price,
                    manifest_prices,
                    existing_jita_bids,
                    existing_jita_asks,
                    allow_base_price=True,
                )
                if ref is not None and ref > 0:
                    plan[tid] = ("pi", max(0.01, round_isk(ref)))
            elif is_t2_material(tid, cid, gid):
                ref = resolve_reference_price(
                    tid,
                    base_price,
                    manifest_prices,
                    existing_jita_bids,
                    existing_jita_asks,
                    allow_base_price=False,
                )
                if ref is not None and ref > 0:
                    plan[tid] = ("t2_material", max(0.01, round_isk(ref)))

        counts = {
            "injector": sum(1 for bucket, _ in plan.values() if bucket == "injector"),
            "pi": sum(1 for bucket, _ in plan.values() if bucket == "pi"),
            "t2_material": sum(1 for bucket, _ in plan.values() if bucket == "t2_material"),
            "total": len(plan),
        }

        result = {
            "applied": apply,
            "market_db": str(market_db),
            "price_manifest": str(price_manifest) if price_manifest else None,
            "tq_snapshot": str(tq_snapshot) if tq_snapshot else None,
            "counts": counts,
            "injectors": {str(tid): plan[tid][1] for tid in sorted(INJECTOR_REFERENCE_PRICES) if tid in plan},
            "injector_buy_orders_deleted": 0,
            "inverted_buy_orders_capped": 0,
            "inverted_buy_orders_deleted": 0,
            "remaining_inverted_pairs": 0,
        }

        if not apply:
            return result

        updated_at = datetime.now(timezone.utc).isoformat()
        touched_system_types: set[tuple[int, int]] = set()
        touched_region_types: set[tuple[int, int]] = set()

        db.execute("BEGIN IMMEDIATE")
        try:
            for tid, (bucket, price) in sorted(plan.items()):
                db.execute(
                    """INSERT INTO seed_stock
                       (station_id, solar_system_id, constellation_id, region_id, type_id,
                        price, quantity, initial_quantity, price_version, updated_at)
                       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
                       ON CONFLICT(station_id, type_id) DO UPDATE SET
                         price = excluded.price,
                         quantity = excluded.quantity,
                         initial_quantity = excluded.initial_quantity,
                         updated_at = excluded.updated_at,
                         price_version = seed_stock.price_version + (seed_stock.price <> excluded.price)""",
                    (
                        JITA_STATION_ID,
                        JITA_SYSTEM_ID,
                        JITA_CONSTELLATION_ID,
                        JITA_REGION_ID,
                        tid,
                        price,
                        INFINITE_QUANTITY,
                        INFINITE_QUANTITY,
                        updated_at,
                    ),
                )
                touched_system_types.add((JITA_SYSTEM_ID, tid))
                touched_region_types.add((JITA_REGION_ID, tid))

                if bucket == "injector":
                    bid_rows = db.execute(
                        "SELECT solar_system_id, region_id FROM seed_buy_orders WHERE type_id = ?",
                        (tid,),
                    ).fetchall()
                    for sys_id, reg_id in bid_rows:
                        touched_system_types.add((int(sys_id), tid))
                        touched_region_types.add((int(reg_id), tid))
                    cur = db.execute("DELETE FROM seed_buy_orders WHERE type_id = ?", (tid,))
                    result["injector_buy_orders_deleted"] += cur.rowcount
                else:
                    inverted = db.execute(
                        """SELECT station_id, solar_system_id, region_id, price
                           FROM seed_buy_orders
                           WHERE type_id = ? AND price >= ?""",
                        (tid, price),
                    ).fetchall()
                    capped_price = round_isk(price * BID_CAP_RATIO)
                    for st_id, sys_id, reg_id, _old_price in inverted:
                        touched_system_types.add((int(sys_id), tid))
                        touched_region_types.add((int(reg_id), tid))
                        if capped_price < 0.01 or capped_price >= price:
                            db.execute(
                                "DELETE FROM seed_buy_orders WHERE station_id = ? AND type_id = ?",
                                (int(st_id), tid),
                            )
                            result["inverted_buy_orders_deleted"] += 1
                        else:
                            db.execute(
                                """UPDATE seed_buy_orders
                                   SET price = ?,
                                       updated_at = ?,
                                       price_version = price_version + 1
                                   WHERE station_id = ? AND type_id = ?""",
                                (capped_price, updated_at, int(st_id), tid),
                            )
                            result["inverted_buy_orders_capped"] += 1

            # Verify zero inverted buy >= sell pairs remain for our seeded types
            placeholders = ",".join("?" for _ in plan)
            if placeholders:
                remaining = db.execute(
                    f"""SELECT COUNT(*)
                        FROM seed_stock s
                        JOIN seed_buy_orders b ON s.type_id = b.type_id
                        WHERE s.station_id = ? AND s.type_id IN ({placeholders}) AND b.price >= s.price""",
                    (JITA_STATION_ID, *sorted(plan.keys())),
                ).fetchone()[0]
                result["remaining_inverted_pairs"] = int(remaining)
                if remaining != 0:
                    raise RuntimeError(f"Expected 0 inverted pairs after capping, found {remaining}")

            # Refresh summary tables if present in schema
            existing_tables = {
                row[0]
                for row in db.execute("SELECT name FROM sqlite_master WHERE type = 'table'")
            }
            if "system_seed_summaries" in existing_tables:
                for sys_id, tid in sorted(touched_system_types):
                    refresh_summary_row(db, "system_seed_summaries", "solar_system_id", sys_id, tid, updated_at)
            if "region_summaries" in existing_tables:
                for reg_id, tid in sorted(touched_region_types):
                    refresh_summary_row(db, "region_summaries", "region_id", reg_id, tid, updated_at)

            if "manifest" in existing_tables:
                db.execute(
                    "INSERT OR REPLACE INTO manifest(key, value) VALUES (?, ?)",
                    (MANIFEST_APPLIED_AT_KEY, updated_at),
                )
                db.execute(
                    "INSERT OR REPLACE INTO manifest(key, value) VALUES (?, ?)",
                    (MANIFEST_SUMMARY_KEY, json.dumps(counts, sort_keys=True)),
                )

            db.commit()
        except Exception:
            db.rollback()
            raise

    return result


def plan_villager_stock(market_db: Path, static_data: Path, tq_snapshot: Path, quantities: dict[str, int]) -> dict:
    blueprints = json.loads((static_data / "industryBlueprints/data.json").read_text(encoding="utf-8"))
    types = json.loads((static_data / "itemTypes/data.json").read_text(encoding="utf-8"))
    meta = {item["typeID"]: item.get("metaGroupID") for item in types["types"]}
    originals = set()
    recipes = {}
    for blueprint in blueprints["blueprintDefinitions"]:
        activities = blueprint["activities"]
        if "manufacturing" in activities and "copying" in activities:
            originals.add(blueprint["blueprintTypeID"])
        for action in ("manufacturing", "reaction"):
            activity = activities.get(action)
            if not activity:
                continue
            materials = {row["typeID"] for row in activity.get("materials", [])}
            for product in activity.get("products", []):
                recipes.setdefault(product["typeID"], set()).update(materials)

    pending = {material for product, inputs in recipes.items() if meta.get(product) == 2 for material in inputs}
    components = set(pending)
    while pending:
        material = pending.pop()
        if meta.get(material) == 2:
            continue
        inputs = recipes.get(material, set()) - components
        components.update(inputs)
        pending.update(inputs)

    snapshot_prices = {}
    snapshot_timestamp = None
    with bz2.open(tq_snapshot, "rt", encoding="utf-8", newline="") as stream:
        for row in csv.DictReader(stream):
            snapshot_timestamp = snapshot_timestamp or row["http_last_modified"]
            if row["location_id"] != str(JITA_STATION_ID) or row["is_buy_order"].lower() != "false":
                continue
            type_id = int(row["type_id"])
            price = float(row["price"])
            if math.isfinite(price) and price > 0 and int(row["volume_remain"]) > 0:
                snapshot_prices[type_id] = min(price, snapshot_prices.get(type_id, price))

    candidates = []
    with sqlite3.connect(market_db.resolve().as_uri() + "?mode=ro", uri=True) as db:
        for type_id, group, category, name, base in db.execute(
            """SELECT type_id, group_id, category_id, name, base_price FROM market_types
               WHERE published = 1 AND market_group_id > 0 ORDER BY type_id"""
        ):
            if type_id in INJECTOR_REFERENCE_PRICES:
                bucket, multiplier = "injector", 0.1
            elif category == 9 and type_id in originals:
                bucket, multiplier = "blueprint", 0.1
            elif category == 43:
                bucket, multiplier = "pi", 1.0
            elif type_id in VILLAGER_MINERAL_IDS:
                bucket, multiplier = "mineral", 1.0
            elif category == 8 and group in VILLAGER_T1_AMMO_GROUPS and meta.get(type_id) in (None, 1):
                bucket, multiplier = "ammo", 1.0
            elif category == 18 and meta.get(type_id) == 1:
                bucket, multiplier = "drone", 1.0
            elif type_id in components and is_t2_material(type_id, category, group):
                bucket, multiplier = "t2_material", 1.0
            else:
                continue
            reference = base if bucket == "blueprint" else snapshot_prices.get(type_id)
            if reference is not None and (not math.isfinite(reference) or reference <= 0):
                reference = None
            candidates.append({
                "typeID": type_id, "name": name, "category": bucket,
                "priceSource": "SDE basePrice" if bucket == "blueprint" else "v2 snapshot Jita 4-4 lowest ask",
                "referencePrice": reference, "multiplier": multiplier,
                "price": max(0.01, round_isk(reference * multiplier)) if reference is not None else None,
                "initialQuantity": quantities.get(bucket), "unlimited": bucket not in quantities,
            })
    return {
        "snapshotTimestamp": snapshot_timestamp,
        "stationID": JITA_STATION_ID,
        "lines": candidates,
        "missingPrices": [line["typeID"] for line in candidates if line["price"] is None],
    }


def apply_villager_stock(market_db: Path, plan: dict) -> dict:
    if plan["stationID"] != JITA_STATION_ID:
        raise ValueError("The Villager plan must use Jita 4-4")
    priced = [line for line in plan["lines"] if line["price"] is not None]
    if not priced or len({line["typeID"] for line in priced}) != len(priced):
        raise ValueError("The Villager plan has no priced rows or contains duplicate types")
    for line in priced:
        price = line["price"]
        units = line["initialQuantity"]
        if not math.isfinite(price) or price <= 0 or (
            not line["unlimited"] and (not isinstance(units, int) or not 0 < units < INFINITE_QUANTITY)
        ):
            raise ValueError(f"Unusable price or quantity for type {line['typeID']}")

    encoded = json.dumps(plan, sort_keys=True, separators=(",", ":"), ensure_ascii=True)
    fingerprint = hashlib.sha256(encoded.encode()).hexdigest()

    def digest(rows):
        result = hashlib.sha256()
        for row in rows:
            result.update(json.dumps(row, separators=(",", ":"), ensure_ascii=True).encode())
            result.update(b"\n")
        return result.hexdigest()

    uri = market_db.resolve().as_uri() + "?mode=rw"
    with sqlite3.connect(uri, uri=True, timeout=30) as db:
        db.execute("BEGIN IMMEDIATE")
        source = db.execute("SELECT value FROM manifest WHERE key = 'manifest_json'").fetchone()
        if not source or json.loads(source[0])["selection_mode"] != "tq_station_seed_liquidity_iron_man":
            raise ValueError("The target is not a v4 Iron Man book")
        previous = db.execute("SELECT value FROM manifest WHERE key = ?", (VILLAGER_RECEIPT_KEY,)).fetchone()
        if previous and json.loads(previous[0])["fingerprint"] != fingerprint:
            raise ValueError("The applied Villager plan differs from this input")

        db.execute("CREATE TEMP TABLE villager_scope(type_id INTEGER PRIMARY KEY)")
        db.executemany("INSERT INTO villager_scope VALUES (?)", ((line["typeID"],) for line in priced))
        protected = {
            "buybacks": "SELECT * FROM seed_buy_orders ORDER BY station_id, type_id",
            "playerOrders": "SELECT * FROM market_orders ORDER BY order_id",
            "otherStock": """SELECT * FROM seed_stock WHERE station_id <> 60003760
                OR type_id NOT IN (SELECT type_id FROM villager_scope) ORDER BY station_id, type_id""",
        }
        before = {name: digest(db.execute(sql)) for name, sql in protected.items()}
        changes = 0
        if not previous:
            db.execute("""CREATE TABLE IF NOT EXISTS unlimited_seed_stock (
                station_id INTEGER NOT NULL, type_id INTEGER NOT NULL,
                PRIMARY KEY (station_id, type_id)
            ) WITHOUT ROWID""")
            now = datetime.now(timezone.utc).isoformat()
            for line in priced:
                type_id = line["typeID"]
                quantity = INFINITE_QUANTITY if line["unlimited"] else line["initialQuantity"]
                db.execute(
                    """INSERT INTO seed_stock
                       (station_id, solar_system_id, constellation_id, region_id, type_id,
                        price, quantity, initial_quantity, price_version, updated_at)
                       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
                       ON CONFLICT(station_id, type_id) DO UPDATE SET
                         price = excluded.price, quantity = excluded.quantity,
                         initial_quantity = excluded.initial_quantity, updated_at = excluded.updated_at,
                         price_version = seed_stock.price_version + (seed_stock.price <> excluded.price)""",
                    (JITA_STATION_ID, JITA_SYSTEM_ID, JITA_CONSTELLATION_ID, JITA_REGION_ID,
                     type_id, line["price"], quantity, quantity, now),
                )
                if line["unlimited"]:
                    db.execute("INSERT INTO unlimited_seed_stock VALUES (?, ?)", (JITA_STATION_ID, type_id))
                refresh_summary_row(db, "system_seed_summaries", "solar_system_id", JITA_SYSTEM_ID, type_id, now)
                refresh_summary_row(db, "region_summaries", "region_id", JITA_REGION_ID, type_id, now)
                changes += 1
            db.execute("INSERT INTO manifest VALUES (?, ?)", (
                VILLAGER_RECEIPT_KEY, json.dumps({"fingerprint": fingerprint, "appliedAt": now}),
            ))
        for line in priced:
            type_id = line["typeID"]
            row = db.execute(
                """SELECT price, quantity, initial_quantity, EXISTS(
                       SELECT 1 FROM unlimited_seed_stock AS u
                       WHERE u.station_id = s.station_id AND u.type_id = s.type_id
                   ) FROM seed_stock AS s WHERE station_id = ? AND type_id = ?""",
                (JITA_STATION_ID, type_id),
            ).fetchone()
            initial = INFINITE_QUANTITY if line["unlimited"] else line["initialQuantity"]
            if not row or row[0] != line["price"] or row[2:] != (initial, int(line["unlimited"])):
                raise ValueError(f"Jita seed metadata mismatch for type {type_id}")
            if not 0 <= row[1] <= initial or ((line["unlimited"] or not previous) and row[1] != initial):
                raise ValueError(f"Jita remaining quantity mismatch for type {type_id}")
        if before != {name: digest(db.execute(sql)) for name, sql in protected.items()}:
            raise RuntimeError("The overlay changed stock or orders outside its declared scope")
    return {"fingerprint": fingerprint, "stockRowsWritten": changes, "pricedTypes": len(priced),
            "unlimitedTypes": sum(line["unlimited"] for line in priced), "protectedBook": before}


def plan_faction_buyback(market_db: Path, static_data: Path, tq_snapshot: Path) -> dict:
    types = json.loads((static_data / "itemTypes/data.json").read_text(encoding="utf-8"))
    meta = {item["typeID"]: item.get("metaGroupID") for item in types["types"]}

    snapshot_asks: dict[int, tuple[float, int]] = {}
    snapshot_timestamp = None
    with bz2.open(tq_snapshot, "rt", encoding="utf-8", newline="") as stream:
        for row in csv.DictReader(stream):
            snapshot_timestamp = snapshot_timestamp or row["http_last_modified"]
            if row["location_id"] != str(JITA_STATION_ID) or row["is_buy_order"].lower() != "false":
                continue
            try:
                type_id = int(row["type_id"])
                price = float(row["price"])
                quantity = int(row["volume_remain"])
            except (KeyError, TypeError, ValueError):
                continue
            if math.isfinite(price) and price > 0 and quantity > 0:
                if type_id not in snapshot_asks or price < snapshot_asks[type_id][0]:
                    snapshot_asks[type_id] = (price, quantity)

    lines = []
    missing = []
    with sqlite3.connect(market_db.resolve().as_uri() + "?mode=ro", uri=True) as db:
        for type_id, category, name in db.execute(
            """SELECT type_id, category_id, name FROM market_types
               WHERE published = 1 AND category_id IN (7, 8) ORDER BY type_id"""
        ):
            meta_group = meta.get(type_id)
            if meta_group not in BUYBACK_META_GROUPS:
                continue
            entry = {
                "typeID": type_id,
                "name": name,
                "categoryID": category,
                "metaGroupID": meta_group,
                "metaName": BUYBACK_META_GROUPS[meta_group],
            }
            if type_id in snapshot_asks:
                buy_price, ask_quantity = snapshot_asks[type_id]
                entry.update({
                    "buyPrice": round_isk(buy_price),
                    "relistPrice": max(0.01, round_isk(buy_price * BUYBACK_RELIST_MULTIPLIER)),
                    "askQuantity": ask_quantity,
                    "priceSource": "v2 snapshot Jita 4-4 lowest ask",
                })
                lines.append(entry)
            else:
                missing.append(entry)
    counts = {}
    for line in lines:
        counts[line["metaName"]] = counts.get(line["metaName"], 0) + 1
    return {
        "stationID": JITA_STATION_ID,
        "snapshotTimestamp": snapshot_timestamp,
        "relistMultiplier": BUYBACK_RELIST_MULTIPLIER,
        "lines": lines,
        "missingPrices": missing,
        "counts": counts,
    }


def apply_faction_buyback(market_db: Path, plan: dict, dynamic: bool = False) -> dict:
    if plan.get("stationID") != JITA_STATION_ID:
        raise ValueError("The faction buyback plan must use Jita 4-4")
    lines = [line for line in plan.get("lines", []) if line.get("buyPrice") is not None]
    if not lines or len({line["typeID"] for line in lines}) != len(lines):
        raise ValueError("The faction buyback plan has no priced rows or contains duplicate types")
    for line in lines:
        buy_price = line["buyPrice"]
        relist_price = line.get("relistPrice")
        expected_relist = max(0.01, round_isk(buy_price * BUYBACK_RELIST_MULTIPLIER)) if isinstance(buy_price, (int, float)) else None
        if (
            not isinstance(buy_price, (int, float)) or not math.isfinite(buy_price) or buy_price <= 0
            or relist_price != expected_relist
            or line.get("metaGroupID") not in BUYBACK_META_GROUPS
            or line.get("categoryID") not in BUYBACK_CATEGORY_IDS
        ):
            raise ValueError(f"Unusable buyback line for type {line.get('typeID')}")

    encoded = json.dumps(plan, sort_keys=True, separators=(",", ":"), ensure_ascii=True)
    fingerprint = hashlib.sha256(encoded.encode()).hexdigest()

    def digest(rows):
        result = hashlib.sha256()
        for row in rows:
            result.update(json.dumps(row, separators=(",", ":"), ensure_ascii=True).encode())
            result.update(b"\n")
        return result.hexdigest()

    uri = market_db.resolve().as_uri() + "?mode=rw"
    with sqlite3.connect(uri, uri=True, timeout=30) as db:
        db.execute("BEGIN IMMEDIATE")
        source = db.execute("SELECT value FROM manifest WHERE key = 'manifest_json'").fetchone()
        if not source or json.loads(source[0]).get("selection_mode") != "tq_station_seed_liquidity_iron_man":
            raise ValueError("The target is not a v4 Iron Man book")
        previous = db.execute("SELECT value FROM manifest WHERE key = ?", (BUYBACK_RECEIPT_KEY,)).fetchone()
        if previous and json.loads(previous[0])["fingerprint"] != fingerprint:
            raise ValueError("The applied faction buyback plan differs from this input")

        db.execute("CREATE TEMP TABLE buyback_scope(type_id INTEGER PRIMARY KEY)")
        db.executemany("INSERT INTO buyback_scope VALUES (?)", ((line["typeID"],) for line in lines))
        protected = {
            "playerOrders": "SELECT * FROM market_orders ORDER BY order_id",
            "otherStock": """SELECT * FROM seed_stock WHERE station_id <> 60003760
                OR type_id NOT IN (SELECT type_id FROM buyback_scope) ORDER BY station_id, type_id""",
            "otherBuybacks": """SELECT * FROM seed_buy_orders WHERE station_id <> 60003760
                OR type_id NOT IN (SELECT type_id FROM buyback_scope) ORDER BY station_id, type_id""",
        }
        before = {name: digest(db.execute(sql)) for name, sql in protected.items()}
        stock_written = 0
        buy_written = 0
        if not previous:
            db.execute("""CREATE TABLE IF NOT EXISTS faction_buyback_seed_types (
                station_id INTEGER NOT NULL, type_id INTEGER NOT NULL,
                buy_price REAL NOT NULL, relist_price REAL NOT NULL,
                PRIMARY KEY (station_id, type_id)
            ) WITHOUT ROWID""")
            now = datetime.now(timezone.utc).isoformat()
            for line in lines:
                type_id = line["typeID"]
                if not dynamic:
                    # Static shelf: infinite stock up front. Dynamic books
                    # start with no shelf rows; the market daemon's buyback
                    # relist hook adds stock as buy orders fill.
                    db.execute(
                        """INSERT INTO seed_stock
                           (station_id, solar_system_id, constellation_id, region_id, type_id,
                            price, quantity, initial_quantity, price_version, updated_at)
                           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
                           ON CONFLICT(station_id, type_id) DO UPDATE SET
                             price = excluded.price, quantity = excluded.quantity,
                             initial_quantity = excluded.initial_quantity, updated_at = excluded.updated_at,
                             price_version = seed_stock.price_version + (seed_stock.price <> excluded.price)""",
                        (JITA_STATION_ID, JITA_SYSTEM_ID, JITA_CONSTELLATION_ID, JITA_REGION_ID,
                         type_id, line["relistPrice"], INFINITE_QUANTITY, INFINITE_QUANTITY, now),
                    )
                    stock_written += 1
                db.execute(
                    """INSERT INTO seed_buy_orders
                       (station_id, solar_system_id, constellation_id, region_id, type_id,
                        price, quantity, initial_quantity, price_version, updated_at)
                       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
                       ON CONFLICT(station_id, type_id) DO UPDATE SET
                         price = excluded.price, quantity = excluded.quantity,
                         initial_quantity = excluded.initial_quantity, updated_at = excluded.updated_at,
                         price_version = seed_buy_orders.price_version + (seed_buy_orders.price <> excluded.price)""",
                    (JITA_STATION_ID, JITA_SYSTEM_ID, JITA_CONSTELLATION_ID, JITA_REGION_ID,
                     type_id, line["buyPrice"], INFINITE_QUANTITY, INFINITE_QUANTITY, now),
                )
                buy_written += 1
                db.execute(
                    "INSERT OR REPLACE INTO faction_buyback_seed_types VALUES (?, ?, ?, ?)",
                    (JITA_STATION_ID, type_id, line["buyPrice"], line["relistPrice"]),
                )
                refresh_summary_row(db, "system_seed_summaries", "solar_system_id", JITA_SYSTEM_ID, type_id, now)
                refresh_summary_row(db, "region_summaries", "region_id", JITA_REGION_ID, type_id, now)
            db.execute("INSERT INTO manifest VALUES (?, ?)", (
                BUYBACK_RECEIPT_KEY, json.dumps({"fingerprint": fingerprint, "appliedAt": now}),
            ))
            if dynamic:
                db.execute("INSERT OR REPLACE INTO manifest VALUES (?, ?)", (BUYBACK_DYNAMIC_KEY, now))
        for line in lines:
            type_id = line["typeID"]
            stock = db.execute(
                "SELECT price, quantity, initial_quantity FROM seed_stock WHERE station_id = ? AND type_id = ?",
                (JITA_STATION_ID, type_id),
            ).fetchone()
            buy = db.execute(
                "SELECT price, quantity, initial_quantity FROM seed_buy_orders WHERE station_id = ? AND type_id = ?",
                (JITA_STATION_ID, type_id),
            ).fetchone()
            registered = db.execute(
                """SELECT buy_price, relist_price FROM faction_buyback_seed_types
                   WHERE station_id = ? AND type_id = ?""",
                (JITA_STATION_ID, type_id),
            ).fetchone()
            if dynamic:
                stock_bad = stock is not None and (
                    stock[0] != line["relistPrice"] or not 0 <= stock[1] <= INFINITE_QUANTITY)
            else:
                stock_bad = (
                    not stock or stock[0] != line["relistPrice"] or stock[2] != INFINITE_QUANTITY
                    or not 0 <= stock[1] <= INFINITE_QUANTITY)
            if (
                stock_bad
                or not buy or buy[0] != line["buyPrice"] or buy[2] != INFINITE_QUANTITY
                or not 0 <= buy[1] <= INFINITE_QUANTITY
                or registered != (line["buyPrice"], line["relistPrice"])
            ):
                raise ValueError(f"Jita buyback seed mismatch for type {type_id}")
        if before != {name: digest(db.execute(sql)) for name, sql in protected.items()}:
            raise RuntimeError("The buyback overlay changed stock or orders outside its declared scope")
    return {"fingerprint": fingerprint, "stockRowsWritten": stock_written, "buyRowsWritten": buy_written,
            "buybackTypes": len(lines), "dynamic": dynamic, "protectedBook": before}


def apply_faction_buyback_dynamic(market_db: Path) -> dict:
    """Convert a static buyback book to dynamic relist-on-fill, once.

    Deletes the pre-seeded Jita shelf rows for buyback types; the market
    daemon recreates them from actual buyback fills. A manifest marker makes
    reruns no-ops so stock accumulated from real fills is never wiped.
    """
    def digest(rows):
        result = hashlib.sha256()
        for row in rows:
            result.update(json.dumps(row, separators=(",", ":"), ensure_ascii=True).encode())
            result.update(b"\n")
        return result.hexdigest()

    uri = market_db.resolve().as_uri() + "?mode=rw"
    with sqlite3.connect(uri, uri=True, timeout=30) as db:
        db.execute("BEGIN IMMEDIATE")
        receipt = db.execute("SELECT value FROM manifest WHERE key = ?", (BUYBACK_RECEIPT_KEY,)).fetchone()
        if not receipt:
            raise ValueError("No faction buyback plan has been applied to this book")
        marker = db.execute("SELECT value FROM manifest WHERE key = ?", (BUYBACK_DYNAMIC_KEY,)).fetchone()
        if marker:
            return {"alreadyDynamic": True, "stockRowsDeleted": 0, "appliedAt": marker[0]}
        has_table = db.execute(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'faction_buyback_seed_types'"
        ).fetchone()
        if not has_table:
            raise ValueError("The faction buyback manifest table is missing")
        type_ids = [row[0] for row in db.execute(
            "SELECT type_id FROM faction_buyback_seed_types WHERE station_id = ?", (JITA_STATION_ID,))]
        if not type_ids:
            raise ValueError("The faction buyback manifest table is empty")

        db.execute("CREATE TEMP TABLE buyback_dyn_scope(type_id INTEGER PRIMARY KEY)")
        db.executemany("INSERT INTO buyback_dyn_scope VALUES (?)", ((t,) for t in type_ids))
        protected = {
            "playerOrders": "SELECT * FROM market_orders ORDER BY order_id",
            "otherStock": """SELECT * FROM seed_stock WHERE station_id <> 60003760
                OR type_id NOT IN (SELECT type_id FROM buyback_dyn_scope) ORDER BY station_id, type_id""",
            "buybacks": "SELECT * FROM seed_buy_orders ORDER BY station_id, type_id",
        }
        before = {name: digest(db.execute(sql)) for name, sql in protected.items()}
        now = datetime.now(timezone.utc).isoformat()
        deleted = db.execute(
            """DELETE FROM seed_stock WHERE station_id = ?
               AND type_id IN (SELECT type_id FROM buyback_dyn_scope)""",
            (JITA_STATION_ID,),
        ).rowcount
        for type_id in type_ids:
            refresh_summary_row(db, "system_seed_summaries", "solar_system_id", JITA_SYSTEM_ID, type_id, now)
            refresh_summary_row(db, "region_summaries", "region_id", JITA_REGION_ID, type_id, now)
        db.execute("INSERT INTO manifest VALUES (?, ?)", (BUYBACK_DYNAMIC_KEY, now))
        if before != {name: digest(db.execute(sql)) for name, sql in protected.items()}:
            raise RuntimeError("The dynamic conversion changed stock or orders outside its declared scope")
        db.commit()
    return {"alreadyDynamic": False, "stockRowsDeleted": int(deleted),
            "buybackTypes": len(type_ids), "appliedAt": now}


def main() -> None:
    import click

    @click.command()
    @click.argument("market_db", type=click.Path(exists=True, dir_okay=False, path_type=Path))
    @click.option("--price-manifest", type=click.Path(path_type=Path))
    @click.option("--tq-snapshot", type=click.Path(path_type=Path))
    @click.option("--apply", is_flag=True)
    @click.option("--json", "as_json", is_flag=True)
    @click.option("--villager-static-data", type=click.Path(exists=True, file_okay=False, path_type=Path))
    @click.option("--villager-plan", type=click.Path(exists=True, dir_okay=False, path_type=Path))
    @click.option("--faction-buyback-static-data", type=click.Path(exists=True, file_okay=False, path_type=Path))
    @click.option("--faction-buyback-plan", type=click.Path(exists=True, dir_okay=False, path_type=Path))
    @click.option("--faction-buyback-dynamic", is_flag=True)
    @click.option("--mineral-quantity", type=click.IntRange(min=1), default=100_000, show_default=True)
    @click.option("--ammo-quantity", type=click.IntRange(min=1), default=10_000, show_default=True)
    @click.option("--drone-quantity", type=click.IntRange(min=1), default=100, show_default=True)
    def cli(market_db, price_manifest, tq_snapshot, apply, as_json, villager_static_data, villager_plan,
            faction_buyback_static_data, faction_buyback_plan, faction_buyback_dynamic,
            mineral_quantity, ammo_quantity, drone_quantity):
        if faction_buyback_dynamic and not faction_buyback_plan:
            if not apply or faction_buyback_static_data or villager_plan or villager_static_data:
                raise click.UsageError("Convert with --faction-buyback-dynamic --apply and no plan/static-data options.")
            click.echo(json.dumps(apply_faction_buyback_dynamic(market_db), indent=2))
            return
        if faction_buyback_plan:
            if not apply or faction_buyback_static_data or villager_plan or villager_static_data:
                raise click.UsageError("Apply the reviewed --faction-buyback-plan with --apply, without generating a new plan.")
            buyback = json.loads(faction_buyback_plan.read_text(encoding="utf-8-sig"))
            click.echo(json.dumps(apply_faction_buyback(market_db, buyback, dynamic=faction_buyback_dynamic), indent=2))
            return
        if faction_buyback_static_data:
            if apply or not tq_snapshot or villager_plan or villager_static_data:
                raise click.UsageError("Faction buyback planning requires --tq-snapshot and runs read-only.")
            buyback = plan_faction_buyback(market_db, faction_buyback_static_data, tq_snapshot)
            click.echo(json.dumps(buyback, indent=2, ensure_ascii=False))
            return
        if villager_plan:
            if not apply or villager_static_data:
                raise click.UsageError("Apply the reviewed --villager-plan with --apply, without generating a new plan.")
            stock = json.loads(villager_plan.read_text(encoding="utf-8-sig"))
            click.echo(json.dumps(apply_villager_stock(market_db, stock), indent=2))
            return
        if villager_static_data:
            if apply or not tq_snapshot:
                raise click.UsageError("Villager planning requires --tq-snapshot and runs read-only.")
            stock = plan_villager_stock(market_db, villager_static_data, tq_snapshot, {
                "mineral": mineral_quantity, "ammo": ammo_quantity, "drone": drone_quantity,
            })
            click.echo(json.dumps(stock, indent=2, ensure_ascii=False))
            return
        summary = apply_custom_seed(market_db, price_manifest, tq_snapshot, apply)
        if as_json:
            click.echo(json.dumps(summary, indent=2, sort_keys=True))
            return
        mode_label = "APPLIED" if apply else "DRY-RUN"
        counts = summary["counts"]
        click.echo(
            f"[{mode_label}] Jita 4-4 custom seed: "
            f"injectors={counts['injector']} pi={counts['pi']} t2_materials={counts['t2_material']} total={counts['total']} | "
            f"injector_bids_deleted={summary['injector_buy_orders_deleted']} "
            f"inverted_capped={summary['inverted_buy_orders_capped']} "
            f"inverted_deleted={summary['inverted_buy_orders_deleted']} "
            f"remaining_inverted={summary['remaining_inverted_pairs']}"
        )

    cli()

if __name__ == "__main__":
    main()
