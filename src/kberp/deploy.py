"""Checks for the production environment file.

The Compose overlay reads `.env.production` for both interpolation and
`env_file`. This module rejects placeholder values before the stack starts, so
a demo secret cannot quietly reach a production host.
"""

from __future__ import annotations

from pathlib import Path

REQUIRED = (
    "KB_DB_USER",
    "KB_DB_PASSWORD",
    "KB_DB_NAME",
    "KB_SECRET_KEY",
    "KB_DEBUG",
    "KB_ADMIN_LOGIN",
    "KB_ADMIN_PASSWORD",
    "KB_METRICS_TOKEN",
)

MIN_LENGTHS = {
    "KB_DB_PASSWORD": 16,
    "KB_SECRET_KEY": 32,
    "KB_ADMIN_PASSWORD": 16,
    "KB_METRICS_TOKEN": 24,
}

FORBIDDEN = {
    "KB_DB_PASSWORD": {"kberp", "password", "changeme"},
    "KB_SECRET_KEY": {"dev-secret", "change-me-in-production", "secret"},
    "KB_ADMIN_PASSWORD": {"admin", "password", "admin123"},
    "KB_METRICS_TOKEN": {"change-me", "token", "metrics"},
}


def parse_env(text: str) -> dict[str, str]:
    """Parse the small KEY=VALUE subset used by Compose env files."""
    values: dict[str, str] = {}
    for line in text.splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("export "):
            line = line[len("export ") :].lstrip()
        if "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip()
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in {'"', "'"}:
            value = value[1:-1]
        values[key] = value
    return values


def check_env(values: dict[str, str]) -> list[str]:
    """Return every problem found; an empty list means the file can be used."""
    problems: list[str] = []
    for key in REQUIRED:
        if key not in values:
            problems.append(f"missing {key}")
        elif not values[key]:
            problems.append(f"{key} is empty")
    if values.get("KB_DEBUG", "") != "0":
        problems.append("KB_DEBUG must be 0 in production")

    for key, minimum in MIN_LENGTHS.items():
        value = values.get(key, "")
        if value and len(value) < minimum:
            problems.append(f"{key} must be at least {minimum} characters")
        if value.startswith("REPLACE_"):
            problems.append(f"{key} still has a REPLACE_ placeholder")

    for key, forbidden in FORBIDDEN.items():
        if values.get(key, "").lower() in forbidden:
            problems.append(f"{key} uses a development default")

    if values.get("KB_ADMIN_LOGIN") == "admin":
        problems.append("KB_ADMIN_LOGIN should not be the shared admin account")
    return problems


def check_env_file(path: Path) -> list[str]:
    try:
        text = path.read_text(encoding="utf-8")
    except FileNotFoundError:
        return [f"{path} does not exist; copy .env.production.example first"]
    return check_env(parse_env(text))
