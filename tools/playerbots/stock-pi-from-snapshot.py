"""Refresh only the finite Jita PI fallback while the market daemon is stopped."""

import bz2
import csv
from datetime import datetime, timezone
from decimal import Decimal
from pathlib import Path
import sqlite3

import click


JITA = 60003760
PI_LIMITS = {1042: 1000, 1034: 1000, 1040: 250, 1041: 50}
SNAPSHOT_KEY = "playerbots_pi_fallback_snapshot_at"


def read_jita_offers(snapshot, limits):
    offers = {}
    captured_at = ""
    with bz2.open(snapshot, "rt", encoding="utf-8", newline="") as stream:
        for row in csv.DictReader(stream):
            if row["location_id"] != str(JITA) or row["is_buy_order"].lower() != "false":
                continue
            type_id = int(row["type_id"])
            if type_id not in limits:
                continue
            price = Decimal(row["price"])
            quantity = int(row["volume_remain"])
            if not price.is_finite() or price <= 0 or quantity <= 0:
                continue
            captured_at = max(captured_at, row["http_last_modified"])
            previous = offers.get(type_id)
            if previous is None or price < previous[0]:
                offers[type_id] = (price, min(quantity, limits[type_id]))
            elif price == previous[0]:
                offers[type_id] = (price, min(previous[1] + quantity, limits[type_id]))
    if not captured_at or len(offers) < len(limits) / 2:
        raise click.ClickException("Snapshot lacks broad coverage of Jita PI sell orders.")
    datetime.fromisoformat(captured_at)
    return offers, captured_at


@click.command()
@click.argument("market_db", type=click.Path(exists=True, dir_okay=False, path_type=Path))
@click.argument("snapshot", type=click.Path(exists=True, dir_okay=False, path_type=Path))
@click.option("--apply", is_flag=True, help="Write to a copied database or one whose market daemon is stopped.")
def main(market_db, snapshot, apply):
    """Preview or apply Jita PI asking prices and capped quantities from a TQ CSV.BZ2."""
    mode = "rw" if apply else "ro"
    with sqlite3.connect(market_db.resolve().as_uri() + "?mode=" + mode, uri=True, timeout=15) as db:
        limits = {
            type_id: PI_LIMITS[group_id]
            for type_id, group_id in db.execute(
                "SELECT type_id, group_id FROM market_types WHERE category_id = 43 AND published = 1"
            )
            if group_id in PI_LIMITS
        }
        offers, captured_at = read_jita_offers(snapshot, limits)
        if apply:
            db.execute("BEGIN IMMEDIATE")
        previous = db.execute("SELECT value FROM manifest WHERE key = ?", (SNAPSHOT_KEY,)).fetchone()
        if previous and datetime.fromisoformat(previous[0]) >= datetime.fromisoformat(captured_at):
            click.echo(f"Snapshot {captured_at} already applied or superseded. Quantities retained.")
            return
        click.echo(f"{captured_at} | {len(offers)}/{len(limits)} PI types | "
                   f"{sum(quantity for _, quantity in offers.values()):,} units across capped lots")
        if not apply:
            return
        updated_at = datetime.now(timezone.utc).isoformat()
        for type_id in limits:
            if type_id in offers:
                price, quantity = offers[type_id]
                db.execute(
                    """INSERT INTO seed_stock
                       (station_id, solar_system_id, constellation_id, region_id, type_id,
                        price, quantity, initial_quantity, price_version, updated_at)
                       VALUES (?, 30000142, 20000020, 10000002, ?, ?, ?, ?, 1, ?)
                       ON CONFLICT(station_id, type_id) DO UPDATE SET
                         price = excluded.price, quantity = excluded.quantity,
                         initial_quantity = excluded.initial_quantity, updated_at = excluded.updated_at,
                         price_version = seed_stock.price_version + (seed_stock.price <> excluded.price)""",
                    (JITA, type_id, float(price), quantity, quantity, updated_at),
                )
            else:
                db.execute(
                    """UPDATE seed_stock SET quantity = 0, initial_quantity = 0, updated_at = ?
                       WHERE station_id = ? AND type_id = ?""",
                    (updated_at, JITA, type_id),
                )
        db.execute("INSERT OR REPLACE INTO manifest(key, value) VALUES (?, ?)", (SNAPSHOT_KEY, captured_at))
        click.echo("Finite PI fallback refreshed.")


if __name__ == "__main__":
    main()
