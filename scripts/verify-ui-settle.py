#!/usr/bin/env python3
"""
Layer C Live-Browser State Stability & Livelock Gate.

Verifies that after navigating to a live URL and optionally clicking a target
app/tab, the observed DOM container settles cleanly without oscillation/remount
livelock (e.g. a background fetch mutating tab state and causing remount loops).

Usage:
  python3 scripts/verify-ui-settle.py \
    --url https://example.local/app \
    --storage-state /path/to/storage-state.json \
    --click 'button[data-app-id="dashboard"]' \
    --observe '[data-testid="dashboard-root"]' \
    --wait-selector '[data-embed-ready]' \
    --settle-ms 2500 --window-ms 5000 --max-mutations 2
"""
import argparse
import os
import sys
from playwright.sync_api import sync_playwright


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--url", required=True)
    ap.add_argument("--storage-state", default=None)
    ap.add_argument("--click", default=None)
    ap.add_argument("--observe", required=True)
    ap.add_argument("--wait-selector", required=True)
    ap.add_argument("--settle-ms", type=int, default=2500)
    ap.add_argument("--window-ms", type=int, default=5000)
    ap.add_argument("--max-mutations", type=int, default=2)
    ap.add_argument("--chrome", default=os.environ.get("CHROME_BIN"))
    args = ap.parse_args()

    page_errors: list[str] = []
    with sync_playwright() as p:
        launch_kwargs = {"headless": True, "args": ["--no-sandbox"]}
        if args.chrome:
            launch_kwargs["executable_path"] = args.chrome
        browser = p.chromium.launch(**launch_kwargs)
        ctx_kwargs = {"storage_state": args.storage_state} if args.storage_state else {}
        ctx = browser.new_context(**ctx_kwargs)
        page = ctx.new_page()
        page.on("pageerror", lambda e: page_errors.append(str(e)))

        page.goto(args.url, wait_until="domcontentloaded", timeout=30000)
        page.wait_for_timeout(3500)

        if args.click:
            btn = page.locator(args.click).first
            btn.wait_for(state="visible", timeout=15000)
            btn.click()

        page.locator(args.wait_selector).first.wait_for(state="visible", timeout=15000)
        page.wait_for_timeout(args.settle_ms)

        page.evaluate(
            """(sel) => {
              window.__settleMuts = [];
              const el = document.querySelector(sel);
              if (!el) throw new Error("observe target not found: " + sel);
              new MutationObserver(() => {
                window.__settleMuts.push({
                  t: Math.round(performance.now()),
                  len: el.innerHTML.length,
                });
              }).observe(el, { childList: true, subtree: true });
            }""",
            args.observe,
        )
        page.wait_for_timeout(args.window_ms)
        muts = page.evaluate("window.__settleMuts")
        browser.close()

    non_fetch_errs = [e for e in page_errors if "Failed to fetch" not in e]
    print(f"UI_SETTLE_MUTATIONS={len(muts)} MAX_ALLOWED={args.max_mutations} WINDOW_MS={args.window_ms}")
    print(f"UI_SETTLE_PAGEERRORS={len(non_fetch_errs)}")
    if len(muts) > args.max_mutations:
        print(f"UI_SETTLE_FAIL: livelock/oscillation detected ({len(muts)} > {args.max_mutations})", file=sys.stderr)
        return 1
    if non_fetch_errs:
        print(f"UI_SETTLE_FAIL: pageerrors={non_fetch_errs[:3]}", file=sys.stderr)
        return 1
    print("UI_SETTLE_PASS")
    return 0


if __name__ == "__main__":
    sys.exit(main())
