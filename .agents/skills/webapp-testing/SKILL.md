---
name: webapp-testing
description: Tests local web apps with Playwright. Always use for E2E testing, UI behavior verification, screenshot capture, and console log inspection on Next.js apps such as app.naia-corp.example, www.naia-corp.example, and edu.naia-corp.example. Never ask the user to test manually — verify directly with this skill.
---

# Web App Testing

Test local web apps directly using Playwright Python scripts.

**Helper script:**
- `.agents/skills/webapp-testing/scripts/with_server.py` — starts server -> waits for port ready -> runs test -> cleans up server

**Rule:** Do not read the script; run it directly (run `--help` first).

```bash
python .agents/skills/webapp-testing/scripts/with_server.py --help
```

## Decision Tree

```
Target to test -> Static HTML?
    ├─ Yes -> Read file directly -> Identify selectors -> Write Playwright script
    └─ No (Dynamic app) -> Is server already running?
        ├─ No -> Run `python .agents/skills/webapp-testing/scripts/with_server.py --help` and use it
        └─ Yes -> Use the Reconnaissance-then-Action pattern
```

## Reconnaissance-then-Action Pattern

When the server is already running:
1. Wait for `page.wait_for_load_state('networkidle')` (required for dynamic apps)
2. Discover selectors via screenshot or DOM inspection
3. Execute actions using the discovered selectors

```python
from playwright.sync_api import sync_playwright

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page()
    page.goto('http://localhost:3000')
    page.wait_for_load_state('networkidle')  # Required: wait for JS execution

    # 1. Reconnaissance
    page.screenshot(path='/tmp/inspect.png', full_page=True)
    buttons = page.locator('button').all()

    # 2. Action
    page.click('text=Sign in')
    browser.close()
```

## Using with_server.py

```bash
# Single Next.js server
python .agents/skills/webapp-testing/scripts/with_server.py \
  --server "cd \"$WORKSPACE/your-web-app\" && npm run dev" \
  --port 3000 --timeout 90 \
  -- python /tmp/test_script.py

# Backend + Frontend
python .agents/skills/webapp-testing/scripts/with_server.py \
  --server "cd backend && python server.py" --port 8000 \
  --server "cd frontend && npm run dev" --port 3000 --timeout 90 \
  -- python /tmp/test_script.py
```

## Capturing Console Logs

```python
from playwright.sync_api import sync_playwright

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page()

    console_logs = []
    page.on("console", lambda msg: console_logs.append(f"[{msg.type}] {msg.text}"))

    page.goto('http://localhost:3000')
    page.wait_for_load_state('networkidle')
    # After performing actions
    print('\n'.join(console_logs))
    browser.close()
```

## Project-Specific Notes

| Project | Command | Port | Timeout |
|---------|---------|------|---------|
| `app.naia-corp.example` | `npm run dev` | 3000 | 90s |
| `www.naia-corp.example` | `npm run dev` | 3000 | 60s |
| `edu.naia-corp.example` | `npm run dev` | 3000 | 60s |
| `naia-os` (Tauri) | Requires `tauri-driver` — see official Tauri docs | - | - |

**Testing `naia-os` (Tauri)**: Standard headless Playwright does not work. Start a WebDriver server with `tauri-driver` and connect Playwright to that port. See the [Tauri testing documentation](https://tauri.app/ko/develop/tests/webdriver/) for ports and configuration.

## Caveats

- Reading the DOM of a dynamic app without `networkidle` yields empty results.
- Next.js cold starts can take 90+ seconds — `--timeout 90` or higher is recommended.
- `app.naia-corp.example` requires a database (Prisma + PostgreSQL) and `.env` — ask the user if missing.
- Save screenshots under `/tmp/`.
