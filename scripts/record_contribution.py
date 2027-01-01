#!/usr/bin/env python3
"""Record a merged community PR into data/contributors.json and regenerate README.md thanks wall."""

import datetime as dt
import json
import os
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CONTRIB_PATH = ROOT / "data" / "contributors.json"
README_PATH = ROOT / "README.md"

START_MARK = "<!-- CONTRIBUTORS:START -->"
END_MARK = "<!-- CONTRIBUTORS:END -->"


def parse_pr_metadata(body: str):
    m = re.search(r"<!--\s*steamfolio-contrib:\s*(\{.*?\})\s*-->", body or "", re.S)
    if not m:
        return None
    try:
        return json.loads(m.group(1))
    except Exception:
        return None


def sanitize_md_cell(text: str) -> str:
    cleaned = re.sub(r"[\r\n\t]+", " ", str(text or "")).strip()
    for ch in ("\\", "|", "[", "]", "`", "*", "_", "<", ">"):
        cleaned = cleaned.replace(ch, f"\\{ch}")
    return cleaned or "Steam 玩家"


def safe_https_url(url: str) -> str:
    u = str(url or "").strip()
    if u.startswith("https://") and not any(ch in u for ch in " \t\r\n()<>"):
        return u
    return ""


def render_readme_table(contributors: list) -> str:
    if not contributors:
        return "_暂无社区贡献记录，欢迎前往 [https://db.pixsky.net/](https://db.pixsky.net/) 登录 Steam 或直接提 PR 参与完善！_"
    ordered = sorted(
        contributors,
        key=lambda c: (-int(c.get("accepted_count", 0)), str(c.get("display_name", "")).lower()),
    )
    lines = [
        "| 排名 | 贡献者 | 已采纳数 | 贡献明细 | 主页 |",
        "|:---:|:---|:---:|:---|:---|",
    ]
    for idx, c in enumerate(ordered, 1):
        name = sanitize_md_cell(c.get("display_name") or "Steam 玩家")
        count = int(c.get("accepted_count", 0))
        bd = c.get("breakdown") or {}
        parts = []
        if bd.get("series"):
            parts.append(f"系列 ×{bd['series']}")
        if bd.get("studios"):
            parts.append(f"厂商 ×{bd['studios']}")
        if bd.get("subsidiary"):
            parts.append(f"母子归属 ×{bd['subsidiary']}")
        if bd.get("override"):
            parts.append(f"AppID纠偏 ×{bd['override']}")
        if bd.get("blocklist"):
            parts.append(f"黑名单 ×{bd['blocklist']}")
        detail = " · ".join(parts) if parts else "社区完善"
        links = []
        gh_url = safe_https_url(c.get("github_url"))
        st_url = safe_https_url(c.get("steam_url"))
        if gh_url:
            links.append(f"[GitHub]({gh_url})")
        if st_url and c.get("show_steam", True):
            links.append(f"[Steam]({st_url})")
        link_str = " / ".join(links) if links else "-"
        medal = {1: "🥇", 2: "🥈", 3: "🥉"}.get(idx, str(idx))
        lines.append(f"| {medal} | **{name}** | **{count}** | {detail} | {link_str} |")
    return "\n".join(lines)


def update_readme(contributors: list) -> None:
    if not README_PATH.exists():
        return
    text = README_PATH.read_text(encoding="utf-8")
    if START_MARK not in text or END_MARK not in text:
        return
    table = render_readme_table(contributors)
    pattern = re.compile(re.escape(START_MARK) + r".*?" + re.escape(END_MARK), re.S)
    updated = pattern.sub(f"{START_MARK}\n{table}\n{END_MARK}", text, count=1)
    README_PATH.write_text(updated, encoding="utf-8")


def main() -> None:
    contributors = (
        json.loads(CONTRIB_PATH.read_text(encoding="utf-8"))
        if CONTRIB_PATH.exists()
        else []
    )

    pr_body = os.environ.get("PR_BODY", "")
    pr_author = os.environ.get("PR_AUTHOR", "").strip()
    pr_number = os.environ.get("PR_NUMBER", "").strip()
    meta = parse_pr_metadata(pr_body)

    if meta or (pr_author and not pr_author.endswith("[bot]")):
        now_iso = dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        if meta:
            key_steam = str(meta.get("steam_id64", "")).strip()
            is_anon = key_steam.startswith("anon_")
            show_steam = bool(meta.get("show_steam", True)) and not is_anon
            display_name = str(meta.get("display_name") or (f"Steam_{key_steam[-4:]}" if key_steam else "Steam 玩家")).strip()
            github_url = safe_https_url(meta.get("github_url"))
            steam_url = (
                safe_https_url(
                    meta.get("steam_url")
                    or (f"https://steamcommunity.com/profiles/{key_steam}" if key_steam.isdigit() else "")
                )
                if show_steam
                else ""
            )
            contrib_type = str(meta.get("kind") or "series").strip()
            if is_anon:
                uid = f"anon:{key_steam}"
            elif key_steam:
                uid = f"steam:{key_steam}"
            else:
                uid = f"gh:{pr_author.lower()}"
        else:
            key_steam = ""
            display_name = pr_author
            github_url = f"https://github.com/{pr_author}"
            steam_url = ""
            show_steam = False
            contrib_type = "series"
            uid = f"gh:{pr_author.lower()}"

        entry = next((c for c in contributors if c.get("id") == uid), None)
        if entry is None:
            entry = {
                "id": uid,
                "steam_id64": key_steam,
                "display_name": display_name,
                "github_url": github_url,
                "steam_url": steam_url,
                "show_steam": show_steam,
                "accepted_count": 0,
                "breakdown": {},
                "pr_numbers": [],
                "last_contributed_at": now_iso,
            }
            contributors.append(entry)

        # Idempotent by PR number so re-running workflow never double-counts
        if pr_number and pr_number in [str(x) for x in entry.get("pr_numbers", [])]:
            print(f"[INFO] PR #{pr_number} already recorded for {uid}")
        else:
            entry["display_name"] = display_name or entry["display_name"]
            if github_url:
                entry["github_url"] = github_url
            if steam_url:
                entry["steam_url"] = steam_url
            entry["show_steam"] = show_steam
            entry["accepted_count"] = int(entry.get("accepted_count", 0)) + 1
            bd = entry.setdefault("breakdown", {})
            bd[contrib_type] = int(bd.get(contrib_type, 0)) + 1
            if pr_number:
                entry.setdefault("pr_numbers", []).append(int(pr_number) if pr_number.isdigit() else pr_number)
            entry["last_contributed_at"] = now_iso

        contributors.sort(key=lambda c: (-int(c.get("accepted_count", 0)), str(c.get("display_name", "")).lower()))
        CONTRIB_PATH.write_text(json.dumps(contributors, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        print(f"[OK] Recorded contribution for {uid} (total={entry['accepted_count']})")

    update_readme(contributors)


if __name__ == "__main__":
    main()
