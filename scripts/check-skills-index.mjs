#!/usr/bin/env node
// Deterministic drift gate for .agents/context/skills-index.yaml vs .agents/skills/.
// Fails (exit 1) if any indexed skill directory is missing (ghost entry), any
// on-disk skill directory is unindexed, or an entry is duplicate/incomplete.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const INDEX_REL = path.join(".agents", "context", "skills-index.yaml");
const SKILLS_DIR_REL = path.join(".agents", "skills");

/**
 * Parse top-level skill entries under `skills:` in skills-index.yaml.
 * Uses a line-based parser to stay zero-dependency across runtimes.
 */
export function parseSkillsIndex(yamlText) {
	const entries = new Map();
	const duplicates = [];
	const lines = String(yamlText || "").split(/\r?\n/);
	let inSkills = false;
	let current = null;

	for (const rawLine of lines) {
		const trimmed = rawLine.trim();
		if (!trimmed || trimmed.startsWith("#")) continue;

		if (/^skills\s*:\s*$/.test(rawLine)) {
			inSkills = true;
			current = null;
			continue;
		}
		if (!inSkills) continue;

		// Another top-level YAML key ends `skills:`.
		if (/^[^\s#]/.test(rawLine)) {
			inSkills = false;
			current = null;
			continue;
		}

		const skillMatch = rawLine.match(/^  ([A-Za-z0-9][A-Za-z0-9._-]*)\s*:\s*(.*)$/);
		if (skillMatch) {
			const name = skillMatch[1];
			const inlineVal = skillMatch[2].trim();
			if (entries.has(name)) {
				duplicates.push(name);
			}
			const record = { name, fields: {}, inlineEmpty: inlineVal === "{}" };
			entries.set(name, record);
			current = record;
			continue;
		}

		if (current) {
			const fieldMatch = rawLine.match(/^    ([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
			if (fieldMatch) {
				const key = fieldMatch[1];
				const value = fieldMatch[2].trim().replace(/^["']|["']$/g, "");
				current.fields[key] = value;
			}
		}
	}

	return { entries, duplicates };
}

/**
 * List skill directories under `.agents/skills/`.
 */
export function listOnDiskSkills(root) {
	const skillsDir = path.join(root, SKILLS_DIR_REL);
	if (!fs.existsSync(skillsDir)) return [];
	return fs
		.readdirSync(skillsDir, { withFileTypes: true })
		.filter((dirent) => dirent.isDirectory() && !dirent.name.startsWith("."))
		.map((dirent) => dirent.name)
		.sort();
}

/**
 * Validate `.agents/context/skills-index.yaml` against `.agents/skills/`.
 */
export function checkSkillsIndex(root) {
	const resolvedRoot = path.resolve(root);
	const indexPath = path.join(resolvedRoot, INDEX_REL);
	const skillsDir = path.join(resolvedRoot, SKILLS_DIR_REL);
	const errors = [];

	if (!fs.existsSync(indexPath)) {
		return {
			ok: false,
			indexed: [],
			onDisk: [],
			ghosts: [],
			missing: [],
			missingSkillMd: [],
			incomplete: [],
			duplicates: [],
			errors: [`missing skills index: ${INDEX_REL}`],
		};
	}

	const yamlText = fs.readFileSync(indexPath, "utf8");
	const { entries, duplicates } = parseSkillsIndex(yamlText);
	const indexed = [...entries.keys()].sort();
	const onDisk = listOnDiskSkills(resolvedRoot);
	const onDiskSet = new Set(onDisk);
	const indexedSet = new Set(indexed);

	const ghosts = [];
	const missingSkillMd = [];
	const incomplete = [];

	for (const name of indexed) {
		const dirPath = path.join(skillsDir, name);
		if (!onDiskSet.has(name)) {
			ghosts.push(name);
			errors.push(`ghost entry in skills-index.yaml (directory not found): ${name}`);
			continue;
		}
		if (!fs.existsSync(path.join(dirPath, "SKILL.md"))) {
			missingSkillMd.push(name);
			errors.push(`indexed skill missing SKILL.md: ${name}`);
		}
		const rec = entries.get(name);
		if (rec.inlineEmpty || !rec.fields.trigger || !rec.fields.what) {
			incomplete.push(name);
			errors.push(`incomplete skills-index.yaml entry (requires trigger and what): ${name}`);
		}
	}

	const missing = [];
	for (const name of onDisk) {
		if (!indexedSet.has(name)) {
			missing.push(name);
			errors.push(`on-disk skill not indexed in skills-index.yaml: ${name}`);
		}
	}

	for (const dup of duplicates) {
		errors.push(`duplicate entry in skills-index.yaml: ${dup}`);
	}

	return {
		ok: errors.length === 0,
		indexed,
		onDisk,
		ghosts,
		missing,
		missingSkillMd,
		incomplete,
		duplicates,
		errors,
	};
}

/**
 * Validate a list of required skill names against `.agents/skills/` and skills-index.yaml.
 * Used by work-ledger drive/worker-run to ensure required_skills exist before launch.
 */
export function validateRequiredSkills(root, requiredSkills) {
	if (!Array.isArray(requiredSkills) || requiredSkills.length === 0) {
		return { ok: true, missing: [], invalid: [] };
	}
	const resolvedRoot = path.resolve(root);
	const onDiskSet = new Set(listOnDiskSkills(resolvedRoot));
	const indexPath = path.join(resolvedRoot, INDEX_REL);
	let indexedSet = null;
	if (fs.existsSync(indexPath)) {
		indexedSet = new Set(parseSkillsIndex(fs.readFileSync(indexPath, "utf8")).entries.keys());
	}
	const missing = [];
	const invalid = [];
	for (const raw of requiredSkills) {
		if (typeof raw !== "string" || !raw.trim()) {
			invalid.push(raw);
			continue;
		}
		const name = raw.trim();
		const skillMd = path.join(resolvedRoot, SKILLS_DIR_REL, name, "SKILL.md");
		if (!onDiskSet.has(name) || !fs.existsSync(skillMd)) {
			missing.push(name);
		} else if (indexedSet && !indexedSet.has(name)) {
			missing.push(name);
		}
	}
	return { ok: missing.length === 0 && invalid.length === 0, missing, invalid };
}

function parseCliArgs(argv) {
	const opts = { root: path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."), json: false };
	for (let i = 0; i < argv.length; i += 1) {
		if (argv[i] === "--json") opts.json = true;
		else if (argv[i] === "--root") {
			const next = argv[++i];
			if (!next) throw new Error("--root requires a path");
			opts.root = path.resolve(next);
		} else {
			throw new Error(`unknown option: ${argv[i]}`);
		}
	}
	return opts;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	try {
		const opts = parseCliArgs(process.argv.slice(2));
		const result = checkSkillsIndex(opts.root);
		if (opts.json) {
			console.log(JSON.stringify(result, null, 2));
		} else if (result.ok) {
			console.log(`skills-index: PASS (${result.indexed.length} skills synced)`);
		} else {
			for (const err of result.errors) console.error(`[skills-index] ${err}`);
		}
		process.exitCode = result.ok ? 0 : 1;
	} catch (error) {
		console.error(`[skills-index] ${error.message}`);
		process.exitCode = 1;
	}
}
