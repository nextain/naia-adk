import assert from "node:assert/strict"
import { describe, it } from "node:test"
import {
  computeRestartBackoffMs,
  ContinuousDictationController,
  extractSessionTranscriptDelta,
  parseMessageTimestampMs,
  shouldSpeakIncomingMessage,
  splitTextForTts,
  stripMarkdownForSpeech,
  TtsPlaybackController,
  unlockSpeechSynthesisFromUserGesture,
  voiceSessionReducer,
  type SpeechRecognitionLike,
  type SpeechSynthesisLike,
  type SpeechSynthesisUtteranceLike,
} from "./voice-session.ts"

class FakeClock {
  public time = 1_000_000
  private nextId = 1
  private timers = new Map<number, { at: number; fn: () => void }>()

  public now = () => this.time

  public setTimeout = (fn: () => void, ms: number) => {
    const id = this.nextId++
    this.timers.set(id, { at: this.time + ms, fn })
    return id as unknown as ReturnType<typeof setTimeout>
  }

  public clearTimeout = (id: ReturnType<typeof setTimeout>) => {
    this.timers.delete(id as unknown as number)
  }

  public advance(ms: number) {
    const target = this.time + ms
    while (true) {
      let nextEntry: [number, { at: number; fn: () => void }] | null = null
      for (const entry of this.timers.entries()) {
        if (entry[1].at <= target && (!nextEntry || entry[1].at < nextEntry[1].at)) {
          nextEntry = entry
        }
      }
      if (!nextEntry) break
      const [id, { at, fn }] = nextEntry
      this.timers.delete(id)
      this.time = at
      fn()
    }
    this.time = target
  }

  public pendingCount(): number {
    return this.timers.size
  }
}

describe("voice-session pure helpers (v2.4)", () => {
  it("parseMessageTimestampMs parses ISO 8601, epoch numbers, numeric strings, and rejects invalid", () => {
    assert.equal(parseMessageTimestampMs("2026-12-08T04:00:00Z"), Date.parse("2026-12-08T04:00:00Z"))
    assert.equal(parseMessageTimestampMs(1796702400000), 1796702400000)
    assert.equal(parseMessageTimestampMs("1796702400000"), 1796702400000)
    assert.equal(parseMessageTimestampMs(""), null)
    assert.equal(parseMessageTimestampMs("not-a-date"), null)
    assert.equal(parseMessageTimestampMs(null), null)
    assert.equal(parseMessageTimestampMs(undefined), null)
    assert.equal(parseMessageTimestampMs(Number.NaN), null)
  })

  it("extractSessionTranscriptDelta dedupes exact/cumulative within session while preserving repeated utterances across sessions", () => {
    // First final in session
    let r = extractSessionTranscriptDelta("안녕하세요", "")
    assert.deepEqual(r, { delta: "안녕하세요", nextSessionLastFinal: "안녕하세요" })

    // Duplicate exact final in same session -> ignored
    r = extractSessionTranscriptDelta("안녕하세요", r.nextSessionLastFinal)
    assert.deepEqual(r, { delta: "", nextSessionLastFinal: "안녕하세요" })

    // Cumulative re-emission in same session -> suffix only when separated by whitespace/punctuation
    r = extractSessionTranscriptDelta("안녕하세요 반갑습니다", r.nextSessionLastFinal)
    assert.deepEqual(r, { delta: "반갑습니다", nextSessionLastFinal: "안녕하세요 반갑습니다" })

    // Mid-word prefix in same session must NOT corrupt the next word
    const wordBoundaryKo = extractSessionTranscriptDelta("네트워크가 느려요", "네")
    assert.deepEqual(wordBoundaryKo, { delta: "네트워크가 느려요", nextSessionLastFinal: "네트워크가 느려요" })
    const wordBoundaryEn = extractSessionTranscriptDelta("nothing works", "no")
    assert.deepEqual(wordBoundaryEn, { delta: "nothing works", nextSessionLastFinal: "nothing works" })

    // New session (sessionLastFinalChunk = "") preserves legitimate repeated "네"
    const s1 = extractSessionTranscriptDelta("네", "")
    assert.equal(s1.delta, "네")
    const s2 = extractSessionTranscriptDelta("네", "")
    assert.equal(s2.delta, "네")
    const s3 = extractSessionTranscriptDelta("네 알겠습니다", "")
    assert.equal(s3.delta, "네 알겠습니다")
  })

  it("computeRestartBackoffMs backs off exponentially and caps at 2000ms", () => {
    assert.equal(computeRestartBackoffMs(1), 250)
    assert.equal(computeRestartBackoffMs(2), 500)
    assert.equal(computeRestartBackoffMs(3), 1000)
    assert.equal(computeRestartBackoffMs(4), 2000)
    assert.equal(computeRestartBackoffMs(10), 2000)
  })

  it("splitTextForTts strips markdown, chunks by <=180 chars, and caps at 1200 chars with localized suffix", () => {
    assert.deepEqual(splitTextForTts("```js\nconst x = 1\n```", "ko"), [])
    const short = splitTextForTts("# 안녕\n**테스트**입니다. 두 번째 문장입니다.", "ko")
    assert.equal(short.length, 1)
    assert.equal(short[0], "안녕 테스트입니다. 두 번째 문장입니다.")

    const longBody = Array.from({ length: 70 }, (_, i) => `문장 번호 ${i + 1}번의 상세 설명 내용입니다.`).join(" ")
    const koChunks = splitTextForTts(longBody, "ko")
    assert.ok(koChunks.length >= 2)
    for (const c of koChunks) {
      assert.ok(c.length <= 180, `chunk exceeded 180 chars: ${c.length}`)
    }
    assert.equal(koChunks.at(-1), "이하 내용은 화면에서 확인해 주세요.")

    const enChunks = splitTextForTts("This is a long sentence. ".repeat(80), "en")
    assert.equal(enChunks.at(-1), "See the screen for the rest.")
  })

  it("stripMarkdownForSpeech matches existing behavior", () => {
    assert.equal(stripMarkdownForSpeech("**굵게** [링크](https://x.io)"), "굵게 링크")
  })

  it("shouldSpeakIncomingMessage enforces state, scope, self-echo (with author_kind), seenIds, and server timestamp", () => {
    const baseMsg = {
      id: "m-2",
      channel_id: "ch-1",
      thread_root_id: null,
      author_id: "jina",
      author_kind: "agent",
      body: "네, 확인했습니다.",
      created_at: "2026-12-08T04:00:05Z",
      deleted_at: null,
      txn_id: null,
    }
    const baseCtx = {
      sessionState: "WAITING_REPLY" as const,
      activeChannelId: "ch-1",
      activeThreadRootId: null,
      currentUserId: "luke",
      seenIds: new Set(["m-1"]),
      sentMessageIds: new Set(["m-1"]),
      sentTxnIds: new Set(["txn-1"]),
      afterCreatedAtMs: Date.parse("2026-12-08T04:00:00Z"),
    }

    assert.equal(shouldSpeakIncomingMessage(baseMsg, baseCtx), true)
    // State gate: LISTENING / PAUSED / SENDING / ERROR suppressed
    assert.equal(shouldSpeakIncomingMessage(baseMsg, { ...baseCtx, sessionState: "LISTENING" }), false)
    assert.equal(shouldSpeakIncomingMessage(baseMsg, { ...baseCtx, sessionState: "PAUSED" }), false)
    assert.equal(shouldSpeakIncomingMessage(baseMsg, { ...baseCtx, sessionState: "SENDING" }), false)
    assert.equal(shouldSpeakIncomingMessage(baseMsg, { ...baseCtx, sessionState: "SPEAKING" }), true)

    // Scope isolation: thread reply does not leak into main channel (including "" vs null)
    assert.equal(shouldSpeakIncomingMessage({ ...baseMsg, thread_root_id: "root-1" }, baseCtx), false)
    assert.equal(shouldSpeakIncomingMessage({ ...baseMsg, thread_root_id: "" }, baseCtx), true)
    assert.equal(
      shouldSpeakIncomingMessage({ ...baseMsg, thread_root_id: "root-1" }, { ...baseCtx, activeThreadRootId: "root-1" }),
      true,
    )

    // Self-echo 3-layer guard: human with same ID blocked, agent with same ID ALLOWED
    assert.equal(shouldSpeakIncomingMessage({ ...baseMsg, author_id: "luke", author_kind: "human" }, baseCtx), false)
    assert.equal(shouldSpeakIncomingMessage({ ...baseMsg, author_id: "luke", author_kind: "agent" }, baseCtx), true)
    assert.equal(shouldSpeakIncomingMessage({ ...baseMsg, txn_id: "txn-1" }, { ...baseCtx, currentUserId: null }), false)
    assert.equal(shouldSpeakIncomingMessage({ ...baseMsg, id: "m-1" }, baseCtx), false)

    // Timestamp guard: older than server anchor blocked, unparseable falls back to !seenIds
    assert.equal(shouldSpeakIncomingMessage({ ...baseMsg, created_at: "2026-12-08T03:59:50Z" }, baseCtx), false)
    assert.equal(shouldSpeakIncomingMessage({ ...baseMsg, created_at: "" }, baseCtx), true)

    // Deleted or code-only body blocked
    assert.equal(shouldSpeakIncomingMessage({ ...baseMsg, deleted_at: "2026-12-08T04:00:06Z" }, baseCtx), false)
    assert.equal(shouldSpeakIncomingMessage({ ...baseMsg, body: "```\ncode\n```" }, baseCtx), false)
  })

  it("voiceSessionReducer handles all legal and illegal FSM transitions cleanly", () => {
    assert.equal(voiceSessionReducer("IDLE", { type: "START_LISTENING" }), "LISTENING")
    assert.equal(voiceSessionReducer("LISTENING", { type: "BEGIN_SENDING" }), "SENDING")
    assert.equal(voiceSessionReducer("SENDING", { type: "SEND_SUCCEEDED" }), "WAITING_REPLY")
    assert.equal(voiceSessionReducer("SENDING", { type: "SEND_QUEUED" }), "PAUSED")
    assert.equal(voiceSessionReducer("SENDING", { type: "SEND_FAILED" }), "PAUSED")
    assert.equal(voiceSessionReducer("SENDING", { type: "CLOSE" }), "IDLE")
    assert.equal(voiceSessionReducer("WAITING_REPLY", { type: "REPLY_SPEAK_START" }), "SPEAKING")
    assert.equal(voiceSessionReducer("WAITING_REPLY", { type: "REPLY_SKIP_TTS" }), "LISTENING")
    assert.equal(voiceSessionReducer("SPEAKING", { type: "TTS_ALL_DONE" }), "LISTENING")
    assert.equal(voiceSessionReducer("SPEAKING", { type: "BARGE_IN" }), "LISTENING")
    assert.equal(voiceSessionReducer("SPEAKING", { type: "MUTE_DURING_SPEAKING" }), "LISTENING")
    assert.equal(voiceSessionReducer("LISTENING", { type: "VISIBILITY_HIDDEN" }), "PAUSED")
    assert.equal(voiceSessionReducer("SPEAKING", { type: "VISIBILITY_HIDDEN" }), "PAUSED")
    assert.equal(voiceSessionReducer("WAITING_REPLY", { type: "VISIBILITY_HIDDEN" }), "PAUSED")
    assert.equal(voiceSessionReducer("PAUSED", { type: "RESUME" }), "LISTENING")
    assert.equal(voiceSessionReducer("LISTENING", { type: "FATAL_ERROR" }), "ERROR")
    assert.equal(voiceSessionReducer("ERROR", { type: "RETRY" }), "LISTENING")
    // Illegal transitions remain no-ops
    assert.equal(voiceSessionReducer("SENDING", { type: "VISIBILITY_HIDDEN" }), "SENDING")
    assert.equal(voiceSessionReducer("PAUSED", { type: "BEGIN_SENDING" }), "PAUSED")
    assert.equal(voiceSessionReducer("IDLE", { type: "BARGE_IN" }), "IDLE")
    assert.equal(voiceSessionReducer("LISTENING", { type: "TTS_ALL_DONE" }), "LISTENING")
  })
})

describe("ContinuousDictationController lifecycle (v2.4)", () => {
  it("auto-restarts across 3 onend boundaries, flushes interim on end, and avoids double-counting on onerror->onend", () => {
    const clock = new FakeClock()
    const instances: SpeechRecognitionLike[] = []
    class FakeSR implements SpeechRecognitionLike {
      lang = ""
      continuous = false
      interimResults = false
      onresult: SpeechRecognitionLike["onresult"] = null
      onerror: SpeechRecognitionLike["onerror"] = null
      onend: SpeechRecognitionLike["onend"] = null
      startCalls = 0
      stopCalls = 0
      abortCalls = 0
      constructor() {
        instances.push(this)
      }
      start() {
        this.startCalls += 1
      }
      stop() {
        this.stopCalls += 1
      }
      abort() {
        this.abortCalls += 1
      }
    }

    const finals: string[] = []
    const interims: string[] = []
    const pauses: string[] = []
    const fatals: string[] = []

    const ctrl = new ContinuousDictationController({
      ctor: FakeSR,
      lang: "ko-KR",
      onFinalChunk: (d) => finals.push(d),
      onInterimChange: (i) => interims.push(i),
      onAutoPause: (r) => pauses.push(r),
      onFatalError: (c) => fatals.push(c),
      now: clock.now,
      setTimeoutFn: clock.setTimeout,
      clearTimeoutFn: clock.clearTimeout,
    })

    ctrl.start(0)
    assert.equal(instances.length, 1)

    // Utterance 1 with trailing interim flushed on onend
    instances[0].onresult?.({
      resultIndex: 0,
      results: [
        { isFinal: true, 0: { transcript: "첫 번째 문장" } },
        { isFinal: false, 0: { transcript: "말끝 미확정" } },
      ],
    })
    assert.equal(ctrl.getLatestInterim(), "말끝 미확정")
    instances[0].onend?.()
    assert.deepEqual(finals, ["첫 번째 문장", "말끝 미확정"])
    assert.equal(ctrl.getLatestInterim(), "")
    assert.equal(interims.at(-1), "")

    // Restarts after 150ms with a brand new instance
    clock.advance(150)
    assert.equal(instances.length, 2)

    // Utterance 2 + no-speech onerror -> onend (single restart scheduler, no double timer)
    instances[1].onresult?.({
      resultIndex: 0,
      results: [{ isFinal: true, 0: { transcript: "두 번째 문장" } }],
    })
    clock.advance(55_000)
    instances[1].onresult?.({
      resultIndex: 0,
      results: [{ isFinal: true, 0: { transcript: "긴 발화 끝" } }],
    })
    // 3s pause after active speech -> onerror("no-speech") -> onend() must NOT trigger premature 60s idle-timeout!
    clock.advance(3_000)
    instances[1].onerror?.({ error: "no-speech" })
    instances[1].onend?.()
    assert.equal(pauses.length, 0)
    assert.equal(clock.pendingCount(), 1)

    clock.advance(250)
    assert.equal(instances.length, 3)

    // resetSession() aborts without flushing interim and immediately starts fresh session
    instances[2].onresult?.({
      resultIndex: 0,
      results: [{ isFinal: false, 0: { transcript: "버릴 텍스트" } }],
    })
    ctrl.resetSession()
    assert.equal(instances.length, 4)
    assert.equal(ctrl.getLatestInterim(), "")
    assert.deepEqual(finals, ["첫 번째 문장", "말끝 미확정", "두 번째 문장", "긴 발화 끝"])

    // stop(true) clears interim and prevents late onend from restarting
    instances[3].onresult?.({
      resultIndex: 0,
      results: [{ isFinal: false, 0: { transcript: "중단 전" } }],
    })
    ctrl.stop(true)
    assert.equal(ctrl.getLatestInterim(), "")
    assert.equal(interims.at(-1), "")
    assert.equal(clock.pendingCount(), 0)
    assert.equal(fatals.length, 0)
  })

  it("auto-pauses silent iOS Safari sessions (err === null, !hadResultInSession) after 60s and stops immediately on fatal error", () => {
    const clock = new FakeClock()
    const instances: SpeechRecognitionLike[] = []
    class FakeSR implements SpeechRecognitionLike {
      lang = ""
      continuous = false
      interimResults = false
      onresult: SpeechRecognitionLike["onresult"] = null
      onerror: SpeechRecognitionLike["onerror"] = null
      onend: SpeechRecognitionLike["onend"] = null
      constructor() {
        instances.push(this)
      }
      start() {}
      stop() {}
      abort() {}
    }

    const pauses: string[] = []
    const fatals: string[] = []
    const interims: string[] = []

    const ctrl = new ContinuousDictationController({
      ctor: FakeSR,
      lang: "ko-KR",
      onFinalChunk: () => {},
      onInterimChange: (i) => interims.push(i),
      onAutoPause: (r) => pauses.push(r),
      onFatalError: (c) => fatals.push(c),
      now: clock.now,
      setTimeoutFn: clock.setTimeout,
      clearTimeoutFn: clock.clearTimeout,
    })

    ctrl.start(0)
    // Simulate iOS Safari silent 8s sessions ending with err === null and no results
    for (let i = 0; i < 10 && pauses.length === 0; i += 1) {
      const inst = instances.at(-1)!
      clock.advance(8_000)
      inst.onend?.()
      clock.advance(2_000)
    }
    assert.deepEqual(pauses, ["idle-timeout"])

    // Fatal error mid-utterance clears interim immediately
    ctrl.start(0)
    const activeInst = instances.at(-1)!
    activeInst.onresult?.({
      resultIndex: 0,
      results: [{ isFinal: false, 0: { transcript: "블루투스 끊김 직전" } }],
    })
    assert.equal(ctrl.getLatestInterim(), "블루투스 끊김 직전")
    activeInst.onerror?.({ error: "audio-capture" })
    assert.deepEqual(fatals, ["audio-capture"])
    assert.equal(ctrl.getLatestInterim(), "")
    assert.equal(interims.at(-1), "")

    // Retry caps: network (>5 -> fatal), aborted (>3 -> autoPause), unknown (>3 -> fatal)
    ctrl.start(0)
    for (let i = 0; i < 6; i += 1) {
      const inst = instances.at(-1)!
      inst.onerror?.({ error: "network" })
      inst.onend?.()
      clock.advance(2_000)
    }
    assert.equal(fatals.at(-1), "network")

    ctrl.start(0)
    for (let i = 0; i < 4; i += 1) {
      const inst = instances.at(-1)!
      inst.onerror?.({ error: "aborted" })
      inst.onend?.()
      clock.advance(500)
    }
    assert.equal(pauses.at(-1), "aborted")

    ctrl.start(0)
    for (let i = 0; i < 4; i += 1) {
      const inst = instances.at(-1)!
      inst.onerror?.({ error: "weird-vendor-error" })
      inst.onend?.()
      clock.advance(2_000)
    }
    assert.equal(fatals.at(-1), "weird-vendor-error")
  })
})

describe("TtsPlaybackController & iOS unlock (v2.4)", () => {
  it("unlocks with non-empty silent space, guards cancel() against delayed onerror/onend, and recovers from watchdog with 50ms delay", () => {
    const clock = new FakeClock()
    const spoken: SpeechSynthesisUtteranceLike[] = []
    let cancelCalls = 0
    let resumeCalls = 0

    class FakeUtterance implements SpeechSynthesisUtteranceLike {
      text: string
      lang = ""
      volume = 1
      rate = 1
      onend: (() => void) | null = null
      onerror: ((ev?: unknown) => void) | null = null
      constructor(text: string) {
        this.text = text
      }
    }

    const synth: SpeechSynthesisLike = {
      speaking: false,
      pending: false,
      speak(u) {
        spoken.push(u)
      },
      cancel() {
        cancelCalls += 1
      },
      resume() {
        resumeCalls += 1
      },
    }

    // iOS unlock uses non-empty " " with volume=0, rate=10
    assert.equal(unlockSpeechSynthesisFromUserGesture(synth, "ko-KR", FakeUtterance), true)
    assert.equal(spoken.length, 1)
    assert.equal(spoken[0].text, " ")
    assert.equal(spoken[0].volume, 0)
    assert.equal(spoken[0].rate, 10)

    let doneCount = 0
    const tts = new TtsPlaybackController({
      synth,
      utteranceCtor: FakeUtterance,
      onAllDone: () => {
        doneCount += 1
      },
      setTimeoutFn: clock.setTimeout,
      clearTimeoutFn: clock.clearTimeout,
    })

    // Speak 2 chunks
    const twoChunksBody = `${"가".repeat(120)}. ${"나".repeat(120)}.`
    assert.equal(tts.speakMessage(twoChunksBody, "ko-KR", "ko"), true)
    assert.equal(resumeCalls >= 1, true)
    assert.equal(spoken.length, 2)

    // Watchdog fires on first chunk (hung browser), cancels, waits 50ms, then speaks chunk 2
    clock.advance(25_000)
    assert.equal(cancelCalls, 1)
    assert.equal(spoken.length, 3)

    // Finish chunk 2 -> onAllDone
    spoken[2].onend?.()
    assert.equal(doneCount, 1)

    // Cancel during playback invalidates delayed onerror/onend so onAllDone is NOT called
    assert.equal(tts.speakMessage("취소 테스트입니다.", "ko-KR", "ko"), true)
    const cancelledUtterance = spoken.at(-1)!
    const savedOnError = cancelledUtterance.onerror
    tts.cancel()
    savedOnError?.({ error: "canceled" })
    clock.advance(30_000)
    assert.equal(doneCount, 1)
  })
})
