#!/usr/bin/env node
// Read-set budgets: every file an agent reads rides along on each later model
// call. When a set is over budget, split content into docs/ or docs/archive/
// instead of raising the budget. Budgets: .agents/context/context-budget.json.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function globToRegex(pattern) {
	const normalized = pattern.replace(/\\/g, '/').replace(/^\.\//, '');
	let regex = '^';
	for (let i = 0; i < normalized.length; i++) {
		const ch = normalized[i];
		if (ch === '*' && normalized[i + 1] === '*') {
			if (normalized[i + 2] === '/') {
				regex += '(?:.*/)?';
				i += 2;
			} else {
				regex += '.*';
				i += 1;
			}
		} else if (ch === '*') {
			regex += '[^/]*';
		} else if (ch === '?') {
			regex += '[^/]';
		} else if (/[.+^${}()|[\]\\]/.test(ch)) {
			regex += `\\${ch}`;
		} else {
			regex += ch;
		}
	}
	return new RegExp(`${regex}$`);
}

function expandGlob(root, pattern) {
	const normalized = pattern.replace(/\\/g, '/').replace(/^\.\//, '');
	const parts = normalized.split('/');
	const staticPrefix = [];
	for (const part of parts) {
		if (/[*?]/.test(part)) break;
		staticPrefix.push(part);
	}
	const baseDir = staticPrefix.length ? path.join(root, ...staticPrefix) : root;
	if (!fs.existsSync(baseDir)) return [];
	const re = globToRegex(normalized);
	const matches = [];
	const walk = (dir) => {
		let entries;
		try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
		for (const entry of entries) {
			if (entry.name === '.git' || entry.name === 'node_modules') continue;
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) {
				walk(full);
			} else if (entry.isFile()) {
				const rel = path.relative(root, full).replace(/\\/g, '/');
				if (re.test(rel)) matches.push({ rel, full });
			}
		}
	};
	const st = fs.statSync(baseDir);
	if (st.isFile()) {
		const rel = path.relative(root, baseDir).replace(/\\/g, '/');
		if (re.test(rel)) matches.push({ rel, full: baseDir });
	} else if (st.isDirectory()) {
		walk(baseDir);
	}
	return matches;
}

export function checkContextBudget(root) {
	const failures = [];
	const budget = JSON.parse(fs.readFileSync(path.join(root, '.agents/context/context-budget.json'), 'utf8'));
	if (!Array.isArray(budget.sets) || budget.sets.length === 0) return ['context budget has no sets'];
	for (const set of budget.sets) {
		if (!set.name || !Number.isInteger(set.max_bytes) || !Array.isArray(set.files) || set.files.length === 0) {
			failures.push(`context budget set is malformed: ${JSON.stringify(set.name ?? set)}`);
			continue;
		}
		let total = 0;
		for (const file of set.files) {
			const full = path.join(root, file);
			if (!fs.existsSync(full)) { failures.push(`context budget ${set.name} lists a missing file: ${file}`); continue; }
			total += fs.statSync(full).size;
		}
		if (total > set.max_bytes) {
			failures.push(`context budget ${set.name} is ${total} bytes (max ${set.max_bytes}); split content into docs/ or docs/archive/ instead of raising the budget`);
		}
	}
	if (budget.optional_sets !== undefined) {
		if (!Array.isArray(budget.optional_sets)) {
			failures.push('context budget optional_sets must be an array');
		} else {
			for (const set of budget.optional_sets) {
				const hasMaxTotal = Number.isInteger(set.max_bytes) && set.max_bytes > 0;
				const hasMaxPerFile = Number.isInteger(set.max_bytes_per_file) && set.max_bytes_per_file > 0;
				if (!set.name || !Array.isArray(set.globs) || set.globs.length === 0 || (!hasMaxTotal && !hasMaxPerFile)) {
					failures.push(`context budget optional set is malformed: ${JSON.stringify(set.name ?? set)}`);
					continue;
				}
				const seen = new Map();
				for (const glob of set.globs) {
					if (typeof glob !== 'string' || !glob.trim()) continue;
					for (const match of expandGlob(root, glob)) {
						seen.set(match.rel, match.full);
					}
				}
				let total = 0;
				for (const [rel, full] of [...seen.entries()].sort(([a], [b]) => a.localeCompare(b))) {
					const size = fs.statSync(full).size;
					total += size;
					if (hasMaxPerFile && size > set.max_bytes_per_file) {
						failures.push(`context budget optional set ${set.name} file ${rel} is ${size} bytes (max ${set.max_bytes_per_file} per file); trim or archive older entries instead of raising the budget`);
					}
				}
				if (hasMaxTotal && total > set.max_bytes) {
					failures.push(`context budget optional set ${set.name} is ${total} bytes (max ${set.max_bytes}); split content into docs/ or docs/archive/ instead of raising the budget`);
				}
			}
		}
	}
	return failures;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
	const failures = checkContextBudget(root);
	for (const failure of failures) console.error(`[context-budget] ${failure}`);
	if (!failures.length) console.log('context budget: PASS');
	process.exitCode = failures.length ? 1 : 0;
}
