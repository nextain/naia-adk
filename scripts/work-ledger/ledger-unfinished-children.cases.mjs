import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { main, notifyLedgerEvent, readLedger, changeLedger } from "./ledger.mjs";
import { drainNotifyPending } from "./ledger-watch.mjs";
import { approveFixture } from "./due-test-helper.mjs";
import { now, setup } from "./ledger-test-fixture.mjs";

const FUTURE = "2026-11-08T15:00:00Z";

for (const blockingStatus of ["waiting_human", "escalated_human"]) {
  test(`done blocks closing parent card when a child card is ${blockingStatus} unless --force is passed`, async () => {
    const root = await setup();
    const resFile = path.join(root, `parent-res-${blockingStatus}.md`);
    await writeFile(resFile, "parent done\n");

    const parentId = `parent-${blockingStatus}`;
    const childId = `child-${blockingStatus}`;

    await main(
      [
        "add",
        "--root", root,
        "--role", "alpha",
        "--id", parentId,
        "--title", `Parent (${blockingStatus})`,
        "--due", FUTURE,
        "--channel", "100",
        "--msg-id", `self-p-${blockingStatus}`,
      ],
      { now },
    );
    await main(
      [
        "add",
        "--root", root,
        "--role", "alpha",
        "--id", childId,
        "--parent", parentId,
        "--title", `Child (${blockingStatus})`,
        "--due", FUTURE,
        "--channel", "100",
        "--msg-id", `self-c-${blockingStatus}`,
      ],
      { now },
    );

    await changeLedger(root, "alpha", (l) => {
      const child = l.items.find((i) => i.id === childId);
      child.status = blockingStatus;
    });

    await assert.rejects(
      main(
        ["done", parentId, "--root", root, "--role", "alpha", "--result", resFile],
        { now },
      ),
      (err) =>
        err?.code === "ERR_UNFINISHED_CHILDREN" &&
        err.message.includes(`${childId}(${blockingStatus})`),
    );

    const stillOpen = (await readLedger(root, "alpha")).items.find((i) => i.id === parentId);
    assert.equal(stillOpen.status, "open");

    await main(
      ["done", parentId, "--root", root, "--role", "alpha", "--result", resFile, "--force"],
      { now },
    );
    const closed = (await readLedger(root, "alpha")).items.find((i) => i.id === parentId);
    assert.equal(closed.status, "done");
  });
}

test("done blocks closing parent card when a child worker item is failed unless --force is passed", async () => {
  const root = await setup();
  const resFile = path.join(root, "parent-res-failed.md");
  await writeFile(resFile, "parent done\n");

  const parentId = "parent-failed";
  const childId = "worker-failed-1";

  await main(
    [
      "add",
      "--root", root,
      "--role", "alpha",
      "--id", parentId,
      "--title", "Parent (failed worker)",
      "--due", FUTURE,
      "--channel", "100",
      "--msg-id", "self-p-failed",
    ],
    { now },
  );

  await changeLedger(root, "alpha", (l) => {
    l.items.push({
      id: childId,
      kind: "worker",
      role: "alpha",
      name: "worker-failed-1",
      title: "Failed child worker",
      from: { msg_id: "self-w-failed", channel: "100", quote: "" },
      note: "failed worker",
      due: FUTURE,
      checked_at: null,
      parent: parentId,
      unit: null,
      tool: "codex",
      status: "failed",
      started: "2026-11-08T11:00:00Z",
      ended: "2026-11-08T11:05:00Z",
      result: null,
      exit: 1,
      worker: null,
    });
  });

  await assert.rejects(
    main(
      ["done", parentId, "--root", root, "--role", "alpha", "--result", resFile],
      { now },
    ),
    (err) =>
      err?.code === "ERR_UNFINISHED_CHILDREN" &&
      err.message.includes(`${childId}(failed)`),
  );

  const stillOpen = (await readLedger(root, "alpha")).items.find((i) => i.id === parentId);
  assert.equal(stillOpen.status, "open");

  await main(
    ["done", parentId, "--root", root, "--role", "alpha", "--result", resFile, "--force"],
    { now },
  );
  const closed = (await readLedger(root, "alpha")).items.find((i) => i.id === parentId);
  assert.equal(closed.status, "done");
});

test("done allows closing parent card when all child cards are done or dropped", async () => {
  const root = await setup();
  const resFile = path.join(root, "parent-res-closed.md");
  await writeFile(resFile, "parent done\n");

  await main(
    [
      "add",
      "--root", root,
      "--role", "alpha",
      "--id", "parent-closed-children",
      "--title", "Parent with closed children",
      "--due", FUTURE,
      "--channel", "100",
      "--msg-id", "self-p-closed",
    ],
    { now },
  );
  await main(
    [
      "add",
      "--root", root,
      "--role", "alpha",
      "--id", "child-done-1",
      "--parent", "parent-closed-children",
      "--title", "Done child",
      "--due", FUTURE,
      "--channel", "100",
      "--msg-id", "self-c-done",
    ],
    { now },
  );
  await main(
    [
      "add",
      "--root", root,
      "--role", "alpha",
      "--id", "child-dropped-1",
      "--parent", "parent-closed-children",
      "--title", "Dropped child",
      "--due", FUTURE,
      "--channel", "100",
      "--msg-id", "self-c-dropped",
    ],
    { now },
  );

  await changeLedger(root, "alpha", (l) => {
    l.items.find((i) => i.id === "child-done-1").status = "done";
    l.items.find((i) => i.id === "child-dropped-1").status = "dropped";
  });

  await main(
    ["done", "parent-closed-children", "--root", root, "--role", "alpha", "--result", resFile],
    { now },
  );
  const closed = (await readLedger(root, "alpha")).items.find((i) => i.id === "parent-closed-children");
  assert.equal(closed.status, "done");
});

test("done blocks closing parent card when a child worker item is running unless --force is passed (and notifies on --force)", async () => {
  const root = await setup();
  const resFile = path.join(root, "parent-res-running.md");
  await writeFile(resFile, "parent done\n");

  const parentId = "parent-running";
  const childId = "worker-running-1";

  await main(
    [
      "add",
      "--root", root,
      "--role", "alpha",
      "--id", parentId,
      "--title", "Parent (running worker)",
      "--due", FUTURE,
      "--channel", "100",
      "--msg-id", "self-p-running",
    ],
    { now },
  );

  await changeLedger(root, "alpha", (l) => {
    l.items.push({
      id: childId,
      kind: "worker",
      role: "alpha",
      name: "worker-running-1",
      title: "Running child worker",
      from: { msg_id: "self-w-running", channel: "100", quote: "" },
      note: "running worker",
      due: FUTURE,
      checked_at: null,
      parent: parentId,
      unit: null,
      tool: "codex",
      status: "running",
      started: "2026-11-08T11:00:00Z",
      ended: null,
      result: null,
      exit: null,
      worker: null,
    });
  });

  await assert.rejects(
    main(
      ["done", parentId, "--root", root, "--role", "alpha", "--result", resFile],
      { now },
    ),
    (err) =>
      err?.code === "ERR_UNFINISHED_CHILDREN" &&
      err.message.includes(`${childId}(running)`),
  );

  const stillOpen = (await readLedger(root, "alpha")).items.find((i) => i.id === parentId);
  assert.equal(stillOpen.status, "open");

  const sent = [];
  const notifier = {
    async send(payload) {
      sent.push(payload);
      return { id: "notify-1" };
    },
  };
  await main(
    ["done", parentId, "--root", root, "--role", "alpha", "--result", resFile, "--force", "--reason", "operator override"],
    { now, notifier },
  );
  const closed = (await readLedger(root, "alpha")).items.find((i) => i.id === parentId);
  assert.equal(closed.status, "done");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].stage, "ledger.force_close");
  assert.equal(sent[0].event.type, "ledger.force_close");
  assert.equal(sent[0].event.item_id, parentId);
  assert.equal(sent[0].event.forced, true);
  assert.deepEqual(sent[0].event.unfinished_children, [`${childId}(running)`]);
  assert.match(sent[0].content, /ledger\.force_close/);
});

test("confirm --as done blocks closing driven parent card when an unfinished child exists unless --force is passed", async () => {
  const root = await setup();
  const promptFile = path.join(root, "prompt.md");
  await writeFile(promptFile, "do the work\n");
  await mkdir(path.join(root, "config"), { recursive: true });
  await writeFile(
    path.join(root, "config", "work-ledger.json"),
    JSON.stringify({
      provider: { type: "discord", token_env: "TEST_TOKEN" },
      roles: [{ role: "alpha", humans: ["900"], wake_dir: path.join(root, "wake") }],
      drive: {
        enabled: true,
        owner_ids: ["900"],
        models: ["gpt-5.4"],
        worker: { command: [process.execPath, "-e", "process.exit(0)"] },
      },
    }),
  );

  const parentId = "driven-parent-confirm";
  const childId = "child-open-confirm";
  await main(
    [
      "add",
      "--root", root,
      "--role", "alpha",
      "--id", parentId,
      "--title", "Driven parent",
      "--due", FUTURE,
      "--channel", "100",
      "--msg-id", "self-driven-p",
      "--prompt", promptFile,
      "--result-file", path.join(root, "out.md"),
      "--model", "gpt-5.4",
    ],
    { now },
  );
  await main(
    [
      "add",
      "--root", root,
      "--role", "alpha",
      "--id", childId,
      "--parent", parentId,
      "--title", "Open child under driven parent",
      "--due", FUTURE,
      "--channel", "100",
      "--msg-id", "self-driven-c",
    ],
    { now },
  );

  const fetchImpl = async () => ({
    status: 200,
    ok: true,
    headers: { get: () => null },
    text: async () => "",
    json: async () => ({ id: "601", author: { id: "900" }, content: `${parentId} 완료 확인` }),
  });

  await assert.rejects(
    main(
      ["confirm", parentId, "--as", "done", "--root", root, "--role", "alpha", "--channel", "100", "--msg-id", "601"],
      { now, fetchImpl, env: { TEST_TOKEN: "tok" }, sleep: async () => {} },
    ),
    (err) =>
      err?.code === "ERR_UNFINISHED_CHILDREN" &&
      err.message.includes(`${childId}(open)`),
  );

  const stillOpen = (await readLedger(root, "alpha")).items.find((i) => i.id === parentId);
  assert.equal(stillOpen.status, "open");

  const sent = [];
  await main(
    ["confirm", parentId, "--as", "done", "--force", "--root", root, "--role", "alpha", "--channel", "100", "--msg-id", "601"],
    {
      now,
      fetchImpl,
      env: { TEST_TOKEN: "tok" },
      sleep: async () => {},
      notifier: { async send(payload) { sent.push(payload); return { id: "notify-confirm" }; } },
    },
  );
  const closed = (await readLedger(root, "alpha")).items.find((i) => i.id === parentId);
  assert.equal(closed.status, "done");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].event.type, "ledger.force_close");
  assert.deepEqual(sent[0].event.unfinished_children, [`${childId}(open)`]);
});

test("drop emits structured ledger.drop notification and is non-fatal when notifier fails", async () => {
  const root = await setup();
  await main(
    [
      "add",
      "--root", root,
      "--role", "alpha",
      "--id", "drop-notify-1",
      "--title", "Drop with notify",
      "--due", FUTURE,
      "--channel", "100",
      "--msg-id", "self-drop-1",
    ],
    { now },
  );
  await main(
    [
      "add",
      "--root", root,
      "--role", "alpha",
      "--id", "drop-notify-2",
      "--title", "Drop with failing notifier",
      "--due", FUTURE,
      "--channel", "100",
      "--msg-id", "self-drop-2",
    ],
    { now },
  );

  const sent = [];
  await main(
    ["drop", "drop-notify-1", "--root", root, "--role", "alpha", "--reason", "superseded"],
    {
      now,
      notifier: { async send(payload) { sent.push(payload); return { id: "notify-drop-1" }; } },
    },
  );
  assert.equal(sent.length, 1);
  assert.equal(sent[0].stage, "ledger.drop");
  assert.equal(sent[0].event.type, "ledger.drop");
  assert.equal(sent[0].event.item_id, "drop-notify-1");
  assert.equal(sent[0].event.reason, "superseded");

  const warnings = [];
  await main(
    ["drop", "drop-notify-2", "--root", root, "--role", "alpha", "--reason", "cancelled"],
    {
      now,
      warn: (msg) => warnings.push(msg),
      notifier: { async send() { throw new Error("network down"); } },
    },
  );
  const dropped = (await readLedger(root, "alpha")).items.find((i) => i.id === "drop-notify-2");
  assert.equal(dropped.status, "dropped");
  assert.ok(warnings.some((w) => w.includes("network down")));
  assert.ok(Array.isArray(dropped.notify_pending) && dropped.notify_pending.length === 1);
  assert.equal(dropped.notify_pending[0].type, "ledger.drop");
  assert.match(dropped.notify_pending[0].reason, /network down/);
});

test("add persists optional metadata fields (required_skills, preflight_base, verification_tier, depends_on, basis, origin_sha256)", async () => {
  const root = await setup();
  await writeFile(path.join(root, "ADR-042"), "# ADR-042\n");
  await main(
    [
      "add",
      "--root", root,
      "--role", "alpha",
      "--id", "meta-card-1",
      "--title", "Card with full metadata",
      "--due", FUTURE,
      "--channel", "100",
      "--msg-id", "self-meta-1",
      "--required-skills", "review-pass, short-link",
      "--preflight-base", "origin/main",
      "--verification-tier", "t2",
      "--depends-on", "dep-a, dep-b",
      "--basis", "ADR-042",
      "--origin-sha256", "deadbeef0123456789",
    ],
    { now },
  );

  const card = (await readLedger(root, "alpha")).items.find((i) => i.id === "meta-card-1");
  assert.deepEqual(card.required_skills, ["review-pass", "short-link"]);
  assert.equal(card.preflight_base, "origin/main");
  assert.equal(card.verification_tier, "T2");
  assert.deepEqual(card.depends_on, ["dep-a", "dep-b"]);
  assert.equal(card.basis, "ADR-042");
  assert.equal(card.origin_sha256, "deadbeef0123456789");
});

test("wait subcommand marks card waiting_human with reason/until/event and rejects terminal cards", async () => {
  const root = await setup();
  const resFile = path.join(root, "done-res.md");
  await writeFile(resFile, "done\n");

  await main(
    [
      "add",
      "--root", root,
      "--role", "alpha",
      "--id", "wait-card-1",
      "--title", "Waiting for human approval",
      "--due", FUTURE,
      "--channel", "100",
      "--msg-id", "self-wait-1",
    ],
    { now },
  );

  const untilIso = "2026-11-09T09:00:00Z";
  const sent = [];
  await main(
    [
      "wait",
      "wait-card-1",
      "--root", root,
      "--role", "alpha",
      "--reason", "awaiting CEO sign-off",
      "--until", untilIso,
    ],
    {
      now,
      notifier: { async send(payload) { sent.push(payload); return { id: "notify-wait-1" }; } },
    },
  );

  const waited = (await readLedger(root, "alpha")).items.find((i) => i.id === "wait-card-1");
  assert.equal(waited.status, "waiting_human");
  assert.equal(waited.note, "awaiting CEO sign-off");
  assert.equal(waited.wait_until, untilIso);
  assert.ok(Array.isArray(waited.events) && waited.events.length === 1);
  assert.equal(waited.events[0].type, "ledger.wait");
  assert.equal(waited.events[0].reason, "awaiting CEO sign-off");
  assert.equal(waited.events[0].until, untilIso);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].event.type, "ledger.wait");

  // Close the card, then verify wait rejects terminal transition
  await main(
    ["done", "wait-card-1", "--root", root, "--role", "alpha", "--result", resFile],
    { now },
  );
  await assert.rejects(
    main(["wait", "wait-card-1", "--root", root, "--role", "alpha", "--reason", "too late"], { now }),
    (err) => err?.code === "ERR_TERMINAL_CARD_MONOTONIC",
  );
});

test("drop and confirm --as dropped include unfinished_children in ledger.drop payload", async () => {
  const root = await setup();
  const promptFile = path.join(root, "drop-prompt.md");
  await writeFile(promptFile, "do work\n");
  await mkdir(path.join(root, "config"), { recursive: true });
  await writeFile(
    path.join(root, "config", "work-ledger.json"),
    JSON.stringify({
      provider: { type: "discord", token_env: "TEST_TOKEN" },
      roles: [{ role: "alpha", humans: ["900"], wake_dir: path.join(root, "wake") }],
      drive: {
        enabled: true,
        owner_ids: ["900"],
        models: ["gpt-5.4"],
        worker: { command: [process.execPath, "-e", "process.exit(0)"] },
      },
    }),
  );

  // Plain drop with unfinished child
  await main(
    ["add", "--root", root, "--role", "alpha", "--id", "drop-parent-1", "--title", "Parent", "--due", FUTURE, "--channel", "100", "--msg-id", "self-dp1"],
    { now },
  );
  await main(
    ["add", "--root", root, "--role", "alpha", "--id", "drop-child-1", "--parent", "drop-parent-1", "--title", "Child", "--due", FUTURE, "--channel", "100", "--msg-id", "self-dc1"],
    { now },
  );
  const dropSent = [];
  await main(
    ["drop", "drop-parent-1", "--root", root, "--role", "alpha", "--reason", "cancelled"],
    { now, notifier: { async send(p) { dropSent.push(p); return { id: "n1" }; } } },
  );
  assert.equal(dropSent.length, 1);
  assert.equal(dropSent[0].event.type, "ledger.drop");
  assert.deepEqual(dropSent[0].event.unfinished_children, ["drop-child-1(open)"]);
  assert.match(dropSent[0].content, /unfinished_children=drop-child-1\(open\)/);

  // Driven confirm --as dropped with unfinished child
  await main(
    [
      "add", "--root", root, "--role", "alpha", "--id", "driven-drop-p", "--title", "Driven Parent",
      "--due", FUTURE, "--channel", "100", "--msg-id", "self-ddp",
      "--prompt", promptFile, "--result-file", path.join(root, "drop-out.md"), "--model", "gpt-5.4",
    ],
    { now },
  );
  await main(
    ["add", "--root", root, "--role", "alpha", "--id", "driven-drop-c", "--parent", "driven-drop-p", "--title", "Child", "--due", FUTURE, "--channel", "100", "--msg-id", "self-ddc"],
    { now },
  );
  const fetchImpl = async () => ({
    status: 200,
    ok: true,
    headers: { get: () => null },
    text: async () => "",
    json: async () => ({ id: "701", author: { id: "900" }, content: "driven-drop-p 취소 확인" }),
  });
  const confirmSent = [];
  await main(
    ["confirm", "driven-drop-p", "--as", "dropped", "--root", root, "--role", "alpha", "--channel", "100", "--msg-id", "701"],
    {
      now,
      fetchImpl,
      env: { TEST_TOKEN: "tok" },
      sleep: async () => {},
      notifier: { async send(p) { confirmSent.push(p); return { id: "n2" }; } },
    },
  );
  assert.equal(confirmSent.length, 1);
  assert.equal(confirmSent[0].event.type, "ledger.drop");
  assert.deepEqual(confirmSent[0].event.unfinished_children, ["driven-drop-c(open)"]);
});

test("notifyLedgerEvent records notify_pending when unconfigured and respects Discord provider over NAIA_MESSENGER_URL", async () => {
  const root = await setup();
  await main(
    ["add", "--root", root, "--role", "alpha", "--id", "unconf-drop", "--title", "Unconfigured notify", "--due", FUTURE, "--channel", "100", "--msg-id", "self-ud1"],
    { now },
  );
  await main(
    ["drop", "unconf-drop", "--root", root, "--role", "alpha", "--reason", "no target"],
    { now, env: {} },
  );
  const dropped = (await readLedger(root, "alpha")).items.find((i) => i.id === "unconf-drop");
  assert.ok(Array.isArray(dropped.notify_pending) && dropped.notify_pending.length === 1);
  assert.equal(dropped.notify_pending[0].reason, "no-notify-target-configured");

  // Discord provider.type === "discord" must NOT be overridden by NAIA_MESSENGER_URL
  const requestedUrls = [];
  const res = await notifyLedgerEvent(
    { type: "ledger.drop", role: "alpha", item_id: "x1", status: "dropped", reason: "test", at: new Date(now).toISOString() },
    {
      config: { provider: { type: "discord", token_env: "CUSTOM_DISCORD_TOKEN" } },
      roleConfig: { report: { channel: "123456789" } },
      env: {
        CUSTOM_DISCORD_TOKEN: "discord-tok",
        NAIA_MESSENGER_URL: "https://messenger.example.test",
        NAIA_MESSENGER_TOKEN: "messenger-tok",
      },
      fetchImpl: async (url) => {
        requestedUrls.push(String(url));
        return { ok: true, status: 200, json: async () => ({ id: "discord-msg-1" }) };
      },
      sleep: async () => {},
    },
  );
  assert.equal(res.sent, true);
  assert.equal(requestedUrls.length, 1);
  assert.match(requestedUrls[0], /^https:\/\/discord\.com\/api\/v10\/channels\/123456789\/messages$/);
});

test("done blocks closing card with unfinished depends_on with ERR_UNFINISHED_DEPENDENCIES unless --force or deps done", async () => {
  const root = await setup();
  const resDep = path.join(root, "dep-done.md");
  const resMain = path.join(root, "main-done.md");
  await writeFile(resDep, "dep done\n");
  await writeFile(resMain, "main done\n");

  await main(
    ["add", "--root", root, "--role", "alpha", "--id", "dep-card-1", "--title", "Dep 1", "--due", FUTURE, "--channel", "100", "--msg-id", "self-dep-c1"],
    { now },
  );
  await main(
    [
      "add", "--root", root, "--role", "alpha", "--id", "main-dep-card",
      "--title", "Main depends on dep-card-1", "--due", FUTURE, "--channel", "100", "--msg-id", "self-main-c1",
      "--depends-on", "dep-card-1",
    ],
    { now },
  );

  await assert.rejects(
    main(["done", "main-dep-card", "--root", root, "--role", "alpha", "--result", resMain], { now }),
    (err) => err?.code === "ERR_UNFINISHED_DEPENDENCIES" && err.message.includes("dep-card-1(open)"),
  );

  // Close dependency first, then main card closes cleanly
  await main(["done", "dep-card-1", "--root", root, "--role", "alpha", "--result", resDep], { now });
  await main(["done", "main-dep-card", "--root", root, "--role", "alpha", "--result", resMain], { now });
  const closed = (await readLedger(root, "alpha")).items.find((i) => i.id === "main-dep-card");
  assert.equal(closed.status, "done");

  // Unfinished dependency can still be overridden with --force
  await main(
    [
      "add", "--root", root, "--role", "alpha", "--id", "main-force-dep",
      "--title", "Force override dep", "--due", FUTURE, "--channel", "100", "--msg-id", "self-main-f1",
      "--depends-on", "missing-dep-id",
    ],
    { now },
  );
  await assert.rejects(
    main(["done", "main-force-dep", "--root", root, "--role", "alpha", "--result", resMain], { now }),
    (err) => err?.code === "ERR_UNFINISHED_DEPENDENCIES" && err.message.includes("missing-dep-id(missing)"),
  );
  await main(["done", "main-force-dep", "--root", root, "--role", "alpha", "--result", resMain, "--force"], { now });
  const forced = (await readLedger(root, "alpha")).items.find((i) => i.id === "main-force-dep");
  assert.equal(forced.status, "done");
});

test("wait writes recheck_at and wait_until, supports --recheck-at/--request-ref, reconciles due_timer, and drainNotifyPending clears pending queue", async () => {
  const root = await setup();
  await approveFixture(root, {
    roles: [{ role: "alpha" }],
    due_timer: { enabled: true },
  });

  const runnerCalls = [];
  const fakeRunner = async (cmd, args) => {
    runnerCalls.push([cmd, ...args]);
    return "";
  };

  await main(
    ["add", "--root", root, "--role", "alpha", "--id", "wait-recheck-1", "--title", "Wait recheck", "--due", FUTURE, "--channel", "100", "--msg-id", "self-wr-1"],
    { now, runner: fakeRunner },
  );
  runnerCalls.length = 0;

  const recheckIso = "2026-11-10T08:30:00Z";
  await main(
    [
      "wait", "wait-recheck-1", "--root", root, "--role", "alpha",
      "--reason", "waiting external reply",
      "--recheck-at", recheckIso,
      "--request-ref", "discord:100/999888",
    ],
    {
      now,
      runner: fakeRunner,
      notifier: { async send() { throw new Error("temporary outage"); } },
      warn: () => {},
    },
  );

  const waited = (await readLedger(root, "alpha")).items.find((i) => i.id === "wait-recheck-1");
  assert.equal(waited.status, "waiting_human");
  assert.equal(waited.wait_until, recheckIso);
  assert.equal(waited.recheck_at, recheckIso);
  assert.equal(waited.request_ref, "discord:100/999888");
  assert.ok(runnerCalls.length > 0, "wait must trigger due_timer reconciliation");
  assert.equal(waited.notify_pending?.length, 1);

  // Drain pending notification once notifier recovers
  const delivered = [];
  const drained = await drainNotifyPending({
    root,
    role: "alpha",
    notifier: { async send(payload) { delivered.push(payload); return { id: "ok-1" }; } },
  });
  assert.deepEqual(drained, { attempted: 1, delivered: 1, remaining: 0 });
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].event.type, "ledger.wait");
  assert.equal(delivered[0].event.recheck_at, recheckIso);
  assert.equal(delivered[0].event.request_ref, "discord:100/999888");

  const afterDrain = (await readLedger(root, "alpha")).items.find((i) => i.id === "wait-recheck-1");
  assert.equal(afterDrain.notify_pending, undefined);
});

test("done enforces structured verification evidence for T2/T3/IT/E2E unless passed worker postwork_gate or --force", async () => {
  const root = await setup();
  const badRes = path.join(root, "bad-verif.md");
  const goodRes = path.join(root, "good-verif.md");
  await writeFile(badRes, "Finished implementation.\n");
  await writeFile(goodRes, "Finished.\n- command: `node --test`\n- exit_code: 0\n- commit_sha: 726ebdc9\n");

  await main(
    [
      "add", "--root", root, "--role", "alpha", "--id", "tier-card-1",
      "--title", "T2 card", "--due", FUTURE, "--channel", "100", "--msg-id", "self-t2-1",
      "--verification-tier", "T2",
    ],
    { now },
  );

  await assert.rejects(
    main(["done", "tier-card-1", "--root", root, "--role", "alpha", "--result", badRes], { now }),
    (err) => err?.code === "ERR_POSTWORK_VERIFICATION_MISSING",
  );

  // Structured evidence passes
  await main(["done", "tier-card-1", "--root", root, "--role", "alpha", "--result", goodRes], { now });
  assert.equal((await readLedger(root, "alpha")).items.find((i) => i.id === "tier-card-1").status, "done");

  // Passed child worker postwork_gate also satisfies the gate
  await main(
    [
      "add", "--root", root, "--role", "alpha", "--id", "tier-card-2",
      "--title", "E2E card with worker gate", "--due", FUTURE, "--channel", "100", "--msg-id", "self-t2-2",
      "--verification-tier", "E2E",
    ],
    { now },
  );
  await changeLedger(root, "alpha", (l) => {
    l.items.push({
      id: "w-passed-gate",
      kind: "worker",
      role: "alpha",
      name: "w-passed-gate",
      title: "Passed worker",
      from: { msg_id: "self-w-pass", channel: "100", quote: "" },
      note: "",
      due: FUTURE,
      checked_at: null,
      parent: "tier-card-2",
      unit: null,
      tool: "codex",
      status: "done",
      started: "2026-11-08T11:00:00Z",
      ended: "2026-11-08T11:05:00Z",
      result: badRes,
      exit: 0,
      worker: null,
      postwork_gate: { passed: true, checked_at: "2026-11-08T11:05:00Z", verification_tier: "E2E" },
    });
  });
  await main(["done", "tier-card-2", "--root", root, "--role", "alpha", "--result", badRes], { now });
  assert.equal((await readLedger(root, "alpha")).items.find((i) => i.id === "tier-card-2").status, "done");

  // --force overrides missing verification
  await main(
    [
      "add", "--root", root, "--role", "alpha", "--id", "tier-card-3",
      "--title", "T3 forced card", "--due", FUTURE, "--channel", "100", "--msg-id", "self-t2-3",
      "--verification-tier", "T3",
    ],
    { now },
  );
  await main(["done", "tier-card-3", "--root", root, "--role", "alpha", "--result", badRes, "--force"], { now });
  assert.equal((await readLedger(root, "alpha")).items.find((i) => i.id === "tier-card-3").status, "done");
});

test("validateCardBasis handles comma-separated local paths and is enforced on ledger add and ledger done", async () => {
  const root = await setup();
  await writeFile(path.join(root, "a.md"), "# A\n");
  await writeFile(path.join(root, "b.md"), "# B\n");
  const resFile = path.join(root, "done.md");
  await writeFile(resFile, "done\n");

  // Valid comma-separated local paths pass on add and done
  await main(
    [
      "add", "--root", root, "--role", "alpha", "--id", "basis-multi-ok",
      "--title", "Multi basis", "--due", FUTURE, "--channel", "100", "--msg-id", "self-bm-1",
      "--basis", "a.md, b.md",
    ],
    { now },
  );
  await main(["done", "basis-multi-ok", "--root", root, "--role", "alpha", "--result", resFile], { now });
  assert.equal((await readLedger(root, "alpha")).items.find((i) => i.id === "basis-multi-ok").status, "done");

  // Comma-separated with one missing local path fails on add
  await assert.rejects(
    main(
      [
        "add", "--root", root, "--role", "alpha", "--id", "basis-multi-bad",
        "--title", "Bad multi basis", "--due", FUTURE, "--channel", "100", "--msg-id", "self-bm-2",
        "--basis", "a.md, missing.md",
      ],
      { now },
    ),
    (err) => err?.code === "ERR_INVALID_BASIS",
  );

  // Invalid basis mutated after add is rejected on done unless --force
  await main(
    [
      "add", "--root", root, "--role", "alpha", "--id", "basis-done-check",
      "--title", "Basis done check", "--due", FUTURE, "--channel", "100", "--msg-id", "self-bm-3",
      "--basis", "a.md",
    ],
    { now },
  );
  await changeLedger(root, "alpha", (l) => {
    l.items.find((i) => i.id === "basis-done-check").basis = "https://example.com/only-url";
  });
  await assert.rejects(
    main(["done", "basis-done-check", "--root", root, "--role", "alpha", "--result", resFile], { now }),
    (err) => err?.code === "ERR_INVALID_BASIS",
  );
  await main(["done", "basis-done-check", "--root", root, "--role", "alpha", "--result", resFile, "--force"], { now });
  assert.equal((await readLedger(root, "alpha")).items.find((i) => i.id === "basis-done-check").status, "done");
});
