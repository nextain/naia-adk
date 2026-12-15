import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  analyzeSessions,
  collectInputFiles,
  parseUsageRecord,
  recommendPlacement,
  renderAuditMarkdown,
} from './cache-ttl-audit.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.join(__dirname, 'cache-ttl-audit.mjs');

test('parseUsageRecord: parses Claude, Codex, OpenAI/AGY, Gemini, and timestamp-only records', () => {
  // 1. Claude transcript format (message.usage; input_tokens is uncached)
  const claudeLine = JSON.stringify({
    timestamp: '2026-12-15T01:00:00Z',
    session_id: 'sess-claude-1',
    role: 'coder',
    message: {
      model: 'claude-sonnet-4',
      content: 'PRIVATE_PROMPT_BODY_SHOULD_NOT_APPEAR',
      usage: {
        input_tokens: 400,
        cache_creation_input_tokens: 2000,
        cache_read_input_tokens: 6000,
        output_tokens: 150,
      },
    },
  });
  const claude = parseUsageRecord(claudeLine);
  assert.equal(claude.session_id, 'sess-claude-1');
  assert.equal(claude.role, 'coder');
  assert.equal(claude.model, 'claude-sonnet-4');
  assert.equal(claude.has_usage, true);
  assert.equal(claude.cache_write_tokens, 2000);
  assert.equal(claude.cache_read_tokens, 6000);
  assert.equal(claude.uncached_input_tokens, 400);
  assert.equal(claude.output_tokens, 150);
  assert.equal(JSON.stringify(claude).includes('PRIVATE_PROMPT_BODY'), false);

  // 2. Codex rollout format (payload.info.last_token_usage; input_tokens includes cached_input_tokens)
  const codexLine = JSON.stringify({
    created_at: 1765760400, // epoch seconds
    thread_id: 'sess-codex-1',
    payload: {
      model: 'gpt-5-codex',
      source: { subagent: { thread_spawn: { agent_role: 'reviewer' } } },
      info: {
        last_token_usage: {
          input_tokens: 5000,
          cached_input_tokens: 4200,
          output_tokens: 300,
        },
      },
    },
  });
  const codex = parseUsageRecord(codexLine);
  assert.equal(codex.timestamp_ms, 1765760400000);
  assert.equal(codex.session_id, 'sess-codex-1');
  assert.equal(codex.role, 'reviewer');
  assert.equal(codex.model, 'gpt-5-codex');
  assert.equal(codex.cache_read_tokens, 4200);
  assert.equal(codex.uncached_input_tokens, 800);
  assert.equal(codex.output_tokens, 300);

  // 3. OpenAI / Antigravity flat & usage format
  const agyLine = JSON.stringify({
    ts: 1765760460000, // epoch ms
    conversation_id: 'sess-agy-1',
    agent_role: 'planner',
    model: 'gemini-4-pro',
    usage: {
      prompt_tokens: 10000,
      prompt_tokens_details: { cached_tokens: 8500 },
      cache_write_tokens: 500,
      completion_tokens: 250,
    },
  });
  const agy = parseUsageRecord(agyLine);
  assert.equal(agy.timestamp_ms, 1765760460000);
  assert.equal(agy.session_id, 'sess-agy-1');
  assert.equal(agy.role, 'planner');
  assert.equal(agy.model, 'gemini-4-pro');
  assert.equal(agy.cache_write_tokens, 500);
  assert.equal(agy.cache_read_tokens, 8500);
  assert.equal(agy.uncached_input_tokens, 1000);
  assert.equal(agy.output_tokens, 250);

  // 4. Gemini usageMetadata format
  const geminiLine = JSON.stringify({
    timestamp: '2026-12-15T01:05:00Z',
    session_id: 'sess-gem-1',
    model: 'gemini-4-flash',
    usageMetadata: {
      promptTokenCount: 3000,
      cachedContentTokenCount: 2400,
      candidatesTokenCount: 120,
    },
  });
  const gemini = parseUsageRecord(geminiLine);
  assert.equal(gemini.cache_read_tokens, 2400);
  assert.equal(gemini.uncached_input_tokens, 600);
  assert.equal(gemini.output_tokens, 120);

  // 5. Timestamp-only fallback (no usage object)
  const tsOnly = parseUsageRecord(
    JSON.stringify({ timestamp: '2026-12-15T01:10:00Z', role: 'ops' }),
    { sessionId: 'fallback-file' },
  );
  assert.equal(tsOnly.session_id, 'fallback-file');
  assert.equal(tsOnly.role, 'ops');
  assert.equal(tsOnly.has_usage, false);
  assert.equal(tsOnly.cache_write_tokens, 0);
  assert.equal(tsOnly.cache_read_tokens, 0);

  // 6. Malformed JSON, empty lines, and records without timestamp return null
  assert.equal(parseUsageRecord(''), null);
  assert.equal(parseUsageRecord('{not-valid-json'), null);
  assert.equal(parseUsageRecord('[]'), null);
  assert.equal(parseUsageRecord(JSON.stringify({ session_id: 'no-ts' })), null);
});

test('analyzeSessions: exact gap bucketing (<=300s, 301..1800s, >1800s) and cache read/write ratio', () => {
  const baseMs = Date.parse('2026-12-15T00:00:00Z');
  // Deliberately pass timestamps out of order to verify chronological sorting
  const offsetsSec = [0, 300, 601, 2401, 4202];
  // Gaps:
  //   0 -> 300   = 300s  (<= 300s => short_hit)
  //   300 -> 601 = 301s  (301..1800s => mid_risk)
  //   601 -> 2401 = 1800s (301..1800s => mid_risk)
  //   2401 -> 4202 = 1801s (> 1800s => cold_miss)
  const records = [
    offsetsSec[3],
    offsetsSec[0],
    offsetsSec[4],
    offsetsSec[1],
    offsetsSec[2],
  ].map((sec, idx) =>
    parseUsageRecord({
      timestamp: baseMs + sec * 1000,
      session_id: 's-boundary',
      role: 'analyst',
      model: 'gemini-4-pro',
      usage: {
        cache_write_tokens: idx === 0 ? 1000 : 0,
        cache_read_tokens: 1500, // 5 * 1500 = 7500 total
        uncached_input_tokens: 200,
        output_tokens: 100,
      },
    }),
  );

  const report = analyzeSessions(records, { shortTtlSec: 300, longTtlSec: 1800, skippedLines: 2 });
  assert.equal(report.skipped_lines, 2);
  assert.equal(report.summary.total_sessions, 1);
  assert.equal(report.summary.total_turns, 5);
  assert.equal(report.summary.one_shot_sessions, 0);
  assert.equal(report.summary.total_gaps, 4);
  assert.equal(report.summary.gap_buckets.short_hit.count, 1);
  assert.equal(report.summary.gap_buckets.mid_risk.count, 2);
  assert.equal(report.summary.gap_buckets.cold_miss.count, 1);
  assert.equal(report.summary.short_ttl_miss_risk.at_risk_turns, 2);
  assert.equal(report.summary.short_ttl_miss_risk.at_risk_share, 0.5);
  assert.equal(report.summary.tokens.cache_write_tokens, 1000);
  assert.equal(report.summary.tokens.cache_read_tokens, 7500);
  assert.equal(report.summary.tokens.uncached_input_tokens, 1000);
  assert.equal(report.summary.tokens.output_tokens, 500);
  assert.equal(report.summary.tokens.cache_read_to_write_ratio, 7.5);
  assert.equal(report.summary.recommendation.action, 'PREFER_LONG_TTL');

  // Zero cache writes -> ratio is null (no divide-by-zero / Infinity)
  const zeroWriteReport = analyzeSessions([
    parseUsageRecord({ timestamp: baseMs, session_id: 's-zero' }),
    parseUsageRecord({ timestamp: baseMs + 60_000, session_id: 's-zero' }),
  ]);
  assert.equal(zeroWriteReport.summary.tokens.cache_read_to_write_ratio, null);
});

test('recommendPlacement: produces KEEP_SHORT_TTL, PREFER_LONG_TTL, and DISABLE_CACHE_OR_BATCH deterministically', () => {
  const baseMs = Date.parse('2026-12-15T02:00:00Z');

  // 1. KEEP_SHORT_TTL: multi-turn bursty sessions, >= 70% gaps <= 5m
  const burstyRecords = [];
  for (let s = 0; s < 3; s += 1) {
    for (let t = 0; t < 6; t += 1) {
      burstyRecords.push(
        parseUsageRecord({
          timestamp: baseMs + (s * 10000 + t * 45) * 1000,
          session_id: `burst-${s}`,
          role: 'coder',
          model: 'gemini-4-pro',
        }),
      );
    }
  }
  const burstyReport = analyzeSessions(burstyRecords);
  assert.equal(burstyReport.summary.recommendation.action, 'KEEP_SHORT_TTL');
  assert.equal(burstyReport.by_role.coder.recommendation.action, 'KEEP_SHORT_TTL');

  // 2. PREFER_LONG_TTL: multi-turn idle-wait sessions, >= 25% gaps in 5m..30m
  const idleRecords = [];
  for (let s = 0; s < 3; s += 1) {
    const offsets = [0, 60, 660, 720, 1420]; // gaps: 60s, 600s (mid), 60s, 700s (mid) => 50% mid_risk
    for (const sec of offsets) {
      idleRecords.push(
        parseUsageRecord({
          timestamp: baseMs + (s * 10000 + sec) * 1000,
          session_id: `idle-${s}`,
          role: 'reviewer',
          model: 'gemini-4-pro',
        }),
      );
    }
  }
  const idleReport = analyzeSessions(idleRecords);
  assert.equal(idleReport.summary.recommendation.action, 'PREFER_LONG_TTL');
  assert.equal(idleReport.by_role.reviewer.recommendation.action, 'PREFER_LONG_TTL');

  // 3. DISABLE_CACHE_OR_BATCH: >= 50% of sessions are 1-2 turn one-shots
  const oneShotRecords = [
    parseUsageRecord({ timestamp: baseMs, session_id: 'one-1', role: 'triage', model: 'gemini-4-flash' }),
    parseUsageRecord({ timestamp: baseMs, session_id: 'one-2', role: 'triage', model: 'gemini-4-flash' }),
    parseUsageRecord({ timestamp: baseMs + 30_000, session_id: 'one-2', role: 'triage', model: 'gemini-4-flash' }),
    parseUsageRecord({ timestamp: baseMs, session_id: 'multi-1', role: 'triage', model: 'gemini-4-flash' }),
    parseUsageRecord({ timestamp: baseMs + 30_000, session_id: 'multi-1', role: 'triage', model: 'gemini-4-flash' }),
    parseUsageRecord({ timestamp: baseMs + 60_000, session_id: 'multi-1', role: 'triage', model: 'gemini-4-flash' }),
  ];
  const oneShotReport = analyzeSessions(oneShotRecords);
  assert.equal(oneShotReport.summary.one_shot_sessions, 2);
  assert.equal(oneShotReport.summary.recommendation.action, 'DISABLE_CACHE_OR_BATCH');

  // 4. Empty input -> INSUFFICIENT_DATA
  assert.equal(recommendPlacement({ total_sessions: 0 }).action, 'INSUFFICIENT_DATA');
});

test('CLI: supports --json, --out-md, multiple inputs, malformed lines, and zero secret/body leakage', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cache-ttl-audit-test-'));
  try {
    const subDir = path.join(tmpDir, 'logs');
    fs.mkdirSync(subDir, { recursive: true });

    const dummySecretText = 'DUMMY_SECRET_PLACEHOLDER_DO_NOT_LEAK_000000';
    const dummyBodyText = 'CONFIDENTIAL_USER_MESSAGE_BODY_EXAMPLE';

    const file1 = path.join(subDir, 'session-a.jsonl');
    const file2 = path.join(tmpDir, 'session-b.jsonl');
    const outMd = path.join(tmpDir, 'reports', 'audit.md');

    const lines1 = [
      JSON.stringify({
        timestamp: '2026-12-15T03:00:00Z',
        session_id: 'cli-sess-1',
        role: 'coder',
        model: 'gemini-4-pro',
        prompt: dummyBodyText,
        api_key: dummySecretText,
        usage: { cache_write_tokens: 2000, cache_read_tokens: 0, uncached_input_tokens: 500, output_tokens: 100 },
      }),
      '{corrupt json line that must be skipped',
      JSON.stringify({
        timestamp: '2026-12-15T03:02:00Z',
        session_id: 'cli-sess-1',
        role: 'coder',
        model: 'gemini-4-pro',
        message: { content: dummySecretText },
        usage: { cache_write_tokens: 0, cache_read_tokens: 2000, uncached_input_tokens: 300, output_tokens: 120 },
      }),
      JSON.stringify({
        timestamp: '2026-12-15T03:12:00Z', // 10m gap => mid_risk
        session_id: 'cli-sess-1',
        role: 'coder',
        model: 'gemini-4-pro',
        body: dummyBodyText,
        usage: { cache_write_tokens: 2000, cache_read_tokens: 0, uncached_input_tokens: 400, output_tokens: 80 },
      }),
    ];
    fs.writeFileSync(file1, `${lines1.join('\n')}\n`, 'utf8');

    // Timestamp-only second file
    const lines2 = [
      JSON.stringify({ timestamp: '2026-12-15T04:00:00Z', role: 'watcher', text: dummyBodyText }),
      JSON.stringify({ timestamp: '2026-12-15T04:01:00Z', role: 'watcher', text: dummySecretText }),
      JSON.stringify({ timestamp: '2026-12-15T04:02:00Z', role: 'watcher' }),
    ];
    fs.writeFileSync(file2, `${lines2.join('\n')}\n`, 'utf8');

    const stdout = execFileSync(
      process.execPath,
      [CLI_PATH, '--input', subDir, '--input', file2, '--json', '--out-md', outMd],
      { encoding: 'utf8' },
    );

    const parsed = JSON.parse(stdout);
    assert.equal(parsed.skipped_lines, 1);
    assert.equal(parsed.summary.total_sessions, 2);
    assert.equal(parsed.summary.total_turns, 6);
    assert.equal(parsed.summary.gap_buckets.short_hit.count, 3);
    assert.equal(parsed.summary.gap_buckets.mid_risk.count, 1);
    assert.equal(parsed.summary.recommendation.action, 'PREFER_LONG_TTL');
    assert.equal(parsed.by_role.watcher.recommendation.action, 'KEEP_SHORT_TTL');

    // Verify Markdown file was written and matches renderAuditMarkdown
    assert.equal(fs.existsSync(outMd), true);
    const mdContent = fs.readFileSync(outMd, 'utf8');
    assert.equal(mdContent, renderAuditMarkdown(parsed));
    assert.ok(mdContent.includes('# Cache TTL Telemetry & Placement Audit'));
    assert.ok(mdContent.includes('PREFER_LONG_TTL'));
    assert.ok(mdContent.includes('KEEP_SHORT_TTL'));

    // Zero secret / body leakage in BOTH JSON stdout and Markdown output
    assert.equal(stdout.includes(dummySecretText), false);
    assert.equal(stdout.includes(dummyBodyText), false);
    assert.equal(mdContent.includes(dummySecretText), false);
    assert.equal(mdContent.includes(dummyBodyText), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('collectInputFiles: terminates safely on cyclic directory symlinks without duplicates', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cache-ttl-cycle-'));
  try {
    const dirA = path.join(tmpDir, 'a');
    const dirB = path.join(dirA, 'b');
    fs.mkdirSync(dirB, { recursive: true });
    const logFile = path.join(dirB, 'trace.jsonl');
    fs.writeFileSync(logFile, `${JSON.stringify({ timestamp: '2026-12-15T05:00:00Z' })}\n`, 'utf8');

    // Create a cyclic symlink b/loop -> a and a broken symlink b/dangling
    fs.symlinkSync(dirA, path.join(dirB, 'loop'));
    fs.symlinkSync(path.join(tmpDir, 'nonexistent'), path.join(dirB, 'dangling'));

    const collected = collectInputFiles([tmpDir]);
    assert.equal(collected.length, 1);
    assert.equal(fs.realpathSync(collected[0]), fs.realpathSync(logFile));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
