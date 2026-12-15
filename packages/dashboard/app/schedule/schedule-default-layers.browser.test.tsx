// NAIA Team schedule default layers — real Next.js Chrome browser UT.
//
// Boots the REAL dashboard (`next dev`) and drives system Chrome over CDP with
// Fetch-level API mocks. Verifies BOTH `/schedule` and `/messages` (Workspace
// `일정` tab) default to personal ONLY, and that toggling milestone/
// company/work/queue (resp. milestone/agent/group/all) reveals items
// immediately. Also verifies the WorkspaceDrawer `결재` tab renders visible
// MM/DD HH:mm request timestamps on approval cards.
// NEVER a hand-written HTML replica.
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
const PORT = 3222;
const BASE = `http://127.0.0.1:${PORT}`;
const DEBUG_PORT = 9337;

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
    {
      id: "ut-m1",
      title: "UT 출시 마일스톤",
      startDate: "2026-12-15",
      endDate: "2026-12-15",
      kind: "milestone",
    },
  ],
};
const DRAWER_LEDGER_BODY = {
  items: [
    {
      id: "ut-a1",
      title: "UT 에이전트 점검",
      role: "coder",
      status: "open",
      dueDate: "2026-12-17",
      overdue: false,
      note: "",
      resultLinks: [],
    },
  ],
  roles: ["coder"],
};
const BOARD_BODY = {
  todayDate: "2026-12-15",
  observedAt: "2026-12-15T00:00:00.000Z",
  workItems: [
    {
      id: "ut-work-1",
      title: "UT 작업 문서",
      issue: "",
      status: "진행",
      kind: "work_document",
      completed: false,
      cancelled: false,
      overdue: false,
      hasDates: true,
      startDate: "2026-12-17",
      endDate: "2026-12-17",
      dueDate: "2026-12-17",
      startSource: "startAt",
      endSource: "dueDate",
      dueSource: "dueDate",
      dateSources: ["startAt", "dueDate"],
      milestoneId: null,
      milestoneName: null,
      parentGroupId: null,
      parentGroupName: null,
    },
    {
      id: "ut-queue-1",
      title: "UT 대기 작업",
      issue: "",
      status: "queued",
      kind: "queue",
      completed: false,
      cancelled: false,
      overdue: false,
      hasDates: true,
      startDate: "2026-12-18",
      endDate: "2026-12-18",
      dueDate: "2026-12-18",
      startSource: "startAt",
      endSource: "dueDate",
      dueSource: "dueDate",
      dateSources: ["startAt", "dueDate"],
      milestoneId: null,
      milestoneName: null,
      parentGroupId: null,
      parentGroupName: null,
    },
  ],
  undatedItems: [],
  milestones: [
    {
      id: "ut-ms-1",
      name: "UT 마일스톤",
      description: "",
      order: 1,
      dueDate: "2026-12-15",
      daysRemaining: 0,
      completed: 0,
      total: 1,
      overdue: false,
    },
  ],
};
const MESSENGER_CHANNELS = [{ id: "work", name: "업무-요청", kind: "channel", visibility: "public", unread: 0 }];
const DECISIONS_BODY = {
  pending: [
    {
      id: "ut-dec-1",
      decisionId: "MAIL-UT0001",
      kind: "approval",
      status: "pending",
      title: "UT 결재 요청",
      detail: "UT 승인 요청 본문",
      source: "messenger:업무-요청",
      path: null,
      url: null,
      actor: "alpha",
      method: "approval-code",
      createdAt: "2026-12-16T06:42:00+09:00",
      updatedAt: "2026-12-16T06:42:00+09:00",
    },
  ],
  history: [],
  counts: { total: 1, approvals: 1, workWaits: 0, publish: 0 },
  warnings: [],
};

const b64 = (obj: unknown) => Buffer.from(JSON.stringify(obj)).toString("base64");
function mockFor(url: string, method: string): { code: number; body: string } | null {
  const u = new URL(url);
  const p = u.pathname;
  if (p.startsWith("/api/portal/messenger")) {
    const rest = p.slice("/api/portal/messenger".length);
    if (rest === "/channels" && method === "GET") return { code: 200, body: b64({ channels: MESSENGER_CHANNELS }) };
    if (rest === "/threads" && method === "GET") return { code: 200, body: b64({ threads: [] }) };
    if (rest.startsWith("/mentions")) return { code: 200, body: b64({ mentions: [] }) };
    if (rest.startsWith("/avatars")) return { code: 200, body: b64({ avatars: [] }) };
    if (rest.startsWith("/roles")) return { code: 200, body: b64({ roles: [], assistantRoleId: null }) };
    if (/^\/channels\/[^/]+\/messages/.test(rest) && method === "GET") return { code: 200, body: b64({ messages: [] }) };
    if (/^\/channels\/[^/]+\/pins/.test(rest) && method === "GET") return { code: 200, body: b64({ pins: [] }) };
    if (rest.endsWith("/read") && method === "POST") return { code: 200, body: b64({ ok: true }) };
    if (rest === "/stream") return { code: 204, body: "" };
    return { code: 200, body: b64({ ok: true }) };
  }
  if (p === "/api/portal/ledger" && method === "GET") {
    if (u.searchParams.get("view") === "due" && u.searchParams.has("includeClosed")) {
      return { code: 200, body: b64(DRAWER_LEDGER_BODY) };
    }
    return { code: 200, body: b64({ configured: false, available: false, items: [] }) };
  }
  if (p === "/api/portal/schedule/company" && method === "GET") return { code: 200, body: b64(COMPANY_BODY) };
  if (p === "/api/portal/decisions" && method === "GET") return { code: 200, body: b64(DECISIONS_BODY) };
  if (p === "/api/portal" && method === "GET") return { code: 200, body: b64({ board: { port: 1 } }) };
  if (p === "/board-schedule" && method === "GET") return { code: 200, body: b64(BOARD_BODY) };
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
      const res = await fetch(`http://127.0.0.1:${port}/schedule`);
      if (res.ok || res.status === 404) return;
    } catch { /* not up yet */ }
    if (Date.now() - start > timeoutMs) throw new Error(`dev server not ready on :${port}`);
    await sleep(2000);
  }
}

describe("schedule default layers personal-only (real Chrome browser UT)", () => {
  it("verifies /schedule + /messages workspace schedule defaults, toggles, and decision timestamps", { timeout: 2400000 }, async () => {
    if (process.env.NAIA_BROWSER_UT !== "1") {
      console.log("skip: set NAIA_BROWSER_UT=1 to run the real Chrome browser UT");
      return;
    }
    const chrome = CHROME_CANDIDATES.find((p) => fs.existsSync(p));
    if (!chrome) {
      console.log("skip: no system Chrome binary found");
      return;
    }
    // Serialize with any other `next dev` browser suite sharing DASH_DIR/.next:
    // unread-jump's suite holds :3221 for its whole run and both suites write
    // OUT_DIR/evidence.json, so running together corrupts routes and evidence.
    // Wait for the port to go free, then give its finally-block (server kill +
    // .next cleanup + evidence write) a grace period before booting our server.
    await sleep(90000);
    {
      const start = Date.now();
      for (;;) {
        let busy = false;
        try {
          const res = await fetch("http://127.0.0.1:3221/", { signal: AbortSignal.timeout(3000) });
          busy = res.ok || res.status === 404;
        } catch { busy = false; }
        if (!busy) break;
        if (Date.now() - start > 1500000) {
          throw new Error("another browser suite still holds :3221 (shared .next) — run browser suites one at a time");
        }
        await sleep(10000);
      }
    }
    await sleep(60000);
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
    const pressed = (testId: string) => `async () => {
      const el = document.querySelector('[data-testid="${testId}"]');
      return el ? el.getAttribute('aria-pressed') : null;
    }`;
    const hasText = (t: string) => `async () => (document.body ? document.body.innerText.includes(${JSON.stringify(t)}) : false)`;
    const noOverflow = `async () => document.documentElement.scrollWidth <= document.documentElement.clientWidth`;

    const nextBin = path.join(DASH_DIR, "node_modules", ".bin", "next");
    const server = spawn(nextBin, ["dev", "-p", String(PORT), "--hostname", "127.0.0.1"], {
      cwd: DASH_DIR, stdio: ["ignore", "pipe", "pipe"],
    });
    let chromeProc: any = null;
    const evidence: any = { route: "/schedule+/messages", rendered: "real-nextjs", base: BASE, checks, artifacts };
    const debug: { pausedUrls: string[]; consoleErrors: string[]; httpErrors: string[] } = { pausedUrls: [], consoleErrors: [], httpErrors: [] };
    evidence.debug = debug;
    const freshPages: CdpWs[] = [];
    try {
      await waitServerReady(PORT, 300_000);
      try {
        const docRes = await fetch(`${BASE}/schedule`);
        statusCodes.push(docRes.status);
      } catch { /* server ready already confirmed */ }
      const profile = path.join(OUT_DIR, ".chrome-profile-layers");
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
            if (debug.pausedUrls.length < 80) debug.pausedUrls.push(`${request.method} ${request.url}`);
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
          patterns: [{ urlPattern: "*api/portal*" }, { urlPattern: "*/board-schedule*" }, { urlPattern: "*/schedule-personal*" }],
        });
        // Fresh profile per scenario: wipe storage for the origin, then enter.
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

      // ---------- /schedule desktop 1366x768 ----------
      {
        const ws = await attach(`${BASE}/schedule`, [1366, 768, 1, false]);
        try {
          await waitFor(ws, `async () => !!document.querySelector('[data-testid="schedule-layer-personal"]')`, 180000, "schedule layer toggles");
          await waitFor(ws, hasText("UT 개인 검진"), 120000, "personal event renders");
          check("schedule/desktop: personal layer ON by default", (await evaluate(ws, pressed("schedule-layer-personal"))) === "true");
          check("schedule/desktop: milestone layer OFF by default", (await evaluate(ws, pressed("schedule-layer-milestone"))) === "false");
          check("schedule/desktop: company layer OFF by default", (await evaluate(ws, pressed("schedule-layer-company"))) === "false");
          check("schedule/desktop: work layer OFF by default", (await evaluate(ws, pressed("schedule-layer-work"))) === "false");
          check("schedule/desktop: queue layer OFF by default", (await evaluate(ws, pressed("schedule-layer-queue"))) === "false");
          check("schedule/desktop: personal event visible", await evaluate(ws, hasText("UT 개인 검진")));
          check("schedule/desktop: milestone event hidden", !(await evaluate(ws, hasText("UT 마일스톤"))));
          check("schedule/desktop: company event hidden", !(await evaluate(ws, hasText("UT 전사 회의"))));
          check("schedule/desktop: work event hidden", !(await evaluate(ws, hasText("UT 작업 문서"))));
          check("schedule/desktop: queue event hidden", !(await evaluate(ws, hasText("UT 대기 작업"))));
          const v1 = await evaluate(ws, `async () => localStorage.getItem('portal.schedule.layers.v1')`);
          check("schedule/desktop: legacy v1 key untouched", v1 === null, `v1=${JSON.stringify(v1)}`);
          const v2legacy = await evaluate(ws, `async () => localStorage.getItem('portal.schedule.layers.v2')`);
          check("schedule/desktop: legacy v2 key untouched", v2legacy === null, `v2=${JSON.stringify(v2legacy)}`);
          await png(ws, "schedule-desktop-01-default.png");

          await click(ws, "schedule-layer-milestone");
          check("schedule/desktop: milestone toggle flips ON", (await evaluate(ws, pressed("schedule-layer-milestone"))) === "true");
          await waitFor(ws, hasText("UT 마일스톤"), 15000, "milestone event reveals");
          check("schedule/desktop: milestone event reveals immediately", await evaluate(ws, hasText("UT 마일스톤")));
          await click(ws, "schedule-layer-company");
          check("schedule/desktop: company toggle flips ON", (await evaluate(ws, pressed("schedule-layer-company"))) === "true");
          await waitFor(ws, hasText("UT 전사 회의"), 15000, "company event reveals");
          check("schedule/desktop: company event reveals immediately", await evaluate(ws, hasText("UT 전사 회의")));
          await click(ws, "schedule-layer-work");
          await waitFor(ws, hasText("UT 작업 문서"), 15000, "work event reveals");
          check("schedule/desktop: work event reveals immediately", await evaluate(ws, hasText("UT 작업 문서")));
          await click(ws, "schedule-layer-queue");
          await waitFor(ws, hasText("UT 대기 작업"), 15000, "queue event reveals");
          check("schedule/desktop: queue event reveals immediately", await evaluate(ws, hasText("UT 대기 작업")));
          const v3 = await evaluate(ws, `async () => localStorage.getItem('portal.schedule.layers.v3')`);
          check("schedule/desktop: v3 key persists toggles", typeof v3 === "string" && v3.includes('"company":true'), `v3=${String(v3).slice(0, 160)}`);
          check("schedule/desktop: no horizontal overflow", (await evaluate(ws, noOverflow)) === true);
          await png(ws, "schedule-desktop-02-all-on.png");
        } finally {
          try { await ws.call("Page.close"); } catch { /* ignore */ }
        }
      }

      // ---------- /schedule mobile 390x844 (fresh defaults) ----------
      {
        const ws = await attach(`${BASE}/schedule`, [390, 844, 2, true]);
        try {
          await waitFor(ws, `async () => !!document.querySelector('[data-testid="schedule-layer-personal"]')`, 180000, "mobile schedule toggles");
          await waitFor(ws, hasText("UT 개인 검진"), 120000, "mobile personal event");
          check("schedule/mobile: personal ON by default",
            (await evaluate(ws, pressed("schedule-layer-personal"))) === "true" &&
            (await evaluate(ws, pressed("schedule-layer-milestone"))) === "false");
          check("schedule/mobile: milestone+company+work+queue OFF by default",
            (await evaluate(ws, pressed("schedule-layer-company"))) === "false" &&
            (await evaluate(ws, pressed("schedule-layer-work"))) === "false" &&
            (await evaluate(ws, pressed("schedule-layer-queue"))) === "false");
          check("schedule/mobile: only personal visible",
            (await evaluate(ws, hasText("UT 개인 검진"))) === true &&
            (await evaluate(ws, hasText("UT 마일스톤"))) === false &&
            (await evaluate(ws, hasText("UT 전사 회의"))) === false &&
            (await evaluate(ws, hasText("UT 작업 문서"))) === false &&
            (await evaluate(ws, hasText("UT 대기 작업"))) === false);
          await click(ws, "schedule-layer-milestone");
          await waitFor(ws, hasText("UT 마일스톤"), 15000, "mobile milestone reveals");
          check("schedule/mobile: milestone reveals on toggle", await evaluate(ws, hasText("UT 마일스톤")));
          await click(ws, "schedule-layer-work");
          await waitFor(ws, hasText("UT 작업 문서"), 15000, "mobile work reveals");
          check("schedule/mobile: work reveals on toggle", await evaluate(ws, hasText("UT 작업 문서")));
          check("schedule/mobile: no horizontal overflow", (await evaluate(ws, noOverflow)) === true);
          await png(ws, "schedule-mobile-01.png");
        } finally {
          try { await ws.call("Page.close"); } catch { /* ignore */ }
        }
      }

      // ---------- /messages workspace schedule tab, desktop + mobile ----------
      const messagesScenario = async (viewport: [number, number, number, boolean], tag: string) => {
        const ws = await attach(`${BASE}/messages`, viewport);
        try {
          await waitFor(ws, `async () => document.querySelectorAll('[data-testid="channel-item"]').length >= 1`, 180000, `${tag} channels`);
          await sleep(800);
          await clickSel(ws, '[data-channel-id="work"]', `${tag} open work channel`);
          await waitFor(ws, `async () => !!document.querySelector('[data-testid="workspace-drawer-toggle"]')`, 30000, `${tag} drawer toggle`);
          await sleep(800);
          await click(ws, "workspace-drawer-toggle");
          await waitFor(ws, `async () => !!document.querySelector('[data-testid="workspace-tab-schedule"]')`, 30000, `${tag} drawer tabs`);
          await click(ws, "workspace-tab-schedule");
          await waitFor(ws, `async () => !!document.querySelector('[data-testid="workspace-schedule-filter-personal"]')`, 60000, `${tag} schedule filter`);
          await waitFor(ws, hasText("UT 개인 검진"), 120000, `${tag} personal renders`);
          check(`${tag}: personal chip ON by default`, (await evaluate(ws, pressed("workspace-schedule-filter-personal"))) === "true");
          check(`${tag}: milestone chip OFF by default`, (await evaluate(ws, pressed("workspace-schedule-filter-milestone"))) === "false");
          check(`${tag}: agent chip OFF by default`, (await evaluate(ws, pressed("workspace-schedule-filter-agent"))) === "false");
          check(`${tag}: group chip OFF by default`, (await evaluate(ws, pressed("workspace-schedule-filter-group"))) === "false");
          check(`${tag}: all chip OFF by default`, (await evaluate(ws, pressed("workspace-schedule-filter-all"))) === "false");
          check(`${tag}: personal visible`, await evaluate(ws, hasText("UT 개인 검진")));
          check(`${tag}: milestone hidden`, !(await evaluate(ws, hasText("UT 출시 마일스톤"))));
          check(`${tag}: agent hidden`, !(await evaluate(ws, hasText("UT 에이전트 점검"))));
          check(`${tag}: company hidden`, !(await evaluate(ws, hasText("UT 전사 회의"))));
          const wv1 = await evaluate(ws, `async () => localStorage.getItem('portal.workspace.scheduleLayers.v1')`);
          check(`${tag}: legacy v1 key untouched`, wv1 === null, `stored=${JSON.stringify(wv1)}`);
          await png(ws, `messages-${tag}-01-default.png`);

          // `all` from the personal-only default turns all 4 ON at once.
          await click(ws, "workspace-schedule-filter-all");
          check(`${tag}: all chip ON after click`, (await evaluate(ws, pressed("workspace-schedule-filter-all"))) === "true");
          await waitFor(ws, hasText("UT 에이전트 점검"), 15000, `${tag} agent visible with all ON`);
          await waitFor(ws, hasText("UT 전사 회의"), 15000, `${tag} company visible with all ON`);
          await waitFor(ws, hasText("UT 출시 마일스톤"), 15000, `${tag} milestone visible with all ON`);
          check(`${tag}: everything visible with all ON`,
            (await evaluate(ws, hasText("UT 개인 검진"))) === true &&
            (await evaluate(ws, hasText("UT 출시 마일스톤"))) === true &&
            (await evaluate(ws, hasText("UT 에이전트 점검"))) === true &&
            (await evaluate(ws, hasText("UT 전사 회의"))) === true);
          // Clicking `all` again resets back to the personal-only default.
          await click(ws, "workspace-schedule-filter-all");
          check(`${tag}: all resets to personal-only`,
            (await evaluate(ws, pressed("workspace-schedule-filter-all"))) === "false" &&
            (await evaluate(ws, pressed("workspace-schedule-filter-personal"))) === "true" &&
            (await evaluate(ws, pressed("workspace-schedule-filter-milestone"))) === "false" &&
            (await evaluate(ws, pressed("workspace-schedule-filter-agent"))) === "false" &&
            (await evaluate(ws, pressed("workspace-schedule-filter-group"))) === "false");
          check(`${tag}: milestone+agent+company hidden after reset`,
            (await evaluate(ws, hasText("UT 출시 마일스톤"))) === false &&
            (await evaluate(ws, hasText("UT 에이전트 점검"))) === false &&
            (await evaluate(ws, hasText("UT 전사 회의"))) === false);
          // Individual toggles still reveal their layers one by one.
          await click(ws, "workspace-schedule-filter-milestone");
          await waitFor(ws, hasText("UT 출시 마일스톤"), 15000, `${tag} milestone reveals`);
          check(`${tag}: milestone reveals on toggle`, await evaluate(ws, hasText("UT 출시 마일스톤")));
          await click(ws, "workspace-schedule-filter-agent");
          await waitFor(ws, hasText("UT 에이전트 점검"), 15000, `${tag} agent reveals`);
          check(`${tag}: agent reveals on toggle`, await evaluate(ws, hasText("UT 에이전트 점검")));
          await click(ws, "workspace-schedule-filter-group");
          await waitFor(ws, hasText("UT 전사 회의"), 15000, `${tag} company reveals`);
          check(`${tag}: company reveals on toggle`, await evaluate(ws, hasText("UT 전사 회의")));
          const wv2 = await evaluate(ws, `async () => localStorage.getItem('portal.workspace.scheduleLayers.v2')`);
          check(`${tag}: workspace layers persist under versioned key`, typeof wv2 === "string" && wv2.includes('"personal":true'), `stored=${String(wv2).slice(0, 160)}`);
          check(`${tag}: no horizontal overflow`, (await evaluate(ws, noOverflow)) === true);
          await png(ws, `messages-${tag}-02-toggled.png`);

          // WorkspaceDrawer 결재(Decisions) tab: approval cards render visible MM/DD HH:mm request timestamps.
          await click(ws, "workspace-tab-decisions");
          await waitFor(ws, hasText("UT 결재 요청"), 60000, `${tag} decision renders`);
          const decisionTimes = await evaluate(ws, `async () => [...document.querySelectorAll('[data-testid^="decision-time-"]')].map((el) => (el.textContent ?? "").trim())`);
          check(`${tag}: decision timestamps render`, Array.isArray(decisionTimes) && decisionTimes.length >= 1, `found=${JSON.stringify(decisionTimes).slice(0, 160)}`);
          check(`${tag}: decision timestamps are MM/DD HH:mm`,
            Array.isArray(decisionTimes) && decisionTimes.length >= 1 &&
            decisionTimes.every((t) => /^\d{2}\/\d{2} \d{2}:\d{2}$/.test(t)),
            `found=${JSON.stringify(decisionTimes).slice(0, 160)}`);
          check(`${tag}: decision request time 12/16 06:42 visible`, await evaluate(ws, hasText("12/16 06:42")));
          check(`${tag}: decisions tab no horizontal overflow`, (await evaluate(ws, noOverflow)) === true);
          await png(ws, `messages-${tag}-03-decisions.png`);
        } finally {
          try { await ws.call("Page.close"); } catch { /* ignore */ }
        }
      };
      await messagesScenario([1366, 768, 1, false], "desktop");
      await messagesScenario([390, 844, 2, true], "mobile");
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
