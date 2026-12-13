import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { classifyIntakeMessage } from "./intake-filter.mjs";
import { emptyWatchState, sanitizeWatchState } from "./ledger-watch-state.mjs";
import { watch } from "./ledger-watch.mjs";
import { readLedger } from "./ledger.mjs";

test("R8: deterministic rejection of approval codes, chatter, and untagged broadcasts", () => {
  const strict = { enabled: true, mode: "strict", min_chars: 16 };

  // Approval / gate codes
  for (const body of [
    "PLAN-123",
    "PLAN-123 STEP-2",
    "<@bot> APPROVE-42.1",
    "GATE-P6-01 ACK-99",
    "CONFIRM-2026.12.13",
    "[STEP-3]",
  ]) {
    const res = classifyIntakeMessage({ body }, { ownMention: true, filterConfig: strict });
    assert.equal(res.accept, false, `expected reject for ${body}`);
    assert.equal(res.reason, "approval_code");
  }

  // Untagged broadcasts
  for (const body of [
    "@everyone 공지사항입니다. 내일 점검 예정입니다.",
    "@here 서버 모니터링 확인 중입니다",
  ]) {
    const res = classifyIntakeMessage(
      { body, mention_everyone: true },
      { mentions: { everyoneOrHere: true }, ownMention: false, ownReply: false, inDirectChannel: false, filterConfig: strict },
    );
    assert.equal(res.accept, false, `expected reject for ${body}`);
    assert.equal(res.reason, "broadcast_only");
  }

  // Ack chatter / greetings / emoji-only / status pings
  for (const body of [
    "ok",
    "LGTM!",
    "thanks.",
    "status?",
    "alive?",
    "ㅇㅋ",
    "네",
    "감사합니다!",
    "확인했습니다",
    "ㅋㅋㅋ",
    "👍👍",
    "<@bot> ok",
  ]) {
    const res = classifyIntakeMessage({ body }, { ownMention: true, filterConfig: strict });
    assert.equal(res.accept, false, `expected reject for ${body}`);
    assert.equal(res.reason, "ack_chatter");
  }

  // Strict-mode short chatter with zero actionable signal
  const shortNoise = classifyIntakeMessage(
    { body: "오늘 날씨 좋네" },
    { ownMention: true, filterConfig: strict },
  );
  assert.equal(shortNoise.accept, false);
  assert.equal(shortNoise.reason, "short_chatter");
});

test("R8: 100% preservation of real short Korean and English human directives", () => {
  const strict = { enabled: true, mode: "strict", min_chars: 16 };

  const realDirectives = [
    "배포해",
    "이거 고쳐줘",
    "확인해서 처리해",
    "롤백해",
    "재시작해",
    "빌드해",
    "커밋해",
    "PR 올려",
    "로그 봐",
    "revert #42",
    "restart api",
    "fix auth bug",
    "check /var/log/a",
    "deploy now",
    "merge PR",
    "어떻게 됐어?",
    "#task 짧은 메모",
    "[작업] 확인",
  ];

  for (const body of realDirectives) {
    const res = classifyIntakeMessage(
      { body },
      { ownMention: true, filterConfig: strict },
    );
    assert.equal(res.accept, true, `expected ACCEPT for real directive: "${body}" (got ${res.reason})`);
  }

  // Broadcast with explicit #task tag is accepted
  const taggedBroadcast = classifyIntakeMessage(
    { body: "@everyone #task 배포 일정 확인", mention_everyone: true },
    { mentions: { everyoneOrHere: true }, ownMention: false, filterConfig: strict },
  );
  assert.equal(taggedBroadcast.accept, true);
  assert.equal(taggedBroadcast.reason, "explicit_task_tag");
});

test("R8: intake_filtered counters survive watch-state sanitization and watch() blocks noise while accepting directives", async (t) => {
  const state = emptyWatchState();
  state.intake_filtered["dev:approval_code"] = 3;
  state.intake_filtered["dev:ack_chatter"] = 2;
  const { state: sanitized, stateError } = sanitizeWatchState(state, new Map(), []);
  assert.equal(stateError, undefined);
  assert.deepEqual(sanitized.intake_filtered, {
    "dev:approval_code": 3,
    "dev:ack_chatter": 2,
  });

  const root = await mkdtemp(path.join(tmpdir(), "p6-intake-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const now = Date.parse("2026-12-13T05:00:00.000Z");
  const config = {
    intake: {
      enabled: true,
      defaultDueMinutes: 120,
      filter: { enabled: true, mode: "strict", min_chars: 16 },
    },
    roles: [
      {
        role: "dev",
        channels: ["ch-1"],
        human_ids: ["human-1"],
        user_ids: ["bot-dev"],
      },
    ],
  };
  const messages = [
    { id: "m-code", author_id: "human-1", body: "<@bot-dev> PLAN-123 STEP-2", created_at: new Date(now - 5000).toISOString() },
    { id: "m-ack", author_id: "human-1", body: "<@bot-dev> ㅇㅋ", created_at: new Date(now - 4000).toISOString() },
    { id: "m-bcast", author_id: "human-1", body: "@everyone 공지사항 확인 바랍니다", mention_everyone: true, created_at: new Date(now - 3000).toISOString() },
    { id: "m-real-ko", author_id: "human-1", body: "<@bot-dev> 롤백해", created_at: new Date(now - 2000).toISOString() },
    { id: "m-real-en", author_id: "human-1", body: "<@bot-dev> revert #42", created_at: new Date(now - 1000).toISOString() },
  ];
  const adapter = { messages: async () => messages };
  await watch({ root, config, adapter, now });

  const ledger = await readLedger(root, "dev");
  const msgIds = ledger.items.map((i) => i.from.msg_id).sort();
  assert.deepEqual(msgIds, ["m-real-en", "m-real-ko"]);

  const watchState = JSON.parse(
    await readFile(path.join(root, ".agents/work/ledger/watch-state.json"), "utf8"),
  );
  assert.equal(watchState.intake_filtered["dev:approval_code"], 1);
  assert.equal(watchState.intake_filtered["dev:ack_chatter"], 1);
  assert.equal(watchState.intake_filtered["dev:broadcast_only"], 1);
});
