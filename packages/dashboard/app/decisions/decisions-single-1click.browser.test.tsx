// NAIA Team decisions single-pill + 1-click approval — real Next.js Chrome browser UT.
//
// Boots the REAL dashboard (`next dev`) and drives system Chrome over CDP with
// fetch-level API mocks. Covers desktop 1366x768 + mobile 390x844:
// clicking `messenger-approval-badge-btn` / `mobile-sidebar-approval-badge-btn`
// in the chat header opens `DecisionsDrawer` in 1 single click (WorkspaceDrawer
// stays closed), and an approval card whose displayId === approvalCode shows
// exactly 1 amber copy pill (no duplicate ID pill, no <code> tag).
// NEVER a hand-written HTML replica.
//
// Runs only when `NAIA_BROWSER_UT=1` (and a Chrome binary exists); otherwise it
// passes vacuously. Screenshots + evidence.json go to
// `<repo>/node_modules/.jina-browser-ut/`.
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
const PORT = 3225;
const BASE = `http://127.0.0.1:${PORT}`;
const DEBUG_PORT = 9341;

const MESSENGER_CHANNELS = [
  { id: "work", name: "업무-요청", kind: "channel", visibility: "public", unread: 0 },
];
const MESSENGER_ROLES = {
  roles: [
    { id: "alpha", label: "알파" },
    { id: "jina", label: "지나" },
  ],
  assistantRoleId: "alpha",
};
const PORTAL_BODY = { sources: [{ name: "common", label: "공통" }] };
const DECISIONS_BODY = {
  pending: [
    {
      id: "channel-approval:MAIL-AAAAAA",
      decisionId: "MAIL-AAAAAA",
      kind: "approval",
      status: "pending",
      title: "UT 1-click approval",
      detail: "1. 제목: UT 1-click approval\n2. 요약: single-pill verification\n3. 문서: https://docs.example.test/d/ut\n4. 승인 코드:\nMAIL-AAAAAA",
      source: "messenger:업무-요청",
      path: null,
      url: null,
      actor: "alpha",
      method: "approval-code",
      createdAt: "2026-12-16T00:00:00.000Z",
      updatedAt: "2026-12-16T00:00:00.000Z",
    },
  ],
  history: [],
  counts: { total: 1, approvals: 1, workWaits: 0, publish: 0 },
  warnings: [],
};

const b64 = (obj: unknown) => Buffer.from(JSON.stringify(obj)).toString("base64");
// Stateful decisions mock: after POST .../resolve the GET feed flips to
// pending:[] + history:[approved] so live-approve -> history assertions hold.
const APPROVED_ITEM = {
  ...(DECISIONS_BODY.pending[0] as Record<string, unknown>),
  status: "approved",
  updatedAt: "2026-12-16T00:05:00.000Z",
};
const APPROVED_BODY = {
  pending: [],
  history: [APPROVED_ITEM],
  counts: { total: 0, approvals: 0, workWaits: 0, publish: 0 },
  warnings: [],
};
let decisionsResolved = false;
function mockFor(url: string, method: string): { code: number; body: string } | null {
  const u = new URL(url);
  const p = u.pathname;
  if (p.startsWith("/api/portal/decisions/") && p.endsWith("/resolve") && method === "POST") {
    decisionsResolved = true;
    return { code: 200, body: b64({ item: APPROVED_ITEM }) };
  }
  if (p.startsWith("/api/portal/messenger")) {
    const rest = p.slice("/api/portal/messenger".length);
    if (rest === "/me" && method === "GET") return { code: 200, body: b64({ id: "luke" }) };
    if (rest === "/channels" && method === "GET") return { code: 200, body: b64({ channels: MESSENGER_CHANNELS }) };
    if (rest === "/threads" && method === "GET") return { code: 200, body: b64({ threads: [] }) };
    if (rest.startsWith("/mentions")) return { code: 200, body: b64({ mentions: [] }) };
    if (rest.startsWith("/avatars")) return { code: 200, body: b64({ avatars: [] }) };
    if (rest.startsWith("/roles")) return { code: 200, body: b64(MESSENGER_ROLES) };
    if (/^\/channels\/[^/]+\/messages/.test(rest) && method === "GET") return { code: 200, body: b64({ messages: [] }) };
    if (/^\/channels\/[^/]+\/pins/.test(rest) && method === "GET") return { code: 200, body: b64({ pins: [] }) };
    if (rest.endsWith("/read") && method === "POST") return { code: 200, body: b64({ ok: true }) };
    if (rest === "/stream") return { code: 204, body: "" };
    return { code: 200, body: b64({ ok: true }) };
  }
  if (p === "/api/portal/decisions" && method === "GET") return { code: 200, body: b64(decisionsResolved ? APPROVED_BODY : DECISIONS_BODY) };
  if (p === "/api/portal" && method === "GET") return { code: 200, body: b64(PORTAL_BODY) };
  return null;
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
        title: document.title,
        url: location.href,
        body: document.body ? document.body.innerText.slice(0, 800) : null,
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

async function waitPortFree(port: number, timeoutMs: number): Promise<void> {
  const start = Date.now();
  for (;;) {
    let busy = false;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(3000) });
      busy = res.ok || res.status === 404;
    } catch { busy = false; }
    if (!busy) return;
    if (Date.now() - start > timeoutMs) {
      throw new Error(`another browser suite still holds :${port} (shared .next) — run browser suites one at a time`);
    }
    await sleep(10000);
  }
}

describe("decisions single-pill + 1-click approval (real Chrome browser UT)", () => {
  it("header ShieldCheck button opens DecisionsDrawer in 1 click; identical code/id shows exactly 1 pill", { timeout: 2400000 }, async () => {
    if (process.env.NAIA_BROWSER_UT !== "1") {
      console.log("skip: set NAIA_BROWSER_UT=1 to run the real Chrome browser UT");
      return;
    }
    const chrome = CHROME_CANDIDATES.find((p) => fs.existsSync(p));
    if (!chrome) {
      console.log("skip: no system Chrome binary found");
      return;
    }
    // Serialize with the other `next dev` browser suites sharing DASH_DIR/.next.
    await waitPortFree(3222, 1500000);
    await waitPortFree(3223, 1500000);
    await waitPortFree(3224, 1500000);
    fs.mkdirSync(OUT_DIR, { recursive: true });
    const checks: Array<{ name: string; ok: boolean; detail: string }> = [];
    const artifacts: string[] = [];
    const statusCodes: number[] = [];
    const check = (name: string, ok: unknown, detail = "") => {
      checks.push({ name, ok: Boolean(ok), detail: String(detail ?? "").slice(0, 300) });
      console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
    };
    const png = async (ws: CdpWs, name: string) => {
      const r = await ws.call("Page.captureScreenshot", { format: "png" });
      fs.writeFileSync(path.join(OUT_DIR, name), Buffer.from(r.data, "base64"));
      artifacts.push(name);
    };
    const countSel = (sel: string) => `async () => document.querySelectorAll(${JSON.stringify(sel)}).length`;

    const nextBin = path.join(DASH_DIR, "node_modules", ".bin", "next");
    const server = spawn(nextBin, ["dev", "-p", String(PORT), "--hostname", "127.0.0.1"], {
      cwd: DASH_DIR, stdio: ["ignore", "pipe", "pipe"],
    });
    let chromeProc: any = null;
    const evidence: any = { route: "/messages decisions single-pill 1-click", rendered: "real-nextjs", base: BASE, checks, artifacts };
    const debug: { pausedUrls: string[]; consoleErrors: string[]; httpErrors: string[] } = { pausedUrls: [], consoleErrors: [], httpErrors: [] };
    evidence.debug = debug;
    const freshPages: CdpWs[] = [];
    try {
      await waitServerReady(PORT, 300_000);
      try {
        const docRes = await fetch(`${BASE}/messages`);
        statusCodes.push(docRes.status);
      } catch { /* server ready already confirmed */ }
      const profile = path.join(OUT_DIR, ".chrome-profile-decisions-1click");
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
        freshPages.push(ws);
        await ws.call("Page.enable");
        await ws.call("Runtime.enable");
        await ws.call("Network.enable");
        await ws.call("Emulation.setDeviceMetricsOverride", {
          width: viewport[0], height: viewport[1],
          deviceScaleFactor: viewport[2], mobile: viewport[3],
        });
        ws.onEvent = async (m: any) => {
          if (m.method === "Fetch.requestPaused") {
            const { requestId, request } = m.params;
            if (debug.pausedUrls.length < 120) debug.pausedUrls.push(`${request.method} ${request.url}`);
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
          } else if (m.method === "Network.responseReceived") {
            const st = m.params?.response?.status;
            if (typeof st === "number") {
              statusCodes.push(st);
              if ((st < 200 || st >= 300) && debug.httpErrors.length < 20) {
                debug.httpErrors.push(`${st} ${m.params?.response?.url ?? "?"}`.slice(0, 300));
              }
            }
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
        await ws.call("Fetch.enable", {
          patterns: [{ urlPattern: "*api/portal*" }],
        });
        await ws.call("Page.navigate", { url: "about:blank" });
        await sleep(300);
        try {
          await ws.call("Storage.clearDataForOrigin", { origin: BASE, storageTypes: "local_storage" });
        } catch { /* older CDP: storage starts empty on a fresh profile anyway */ }
        await ws.call("Page.navigate", { url });
        return ws;
      };
      const click = async (ws: CdpWs, testId: string) => {
        const ok = await evaluate(ws, `async () => {
          const el = document.querySelector('[data-testid="${testId}"]');
          if (!el) return false;
          el.click();
          return true;
        }`);
        if (!ok) throw new Error(`click target missing: ${testId}`);
        await sleep(900);
      };
      const type = async (ws: CdpWs, testId: string, text: string) => {
      const ok = await evaluate(ws, `async () => {
        const el = document.querySelector('[data-testid="${testId}"]');
        if (!el) return false;
        el.focus();
        return true;
      }`);
      if (!ok) throw new Error(`type target missing: ${testId}`);
      await ws.call("Input.insertText", { text });
      await sleep(600);
    };
    const clickSel = async (ws: CdpWs, selector: string, label: string) => {
        const ok = await evaluate(ws, `async () => {
          const el = document.querySelector(${JSON.stringify(selector)});
          if (!el) return false;
          el.click();
          return true;
        }`);
        if (!ok) throw new Error(`click target missing: ${label}`);
        await sleep(900);
      };

      // ---------- desktop 1366x768 ----------
      {
        decisionsResolved = false;
        const ws = await attach(`${BASE}/messages`, [1366, 768, 1, false]);
        try {
          await waitFor(ws, `async () => document.querySelectorAll('[data-testid="channel-item"]').length >= 1`, 180000, "channels load");
          await sleep(800);
          await clickSel(ws, '[data-channel-id="work"]', "open work channel");
          await waitFor(ws, `async () => !!document.querySelector('[data-testid="workspace-drawer-toggle"]')`, 30000, "drawer toggle");

          // 1-click ShieldCheck button is always visible in the header.
          await waitFor(ws, `async () => !!document.querySelector('[data-testid="messenger-approval-badge-btn"]')`, 60000, "header approval button");
          check("desktop: header ShieldCheck 1-click button renders", await evaluate(ws, `async () => !!document.querySelector('[data-testid="messenger-approval-badge-btn"]')`));
          check("desktop: header button carries ShieldCheck icon", await evaluate(ws, `async () => !!document.querySelector('[data-testid="messenger-approval-badge-btn"] svg')`));
          check("desktop: header button shows pending count 1", await evaluate(ws, `async () => (document.querySelector('[data-testid="messenger-approval-badge-btn"]')?.textContent ?? "").includes("1")`));
          await png(ws, "decisions-1click-desktop-01-header.png");

          // 1 single click opens DecisionsDrawer directly.
          await click(ws, "messenger-approval-badge-btn");
          await waitFor(ws, `async () => !!document.querySelector('[data-testid="decisions-drawer"]')`, 30000, "decisions drawer opens");
          check("desktop: 1 click opens DecisionsDrawer", await evaluate(ws, `async () => !!document.querySelector('[data-testid="decisions-drawer"]')`));
          check("desktop: WorkspaceDrawer stays closed", await evaluate(ws, `async () => !document.querySelector('[data-testid="workspace-tab-schedule"]')`));

          // Identical code/id shows exactly 1 amber pill.
          const codePills = await evaluate(ws, countSel('[data-testid^="decision-copy-code-"]'));
          const idPills = await evaluate(ws, countSel('[data-testid="decision-copy-id-channel-approval:MAIL-AAAAAA"]'));
          const codeTags = await evaluate(ws, countSel('[data-testid="decisions-drawer"] code'));
          check("desktop: exactly 1 copyable code pill", codePills === 1, `codePills=${codePills}`);
          check("desktop: no duplicate ID pill when identical", idPills === 0, `idPills=${idPills}`);
          check("desktop: no redundant <code> tag", codeTags === 0, `codeTags=${codeTags}`);
          check("desktop: pill shows MAIL-AAAAAA", await evaluate(ws, `async () => (document.querySelector('[data-testid="decisions-drawer"]')?.textContent ?? "").includes("MAIL-AAAAAA")`));
          await png(ws, "decisions-1click-desktop-02-drawer.png");

          // Live-approve -> history + cross-surface refresh: type the approval
          // code, confirm, and the drawer must flip to history while the
          // header badge count clears without reload.
          await click(ws, "decision-approve-channel-approval:MAIL-AAAAAA");
          await waitFor(ws, `async () => !!document.querySelector('[data-testid="decision-channel-approval:MAIL-AAAAAA-confirm-input"]')`, 30000, "approval code confirm opens");
          await type(ws, "decision-channel-approval:MAIL-AAAAAA-confirm-input", "MAIL-AAAAAA");
          await click(ws, "decision-channel-approval:MAIL-AAAAAA-confirm-submit");
          await waitFor(ws, `async () => !!document.querySelector('[data-testid="decisions-drawer-history"]')`, 30000, "history section appears after approve");
          check("desktop: history section renders after approve", await evaluate(ws, `async () => !!document.querySelector('[data-testid="decisions-drawer-history"]')`));
          check("desktop: approved item leaves pending", await evaluate(ws, `async () => !document.querySelector('[data-testid="decision-row-channel-approval:MAIL-AAAAAA"]')`));
          check("desktop: history shows approved badge", await evaluate(ws, `async () => (document.querySelector('[data-testid="decisions-drawer-history"]')?.textContent ?? "").includes("MAIL-AAAAAA")`));
          check("desktop: header badge count clears after approve", await evaluate(ws, `async () => !(document.querySelector('[data-testid="messenger-approval-badge-btn"]')?.textContent ?? "").includes("1")`));
          await png(ws, "decisions-1click-desktop-03-approved-history.png");

          // WorkspaceDrawer 결재 tab reflects the same approval via the
          // cross-surface event (no manual refresh).
          await click(ws, "decisions-drawer-close");
          await click(ws, "workspace-drawer-toggle");
          await waitFor(ws, `async () => !!document.querySelector('[data-testid="workspace-tab-decisions"]')`, 30000, "workspace drawer tabs");
          await click(ws, "workspace-tab-decisions");
          await waitFor(ws, `async () => (document.body?.innerText ?? "").includes("approved")`, 30000, "workspace decisions show approved");
          check("desktop: workspace 결재 tab shows approved status", await evaluate(ws, `async () => (document.body?.innerText ?? "").includes("approved")`));
          await png(ws, "decisions-1click-desktop-04-workspace.png");
        } finally {
          try { await ws.call("Page.close"); } catch { /* ignore */ }
        }
      }

      // ---------- mobile 390x844 ----------
      {
        decisionsResolved = false;
        const ws = await attach(`${BASE}/messages`, [390, 844, 2, true]);
        try {
          await waitFor(ws, `async () => document.querySelectorAll('[data-testid="channel-item"]').length >= 1`, 180000, "mobile channels load");
          await sleep(800);
          await clickSel(ws, '[data-channel-id="work"]', "mobile open work channel");
          await waitFor(ws, `async () => !!document.querySelector('[data-testid="mobile-sidebar-approval-badge-btn"]')`, 60000, "mobile sidebar approval button");
          check("mobile: sidebar ShieldCheck 1-click button renders", await evaluate(ws, `async () => !!document.querySelector('[data-testid="mobile-sidebar-approval-badge-btn"]')`));
          check("mobile: sidebar button carries ShieldCheck icon", await evaluate(ws, `async () => !!document.querySelector('[data-testid="mobile-sidebar-approval-badge-btn"] svg')`));
          await png(ws, "decisions-1click-mobile-01-header.png");

          await click(ws, "mobile-sidebar-approval-badge-btn");
          await waitFor(ws, `async () => !!document.querySelector('[data-testid="decisions-drawer"]')`, 30000, "mobile decisions drawer opens");
          check("mobile: 1 click opens DecisionsDrawer", await evaluate(ws, `async () => !!document.querySelector('[data-testid="decisions-drawer"]')`));
          const mCodePills = await evaluate(ws, countSel('[data-testid^="decision-copy-code-"]'));
          const mIdPills = await evaluate(ws, countSel('[data-testid="decision-copy-id-channel-approval:MAIL-AAAAAA"]'));
          check("mobile: exactly 1 copyable code pill", mCodePills === 1, `codePills=${mCodePills}`);
          check("mobile: no duplicate ID pill when identical", mIdPills === 0, `idPills=${mIdPills}`);
          await png(ws, "decisions-1click-mobile-02-drawer.png");
        } finally {
          try { await ws.call("Page.close"); } catch { /* ignore */ }
        }
      }
    } catch (fatal: any) {
      evidence.fatal = String(fatal?.message ?? fatal).slice(0, 2000);
    } finally {
      for (const ws of freshPages) {
        try { (ws as any).close?.(); } catch { /* ignore */ }
      }
      if (chromeProc) chromeProc.kill("SIGKILL");
      server.kill("SIGTERM");
      await new Promise((r) => setTimeout(r, 1000));
      if (!server.killed) server.kill("SIGKILL");
      try {
        fs.rmSync(path.join(DASH_DIR, ".next"), { recursive: true, force: true });
      } catch { /* best effort only */ }
      evidence.pass = checks.length > 0 && checks.every((c) => c.ok) && !evidence.fatal;
      evidence.summary = { total: checks.length, pass: checks.filter((c) => c.ok).length, fail: checks.filter((c) => !c.ok).length };
      evidence.statusCodes = [...new Set(statusCodes)];
      evidence.execLog = checks.map((c) => `${c.ok ? "PASS" : "FAIL"} ${c.name}${c.detail ? ` — ${c.detail}` : ""}`).join("\n");
      evidence.screenshots = artifacts.map((f) => path.join(OUT_DIR, f));
      evidence.jsBundleGrepOnly = false;
      evidence.consoleErrors = debug.consoleErrors;
      try {
        fs.writeFileSync(path.join(OUT_DIR, "evidence.json"), JSON.stringify(evidence, null, 2) + "\n");
      } catch { /* best effort only */ }
      console.log(`browser UT evidence: ${evidence.summary.pass}/${evidence.summary.total} pass${evidence.fatal ? ` fatal=${evidence.fatal.slice(0, 200)}` : ""}`);
      console.log(`console errors: ${debug.consoleErrors.length}`);
    }
    assert.ok(checks.length > 0 || evidence.fatal, "browser UT must record checks");
    assert.ok(!evidence.fatal, `browser UT fatal: ${evidence.fatal ?? ""}`);
    assert.equal(debug.consoleErrors.length, 0, `zero console errors required, got: ${JSON.stringify(debug.consoleErrors).slice(0, 600)}`);
    for (const c of checks) assert.ok(c.ok, `browser UT check failed: ${c.name} — ${c.detail}`);
  });
});
