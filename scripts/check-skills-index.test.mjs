import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { checkSkillsIndex, parseSkillsIndex, validateRequiredSkills } from "./check-skills-index.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function makeWorkspace(skillsOnDisk, indexYaml) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "skills-index-test-"));
	fs.mkdirSync(path.join(dir, ".agents", "context"), { recursive: true });
	fs.mkdirSync(path.join(dir, ".agents", "skills"), { recursive: true });
	for (const skill of skillsOnDisk) {
		const name = typeof skill === "string" ? skill : skill.name;
		const createMd = typeof skill === "string" ? true : skill.skillMd !== false;
		const skillDir = path.join(dir, ".agents", "skills", name);
		fs.mkdirSync(skillDir, { recursive: true });
		if (createMd) fs.writeFileSync(path.join(skillDir, "SKILL.md"), `---\nname: ${name}\n---\n`);
	}
	if (indexYaml !== null) {
		fs.writeFileSync(path.join(dir, ".agents", "context", "skills-index.yaml"), indexYaml);
	}
	return dir;
}

test("repo skills-index.yaml matches .agents/skills/ with zero drift", () => {
	const result = checkSkillsIndex(REPO_ROOT);
	assert.equal(result.ok, true, `Expected clean skills-index, got errors: ${result.errors.join("; ")}`);
	assert.deepEqual(result.ghosts, []);
	assert.deepEqual(result.missing, []);
	assert.deepEqual(result.incomplete, []);
	assert.ok(result.indexed.length > 0);
});

test("detects ghost entries pointing to nonexistent directories", () => {
	const ws = makeWorkspace(
		["alpha"],
		"skills:\n  alpha:\n    trigger: a\n    what: alpha skill\n  ghost-skill:\n    trigger: g\n    what: missing dir\n",
	);
	try {
		const result = checkSkillsIndex(ws);
		assert.equal(result.ok, false);
		assert.deepEqual(result.ghosts, ["ghost-skill"]);
		assert.deepEqual(result.missing, []);
	} finally {
		fs.rmSync(ws, { recursive: true, force: true });
	}
});

test("detects on-disk skills missing from skills-index.yaml", () => {
	const ws = makeWorkspace(
		["alpha", "beta"],
		"skills:\n  alpha:\n    trigger: a\n    what: alpha skill\n",
	);
	try {
		const result = checkSkillsIndex(ws);
		assert.equal(result.ok, false);
		assert.deepEqual(result.ghosts, []);
		assert.deepEqual(result.missing, ["beta"]);
	} finally {
		fs.rmSync(ws, { recursive: true, force: true });
	}
});

test("detects incomplete entries, missing SKILL.md, and duplicates", () => {
	const ws = makeWorkspace(
		["alpha", { name: "no-md", skillMd: false }],
		"skills:\n  alpha: {}\n  no-md:\n    trigger: x\n    what: y\n  alpha:\n    trigger: a\n    what: dup\n",
	);
	try {
		const result = checkSkillsIndex(ws);
		assert.equal(result.ok, false);
		assert.deepEqual(result.missingSkillMd, ["no-md"]);
		assert.deepEqual(result.duplicates, ["alpha"]);
	} finally {
		fs.rmSync(ws, { recursive: true, force: true });
	}
});

test("validateRequiredSkills checks presence on disk and in index", () => {
	const ws = makeWorkspace(
		["alpha", "unindexed"],
		"skills:\n  alpha:\n    trigger: a\n    what: alpha skill\n",
	);
	try {
		assert.equal(validateRequiredSkills(ws, []).ok, true);
		assert.equal(validateRequiredSkills(ws, ["alpha"]).ok, true);
		const bad = validateRequiredSkills(ws, ["alpha", "ghost", "unindexed"]);
		assert.equal(bad.ok, false);
		assert.deepEqual(bad.missing, ["ghost", "unindexed"]);
	} finally {
		fs.rmSync(ws, { recursive: true, force: true });
	}
});

test("parseSkillsIndex ignores comments and stops at next top-level key", () => {
	const { entries } = parseSkillsIndex("# comment\nskills:\n  foo:\n    trigger: t\n    what: w\nother_section:\n  bar:\n    trigger: x\n");
	assert.deepEqual([...entries.keys()], ["foo"]);
});
