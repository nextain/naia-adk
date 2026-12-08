"use client"

import React, { useCallback, useEffect, useRef, useState } from "react"
import {
  Loader2,
  Mic,
  Pause,
  SendHorizontal,
  Trash2,
  Volume2,
  VolumeX,
  X,
} from "lucide-react"
import { useLocale } from "../i18n/provider.tsx"
import type { Locale } from "../i18n/types.ts"
import {
  getSpeechRecognitionCtor,
  mergeTranscript,
  speechLangForLocale,
} from "./Composer"
import { generateTxnId, messageAuthorLabel, type Message } from "./messenger"
import {
  ContinuousDictationController,
  HANDS_FREE_BARGE_IN_DRAIN_MS,
  HANDS_FREE_ECHO_GUARD_MS,
  HANDS_FREE_MAX_REPLY_QUEUE,
  HANDS_FREE_REPLY_WAIT_TIMEOUT_MS,
  HANDS_FREE_SILENCE_TIMEOUT_MS,
  parseMessageTimestampMs,
  shouldSpeakIncomingMessage,
  TtsPlaybackController,
  unlockSpeechSynthesisFromUserGesture,
  voiceSessionReducer,
  type SpeechSynthesisLike,
  type VoiceSessionAction,
  type VoiceSessionState,
} from "./voice-session"

const AUTO_SEND_STORAGE_KEY = "naia.voice.autoSend"
const MUTED_STORAGE_KEY = "naia.voice.muted"
const INTERACTIVE_KEY_TAGS = new Set(["BUTTON", "INPUT", "TEXTAREA", "SELECT", "A"])

interface WakeLockSentinelLike {
  released?: boolean
  release: () => Promise<void>
  addEventListener?: (type: string, listener: () => void) => void
}

interface NavigatorWithWakeLock {
  wakeLock?: {
    request: (type: "screen") => Promise<WakeLockSentinelLike>
  }
}

export interface HandsFreeSendResult {
  queued?: boolean
  messageId?: string
  createdAt?: string
}

export interface HandsFreeVoiceOverlayProps {
  scopeKey: string
  activeChannelId: string
  activeThreadRootId?: string | null
  scopeLabel: string
  currentUserId?: string | null
  messages: readonly Message[]
  initialStartDelayMs?: number
  onSend: (body: string, attachmentIds: string[], txnId?: string) => Promise<HandsFreeSendResult | void>
  onClose: () => void
  onFallbackVoiceRecord?: () => void
  // Optional test-only overrides for SSR state matrix rendering
  initialState?: VoiceSessionState
  initialBuffer?: string
  initialError?: string | null
}

function getHandsFreeStrings(locale: Locale) {
  if (locale === "en") {
    return {
      dialogLabel: "Hands-free voice conversation",
      close: "Close voice conversation",
      mute: "Mute voice playback",
      unmute: "Unmute voice playback",
      clearBuffer: "Clear",
      pause: "Pause",
      autoSendOn: "Auto-send ON (2.5s)",
      autoSendOff: "Manual send",
      fallbackRecord: "Record voice message instead",
      yourSpeech: "You",
      latestReply: "Latest reply",
      listeningPlaceholder: "Speak naturally — long sentences won't cut off...",
      emptyReplyPlaceholder: "Replies in this conversation will be read aloud here.",
      states: {
        IDLE: "Ready",
        LISTENING: "Listening",
        SENDING: "Sending",
        WAITING_REPLY: "Waiting for reply",
        SPEAKING: "Speaking",
        PAUSED: "Paused",
        ERROR: "Voice error",
      } as Record<VoiceSessionState, string>,
      hints: {
        listeningWithBuffer: "Send now",
        listeningEmpty: "Listening · Tap to pause",
        sending: "Sending...",
        waiting: "Waiting · Tap to speak",
        speaking: "Speaking · Tap to interrupt",
        paused: "Tap to resume",
        error: "Tap to retry",
      },
      notices: {
        offlineQueued: "Saved to offline queue. It will send when you reconnect.",
        idlePaused: "Paused after 60s of silence. Tap the button to resume.",
        waitTimeout: "No reply arrived yet. Tap the button when you want to speak.",
        abortedPaused: "Audio session was interrupted. Tap to resume.",
        unsupportedStt: "Live voice recognition is not supported in this browser.",
        permissionDenied: "Microphone permission was denied. Allow microphone access in browser settings.",
        networkError: "Network error interrupted voice recognition. Tap to retry.",
        genericError: "Voice recognition stopped unexpectedly. Tap to retry.",
        sendFailed: "Failed to send message. Your text is preserved — tap to resume.",
      },
    }
  }
  return {
    dialogLabel: "핸즈프리 음성 대화",
    close: "음성 대화 종료",
    mute: "음성 낭독 음소거",
    unmute: "음성 낭독 음소거 해제",
    clearBuffer: "버퍼 비우기",
    pause: "일시정지",
    autoSendOn: "자동 전송 ON (2.5초)",
    autoSendOff: "수동 전송",
    fallbackRecord: "음성 파일로 녹음하기",
    yourSpeech: "내 발화",
    latestReply: "최근 응답",
    listeningPlaceholder: "편하게 말씀하세요 — 긴 문장도 끊기지 않고 이어집니다...",
    emptyReplyPlaceholder: "이 대화방에 새 응답이 도착하면 자동으로 읽어드립니다.",
    states: {
      IDLE: "준비",
      LISTENING: "듣는 중",
      SENDING: "전송 중",
      WAITING_REPLY: "응답 대기",
      SPEAKING: "읽는 중",
      PAUSED: "일시정지",
      ERROR: "음성 오류",
    } as Record<VoiceSessionState, string>,
    hints: {
      listeningWithBuffer: "지금 전송",
      listeningEmpty: "듣는 중 · 탭하여 일시정지",
      sending: "전송 중...",
      waiting: "응답 대기 · 탭하여 말하기",
      speaking: "읽는 중 · 탭하여 끼어들기",
      paused: "탭하여 다시 듣기",
      error: "탭하여 재시도",
    },
    notices: {
      offlineQueued: "오프라인 대기열에 저장되었습니다. 연결 복구 시 전송됩니다.",
      idlePaused: "60초 동안 무음이 지속되어 일시정지했습니다. 탭하여 다시 시작하세요.",
      waitTimeout: "응답 대기 시간이 지나 일시정지했습니다. 말씀하실 때 탭해 주세요.",
      abortedPaused: "기기 오디오 세션이 중단되어 일시정지했습니다. 탭하여 재개하세요.",
      unsupportedStt: "이 브라우저에서는 실시간 음성 인식을 지원하지 않습니다.",
      permissionDenied: "마이크 권한이 거부되었습니다. 브라우저 설정에서 마이크 권한을 허용해 주세요.",
      networkError: "네트워크 오류로 음성 인식이 중단되었습니다. 탭하여 재시도하세요.",
      genericError: "음성 인식을 시작할 수 없습니다. 탭하여 재시도하세요.",
      sendFailed: "메시지 전송에 실패했습니다. 말씀하신 내용은 보존되었습니다.",
    },
  }
}

function needsWakeLock(state: VoiceSessionState): boolean {
  return state === "LISTENING" || state === "WAITING_REPLY" || state === "SPEAKING"
}

function getSpeechSynthesis(): SpeechSynthesisLike | null {
  if (typeof window === "undefined" || !("speechSynthesis" in window) || !window.speechSynthesis) {
    return null
  }
  return window.speechSynthesis as unknown as SpeechSynthesisLike
}

export function HandsFreeVoiceOverlay({
  scopeKey,
  activeChannelId,
  activeThreadRootId = null,
  scopeLabel,
  currentUserId = null,
  messages,
  initialStartDelayMs = 0,
  onSend,
  onClose,
  onFallbackVoiceRecord,
  initialState = "LISTENING",
  initialBuffer = "",
  initialError = null,
}: HandsFreeVoiceOverlayProps) {
  const locale = useLocale()
  const S = getHandsFreeStrings(locale)
  const speechLang = speechLangForLocale(locale)

  const [sessionState, setSessionState] = useState<VoiceSessionState>(initialState)
  const [bufferText, setBufferText] = useState(initialBuffer)
  const [interimText, setInterimText] = useState("")
  const [errorMessage, setErrorMessage] = useState<string | null>(initialError)
  const [infoNotice, setInfoNotice] = useState<string | null>(null)
  const [autoSend, setAutoSend] = useState(true)
  const [muted, setMuted] = useState(false)
  const [lastSpokenReply, setLastSpokenReply] = useState<{ author: string; body: string } | null>(null)
  const [sttUnsupported, setSttUnsupported] = useState(false)

  const stateRef = useRef<VoiceSessionState>(initialState)
  const bufferRef = useRef(initialBuffer)
  const autoSendRef = useRef(true)
  const mutedRef = useRef(false)
  const messagesRef = useRef<readonly Message[]>(messages)
  const activeRef = useRef(true)
  const sessionGenRef = useRef(1)
  const sendingLockRef = useRef(false)
  const silenceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const waitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const sttRef = useRef<ContinuousDictationController | null>(null)
  const ttsRef = useRef<TtsPlaybackController | null>(null)
  const seenIdsRef = useRef<Set<string>>(new Set(messages.map((m) => m.id)))
  const sentMessageIdsRef = useRef<Set<string>>(new Set())
  const sentTxnIdsRef = useRef<Set<string>>(new Set())
  const afterCreatedAtMsRef = useRef<number>(0)
  const pendingReplyQueueRef = useRef<Message[]>([])
  const wakeLockRef = useRef<WakeLockSentinelLike | null>(null)
  const wakeLockPendingRef = useRef(false)
  const initialScopeKeyRef = useRef(scopeKey)
  const mainButtonRef = useRef<HTMLButtonElement | null>(null)
  const stringsRef = useRef(S)
  stringsRef.current = S
  const scheduleSilenceAutoSendRef = useRef<() => void>(() => {})
  const speakSingleReplyRef = useRef<(msg: Message) => void>(() => {})
  const handleMainButtonClickRef = useRef<() => void>(() => {})
  const handleCloseSafeRef = useRef<() => void>(() => {})

  messagesRef.current = messages

  const clearSilenceTimer = useCallback(() => {
    if (silenceTimerRef.current !== null) {
      clearTimeout(silenceTimerRef.current)
      silenceTimerRef.current = null
    }
  }, [])

  const clearWaitTimer = useCallback(() => {
    if (waitTimerRef.current !== null) {
      clearTimeout(waitTimerRef.current)
      waitTimerRef.current = null
    }
  }, [])

  const releaseWakeLock = useCallback(() => {
    const sentinel = wakeLockRef.current
    wakeLockRef.current = null
    if (sentinel) {
      sentinel.release().catch(() => {})
    }
  }, [])

  const syncWakeLock = useCallback(
    async (nextState: VoiceSessionState) => {
      if (typeof navigator === "undefined" || typeof document === "undefined") return
      if (!activeRef.current || document.hidden || !needsWakeLock(nextState)) {
        releaseWakeLock()
        return
      }
      if (wakeLockRef.current || wakeLockPendingRef.current) return
      const wl = (navigator as unknown as NavigatorWithWakeLock).wakeLock
      if (!wl || typeof wl.request !== "function") return
      wakeLockPendingRef.current = true
      try {
        const sentinel = await wl.request("screen")
        if (!activeRef.current || document.hidden || !needsWakeLock(stateRef.current)) {
          sentinel.release().catch(() => {})
          return
        }
        if (wakeLockRef.current) {
          wakeLockRef.current.release().catch(() => {})
        }
        wakeLockRef.current = sentinel
        sentinel.addEventListener?.("release", () => {
          if (wakeLockRef.current === sentinel) {
            wakeLockRef.current = null
          }
        })
      } catch {
        // WakeLock is best-effort
      } finally {
        wakeLockPendingRef.current = false
      }
    },
    [releaseWakeLock],
  )

  const transition = useCallback(
    (action: VoiceSessionAction): VoiceSessionState => {
      const prev = stateRef.current
      const next = voiceSessionReducer(prev, action)
      if (prev === "LISTENING" && next !== "LISTENING") {
        clearSilenceTimer()
      }
      if (prev === "WAITING_REPLY" && next !== "WAITING_REPLY") {
        clearWaitTimer()
      }
      stateRef.current = next
      setSessionState(next)
      void syncWakeLock(next)
      return next
    },
    [clearSilenceTimer, clearWaitTimer, syncWakeLock],
  )

  const startListening = useCallback(
    (delayMs = 0) => {
      const stt = sttRef.current
      if (!stt) return
      setErrorMessage(null)
      stt.start(delayMs)
    },
    [],
  )

  const commitAndSend = useCallback(async () => {
    if (sendingLockRef.current || stateRef.current !== "LISTENING") return
    const latestInterim = sttRef.current?.getLatestInterim() ?? ""
    const candidate = mergeTranscript(bufferRef.current, latestInterim).trim()
    if (!candidate) return

    sendingLockRef.current = true
    clearSilenceTimer()
    pendingReplyQueueRef.current = []
    sttRef.current?.stop(true)
    bufferRef.current = candidate
    setBufferText(candidate)
    setInterimText("")
    setErrorMessage(null)
    setInfoNotice(null)

    // Snapshot seenIds & server-clock watermark BEFORE awaiting onSend (frozen during SENDING).
    const scopeMsgs = messagesRef.current
    seenIdsRef.current = new Set(scopeMsgs.map((m) => m.id))
    let maxServerTs = 0
    for (const m of scopeMsgs) {
      const ts = parseMessageTimestampMs(m.created_at)
      if (ts !== null && ts > maxServerTs) maxServerTs = ts
    }
    afterCreatedAtMsRef.current = maxServerTs
    const txnId = generateTxnId()
    sentTxnIdsRef.current.add(txnId)
    const mySessionGen = sessionGenRef.current

    transition({ type: "BEGIN_SENDING" })

    try {
      const res = await onSend(candidate, [], txnId)
      if (mySessionGen !== sessionGenRef.current) return
      if (res && typeof res === "object") {
        if (res.messageId) {
          seenIdsRef.current.add(res.messageId)
          sentMessageIdsRef.current.add(res.messageId)
        }
        if (res.createdAt) {
          const parsed = parseMessageTimestampMs(res.createdAt)
          if (parsed !== null) {
            afterCreatedAtMsRef.current = Math.max(afterCreatedAtMsRef.current, parsed - 1000)
          }
        }
        if (res.queued) {
          bufferRef.current = ""
          setBufferText("")
          setInfoNotice(S.notices.offlineQueued)
          transition({ type: "SEND_QUEUED" })
          return
        }
      }
      bufferRef.current = ""
      setBufferText("")
      if (typeof document !== "undefined" && document.hidden) {
        transition({ type: "SEND_QUEUED" })
        return
      }
      transition({ type: "SEND_SUCCEEDED" })
      clearWaitTimer()
      waitTimerRef.current = setTimeout(() => {
        waitTimerRef.current = null
        if (mySessionGen !== sessionGenRef.current) return
        if (stateRef.current !== "WAITING_REPLY") return
        setInfoNotice(S.notices.waitTimeout)
        transition({ type: "WAIT_TIMEOUT" })
      }, HANDS_FREE_REPLY_WAIT_TIMEOUT_MS)
    } catch {
      if (mySessionGen !== sessionGenRef.current) return
      setErrorMessage(S.notices.sendFailed)
      transition({ type: "SEND_FAILED" })
    } finally {
      if (mySessionGen === sessionGenRef.current) {
        sendingLockRef.current = false
      }
    }
  }, [S.notices.offlineQueued, S.notices.sendFailed, S.notices.waitTimeout, clearSilenceTimer, clearWaitTimer, onSend, transition])

  const scheduleSilenceAutoSend = useCallback(() => {
    clearSilenceTimer()
    if (!autoSendRef.current || stateRef.current !== "LISTENING") return
    const candidate = mergeTranscript(bufferRef.current, sttRef.current?.getLatestInterim() ?? "").trim()
    if (!candidate) return
    silenceTimerRef.current = setTimeout(() => {
      silenceTimerRef.current = null
      if (!autoSendRef.current || stateRef.current !== "LISTENING") return
      void commitAndSend()
    }, HANDS_FREE_SILENCE_TIMEOUT_MS)
  }, [clearSilenceTimer, commitAndSend])

  const speakSingleReply = useCallback(
    (msg: Message) => {
      const author = messageAuthorLabel(msg)
      setLastSpokenReply({ author, body: msg.body })
      if (mutedRef.current || !ttsRef.current) {
        pendingReplyQueueRef.current = []
        if (stateRef.current === "WAITING_REPLY") {
          transition({ type: "REPLY_SKIP_TTS" })
          startListening(0)
        }
        return
      }
      sttRef.current?.stop(true)
      if (stateRef.current === "WAITING_REPLY") {
        transition({ type: "REPLY_SPEAK_START" })
      }
      const started = ttsRef.current.speakMessage(msg.body, speechLang, locale)
      if (!started) {
        pendingReplyQueueRef.current = []
        transition({ type: "TTS_ALL_DONE" })
        startListening(0)
      }
    },
    [locale, speechLang, startListening, transition],
  )
  scheduleSilenceAutoSendRef.current = scheduleSilenceAutoSend
  speakSingleReplyRef.current = speakSingleReply

  const handleCloseSafe = useCallback(() => {
    activeRef.current = false
    sessionGenRef.current += 1
    sendingLockRef.current = false
    clearSilenceTimer()
    clearWaitTimer()
    pendingReplyQueueRef.current = []
    sttRef.current?.stop(true)
    ttsRef.current?.cancel()
    releaseWakeLock()
    transition({ type: "CLOSE" })
    onClose()
  }, [clearSilenceTimer, clearWaitTimer, onClose, releaseWakeLock, transition])

  // Load persisted preferences safely on mount (SSR-safe)
  useEffect(() => {
    try {
      const savedAuto = window.localStorage.getItem(AUTO_SEND_STORAGE_KEY)
      if (savedAuto === "0" || savedAuto === "false") {
        autoSendRef.current = false
        setAutoSend(false)
      }
      const savedMuted = window.localStorage.getItem(MUTED_STORAGE_KEY)
      if (savedMuted === "1" || savedMuted === "true") {
        mutedRef.current = true
        setMuted(true)
      }
    } catch {
      // Safari Private Mode / SSR
    }
  }, [])

  // Focus management: focus center button on mount, restore focus on unmount
  useEffect(() => {
    const previouslyFocused =
      typeof document !== "undefined" && document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null
    mainButtonRef.current?.focus()
    return () => {
      if (previouslyFocused && typeof previouslyFocused.focus === "function") {
        previouslyFocused.focus()
      }
    }
  }, [])

  // Initialize STT & TTS controllers once on mount
  useEffect(() => {
    activeRef.current = true
    const synth = getSpeechSynthesis()
    if (synth) {
      ttsRef.current = new TtsPlaybackController({
        synth,
        onAllDone: () => {
          if (!activeRef.current) return
          const nextReply = pendingReplyQueueRef.current.shift()
          if (nextReply && !mutedRef.current) {
            speakSingleReplyRef.current(nextReply)
            return
          }
          pendingReplyQueueRef.current = []
          if (stateRef.current === "SPEAKING") {
            transition({ type: "TTS_ALL_DONE" })
            startListening(HANDS_FREE_ECHO_GUARD_MS)
          }
        },
      })
    }

    const Ctor = getSpeechRecognitionCtor()
    if (!Ctor) {
      setSttUnsupported(true)
      setErrorMessage(S.notices.unsupportedStt)
      transition({ type: "FATAL_ERROR" })
    } else {
      const stt = new ContinuousDictationController({
        ctor: Ctor,
        lang: speechLang,
        onFinalChunk: (delta) => {
          if (!activeRef.current) return
          const next = mergeTranscript(bufferRef.current, delta)
          bufferRef.current = next
          setBufferText(next)
          setInfoNotice(null)
          scheduleSilenceAutoSendRef.current()
        },
        onInterimChange: (interim) => {
          if (!activeRef.current) return
          setInterimText(interim)
          if (interim.trim()) {
            scheduleSilenceAutoSendRef.current()
          }
        },
        onAutoPause: (reason) => {
          if (!activeRef.current) return
          const notices = stringsRef.current.notices
          setInfoNotice(reason === "aborted" ? notices.abortedPaused : notices.idlePaused)
          transition({ type: "PAUSE" })
        },
        onFatalError: (code) => {
          if (!activeRef.current) return
          const notices = stringsRef.current.notices
          if (code === "not-allowed" || code === "service-not-allowed") {
            setErrorMessage(notices.permissionDenied)
          } else if (code === "network") {
            setErrorMessage(notices.networkError)
          } else {
            setErrorMessage(notices.genericError)
          }
          transition({ type: "FATAL_ERROR" })
        },
      })
      sttRef.current = stt
      if (stateRef.current === "LISTENING") {
        void syncWakeLock("LISTENING")
        stt.start(initialStartDelayMs)
      }
    }

    return () => {
      activeRef.current = false
      sessionGenRef.current += 1
      sendingLockRef.current = false
      clearSilenceTimer()
      clearWaitTimer()
      pendingReplyQueueRef.current = []
      sttRef.current?.stop(true)
      sttRef.current = null
      ttsRef.current?.cancel()
      ttsRef.current = null
      releaseWakeLock()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Close safely if active channel / thread scope changes while overlay is open
  useEffect(() => {
    if (scopeKey !== initialScopeKeyRef.current) {
      handleCloseSafe()
    }
  }, [scopeKey, handleCloseSafe])

  // Pause & release hardware when tab becomes hidden
  useEffect(() => {
    const onVisibility = () => {
      if (typeof document === "undefined") return
      if (document.hidden) {
        clearSilenceTimer()
        clearWaitTimer()
        pendingReplyQueueRef.current = []
        if (stateRef.current === "LISTENING" || stateRef.current === "WAITING_REPLY" || stateRef.current === "SPEAKING") {
          sttRef.current?.stop(true)
          if (stateRef.current === "SPEAKING") {
            ttsRef.current?.cancel()
          }
          transition({ type: "VISIBILITY_HIDDEN" })
        }
        releaseWakeLock()
      }
    }
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibility)
    }
    return () => {
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibility)
      }
    }
  }, [clearSilenceTimer, clearWaitTimer, releaseWakeLock, transition])

  // Watch incoming messages for active scope replies
  useEffect(() => {
    const curState = stateRef.current
    if (curState === "SENDING") {
      // Freeze seenIds while SENDING so fast SSE replies are picked up upon WAITING_REPLY.
      return
    }
    if (curState !== "WAITING_REPLY" && curState !== "SPEAKING") {
      for (const m of messages) {
        seenIdsRef.current.add(m.id)
      }
      return
    }

    const matching: Message[] = []
    for (const m of messages) {
      if (
        shouldSpeakIncomingMessage(m, {
          sessionState: curState,
          activeChannelId,
          activeThreadRootId,
          currentUserId,
          seenIds: seenIdsRef.current,
          sentMessageIds: sentMessageIdsRef.current,
          sentTxnIds: sentTxnIdsRef.current,
          afterCreatedAtMs: afterCreatedAtMsRef.current,
        })
      ) {
        seenIdsRef.current.add(m.id)
        matching.push(m)
      }
    }
    if (matching.length === 0) return

    if (stateRef.current === "WAITING_REPLY") {
      if (mutedRef.current || !ttsRef.current) {
        pendingReplyQueueRef.current = []
        speakSingleReply(matching[matching.length - 1])
      } else {
        const [first, ...rest] = matching
        for (const extra of rest) {
          pendingReplyQueueRef.current.push(extra)
          if (pendingReplyQueueRef.current.length > HANDS_FREE_MAX_REPLY_QUEUE) {
            pendingReplyQueueRef.current.shift()
          }
        }
        speakSingleReply(first)
      }
    } else if (stateRef.current === "SPEAKING") {
      for (const extra of matching) {
        pendingReplyQueueRef.current.push(extra)
        if (pendingReplyQueueRef.current.length > HANDS_FREE_MAX_REPLY_QUEUE) {
          pendingReplyQueueRef.current.shift()
        }
      }
    }
  }, [messages, sessionState, activeChannelId, activeThreadRootId, currentUserId, speakSingleReply])

  const hasBuffer = Boolean(bufferText.trim() || interimText.trim())

  const handleMainButtonClick = useCallback(() => {
    const cur = stateRef.current
    if (cur === "SENDING") return
    if (cur === "LISTENING") {
      const liveHasBuffer = Boolean(
        bufferRef.current.trim() || (sttRef.current?.getLatestInterim() ?? "").trim(),
      )
      if (liveHasBuffer) {
        void commitAndSend()
      } else {
        sttRef.current?.stop(true)
        transition({ type: "PAUSE" })
      }
      return
    }
    if (cur === "SPEAKING") {
      pendingReplyQueueRef.current = []
      ttsRef.current?.cancel()
      transition({ type: "BARGE_IN" })
      startListening(HANDS_FREE_BARGE_IN_DRAIN_MS)
      return
    }
    if (cur === "WAITING_REPLY") {
      pendingReplyQueueRef.current = []
      transition({ type: "BARGE_IN" })
      startListening(0)
      return
    }
    if (cur === "PAUSED") {
      unlockSpeechSynthesisFromUserGesture(getSpeechSynthesis(), speechLang)
      setInfoNotice(null)
      setErrorMessage(null)
      transition({ type: "RESUME" })
      startListening(0)
      return
    }
    if (cur === "ERROR") {
      if (sttUnsupported) return
      unlockSpeechSynthesisFromUserGesture(getSpeechSynthesis(), speechLang)
      setErrorMessage(null)
      setInfoNotice(null)
      transition({ type: "RETRY" })
      startListening(0)
    }
  }, [commitAndSend, speechLang, startListening, sttUnsupported, transition])
  handleMainButtonClickRef.current = handleMainButtonClick
  handleCloseSafeRef.current = handleCloseSafe

  const handleToggleMute = () => {
    const nextMuted = !mutedRef.current
    mutedRef.current = nextMuted
    setMuted(nextMuted)
    try {
      window.localStorage.setItem(MUTED_STORAGE_KEY, nextMuted ? "1" : "0")
    } catch {
      // ignore
    }
    if (nextMuted && stateRef.current === "SPEAKING") {
      pendingReplyQueueRef.current = []
      ttsRef.current?.cancel()
      transition({ type: "MUTE_DURING_SPEAKING" })
      startListening(HANDS_FREE_BARGE_IN_DRAIN_MS)
    }
  }

  const handleToggleAutoSend = () => {
    const nextAuto = !autoSendRef.current
    autoSendRef.current = nextAuto
    setAutoSend(nextAuto)
    try {
      window.localStorage.setItem(AUTO_SEND_STORAGE_KEY, nextAuto ? "1" : "0")
    } catch {
      // ignore
    }
    if (!nextAuto) {
      clearSilenceTimer()
    } else if (stateRef.current === "LISTENING") {
      scheduleSilenceAutoSend()
    }
  }

  const handleClearBuffer = () => {
    clearSilenceTimer()
    bufferRef.current = ""
    setBufferText("")
    setInterimText("")
    if (stateRef.current === "LISTENING") {
      sttRef.current?.resetSession()
    } else {
      sttRef.current?.clearInterim()
    }
  }

  const handleManualPause = () => {
    if (stateRef.current === "LISTENING" || stateRef.current === "WAITING_REPLY" || stateRef.current === "SPEAKING") {
      pendingReplyQueueRef.current = []
      sttRef.current?.stop(true)
      if (stateRef.current === "SPEAKING") {
        ttsRef.current?.cancel()
      }
      transition({ type: "PAUSE" })
    }
  }

  // Global keyboard shortcuts: Escape to close, Space to trigger main button (when not focused on an interactive control)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault()
        handleCloseSafeRef.current()
        return
      }
      if (e.key === " " || e.code === "Space") {
        if (e.repeat) return
        const target = e.target as HTMLElement | null
        if (target && INTERACTIVE_KEY_TAGS.has(target.tagName)) return
        e.preventDefault()
        handleMainButtonClickRef.current()
      }
    }
    if (typeof window !== "undefined") {
      window.addEventListener("keydown", onKeyDown)
    }
    return () => {
      if (typeof window !== "undefined") {
        window.removeEventListener("keydown", onKeyDown)
      }
    }
  }, [])

  const mainButtonConfig = (() => {
    switch (sessionState) {
      case "LISTENING":
        if (hasBuffer) {
          return {
            label: S.hints.listeningWithBuffer,
            className: "bg-blue-600 hover:bg-blue-500 text-white ring-4 ring-blue-400/40",
            icon: <SendHorizontal className="w-10 h-10" aria-hidden="true" />,
            disabled: false,
          }
        }
        return {
          label: S.hints.listeningEmpty,
          className: "bg-blue-600/90 hover:bg-blue-500 text-white ring-4 ring-blue-400/40 animate-pulse",
          icon: <Pause className="w-10 h-10" aria-hidden="true" />,
          disabled: false,
        }
      case "SENDING":
        return {
          label: S.hints.sending,
          className: "bg-indigo-600 text-white ring-4 ring-indigo-400/30 opacity-90",
          icon: <Loader2 className="w-10 h-10 animate-spin" aria-hidden="true" />,
          disabled: true,
        }
      case "WAITING_REPLY":
        return {
          label: S.hints.waiting,
          className: "bg-amber-600 hover:bg-amber-500 text-white ring-4 ring-amber-400/35 animate-pulse",
          icon: <Mic className="w-10 h-10" aria-hidden="true" />,
          disabled: false,
        }
      case "SPEAKING":
        return {
          label: S.hints.speaking,
          className: "bg-emerald-600 hover:bg-emerald-500 text-white ring-4 ring-emerald-400/40 animate-pulse",
          icon: <Volume2 className="w-10 h-10" aria-hidden="true" />,
          disabled: false,
        }
      case "ERROR":
        return {
          label: S.hints.error,
          className: "bg-neutral-800 hover:bg-neutral-700 text-red-200 ring-4 ring-red-500/30",
          icon: <Mic className="w-10 h-10" aria-hidden="true" />,
          disabled: sttUnsupported,
        }
      case "PAUSED":
      default:
        return {
          label: S.hints.paused,
          className: "bg-neutral-800 hover:bg-neutral-700 text-neutral-100 ring-4 ring-neutral-600/40",
          icon: <Mic className="w-10 h-10" aria-hidden="true" />,
          disabled: false,
        }
    }
  })()

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={S.dialogLabel}
      data-testid="handsfree-voice-overlay"
      data-voice-state={sessionState}
      className="fixed inset-0 z-50 flex flex-col bg-neutral-950/98 text-neutral-100 pt-[max(0.75rem,env(safe-area-inset-top))] pb-[max(1rem,env(safe-area-inset-bottom))]"
    >
      {/* Top Bar */}
      <header className="flex h-14 shrink-0 items-center justify-between gap-2 border-b border-neutral-800/80 px-4">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate text-sm font-semibold text-neutral-100">{scopeLabel}</span>
          <span
            data-testid="handsfree-state-badge"
            aria-live="polite"
            className="shrink-0 rounded-full border border-neutral-700 bg-neutral-900 px-2.5 py-0.5 text-xs font-medium text-neutral-200"
          >
            {S.states[sessionState]}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            data-testid="handsfree-mute-btn"
            aria-label={muted ? S.unmute : S.mute}
            title={muted ? S.unmute : S.mute}
            onClick={handleToggleMute}
            className="flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-full text-neutral-300 hover:bg-neutral-800 hover:text-white"
          >
            {muted ? <VolumeX className="w-5 h-5" /> : <Volume2 className="w-5 h-5" />}
          </button>
          <button
            type="button"
            data-testid="handsfree-close-btn"
            aria-label={S.close}
            title={S.close}
            onClick={handleCloseSafe}
            className="flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-full text-neutral-300 hover:bg-neutral-800 hover:text-white"
          >
            <X className="w-5 h-5" />
          </button>
        </div>
      </header>

      {/* Transcript & Reply Area */}
      <div className="flex-1 overflow-y-auto px-5 py-4 space-y-3">
        {errorMessage && (
          <div
            role="alert"
            aria-live="assertive"
            data-testid="handsfree-error-banner"
            className="rounded-xl border border-red-800/70 bg-red-950/50 px-4 py-3 text-sm text-red-200 space-y-2"
          >
            <p>{errorMessage}</p>
            {sttUnsupported && onFallbackVoiceRecord && (
              <button
                type="button"
                data-testid="handsfree-fallback-record-btn"
                onClick={() => {
                  handleCloseSafe()
                  onFallbackVoiceRecord()
                }}
                className="inline-flex min-h-[44px] items-center justify-center rounded-lg bg-red-600 px-4 py-2 text-sm font-semibold text-white hover:bg-red-500"
              >
                {S.fallbackRecord}
              </button>
            )}
          </div>
        )}

        {infoNotice && !errorMessage && (
          <div
            aria-live="polite"
            data-testid="handsfree-info-banner"
            className="rounded-xl border border-neutral-800 bg-neutral-900/80 px-4 py-2.5 text-xs text-neutral-300"
          >
            {infoNotice}
          </div>
        )}

        {/* Latest Reply Card */}
        <section
          aria-live="polite"
          data-testid="handsfree-reply-card"
          className={`rounded-2xl border px-4 py-3.5 ${
            sessionState === "SPEAKING"
              ? "border-emerald-700/70 bg-emerald-950/30"
              : "border-neutral-800 bg-neutral-900/60"
          }`}
        >
          <div className="mb-1 text-xs font-medium text-neutral-400">
            {lastSpokenReply ? `${S.latestReply} · ${lastSpokenReply.author}` : S.latestReply}
          </div>
          <p className="whitespace-pre-wrap break-words text-sm leading-relaxed text-neutral-200">
            {lastSpokenReply ? lastSpokenReply.body : S.emptyReplyPlaceholder}
          </p>
        </section>

        {/* Live User Speech Card */}
        <section
          aria-live="polite"
          data-testid="handsfree-transcript-card"
          className="rounded-2xl border border-blue-900/60 bg-blue-950/25 px-4 py-3.5"
        >
          <div className="mb-1 flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-blue-300">{S.yourSpeech}</span>
            {hasBuffer && sessionState !== "SENDING" && (
              <button
                type="button"
                data-testid="handsfree-clear-btn"
                onClick={handleClearBuffer}
                className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs text-neutral-400 hover:bg-neutral-800 hover:text-neutral-100"
              >
                <Trash2 className="w-3.5 h-3.5" />
                {S.clearBuffer}
              </button>
            )}
          </div>
          <p className="min-h-[3rem] whitespace-pre-wrap break-words text-base leading-relaxed text-neutral-100">
            {bufferText}
            {interimText && (
              <span className="text-blue-300/80 italic">
                {bufferText ? ` ${interimText}` : interimText}
              </span>
            )}
            {!bufferText && !interimText && (
              <span className="text-sm text-neutral-500">{S.listeningPlaceholder}</span>
            )}
          </p>
        </section>
      </div>

      {/* Bottom 1-Tap Thumb Zone */}
      <footer className="shrink-0 border-t border-neutral-800/80 px-5 pt-4 pb-2">
        <div className="flex flex-col items-center gap-3">
          <button
            ref={mainButtonRef}
            type="button"
            data-testid="handsfree-main-btn"
            aria-label={mainButtonConfig.label}
            disabled={mainButtonConfig.disabled}
            onClick={handleMainButtonClick}
            className={`flex w-28 h-28 items-center justify-center rounded-full shadow-xl transition-transform active:scale-95 disabled:cursor-not-allowed ${mainButtonConfig.className}`}
          >
            {mainButtonConfig.icon}
          </button>
          <p data-testid="handsfree-main-hint" className="text-sm font-medium text-neutral-200">
            {mainButtonConfig.label}
          </p>

          <div className="mt-1 flex w-full max-w-sm items-center justify-between gap-3">
            <button
              type="button"
              data-testid="handsfree-autosend-toggle"
              aria-pressed={autoSend}
              onClick={handleToggleAutoSend}
              className={`min-h-[44px] flex-1 rounded-xl border px-3 py-2 text-xs font-medium transition-colors ${
                autoSend
                  ? "border-blue-700/70 bg-blue-950/50 text-blue-200"
                  : "border-neutral-700 bg-neutral-900 text-neutral-300"
              }`}
            >
              {autoSend ? S.autoSendOn : S.autoSendOff}
            </button>
            {sessionState === "LISTENING" || sessionState === "WAITING_REPLY" || sessionState === "SPEAKING" ? (
              <button
                type="button"
                data-testid="handsfree-pause-btn"
                onClick={handleManualPause}
                className="min-h-[44px] shrink-0 rounded-xl border border-neutral-700 bg-neutral-900 px-4 py-2 text-xs font-medium text-neutral-200 hover:bg-neutral-800"
              >
                {S.pause}
              </button>
            ) : (
              <button
                type="button"
                data-testid="handsfree-clear-bottom-btn"
                disabled={!hasBuffer || sessionState === "SENDING"}
                onClick={handleClearBuffer}
                className="min-h-[44px] shrink-0 rounded-xl border border-neutral-700 bg-neutral-900 px-4 py-2 text-xs font-medium text-neutral-200 hover:bg-neutral-800 disabled:opacity-40"
              >
                {S.clearBuffer}
              </button>
            )}
          </div>
        </div>
      </footer>
    </div>
  )
}
