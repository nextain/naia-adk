#!/usr/bin/env node
/**
 * browser-ut-gate.mjs - login real-browser user-journey test gate.
 *
 * A UI / web deploy change passes only with a real logged-in browser run:
 * unauthenticated `401` responses, missing execution logs or screenshot
 * paths, and JS-bundle-grep-only "proofs" are rejected with `verdict: FAIL`.
 */
import fs from 'node:fs';
import path from 'node:path';

export const FAIL_REASONS = {
  UNAUTHENTICATED: 'login required: browser run is unauthenticated (401)',
  NO_EXEC_LOG: 'missing real browser execution log',
  NO_SCREENSHOT: 'missing browser screenshot path',
  GREP_ONLY: 'JS-bundle-grep-only proof is not a browser run',
};

/**
 * Evaluate browser evidence.
 * `evidence`: { statusCodes: number[], execLog: string, screenshots: string[],
 *   jsBundleGrepOnly: boolean }
 * Returns `{ verdict: 'PASS'|'FAIL', reasons: [...] }`.
 */
export function evaluateBrowserEvidence(evidence = {}) {
  const reasons = [];
  const codes = Array.isArray(evidence.statusCodes) ? evidence.statusCodes : [];
  if (codes.includes(401)) reasons.push(FAIL_REASONS.UNAUTHENTICATED);
  if (!evidence.execLog || String(evidence.execLog).trim() === '') reasons.push(FAIL_REASONS.NO_EXEC_LOG);
  if (!Array.isArray(evidence.screenshots) || evidence.screenshots.length === 0) {
    reasons.push(FAIL_REASONS.NO_SCREENSHOT);
  }
  if (evidence.jsBundleGrepOnly === true) reasons.push(FAIL_REASONS.GREP_ONLY);
  if (reasons.length > 0) return { verdict: 'FAIL', reasons };
  return { verdict: 'PASS', reasons: [] };
}

/** CLI: `browser-ut-gate.mjs --evidence <json-file>`. Prints verdict. */
export function runGateCli(evidencePath) {
  const raw = fs.readFileSync(evidencePath, 'utf8');
  const result = evaluateBrowserEvidence(JSON.parse(raw));
  console.log(`verdict: ${result.verdict}`);
  for (const reason of result.reasons) console.log(`- ${reason}`);
  return result.verdict === 'PASS' ? 0 : 1;
}

const isMain = process.argv[1] != null && path.resolve(process.argv[1]) === new URL(import.meta.url).pathname;
if (isMain) {
  const idx = process.argv.indexOf('--evidence');
  const evidencePath = idx === -1 ? null : process.argv[idx + 1];
  if (!evidencePath) {
    console.error('usage: browser-ut-gate.mjs --evidence <evidence.json>');
    process.exit(2);
  }
  try {
    process.exit(runGateCli(path.resolve(evidencePath)));
  } catch (err) {
    console.error(`verdict: FAIL\n- evidence unreadable: ${err?.message ?? err}`);
    process.exit(1);
  }
}
