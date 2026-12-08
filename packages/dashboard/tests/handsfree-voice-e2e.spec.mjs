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
import sys
import urllib.request
from playwright.sync_api import sync_playwright

base_url = sys.argv[1]
api_url = sys.argv[2]
gate_secret = sys.argv[3]
agent_token = sys.argv[4]

page_errors = []
http_5xx = []

def log(msg):
    print(f"[HANDSFREE-VOICE-E2E] {msg}", flush=True)

def http_req(url, method="GET", headers=None, payload=None):
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    hdrs = dict(headers or {})
    if data is not None:
        hdrs.setdefault("Content-Type", "application/json")
    req = urllib.request.Request(url, data=data, headers=hdrs, method=method)
    with urllib.request.urlopen(req, timeout=15) as resp:
        return resp.status, json.loads(resp.read().decode("utf-8"))

MOCK_VOICE_INIT_SCRIPT = """
(() => {
  const srInstances = [];
  class MockSpeechRecognition {
    constructor() {
      this.lang = '';
      this.continuous = false;
      this.interimResults = false;
      this.onresult = null;
      this.onerror = null;
      this.onend = null;
      this.started = false;
      this.stopped = false;
      this.aborted = false;
      srInstances.push(this);
    }
    start() { this.started = true; }
    stop() { this.stopped = true; }
    abort() { this.aborted = true; }
  }
  window.SpeechRecognition = MockSpeechRecognition;
  window.webkitSpeechRecognition = MockSpeechRecognition;

  const spoken = [];
  let cancelCount = 0;
  let resumeCount = 0;
  class MockUtterance {
    constructor(text) {
      this.text = text;
      this.lang = '';
      this.volume = 1;
      this.rate = 1;
      this.onend = null;
      this.onerror = null;
    }
  }
  window.SpeechSynthesisUtterance = MockUtterance;
  Object.defineProperty(window, 'speechSynthesis', {
    configurable: true,
    value: {
      speaking: false,
      pending: false,
      paused: false,
      speak(u) {
        spoken.push(u);
        if (u.text === ' ' && u.volume === 0) return;
        this.speaking = true;
      },
      cancel() {
        cancelCount += 1;
        this.speaking = false;
      },
      resume() { resumeCount += 1; },
    },
  });

  let wakeLockReleases = 0;
  let wakeLockRequests = 0;
  Object.defineProperty(navigator, 'wakeLock', {
    configurable: true,
    value: {
      async request() {
        wakeLockRequests += 1;
        return {
          released: false,
          async release() { wakeLockReleases += 1; },
          addEventListener() {},
        };
      },
    },
  });

  window.__voiceMock = {
    get srInstances() { return srInstances; },
    get spoken() { return spoken; },
    get cancelCount() { return cancelCount; },
    get resumeCount() { return resumeCount; },
    get wakeLockRequests() { return wakeLockRequests; },
    get wakeLockReleases() { return wakeLockReleases; },
    emitResult(idx, finalText, interimText) {
      const inst = srInstances[idx ?? (srInstances.length - 1)];
      const results = [];
      if (finalText) results.push({ isFinal: true, 0: { transcript: finalText } });
      if (interimText) results.push({ isFinal: false, 0: { transcript: interimText } });
      inst.onresult && inst.onresult({ resultIndex: 0, results });
    },
    emitEnd(idx) {
      const inst = srInstances[idx ?? (srInstances.length - 1)];
      inst.onend && inst.onend();
    },
    finishLastUtterance() {
      const u = spoken[spoken.length - 1];
      window.speechSynthesis.speaking = false;
      u && u.onend && u.onend();
    },
  };
})();
"""

def gate_headers(account_key="ceo", display_name="CEO"):
    return {
        "x-naia-gate-secret": gate_secret,
        "x-ax-account-key": account_key,
        "x-ax-user": display_name,
        "Origin": base_url,
    }

with sync_playwright() as p:
    # Bootstrap fresh team & voice test channel
    st, _ = http_req(
        f"{base_url}/api/portal/teams",
        method="POST",
        headers=gate_headers("ceo", "CEO"),
        payload={"name": "VoiceTest", "slug": "voicetest", "execution_mode": "local_bridge", "preset": "product"},
    )
    assert st == 201, f"Team bootstrap failed: {st}"
    st, ch_created = http_req(
        f"{base_url}/api/portal/messenger/channels",
        method="POST",
        headers=gate_headers("ceo", "CEO"),
        payload={"name": "음성테스트", "kind": "channel", "visibility": "public"},
    )
    assert st in (200, 201), f"Channel create failed: {st} {ch_created}"
    target_ch = ch_created["channel"]["id"] if "channel" in ch_created else ch_created["id"]

    browser = p.chromium.launch(headless=True)
    ctx = browser.new_context(
        viewport={"width": 390, "height": 844},
        extra_http_headers=gate_headers("ceo", "CEO"),
    )
    ctx.add_init_script(MOCK_VOICE_INIT_SCRIPT)
    page = ctx.new_page()
    page.on("pageerror", lambda err: page_errors.append(str(err)))
    page.on("response", lambda r: http_5xx.append(f"{r.status} {r.url}") if r.status >= 500 else None)

    log(f"1. Opening /messages/{target_ch} on mobile 390x844")
    page.goto(f"{base_url}/messages/{target_ch}", wait_until="domcontentloaded")
    page.wait_for_selector('[data-testid="voice-handsfree-btn"]', timeout=30000)

    # Verify composer touch targets >= 44x44px
    rec_box = page.locator('[data-testid="voice-record-btn"]').bounding_box()
    hf_box = page.locator('[data-testid="voice-handsfree-btn"]').bounding_box()
    assert rec_box and rec_box["width"] >= 44 and rec_box["height"] >= 44, f"voice-record-btn too small: {rec_box}"
    assert hf_box and hf_box["width"] >= 44 and hf_box["height"] >= 44, f"voice-handsfree-btn too small: {hf_box}"
    log(f"   Composer targets OK: record={rec_box['width']:.0f}x{rec_box['height']:.0f}, handsfree={hf_box['width']:.0f}x{hf_box['height']:.0f}")

    # Test continuous dictation across 3 forced onend boundaries + interim flush
    log("2. Testing continuous dictation across 3 onend boundaries")
    page.locator('[data-testid="voice-record-btn"]').click()
    page.wait_for_selector('[data-testid="voice-stt-bar"]', timeout=5000)
    page.evaluate("() => { window.__voiceMock.emitResult(null, '첫 문장', '중간 말끝'); window.__voiceMock.emitEnd(); }")
    page.wait_for_function("() => window.__voiceMock.srInstances.length >= 2", timeout=5000)
    page.evaluate("() => { window.__voiceMock.emitResult(null, '둘째 문장', ''); window.__voiceMock.emitEnd(); }")
    page.wait_for_function("() => window.__voiceMock.srInstances.length >= 3", timeout=5000)
    page.evaluate("() => { window.__voiceMock.emitResult(null, '셋째 문장', ''); window.__voiceMock.emitEnd(); }")
    page.wait_for_function("() => window.__voiceMock.srInstances.length >= 4", timeout=5000)
    draft_val = page.locator('[data-testid="composer-input"]').input_value()
    assert "첫 문장" in draft_val and "중간 말끝" in draft_val and "둘째 문장" in draft_val and "셋째 문장" in draft_val, f"lost words: {draft_val}"
    sr_count_after_dict = page.evaluate("() => window.__voiceMock.srInstances.length")
    assert sr_count_after_dict >= 4, f"expected >=4 SR instances after 3 restarts, got {sr_count_after_dict}"
    page.locator('[data-testid="voice-stt-stop"]').click()
    log(f"   Continuous dictation verified ({sr_count_after_dict} SR instances, draft='{draft_val}')")

    # Open hands-free overlay
    log("3. Opening Hands-Free Voice Overlay on 390x844")
    page.locator('[data-testid="voice-handsfree-btn"]').click()
    page.wait_for_selector('[data-testid="handsfree-voice-overlay"]', timeout=5000)

    # Verify iOS unlock utterance (" ", volume=0) fired synchronously on click
    unlock_ok = page.evaluate("() => window.__voiceMock.spoken.some(u => u.text === ' ' && u.volume === 0)")
    assert unlock_ok, "iOS silent unlock utterance was not spoken on open click"

    # Verify 112x112px main button (>= 96px) & 0px horizontal overflow
    main_box = page.locator('[data-testid="handsfree-main-btn"]').bounding_box()
    assert main_box and main_box["width"] >= 96 and main_box["height"] >= 96, f"main btn too small: {main_box}"
    overflow = page.evaluate("() => document.documentElement.scrollWidth - window.innerWidth")
    assert overflow <= 0, f"horizontal overflow detected: {overflow}px"
    log(f"   Main button={main_box['width']:.0f}x{main_box['height']:.0f}, overflow={overflow}px")

    # Emit speech & tap 1-tap Send ("지금 전송")
    log("4. Testing hands-free Send -> Agent Reply -> Auto TTS -> Barge-in")
    page.evaluate("() => window.__voiceMock.emitResult(null, '핸즈프리 테스트 질문입니다', '')")
    page.wait_for_selector('[data-testid="handsfree-clear-btn"]', timeout=3000)
    assert "지금 전송" in page.locator('[data-testid="handsfree-main-hint"]').inner_text()
    page.locator('[data-testid="handsfree-main-btn"]').click()

    # Wait until WAITING_REPLY
    page.wait_for_function("() => document.querySelector('[data-testid=\"handsfree-voice-overlay\"]')?.getAttribute('data-voice-state') === 'WAITING_REPLY'", timeout=10000)

    # Post an agent reply into target_ch via agent token
    http_req(
        f"{api_url}/api/portal/messenger/channels/{target_ch}/messages",
        method="POST",
        headers={"X-AX-Agent-Token": agent_token},
        payload={"body": "네, 핸즈프리 음성 응답이 정상 도착했습니다."},
    )

    # Wait for SPEAKING state & verify speechSynthesis.speak was called with agent reply
    page.wait_for_function("() => document.querySelector('[data-testid=\"handsfree-voice-overlay\"]')?.getAttribute('data-voice-state') === 'SPEAKING'", timeout=15000)
    spoken_texts = page.evaluate("() => window.__voiceMock.spoken.map(u => u.text)")
    assert any("핸즈프리 음성 응답이 정상 도착했습니다" in t for t in spoken_texts), f"agent reply not spoken: {spoken_texts}"
    log(f"   Auto-TTS verified: {spoken_texts[-1]}")

    # Barge-in 1-tap during SPEAKING -> cancel() + LISTENING
    cancels_before = page.evaluate("() => window.__voiceMock.cancelCount")
    page.locator('[data-testid="handsfree-main-btn"]').click()
    page.wait_for_function("() => document.querySelector('[data-testid=\"handsfree-voice-overlay\"]')?.getAttribute('data-voice-state') === 'LISTENING'", timeout=5000)
    cancels_after = page.evaluate("() => window.__voiceMock.cancelCount")
    assert cancels_after > cancels_before, "Barge-in did not call speechSynthesis.cancel()"
    log("   Barge-in verified (cancel + LISTENING resumed)")

    # visibilitychange(hidden) -> PAUSED + WakeLock release
    page.evaluate("""() => {
      Object.defineProperty(document, 'hidden', { configurable: true, value: true });
      document.dispatchEvent(new Event('visibilitychange'));
    }""")
    page.wait_for_function("() => document.querySelector('[data-testid=\"handsfree-voice-overlay\"]')?.getAttribute('data-voice-state') === 'PAUSED'", timeout=5000)
    wl_releases = page.evaluate("() => window.__voiceMock.wakeLockReleases")
    assert wl_releases >= 1, f"WakeLock was not released on visibilitychange(hidden): {wl_releases}"
    log(f"   visibilitychange(hidden) -> PAUSED + WakeLock released ({wl_releases})")

    # Close overlay cleanly
    page.locator('[data-testid="handsfree-close-btn"]').click()
    page.wait_for_selector('[data-testid="handsfree-voice-overlay"]', state="detached", timeout=5000)

    ctx.close()
    browser.close()

print("E2E_SUMMARY:" + json.dumps({"page_errors": page_errors, "http_5xx": http_5xx}), flush=True)
if page_errors or http_5xx:
    sys.exit(1)
`

test("Mobile Hands-Free Voice Conversation Mode real-browser Playwright Chromium E2E", { timeout: 180000 }, async () => {
  const apiPort = await getFreePort()
  const dashPort = await getFreePort()
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "naia-voice-e2e-"))
  const dataDir = path.join(tmpBase, "data")
  const xdgDir = path.join(tmpBase, "xdg")
  const gateSecretFile = path.join(tmpBase, "gate-secret")
  const tokensFile = path.join(tmpBase, "agent-tokens.json")
  const gateSecret = crypto.randomBytes(16).toString("hex")
  const agentToken = "e2e-voice-agent-token"
  const sha256 = (s) => crypto.createHash("sha256").update(s).digest("hex")

  fs.mkdirSync(path.join(dataDir, "docs"), { recursive: true })
  fs.mkdirSync(xdgDir, { recursive: true })
  fs.writeFileSync(gateSecretFile, gateSecret + "\n", { mode: 0o600 })
  fs.writeFileSync(
    tokensFile,
    JSON.stringify({ [sha256(agentToken)]: "voicebot" }),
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
          NAIA_MESSENGER_ROLES: "voicebot:음성봇",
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
      ["-c", PLAYWRIGHT_SCENARIO, `http://127.0.0.1:${dashPort}`, `http://127.0.0.1:${apiPort}`, gateSecret, agentToken],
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
