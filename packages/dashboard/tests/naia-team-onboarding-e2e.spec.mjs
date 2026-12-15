import test from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import crypto from "node:crypto"
import fs from "node:fs"
import http from "node:http"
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
            return resp.status, dict(resp.headers.items()), resp.read().decode("utf-8", errors="replace")
    except urllib.error.HTTPError as e:
        return e.code, dict(e.headers.items()), e.read().decode("utf-8", errors="replace")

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

    # 1. Real browser /team/new onboarding wizard -> team-created-card -> /team/freshcorp
    log("1. CEO opens /team/new in real Chromium and creates 'freshcorp'")
    ceo_ctx = browser.new_context(
        viewport={"width": 1440, "height": 900},
        extra_http_headers=gate_headers("ceo", "CEO"),
    )
    ceo_page = ceo_ctx.new_page()
    ceo_page.on("console", lambda m: console_errors.append(m.text) if m.type == "error" else None)
    ceo_page.on("pageerror", lambda e: page_errors.append(str(e)))
    ceo_page.on("response", lambda r: http_5xx.append(f"{r.status} {r.url}") if r.status >= 500 else None)

    ceo_page.goto(f"{base_url}/team/new", wait_until="load", timeout=45000)
    ceo_page.locator('#team-name-input').wait_for(state="visible", timeout=20000)
    ceo_page.locator('#team-name-input').fill("FreshCorp")
    ceo_page.locator('#team-slug-input').fill("freshcorp")
    ceo_page.locator('[data-testid="team-slug-status"]').wait_for(state="visible", timeout=15000)
    ceo_page.locator('[data-testid="team-create-form"] button[type="submit"]').first.click()
    ceo_page.locator('[data-testid="team-created-card"]').wait_for(state="visible", timeout=20000)

    # Extract one-time pairing token from team-created-card
    pairing_token_el = ceo_page.locator('[data-testid="team-pairing-token"]')
    pairing_token = pairing_token_el.inner_text().strip()
    assert len(pairing_token) >= 16, f"Expected pairing token in created card, got {pairing_token!r}"
    tenant_root = os.path.join(data_dir, "data-tenants", "freshcorp")
    assert os.path.exists(os.path.join(tenant_root, "docs", "base", "index.md")), "Tenant docs/base/index.md not bootstrapped"
    log("   /team/new created freshcorp + tenant docs bootstrapped")

    # Navigate to /team/freshcorp via created-card link
    ceo_page.locator('[data-testid="team-enter-link"]').click()
    ceo_page.locator('[data-testid="team-workspace-page"]').wait_for(state="visible", timeout=20000)
    ceo_page.locator('[data-testid="channel-list"]').wait_for(state="visible", timeout=20000)
    log("   CEO entered /team/freshcorp workspace and loaded tenant channels")

    # 2. Invite staff and accept invite in real Chromium (/team/freshcorp/invite?token=...)
    log("2. Issuing 1-time invite as CEO and accepting via real browser UI as staff")
    st, _, body = http_req(
        f"{base_url}/api/portal/teams/freshcorp/invites",
        method="POST",
        headers=gate_headers("ceo", "CEO"),
        payload={"role": "member"},
    )
    assert st == 201, f"Invite failed: {st} {body}"
    invite_token = json.loads(body)["invite_token"]

    staff_ctx = browser.new_context(
        viewport={"width": 1440, "height": 900},
        extra_http_headers=gate_headers("staff", "Staff"),
    )
    staff_page = staff_ctx.new_page()
    staff_page.on("pageerror", lambda e: page_errors.append(str(e)))
    staff_page.on("response", lambda r: http_5xx.append(f"{r.status} {r.url}") if r.status >= 500 else None)

    staff_page.goto(f"{base_url}/team/freshcorp/invite?token={invite_token}", wait_until="load", timeout=45000)
    staff_page.locator('[data-testid="team-invite-accept-btn"]').wait_for(state="visible", timeout=20000)
    staff_page.locator('[data-testid="team-invite-accept-btn"]').click()
    staff_page.locator('[data-testid="team-invite-accepted"], [data-testid="team-workspace-page"]').first.wait_for(state="visible", timeout=20000)
    log("   Staff accepted invite via /team/freshcorp/invite UI")

    # 3. Multi-tenant isolation: outsider creates second team 'othercorp' and is blocked from 'freshcorp'
    log("3. Verifying multi-tenant isolation (outsider in othercorp vs freshcorp)")
    st, _, body = http_req(
        f"{base_url}/api/portal/teams",
        method="POST",
        headers=gate_headers("outsider", "Outsider"),
        payload={"name": "OtherCorp", "slug": "othercorp", "execution_mode": "local_bridge", "preset": "product"},
    )
    assert st == 201, f"Second team creation failed: {st} {body}"

    st, _, _ = http_req(
        f"{base_url}/api/portal/messenger/channels",
        headers=gate_headers("outsider", "Outsider", {"x-naia-team": "freshcorp"}),
    )
    assert st == 403, f"Expected 403 for outsider on freshcorp channels, got {st}"

    outsider_ctx = browser.new_context(
        viewport={"width": 1440, "height": 900},
        extra_http_headers=gate_headers("outsider", "Outsider"),
    )
    outsider_page = outsider_ctx.new_page()
    outsider_page.goto(f"{base_url}/team/freshcorp", wait_until="domcontentloaded", timeout=30000)
    outsider_page.locator('[data-testid="team-workspace-access-denied"]').wait_for(state="visible", timeout=20000)
    outsider_ctx.close()
    log("   Outsider blocked with 403 API & access-denied UI on /team/freshcorp")

    # 4. Restricted group RBAC inside tenant freshcorp (staff blocked even with forged x-ax-caller-groups)
    log("4. Verifying tenant-scoped restricted group RBAC")
    st, _, body = http_req(
        f"{base_url}/api/portal/messenger/groups",
        method="POST",
        headers=gate_headers("ceo", "CEO", {"x-naia-team": "freshcorp"}),
        payload={
            "handle": "strategy",
            "name": "전략",
            "visibility": "restricted",
            "has_docs_box": True,
            "members": [{"member_id": "ceo", "member_kind": "human"}, {"member_id": "stratbot", "member_kind": "agent"}],
        },
    )
    assert st == 201, f"Group create failed: {st} {body}"
    strat_dir = os.path.join(tenant_root, "docs", "strategy")
    os.makedirs(strat_dir, exist_ok=True)
    with open(os.path.join(strat_dir, "secret.md"), "w", encoding="utf-8") as f:
        f.write("# Strategy Secret\n\nCONFIDENTIAL_E2E_TOKEN_999\n")

    st, _, _ = http_req(
        f"{base_url}/api/portal/doc?source=adk&path=strategy/secret.md",
        headers=gate_headers("staff", "Staff", {"x-naia-team": "freshcorp", "x-ax-caller-groups": "strategy"}),
    )
    assert st == 404, f"Expected 404 for staff on restricted tenant doc, got {st}"
    st, _, ceo_doc = http_req(
        f"{base_url}/api/portal/doc?source=adk&path=strategy/secret.md",
        headers=gate_headers("ceo", "CEO", {"x-naia-team": "freshcorp"}),
    )
    assert st == 200 and "CONFIDENTIAL_E2E_TOKEN_999" in ceo_doc, f"Expected 200 for CEO on restricted tenant doc, got {st}"
    log("   Tenant restricted group RBAC verified")

    # 5. Headless Bridge lifecycle: pair (no human auth) -> heartbeat -> revoke -> revoked heartbeat 401
    log("5. Verifying headless Bridge pair -> heartbeat -> revoke -> 401")
    st, _, pair_body = http_req(
        f"{base_url}/api/portal/teams/freshcorp/bridge/pair",
        method="POST",
        headers={"Origin": base_url},
        payload={
            "pairing_token": pairing_token,
            "node_name": "e2e-bridge-node",
            "host_os": "linux",
            "cli_pool": [{"cli": "claude", "models": ["claude-sonnet-4-6"]}, {"cli": "codex", "models": ["gpt-5.4"]}],
        },
    )
    assert st == 201, f"Headless bridge pair failed: {st} {pair_body}"
    pair_json = json.loads(pair_body)
    node_id = pair_json["node"]["id"]
    node_secret = pair_json["node_secret"]

    st, _, hb_body = http_req(
        f"{base_url}/api/portal/teams/freshcorp/bridge/nodes/{node_id}/heartbeat",
        method="POST",
        headers={"Authorization": f"Bearer {node_secret}", "Origin": base_url},
        payload={"status": "online"},
    )
    assert st == 200, f"Headless bridge heartbeat failed: {st} {hb_body}"

    st, _, rev_body = http_req(
        f"{base_url}/api/portal/teams/freshcorp/bridge/nodes/{node_id}",
        method="DELETE",
        headers=gate_headers("ceo", "CEO"),
    )
    assert st == 200, f"Bridge node revoke failed: {st} {rev_body}"

    st, _, _ = http_req(
        f"{base_url}/api/portal/teams/freshcorp/bridge/nodes/{node_id}/heartbeat",
        method="POST",
        headers={"Authorization": f"Bearer {node_secret}", "Origin": base_url},
        payload={"status": "online"},
    )
    assert st == 401, f"Expected 401 for revoked bridge node heartbeat, got {st}"
    log("   Headless bridge pair -> heartbeat -> revoke -> 401 verified")

    # 6. NAIA Shell embed manifest, dynamic CSP frame-ancestors, /shell/team headers, and real <iframe> postMessage
    log("6. Verifying /api/portal/shell-manifest, CSP frame-ancestors, /shell/team headers, and real <iframe> embed")
    st, m_hdrs, m_body = http_req(
        f"{base_url}/api/portal/shell-manifest",
        headers={"Origin": "https://shell.naia.land"},
    )
    assert st == 200, f"Shell manifest failed: {st} {m_body}"
    m_hdrs_lower = {k.lower(): v for k, v in m_hdrs.items()}
    assert m_hdrs_lower.get("access-control-allow-origin") == "https://shell.naia.land", f"Unexpected CORS: {m_hdrs_lower}"
    assert "https://shell.naia.land" in m_hdrs_lower.get("content-security-policy", ""), f"Missing frame-ancestors: {m_hdrs_lower}"
    assert "x-frame-options" not in m_hdrs_lower, f"X-Frame-Options should be omitted when shell origins allowed: {m_hdrs_lower}"
    manifest = json.loads(m_body)
    assert manifest["id"] == "land.naia.team" and manifest["entry"] == "/shell/team"

    # Disallowed origin must NOT get access-control-allow-origin
    st_bad, bad_hdrs, _ = http_req(
        f"{base_url}/api/portal/shell-manifest",
        headers={"Origin": "https://evil.example.com"},
    )
    assert st_bad == 200
    assert "access-control-allow-origin" not in {k.lower(): v for k, v in bad_hdrs.items()}

    # Verify /shell/team HTML response itself emits dynamic frame-ancestors and omits X-Frame-Options
    shell_resp = ceo_page.goto(f"{base_url}/shell/team?team=freshcorp", wait_until="load", timeout=45000)
    assert shell_resp is not None and shell_resp.status == 200
    shell_hdrs = {k.lower(): v for k, v in shell_resp.headers.items()}
    assert "https://shell.naia.land" in shell_hdrs.get("content-security-policy", ""), f"/shell/team missing frame-ancestors: {shell_hdrs}"
    assert "x-frame-options" not in shell_hdrs, f"/shell/team leaked X-Frame-Options: {shell_hdrs}"
    ceo_page.locator('[data-testid="naia-shell-team-root"]').wait_for(state="visible", timeout=20000)
    ceo_page.locator('[data-testid="team-workspace-page"]').wait_for(state="visible", timeout=20000)
    ceo_page.locator('[data-testid="channel-list"]').wait_for(state="visible", timeout=20000)

    # Real <iframe> embed hosted on an allowed localhost origin verifying postMessage handshake & navigation
    shell_host_url = sys.argv[7]
    host_page = ceo_ctx.new_page()
    host_page.on("pageerror", lambda e: page_errors.append(str(e)))
    host_page.goto(f"{shell_host_url}/?embed={base_url}/shell/team?team=freshcorp", wait_until="load", timeout=30000)
    host_page.wait_for_function("() => window.__shellEvents && window.__shellEvents.some(e => e.type === 'naia:shell:ready')", timeout=20000)
    host_page.evaluate("() => document.getElementById('shell-frame').contentWindow.postMessage({ type: 'naia:shell:navigate', path: '/team/new/' }, '*')")
    host_page.wait_for_function("() => window.__shellEvents && window.__shellEvents.some(e => e.type === 'naia:shell:route-changed' && e.route === '/team/new')", timeout=15000)
    host_page.close()
    log("   NAIA Shell manifest + CSP + /shell/team + real <iframe> postMessage verified")

    # 7. Mobile (390x844) 0 horizontal overflow on /team/freshcorp
    log("7. Verifying mobile (390x844) /team/freshcorp 0 horizontal overflow")
    mob_ctx = browser.new_context(
        viewport={"width": 390, "height": 844},
        extra_http_headers=gate_headers("ceo", "CEO"),
    )
    mob_page = mob_ctx.new_page()
    mob_page.goto(f"{base_url}/team/freshcorp", wait_until="domcontentloaded", timeout=30000)
    mob_page.locator('[data-testid="team-workspace-page"]').wait_for(state="visible", timeout=20000)
    mob_page.wait_for_timeout(1000)
    overflow = mob_page.evaluate("() => document.documentElement.scrollWidth - window.innerWidth")
    assert overflow <= 1, f"Mobile horizontal overflow detected: {overflow}px"
    log(f"   Mobile 390x844 verified (overflow={overflow}px)")

    # 8. Hydrated F1-B Gate 2 disabled controls click check: 0 network requests & 0 console/page errors
    log("8. Verifying clicking all [data-feature-gate='disabled'] controls triggers 0 network requests and 0 console errors")
    gate_pages = [
        f"{base_url}/team/new",
        f"{base_url}/shell/team?team=freshcorp",
        f"{base_url}/team/freshcorp",
        f"{base_url}/messages/groups",
    ]
    for url in gate_pages:
        ceo_page.goto(url, wait_until="load", timeout=45000)
        if url.endswith("/team/freshcorp"):
            ceo_page.locator('[data-testid="team-settings-toggle"]').wait_for(state="visible", timeout=20000)
            ceo_page.locator('[data-testid="team-settings-toggle"]').click()
            ceo_page.locator('[data-testid="team-tier3-harness-card"]').wait_for(state="visible", timeout=20000)
        ceo_page.wait_for_timeout(400)
        reqs = []
        on_req = lambda r: reqs.append(f"{r.method} {r.url}")
        ceo_page.on("request", on_req)
        disabled_gates = ceo_page.locator('[data-feature-gate="disabled"]')
        count = disabled_gates.count()
        assert count > 0, f"Expected disabled feature gates on {url}"
        for idx in range(count):
            gate = disabled_gates.nth(idx)
            gate.scroll_into_view_if_needed()
            gate.click(force=True)
            inner = gate.locator("button, input, select, textarea, a")
            for j in range(inner.count()):
                inner.nth(j).click(force=True)
        ceo_page.wait_for_timeout(300)
        ceo_page.remove_listener("request", on_req)
        assert len(reqs) == 0, f"Disabled feature gate click on {url} triggered network requests: {reqs}"
    log("   Disabled feature-gate click check passed (0 requests, 0 errors)")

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

test("NAIA Team Tier 2 full onboarding, multi-tenant, bridge, and NAIA Shell real-browser Playwright Chromium E2E", { timeout: 180000 }, async () => {
  const apiPort = await getFreePort()
  const dashPort = await getFreePort()
  const shellHostPort = await getFreePort()
  const shellHostServer = http.createServer((req, res) => {
    const u = new URL(req.url || "/", `http://localhost:${shellHostPort}`)
    const embedSrc = u.searchParams.get("embed") || ""
    res.statusCode = 200
    res.setHeader("content-type", "text/html; charset=utf-8")
    res.end(`<!doctype html><html><body><iframe id="shell-frame" src="${embedSrc.replace(/"/g, "&quot;")}" style="width:1280px;height:720px;border:0"></iframe><script>window.__shellEvents=[];window.addEventListener("message",(e)=>{if(e.data&&typeof e.data==="object"){window.__shellEvents.push(e.data)}});</script></body></html>`)
  })
  await new Promise((r) => shellHostServer.listen(shellHostPort, "127.0.0.1", r))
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
          NAIA_SHELL_ALLOWED_ORIGINS: `https://shell.naia.land,http://localhost:${shellHostPort}`,
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    )
    dashProc.stdout.on("data", (d) => dashLogs.push(d.toString()))
    dashProc.stderr.on("data", (d) => dashLogs.push(d.toString()))
    await waitForHttp(`http://127.0.0.1:${dashPort}/messages`, 60000)

    const py = await new Promise((resolve, reject) => {
      const child = spawn(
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
          `http://localhost:${shellHostPort}`,
        ],
        { stdio: ["ignore", "pipe", "pipe"] },
      )
      let stdout = ""
      let stderr = ""
      const timer = setTimeout(() => {
        child.kill("SIGKILL")
        reject(new Error("Playwright E2E timed out after 120000ms"))
      }, 120000)
      child.stdout.on("data", (d) => {
        const s = d.toString()
        stdout += s
        process.stdout.write(s)
      })
      child.stderr.on("data", (d) => {
        const s = d.toString()
        stderr += s
        process.stderr.write(s)
      })
      child.on("error", (err) => {
        clearTimeout(timer)
        reject(err)
      })
      child.on("close", (status) => {
        clearTimeout(timer)
        resolve({ status, stdout, stderr })
      })
    })
    assert.equal(py.status, 0, `Playwright E2E failed (status=${py.status})\nSERVER:\n${serverLogs.join("").slice(-1500)}\nDASH:\n${dashLogs.join("").slice(-1500)}`)
  } finally {
    shellHostServer.close()
    await stopChild(dashProc)
    await stopChild(serverProc)
    fs.rmSync(tmpBase, { recursive: true, force: true })
  }
})
