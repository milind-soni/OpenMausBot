"""Synthetic two-site purchasing demo. All writes go to a local SQLite fixture."""
import json
import os
import sqlite3
import sys

POLICIES = {
    ("demo-a", "north", "gloves"): ("5010", 40, 600),
    ("demo-b", "south", "masks"): ("5020", 20, 500),
}


def unique_fields(pairs):
    row = {}
    for key, value in pairs:
        if key in row:
            raise ValueError("Duplicate field")
        row[key] = value
    return row


def process(raw):
    order = json.loads(raw, object_pairs_hook=unique_fields)
    site, facility, reference = order["site"], order["facility"], order["request"]
    if not isinstance(reference, str) or not 1 <= len(reference) <= 100:
        raise ValueError("Invalid reference")
    if not isinstance(order["lines"], list) or not 1 <= len(order["lines"]) <= 100:
        raise ValueError("Missing lines")
    rows = []
    total = 0
    quantities = {}
    for index, line in enumerate(order["lines"]):
        product, qty, cents = line["sku"], line["qty"], line["unitCents"]
        code, max_qty, max_cents = POLICIES[site, facility, product]
        if type(qty) is not int or not 1 <= qty <= max_qty or type(cents) is not int or not 1 <= cents <= max_cents:
            raise ValueError("Outside purchasing policy")
        quantities[product] = quantities.get(product, 0) + qty
        if quantities[product] > max_qty:
            raise ValueError("Combined quantity exceeds policy")
        total += qty * cents
        rows.append((site, facility, reference, index, product, qty, cents, code))
    if total > 25000:
        raise ValueError("Over demo budget")
    with sqlite3.connect("demo.sqlite") as db:
        db.execute("""CREATE TABLE IF NOT EXISTS lines(
            site TEXT, facility TEXT, ref TEXT, line INTEGER, sku TEXT, qty INTEGER, cents INTEGER, gl TEXT,
            PRIMARY KEY(site,facility,ref,line))""")
        db.execute("""CREATE TABLE IF NOT EXISTS audit(
            job TEXT PRIMARY KEY, at TEXT DEFAULT CURRENT_TIMESTAMP, site TEXT, facility TEXT, ref TEXT, total INTEGER)""")
        db.execute("BEGIN IMMEDIATE")
        read = "SELECT * FROM lines WHERE site=? AND facility=? AND ref=? ORDER BY line"
        key = (site, facility, reference)
        if not db.execute(read, key).fetchall():
            db.executemany("INSERT INTO lines VALUES(?,?,?,?,?,?,?,?)", rows)
        if db.execute(read, key).fetchall() != rows:
            raise ValueError("Conflicting request or failed verification")
        db.execute("INSERT OR IGNORE INTO audit(job,site,facility,ref,total) VALUES(?,?,?,?,?)",
                   (os.environ["MAUSBOT_JOB_ID"], site, facility, reference, total))
    with sqlite3.connect("demo.sqlite") as db:
        if db.execute(read, key).fetchall() != rows:
            raise ValueError("Saved values differ")


if __name__ == "__main__":
    process(sys.stdin.buffer.read())
