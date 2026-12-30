#!/usr/bin/env python3
"""Validate all SteamFolio community catalog JSON files before merge/build."""

import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT / "data"


def fail(msg: str) -> None:
    print(f"[ERROR] {msg}", file=sys.stderr)
    sys.exit(1)


def load_json(name: str):
    path = DATA_DIR / name
    if not path.exists():
        fail(f"Missing required data file: {path}")
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception as exc:
        fail(f"Invalid JSON in {name}: {exc}")


def check_regex(pat: str, ctx: str) -> None:
    if not pat:
        return
    try:
        re.compile(pat)
    except re.error as exc:
        fail(f"Invalid regex in {ctx}: {pat!r} -> {exc}")


def main() -> None:
    series = load_json("series.json")
    studios = load_json("studios.json")
    subsidiaries = load_json("subsidiary_rules.json")
    blocklists = load_json("blocklists.json")
    overrides = load_json("appid_overrides.json")
    contributors = load_json("contributors.json")

    if not isinstance(series, list) or len(series) < 20:
        fail("series.json must be a non-empty array with at least 20 entries")
    seen_series_ids = set()
    for i, item in enumerate(series):
        if not isinstance(item, dict):
            fail(f"series[{i}] must be an object")
        sid = str(item.get("id", "")).strip()
        name = str(item.get("name", "")).strip()
        if not sid or not name:
            fail(f"series[{i}] missing non-empty id or name")
        if sid in seen_series_ids:
            fail(f"Duplicate series id: {sid}")
        seen_series_ids.add(sid)
        pat = str(item.get("pattern", "")).strip()
        aliases = item.get("aliases", [])
        if not isinstance(aliases, list):
            fail(f"series[{sid}].aliases must be an array")
        if not pat and not any(str(a).strip() for a in aliases):
            fail(f"series[{sid}] must define at least a pattern or one alias")
        check_regex(pat, f"series[{sid}]")
        if not isinstance(item.get("studios", []), list):
            fail(f"series[{sid}].studios must be an array")
        if "i18n" in item and not isinstance(item["i18n"], dict):
            fail(f"series[{sid}].i18n must be an object")

    if not isinstance(studios, list) or len(studios) < 20:
        fail("studios.json must be a non-empty array with at least 20 entries")
    seen_studio_ids = set()
    for i, item in enumerate(studios):
        if not isinstance(item, dict):
            fail(f"studios[{i}] must be an object")
        sid = str(item.get("id", "")).strip()
        name = str(item.get("name", "")).strip()
        if not sid or not name:
            fail(f"studios[{i}] missing non-empty id or name")
        if sid in seen_studio_ids:
            fail(f"Duplicate studio id: {sid}")
        seen_studio_ids.add(sid)
        pat = str(item.get("pattern", "")).strip()
        aliases = item.get("aliases", [])
        if not isinstance(aliases, list):
            fail(f"studios[{sid}].aliases must be an array")
        if not pat and not any(str(a).strip() for a in aliases):
            fail(f"studios[{sid}] must define at least a pattern or one alias")
        check_regex(pat, f"studios[{sid}]")
        cat = str(item.get("category", "aaa")).strip()
        if cat not in {"aaa", "indie", "niche", "vn", "port", "studio"}:
            fail(f"studios[{sid}] has invalid category: {cat!r}")
        if "i18n" in item and not isinstance(item["i18n"], dict):
            fail(f"studios[{sid}].i18n must be an object")

    if not isinstance(subsidiaries, list):
        fail("subsidiary_rules.json must be an array")
    for i, rule in enumerate(subsidiaries):
        if not isinstance(rule, dict):
            fail(f"subsidiary_rules[{i}] must be an object")
        if not str(rule.get("studio", "")).strip() or not str(rule.get("parent", "")).strip():
            fail(f"subsidiary_rules[{i}] requires non-empty studio and parent")

    if not isinstance(blocklists, dict):
        fail("blocklists.json must be an object")
    for key in ("franchise_blocklist", "stem_blacklist"):
        if not isinstance(blocklists.get(key, []), list):
            fail(f"blocklists.{key} must be an array")

    if not isinstance(overrides, dict):
        fail("appid_overrides.json must be an object keyed by numeric Steam AppID")
    valid_non_game = {"", "game", "none", "runtime", "media", "dlc", "demo_beta", "tool_software"}
    for app_id, ov in overrides.items():
        if not str(app_id).isdigit():
            fail(f"appid_overrides key must be numeric AppID, got {app_id!r}")
        if not isinstance(ov, dict):
            fail(f"appid_overrides[{app_id}] must be an object")
        ng = ov.get("non_game_kind")
        if ng is not None and str(ng).strip().lower() not in valid_non_game:
            fail(f"appid_overrides[{app_id}].non_game_kind invalid: {ng!r}")
        if "studios" in ov and not isinstance(ov["studios"], list):
            fail(f"appid_overrides[{app_id}].studios must be an array")

    if not isinstance(contributors, list):
        fail("contributors.json must be an array")

    print(
        f"[OK] Validated catalog: {len(series)} series, {len(studios)} studios, "
        f"{len(subsidiaries)} subsidiary rules, {len(overrides)} AppID overrides, "
        f"{len(contributors)} contributors."
    )


if __name__ == "__main__":
    main()
