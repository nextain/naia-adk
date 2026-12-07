import test from "node:test";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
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
