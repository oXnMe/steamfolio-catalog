#!/usr/bin/env python3
"""Compile data/*.json into dist/catalog.v1.json and dist/catalog.meta.json."""

import datetime as dt
import hashlib
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT / "data"
DIST_DIR = ROOT / "dist"
PUBLIC_DATA_DIR = ROOT / "public" / "data"


def load_json(path: Path):
    return json.loads(path.read_text(encoding="utf-8"))


def next_version(prev_version: str) -> str:
    today = dt.datetime.now(dt.timezone.utc).strftime("%Y.%m.%d")
    if prev_version.startswith(today + "."):
        try:
            seq = int(prev_version.split(".")[-1])
            return f"{today}.{seq + 1}"
        except ValueError:
            pass
    return f"{today}.1"


def main() -> None:
    DIST_DIR.mkdir(parents=True, exist_ok=True)
    PUBLIC_DATA_DIR.mkdir(parents=True, exist_ok=True)

    series = load_json(DATA_DIR / "series.json")
    studios = load_json(DATA_DIR / "studios.json")
    subsidiary_rules = load_json(DATA_DIR / "subsidiary_rules.json")
    blocklists = load_json(DATA_DIR / "blocklists.json")
    appid_overrides = load_json(DATA_DIR / "appid_overrides.json")
    contributors = load_json(DATA_DIR / "contributors.json")

    meta_path = DIST_DIR / "catalog.meta.json"
    catalog_path = DIST_DIR / "catalog.v1.json"

    prev_version = ""
    prev_updated_at = ""
    prev_content_hash = ""
    if meta_path.exists() and catalog_path.exists():
        try:
            prev_meta = load_json(meta_path)
            prev_version = str(prev_meta.get("version", ""))
            prev_updated_at = str(prev_meta.get("updated_at", ""))
            prev_cat = load_json(catalog_path)
            prev_body = {
                k: prev_cat.get(k)
                for k in (
                    "series",
                    "studios",
                    "subsidiary_rules",
                    "franchise_blocklist",
                    "stem_blacklist",
                    "appid_overrides",
                )
            }
            prev_content_hash = hashlib.sha1(
                json.dumps(prev_body, ensure_ascii=False, sort_keys=True).encode("utf-8")
            ).hexdigest()
        except Exception:
            pass

    body = {
        "series": series,
        "studios": studios,
        "subsidiary_rules": subsidiary_rules,
        "franchise_blocklist": blocklists.get("franchise_blocklist", []),
        "stem_blacklist": blocklists.get("stem_blacklist", []),
        "appid_overrides": appid_overrides,
    }
    cur_content_hash = hashlib.sha1(
        json.dumps(body, ensure_ascii=False, sort_keys=True).encode("utf-8")
    ).hexdigest()

    if prev_version and cur_content_hash == prev_content_hash:
        version = prev_version
        updated_at = prev_updated_at or dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    else:
        version = next_version(prev_version)
        updated_at = dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

    catalog = {
        "schema_version": 1,
        "version": version,
        "updated_at": updated_at,
        **body,
    }

    catalog_text = json.dumps(catalog, ensure_ascii=False, separators=(",", ":")) + "\n"
    catalog_sha1 = hashlib.sha1(catalog_text.encode("utf-8")).hexdigest()
    catalog_path.write_text(catalog_text, encoding="utf-8")

    meta = {
        "schema_version": 1,
        "version": version,
        "updated_at": updated_at,
        "sha1": catalog_sha1,
        "series_count": len(series),
        "studios_count": len(studios),
        "subsidiary_count": len(subsidiary_rules),
        "overrides_count": len(appid_overrides),
        "contributors_count": len(contributors),
    }
    meta_text = json.dumps(meta, ensure_ascii=False, indent=2) + "\n"
    meta_path.write_text(meta_text, encoding="utf-8")

    # Also mirror built catalog + contributors into public/data/ for instant same-origin Cloudflare Pages serving
    (PUBLIC_DATA_DIR / "catalog.v1.json").write_text(catalog_text, encoding="utf-8")
    (PUBLIC_DATA_DIR / "catalog.meta.json").write_text(meta_text, encoding="utf-8")
    (PUBLIC_DATA_DIR / "contributors.json").write_text(
        json.dumps(contributors, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )

    print(
        f"[OK] Built dist/catalog.v1.json v{version} (sha1={catalog_sha1[:12]}, "
        f"{len(catalog_text)} bytes)"
    )


if __name__ == "__main__":
    main()
