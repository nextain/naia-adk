import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test(".users/ dual-context mirror is removed and hook configs do not reference obsolete mirror hooks", () => {
  assert.equal(
    fs.existsSync(path.join(root, ".users")),
    false,
    ".users/ directory must not exist at repository root",
  );

  const claudeSettings = fs.readFileSync(
    path.join(root, ".claude", "settings.json"),
    "utf8",
  );
  assert.doesNotMatch(
    claudeSettings,
    /agents-context-mirror\.js/,
    ".claude/settings.json must not reference agents-context-mirror.js",
  );
  assert.doesNotMatch(
    claudeSettings,
    /context-translation-batch\.cjs/,
    ".claude/settings.json must not reference context-translation-batch.cjs",
  );
});

test("work/ directory role is codified in work/README.md and .gitignore", () => {
  const workReadmePath = path.join(root, "work", "README.md");
  assert.equal(
    fs.existsSync(workReadmePath),
    true,
    "work/README.md must exist",
  );

  const workReadme = fs.readFileSync(workReadmePath, "utf8");
  assert.match(workReadme, /`work\/`/, "work/README.md must document work/");
  assert.match(workReadme, /`projects\/`/, "work/README.md must document projects/");
  assert.match(workReadme, /`docs\/`/, "work/README.md must document docs/");
  assert.match(
    workReadme,
    /`\.agents\/work\/`/,
    "work/README.md must distinguish .agents/work/ internal runtime state",
  );

  const gitignoreLines = fs
    .readFileSync(path.join(root, ".gitignore"), "utf8")
    .split(/\r?\n/)
    .map((line) => line.trim());
  assert.ok(
    gitignoreLines.includes("work/*"),
    ".gitignore must contain work/*",
  );
  assert.ok(
    gitignoreLines.includes("!work/README.md"),
    ".gitignore must contain !work/README.md",
  );
});

test("README.md and README.ko.md document work/ vs projects/ and omit .users/ from structure tables", () => {
  for (const filename of ["README.md", "README.ko.md"]) {
    const content = fs.readFileSync(path.join(root, filename), "utf8");
    assert.doesNotMatch(
      content,
      /^\|\s*`\.users\//m,
      `${filename} must not list .users/ in its structure table`,
    );
    assert.match(
      content,
      /^\|\s*`work\/`\s*\|/m,
      `${filename} must list work/ in its directory table`,
    );
    assert.match(
      content,
      /^\|\s*`projects\/`\s*\|/m,
      `${filename} must list projects/ in its directory table`,
    );
  }
});
