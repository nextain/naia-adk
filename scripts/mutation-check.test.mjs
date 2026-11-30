import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { generateMutants, runMutationCheck } from "./mutation-check.mjs";

test("generateMutants skips comments/imports and produces operator flips", () => {
  const src = [
    "// a === b",
    "import fs from 'node:fs';",
    "export function check(x, y) {",
    "  if (x === y && x >= 0) return true;",
    "  return false;",
    "}",
  ].join("\n");
  const mutants = generateMutants(src, 5);
  assert.equal(mutants.length, 1);
  assert.equal(mutants[0].line, 4);
  assert.equal(mutants[0].operator, "strict-eq-to-neq");
});

test("runMutationCheck kills mutants on real test suite and detects phantom coverage", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mut-unit-"));
  try {
    fs.mkdirSync(path.join(tmp, "scripts"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, "scripts/sample.mjs"),
      "export function isPositiveEqual(a, b) {\n  if (a === b && a >= 1) return true;\n  return false;\n}\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(tmp, "scripts/sample.strong.test.mjs"),
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { isPositiveEqual } from './sample.mjs';\ntest('strong', () => {\n  assert.equal(isPositiveEqual(2, 2), true);\n  assert.equal(isPositiveEqual(2, 3), false);\n  assert.equal(isPositiveEqual(0, 0), false);\n});\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(tmp, "scripts/sample.phantom.test.mjs"),
      "import test from 'node:test';\nimport { isPositiveEqual } from './sample.mjs';\ntest('phantom', () => { isPositiveEqual(2, 2); });\n",
      "utf8",
    );

    const strong = runMutationCheck({
      rootDir: tmp,
      filePath: "scripts/sample.mjs",
      testCmd: "node --test scripts/sample.strong.test.mjs",
      minScore: 100,
    });
    assert.equal(strong.pass, true);
    assert.equal(strong.killed, strong.total);

    const phantom = runMutationCheck({
      rootDir: tmp,
      filePath: "scripts/sample.mjs",
      testCmd: "node --test scripts/sample.phantom.test.mjs",
      minScore: 80,
    });
    assert.equal(phantom.pass, false);
    assert.equal(phantom.killed, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
