"""Remove demonstration and transaction data before a production go-live.

Reference data — menus, actions, views, ACLs, groups, countries, currencies,
chart of accounts, journals, taxes, locations, operation types and settings —
is kept. Business documents, chatter, sessions, demo master records and every
partner except the administrator's own contact are removed.

This is deliberately destructive. Run it once, immediately after installing a
production database, and never against a database that holds real documents.
"""

from __future__ import annotations

from typing import Any

from psycopg import sql

from .config import Settings
from .db import Database

# Children first is safer even though TRUNCATE ... CASCADE handles the rest.
TRANSACTION_TABLES: tuple[tuple[str, str], ...] = (
    ("chatter", "message"),
    ("chatter", "follower"),
    ("chatter", "activity"),
    ("platform", "session"),
    ("platform", "bus_message"),
    ("platform", "outbox_event"),
    ("accounting", "move_line_tax_ids_rel"),
    ("accounting", "move_line"),
    ("accounting", "move"),
    ("accounting", "payment_line"),
    ("accounting", "payment"),
    ("accounting", "bank_statement_line"),
    ("accounting", "bank_statement"),
    ("accounting", "asset_line"),
    ("accounting", "asset"),
    ("accounting", "loan_line"),
    ("accounting", "loan"),
    ("accounting", "deferral_line"),
    ("accounting", "deferral"),
    ("accounting", "budget_line"),
    ("accounting", "budget"),
    ("accounting", "tax_return_line"),
    ("accounting", "tax_return"),
    ("accounting", "edi_document"),
    ("accounting", "audit_log"),
    ("accounting", "report_line"),
    ("inventory", "move_line"),
    ("inventory", "move"),
    ("inventory", "picking"),
    ("inventory", "quant"),
    ("inventory", "valuation_layer"),
    ("inventory", "lot"),
    ("inventory", "package"),
    ("inventory", "count_line"),
    ("inventory", "stock_count"),
    ("inventory", "scrap"),
    ("inventory", "orderpoint"),
    ("purchase", "order_line_tax_ids_rel"),
    ("purchase", "order_line"),
    ("purchase", "order"),
    ("purchase", "agreement_line_tax_ids_rel"),
    ("purchase", "agreement_line"),
    ("purchase", "agreement"),
    ("purchase", "analysis_line"),
    ("purchase", "analysis"),
    ("purchase", "landed_cost_line"),
    ("purchase", "landed_cost"),
    ("purchase", "vendor_price"),
    ("sales", "order_line_tax_ids_rel"),
    ("sales", "order_line"),
    ("sales", "order_tag_ids_rel"),
    ("sales", "order"),
    ("sales", "header_footer"),
    ("sales", "tag"),
    ("core", "bank_account"),
)

# Master records the installer seeds to demonstrate features. They are not
# part of an empty production chart/configuration.
DEMO_MASTERS: tuple[tuple[str, str, dict[str, Any]], ...] = (
    ("accounting", "analytic_account", {"code": "OPS-01"}),
    ("accounting", "asset_model", {"name": "Equipment"}),
)


def _reset_sequence(cur, schema: str, table: str) -> None:
    sequence = sql.SQL("pg_get_serial_sequence({table}, 'id')").format(
        table=sql.Literal(f"{schema}.{table}")
    )
    cur.execute(
        sql.SQL("SELECT setval({}, COALESCE(max(id), 1), max(id) IS NOT NULL) FROM {}").format(
            sequence, sql.Identifier(schema, table)
        )
    )


def clean_demo(settings: Settings) -> dict[str, int]:
    """Delete demo/transaction rows and return counts of what was removed."""
    db = Database(settings)
    db.open()
    try:
        counts: dict[str, int] = {}
        with db.transaction(), db.cursor() as cur:
            for schema, table in TRANSACTION_TABLES:
                cur.execute(
                    sql.SQL("SELECT count(*) FROM {}").format(sql.Identifier(schema, table))
                )
                row = cur.fetchone()
                counts[f"{schema}.{table}"] = int(row[0]) if row else 0
            cur.execute(
                sql.SQL("TRUNCATE {} RESTART IDENTITY CASCADE").format(
                    sql.SQL(", ").join(
                        sql.Identifier(schema, table) for schema, table in TRANSACTION_TABLES
                    )
                )
            )

            for schema, table, where in DEMO_MASTERS:
                predicates = sql.SQL(" AND ").join(
                    sql.SQL("{} = {}").format(sql.Identifier(key), sql.Literal(value))
                    for key, value in where.items()
                )
                cur.execute(
                    sql.SQL("DELETE FROM {} WHERE {}").format(
                        sql.Identifier(schema, table), predicates
                    )
                )

            cur.execute(
                "SELECT id, partner_id FROM core.res_users WHERE login = %s",
                (settings.admin_login,),
            )
            row = cur.fetchone()
            admin_id = int(row[0]) if row else None
            admin_partner_id = int(row[1]) if row and row[1] else None
            cur.execute(
                "DELETE FROM core.res_users WHERE id <> %s", (admin_id or -1,)
            )
            cur.execute(
                "DELETE FROM core.partner WHERE id <> %s", (admin_partner_id or -1,)
            )
            cur.execute("DELETE FROM core.product_template")
            for schema, table in (("core", "partner"), ("core", "product_template")):
                _reset_sequence(cur, schema, table)
            return {
                "transaction_rows": sum(counts.values()),
                "tables": len(counts),
                "remaining_partners": 1 if admin_partner_id else 0,
            }
    finally:
        db.close()
