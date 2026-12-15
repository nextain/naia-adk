// NAIA Team WorkspaceDrawer + Messenger UX 7-pack — real Next.js Chrome browser UT.
//
// Boots the REAL dashboard (`next dev`) and drives system Chrome over CDP with
// fetch-level API mocks. Covers desktop 1366x768 + mobile 390x844:
//  work byGroup chips, rich card expand, manual note submit, schedule role
//  badge + agent filter chips, decisions re-entry refresh, docs copy-link,
//  sidebar DM dedupe, and the settings quick link to /settings/external-agents.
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
const PORT = 3223;
const BASE = `http://127.0.0.1:${PORT}`;
const DEBUG_PORT = 9339;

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
// Schedule-tab ledger (view=due): agent events with owner roles.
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
    {
      id: "ut-s2",
      title: "UT 민호 보고",
      role: "minho",
      status: "open",
      dueDate: "2026-12-16",
      overdue: false,
      note: "",
      resultLinks: [],
      scheduleType: "once",
      scheduleScope: "agent",
    },
  ],
  roles: ["jina", "minho"],
};
// Work-tab ledger (no view): rich card fields + full byGroup roll-up.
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
      resultLinks: [
        { kind: "url", label: "UT 설계서", href: "https://example.com/design", displayPath: null, source: null, path: null },
      ],
      humanAction: "UT 승인 필요",
      createdAt: "2026-12-15T00:00:00.000Z",
      scheduleType: "once",
      scheduleScope: "agent",
    },
    {
      id: "ut-w2",
      title: "UT 중단 작업",
      role: "minho",
      status: "interrupted",
      dueDate: null,
      overdue: false,
      note: "",
      resultLinks: [],
      scheduleType: "once",
      scheduleScope: "agent",
    },
  ],
  roles: ["jina", "minho"],
  summary: {
    total: 5058,
    waiting: 1500,
    open: 2000,
    in_progress: 1000,
    waiting_human: 100,
    escalated_human: 50,
    interrupted: 203,
    review_pending: 5,
    done: 250,
    dropped: 50,
    processing: 0,
    byGroup: {
      jina: { total: 5000, inProgress: 3000, pending: 1500, interrupted: 200, done: 300 },
      minho: { total: 58, inProgress: 40, pending: 10, interrupted: 3, done: 5 },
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
  { id: "dm:90bfef", name: "luke · alpha", kind: "dm", unread: 5 },
  { id: "dm:luke:alpha", name: "luke · alpha", kind: "dm", unread: 0 },
  { id: "dm:777", name: "luke · jina", kind: "dm", unread: 1 },
];
const MESSENGER_ROLES = {
  roles: [
    { id: "alpha", label: "알파" },
    { id: "jina", label: "지나" },
    { id: "minho", label: "민호" },
  ],
  assistantRoleId: "alpha",
};
const PORTAL_BODY = { sources: [{ name: "common", label: "공통" }] };

const b64 = (obj: unknown) => Buffer.from(JSON.stringify(obj)).toString("base64");
const counts = { decisions: 0 };
const postedLedgerBodies: string[] = [];
function mockFor(url: string, method: string, postData?: string): { code: number; body: string } | null {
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
    if (/^\/channels\/[^/]+\/messages/.test(rest) && method === "GET") return { code: 200, body: b64({ messages: [] }) };
    if (/^\/channels\/[^/]+\/pins/.test(rest) && method === "GET") return { code: 200, body: b64({ pins: [] }) };
    if (rest.endsWith("/read") && method === "POST") return { code: 200, body: b64({ ok: true }) };
    if (rest === "/stream") return { code: 204, body: "" };
    return { code: 200, body: b64({ ok: true }) };
  }
  if (p === "/api/portal/ledger" && method === "POST") {
    if (typeof postData === "string") postedLedgerBodies.push(postData);
    return { code: 200, body: b64({ ok: true }) };
  }
  if (p === "/api/portal/ledger" && method === "GET") {
    if (u.searchParams.get("view") === "due") return { code: 200, body: b64(SCHEDULE_LEDGER_BODY) };
    return { code: 200, body: b64(WORK_LEDGER_BODY) };
  }
  if (p === "/api/portal/schedule/company" && method === "GET") return { code: 200, body: b64(COMPANY_BODY) };
  if (p === "/api/portal/decisions" && method === "GET") {
    counts.decisions += 1;
    return { code: 200, body: b64(DECISIONS_BODY) };
  }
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

async function waitForTrue(fn: () => boolean, timeoutMs: number, label: string): Promise<void> {
  const start = Date.now();
  for (;;) {
    if (fn()) return;
    if (Date.now() - start > timeoutMs) throw new Error(`timeout waiting: ${label}`);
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

describe("workspace drawer + messenger UX 7-pack (real Chrome browser UT)", () => {
  it("verifies byGroup chips, rich cards, note submit, role badge, decisions refresh, copy-link, DM dedupe, external-agents", { timeout: 2400000 }, async () => {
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
    const countSel = (sel: string) => `async () => document.querySelectorAll(${JSON.stringify(sel)}).length`;
    const noOverflow = `async () => document.documentElement.scrollWidth <= document.documentElement.clientWidth`;

    const nextBin = path.join(DASH_DIR, "node_modules", ".bin", "next");
    const server = spawn(nextBin, ["dev", "-p", String(PORT), "--hostname", "127.0.0.1"], {
      cwd: DASH_DIR, stdio: ["ignore", "pipe", "pipe"],
    });
    let chromeProc: any = null;
    const evidence: any = { route: "/messages workspace 7-pack", rendered: "real-nextjs", base: BASE, checks, artifacts };
    const debug: { pausedUrls: string[]; consoleErrors: string[]; httpErrors: string[] } = { pausedUrls: [], consoleErrors: [], httpErrors: [] };
    evidence.debug = debug;
    const freshPages: CdpWs[] = [];
    try {
      await waitServerReady(PORT, 300_000);
      try {
        const docRes = await fetch(`${BASE}/messages`);
        statusCodes.push(docRes.status);
      } catch { /* server ready already confirmed */ }
      const profile = path.join(OUT_DIR, ".chrome-profile-7pack");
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
        // Headless Chrome has no real clipboard sink, and the docs copy-link
        // button only shows its "복사됨" feedback after a successful write.
        // Stub just the sink (before any navigation) so the real app path —
        // real click → copyTextToClipboard → React feedback element — is
        // exercised deterministically; the failure path is unit-covered.
        await ws.call("Page.addScriptToEvaluateOnNewDocument", {
          source: `(() => { try { Object.defineProperty(navigator, "clipboard", { value: { writeText: async () => {} }, configurable: true }); } catch {} })()`,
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
              const mock = mockFor(request.url, request.method, (request as any).postData);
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

      // ---------- desktop 1366x768 ----------
      {
        const ws = await attach(`${BASE}/messages`, [1366, 768, 1, false]);
        try {
          await waitFor(ws, `async () => document.querySelectorAll('[data-testid="channel-item"]').length >= 1`, 180000, "channels load");

          // item 6: duplicate alpha DMs collapse to one pinned 비서 AI entry.
          check("desktop: assistant DM section renders", await evaluate(ws, `async () => !!document.querySelector('[data-testid="assistant-dm-section"]')`));
          check("desktop: canonical dm:luke:alpha pins once", (await evaluate(ws, countSel('[data-channel-id="dm:luke:alpha"]'))) === 1);
          check("desktop: duplicate dm:90bfef suppressed", (await evaluate(ws, countSel('[data-channel-id="dm:90bfef"]'))) === 0);
          check("desktop: unrelated jina DM kept", (await evaluate(ws, countSel('[data-channel-id="dm:777"]'))) === 1);
          await png(ws, "7pack-desktop-01-sidebar-dms.png");

          // item 7: settings dropdown links to 외부 에이전트.
          await click(ws, "nav-settings-btn");
          await waitFor(ws, `async () => !!document.querySelector('[data-testid="nav-settings-menu"]')`, 30000, "settings menu");
          check("desktop: settings menu shows external-agents quick link", await evaluate(ws, `async () => {
            const t = document.querySelector('[data-testid="nav-settings-menu"]')?.textContent ?? "";
            return t.includes("외부 에이전트") || t.includes("External Agents");
          }`));
          check("desktop: external-agents href correct", await evaluate(ws, `async () => !!document.querySelector('[data-testid="nav-settings-menu"] a[href="/settings/external-agents"]')`));
          await png(ws, "7pack-desktop-02-settings.png");
          await click(ws, "nav-settings-btn");

          // open the work channel, then the workspace drawer (docs tab by default).
          await sleep(800);
          await clickSel(ws, '[data-channel-id="work"]', "open work channel");
          await waitFor(ws, `async () => !!document.querySelector('[data-testid="workspace-drawer-toggle"]')`, 30000, "drawer toggle");
          await sleep(800);
          await click(ws, "workspace-drawer-toggle");
          await waitFor(ws, `async () => !!document.querySelector('[data-testid="workspace-tab-schedule"]')`, 30000, "drawer tabs");

          // item 5: docs breadcrumb copy-link.
          await waitFor(ws, `async () => !!document.querySelector('[data-testid="workspace-doc-folder"]')`, 60000, "doc folders");
          await click(ws, "workspace-doc-folder");
          await waitFor(ws, `async () => !!document.querySelector('[data-testid="workspace-docs-breadcrumb"]')`, 30000, "docs breadcrumb");
          check("desktop: docs breadcrumb copy button renders", await evaluate(ws, `async () => !!document.querySelector('[data-testid="workspace-docs-copy-link-btn"]')`));
          await click(ws, "workspace-docs-copy-link-btn");
          await waitFor(ws, `async () => !!document.querySelector('[data-testid="workspace-docs-copy-link-copied"]')`, 15000, "copied feedback");
          check("desktop: copy feedback shows 복사됨/Copied", await evaluate(ws, `async () => {
            const t = document.body ? document.body.innerText : "";
            return t.includes("복사됨") || t.includes("Copied");
          }`));
          await png(ws, "7pack-desktop-03-docs-copy.png");

          // item 4: decisions re-entry refreshes without reload.
          await click(ws, "workspace-tab-decisions");
          await waitFor(ws, hasText("UT 결재 요청"), 60000, "decision item");
          const c1 = counts.decisions;
          check("desktop: decisions fetch on first entry", c1 >= 1, `calls=${c1}`);
          await evaluate(ws, `async () => { window.__utMark = "alive"; return true; }`);
          await click(ws, "workspace-tab-work");
          await waitFor(ws, `async () => !!document.querySelector('[data-testid="workspace-work-dashboard"]')`, 60000, "work tab");
          await click(ws, "workspace-tab-decisions");
          await waitForTrue(() => counts.decisions > c1, 20000, "decisions refetch on re-entry");
          check("desktop: re-entering decisions refetches", counts.decisions > c1, `calls=${counts.decisions}`);
          check("desktop: no page reload on tab switch", (await evaluate(ws, `async () => window.__utMark === "alive"`)) === true);
          check("desktop: decision item still renders", await evaluate(ws, hasText("UT 결재 요청")));
          await png(ws, "7pack-desktop-04-decisions.png");

          // item 1: work byGroup chips sum to the server total.
          await click(ws, "workspace-tab-work");
          await waitFor(ws, hasText("UT 작업 카드"), 60000, "work items");
          const statAll = await evaluate(ws, `async () => document.querySelector('[data-testid="workspace-work-stat-all"]')?.textContent ?? ""`);
          check("desktop: work total shows server total 5058", statAll.includes("5058"), statAll.slice(0, 80));
          const chipJina = await evaluate(ws, `async () => document.querySelector('[data-testid="workspace-work-group-jina"]')?.textContent ?? ""`);
          const chipMinho = await evaluate(ws, `async () => document.querySelector('[data-testid="workspace-work-group-minho"]')?.textContent ?? ""`);
          check("desktop: jina chip shows byGroup total 5000", chipJina.includes("5000"), chipJina.slice(0, 80));
          check("desktop: minho chip shows byGroup total 58", chipMinho.includes("58"), chipMinho.slice(0, 80));
          const statInterrupted = await evaluate(ws, `async () => document.querySelector('[data-testid="workspace-work-stat-interrupted"]')?.textContent ?? ""`);
          check("desktop: interrupted stat separated (203)", statInterrupted.includes("203"), statInterrupted.slice(0, 80));
          check("desktop: no horizontal overflow", (await evaluate(ws, noOverflow)) === true);
          await png(ws, "7pack-desktop-05-work.png");

          // item 2: rich card expand + manual note submit.
          await click(ws, "workspace-work-card-toggle-ut-w1");
          await waitFor(ws, `async () => !!document.querySelector('[data-testid="workspace-work-card-detail-ut-w1"]')`, 15000, "card detail");
          check("desktop: card detail shows note", await evaluate(ws, hasText("UT 배포 전 체크리스트")));
          check("desktop: card detail shows quote", await evaluate(ws, hasText("UT 사용자 원문")));
          check("desktop: card detail shows evidence link", await evaluate(ws, hasText("UT 설계서")));
          await click(ws, "workspace-work-add-toggle");
          await waitFor(ws, `async () => !!document.querySelector('[data-testid="workspace-work-add-note"]')`, 15000, "note field");
          await evaluate(ws, `async () => {
            const form = document.querySelector('[data-testid="workspace-work-add-form"]');
            if (!form) return false;
            const title = form.querySelector('input[type="text"]');
            const note = form.querySelector('[data-testid="workspace-work-add-note"]');
            if (!title || !note) return false;
            const setInput = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
            const setArea = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
            setInput.call(title, "UT browser note card");
            title.dispatchEvent(new Event("input", { bubbles: true }));
            setArea.call(note, "UT 브라우저 메모");
            note.dispatchEvent(new Event("input", { bubbles: true }));
            return true;
          }`);
          const postedBefore = postedLedgerBodies.length;
          await clickSel(ws, '[data-testid="workspace-work-add-form"] button[type="submit"]', "submit work form");
          await waitForTrue(() => postedLedgerBodies.length > postedBefore, 20000, "ledger POST captured");
          check(
            "desktop: ledger POST includes note",
            postedLedgerBodies.slice(postedBefore).some((b) => b.includes("UT 브라우저 메모")),
            postedLedgerBodies.slice(postedBefore).join(" ").slice(0, 200),
          );
          await png(ws, "7pack-desktop-06-work-note.png");

          // item 3: schedule agent role badge + per-agent filter chips.
          await click(ws, "workspace-tab-schedule");
          await waitFor(ws, `async () => !!document.querySelector('[data-testid="workspace-schedule-filter-agent"]')`, 60000, "schedule filter");
          await click(ws, "workspace-schedule-view-list");
          await waitFor(ws, hasText("UT 개인 검진"), 120000, "personal renders");
          await click(ws, "workspace-schedule-filter-agent");
          await waitFor(ws, hasText("UT 지나 점검"), 15000, "agent reveals");
          check("desktop: agent role badge shows 지나", (await evaluate(ws, countSel('[data-testid="workspace-schedule-agent-role"]'))) >= 1
            && (await evaluate(ws, hasText("지나"))));
          check("desktop: per-agent chips render", (await evaluate(ws, `async () => !!document.querySelector('[data-testid="workspace-schedule-agent-filters"]')`))
            && (await evaluate(ws, `async () => !!document.querySelector('[data-testid="workspace-schedule-agent-filter-jina"]')`))
            && (await evaluate(ws, `async () => !!document.querySelector('[data-testid="workspace-schedule-agent-filter-minho"]')`)));
          await click(ws, "workspace-schedule-agent-filter-jina");
          await sleep(900);
          check("desktop: jina filter keeps 지나 item", await evaluate(ws, hasText("UT 지나 점검")));
          check("desktop: jina filter hides 민호 item", !(await evaluate(ws, hasText("UT 민호 보고"))));
          check("desktop: no horizontal overflow", (await evaluate(ws, noOverflow)) === true);
          await png(ws, "7pack-desktop-07-schedule.png");
        } finally {
          try { await ws.call("Page.close"); } catch { /* ignore */ }
        }
      }

      // ---------- mobile 390x844 ----------
      {
        const ws = await attach(`${BASE}/messages`, [390, 844, 2, true]);
        try {
          await waitFor(ws, `async () => document.querySelectorAll('[data-testid="channel-item"]').length >= 1`, 180000, "mobile channels");

          // item 6 (mobile): same dedupe, no second alpha entry anywhere.
          check("mobile: canonical dm:luke:alpha pins once", (await evaluate(ws, countSel('[data-channel-id="dm:luke:alpha"]'))) === 1);
          check("mobile: duplicate dm:90bfef suppressed", (await evaluate(ws, countSel('[data-channel-id="dm:90bfef"]'))) === 0);

          // item 7 (mobile): settings quick link present.
          await click(ws, "nav-settings-btn");
          await waitFor(ws, `async () => !!document.querySelector('[data-testid="nav-settings-menu"]')`, 30000, "mobile settings menu");
          check("mobile: settings menu shows external-agents quick link", await evaluate(ws, `async () => {
            const t = document.querySelector('[data-testid="nav-settings-menu"]')?.textContent ?? "";
            return t.includes("외부 에이전트") || t.includes("External Agents");
          }`));
          await png(ws, "7pack-mobile-01-settings.png");
          await click(ws, "nav-settings-btn");

          await clickSel(ws, '[data-channel-id="work"]', "mobile open work channel");
          await waitFor(ws, `async () => !!document.querySelector('[data-testid="workspace-drawer-toggle"]')`, 30000, "mobile drawer toggle");
          await sleep(800);
          await click(ws, "workspace-drawer-toggle");
          await waitFor(ws, `async () => !!document.querySelector('[data-testid="workspace-tab-schedule"]')`, 30000, "mobile drawer tabs");

          // item 3 (mobile): role badge + chips.
          await click(ws, "workspace-tab-schedule");
          await waitFor(ws, `async () => !!document.querySelector('[data-testid="workspace-schedule-filter-agent"]')`, 60000, "mobile schedule filter");
          await click(ws, "workspace-schedule-view-list");
          await waitFor(ws, hasText("UT 개인 검진"), 120000, "mobile personal renders");
          await click(ws, "workspace-schedule-filter-agent");
          await waitFor(ws, hasText("UT 지나 점검"), 15000, "mobile agent reveals");
          check("mobile: agent role badge shows 지나", await evaluate(ws, hasText("지나")));
          check("mobile: per-agent chips render", await evaluate(ws, `async () => !!document.querySelector('[data-testid="workspace-schedule-agent-filter-jina"]')`));
          await click(ws, "workspace-schedule-agent-filter-minho");
          await sleep(900);
          check("mobile: minho filter keeps 민호 item", await evaluate(ws, hasText("UT 민호 보고")));
          check("mobile: minho filter hides 지나 item", !(await evaluate(ws, hasText("UT 지나 점검"))));
          check("mobile: no horizontal overflow", (await evaluate(ws, noOverflow)) === true);
          await png(ws, "7pack-mobile-02-schedule.png");

          // item 4 (mobile): re-entry refresh without reload.
          await click(ws, "workspace-tab-decisions");
          await waitFor(ws, hasText("UT 결재 요청"), 60000, "mobile decision item");
          const mc1 = counts.decisions;
          await evaluate(ws, `async () => { window.__utMark = "alive"; return true; }`);
          await click(ws, "workspace-tab-work");
          await waitFor(ws, `async () => !!document.querySelector('[data-testid="workspace-work-dashboard"]')`, 60000, "mobile work tab");
          await click(ws, "workspace-tab-decisions");
          await waitForTrue(() => counts.decisions > mc1, 20000, "mobile decisions refetch");
          check("mobile: re-entering decisions refetches", counts.decisions > mc1, `calls=${counts.decisions}`);
          check("mobile: no page reload on tab switch", (await evaluate(ws, `async () => window.__utMark === "alive"`)) === true);

          // item 1 (mobile): byGroup chips.
          await click(ws, "workspace-tab-work");
          await waitFor(ws, hasText("UT 작업 카드"), 60000, "mobile work items");
          const mStatAll = await evaluate(ws, `async () => document.querySelector('[data-testid="workspace-work-stat-all"]')?.textContent ?? ""`);
          check("mobile: work total shows server total 5058", mStatAll.includes("5058"), mStatAll.slice(0, 80));
          const mChip = await evaluate(ws, `async () => document.querySelector('[data-testid="workspace-work-group-jina"]')?.textContent ?? ""`);
          check("mobile: jina chip shows byGroup total 5000", mChip.includes("5000"), mChip.slice(0, 80));
          await click(ws, "workspace-work-card-toggle-ut-w1");
          await waitFor(ws, `async () => !!document.querySelector('[data-testid="workspace-work-card-detail-ut-w1"]')`, 15000, "mobile card detail");
          check("mobile: card detail shows note", await evaluate(ws, hasText("UT 배포 전 체크리스트")));
          check("mobile: no horizontal overflow", (await evaluate(ws, noOverflow)) === true);
          await png(ws, "7pack-mobile-03-work.png");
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

