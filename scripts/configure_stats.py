"""Write site/stats-config.js with the deployed stats Worker origin.

Run without arguments (or with --clear) to reset the checked-in default that
disables site statistics entirely.

  python scripts/configure_stats.py https://kumoroute-stats.example.workers.dev
  python scripts/configure_stats.py --clear
  python scripts/configure_stats.py --check
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parent.parent
CONFIG = ROOT / "site" / "stats-config.js"


def normalize(api_url: str) -> str:
    value = (api_url or "").strip().rstrip("/")
    if not value:
        return ""
    parsed = urlsplit(value)
    host = (parsed.hostname or "").lower()
    local = host in {"localhost", "127.0.0.1"}
    if parsed.scheme != "https" and not (local and parsed.scheme == "http"):
        raise SystemExit(
            "STATS_API_URL 必須是 https:// 網址（本機測試可用 http://localhost 或 http://127.0.0.1）"
        )
    if not host or parsed.username or parsed.password or parsed.query or parsed.fragment:
        raise SystemExit("STATS_API_URL 格式無效")
    return f"{parsed.scheme}://{parsed.netloc}"


def render(api_url: str) -> str:
    return f"window.KUMOROUTE_STATS_API = {json.dumps(normalize(api_url))};\n"


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("url", nargs="?", default="")
    parser.add_argument("--clear", action="store_true")
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()

    if args.check:
        text = CONFIG.read_text(encoding="utf-8")
        if not text.startswith("window.KUMOROUTE_STATS_API = ") or not text.endswith(";\n"):
            print("stats-config.js 格式無效", file=sys.stderr)
            return 1
        value = text[len("window.KUMOROUTE_STATS_API = ") : -2]
        try:
            parsed = json.loads(value)
            if not isinstance(parsed, str):
                raise ValueError
            normalize(parsed)
        except (ValueError, SystemExit):
            print("stats-config.js 內容無效", file=sys.stderr)
            return 1
        print("stats-config.js valid")
        return 0

    api_url = "" if args.clear else args.url
    CONFIG.write_text(render(api_url), encoding="utf-8", newline="\n")
    print(f"wrote {CONFIG.relative_to(ROOT)}: {normalize(api_url) or 'disabled'}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
