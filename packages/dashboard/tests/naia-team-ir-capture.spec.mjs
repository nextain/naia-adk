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
const IR_SC_DIR = process.env.IR_SCREENSHOT_DIR || path.join(REPO_ROOT, "docs", "common", "ir-sc")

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
      try {
        child.kill("SIGKILL")
      } catch {}
      resolve()
    }, 5000)
    child.once("exit", () => {
      clearTimeout(timer)
      resolve()
    })
    try {
      child.kill("SIGTERM")
    } catch {
      clearTimeout(timer)
      resolve()
    }
  })
}

function readPngDimensions(filePath) {
  const buf = fs.readFileSync(filePath)
  assert.ok(buf.length >= 24, `PNG too small: ${filePath}`)
  assert.equal(buf.toString("ascii", 1, 4), "PNG", `Not a valid PNG: ${filePath}`)
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
    bytes: buf.length,
  }
}

const PLAYWRIGHT_CAPTURE_SCRIPT = String.raw`
import json
import os
import sys
from playwright.sync_api import sync_playwright

base_url = sys.argv[1]
out_dir = sys.argv[2]
gate_secret = sys.argv[3]
slug = sys.argv[4]
os.makedirs(out_dir, exist_ok=True)

console_errors = []
page_errors = []
http_5xx = []
captured = []

def attach_listeners(page):
    def on_console(msg):
        if msg.type != "error":
            return
        loc_url = (msg.location or {}).get("url", "")
        if loc_url.endswith("/api/ax-messenger/status"):
            return
        console_errors.append(f"{msg.text} ({loc_url})" if loc_url else msg.text)

    page.on("console", on_console)
    page.on("pageerror", lambda err: page_errors.append(str(err)))
    page.on("response", lambda res: http_5xx.append(f"{res.status} {res.url}") if res.status >= 500 else None)

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)

    # Desktop 1440x900 light/ko context
    desktop_ctx = browser.new_context(
        viewport={"width": 1440, "height": 900},
        color_scheme="light",
        locale="ko-KR",
        extra_http_headers={
            "x-naia-gate-secret": gate_secret,
            "x-naia-gate-verified": "1",
            "x-ax-account-key": "alice",
            "x-ax-user": "Alice",
            "x-ax-role": "admin",
        },
    )
    page = desktop_ctx.new_page()
    attach_listeners(page)

    # 1. /team/new — 5-second Team Onboarding Wizard
    page.goto(f"{base_url}/team/new", wait_until="domcontentloaded", timeout=30000)
    page.wait_for_selector('[data-testid="team-create-form"]', timeout=20000)
    onboarding_text = page.locator("body").inner_text()
    assert "내 PC 연결 (기본)" in onboarding_text, "Expected user-friendly local mode label on /team/new"
    assert "24시간 팀 서버 (온프레미스)" in onboarding_text, "Expected user-friendly on-prem mode label on /team/new"
    assert "Track A" not in onboarding_text, "Unexpected internal term 'Track A' on /team/new"
    assert "Track B" not in onboarding_text, "Unexpected internal term 'Track B' on /team/new"
    page.locator('input[type="text"]').nth(0).fill("넥스테인 AX 스튜디오")
    page.locator('input[type="text"]').nth(1).fill("nextain-ax-demo")
    page.wait_for_timeout(600)
    sc1 = os.path.join(out_dir, "01-team-onboarding-wizard.png")
    page.screenshot(path=sc1, full_page=False)
    captured.append(sc1)

    # 2. /team/{slug} — Full-width Messenger + Workspace DocPreview
    page.goto(f"{base_url}/team/{slug}", wait_until="domcontentloaded", timeout=30000)
    page.wait_for_selector('[data-testid="team-workspace-page"]', timeout=20000)
    page.wait_for_selector('[data-testid="messenger"]', timeout=20000)
    page.wait_for_selector('[data-testid="channel-item"]', timeout=20000)
    if not page.locator('[data-testid="workspace-drawer"]').is_visible():
        page.locator('[data-testid="workspace-drawer-toggle"]').click()
    page.locator('[data-testid="workspace-drawer"]').wait_for(state="visible", timeout=10000)
    page.wait_for_timeout(400)
    common_folder = page.locator('[data-testid="workspace-doc-folder"]', has_text="common")
    if common_folder.count() > 0:
        common_folder.first.click()
        page.wait_for_timeout(400)
    roadmap_item = page.locator('[data-testid="workspace-doc-item"]', has_text="naia-team-roadmap.md")
    roadmap_item.first.wait_for(state="visible", timeout=10000)
    roadmap_item.first.click()
    edit_btn = page.locator('[data-testid="doc-preview-edit-btn"]')
    edit_btn.wait_for(state="visible", timeout=10000)
    assert edit_btn.is_visible(), "Expected doc-preview-edit-btn to be visible after opening naia-team-roadmap.md"
    page.wait_for_function(
        """() => {
            const drawer = document.querySelector('[data-testid="workspace-drawer"]');
            const text = drawer ? drawer.textContent || '' : '';
            return text.includes('NAIA Team 2026 Q4 로드맵') && text.includes('단일 크레딧 과금 + 7일 유예');
        }""",
        timeout=10000,
    )
    drawer_text = page.locator('[data-testid="workspace-drawer"]').inner_text()
    assert "NAIA Team 2026 Q4 로드맵" in drawer_text, "Expected seeded roadmap title in DocPreview"
    assert "단일 크레딧 과금 + 7일 유예" in drawer_text, "Expected seeded roadmap body in DocPreview"
    page.wait_for_timeout(300)
    sc2 = os.path.join(out_dir, "02-team-workspace-messenger.png")
    page.screenshot(path=sc2, full_page=False)
    captured.append(sc2)

    # 3. /team/{slug} — Admin Settings Panel (Bridge CLI pool, Cross-Review, Invites, Billing Grace)
    page.locator('[data-testid="team-settings-toggle"]').click()
    page.wait_for_selector('[data-testid="team-admin-routing-panel"]', timeout=15000)
    page.wait_for_selector('[data-testid="team-bridge-pool-card"]', timeout=15000)
    page.wait_for_selector('[data-testid="team-billing-card"]', timeout=15000)
    page.wait_for_function(
        """() => {
            const pool = document.querySelector('[data-testid="team-bridge-pool-card"]');
            const billing = document.querySelector('[data-testid="team-billing-card"]');
            return Boolean(
                pool && pool.textContent && pool.textContent.includes('workstation-seoul-01') &&
                billing && billing.textContent && billing.textContent.includes('유예')
            );
        }""",
        timeout=15000,
    )
    page.locator('[data-testid="team-invite-create-btn"]').click()
    page.wait_for_timeout(500)
    sc3 = os.path.join(out_dir, "03-team-admin-bridge-billing.png")
    page.screenshot(path=sc3, full_page=False)
    captured.append(sc3)
    desktop_ctx.close()

    # 4. Mobile 390x844 PWA Messenger (enlarged mobile font, For Me 1-tap button, voice button)
    mobile_ctx = browser.new_context(
        viewport={"width": 390, "height": 844},
        is_mobile=True,
        has_touch=True,
        color_scheme="light",
        locale="ko-KR",
        extra_http_headers={
            "x-naia-gate-secret": gate_secret,
            "x-naia-gate-verified": "1",
            "x-ax-account-key": "alice",
            "x-ax-user": "Alice",
            "x-ax-role": "admin",
        },
    )
    mpage = mobile_ctx.new_page()
    attach_listeners(mpage)
    mpage.goto(f"{base_url}/team/{slug}", wait_until="domcontentloaded", timeout=30000)
    mpage.wait_for_selector('[data-testid="messenger"]', timeout=20000)
    mpage.wait_for_selector('[data-testid="channel-item"]', timeout=15000)
    if not mpage.locator('[data-testid="header-mentions-btn"]').is_visible():
        mpage.locator('[data-testid="channel-item"]').first.click()
    mpage.wait_for_selector('[data-testid="header-mentions-btn"]', state="visible", timeout=15000)
    mpage.wait_for_timeout(500)
    settings_box = mpage.locator('[data-testid="team-settings-toggle"]').bounding_box()
    assert settings_box is not None, "Expected team-settings-toggle bounding box on mobile"
    assert settings_box["height"] <= 36, f"team-settings-toggle wrapped on 390px mobile: height={settings_box['height']}"
    sc4 = os.path.join(out_dir, "04-team-mobile-pwa.png")
    mpage.screenshot(path=sc4, full_page=False)
    captured.append(sc4)
    mobile_ctx.close()

    browser.close()

result = {
    "console_errors": console_errors,
    "page_errors": page_errors,
    "http_5xx": http_5xx,
    "captured": captured,
    "mobile_settings_toggle_height": settings_box["height"],
}
print("IR_CAPTURE_JSON:" + json.dumps(result, ensure_ascii=False), flush=True)
if console_errors or page_errors or http_5xx:
    sys.exit(1)
`

test("NAIA Team live browser IR screenshot capture (4 real PNGs, 0 errors)", { timeout: 180000 }, async () => {
  const apiPort = await getFreePort()
  const dashPort = await getFreePort()
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "naia-team-ir-sc-"))
  const dataDir = path.join(tmpBase, "data")
  const xdgDir = path.join(tmpBase, "xdg")
  const gateSecretFile = path.join(tmpBase, "gate-secret")
  const gateSecret = crypto.randomBytes(16).toString("hex")
  fs.mkdirSync(dataDir, { recursive: true })
  fs.mkdirSync(xdgDir, { recursive: true })
  fs.writeFileSync(gateSecretFile, gateSecret + "\n", { mode: 0o600 })
  fs.mkdirSync(IR_SC_DIR, { recursive: true })

  let serverProc = null
  let dashProc = null
  const serverLogs = []
  const dashLogs = []

  try {
    fs.mkdirSync(path.join(dataDir, "docs", "common"), { recursive: true })
    fs.writeFileSync(
      path.join(dataDir, "docs", "common", "naia-team-roadmap.md"),
      [
        "# NAIA Team 2026 Q4 로드맵",
        "",
        "## 핵심 목표",
        "- 5초 팀 테넌트 온보딩 (`www.naia.land/team/{slug}`)",
        "- `NAIA Bridge` PC·온프레미스 2트랙 실행 (기존 정액 구독 CLI 자동 감지)",
        "- 3층(전략)·2층 개발·2층 교차 공급사 리뷰 자동 배정",
        "- 단일 크레딧 과금 + 7일 유예 + 데이터 100% 보존",
        "",
        "## 진행 현황",
        "1. 메신저 + 워크스페이스 문서 인라인 편집 완료",
        "2. 모바일 PWA 글씨 확대 및 `나에게 온 메시지` 1탭 버튼 반영",
        "3. 관리자 콘솔 Bridge 풀·초대·과금 카드 연결 완료",
      ].join("\n") + "\n",
      "utf8",
    )

    serverProc = spawn(
      process.execPath,
      ["--import", "tsx", "packages/server/src/cli.ts", "serve", "--host", "127.0.0.1", "--port", String(apiPort), "--root", dataDir],
      {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          XDG_RUNTIME_DIR: xdgDir,
          NAIA_MESSENGER_ENABLED: "1",
          NAIA_MESSENGER_ROLES: "jina:지나,minho:민호,naia:나이아",
          NAIA_MESSENGER_DB: path.join(dataDir, "messenger.db"),
          NAIA_MESSENGER_WAKE_SPOOL_DIR: path.join(dataDir, "wake-spool"),
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    )
    serverProc.stdout.on("data", (d) => serverLogs.push(d.toString()))
    serverProc.stderr.on("data", (d) => serverLogs.push(d.toString()))

    await waitForHttp(`http://127.0.0.1:${apiPort}/api/health`, 20000)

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

    await waitForHttp(`http://127.0.0.1:${dashPort}/team/new`, 60000)

    // Seed real team tenant, Bridge node (cross-provider agy + claude), custom domain, grace billing, and Korean messages via dashboard proxy
    const apiBase = `http://127.0.0.1:${dashPort}`
    const aliceHeaders = {
      "content-type": "application/json",
      origin: apiBase,
      "x-naia-gate-secret": gateSecret,
      "x-naia-gate-verified": "1",
      "x-ax-account-key": "alice",
      "x-ax-user": "Alice",
      "x-ax-role": "admin",
    }
    const slug = "nextain-studio"

    const createRes = await fetch(`${apiBase}/api/portal/teams`, {
      method: "POST",
      headers: aliceHeaders,
      body: JSON.stringify({
        name: "넥스테인 AX 스튜디오",
        slug,
        execution_mode: "local_bridge",
        preset: "product",
      }),
    })
    assert.equal(createRes.status, 201, `Team create failed: ${await createRes.clone().text()}`)
    const createdTeam = await createRes.json()

    const pairRes = await fetch(`${apiBase}/api/portal/teams/${slug}/bridge/pair`, {
      method: "POST",
      headers: aliceHeaders,
      body: JSON.stringify({
        pairing_token: createdTeam.pairing_token,
        node_name: "workstation-seoul-01",
        host_os: "linux",
        mode: "local_bridge",
        cli_pool: [
          { cli: "agy", models: ["gemini-4"] },
          { cli: "claude", models: ["claude-sonnet-4"] },
        ],
      }),
    })
    assert.equal(pairRes.status, 201, `Bridge pair failed: ${await pairRes.clone().text()}`)

    const settingsRes = await fetch(`${apiBase}/api/portal/teams/${slug}/settings`, {
      method: "PATCH",
      headers: aliceHeaders,
      body: JSON.stringify({
        custom_domain: "ax.nextain.io",
      }),
    })
    assert.equal(settingsRes.status, 200, `Team settings patch failed: ${await settingsRes.clone().text()}`)

    const billingRes = await fetch(`${apiBase}/api/portal/teams/${slug}/billing/sync`, {
      method: "POST",
      headers: aliceHeaders,
      body: JSON.stringify({
        credit_balance: 1000,
      }),
    })
    assert.equal(billingRes.status, 200, `Billing sync failed: ${await billingRes.clone().text()}`)

    // Seed realistic Korean messages in the first channel (including an @alice mention for the mobile For Me badge)
    const chRes = await fetch(`${apiBase}/api/portal/messenger/channels`, { headers: aliceHeaders })
    const chData = await chRes.json()
    const channels = Array.isArray(chData) ? chData : (chData?.items || chData?.channels || [])
    const firstChannelId = channels[0]?.id
    assert.ok(firstChannelId, `Expected at least 1 default messenger channel, got: ${JSON.stringify(chData)}`)
    const encodedCh = encodeURIComponent(firstChannelId)

    await fetch(`${apiBase}/api/portal/messenger/channels/${encodedCh}/messages`, {
      method: "POST",
      headers: aliceHeaders,
      body: JSON.stringify({
        body: "NAIA Bridge(workstation-seoul-01) 연결 완료했습니다. agy + claude 교차 공급사 리뷰 모드가 자동 활성화되었습니다.",
      }),
    })
    await fetch(`${apiBase}/api/portal/messenger/channels/${encodedCh}/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: apiBase,
        "x-naia-gate-secret": gateSecret,
        "x-naia-gate-verified": "1",
        "x-ax-account-key": "jina",
        "x-ax-user": "Jina",
      },
      body: JSON.stringify({
        body: "@alice 오른쪽 워크스페이스 문서(naia-team-roadmap.md) 초안 업데이트했습니다. 확인 후 승인 부탁드립니다!",
      }),
    })

    const py = spawnSync(
      "python3",
      ["-c", PLAYWRIGHT_CAPTURE_SCRIPT, `http://127.0.0.1:${dashPort}`, IR_SC_DIR, gateSecret, slug],
      { encoding: "utf8", timeout: 120000 },
    )

    if (py.stdout) process.stdout.write(py.stdout)
    if (py.stderr) process.stderr.write(py.stderr)

    assert.equal(
      py.status,
      0,
      `Playwright IR capture failed (exit=${py.status}).\n--- SERVER LOGS ---\n${serverLogs.join("").slice(-1500)}\n--- DASHBOARD LOGS ---\n${dashLogs.join("").slice(-1500)}`,
    )

    const markerLine = (py.stdout || "").split(/\r?\n/).find((l) => l.startsWith("IR_CAPTURE_JSON:"))
    assert.ok(markerLine, "Missing IR_CAPTURE_JSON output from Playwright runner")
    const summary = JSON.parse(markerLine.slice("IR_CAPTURE_JSON:".length))
    assert.deepEqual(summary.console_errors, [], `Expected 0 console.error, got: ${JSON.stringify(summary.console_errors)}`)
    assert.deepEqual(summary.page_errors, [], `Expected 0 pageerror, got: ${JSON.stringify(summary.page_errors)}`)
    assert.deepEqual(summary.http_5xx, [], `Expected 0 HTTP 5xx, got: ${JSON.stringify(summary.http_5xx)}`)
    assert.ok(
      typeof summary.mobile_settings_toggle_height === "number" && summary.mobile_settings_toggle_height <= 36,
      `Expected mobile team-settings-toggle height <= 36, got: ${summary.mobile_settings_toggle_height}`,
    )

    const expectedFiles = [
      { name: "01-team-onboarding-wizard.png", width: 1440, height: 900 },
      { name: "02-team-workspace-messenger.png", width: 1440, height: 900 },
      { name: "03-team-admin-bridge-billing.png", width: 1440, height: 900 },
      { name: "04-team-mobile-pwa.png", width: 390, height: 844 },
    ]
    for (const item of expectedFiles) {
      const fullPath = path.join(IR_SC_DIR, item.name)
      assert.ok(fs.existsSync(fullPath), `Missing screenshot: ${fullPath}`)
      const meta = readPngDimensions(fullPath)
      assert.ok(meta.bytes > 20 * 1024, `Screenshot too small (${meta.bytes} bytes <= 20KB): ${item.name}`)
      assert.equal(meta.width, item.width, `Unexpected width for ${item.name}`)
      assert.equal(meta.height, item.height, `Unexpected height for ${item.name}`)
    }
  } finally {
    await stopChild(dashProc)
    await stopChild(serverProc)
    fs.rmSync(tmpBase, { recursive: true, force: true })
  }
})
