import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkContextBudget } from './check-context-budget.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'context-budget-'));
try {
	fs.mkdirSync(path.join(root, '.agents/context'), { recursive: true });
	fs.writeFileSync(path.join(root, 'a.md'), 'x'.repeat(600));
	fs.writeFileSync(path.join(root, 'b.md'), 'x'.repeat(500));
	const write = (sets, optional_sets) => fs.writeFileSync(
		path.join(root, '.agents/context/context-budget.json'),
		JSON.stringify(optional_sets === undefined ? { sets } : { sets, optional_sets }),
	);
	write([{ name: 'core', max_bytes: 1100, files: ['a.md', 'b.md'] }]);
	assert.deepEqual(checkContextBudget(root), []);
	write([{ name: 'core', max_bytes: 1099, files: ['a.md', 'b.md'] }]);
	assert.match(checkContextBudget(root)[0], /core is 1100 bytes \(max 1099\)/);
	write([{ name: 'core', max_bytes: 5000, files: ['a.md', 'gone.md'] }]);
	assert.match(checkContextBudget(root)[0], /missing file: gone\.md/);
	write([{ name: 'core', files: ['a.md'] }]);
	assert.match(checkContextBudget(root)[0], /malformed/);
	write([]);
	assert.deepEqual(checkContextBudget(root), ['context budget has no sets']);

	// optional_sets: absent directory passes; oversized now/minho.md fails max_bytes_per_file
	const optSets = [{ name: 'role-now', max_bytes: 12000, max_bytes_per_file: 8000, globs: ['now/*.md'] }];
	write([{ name: 'core', max_bytes: 1100, files: ['a.md', 'b.md'] }], optSets);
	assert.deepEqual(checkContextBudget(root), []);

	fs.mkdirSync(path.join(root, 'now'), { recursive: true });
	fs.writeFileSync(path.join(root, 'now/minho.md'), 'x'.repeat(8000));
	assert.deepEqual(checkContextBudget(root), []);

	fs.writeFileSync(path.join(root, 'now/minho.md'), 'x'.repeat(8001));
	const perFileFailures = checkContextBudget(root);
	assert.equal(perFileFailures.length, 1);
	assert.match(perFileFailures[0], /role-now file now\/minho\.md is 8001 bytes \(max 8000 per file\)/);

	fs.writeFileSync(path.join(root, 'now/minho.md'), 'x'.repeat(7000));
	fs.writeFileSync(path.join(root, 'now/jimin.md'), 'x'.repeat(6000));
	const totalFailures = checkContextBudget(root);
	assert.equal(totalFailures.length, 1);
	assert.match(totalFailures[0], /role-now is 13000 bytes \(max 12000\)/);
	console.log('context budget tests passed');
} finally {
	fs.rmSync(root, { recursive: true, force: true });
}
