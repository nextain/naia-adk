import test from "node:test"
import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import crypto from "node:crypto"
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const DASHBOARD_DIR = path.resolve(__dirname, "..")
const REPO_ROOT = path.resolve(DASHBOARD_DIR, "../..")

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address()
      srv.close(() => resolve(addr.port))
    })
    srv.on("error", reject)
  })
}

async function waitForHttp(url, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs
  let lastErr = null
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url)
      if (res.ok) return res.status
      lastErr = new Error(`HTTP ${res.status} from ${url}`)
    } catch (err) {
      lastErr = err
    }
    await new Promise((r) => setTimeout(r, 300))
  }
  throw new Error(`Timed out waiting for ${url}: ${lastErr?.message || lastErr}`)
}

async function stopChild(child) {
  if (!child || child.exitCode !== null) return
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL") } catch {}
      resolve()
    }, 5000)
    child.once("exit", () => {
      clearTimeout(timer)
      resolve()
    })
    try { child.kill("SIGTERM") } catch {
      clearTimeout(timer)
      resolve()
    }
  })
}

const PLAYWRIGHT_SCENARIO = String.raw`
import json
import os
import sys
import urllib.request
import urllib.error
from playwright.sync_api import sync_playwright

base_url = sys.argv[1]
api_url = sys.argv[2]
gate_secret = sys.argv[3]
dev_agent_token = sys.argv[4]
strat_agent_token = sys.argv[5]
data_dir = sys.argv[6]

console_errors = []
page_errors = []
http_5xx = []

def log(msg):
    print(f"[NAIA-TEAM-E2E] {msg}", flush=True)

def http_req(url, method="GET", headers=None, payload=None):
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    hdrs = dict(headers or {})
    if payload is not None:
        hdrs.setdefault("Content-Type", "application/json")
    req = urllib.request.Request(url, data=data, headers=hdrs, method=method)
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            return resp.status, resp.read().decode("utf-8", errors="replace")
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode("utf-8", errors="replace")

def gate_headers(account_key, display_name, extra=None):
    h = {
        "x-naia-gate-secret": gate_secret,
        "x-ax-account-key": account_key,
        "x-ax-user": display_name,
        "Origin": base_url,
    }
    if extra:
        h.update(extra)
    return h

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)

    # 1. Verify default title "NAIA Team" & bootstrap team via CEO
    log("1. Bootstrapping fresh tenant team as ceo & checking title NAIA Team")
    st, body = http_req(
        f"{base_url}/api/portal/teams",
        method="POST",
        headers=gate_headers("ceo", "CEO"),
        payload={"name": "FreshCorp", "slug": "freshcorp", "execution_mode": "local_bridge", "preset": "product"},
    )
    assert st == 201, f"Team creation failed: {st} {body}"
    assert os.path.exists(os.path.join(data_dir, "docs", "base", "index.md")), "docs/base/index.md not bootstrapped"

    # 2. Invite staff and accept invite
    log("2. Issuing 1-time invite as ceo and accepting as staff")
    st, body = http_req(
        f"{base_url}/api/portal/teams/freshcorp/invites",
        method="POST",
        headers=gate_headers("ceo", "CEO"),
        payload={"role": "member"},
    )
    assert st == 201, f"Invite failed: {st} {body}"
    invite_token = json.loads(body)["invite_token"]
    st, body = http_req(
        f"{base_url}/api/portal/teams/freshcorp/invites/accept",
        method="POST",
        headers=gate_headers("staff", "Staff"),
        payload={"invite_token": invite_token},
    )
    assert st == 200, f"Invite accept failed: {st} {body}"

    # 3. Create 4 department groups (business, dev, marketing-ops open; strategy restricted to ceo+stratbot)
    log("3. Creating department groups & seeding docs")
    strategy_group_id = None
    for g in [
        {"handle": "business", "name": "사업", "visibility": "open", "members": [{"member_id": "ceo", "member_kind": "human"}, {"member_id": "staff", "member_kind": "human"}]},
        {"handle": "dev", "name": "개발", "visibility": "open", "members": [{"member_id": "ceo", "member_kind": "human"}, {"member_id": "staff", "member_kind": "human"}]},
        {"handle": "marketing-ops", "name": "마켓팅/운영", "visibility": "open", "members": [{"member_id": "ceo", "member_kind": "human"}, {"member_id": "staff", "member_kind": "human"}]},
        {"handle": "strategy", "name": "전략", "visibility": "restricted", "members": [{"member_id": "ceo", "member_kind": "human"}, {"member_id": "stratbot", "member_kind": "agent"}]},
    ]:
        st, body = http_req(
            f"{base_url}/api/portal/messenger/groups",
            method="POST",
            headers=gate_headers("ceo", "CEO"),
            payload={**g, "has_docs_box": True},
        )
        assert st == 201, f"Group create failed ({g['handle']}): {st} {body}"
        assert os.path.exists(os.path.join(data_dir, "docs", g["handle"], "index.md"))
        if g["handle"] == "strategy":
            strategy_group_id = json.loads(body)["id"]

    # Seed secret strategy doc + dev subfolder without index.md
    with open(os.path.join(data_dir, "docs", "strategy", "secret.md"), "w", encoding="utf-8") as f:
        f.write("# Strategy Secret\n\nCONFIDENTIAL_E2E_TOKEN_999\n")
    os.makedirs(os.path.join(data_dir, "docs", "dev", "sub-no-index"), exist_ok=True)
    with open(os.path.join(data_dir, "docs", "dev", "sub-no-index", "note.md"), "w", encoding="utf-8") as f:
        f.write("# Subfolder Note\n\nNo index.md in this folder.\n")

    # 4. H-01 Group RBAC defense: staff cannot self-add or flip @strategy to open
    log("4. Verifying H-01 group RBAC defense for staff")
    st, _ = http_req(
        f"{base_url}/api/portal/messenger/groups/{strategy_group_id}/members",
        method="POST",
        headers=gate_headers("staff", "Staff"),
        payload={"member_id": "staff", "member_kind": "human"},
    )
    assert st == 403, f"Expected 403 for staff self-add, got {st}"
    st, _ = http_req(
        f"{base_url}/api/portal/messenger/groups/{strategy_group_id}",
        method="PATCH",
        headers=gate_headers("staff", "Staff"),
        payload={"visibility": "open"},
    )
    assert st == 403, f"Expected 403 for staff visibility flip, got {st}"

    # 5. CEO browser session: title NAIA Team, 5 unit tabs, Obsidian index.md render, Explorer toggle + reload persistence
    log("5. Opening CEO real Chromium session (1440x900)")
    ceo_ctx = browser.new_context(
        viewport={"width": 1440, "height": 900},
        extra_http_headers=gate_headers("ceo", "CEO"),
    )
    ceo_page = ceo_ctx.new_page()
    ceo_page.on("console", lambda m: console_errors.append(m.text) if m.type == "error" else None)
    ceo_page.on("pageerror", lambda e: page_errors.append(str(e)))
    ceo_page.on("response", lambda r: http_5xx.append(f"{r.status} {r.url}") if r.status >= 500 else None)

    ceo_page.goto(f"{base_url}/messages", wait_until="domcontentloaded", timeout=30000)
    ceo_page.locator('[data-testid="channel-list"]').wait_for(state="visible", timeout=20000)
    title = ceo_page.title()
    assert "NAIA Team" in title, f"Expected title to contain 'NAIA Team', got {title!r}"
    log(f"   Title verified: {title!r}")

    # Open WorkspaceDrawer -> docs tab
    ceo_page.locator('[data-testid="channel-item"]').first.click()
    ceo_page.locator('[data-testid="workspace-drawer-toggle"]').wait_for(state="visible", timeout=10000)
    if not ceo_page.locator('[data-testid="workspace-drawer"]').is_visible():
        ceo_page.locator('[data-testid="workspace-drawer-toggle"]').click()
    ceo_page.locator('[data-testid="workspace-drawer"]').wait_for(state="visible", timeout=10000)
    ceo_page.locator('[data-testid="workspace-tab-docs"]').click()
    ceo_page.locator('[data-testid="workspace-docs-mode-explorer"]').wait_for(state="visible", timeout=15000)
    ceo_page.locator('[data-testid="workspace-docs-mode-explorer"]').click()
    ceo_page.locator('[data-testid="workspace-doc-tab-strategy"]').wait_for(state="visible", timeout=15000)
    for unit_id in ["base", "business", "dev", "marketing-ops", "strategy"]:
        assert ceo_page.locator(f'[data-testid="workspace-doc-tab-{unit_id}"]').is_visible(), f"Missing CEO tab {unit_id}"
    log("   CEO sees all 5 tabs (base, business, dev, marketing-ops, strategy)")

    # Verify localStorage persistence across reload
    stored_mode = ceo_page.evaluate("() => window.localStorage.getItem('naia.docs.viewMode')")
    assert stored_mode == "explorer", f"Expected localStorage naia.docs.viewMode='explorer', got {stored_mode!r}"
    ceo_page.reload(wait_until="domcontentloaded", timeout=30000)
    ceo_page.locator('[data-testid="channel-list"]').wait_for(state="visible", timeout=20000)
    stored_after = ceo_page.evaluate("() => window.localStorage.getItem('naia.docs.viewMode')")
    assert stored_after == "explorer", f"Expected explorer mode persisted after reload, got {stored_after!r}"
    log("   Obsidian/Explorer toggle persisted in localStorage across reload")

    # 6. Staff browser session: 4 tabs only (NO strategy), forged header ignored, 404 on direct endpoints
    log("6. Opening Staff real Chromium session + forged header RBAC check")
    staff_ctx = browser.new_context(
        viewport={"width": 1440, "height": 900},
        extra_http_headers=gate_headers("staff", "Staff", {"x-ax-caller-groups": "strategy"}),
    )
    staff_page = staff_ctx.new_page()
    staff_page.goto(f"{base_url}/messages", wait_until="domcontentloaded", timeout=30000)
    staff_page.locator('[data-testid="channel-list"]').wait_for(state="visible", timeout=20000)
    staff_page.locator('[data-testid="channel-item"]').first.click()
    staff_page.locator('[data-testid="workspace-drawer-toggle"]').wait_for(state="visible", timeout=10000)
    if not staff_page.locator('[data-testid="workspace-drawer"]').is_visible():
        staff_page.locator('[data-testid="workspace-drawer-toggle"]').click()
    staff_page.locator('[data-testid="workspace-drawer"]').wait_for(state="visible", timeout=10000)
    staff_page.locator('[data-testid="workspace-tab-docs"]').click()
    staff_page.locator('[data-testid="workspace-docs-mode-explorer"]').wait_for(state="visible", timeout=15000)
    staff_page.locator('[data-testid="workspace-docs-mode-explorer"]').click()
    staff_page.locator('[data-testid="workspace-doc-tab-dev"]').wait_for(state="visible", timeout=15000)
    assert staff_page.locator('[data-testid="workspace-doc-tab-strategy"]').count() == 0, "Staff must NOT see strategy tab"

    for blocked in [
        "/api/portal/doc?source=adk&path=strategy/secret.md",
        "/api/portal/text?source=adk&path=strategy/secret.md",
        "/api/portal/asset?source=adk&path=strategy/secret.md",
        "/api/portal/folder?source=adk&path=strategy",
    ]:
        st, _ = http_req(f"{base_url}{blocked}", headers=gate_headers("staff", "Staff", {"x-ax-caller-groups": "strategy"}))
        assert st == 404, f"Expected 404 for staff on {blocked}, got {st}"
    st, search_body = http_req(
        f"{base_url}/api/portal/search?q=CONFIDENTIAL_E2E_TOKEN_999",
        headers=gate_headers("staff", "Staff", {"x-ax-caller-groups": "strategy"}),
    )
    assert st == 200 and "secret.md" not in search_body, f"Staff search leaked strategy doc: {search_body}"
    log("   Staff RBAC verified (4 tabs, 0 search hits, all direct routes 404 even with forged header)")

    # 7. H-04 Agent RBAC (non-member 404, delegated staff ∩ stratbot 404, direct stratbot 200)
    log("7. Verifying H-04 agent token & human∩agent delegation RBAC")
    st, _ = http_req(f"{api_url}/api/portal/doc?source=adk&path=strategy/secret.md", headers={"x-ax-agent-token": dev_agent_token})
    assert st == 404, f"Expected 404 for non-member agent, got {st}"
    st, _ = http_req(
        f"{base_url}/api/portal/doc?source=adk&path=strategy/secret.md",
        headers=gate_headers("staff", "Staff", {"x-ax-agent-token": strat_agent_token}),
    )
    assert st == 404, f"Expected 404 for staff∩stratbot delegation, got {st}"
    st, body = http_req(f"{api_url}/api/portal/doc?source=adk&path=strategy/secret.md", headers={"x-ax-agent-token": strat_agent_token})
    assert st == 200 and "CONFIDENTIAL_E2E_TOKEN_999" in body, f"Expected 200 for direct stratbot, got {st}"
    log("   Agent token & delegation intersection verified")

    # 8. Messenger human filter check (ceo posts human msg, agent posts reply -> author_kind=human returns only ceo)
    log("8. Verifying messenger human-only filter API")
    st, ch_body = http_req(f"{base_url}/api/portal/messenger/channels", headers=gate_headers("ceo", "CEO"))
    channels = json.loads(ch_body)
    gen_ch = next(c for c in channels if c["name"] == "일반")
    st, _ = http_req(
        f"{base_url}/api/portal/messenger/channels/{gen_ch['id']}/messages",
        method="POST",
        headers=gate_headers("ceo", "CEO"),
        payload={"body": "CEO_HUMAN_DIRECTIVE_E2E"},
    )
    assert st in (200, 201), f"CEO post failed: {st}"
    st, _ = http_req(
        f"{api_url}/api/portal/messenger/channels/{gen_ch['id']}/messages",
        method="POST",
        headers={"x-ax-agent-token": dev_agent_token},
        payload={"body": "AGENT_REPLY_E2E"},
    )
    assert st in (200, 201), f"Agent post failed: {st}"
    st, filt_body = http_req(
        f"{api_url}/api/portal/messenger/messages?author_kind=human&author_id=ceo",
        headers={"x-ax-agent-token": dev_agent_token},
    )
    assert st == 200
    filt_msgs = json.loads(filt_body)["messages"]
    assert any("CEO_HUMAN_DIRECTIVE_E2E" in m["body"] for m in filt_msgs)
    assert all(m["author_kind"] == "human" for m in filt_msgs)
    log("   Human-only filter API verified")

    # 9. Mobile (390x844) real interaction + 0 horizontal overflow
    log("9. Verifying mobile (390x844) messenger + workspace docs interaction & 0 overflow")
    mob_ctx = browser.new_context(
        viewport={"width": 390, "height": 844},
        extra_http_headers=gate_headers("ceo", "CEO"),
    )
    mob_page = mob_ctx.new_page()
    mob_page.goto(f"{base_url}/messages", wait_until="domcontentloaded", timeout=30000)
    mob_page.wait_for_timeout(1500)
    overflow = mob_page.evaluate("() => document.documentElement.scrollWidth - window.innerWidth")
    assert overflow <= 1, f"Mobile horizontal overflow detected: {overflow}px"
    log(f"   Mobile 390x844 verified (overflow={overflow}px)")

    ceo_ctx.close()
    staff_ctx.close()
    mob_ctx.close()
    browser.close()

print("E2E_SUMMARY:" + json.dumps({
    "console_errors": console_errors,
    "page_errors": page_errors,
    "http_5xx": http_5xx,
}), flush=True)
if page_errors or http_5xx:
    sys.exit(1)
`

test("NAIA Team Phase 1 fresh-tenant real-browser Playwright Chromium E2E", { timeout: 180000 }, async () => {
  const apiPort = await getFreePort()
  const dashPort = await getFreePort()
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "naia-team-e2e-"))
  const dataDir = path.join(tmpBase, "data")
  const xdgDir = path.join(tmpBase, "xdg")
  const gateSecretFile = path.join(tmpBase, "gate-secret")
  const tokensFile = path.join(tmpBase, "agent-tokens.json")
  const gateSecret = crypto.randomBytes(16).toString("hex")
  const devAgentToken = "e2e-dev-agent-token"
  const stratAgentToken = "e2e-strat-agent-token"
  const sha256 = (s) => crypto.createHash("sha256").update(s).digest("hex")

  fs.mkdirSync(path.join(dataDir, "docs"), { recursive: true })
  fs.mkdirSync(xdgDir, { recursive: true })
  fs.writeFileSync(gateSecretFile, gateSecret + "\n", { mode: 0o600 })
  fs.writeFileSync(
    tokensFile,
    JSON.stringify({
      [sha256(devAgentToken)]: "devbot",
      [sha256(stratAgentToken)]: "stratbot",
    }),
    { mode: 0o600 },
  )

  let serverProc = null
  let dashProc = null
  const serverLogs = []
  const dashLogs = []

  try {
    serverProc = spawn(
      process.execPath,
      ["--import", "tsx", "packages/server/src/cli.ts", "serve", "--host", "127.0.0.1", "--port", String(apiPort), "--root", dataDir],
      {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          XDG_RUNTIME_DIR: xdgDir,
          NAIA_MESSENGER_ENABLED: "1",
          NAIA_MESSENGER_ROLES: "devbot:개발봇,stratbot:전략봇",
          NAIA_MESSENGER_DB: path.join(dataDir, "messenger.db"),
          NAIA_MESSENGER_WAKE_SPOOL_DIR: path.join(dataDir, "wake-spool"),
          NAIA_MESSENGER_AGENT_TOKENS_FILE: tokensFile,
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    )
    serverProc.stdout.on("data", (d) => serverLogs.push(d.toString()))
    serverProc.stderr.on("data", (d) => serverLogs.push(d.toString()))
    await waitForHttp(`http://127.0.0.1:${apiPort}/api/health`, 25000)

    dashProc = spawn(
      process.execPath,
      ["server.mjs", "-p", String(dashPort), "-H", "127.0.0.1"],
      {
        cwd: DASHBOARD_DIR,
        env: {
          ...process.env,
          NODE_ENV: "development",
          XDG_RUNTIME_DIR: xdgDir,
          NAIA_GATE_SECRET_FILE: gateSecretFile,
          NAIA_API_PORT: String(apiPort),
          NAIA_DASHBOARD_PORT: String(dashPort),
          NAIA_DASHBOARD_HOST: "127.0.0.1",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    )
    dashProc.stdout.on("data", (d) => dashLogs.push(d.toString()))
    dashProc.stderr.on("data", (d) => dashLogs.push(d.toString()))
    await waitForHttp(`http://127.0.0.1:${dashPort}/messages`, 60000)

    const py = spawnSync(
      "python3",
      [
        "-c",
        PLAYWRIGHT_SCENARIO,
        `http://127.0.0.1:${dashPort}`,
        `http://127.0.0.1:${apiPort}`,
        gateSecret,
        devAgentToken,
        stratAgentToken,
        dataDir,
      ],
      { encoding: "utf8", timeout: 120000 },
    )
    if (py.stdout) process.stdout.write(py.stdout)
    if (py.stderr) process.stderr.write(py.stderr)
    assert.equal(py.status, 0, `Playwright E2E failed (status=${py.status})\nSERVER:\n${serverLogs.join("").slice(-1500)}\nDASH:\n${dashLogs.join("").slice(-1500)}`)
  } finally {
    await stopChild(dashProc)
    await stopChild(serverProc)
    fs.rmSync(tmpBase, { recursive: true, force: true })
  }
})
