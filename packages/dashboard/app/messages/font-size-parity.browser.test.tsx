// Font-size 1:1 parity — real Next.js Chrome browser UT.
//
// Boots the REAL dashboard (`next dev`) and drives system Chrome over CDP with
// fetch-level API mocks. Verifies at 1366x768 + 390x844 under md (16px) and
// 3xl (24px): html root font-size === --naia-body-font-size === msg-body,
// sidebar channel name >= 0.875x body, workspace card title >= 0.75x body,
// and zero horizontal page overflow (scrollWidth <= clientWidth + 2).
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
const PORT = 3224;
const BASE = `http://127.0.0.1:${PORT}`;
const DEBUG_PORT = 9340;

const REV = `"${"a".repeat(64)}"`;
const PERSONAL_BODY = {
  user: "ut-user",
  userLabel: "UT",
  revision: REV,
  warnings: [],
  items: [
    { id: "ut-p1", title: "UT 개인 검진", start: "2026-12-14", end: "2026-12-14", allDay: true, memo: "" },
  ],
};
const COMPANY_BODY = {
  from: "2026-12-01",
  to: "2026-12-31",
  items: [
    {
      id: "company:md:ut1",
      title: "UT 전사 회의",
      startDate: "2026-12-16",
      endDate: "2026-12-16",
      startTime: "09:00",
      endTime: "10:00",
      role: "ut",
      status: "확정",
      sourceDocPath: "common/alpha/schedule.md",
      kind: "company",
    },
  ],
};
const SCHEDULE_LEDGER_BODY = {
  items: [
    {
      id: "ut-s1",
      title: "UT 지나 점검",
      role: "jina",
      status: "open",
      dueDate: "2026-12-16",
      overdue: false,
      note: "",
      resultLinks: [],
      scheduleType: "once",
      scheduleScope: "agent",
    },
  ],
  roles: ["jina"],
};
const WORK_LEDGER_BODY = {
  items: [
    {
      id: "ut-w1",
      title: "UT 작업 카드",
      role: "jina",
      status: "in_progress",
      dueDate: "2026-12-17",
      overdue: false,
      note: "UT 배포 전 체크리스트",
      quote: "UT 사용자 원문",
      sourceUrl: "https://example.com/spec",
      resultLinks: [],
      humanAction: "UT 승인 필요",
      createdAt: "2026-12-15T00:00:00.000Z",
      scheduleType: "once",
      scheduleScope: "agent",
    },
  ],
  roles: ["jina"],
  summary: {
    total: 1,
    waiting: 0,
    open: 0,
    in_progress: 1,
    waiting_human: 0,
    escalated_human: 0,
    interrupted: 0,
    review_pending: 0,
    done: 0,
    dropped: 0,
    processing: 0,
    byGroup: {
      jina: { total: 1, inProgress: 1, pending: 0, interrupted: 0, done: 0 },
    },
  },
};
const DECISIONS_BODY = {
  pending: [{ id: "ut-dec-1", title: "UT 결재 요청", status: "pending", kind: "approval" }],
  history: [],
  counts: { total: 1, pending: 1 },
};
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
const UT_MESSAGE = {
  id: "ut-m1",
  channel_id: "work",
  author_id: "luke",
  author_kind: "human",
  body: "UT 글자 크기 측정 본문",
  created_at: "2026-12-16T00:00:00.000Z",
};
const PORTAL_BODY = { sources: [{ name: "common", label: "공통" }] };

const b64 = (obj: unknown) => Buffer.from(JSON.stringify(obj)).toString("base64");
function mockFor(url: string, method: string): { code: number; body: string } | null {
  const u = new URL(url);
  const p = u.pathname;
  if (p.startsWith("/api/portal/messenger")) {
    const rest = p.slice("/api/portal/messenger".length);
    if (rest === "/me" && method === "GET") return { code: 200, body: b64({ id: "luke" }) };
    if (rest === "/channels" && method === "GET") return { code: 200, body: b64({ channels: MESSENGER_CHANNELS }) };
    if (rest === "/threads" && method === "GET") return { code: 200, body: b64({ threads: [] }) };
    if (rest.startsWith("/mentions")) return { code: 200, body: b64({ mentions: [] }) };
    if (rest.startsWith("/avatars")) return { code: 200, body: b64({ avatars: [] }) };
    if (rest.startsWith("/roles")) return { code: 200, body: b64(MESSENGER_ROLES) };
    if (/^\/channels\/[^/]+\/messages/.test(rest) && method === "GET") return { code: 200, body: b64({ messages: [UT_MESSAGE] }) };
    if (/^\/channels\/[^/]+\/pins/.test(rest) && method === "GET") return { code: 200, body: b64({ pins: [] }) };
    if (rest.endsWith("/read") && method === "POST") return { code: 200, body: b64({ ok: true }) };
    if (rest === "/stream") return { code: 204, body: "" };
    return { code: 200, body: b64({ ok: true }) };
  }
  if (p === "/api/portal/ledger" && method === "GET") {
    if (u.searchParams.get("view") === "due") return { code: 200, body: b64(SCHEDULE_LEDGER_BODY) };
    return { code: 200, body: b64(WORK_LEDGER_BODY) };
  }
  if (p === "/api/portal/schedule/company" && method === "GET") return { code: 200, body: b64(COMPANY_BODY) };
  if (p === "/api/portal/decisions" && method === "GET") return { code: 200, body: b64(DECISIONS_BODY) };
  if (p === "/api/portal/folder" && method === "GET") {
    const folderPath = u.searchParams.get("path") ?? "";
    if (!folderPath) return { code: 200, body: b64({ folders: ["UT폴더"], files: [] }) };
    return { code: 200, body: b64({ folders: [], files: [{ name: "ut.md", path: "UT폴더/ut.md", title: "UT 문서" }] }) };
  }
  if (p === "/api/portal" && method === "GET") return { code: 200, body: b64(PORTAL_BODY) };
  if (p === "/schedule-personal" && method === "GET") return { code: 200, body: b64(PERSONAL_BODY) };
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

describe("font-size 1:1 parity (real Chrome browser UT)", () => {
  it("verifies root === body, channel/title scale, zero overflow at md + 3xl (desktop + mobile)", { timeout: 2400000 }, async () => {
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
    await waitPortFree(3221, 1500000);
    await waitPortFree(3222, 1500000);
    await waitPortFree(3223, 1500000);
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
    const hasText = (t: string) => `async () => (document.body ? document.body.innerText.includes(${JSON.stringify(t)}) : false)`;
    const noOverflow2 = `async () => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 2`;
    const fontPx = (sel: string, prop = "fontSize") => `async () => {
      const el = document.querySelector(${JSON.stringify(sel)});
      if (!el) return null;
      return getComputedStyle(el).${prop};
    }`;

    const nextBin = path.join(DASH_DIR, "node_modules", ".bin", "next");
    const server = spawn(nextBin, ["dev", "-p", String(PORT), "--hostname", "127.0.0.1"], {
      cwd: DASH_DIR, stdio: ["ignore", "pipe", "pipe"],
    });
    let chromeProc: any = null;
    const evidence: any = { route: "/messages font-size 1:1 parity", rendered: "real-nextjs", base: BASE, checks, artifacts };
    const debug: { pausedUrls: string[]; consoleErrors: string[]; httpErrors: string[] } = { pausedUrls: [], consoleErrors: [], httpErrors: [] };
    evidence.debug = debug;
    const freshPages: CdpWs[] = [];
    try {
      await waitServerReady(PORT, 300_000);
      try {
        const docRes = await fetch(`${BASE}/messages`);
        statusCodes.push(docRes.status);
      } catch { /* server ready already confirmed */ }
      const profile = path.join(OUT_DIR, ".chrome-profile-fontsize");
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
      const attach = async (url: string, viewport: [number, number, number, boolean], seedStep: string) => {
        const ws: CdpWs = await connect(await newPage());
        freshPages.push(ws);
        await ws.call("Page.addScriptToEvaluateOnNewDocument", {
          source: `(() => { try { localStorage.setItem("naia-adk-font-size", ${JSON.stringify(seedStep)}); } catch {} })()`,
        });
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
          patterns: [{ urlPattern: "*api/portal*" }, { urlPattern: "*/schedule-personal*" }],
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

      const numPx = (v: unknown) => (typeof v === "string" ? Number(v.replace("px", "")) : NaN);
      const runCase = async (
        tag: string,
        viewport: [number, number, number, boolean],
        seedStep: string,
        expectedPx: string,
        shot: string,
      ) => {
        const ws = await attach(`${BASE}/messages`, viewport, seedStep);
        try {
          await waitFor(ws, `async () => document.querySelectorAll('[data-testid="channel-item"]').length >= 1`, 180000, `${tag} channels load`);
          const rootFs = await evaluate(ws, fontPx("html"));
          check(`${tag}: root font-size === ${expectedPx}`, rootFs === expectedPx, String(rootFs));
          const bodyVar = await evaluate(ws, `async () => getComputedStyle(document.documentElement).getPropertyValue("--naia-body-font-size").trim()`);
          check(`${tag}: --naia-body-font-size === ${expectedPx}`, bodyVar === expectedPx, String(bodyVar));

          await clickSel(ws, '[data-channel-id="work"]', `${tag} open work channel`);
          await waitFor(ws, `async () => !!document.querySelector('[data-testid="msg-body"]')`, 60000, `${tag} message body renders`);
          const bodyFs = await evaluate(ws, fontPx('[data-testid="msg-body"]'));
          check(`${tag}: msg-body computed === ${expectedPx}`, bodyFs === expectedPx, String(bodyFs));

          const chanFs = await evaluate(ws, fontPx('[data-channel-id="work"] span.truncate'));
          const chanRatio = numPx(chanFs) / numPx(expectedPx);
          check(`${tag}: channel name ratio >= 0.875`, chanRatio >= 0.875, `${chanFs} / ${expectedPx}`);

          await waitFor(ws, `async () => !!document.querySelector('[data-testid="workspace-drawer-toggle"]')`, 30000, `${tag} drawer toggle`);
          await sleep(800);
          await click(ws, "workspace-drawer-toggle");
          await click(ws, "workspace-tab-work");
          await waitFor(ws, hasText("UT 작업 카드"), 60000, `${tag} work items`);
          const titleFs = await evaluate(ws, fontPx('[data-testid="workspace-work-card-toggle-ut-w1"] .line-clamp-2'));
          const titleRatio = numPx(titleFs) / numPx(expectedPx);
          check(`${tag}: work card title ratio >= 0.75`, titleRatio >= 0.75, `${titleFs} / ${expectedPx}`);
          if (seedStep === "3xl") {
            check(`${tag}: channel name >= 21px`, numPx(chanFs) >= 21, String(chanFs));
            check(`${tag}: work card title >= 18px`, numPx(titleFs) >= 18, String(titleFs));
          }
          check(`${tag}: no horizontal overflow`, (await evaluate(ws, noOverflow2)) === true);
          await png(ws, shot);
        } finally {
          try { await ws.call("Page.close"); } catch { /* ignore */ }
        }
      };

      await runCase("desktop-md", [1366, 768, 1, false], "md", "16px", "fontsize-desktop-md.png");
      await runCase("desktop-3xl", [1366, 768, 1, false], "3xl", "24px", "fontsize-desktop-3xl.png");
      await runCase("mobile-md", [390, 844, 2, true], "md", "16px", "fontsize-mobile-md.png");
      await runCase("mobile-3xl", [390, 844, 2, true], "3xl", "24px", "fontsize-mobile-3xl.png");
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
