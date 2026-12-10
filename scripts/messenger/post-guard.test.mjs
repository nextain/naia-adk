import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_BANNED_PHRASES,
  checkPostGuard,
  assertPostGuard,
  hasMarkdownTable,
  hasUtcClockToken,
  hasFutureKstStamp,
  extractBannedPhrasesFromConfig,
} from './post-guard.mjs';
import { createClient } from './msg.mjs';

test('post-guard blocks default praise/flattery phrases and allows dry factual text', () => {
  for (const phrase of ['매의 눈', '100% 정확히', '완벽합니다', '초고속']) {
    const res = checkPostGuard(`확인 결과 ${phrase} 처리되었습니다.`);
    assert.equal(res.ok, false, `must block banned phrase: ${phrase}`);
    assert.equal(res.violations[0].kind, 'banned_phrase');
    assert.equal(res.violations[0].match, phrase);
    assert.throws(() => assertPostGuard(`결과: ${phrase}`), /post-guard 차단/);
  }
  assert.ok(DEFAULT_BANNED_PHRASES.length >= 4);

  const clean = checkPostGuard('원인: 스키마 누락. 조치: 검증 추가 및 테스트 12건 통과.');
  assert.equal(clean.ok, true);
  assert.equal(clean.violations.length, 0);

  // Boundary-aware check: negated word "부정확합니다" must NOT false-positive on "정확합니다"
  assert.equal(checkPostGuard('이 수치는 부정확합니다.').ok, true);
  assert.equal(checkPostGuard('이 수치는 정확합니다.').ok, false);
  assert.equal(checkPostGuard('이 수치는 부정확합니다. 하지만 저 수치는 정확합니다.').ok, false);
});

test('post-guard ignores fenced code blocks', () => {
  const withCode = '코드 예시:\n```js\nconst sample = "완벽합니다";\n| a | b |\n| --- | --- |\n| 1 | 2 |\n```\n끝.';
  const res = checkPostGuard(withCode, { blockTables: true });
  assert.equal(res.ok, true);
});

test('post-guard does NOT strip unclosed code fences (single-message bypass regression)', () => {
  const unclosedPhrase = '```txt\n완벽합니다! 정말 감사합니다.';
  const resPhrase = checkPostGuard(unclosedPhrase);
  assert.equal(resPhrase.ok, false, 'unclosed fence must not hide banned phrase');
  assert.equal(resPhrase.violations[0].match, '완벽합니다');

  const unclosedTable = '```md\n| 항목 | 결과 |\n| --- | --- |\n| 빌드 | 통과 |';
  const resTable = checkPostGuard(unclosedTable, { blockTables: true });
  assert.equal(resTable.ok, false, 'unclosed fence must not hide markdown table');
  assert.equal(resTable.violations[0].kind, 'markdown_table');

  // Unclosed 4-backtick opener wrapping an inner 3-backtick block must NOT strip the inner lines
  const unclosedNested = '````md\n```\n완벽합니다!\n```';
  const resNested = checkPostGuard(unclosedNested);
  assert.equal(resNested.ok, false, 'unclosed 4-backtick fence with inner 3-backtick lines must not strip banned phrase');
  assert.equal(resNested.violations[0].match, '완벽합니다');

  // Properly closed 4-backtick fence wrapping an inner 3-backtick block IS stripped
  const closedNested = '````md\n```\n완벽합니다!\n```\n````';
  const resClosedNested = checkPostGuard(closedNested);
  assert.equal(resClosedNested.ok, true, 'properly closed 4-backtick fence should be stripped');

  // CommonMark: 4+ space or tab-indented fence is NOT a fenced code block
  for (const indented of [
    '    ```txt\n완벽합니다!\n    ```',
    '\t```txt\n완벽합니다!\n\t```',
    '```txt\n완벽합니다!\n    ```',
  ]) {
    const resIndented = checkPostGuard(indented);
    assert.equal(resIndented.ok, false, `indented fence must not hide banned phrase: ${JSON.stringify(indented)}`);
    assert.equal(resIndented.violations[0].match, '완벽합니다');
  }

  // Zero-width characters inserted into banned phrases must be stripped before matching
  for (const obfuscated of [
    '결과: 완\u200B벽합니다.',
    '결과: 매의\u200C 눈',
    '결과: 정\uFEFF확\u2060합니다.',
  ]) {
    const resZw = checkPostGuard(obfuscated);
    assert.equal(resZw.ok, false, `zero-width obfuscated phrase must be blocked: ${JSON.stringify(obfuscated)}`);
  }
});

test('post-guard loads banned_phrases from NegativePromptsConfig file and respects enabled_scopes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'post-guard-np-'));
  try {
    const cfgPath = join(dir, 'negative-prompts.json');
    const cfg = {
      schemaVersion: 1,
      scopes: {
        internal: { banned_phrases: ['신화급 속도', '최고의 결정'] },
        external: { banned_phrases: ['내부 전용 문구'] },
      },
      enabled_scopes: ['internal'],
    };
    writeFileSync(cfgPath, JSON.stringify(cfg));

    assert.deepEqual(extractBannedPhrasesFromConfig(cfg), ['신화급 속도', '최고의 결정']);

    const blocked = checkPostGuard('신화급 속도로 완료', { env: { NAIA_NEGATIVE_PROMPTS_FILE: cfgPath } });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.violations[0].match, '신화급 속도');

    // Disabled scope phrase should not trigger when enabled_scopes excludes it
    const allowed = checkPostGuard('내부 전용 문구 테스트', { env: { NAIA_NEGATIVE_PROMPTS_FILE: cfgPath } });
    assert.equal(allowed.ok, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('post-guard blocks markdown tables only when configured', () => {
  const tableMsg = '요약:\n| 항목 | 결과 |\n| --- | --- |\n| 빌드 | 통과 |';
  assert.equal(hasMarkdownTable(tableMsg), true);
  assert.equal(checkPostGuard(tableMsg, { env: {} }).ok, true);
  assert.equal(checkPostGuard(tableMsg, { blockTables: true }).ok, false);
  assert.equal(checkPostGuard(tableMsg, { env: { NAIA_POST_GUARD_BLOCK_TABLES: '1' } }).ok, false);
});

test('msg.mjs client.post enforces post-guard before hitting the server', async (t) => {
  let postHits = 0;
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const p = url.pathname.replace('/api/portal/messenger', '');
    res.setHeader('Content-Type', 'application/json');
    if (p === '/channels') return res.end(JSON.stringify([{ id: 'c1', name: '일반' }]));
    if (p === '/channels/c1/messages' && req.method === 'POST') {
      postHits++;
      return res.end(JSON.stringify({ id: 'm1', body: 'ok' }));
    }
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());

  const dir = mkdtempSync(join(tmpdir(), 'post-guard-msg-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const client = createClient({
    url: `http://127.0.0.1:${server.address().port}`,
    token: 'tok-test',
    env: {},
  });

  const badFile = join(dir, 'bad.md');
  writeFileSync(badFile, '정말 매의 눈이십니다! 100% 정확히 맞았습니다.');
  await assert.rejects(() => client.post('일반', '-', badFile), /post-guard 차단/);
  assert.equal(postHits, 0, 'blocked message must not be sent to server');

  const tableFile = join(dir, 'table.md');
  writeFileSync(tableFile, '| A | B |\n| --- | --- |\n| 1 | 2 |');
  const strictClient = createClient({
    url: `http://127.0.0.1:${server.address().port}`,
    token: 'tok-test',
    env: { NAIA_POST_GUARD_BLOCK_TABLES: '1' },
  });
  await assert.rejects(() => strictClient.post('일반', '-', tableFile), /마크다운 표/);
  assert.equal(postHits, 0, 'blocked table message must not be sent to server');

  const okFile = join(dir, 'ok.md');
  writeFileSync(okFile, '원인 확인 완료. 수정 반영 후 테스트 통과.');
  const sent = await client.post('일반', '-', okFile);
  assert.equal(sent.id, 'm1');
  assert.equal(postHits, 1);
});

test('hasMarkdownTable and checkPostGuard catch zero-width obfuscated Markdown tables', () => {
  const zwTable = '| A | B |\n|\u200B --- |\uFEFF --- |\n| 1 | 2 |';
  assert.equal(hasMarkdownTable(zwTable), true);
  const res = checkPostGuard(zwTable, { blockTables: true });
  assert.equal(res.ok, false);
  assert.ok(res.violations.some((v) => v.kind === 'markdown_table'), `expected table violation, got: ${JSON.stringify(res.violations)}`);
});

test('hasUtcClockToken catches UTC clock times, not look-alikes', () => {
  for (const hit of ['07:15Z 에 끝', '7:15Z', '07:15:30Z', '2026-12-10T07:15:00Z', '07:15 UTC', '07:15UTC']) {
    assert.equal(hasUtcClockToken(hit), true, hit);
  }
  const miss = [
    '16:15 KST', '16:15', '글 01M9FDE66ZVA4G9DT8VBKWTZD8', '커밋 09df774d3a1b', 'Zoo of 3 Buzz', 'quiz 12:30 Zeal',
    'https://x.io/a/07:15Z', '```\n07:15Z\n```',
    'A:BZ', '12:34Zebra', 'v1:2Z', '/home/x/07:15Z.log',
    '16:15 UTC+9', '16:15 UTC+09:00', 'UTC+9 16:15', 'UTC+09:00 16:15',
    'https://x.io/?t=2026-12-10T07:15:00Z',
  ];
  for (const text of miss) assert.equal(hasUtcClockToken(text), false, text);
});

test('hasUtcClockToken catches hyphen ranges and other UTC spellings', () => {
  const hit = [
    '06:00-07:15Z', '06:00-07:15 UTC', '기간 06:00-07:15 UTC 사이',
    '07:15 utc', '07:15 (UTC)', '07:15  UTC', '07:15\u00a0UTC', 'UTC 07:15', 'utc07:15',
    '07시 15분 UTC', '07시 UTC', '07:15+00:00', '07:15 GMT', '시각:07:15Z', '07：15Z',
    '`07:15Z`', 'https://x.io/a 07:15Z',
  ];
  for (const text of hit) assert.equal(hasUtcClockToken(text), true, text);
});

test('hasUtcClockToken fx3: UTC+0, AM/PM, prefix forms, URL edges', () => {
  const hit = [
    '07:15:30Z', '07:15~07:30Z', '07:15 UTC+0', '07:15 UTC+00:00',
    'https://x.io/d/abc,07:15Z', '<https://x.io/a>07:15Z',
    '7 AM UTC', '7am UTC', '07:15 AM UTC', '7:15 PM UTC', 'UTC: 07:15', 'UTC 2026-12-10 07:15', 'UTC 7시',
    '07:15 Z', '07:15 Zulu', '16:15 KST (UTC 07:15)', // 마지막은 KST 먼저 쓰고 UTC 곁들인 글. 막는 것이 의도.
  ];
  for (const text of hit) assert.equal(hasUtcClockToken(text), true, text);
  const miss = [
    '16:15 UTC+9', '16:15 UTC+09:00', '16:15 UTC  +9', 'UTC+9 16:15',
    'HTTPS://x.io/?t=2026-12-10T07:15:00Z', 'https://x.io/?t=2026-12-10T07:15:00Z',
    '[문서](https://x.io/?t=2026-12-10T07:15:00Z) 16:15 KST',
    'UTC 기준 문서 07:15 KST', 'UTC 기준으로 정리, 16:15 KST',
    '글 01M9FDE66ZVA4G9DT8VBKWTZD8', '커밋 09df774d3a1b', 'A:BZ', '12:34Zebra', 'v1:2Z',
    '/home/x/07:15Z.log', '```\n07:15Z\n```', '16:15 KST', '16:15', '10:00 utcnow', 'quiz 12:30 Zeal',
  ];
  for (const text of miss) assert.equal(hasUtcClockToken(text), false, text);
});

test('hasUtcClockToken has no backtracking blowup on 50k-char input', () => {
  const inputs = [' '.repeat(50000) + 'x', '07:15' + ' '.repeat(50000), '7 '.repeat(25000), 'UTC '.repeat(12500), '07:15 (UTC'.repeat(5000), '06:00-'.repeat(8000), '7am '.repeat(12500)];
  const t0 = Date.now();
  for (const x of inputs) hasUtcClockToken(x);
  assert.ok(Date.now() - t0 < 1000, `took ${Date.now() - t0}ms`);
});

test('hasUtcClockToken fx4: no quadratic backtracking after UTC (each under 1s)', () => {
  const inputs = [
    'UTC' + ' '.repeat(50000) + 'x',
    'UTC' + '\u00a0'.repeat(50000) + 'x',
    'UTC' + ' '.repeat(25000) + ':' + ' '.repeat(25000) + 'x',
  ];
  for (const x of inputs) {
    const t0 = Date.now();
    hasUtcClockToken(x);
    assert.ok(Date.now() - t0 < 1000, `took ${Date.now() - t0}ms`);
  }
});

test('hasUtcClockToken fx4: spaced Z is not a time before Hangul, hyphen, slash', () => {
  for (const text of ['오후 3:00 Z세대 설명회', '1:20 z-score', '3:00 Z/A 판정']) assert.equal(hasUtcClockToken(text), false, text);
  for (const text of ['07:15 Z', '(07:15 Z)', '10:00 Z,']) assert.equal(hasUtcClockToken(text), true, text);
});

test('hasFutureKstStamp blocks the 12/10 accident stamps (now fixed at 20:40 KST)', () => {
  const now = new Date('2026-12-10T11:40:00Z');
  // 실제 사고 세 건: 본문 20:50/20:55/21:00, 실제 올린 시각 20:40/20:41/20:43 KST
  const hit = [
    '작업 끝났어요. 지금 20:50 KST',
    '완료했습니다 20:55 KST',
    '배포합니다 21:00 KST',
    '20:50(KST)',
    '12/10 21:00 KST',
    '12월 10일 21:00 KST',
    '2026-12-10 21:00 KST',
    '2026-12-10 20:55 KST 도착',
    '20:44 KST',
  ];
  for (const text of hit) assert.equal(hasFutureKstStamp(text, now), true, text);
  const miss = [
    '22:00 KST 예정',
    '22:00 KST까지 드리겠습니다',
    '01:00 KST 까지 드리겠습니다',
    '19:00 KST에 끝났습니다',
    '20:42 KST',
    '20:43 KST',
    '12/09 20:50 KST',
    '12월 9일 20:50 KST',
    '2026-12-09 20:50 KST',
    '20:50',
    '내일 20:50에 봅시다',
    '```\n20:50 KST\n```',
    'https://x.io/21:30KST',
  ];
  for (const text of miss) assert.equal(hasFutureKstStamp(text, now), false, text);
});

test('hasFutureKstStamp marks only bare future stamps: paren check and midnight rollover', () => {
  // "(21:30 KST 확인)"·"현재 21:30 KST" 는 21:10 에 막힌다. 뒤에 표지가 있어야 통과.
  const evening = new Date('2026-12-10T12:10:00Z');
  for (const text of ['(21:30 KST 확인)', '현재 21:30 KST']) assert.equal(hasFutureKstStamp(text, evening), true, text);
  assert.equal(hasFutureKstStamp('21:30 KST 예정', evening), false);
  // 자정 넘김: 00:05 에 쓴 "23:50 KST" 는 어제로 본다. "00:10 KST" 는 미래라 막힌다.
  const midnight = new Date('2026-12-10T15:05:00Z');
  assert.equal(hasFutureKstStamp('23:50 KST', midnight), false);
  assert.equal(hasFutureKstStamp('00:10 KST', midnight), true);
  assert.equal(hasFutureKstStamp('00:10 KST 예정', midnight), false);
});

test('hasFutureKstStamp fix1: whole clause, clause boundaries, yesterday words, word-boundary markers', () => {
  const now = new Date('2026-12-10T11:40:00Z');
  // 1. 3회차 규칙: 6자 창 밖 표지는 인정하지 않는다
  assert.equal(hasFutureKstStamp('20:50 KST' + ' '.repeat(101) + '예정', now), true); // 3회차 규칙: 동사 표지 없음
  assert.equal(hasFutureKstStamp('20:50 KST' + ' '.repeat(60000) + '예정', now), true); // 3회차 규칙: 동사 표지 없음
  // 2. 3회차 규칙: ; ! ? ] } 뒤 표지도 6자 창 밖이면 막는다. , . ) 줄바꿈 뒤는 그대로 막는다
  for (const text of ['20:50 KST 확인; 예정', '20:50 KST 확인! 예정', '20:50 KST 확인? 예정', '[20:50 KST 확인] 예정', '{20:50 KST 확인} 예정']) {
    assert.equal(hasFutureKstStamp(text, now), true, text); // 3회차 규칙: 동사 표지 없음
  }
  for (const text of ['20:50 KST 확인, 예정', '20:50 KST 확인. 예정', '(20:50 KST 확인) 예정', '20:50 KST 확인\n예정', '20:50 KST 확인，예정', '20:50 KST 확인。예정']) {
    assert.equal(hasFutureKstStamp(text, now), true, text);
  }
  // 3. 날짜 없이 어제·그제·그저께
  for (const text of ['어제 23:50 KST에 게시한 글입니다', '그제 23:50 KST 글', '그저께 20:50 KST 글', '어제 오전 20:50 KST 글']) {
    assert.equal(hasFutureKstStamp(text, now), false, text);
  }
  assert.equal(hasFutureKstStamp('오늘 20:50 KST 글', now), true);
  assert.equal(hasFutureKstStamp('어제 확인했고 오늘 20:50 KST 글', now), true);
  assert.equal(hasFutureKstStamp('어제 일했다. 20:50 KST 글', now), true);
  // 4. 표지는 낱말·어미 경계로
  for (const text of ['20:50 KST에 환경을 확인했습니다', '20:50 KST에 올린 글입니다', '20:50 KST 경로를 확인', '20:50 KST 경우에 따라', '20:50 KST에 올렸습니다', '20:50 KST 후보 확인', '20:50 KST 사후 보고', '20:50 KST에 보낸 글']) {
    assert.equal(hasFutureKstStamp(text, now), true, text);
  }
  for (const text of ['20:50 KST경 올립니다', '20:50 KST쯤', '20:50 KST 쯤 도착', '20:50 KST 후에 확인', '20:50 KST까지']) {
    assert.equal(hasFutureKstStamp(text, now), false, text);
  }
  // 3회차 규칙: 동사 표지 없음 (`경에`는 낱말 경계가 아니라 표지 아님)
  for (const text of ['20:50 KST 경에 봅니다', '20:50 KST에 올리겠습니다', '20:50 KST에 올릴 예정', '20:50 KST에 올립니다', '20:50 KST 예정입니다', '20:50 KST에 보낼게요', '20:50 KST에 다시 올립니다']) {
    assert.equal(hasFutureKstStamp(text, now), true, text); // 3회차 규칙: 동사 표지 없음
  }
  // 지켜야 할 기존 사례
  assert.equal(hasFutureKstStamp('12/11 01:00 KST 까지', now), false);
  assert.equal(hasFutureKstStamp('12/09 21:00 KST', now), false);
  assert.equal(hasFutureKstStamp('(20:30 KST)', now), false);
  assert.equal(hasFutureKstStamp('20:43 KST', now), false);
  assert.equal(hasFutureKstStamp('20:44 KST', now), true);
  assert.equal(hasFutureKstStamp('23:50 KST', new Date('2026-12-10T15:05:00Z')), false);
});

test('hasFutureKstStamp fix2: full-word markers, after-word bounds, date-word scope', () => {
  const now = new Date('2026-12-10T11:40:00Z');
  // 1. 드 표지는 어미 전체로: 완료형은 막히고 예정형만 통과
  for (const text of ['20:50 KST에 올려드렸습니다', '20:50 KST에 보내드렸습니다', '20:50 KST에 보여드렸습니다']) {
    assert.equal(hasFutureKstStamp(text, now), true, text);
  }
  // 3회차 규칙: 동사 표지 없음 (예정형 드림도 막힌다)
  for (const text of ['20:50 KST에 올려드리겠습니다', '20:50 KST에 올려드릴게요', '20:50 KST에 올려드립니다', '20:50 KST에 보내드릴 예정', '20:50 KST에 보내드립니다', '20:50 KST에 보여드리겠습니다', '20:50 KST에 보여드릴게요']) {
    assert.equal(hasFutureKstStamp(text, now), true, text); // 3회차 규칙: 동사 표지 없음
  }
  // 볼·보자도 낱말 전체로: 볼펜·볼일은 표지 아님
  assert.equal(hasFutureKstStamp('20:50 KST에 볼펜으로 적었습니다', now), true);
  assert.equal(hasFutureKstStamp('20:50 KST에 볼일을 봅니다', now), true);
  assert.equal(hasFutureKstStamp('20:50 KST에 볼게요', now), true); // 3회차 규칙: 동사 표지 없음
  // 2. 후·뒤는 에·로 계열 뒤에만 표지
  for (const text of ['20:50 KST 후임에게 전달했습니다', '20:50 KST 뒤이어 완료했습니다']) {
    assert.equal(hasFutureKstStamp(text, now), true, text);
  }
  for (const text of ['20:50 KST 후에 확인하겠습니다', '20:50 KST 뒤에 공유할 예정', '20:50 KST 후로 미루겠습니다']) {
    assert.equal(hasFutureKstStamp(text, now), false, text);
  }
  // 3. 다른 절·별개 내용의 어제·그제는 무시
  for (const text of ['어제와 별개로 20:50 KST에 완료했습니다', '어제 논의했고 20:50 KST에 완료했습니다', '그제 논의했고 20:50 KST에 완료했습니다']) {
    assert.equal(hasFutureKstStamp(text, now), true, text);
  }
  // 4. 3회차 규칙: 붙은 날짜만 본다 (멀리 있는 어제는 무시)
  assert.equal(hasFutureKstStamp('어제 오후 세 시에 확인했던 23:50 KST 글', now), true); // 3회차 규칙: 동사 표지 없음
  assert.equal(hasFutureKstStamp('어제 있었던 일을 정리한 19:00 KST 보고', now), false);
  // REVIEW-2 정상 사례 보강: 목표 표지, 그제 단독, -려던 회상은 표지 아님
  for (const text of ['22:00 KST 목표', '그제 20:50 KST 글']) {
    assert.equal(hasFutureKstStamp(text, now), false, text);
  }
  assert.equal(hasFutureKstStamp('22:00 KST에 시작합니다', now), true); // 3회차 규칙: 동사 표지 없음
  assert.equal(hasFutureKstStamp('20:50 KST에 올리려던 글입니다', now), true);
});

test('hasFutureKstStamp fix3: attached dates only, 6-char window, no verb markers', () => {
  const now = new Date('2026-12-10T11:40:00Z');
  // REVIEW-3 1번: 보고·최고·별개 꼴. 날짜가 시각에 바로 붙지 않으면 오늘로 보고 막는다.
  for (const text of ['어제 받은 보고 23:50 KST 분을 확인했습니다', '어제 드린 보고 23:50 KST 기준입니다', '어제 최고 기록 23:50 KST 였습니다', '어제 별개 건으로 23:50 KST 배포']) {
    assert.equal(hasFutureKstStamp(text, now), true, text);
  }
  // REVIEW-3 2번: 다른 절의 어제. 낱말이 사이에 끼면 붙은 날짜가 아니다.
  for (const text of ['어제는 쉬었지만 20:50 KST에 완료했습니다', '어제 논의했는데 20:50 KST에 완료했습니다', '어제 논의했으며 20:50 KST에 완료했습니다', '어제 논의해서 20:50 KST에 완료했습니다', '어제 논의하고서 20:50 KST에 완료했습니다', '어제 논의했지만 별 문제 없이 20:50 KST에 완료했습니다', '어제 말씀드린 건 20:50 KST에 완료했습니다']) {
    assert.equal(hasFutureKstStamp(text, now), true, text);
  }
  // REVIEW-3 3번: 낱말 경계 없는 어제·그제.
  for (const text of ['그제야 20:50 KST에 완료했습니다', '어제오늘 20:50 KST에 완료했습니다']) {
    assert.equal(hasFutureKstStamp(text, now), true, text);
  }
  // REVIEW-3 4번: 과거 완료 보고. 동사 표지가 없으므로 막는다.
  for (const text of ['20:50 KST에 확인할 것을 확인했습니다', '20:50 KST에 확인할 수 있었습니다', '20:50 KST에 올릴 때 확인했습니다', '20:50 KST에 보낼 때 첨부했습니다', '20:50 KST에 보자고 했던 건 끝냈습니다']) {
    assert.equal(hasFutureKstStamp(text, now), true, text);
  }
  // REVIEW-3 권고 5: 맨 `겠` 꼴. 동사 표지가 없으므로 막는다.
  for (const text of ['20:50 KST에 배포 완료했습니다 확인 부탁드리겠습니다', '20:50 KST에 완료했는데 원인은 모르겠습니다', '20:50 KST에 확인했겠지만 완료입니다']) {
    assert.equal(hasFutureKstStamp(text, now), true, text);
  }
  // REVIEW-3 권고 6: 흔한 과거 날짜 꼴. 붙은 날짜라 어제로 보고 통과한다.
  for (const text of ['12/09(수) 21:00 KST 배포', '2026.12.09 21:00 KST 배포', '어제(12/09) 21:00 KST 배포']) {
    assert.equal(hasFutureKstStamp(text, now), false, text);
  }
  // REVIEW-3 권고 7: 시각 뒤 날짜 괄호.
  assert.equal(hasFutureKstStamp('23:50 KST (어제) 글', now), false);
  assert.equal(hasFutureKstStamp('23:50 KST (12/09) 글', now), false);
  // 지시서 5번: `에 올리겠습니다`는 막힌다.
  assert.equal(hasFutureKstStamp('21:00 KST 에 올리겠습니다', now), true);
  // 엄격한 낱말 경계: `예정보다`·`예정입니다`는 표지가 아니다(문서에도 적음).
  for (const text of ['20:50 KST 예정보다 빠릅니다', '20:50 KST 예정입니다']) {
    assert.equal(hasFutureKstStamp(text, now), true, text);
  }
});

test('hasFutureKstStamp fix4: invalid dates are dropped, not skipped (REVIEW-4 blocking 1)', () => {
  const now = new Date('2026-12-10T11:40:00Z');
  // 앞 날짜가 날짜 꼴이 아니면 날짜만 버리고 오늘 시각으로 보고 막는다.
  for (const text of ['빌드 2.40 21:00 KST에 배포했습니다', '99.9 21:00 KST 완료', '13/45 21:00 KST에 배포했습니다']) {
    assert.equal(hasFutureKstStamp(text, now), true, text);
  }
  // 뒤 괄호가 날짜 꼴이 아니면 괄호를 무시하고 창은 시각(+KST) 바로 뒤에서 본다.
  for (const text of ['21:00 KST (34/34) 통과했습니다', '21:00 KST (2/40) 진행', '21:00 KST (0.5) 완료']) {
    assert.equal(hasFutureKstStamp(text, now), true, text);
  }
  // 문서에 고정한 결정: 날짜 꼴이 아닌 괄호 뒤 표지는 보지 않으므로 막힌다.
  assert.equal(hasFutureKstStamp('21:00 KST (34/34) 예정', now), true);
  // 날짜 꼴이 성립하는 괄호는 그대로 날짜로 본다.
  assert.equal(hasFutureKstStamp('23:50 KST (어제) 글', now), false);
  assert.equal(hasFutureKstStamp('23:50 KST (12/09) 글', now), false);
});

test('hasFutureKstStamp fix4: bare 전 is not a marker, only 전까지·전에 (REVIEW-4 rec 3)', () => {
  const now = new Date('2026-12-10T11:40:00Z');
  // 맨 `전` 뒤 공백(`전 직원`, `전 구간`)은 표지가 아니라 막는다.
  for (const text of ['21:00 KST에 전 직원에게 공지했습니다', '21:00 KST 전 구간 배포 완료했습니다']) {
    assert.equal(hasFutureKstStamp(text, now), true, text);
  }
  // `전까지`·`전에`처럼 뒤에 `까지`·`에`가 바로 붙을 때만 표지라 통과한다.
  for (const text of ['21:00 KST 전까지 배포 완료', '21:00 KST 전에 올리겠습니다']) {
    assert.equal(hasFutureKstStamp(text, now), false, text);
  }
});

test('hasFutureKstStamp has no blowup on 50k-char input (each under 50ms)', () => {
  const now = new Date('2026-12-10T11:40:00Z');
  const inputs = [
    'x'.repeat(50000),
    ' '.repeat(50000),
    '19:00 KST '.repeat(5000),
    '22:00 KST 예정 '.repeat(4000),
    '12월 10일 '.repeat(5000),
    '20:50' + ' '.repeat(50000),
    '1'.repeat(50000),
    '1:'.repeat(25000),
    '12/10 '.repeat(8000),
    '22:00 KST '.repeat(5000) + '예정',
    '22:00 KST '.repeat(5000) + 'x',
    '22:00 KST 확인 '.repeat(3500) + '예정',
    '20:50 KST' + ' '.repeat(50000) + '예정',
    '어제 ' + '20:50 KST '.repeat(5000),
    '어제 논의했고 20:50 KST '.repeat(3000),
    '어제 ' + 'x'.repeat(49000) + ' 20:50 KST',
  ];
  for (const x of inputs) {
    const t0 = performance.now();
    hasFutureKstStamp(x, now);
    assert.ok(performance.now() - t0 < 50, `took ${performance.now() - t0}ms`);
  }
});
