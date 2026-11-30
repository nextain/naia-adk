import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { extractUncheckedItems, inspectStuckCardContext } from "./idle-stuck-context.mjs";

test("extractUncheckedItems captures markdown checkboxes and Remaining bullets while ignoring None", () => {
  const md = [
    "# Summary",
    "- [x] Completed step",
    "- [ ] Run live browser scenario A",
    "",
    "## Remaining",
    "- Run live browser scenario B",
    "- None",
  ].join("\n");
  assert.deepEqual(extractUncheckedItems(md), [
    "Run live browser scenario A",
    "Run live browser scenario B",
  ]);
});

test("inspectStuckCardContext blocks idle parking when RESULT.md is partial or has unchecked items", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "idle-ctx-"));
  const resPath = path.join(tmpDir, "RESULT.md");
  fs.writeFileSync(
    resPath,
    "결과: 부분 완료\n\n## Remaining\n- [ ] Verify production regression\n",
    "utf8",
  );
  const res = inspectStuckCardContext({
    card: { id: "c1", status: "open", result: resPath },
    nowText: "# Now\n- [ ] Finish upstream abstraction\n",
  });
  assert.equal(res.canParkIdle, false);
  assert.equal(res.partialFlag, true);
  assert.equal(res.firstResultLine, "결과: 부분 완료");
  assert.deepEqual(res.unexecuted, [
    "Verify production regression",
    "Finish upstream abstraction",
  ]);
  assert.match(res.formatted, /UNEXECUTED_ITEMS_REMAINING/);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("inspectStuckCardContext allows idle parking when RESULT is complete and no unchecked items remain", () => {
  const res = inspectStuckCardContext({
    card: { id: "c2", status: "waiting_human" },
    resultText: "결과: 완료\n\n## Remaining\n- None.\n",
    nowText: "# Now\n- [x] All checks verified\n",
  });
  assert.equal(res.canParkIdle, true);
  assert.equal(res.unexecuted.length, 0);
  assert.doesNotMatch(res.formatted, /UNEXECUTED_ITEMS_REMAINING/);
});
