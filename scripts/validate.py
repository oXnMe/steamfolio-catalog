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


def studio_token(text: str) -> str:
    """Mirror the client's normalize_studio_token: lowercase, punctuation collapses to single spaces."""
    out: list[str] = []
    prev_space = False
    for ch in text:
        folded = ch.lower()
        if folded.isalnum() or not folded.isascii():
            out.append(folded)
            prev_space = False
        elif not prev_space and out:
            out.append(" ")
            prev_space = True
    return "".join(out).strip()


def check_studio_keywords(series: list, studios: list) -> None:
    """Series studio keywords are substring-matched against developer/publisher names by the client,
    so a very short keyword that clips another studio's name mid-word (e.g. ``ea`` in ``Creative Assembly``)
    silently disables the studio cross-check for that series."""
    names = [
        (str(s.get("id", "")), studio_token(f"{s.get('name', '')} {' '.join(s.get('aliases') or [])}"))
        for s in studios
        if isinstance(s, dict)
    ]
    checked: set[str] = set()
    for item in series:
        for kw in item.get("studios") or []:
            tok = studio_token(str(kw))
            if not tok or len(tok) > 3 or tok in checked:
                continue
            checked.add(tok)
            pat = re.compile(rf"\S{re.escape(tok)}|{re.escape(tok)}\S")
            clipped = sorted(sid for sid, name_tok in names if pat.search(f" {name_tok} "))
            if clipped:
                fail(
                    f"series[{item.get('id')}].studios keyword {kw!r} is too short and clips other "
                    f"studio names mid-word ({', '.join(clipped[:5])}); use the full name instead"
                )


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

    check_studio_keywords(series, studios)

    if not isinstance(subsidiaries, list):
        fail("subsidiary_rules.json must be an array")
    seen_sub_low: dict[str, str] = {}
    for i, rule in enumerate(subsidiaries):
        if not isinstance(rule, dict):
            fail(f"subsidiary_rules[{i}] must be an object")
        st = str(rule.get("studio", "")).strip()
        par = str(rule.get("parent", "")).strip()
        if not st or not par:
            fail(f"subsidiary_rules[{i}] requires non-empty studio and parent")
        low = st.lower()
        if low in seen_sub_low:
            fail(
                f"Duplicate subsidiary_rules studio (case-insensitive): {st!r} conflicts with {seen_sub_low[low]!r}"
            )
        seen_sub_low[low] = st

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
