"""Production environment checks must reject demo settings before deploy."""

from __future__ import annotations

from pathlib import Path

from kberp.deploy import check_env, check_env_file, parse_env

CLEAN = {
    "KB_DB_USER": "kberp_prod",
    "KB_DB_PASSWORD": "a-very-long-random-database-password",
    "KB_DB_NAME": "kberp",
    "KB_SECRET_KEY": "a-very-long-random-secret-key-with-entropy",
    "KB_DEBUG": "0",
    "KB_ADMIN_LOGIN": "operations",
    "KB_ADMIN_PASSWORD": "a-very-long-random-admin-password",
    "KB_METRICS_TOKEN": "a-very-long-random-metrics-token-value",
}


def test_parse_env_handles_comments_quoting_and_export():
    values = parse_env(
        """
        # comment
        export KB_DEBUG=0
        KB_SECRET_KEY="a key with spaces"
        KB_EMPTY=''
        not a pair
        """
    )
    assert values == {
        "KB_DEBUG": "0",
        "KB_SECRET_KEY": "a key with spaces",
        "KB_EMPTY": "",
    }


def test_clean_environment_passes():
    assert check_env(CLEAN) == []


def test_example_placeholders_are_rejected():
    path = ".env.production.example"
    problems = check_env_file(Path(path))
    assert any("KB_SECRET_KEY still has a REPLACE_ placeholder" == p for p in problems)
    assert any("KB_DEBUG must be 0" in p for p in problems) is False


def test_development_defaults_and_short_values_are_rejected():
    values = dict(CLEAN)
    values.update(
        {
            "KB_DEBUG": "1",
            "KB_SECRET_KEY": "dev-secret",
            "KB_ADMIN_LOGIN": "admin",
            "KB_ADMIN_PASSWORD": "admin",
            "KB_METRICS_TOKEN": "short",
        }
    )
    problems = check_env(values)
    assert "KB_DEBUG must be 0 in production" in problems
    assert "KB_SECRET_KEY uses a development default" in problems
    assert "KB_ADMIN_LOGIN should not be the shared admin account" in problems
    assert "KB_ADMIN_PASSWORD uses a development default" in problems
    assert "KB_METRICS_TOKEN must be at least 24 characters" in problems


def test_missing_file_is_reported(tmp_path):
    problems = check_env_file(tmp_path / "missing.env")
    assert problems and "does not exist" in problems[0]
