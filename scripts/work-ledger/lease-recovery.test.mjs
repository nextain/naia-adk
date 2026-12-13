import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { atomicJson, ledgerPath, main as ledgerMain, readLedger } from "./ledger.mjs";
import { reconcileRoleCards } from "./reconcile.mjs";

const require = createRequire(import.meta.url);
const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const { buildLedgerRecoverySnippet } = require(
  path.join(REPO_ROOT, ".agents/hooks/core/ledger-recovery.cjs"),
);
const HOOK_SCRIPT = path.join(REPO_ROOT, ".claude/hooks/ledger-recovery-hook.js");

test("R9: lease acquire -> checkpoint -> lease expiry -> boot recovery hook (<=600B, <20ms, NAIA_WORK_LEDGER_DIR) -> lease resume", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "p6-lease-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const t0 = Date.parse("2026-12-13T05:00:00.000Z");

  await ledgerMain(
    [
      "add",
      "--root", root,
      "--role", "dev",
      "--id", "card-korean-1",
      "--title", "매우 긴 한국어 작업 제목: 결제 모듈 장애 복구 및 크래시 리질리언스 테스트 검증 수행",
      "--due", "2026-12-13T09:00:00.000Z",
      "--channel", "ch-1",
      "--msg-id", "msg-1",
    ],
    { now: t0 },
  );

  // Acquire lease & record checkpoint
  await ledgerMain(
    ["lease", "card-korean-1", "--root", root, "--role", "dev", "--session", "sess-a", "--ttl", "600"],
    { now: t0 },
  );
  await ledgerMain(
    [
      "heartbeat",
      "card-korean-1",
      "--root", root,
      "--role", "dev",
      "--session", "sess-a",
      "--step", "단위 테스트 통과 완료; 최종 diff 검토 및 배포 대기 중입니다",
      "--artifacts", "scripts/work-ledger/reconcile.mjs,packages/core/src/work-ledger.ts",
    ],
    { now: t0 + 60_000 },
  );

  let ledger = await readLedger(root, "dev");
  assert.equal(ledger.items[0].lease.holder_session, "sess-a");
  assert.equal(ledger.items[0].checkpoint.artifacts.length, 2);

  // Advance clock past heartbeat + ttl (t0 + 60s + 600s + 1s)
  const tExpired = t0 + 661_000;
  const rec = await reconcileRoleCards({ root, role: "dev", now: tExpired });
  assert.equal(rec.changed.length, 1);
  assert.equal(rec.changed[0].to, "interrupted");
  assert.equal(rec.changed[0].reason, "lease-expired");

  ledger = await readLedger(root, "dev");
  assert.equal(ledger.items[0].status, "interrupted");
  assert.equal(ledger.items[0].interrupted_reason, "lease-expired");
  assert.equal(ledger.items[0].lease.expired_at, new Date(tExpired).toISOString());
  assert.ok(ledger.items[0].checkpoint.step.includes("단위 테스트 통과"));

  // Add 3 more active cards with long Korean titles to stress UTF-8 byte cap & max 3 cards
  for (let i = 2; i <= 4; i++) {
    await ledgerMain(
      [
        "add",
        "--root", root,
        "--role", "dev",
        "--id", `card-ko-${i}`,
        "--title", `추가 한국어 업무 카드 ${i}: 데이터베이스 인덱스 최적화 및 마이그레이션 스크립트 검증`,
        "--due", `2026-12-13T1${i}:00:00.000Z`,
        "--channel", "ch-1",
        "--msg-id", `msg-${i}`,
      ],
      { now: tExpired },
    );
  }

  // Test synchronous buildLedgerRecoverySnippet latency (<20ms) and byte cap (<=600B UTF-8)
  const startMs = performance.now();
  const snippet = buildLedgerRecoverySnippet({
    cwd: root,
    role: "dev",
    sessionId: "sess-b",
    env: { NAIA_WORK_LEDGER_DIR: path.join(root, ".agents/work/ledger") },
  });
  const elapsedMs = performance.now() - startMs;

  assert.ok(snippet, "snippet should be non-null");
  assert.ok(elapsedMs < 20, `expected <20ms sync execution, got ${elapsedMs.toFixed(2)}ms`);
  assert.ok(snippet.bytes <= 600, `expected <=600B UTF-8, got ${snippet.bytes}B`);
  assert.equal(Buffer.byteLength(snippet.text, "utf8"), snippet.bytes);
  assert.equal(snippet.cards.length <= 3, true);
  assert.equal(snippet.cards[0].id, "card-korean-1", "interrupted card must be prioritized first");
  assert.ok(snippet.text.includes("[LEDGER-RESUME role=dev active=4]"));

  // Test Claude hook CLI on SessionStart and PostCompact (including empty stdin)
  const sessionStartOut = execFileSync(process.execPath, [HOOK_SCRIPT, "SessionStart"], {
    input: JSON.stringify({ cwd: root, session_id: "sess-b", hook_event_name: "SessionStart" }),
    env: {
      ...process.env,
      NAIA_ROLE: "dev",
      NAIA_WORK_LEDGER_DIR: path.join(root, ".agents/work/ledger"),
    },
    encoding: "utf8",
  });
  const ssParsed = JSON.parse(sessionStartOut);
  assert.equal(ssParsed.hookSpecificOutput.hookEventName, "SessionStart");
  assert.ok(Buffer.byteLength(ssParsed.hookSpecificOutput.additionalContext, "utf8") <= 600);

  const postCompactOut = execFileSync(process.execPath, [HOOK_SCRIPT, "PostCompact"], {
    input: "",
    env: {
      ...process.env,
      NAIA_ROLE: "dev",
      NAIA_WORK_LEDGER_DIR: path.join(root, ".agents/work/ledger"),
    },
    encoding: "utf8",
  });
  const pcParsed = JSON.parse(postCompactOut);
  assert.ok(pcParsed.additionalContext.includes("[LEDGER-RESUME role=dev"));

  // Lease resume: interrupted -> open, clears interrupted_reason
  await ledgerMain(
    ["lease", "card-korean-1", "--root", root, "--role", "dev", "--session", "sess-b", "--ttl", "1800"],
    { now: tExpired + 10_000 },
  );
  ledger = await readLedger(root, "dev");
  const resumed = ledger.items.find((i) => i.id === "card-korean-1");
  assert.equal(resumed.status, "open");
  assert.equal(resumed.interrupted_reason, undefined);
  assert.equal(resumed.lease.holder_session, "sess-b");
  assert.ok(resumed.events.some((e) => e.type === "ledger.resumed" && e.holder_session === "sess-b"));
});

test("R9: recovery hook fails open on corrupt JSON with compact warning and rejects terminal lease", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "p6-corrupt-hook-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const ledgerDir = path.join(root, ".agents/work/ledger");
  await mkdir(ledgerDir, { recursive: true });
  await writeFile(path.join(ledgerDir, "ops.json"), "{corrupt json", "utf8");

  const warnSnippet = buildLedgerRecoverySnippet({
    cwd: root,
    role: "ops",
    env: { NAIA_WORK_LEDGER_DIR: ledgerDir },
  });
  assert.ok(warnSnippet);
  assert.ok(warnSnippet.text.includes("ERROR: corrupt ledger JSON"));
  assert.ok(warnSnippet.bytes < 120);

  // Terminal card monotonic: lease on done card throws ERR_TERMINAL_CARD_MONOTONIC
  await atomicJson(ledgerPath(root, "dev"), {
    version: 1,
    role: "dev",
    report: { every_min: 0, channel: "", last_msg_id: null, last_at: null },
    items: [
      {
        id: "done-card",
        title: "Already done",
        from: { channel: "ch-1", msg_id: "m-1", quote: "" },
        due: "2026-12-13T09:00:00.000Z",
        created_at: "2026-12-13T05:00:00.000Z",
        status: "done",
        worker: null,
        checked_at: "2026-12-13T05:30:00.000Z",
        note: "",
      },
      {
        id: "open-card",
        title: "Open card without lease",
        from: { channel: "ch-1", msg_id: "m-2", quote: "" },
        due: "2026-12-13T09:00:00.000Z",
        created_at: "2026-12-13T05:00:00.000Z",
        status: "open",
        worker: null,
        checked_at: null,
        note: "",
      },
    ],
  });
  await assert.rejects(
    () => ledgerMain(["lease", "done-card", "--root", root, "--role", "dev", "--session", "s1"]),
    /ERR_TERMINAL_CARD_MONOTONIC/,
  );

  // Missing or blank --session rejected for lease and heartbeat
  await assert.rejects(
    () => ledgerMain(["lease", "open-card", "--root", root, "--role", "dev"]),
    /lease requires --session/,
  );
  await assert.rejects(
    () => ledgerMain(["lease", "open-card", "--root", root, "--role", "dev", "--session", "   "]),
    /lease requires --session/,
  );
  await assert.rejects(
    () => ledgerMain(["heartbeat", "open-card", "--root", root, "--role", "dev"]),
    /heartbeat requires --session/,
  );
  await assert.rejects(
    () => ledgerMain(["heartbeat", "open-card", "--root", root, "--role", "dev", "--session", "   "]),
    /heartbeat requires --session/,
  );
});
