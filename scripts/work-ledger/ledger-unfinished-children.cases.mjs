import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { main, readLedger, changeLedger } from "./ledger.mjs";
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
});
