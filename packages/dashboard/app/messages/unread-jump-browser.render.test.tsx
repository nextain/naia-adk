// AX Messenger mobile unread badge jump UX — real Next.js Chrome browser UT.
//
// This test boots the REAL dashboard (`next dev`) and drives system Chrome over
// CDP with Fetch-level `/api/portal/messenger/*` mocks (24 channels so sidebar
// scrolling is genuine). It NEVER tests a hand-written HTML replica.
//
// Runs only when `NAIA_BROWSER_UT=1` (and a Chrome binary exists); otherwise it
// passes vacuously so the default suite stays fast. Screenshots + evidence.json
// go to `<repo>/node_modules/.jina-browser-ut/`.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DASH_DIR = path.resolve(HERE, "..", "..");
const REPO_ROOT = path.resolve(HERE, "..", "..", "..", "..");
const OUT_DIR = path.join(REPO_ROOT, "node_modules", ".jina-browser-ut");
const CHROME_CANDIDATES = ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium"];
const PORT = 3221;
const BASE = `http://127.0.0.1:${PORT}`;
const DEBUG_PORT = 9336;

// ---- fixtures: 24 channels (scroll required), mentions-only channel, unread thread ----
const ids = ["ch-read", ...Array.from({ length: 23 }, (_, i) => `ch-${String(i + 1).padStart(2, "0")}`)];
const channels = ids.map((id, i) => ({
  id,
  name: id === "ch-read" ? "읽음-입장" : `채널-${String(i).padStart(2, "0")}`,
  kind: "channel",
  visibility: "public",
  unread: id === "ch-20" ? 2 : id === "ch-23" ? 5 : 0,
  unread_mentions_count: id === "ch-10" ? 3 : 0,
}));
const threads = [
  {
    id: "th-1", channel_id: "ch-05", title: "스레드-미읽음", body: "스레드 본문",
    author_id: "owner", owner_agent_id: null, reply_count: 2,
    last_activity_at: 1797297009995, unread: 4,
  },
  {
    id: "th-2", channel_id: "ch-05", title: "스레드-읽음", body: "읽은 스레드",
    author_id: "owner", owner_agent_id: null, reply_count: 0,
    last_activity_at: 1797297009995, unread: 0,
  },
];
const msgFor = (ch: string) => ({
  id: `m-${ch}`, channel_id: ch, author_id: "owner", author_kind: "human",
  body: `${ch} 본문입니다`, created_at: "2026-12-15T10:00:00.000Z",
  reply_to_id: null, thread_root_id: null, reactions: [], attachments: [] as unknown[],
});
const threadRoot = {
  id: "th-1", channel_id: "ch-05", author_id: "owner", author_kind: "human",
  body: "스레드 본문", thread_title: "스레드-미읽음",
  created_at: "2026-12-15T09:00:00.000Z",
  reply_to_id: null, thread_root_id: null, reactions: [], attachments: [] as unknown[],
};
const threadReply = {
  id: "th-1-r1", channel_id: "ch-05", author_id: "coder", author_kind: "agent",
  body: "스레드 답글", created_at: "2026-12-15T09:30:00.000Z",
  reply_to_id: "th-1", thread_root_id: "th-1", reactions: [], attachments: [] as unknown[],
};

const b64 = (obj: unknown) => Buffer.from(JSON.stringify(obj)).toString("base64");
function mockFor(url: string, method: string): { code: number; body: string } | null {
  const u = new URL(url);
  const p = u.pathname;
  const pre = "/api/portal/messenger";
  if (!p.startsWith(pre)) return null;
  const rest = p.slice(pre.length);
  if (rest === "/channels" && method === "GET") return { code: 200, body: b64({ channels }) };
  if (rest === "/threads" && method === "GET") return { code: 200, body: b64({ threads }) };
  if (rest.startsWith("/mentions")) return { code: 200, body: b64({ mentions: [] }) };
  if (rest.startsWith("/avatars")) return { code: 200, body: b64({ avatars: [] }) };
  if (rest.startsWith("/roles")) return { code: 200, body: b64({ roles: [], assistantRoleId: null }) };
  if (/^\/channels\/[^/]+\/threads\/[^/]+\/messages/.test(rest) && method === "GET")
    return { code: 200, body: b64({ root: threadRoot, messages: [threadReply] }) };
  if (/^\/channels\/[^/]+\/messages/.test(rest) && method === "GET") {
    const ch = decodeURIComponent(rest.split("/")[2]);
    return { code: 200, body: b64({ messages: [msgFor(ch)] }) };
  }
  if (/^\/channels\/[^/]+\/pins/.test(rest) && method === "GET") return { code: 200, body: b64({ pins: [] }) };
  if (rest.endsWith("/read") && method === "POST") return { code: 200, body: b64({ ok: true }) };
  if (rest === "/stream") return { code: 204, body: "" };
  return { code: 200, body: b64({ ok: true }) };
}

// ---- minimal CDP client ----
let cdpId = 0;
type CdpWs = any;
function connect(url: string): Promise<CdpWs> {
  return new Promise((resolve, reject) => {
    const ws: any = new WebSocket(url, { maxPayload: 256 * 1024 * 1024 });
    const pending = new Map<number, { res: (v: any) => void; rej: (e: any) => void }>();
    ws.on("message", (raw: any) => {
      let m: any;
      try { m = JSON.parse(raw.toString()); } catch { return; }
      if (m.id !== undefined && pending.has(m.id)) {
        const { res, rej } = pending.get(m.id)!;
        pending.delete(m.id);
        if (m.error) rej(new Error(`CDP: ${m.error.message}`));
        else res(m.result);
      } else if (ws.onEvent) {
        ws.onEvent(m);
      }
    });
    ws.on("open", () => {
      ws.call = (method: string, params: any = {}) => new Promise((res, rej) => {
        const id = ++cdpId;
        pending.set(id, { res, rej });
        ws.send(JSON.stringify({ id, method, params }));
      });
      resolve(ws);
    });
    ws.on("error", reject);
  });
}

async function evaluate(ws: CdpWs, fnSource: string): Promise<any> {
  const r = await ws.call("Runtime.evaluate", {
    expression: `(${fnSource})()`,
    awaitPromise: true,
    returnByValue: true,
  });
  if (r.exceptionDetails) throw new Error(`eval failed: ${JSON.stringify(r.exceptionDetails).slice(0, 400)}`);
  return (r as any).result?.value;
}

async function waitFor(ws: CdpWs, fnSource: string, timeoutMs: number, label: string): Promise<any> {
  const start = Date.now();
  for (;;) {
    const v = await evaluate(ws, fnSource).catch(() => null);
    if (v) return v;
    if (Date.now() - start > timeoutMs) {
      const snap = await evaluate(ws, `async () => ({
        channels: document.querySelectorAll('[data-testid="channel-item"]').length,
        title: document.title,
        body: document.body ? document.body.innerHTML.slice(0, 1500) : null,
      })`).catch(() => null);
      throw new Error(`timeout waiting: ${label} snapshot=${JSON.stringify(snap)}`);
    }
    await new Promise((r) => setTimeout(r, 250));
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitServerReady(port: number, timeoutMs: number): Promise<void> {
  const start = Date.now();
  for (;;) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/messages`);
      if (res.ok || res.status === 404) return;
    } catch { /* not up yet */ }
    if (Date.now() - start > timeoutMs) throw new Error(`dev server not ready on :${port}`);
    await sleep(2000);
  }
}

describe("mobile unread badge jump UX (real Chrome browser UT)", () => {
  it("floating controls + Option A highlight + header one-tap jump", { timeout: 600_000 }, async () => {
    if (process.env.NAIA_BROWSER_UT !== "1") {
      console.log("skip: set NAIA_BROWSER_UT=1 to run the real Chrome browser UT");
      return;
    }
    const chrome = CHROME_CANDIDATES.find((p) => fs.existsSync(p));
    if (!chrome) {
      console.log("skip: no system Chrome binary found");
      return;
    }
    fs.mkdirSync(OUT_DIR, { recursive: true });
    const checks: Array<{ name: string; ok: boolean; detail: string }> = [];
    const artifacts: string[] = [];
    const statusCodes: number[] = [];
    const check = (name: string, ok: unknown, detail = "") => {
      checks.push({ name, ok: Boolean(ok), detail: String(detail ?? "").slice(0, 300) });
      console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
    };
    const rect = (sel: string) => `(async () => {
      const el = document.querySelector('${sel}');
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.x, y: r.y, w: r.width, h: r.height, vw: window.innerWidth, vh: window.innerHeight };
    })`;
    const png = async (ws: CdpWs, name: string) => {
      const r = await ws.call("Page.captureScreenshot", { format: "png" });
      fs.writeFileSync(path.join(OUT_DIR, name), Buffer.from(r.data, "base64"));
      artifacts.push(name);
    };

    const nextBin = path.join(DASH_DIR, "node_modules", ".bin", "next");
    const server = spawn(nextBin, ["dev", "-p", String(PORT), "--hostname", "127.0.0.1"], {
      cwd: DASH_DIR, stdio: ["ignore", "pipe", "pipe"],
    });
    let chromeProc: any = null;
    const evidence: any = { route: "/messages", rendered: "real-nextjs", base: BASE, checks, artifacts };
    const debug: { pausedUrls: string[]; consoleErrors: string[]; probe?: string } = { pausedUrls: [], consoleErrors: [] };
    evidence.debug = debug;
    try {
      await waitServerReady(PORT, 300_000);
      try {
        const docRes = await fetch(`${BASE}/messages`);
        statusCodes.push(docRes.status);
      } catch { /* server ready already confirmed */ }
      const profile = path.join(OUT_DIR, ".chrome-profile");
      fs.rmSync(profile, { recursive: true, force: true });
      chromeProc = spawn(chrome, [
        "--headless", "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage",
        `--remote-debugging-port=${DEBUG_PORT}`, `--user-data-dir=${profile}`, "about:blank",
      ], { stdio: "ignore" });
      await sleep(1500);

      const newPage = async () => {
        const res = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/new`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ url: "about:blank" }),
        });
        if (!res.ok) throw new Error(`target create failed: ${res.status}`);
        const t: any = await res.json();
        return t.webSocketDebuggerUrl as string;
      };
      const attach = async (url: string, viewport: [number, number, number, boolean]) => {
        const ws: CdpWs = await connect(await newPage());
        await ws.call("Page.enable");
        await ws.call("Runtime.enable");
        await ws.call("Emulation.setDeviceMetricsOverride", {
          width: viewport[0], height: viewport[1],
          deviceScaleFactor: viewport[2], mobile: viewport[3],
        });
        ws.onEvent = async (m: any) => {
          if (m.method === "Fetch.requestPaused") {
            const { requestId, request } = m.params;
            if (debug.pausedUrls.length < 60) debug.pausedUrls.push(`${request.method} ${request.url}`);
            try {
              const mock = mockFor(request.url, request.method);
              if (mock) {
                statusCodes.push(mock.code);
                await ws.call("Fetch.fulfillRequest", {
                  requestId, responseCode: mock.code,
                  responseHeaders: [{ name: "Content-Type", value: "application/json" }],
                  body: mock.body,
                });
              } else {
                await ws.call("Fetch.continueRequest", { requestId });
              }
            } catch { /* target gone */ }
          } else if (m.method === "Runtime.consoleAPICalled" && m.params?.type === "error") {
            if (debug.consoleErrors.length < 20) {
              debug.consoleErrors.push((m.params.args ?? []).map((a: any) => a.value ?? a.description ?? "?").join(" ").slice(0, 300));
            }
          } else if (m.method === "Runtime.exceptionThrown") {
            if (debug.consoleErrors.length < 20) {
              debug.consoleErrors.push(String(m.params?.exceptionDetails?.text ?? "exception").slice(0, 300));
            }
          }
        };
        await ws.call("Fetch.enable", { patterns: [{ urlPattern: "*api/portal/messenger*", requestStage: "Request" }] });
        await ws.call("Page.navigate", { url });
        try {
          const probe: any = await ws.call("Runtime.evaluate", { expression: "1+1", returnByValue: true });
          debug.probe = JSON.stringify(probe).slice(0, 300);
        } catch (e: any) {
          debug.probe = `probeError: ${String(e?.message ?? e).slice(0, 200)}`;
        }
        return ws;
      };

      // ---------- mobile 390x844 ----------
      const m: CdpWs = await attach(`${BASE}/messages`, [390, 844, 2, true]);
      try {
        await waitFor(m, `async () => document.querySelectorAll('[data-testid="channel-item"]').length >= 24`, 180000, "24 channels");
        await waitFor(m, `async () => !!document.querySelector('[data-testid="channel-threads-toggle-ch-05"]')`, 60000, "thread toggle");
        await sleep(1200);
        evidence.nextjs = await evaluate(m, `async () => ({
          nextStatic: document.querySelectorAll('script[src*="/_next/static"]').length,
          url: location.href
        })`);

        const controls = await evaluate(m, rect('[data-testid="unread-jump-controls"]'));
        const groups = await evaluate(m, rect('[data-testid="sidebar-groups-nav-link"]'));
        const countText = await evaluate(m, `async () => document.querySelector('[data-testid="unread-jump-count"]')?.textContent`);
        const prevBox = await evaluate(m, rect('[data-testid="unread-jump-prev"]'));
        const nextBox = await evaluate(m, rect('[data-testid="unread-jump-next"]'));
        const noOverflow = await evaluate(m, `async () => document.documentElement.scrollWidth <= document.documentElement.clientWidth`);
        const overlap = controls && groups && !(controls.x + controls.w <= groups.x || groups.x + groups.w <= controls.x || controls.y + controls.h <= groups.y || groups.y + groups.h <= controls.y);
        const pillsClass = await evaluate(m, `async () => document.querySelector('[data-testid="unread-jump-controls"]')?.className ?? ""`);
        const footer = await evaluate(m, rect('[data-testid="sidebar-pwa-footer"]'));

        check("mobile: controls visible", !!controls);
        check("mobile: count pill = 4", countText?.trim() === "4", `got ${JSON.stringify(countText)}`);
        check("mobile: prev touch >= 44px", prevBox && prevBox.w >= 44 && prevBox.h >= 44, JSON.stringify(prevBox));
        check("mobile: next touch >= 44px", nextBox && nextBox.w >= 44 && nextBox.h >= 44, JSON.stringify(nextBox));
        check("mobile: zero overlap with groups bar", !overlap);
        const footerOverlap = controls && footer && !(controls.x + controls.w <= footer.x || footer.x + footer.w <= controls.x || controls.y + controls.h <= footer.y || footer.y + footer.h <= controls.y);
        check("mobile: zero overlap with pwa footer", !footerOverlap, footer ? "footer present" : "no footer");
        check(
          "mobile: controls lifted above footer(s)",
          footer ? /bottom-28/.test(pillsClass) : /bottom-14/.test(pillsClass),
          footer ? `footer present, ${String(pillsClass).slice(0, 120)}` : String(pillsClass).slice(0, 120),
        );
        check("mobile: no horizontal overflow", noOverflow === true);
        await png(m, "mobile-01-list.png");

        // Option A: collapse ch-05 threads, then step -> auto-expand + highlight, no navigation.
        await evaluate(m, `async () => { document.querySelector('[data-testid="channel-threads-toggle-ch-05"]')?.click(); return true; }`);
        await sleep(400);
        const collapsed = await evaluate(m, `async () => document.querySelector('[data-testid="channel-threads-toggle-ch-05"]')?.getAttribute('aria-expanded')`);
        check("mobile: threads collapsed before jump", collapsed === "false", `aria-expanded=${collapsed}`);
        await evaluate(m, `async () => { document.querySelector('[data-testid="unread-jump-next"]')?.click(); return true; }`);
        const hl = await waitFor(m, `async () => {
          const el = document.querySelector('[data-testid="sidebar-thread-item-th-1"][data-unread-highlighted="true"]');
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return { inView: r.bottom > 0 && r.top < window.innerHeight, expanded: document.querySelector('[data-testid="channel-threads-toggle-ch-05"]')?.getAttribute('aria-expanded'), path: location.pathname };
        }`, 8000, "thread auto-expand + highlight");
        check("mobile: collapsed thread auto-expanded", hl.expanded === "true", `aria-expanded=${hl.expanded}`);
        check("mobile: thread scrolled into view", hl.inView === true);
        check("mobile: Option A stays on list (no navigation)", hl.path === "/messages", hl.path);
        await png(m, "mobile-02-highlight-thread.png");

        // Step to bottom off-screen channel ch-23 (3 more next clicks), stays on list.
        for (let i = 0; i < 3; i++) {
          await evaluate(m, `async () => { document.querySelector('[data-testid="unread-jump-next"]')?.click(); return true; }`);
          await sleep(900);
        }
        const ch23 = await evaluate(m, `async () => {
          const el = document.querySelector('[data-channel-id="ch-23"][data-unread-highlighted="true"]');
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return { inView: r.bottom > 0 && r.top < window.innerHeight, path: location.pathname };
        }`);
        check("mobile: bottom channel scrolled + highlighted", !!ch23 && ch23.inView === true, JSON.stringify(ch23));
        check("mobile: still no navigation after steps", !!ch23 && ch23.path === "/messages", ch23?.path);
        await png(m, "mobile-03-highlight-bottom.png");

        // Enter read channel -> header one-tap button visible, no header overflow.
        await evaluate(m, `async () => { document.querySelector('[data-channel-id="ch-read"]')?.click(); return true; }`);
        const hdrBtn = await waitFor(m, `async () => {
          const el = document.querySelector('[data-testid="mobile-next-unread-btn"]');
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return { text: el.textContent, visible: r.width > 0 && r.height > 0 };
        }`, 15000, "header jump button");
        check("mobile chat: header one-tap button visible", !!hdrBtn && hdrBtn.visible === true, JSON.stringify(hdrBtn));
        const hdrOverflow = await evaluate(m, `async () => {
          const h = document.querySelector('[data-testid="mobile-next-unread-btn"]')?.closest('header');
          return h ? h.scrollWidth <= h.clientWidth : null;
        }`);
        check("mobile chat: header zero overflow", hdrOverflow === true, `overflow=${hdrOverflow}`);
        const pageOverflow = await evaluate(m, `async () => document.documentElement.scrollWidth <= document.documentElement.clientWidth`);
        check("mobile chat: page zero horizontal overflow", pageOverflow === true);
        await png(m, "mobile-04-chat-header.png");

        // One-tap jump -> thread th-1 (first other unread target).
        await evaluate(m, `async () => { document.querySelector('[data-testid="mobile-next-unread-btn"]')?.click(); return true; }`);
        const inThread = await waitFor(m, `async () => {
          const el = document.querySelector('[data-testid="thread-main-view"]');
          return el ? { path: location.pathname } : null;
        }`, 15000, "thread view after header jump");
        check("mobile: header jump navigates to first unread (thread view)", !!inThread && inThread.path.includes("ch-05"), JSON.stringify(inThread));
        await png(m, "mobile-05-thread-view.png");

        // In thread view: header button again -> next unread channel ch-10.
        const threadHdrBtn = await waitFor(m, `async () => {
          const el = document.querySelector('[data-testid="thread-main-view"] [data-testid="mobile-next-unread-btn"]');
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return { text: el.textContent, visible: r.width > 0 && r.height > 0 };
        }`, 15000, "thread header jump button");
        check("mobile thread: header one-tap button visible", !!threadHdrBtn && threadHdrBtn.visible === true, JSON.stringify(threadHdrBtn));
        await evaluate(m, `async () => { document.querySelector('[data-testid="thread-main-view"] [data-testid="mobile-next-unread-btn"]')?.click(); return true; }`);
        const inCh10 = await waitFor(m, `async () => location.pathname.includes('ch-10') ? { path: location.pathname } : null`, 15000, "channel ch-10 after thread header jump");
        check("mobile: thread header jump navigates cleanly to ch-10", !!inCh10, JSON.stringify(inCh10));
        await png(m, "mobile-06-after-thread-jump.png");
      } finally {
        try { m.close(); } catch { /* already closed */ }
      }

      // ---------- desktop 1366x768 ----------
      const d: CdpWs = await attach(`${BASE}/messages`, [1366, 768, 1, false]);
      try {
        await waitFor(d, `async () => document.querySelectorAll('[data-testid="channel-item"]').length >= 24`, 120000, "desktop channels");
        await sleep(1200);
        const dControls = await evaluate(d, rect('[data-testid="unread-jump-controls"]'));
        const dGroups = await evaluate(d, rect('[data-testid="sidebar-groups-nav-link"]'));
        const dOverlap = dControls && dGroups && !(dControls.x + dControls.w <= dGroups.x || dGroups.x + dGroups.w <= dControls.x || dControls.y + dControls.h <= dGroups.y || dGroups.y + dGroups.h <= dControls.y);
        check("desktop: controls visible above Gruppen bar", !!dControls && !dOverlap, JSON.stringify({ dControls, dOverlap }));
        await evaluate(d, `async () => { document.querySelector('[data-channel-id="ch-read"]')?.click(); return true; }`);
        const dHidden = await waitFor(d, `async () => {
          const el = document.querySelector('[data-testid="mobile-next-unread-btn"]');
          if (!el) return null;
          return { display: getComputedStyle(el).display };
        }`, 15000, "desktop header button hidden");
        check("desktop: mobile-next-unread-btn hidden (sm:hidden)", !!dHidden && dHidden.display === "none", JSON.stringify(dHidden));
        await png(d, "desktop-01.png");
      } finally {
        try { d.close(); } catch { /* already closed */ }
      }
    } catch (fatal: any) {
      evidence.fatal = String(fatal?.message ?? fatal).slice(0, 2000);
    } finally {
      if (chromeProc) chromeProc.kill("SIGKILL");
      server.kill("SIGTERM");
      await new Promise((r) => setTimeout(r, 1000));
      if (!server.killed) server.kill("SIGKILL");
      // Remove gitignored dev-server output this test generated so `tsc --noEmit`
      // never sees stale `.next/types` validators.
      try {
        fs.rmSync(path.join(DASH_DIR, ".next"), { recursive: true, force: true });
      } catch { /* best effort only */ }
      evidence.pass = checks.length > 0 && checks.every((c) => c.ok) && !evidence.fatal;
      evidence.summary = { total: checks.length, pass: checks.filter((c) => c.ok).length, fail: checks.filter((c) => !c.ok).length };
      evidence.statusCodes = [...new Set(statusCodes)];
      evidence.execLog = checks.map((c) => `${c.ok ? "PASS" : "FAIL"} ${c.name}${c.detail ? ` — ${c.detail}` : ""}`).join("\n");
      evidence.screenshots = artifacts.map((f) => path.join(OUT_DIR, f));
      evidence.jsBundleGrepOnly = false;
      try {
        fs.writeFileSync(path.join(OUT_DIR, "evidence.json"), JSON.stringify(evidence, null, 2) + "\n");
      } catch { /* best effort only */ }
      console.log(`browser UT evidence: ${evidence.summary.pass}/${evidence.summary.total} pass${evidence.fatal ? ` fatal=${evidence.fatal.slice(0, 200)}` : ""}`);
    }
    assert.ok(checks.length > 0 || evidence.fatal, "browser UT must record checks");
    assert.ok(!evidence.fatal, `browser UT fatal: ${evidence.fatal ?? ""}`);
    for (const c of checks) assert.ok(c.ok, `browser UT check failed: ${c.name} — ${c.detail}`);
  });
});
