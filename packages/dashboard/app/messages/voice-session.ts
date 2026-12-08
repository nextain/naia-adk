import type { Locale } from "../i18n/types.ts"

export const NAIA_TTS_CLAIM_EVENT = "naia:tts-claim"
export const HANDS_FREE_SILENCE_TIMEOUT_MS = 2500
export const HANDS_FREE_REPLY_WAIT_TIMEOUT_MS = 90_000
export const HANDS_FREE_ECHO_GUARD_MS = 350
export const HANDS_FREE_BARGE_IN_DRAIN_MS = 120
export const HANDS_FREE_MIC_HANDOFF_MS = 150
export const HANDS_FREE_IDLE_TIMEOUT_MS = 60_000
export const HANDS_FREE_MAX_NO_SPEECH_RETRIES = 30
export const HANDS_FREE_MAX_NETWORK_RETRIES = 5
export const HANDS_FREE_MAX_ABORTED_RETRIES = 3
export const HANDS_FREE_MAX_UNKNOWN_RETRIES = 3
export const HANDS_FREE_MAX_REPLY_QUEUE = 3
export const TTS_CHUNK_MAX_CHARS = 180
export const TTS_TOTAL_MAX_CHARS = 1200
export const TTS_WATCHDOG_POST_CANCEL_DELAY_MS = 50

export const FATAL_SPEECH_ERRORS = new Set([
  "not-allowed",
  "service-not-allowed",
  "audio-capture",
  "language-not-supported",
  "bad-grammar",
])

export interface SpeechRecognitionResultLike {
  isFinal: boolean
  0?: { transcript?: string }
}

export interface SpeechRecognitionEventLike {
  resultIndex?: number
  results: ArrayLike<SpeechRecognitionResultLike>
}

export interface SpeechRecognitionLike {
  lang: string
  continuous: boolean
  interimResults: boolean
  onresult: ((ev: SpeechRecognitionEventLike) => void) | null
  onerror: ((ev: { error?: string }) => void) | null
  onend: (() => void) | null
  start: () => void
  stop: () => void
  abort?: () => void
}

export type SpeechRecognitionCtorLike = new () => SpeechRecognitionLike

export interface SpeechSynthesisUtteranceLike {
  text?: string
  lang: string
  volume: number
  rate: number
  onend: (() => void) | null
  onerror: ((ev?: unknown) => void) | null
}

export type SpeechSynthesisUtteranceCtorLike = new (text: string) => SpeechSynthesisUtteranceLike

export interface SpeechSynthesisLike {
  speaking?: boolean
  pending?: boolean
  paused?: boolean
  speak: (utterance: SpeechSynthesisUtteranceLike) => void
  cancel: () => void
  resume?: () => void
}

export function stripMarkdownForSpeech(body: string): string {
  if (!body) return ""
  return body
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s*>\s?/gm, "")
    .replace(/(\*\*|__|~~|\*)/g, "")
    .replace(/\s+/g, " ")
    .trim()
}

export function parseMessageTimestampMs(value: string | number | null | undefined): number | null {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null
  }
  if (typeof value !== "string") return null
  const trimmed = value.trim()
  if (!trimmed) return null
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
    const num = Number(trimmed)
    return Number.isFinite(num) ? num : null
  }
  const parsed = Date.parse(trimmed)
  return Number.isFinite(parsed) ? parsed : null
}

export function extractSessionTranscriptDelta(
  incoming: string,
  sessionLastFinalChunk: string,
): { delta: string; nextSessionLastFinal: string } {
  const inc = incoming.trim()
  if (!inc) {
    return { delta: "", nextSessionLastFinal: sessionLastFinalChunk }
  }
  if (sessionLastFinalChunk !== "" && inc === sessionLastFinalChunk) {
    return { delta: "", nextSessionLastFinal: sessionLastFinalChunk }
  }
  if (
    sessionLastFinalChunk !== "" &&
    inc.startsWith(sessionLastFinalChunk) &&
    inc.length > sessionLastFinalChunk.length
  ) {
    const rest = inc.slice(sessionLastFinalChunk.length)
    if (/^[\s.,!?。、]/.test(rest)) {
      return {
        delta: rest.trim(),
        nextSessionLastFinal: inc,
      }
    }
  }
  return { delta: inc, nextSessionLastFinal: inc }
}

export function computeRestartBackoffMs(failureCount: number): number {
  const step = Math.max(0, Math.min(Math.floor(failureCount) - 1, 3))
  return Math.min(2000, 250 * 2 ** step)
}

export function splitTextForTts(body: string, locale: Locale): string[] {
  const plain = stripMarkdownForSpeech(body)
  if (!plain) return []

  const truncated = plain.length > TTS_TOTAL_MAX_CHARS
  const capped = truncated ? plain.slice(0, TTS_TOTAL_MAX_CHARS).trimEnd() : plain
  const suffix =
    locale === "en" ? "See the screen for the rest." : "이하 내용은 화면에서 확인해 주세요."

  const sentences = capped
    .split(/(?<=[.!?。\n])\s+/)
    .map((s) => s.trim())
    .filter(Boolean)

  const chunks: string[] = []
  let current = ""

  const pushChunk = (piece: string) => {
    const trimmed = piece.trim()
    if (!trimmed) return
    if (trimmed.length <= TTS_CHUNK_MAX_CHARS) {
      if (!current) {
        current = trimmed
      } else if (current.length + 1 + trimmed.length <= TTS_CHUNK_MAX_CHARS) {
        current = `${current} ${trimmed}`
      } else {
        chunks.push(current)
        current = trimmed
      }
      return
    }
    if (current) {
      chunks.push(current)
      current = ""
    }
    // Hard-wrap an overly long single sentence on whitespace boundaries where possible.
    let remaining = trimmed
    while (remaining.length > TTS_CHUNK_MAX_CHARS) {
      let cut = remaining.lastIndexOf(" ", TTS_CHUNK_MAX_CHARS)
      if (cut < Math.floor(TTS_CHUNK_MAX_CHARS * 0.4)) {
        cut = TTS_CHUNK_MAX_CHARS
      }
      chunks.push(remaining.slice(0, cut).trim())
      remaining = remaining.slice(cut).trim()
    }
    if (remaining) {
      current = remaining
    }
  }

  for (const s of sentences) {
    pushChunk(s)
  }
  if (current) {
    chunks.push(current)
  }
  if (truncated) {
    chunks.push(suffix)
  }
  return chunks
}

export type VoiceSessionState =
  | "IDLE"
  | "LISTENING"
  | "SENDING"
  | "WAITING_REPLY"
  | "SPEAKING"
  | "PAUSED"
  | "ERROR"

export type VoiceSessionAction =
  | { type: "START_LISTENING" }
  | { type: "BEGIN_SENDING" }
  | { type: "SEND_SUCCEEDED" }
  | { type: "SEND_QUEUED" }
  | { type: "SEND_FAILED" }
  | { type: "REPLY_SPEAK_START" }
  | { type: "REPLY_SKIP_TTS" }
  | { type: "TTS_ALL_DONE" }
  | { type: "BARGE_IN" }
  | { type: "MUTE_DURING_SPEAKING" }
  | { type: "PAUSE" }
  | { type: "RESUME" }
  | { type: "WAIT_TIMEOUT" }
  | { type: "VISIBILITY_HIDDEN" }
  | { type: "FATAL_ERROR" }
  | { type: "RETRY" }
  | { type: "CLOSE" }

export function voiceSessionReducer(
  state: VoiceSessionState,
  action: VoiceSessionAction,
): VoiceSessionState {
  switch (action.type) {
    case "CLOSE":
      return "IDLE"
    case "START_LISTENING":
      return state === "IDLE" ? "LISTENING" : state
    case "BEGIN_SENDING":
      return state === "LISTENING" ? "SENDING" : state
    case "SEND_SUCCEEDED":
      return state === "SENDING" ? "WAITING_REPLY" : state
    case "SEND_QUEUED":
    case "SEND_FAILED":
      return state === "SENDING" ? "PAUSED" : state
    case "REPLY_SPEAK_START":
      return state === "WAITING_REPLY" ? "SPEAKING" : state
    case "REPLY_SKIP_TTS":
      return state === "WAITING_REPLY" ? "LISTENING" : state
    case "TTS_ALL_DONE":
      return state === "SPEAKING" ? "LISTENING" : state
    case "BARGE_IN":
      return state === "SPEAKING" || state === "WAITING_REPLY" ? "LISTENING" : state
    case "MUTE_DURING_SPEAKING":
      return state === "SPEAKING" ? "LISTENING" : state
    case "PAUSE":
      return state === "LISTENING" || state === "SPEAKING" || state === "WAITING_REPLY"
        ? "PAUSED"
        : state
    case "RESUME":
      return state === "PAUSED" ? "LISTENING" : state
    case "WAIT_TIMEOUT":
      return state === "WAITING_REPLY" ? "PAUSED" : state
    case "VISIBILITY_HIDDEN":
      return state === "LISTENING" || state === "WAITING_REPLY" || state === "SPEAKING"
        ? "PAUSED"
        : state
    case "FATAL_ERROR":
      return state === "LISTENING" ? "ERROR" : state
    case "RETRY":
      return state === "ERROR" ? "LISTENING" : state
    default:
      return state
  }
}

export interface IncomingMessageCandidate {
  id: string
  channel_id: string
  thread_root_id?: string | null
  author_id: string
  author_kind: string
  body: string
  created_at: string | number
  deleted_at?: string | number | null
  txn_id?: string | null
}

export interface SpeakMatchContext {
  sessionState: VoiceSessionState
  activeChannelId: string
  activeThreadRootId?: string | null
  currentUserId?: string | null
  seenIds: ReadonlySet<string>
  sentMessageIds: ReadonlySet<string>
  sentTxnIds: ReadonlySet<string>
  afterCreatedAtMs: number
}

export function shouldSpeakIncomingMessage(
  msg: IncomingMessageCandidate,
  ctx: SpeakMatchContext,
): boolean {
  if (ctx.sessionState !== "WAITING_REPLY" && ctx.sessionState !== "SPEAKING") {
    return false
  }
  if (msg.channel_id !== ctx.activeChannelId) return false
  if ((msg.thread_root_id || null) !== (ctx.activeThreadRootId || null)) return false
  if (msg.deleted_at) return false
  if (ctx.sentMessageIds.has(msg.id)) return false
  if (msg.txn_id && ctx.sentTxnIds.has(msg.txn_id)) return false
  if (ctx.currentUserId && msg.author_id === ctx.currentUserId && msg.author_kind !== "agent") {
    return false
  }
  if (ctx.seenIds.has(msg.id)) return false
  const ts = parseMessageTimestampMs(msg.created_at)
  if (ts !== null && ctx.afterCreatedAtMs > 0 && ts < ctx.afterCreatedAtMs) {
    return false
  }
  if (stripMarkdownForSpeech(msg.body).length === 0) return false
  return true
}

export function unlockSpeechSynthesisFromUserGesture(
  synth: SpeechSynthesisLike | null | undefined,
  lang: string,
  UtteranceCtor?: SpeechSynthesisUtteranceCtorLike | null,
): boolean {
  if (!synth) return false
  const Ctor =
    UtteranceCtor !== undefined
      ? UtteranceCtor
      : typeof SpeechSynthesisUtterance !== "undefined"
        ? (SpeechSynthesisUtterance as unknown as SpeechSynthesisUtteranceCtorLike)
        : null
  if (!Ctor) return false
  try {
    const u = new Ctor(" ")
    u.volume = 0
    u.rate = 10
    u.lang = lang
    synth.speak(u)
    return true
  } catch {
    return false
  }
}

export interface ContinuousDictationOptions {
  ctor: SpeechRecognitionCtorLike
  lang: string
  onFinalChunk: (delta: string) => void
  onInterimChange: (interim: string) => void
  onAutoPause: (reason: "idle-timeout" | "aborted") => void
  onFatalError: (code: string) => void
  now?: () => number
  setTimeoutFn?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>
  clearTimeoutFn?: (id: ReturnType<typeof setTimeout>) => void
}

export class ContinuousDictationController {
  private readonly ctor: SpeechRecognitionCtorLike
  private readonly lang: string
  private readonly onFinalChunk: (delta: string) => void
  private readonly onInterimChange: (interim: string) => void
  private readonly onAutoPause: (reason: "idle-timeout" | "aborted") => void
  private readonly onFatalError: (code: string) => void
  private readonly now: () => number
  private readonly setTimer: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>
  private readonly clearTimer: (id: ReturnType<typeof setTimeout>) => void

  private recognition: SpeechRecognitionLike | null = null
  private restartTimer: ReturnType<typeof setTimeout> | null = null
  private sttGeneration = 0
  private shouldKeepListening = false
  private sessionLastFinalChunk = ""
  private latestInterim = ""
  private hadResultInSession = false
  private sessionStartedAt = 0
  private lastActivityAt = 0
  private idleSinceMs: number | null = null
  private noSpeechCount = 0
  private networkErrorCount = 0
  private abortedCount = 0
  private unknownErrorCount = 0
  private lastErrorCode: string | null = null

  constructor(opts: ContinuousDictationOptions) {
    this.ctor = opts.ctor
    this.lang = opts.lang
    this.onFinalChunk = opts.onFinalChunk
    this.onInterimChange = opts.onInterimChange
    this.onAutoPause = opts.onAutoPause
    this.onFatalError = opts.onFatalError
    this.now = opts.now ?? (() => Date.now())
    this.setTimer = opts.setTimeoutFn ?? ((fn, ms) => setTimeout(fn, ms))
    this.clearTimer = opts.clearTimeoutFn ?? ((id) => clearTimeout(id))
  }

  private detachAndTeardownRecognition(abort: boolean): void {
    const rec = this.recognition
    this.recognition = null
    if (!rec) return
    rec.onresult = null
    rec.onerror = null
    rec.onend = null
    try {
      if (abort && typeof rec.abort === "function") {
        rec.abort()
      } else {
        rec.stop()
      }
    } catch {
      // ignore teardown errors
    }
  }

  private clearRestartTimer(): void {
    if (this.restartTimer !== null) {
      this.clearTimer(this.restartTimer)
      this.restartTimer = null
    }
  }

  private flushInterim(): void {
    const trimmed = this.latestInterim.trim()
    this.latestInterim = ""
    this.onInterimChange("")
    if (!trimmed) return
    const { delta, nextSessionLastFinal } = extractSessionTranscriptDelta(
      trimmed,
      this.sessionLastFinalChunk,
    )
    this.sessionLastFinalChunk = nextSessionLastFinal
    if (delta) {
      this.onFinalChunk(delta)
    }
  }

  public getLatestInterim(): string {
    return this.latestInterim
  }

  public clearInterim(): void {
    this.latestInterim = ""
    this.onInterimChange("")
  }

  public isActive(): boolean {
    return this.shouldKeepListening
  }

  public start(initialDelayMs = 0): void {
    this.detachAndTeardownRecognition(true)
    this.clearRestartTimer()
    this.shouldKeepListening = true
    this.sttGeneration += 1
    const myGen = this.sttGeneration
    this.noSpeechCount = 0
    this.networkErrorCount = 0
    this.abortedCount = 0
    this.unknownErrorCount = 0
    this.idleSinceMs = null
    this.lastErrorCode = null
    this.latestInterim = ""
    this.onInterimChange("")

    if (initialDelayMs > 0) {
      this.restartTimer = this.setTimer(() => {
        this.restartTimer = null
        if (myGen !== this.sttGeneration || !this.shouldKeepListening) return
        this.spawnInstance(myGen)
      }, initialDelayMs)
    } else {
      this.spawnInstance(myGen)
    }
  }

  public stop(abort = false): void {
    this.shouldKeepListening = false
    this.sttGeneration += 1
    this.clearRestartTimer()
    if (!abort && this.latestInterim.trim()) {
      this.flushInterim()
    } else {
      this.latestInterim = ""
      this.onInterimChange("")
    }
    this.detachAndTeardownRecognition(abort)
  }

  public resetSession(): void {
    this.stop(true)
    this.start(0)
  }

  private spawnInstance(myGen: number): void {
    if (myGen !== this.sttGeneration || !this.shouldKeepListening) return
    this.detachAndTeardownRecognition(true)
    this.sessionLastFinalChunk = ""
    this.hadResultInSession = false
    this.sessionStartedAt = this.now()
    this.lastActivityAt = this.sessionStartedAt
    this.lastErrorCode = null

    let rec: SpeechRecognitionLike
    try {
      rec = new this.ctor()
    } catch {
      this.shouldKeepListening = false
      this.sttGeneration += 1
      this.latestInterim = ""
      this.onInterimChange("")
      this.onFatalError("start-failed")
      return
    }

    rec.lang = this.lang
    rec.continuous = true
    rec.interimResults = true

    rec.onresult = (ev) => {
      if (myGen !== this.sttGeneration) return
      let finalChunk = ""
      let interimChunk = ""
      const startIdx = typeof ev.resultIndex === "number" ? ev.resultIndex : 0
      for (let i = startIdx; i < ev.results.length; i += 1) {
        const res = ev.results[i]
        const transcript = res?.[0]?.transcript ?? ""
        if (!transcript) continue
        if (res.isFinal) {
          finalChunk = finalChunk ? `${finalChunk} ${transcript.trim()}` : transcript.trim()
        } else {
          interimChunk = interimChunk ? `${interimChunk} ${transcript.trim()}` : transcript.trim()
        }
      }
      if (finalChunk || interimChunk) {
        this.hadResultInSession = true
        this.lastActivityAt = this.now()
        this.idleSinceMs = null
        this.noSpeechCount = 0
        this.networkErrorCount = 0
        this.abortedCount = 0
        this.unknownErrorCount = 0
      }
      if (finalChunk) {
        const { delta, nextSessionLastFinal } = extractSessionTranscriptDelta(
          finalChunk,
          this.sessionLastFinalChunk,
        )
        this.sessionLastFinalChunk = nextSessionLastFinal
        if (delta) {
          this.onFinalChunk(delta)
        }
      }
      this.latestInterim = interimChunk
      this.onInterimChange(interimChunk)
    }

    rec.onerror = (ev) => {
      if (myGen !== this.sttGeneration) return
      const code = ev?.error ?? "unknown"
      this.lastErrorCode = code
      if (FATAL_SPEECH_ERRORS.has(code)) {
        this.shouldKeepListening = false
        this.sttGeneration += 1
        this.clearRestartTimer()
        this.detachAndTeardownRecognition(true)
        this.latestInterim = ""
        this.onInterimChange("")
        this.onFatalError(code)
      }
    }

    rec.onend = () => {
      if (myGen !== this.sttGeneration) return
      this.flushInterim()
      this.recognition = null
      if (!this.shouldKeepListening) return

      const err = this.lastErrorCode
      this.lastErrorCode = null
      let delayMs = 150

      if (err === "network") {
        this.networkErrorCount += 1
        if (this.networkErrorCount > HANDS_FREE_MAX_NETWORK_RETRIES) {
          this.shouldKeepListening = false
          this.sttGeneration += 1
          this.onFatalError("network")
          return
        }
        delayMs = computeRestartBackoffMs(this.networkErrorCount)
      } else if (err === "aborted") {
        this.abortedCount += 1
        if (this.abortedCount > HANDS_FREE_MAX_ABORTED_RETRIES) {
          this.shouldKeepListening = false
          this.sttGeneration += 1
          this.onAutoPause("aborted")
          return
        }
        delayMs = 300
      } else if (err === "no-speech" || (err === null && !this.hadResultInSession)) {
        this.noSpeechCount += 1
        if (this.idleSinceMs === null) {
          this.idleSinceMs = this.lastActivityAt
        }
        if (
          this.noSpeechCount > HANDS_FREE_MAX_NO_SPEECH_RETRIES ||
          this.now() - this.idleSinceMs >= HANDS_FREE_IDLE_TIMEOUT_MS
        ) {
          this.shouldKeepListening = false
          this.sttGeneration += 1
          this.onAutoPause("idle-timeout")
          return
        }
        delayMs = computeRestartBackoffMs(this.noSpeechCount)
      } else if (err !== null) {
        this.unknownErrorCount += 1
        if (this.unknownErrorCount > HANDS_FREE_MAX_UNKNOWN_RETRIES) {
          this.shouldKeepListening = false
          this.sttGeneration += 1
          this.onFatalError(err)
          return
        }
        delayMs = computeRestartBackoffMs(this.unknownErrorCount)
      } else {
        // Branch 5: normal end with err === null && hadResultInSession === true
        this.noSpeechCount = 0
        this.networkErrorCount = 0
        this.abortedCount = 0
        this.unknownErrorCount = 0
        this.idleSinceMs = null
        delayMs = 150
      }

      this.clearRestartTimer()
      this.restartTimer = this.setTimer(() => {
        this.restartTimer = null
        if (myGen !== this.sttGeneration || !this.shouldKeepListening) return
        this.spawnInstance(myGen)
      }, delayMs)
    }

    this.recognition = rec
    try {
      rec.start()
    } catch {
      this.detachAndTeardownRecognition(true)
      this.shouldKeepListening = false
      this.sttGeneration += 1
      this.latestInterim = ""
      this.onInterimChange("")
      this.onFatalError("start-failed")
    }
  }
}

export interface TtsPlaybackOptions {
  synth: SpeechSynthesisLike
  utteranceCtor?: SpeechSynthesisUtteranceCtorLike | null
  onAllDone: () => void
  setTimeoutFn?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>
  clearTimeoutFn?: (id: ReturnType<typeof setTimeout>) => void
}

export class TtsPlaybackController {
  private readonly synth: SpeechSynthesisLike
  private readonly utteranceCtor: SpeechSynthesisUtteranceCtorLike | null
  private readonly onAllDone: () => void
  private readonly setTimer: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>
  private readonly clearTimer: (id: ReturnType<typeof setTimeout>) => void

  private ttsGeneration = 0
  private currentUtterance: SpeechSynthesisUtteranceLike | null = null
  private watchdogTimer: ReturnType<typeof setTimeout> | null = null
  private nextChunkTimer: ReturnType<typeof setTimeout> | null = null
  private chunkQueue: string[] = []
  private currentLang = "ko-KR"

  constructor(opts: TtsPlaybackOptions) {
    this.synth = opts.synth
    this.utteranceCtor =
      opts.utteranceCtor !== undefined
        ? opts.utteranceCtor
        : typeof SpeechSynthesisUtterance !== "undefined"
          ? (SpeechSynthesisUtterance as unknown as SpeechSynthesisUtteranceCtorLike)
          : null
    this.onAllDone = opts.onAllDone
    this.setTimer = opts.setTimeoutFn ?? ((fn, ms) => setTimeout(fn, ms))
    this.clearTimer = opts.clearTimeoutFn ?? ((id) => clearTimeout(id))
  }

  private clearTimers(): void {
    if (this.watchdogTimer !== null) {
      this.clearTimer(this.watchdogTimer)
      this.watchdogTimer = null
    }
    if (this.nextChunkTimer !== null) {
      this.clearTimer(this.nextChunkTimer)
      this.nextChunkTimer = null
    }
  }

  public cancel(): void {
    this.ttsGeneration += 1
    this.clearTimers()
    this.chunkQueue = []
    if (this.currentUtterance) {
      this.currentUtterance.onend = null
      this.currentUtterance.onerror = null
      this.currentUtterance = null
    }
    try {
      this.synth.cancel()
    } catch {
      // ignore
    }
  }

  public speakMessage(body: string, lang: string, locale: Locale): boolean {
    if (!this.utteranceCtor) return false
    const chunks = splitTextForTts(body, locale)
    if (chunks.length === 0) return false

    this.ttsGeneration += 1
    const myGen = this.ttsGeneration
    this.clearTimers()
    if (this.currentUtterance) {
      this.currentUtterance.onend = null
      this.currentUtterance.onerror = null
      this.currentUtterance = null
    }
    this.chunkQueue = chunks
    this.currentLang = lang

    try {
      this.synth.resume?.()
    } catch {
      // ignore
    }

    this.speakNextChunk(myGen)
    return true
  }

  private speakNextChunk(myGen: number): void {
    if (myGen !== this.ttsGeneration) return
    const next = this.chunkQueue.shift()
    if (!next) {
      this.currentUtterance = null
      this.onAllDone()
      return
    }
    if (!this.utteranceCtor) {
      this.onAllDone()
      return
    }

    let utterance: SpeechSynthesisUtteranceLike
    try {
      utterance = new this.utteranceCtor(next)
    } catch {
      this.speakNextChunk(myGen)
      return
    }
    utterance.lang = this.currentLang
    utterance.volume = 1
    utterance.rate = 1

    let settled = false
    const finish = (fromWatchdog: boolean) => {
      if (settled || myGen !== this.ttsGeneration) return
      settled = true
      if (this.watchdogTimer !== null) {
        this.clearTimer(this.watchdogTimer)
        this.watchdogTimer = null
      }
      utterance.onend = null
      utterance.onerror = null
      if (this.currentUtterance === utterance) {
        this.currentUtterance = null
      }
      if (fromWatchdog) {
        try {
          this.synth.cancel()
        } catch {
          // ignore
        }
        this.nextChunkTimer = this.setTimer(() => {
          this.nextChunkTimer = null
          if (myGen !== this.ttsGeneration) return
          this.speakNextChunk(myGen)
        }, TTS_WATCHDOG_POST_CANCEL_DELAY_MS)
      } else {
        this.speakNextChunk(myGen)
      }
    }

    utterance.onend = () => finish(false)
    utterance.onerror = () => finish(false)
    this.currentUtterance = utterance

    const watchdogMs = Math.max(8000, next.length * 140)
    this.watchdogTimer = this.setTimer(() => {
      this.watchdogTimer = null
      finish(true)
    }, watchdogMs)

    try {
      this.synth.resume?.()
      this.synth.speak(utterance)
    } catch {
      finish(false)
    }
  }
}
