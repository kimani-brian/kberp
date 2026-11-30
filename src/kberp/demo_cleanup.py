"""Remove only records that the demo seeders created.

Never truncate tables here. Business records created by users are not touched:
every DELETE below is constrained to an exact marker written by `kberp init
--with-demo` or `kberp demo`. If a user renamed or reused a demo record, it is
left alone. A production database should be installed without demo data in the
first place; this command is only a tidying aid for a development copy.
"""

from __future__ import annotations

from psycopg import sql

from .config import Settings
from .db import Database

DEMO_PARTNERS = (
    "Apex Logistics Ltd",
    "Nairobi Warehouse",
    "Amina Wanjiru",
    "Acme Trading",
    "Demo Supplier",
)
DEMO_PRODUCT_CODES = ("PLT-001", "SRV-001", "TAPE-001")
DEMO_VENDOR_PRICES = ("Supplier / standard", "Supplier / bulk")
DEMO_REFERENCES = (
    "DEMO-QUOTE-001",
    "DEMO-SO-001",
    "DEMO-RFQ-001",
    "DEMO-PO-001",
)

# (schema, table, column, exact marker values)
TARGETS: tuple[tuple[str, str, str, tuple[str, ...]], ...] = (
    ("sales", "order", "reference", DEMO_REFERENCES),
    ("core", "partner", "name", DEMO_PARTNERS),
    ("core", "product_template", "default_code", DEMO_PRODUCT_CODES),
    ("core", "bank_account", "acc_number", ("0123 4567 8901",)),
    ("purchase", "vendor_price", "name", DEMO_VENDOR_PRICES),
    ("purchase", "agreement", "name", ("AGR/00001",)),
    ("accounting", "analytic_account", "code", ("OPS-01",)),
    ("accounting", "asset", "name", ("Forklift",)),
)


def _preview(cur, schema: str, table: str, column: str, values: tuple[str, ...]) -> int:
    if not values:
        return 0
    cur.execute(
        sql.SQL("SELECT count(*) FROM {} WHERE {} = ANY(%s)").format(
            sql.Identifier(schema, table), sql.Identifier(column)
        ),
        (list(values),),
    )
    row = cur.fetchone()
    return int(row[0]) if row else 0


def clean_demo(settings: Settings) -> dict[str, int]:
    """Delete demo-marked rows only; return how many were removed."""
    db = Database(settings)
    db.open()
    try:
        removed: dict[str, int] = {}
        with db.transaction(), db.cursor() as cur:
            for schema, table, column, values in TARGETS:
                found = _preview(cur, schema, table, column, values)
                if not found:
                    continue
                cur.execute(
                    sql.SQL("DELETE FROM {} WHERE {} = ANY(%s)").format(
                        sql.Identifier(schema, table), sql.Identifier(column)
                    ),
                    (list(values),),
                )
                removed[f"{schema}.{table}"] = found
            return {"removed": sum(removed.values()), "tables": len(removed)}
    finally:
        db.close()
