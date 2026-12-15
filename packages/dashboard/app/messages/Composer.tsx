"use client"

import React, { useEffect, useRef, useState } from "react"
import { Headphones, Mic, Paperclip, SendHorizontal, Square, X } from "lucide-react"
import {
  ContinuousDictationController,
  type SpeechRecognitionCtorLike,
  type SpeechRecognitionEventLike,
  type SpeechRecognitionLike,
  type SpeechRecognitionResultLike,
} from "./voice-session"
export type {
  SpeechRecognitionCtorLike,
  SpeechRecognitionEventLike,
  SpeechRecognitionLike,
  SpeechRecognitionResultLike,
}
import {
  applyMention,
  attachmentHref,
  messageAuthorLabel,
  checkAttachment,
  composerKeyAction,
  describeSendError,
  formatBytes,
  generateTxnId,
  getMessengerStrings,
  mentionCandidates,
  mentionInsertToken,
  mentionQueryAt,
  stepComposerHistory,
  type Attachment,
  type ComposerHistoryState,
  type MentionCandidate,
  type Message,
} from "./messenger"
import { useLocale } from "../i18n/provider.tsx"
import { useTeamSlug } from "../team/TeamSlugContext"
import type { Locale } from "../i18n/types.ts"

const IMAGE_MIME_TO_EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
}

const VALID_IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif)$/i

export function extractPastedImages(
  clipboardData: Pick<DataTransfer, "items" | "files"> | null | undefined,
  now: number = Date.now(),
): File[] {
  if (!clipboardData) return []
  const raw: File[] = []
  if (clipboardData.items && clipboardData.items.length > 0) {
    for (const item of Array.from(clipboardData.items)) {
      if (item.kind === "file" && item.type.startsWith("image/")) {
        const file = item.getAsFile()
        if (file) raw.push(file)
      }
    }
  }
  if (raw.length === 0 && clipboardData.files && clipboardData.files.length > 0) {
    for (const file of Array.from(clipboardData.files)) {
      if (file.type.startsWith("image/")) raw.push(file)
    }
  }
  return raw.map((file, idx) => {
    if (file.name && VALID_IMAGE_EXT_RE.test(file.name)) return file
    const ext = IMAGE_MIME_TO_EXT[file.type.toLowerCase()]
    if (!ext) return file
    const suffix = idx > 0 ? `-${idx}` : ""
    return new File([file], `pasted-image-${now}${suffix}.${ext}`, { type: file.type })
  })
}

export function pickVoiceMime(
  isTypeSupported?: (mime: string) => boolean,
): string {
  const check =
    isTypeSupported ??
    (typeof MediaRecorder !== "undefined" && typeof MediaRecorder.isTypeSupported === "function"
      ? (m: string) => MediaRecorder.isTypeSupported(m)
      : () => false)
  for (const candidate of ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg"]) {
    if (check(candidate)) return candidate
  }
  return ""
}

export function voiceExtensionForMime(mime: string): string {
  const lower = mime.toLowerCase()
  if (lower.includes("mp4") || lower.includes("m4a")) return "m4a"
  if (lower.includes("ogg")) return "ogg"
  if (lower.includes("wav")) return "wav"
  if (lower.includes("mpeg") || lower.includes("mp3")) return "mp3"
  return "webm"
}

export function formatRecordingTime(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds))
  const mm = String(Math.floor(s / 60)).padStart(2, "0")
  const ss = String(s % 60).padStart(2, "0")
  return `${mm}:${ss}`
}

export function speechLangForLocale(locale: Locale): string {
  return locale === "en" ? "en-US" : "ko-KR"
}

export function getSpeechRecognitionCtor(win?: unknown): SpeechRecognitionCtorLike | null {
  const target =
    win !== undefined ? win : typeof window !== "undefined" ? window : null
  if (!target || typeof target !== "object") return null
  const record = target as Record<string, unknown>
  const ctor = record.SpeechRecognition ?? record.webkitSpeechRecognition ?? null
  return typeof ctor === "function" ? (ctor as SpeechRecognitionCtorLike) : null
}

export function mergeTranscript(existing: string, incoming: string): string {
  const trimmed = incoming.trim()
  if (!trimmed) return existing
  if (!existing || existing.trim().length === 0) return trimmed
  if (existing.endsWith("\n")) return `${existing}${trimmed}`
  if (/[ \t]$/.test(existing)) return `${existing.replace(/[ \t]+$/, " ")}${trimmed}`
  return `${existing} ${trimmed}`
}

export interface ComposerProps {
  placeholder: string
  replyTo?: Message | null
  onCancelReply?: () => void
  onSend: (body: string, attachmentIds: string[], txnId?: string) => Promise<{ queued?: boolean } | void>
  onUpload?: (file: File) => Promise<Attachment>
  mentionPeople?: readonly MentionCandidate[]
  initialText?: string
  testId?: string
  draftControl?: { draft: ComposerDraft; update: React.Dispatch<React.SetStateAction<ComposerDraft>> }
  focusSignal?: number
  sentHistory?: readonly string[]
  onOpenHandsFree?: (opts: { hadActiveDictation: boolean }) => void
  voiceRecordSignal?: number
}

export interface ComposerDraft {
  text: string
  textRevision: number
  caret: number
  files: Attachment[]
  error: string | null
  queuedNotice?: boolean
  pendingTxnId?: string | null
  sending: boolean
  uploading: number
  pick: number
  mentionClosed: boolean
}

export function createComposerDraft(initialText = ""): ComposerDraft {
  return { text: initialText, textRevision: 0, caret: initialText.length, files: [], error: null, queuedNotice: false, pendingTxnId: null, sending: false, uploading: 0, pick: 0, mentionClosed: false }
}

export function setDraftText(draft: ComposerDraft, value: string): ComposerDraft {
  return { ...draft, text: value, textRevision: draft.textRevision + 1, pendingTxnId: undefined }
}

export function setDraftFiles(draft: ComposerDraft, change: (value: Attachment[]) => Attachment[]): ComposerDraft {
  return { ...draft, files: change(draft.files), pendingTxnId: undefined }
}

export function resolveSendTxnId(draft: Pick<ComposerDraft, "pendingTxnId">): string {
  return draft.pendingTxnId || generateTxnId()
}

export function shouldClearDraftAfterSend(
  currentDraft: Pick<ComposerDraft, "text" | "textRevision">,
  sentTextRevision: number,
  sentBody: string,
  userEditedSinceSend = false,
): boolean {
  if (currentDraft.textRevision === sentTextRevision) return true
  const trimmed = currentDraft.text.trim()
  if (trimmed === "") return true
  if (userEditedSinceSend) return false
  if (trimmed === sentBody) return true
  return false
}

export function isImeEchoDuringSend(params: {
  composing: boolean
  inputType?: string
  sendTickCleared: boolean
  nextText: string
  sentBody: string
}): boolean {
  if (params.composing) return true
  if (params.inputType === "insertCompositionText") return true
  return !params.sendTickCleared && params.nextText.trim() === params.sentBody
}

export function restoreDraftOnSendError(
  currentDraft: ComposerDraft,
  failedBody: string,
  failedFiles: readonly Attachment[],
  failedTxnId: string,
  errorMessage: string,
): ComposerDraft {
  if (currentDraft.text.trim() === "") {
    return {
      ...currentDraft,
      text: failedBody,
      textRevision: currentDraft.textRevision + 1,
      caret: failedBody.length,
      files: [...failedFiles],
      pendingTxnId: failedTxnId,
      error: errorMessage,
      sending: false,
    }
  }
  return {
    ...currentDraft,
    error: errorMessage,
    sending: false,
  }
}

export function Composer({ placeholder, replyTo, onCancelReply, onSend, onUpload, mentionPeople, initialText = "", testId = "composer", draftControl, focusSignal = 0, sentHistory, onOpenHandsFree, voiceRecordSignal = 0 }: ComposerProps) {
  const locale = useLocale()
  const teamSlug = useTeamSlug()
  const S = getMessengerStrings(locale)
  const [localDraft, setLocalDraft] = useState(() => createComposerDraft(initialText))
  const [localSentHistory, setLocalSentHistory] = useState<string[]>([])
  const historyStateRef = useRef<ComposerHistoryState>({ index: -1, savedDraft: "" })
  const effectiveSentHistory = sentHistory && sentHistory.length > 0 ? sentHistory : localSentHistory
  const { text, textRevision, caret, files, error, queuedNotice, pendingTxnId, sending, uploading, pick, mentionClosed } = draftControl?.draft ?? localDraft
  const setDraft = draftControl?.update ?? setLocalDraft
  const setText = (value: string) => setDraft((p) => setDraftText(p, value))
  const setCaret = (value: number) => setDraft((p) => ({ ...p, caret: value }))
  const setError = (value: string | null) => setDraft((p) => ({ ...p, error: value }))
  const setSending = (value: boolean) => setDraft((p) => ({ ...p, sending: value }))
  const setUploading = (change: (value: number) => number) => setDraft((p) => ({ ...p, uploading: change(p.uploading) }))
  const setFiles = (change: (value: Attachment[]) => Attachment[]) => setDraft((p) => setDraftFiles(p, change))
  const setPick = (value: React.SetStateAction<number>) => setDraft((p) => ({ ...p, pick: typeof value === "function" ? value(p.pick) : value }))
  const setMentionClosed = (value: boolean) => setDraft((p) => ({ ...p, mentionClosed: value }))
  const areaRef = useRef<HTMLTextAreaElement>(null)
  const fileRef = useRef<HTMLInputElement>(null)
  const sendingRef = useRef(false)
  const composingRef = useRef(false)
  const userEditedSinceSendRef = useRef(false)
  const sendTickClearedRef = useRef(true)
  const sentBodyRef = useRef("")
  const [recording, setRecording] = useState(false)
  const [recordingSeconds, setRecordingSeconds] = useState(0)
  const recorderRef = useRef<MediaRecorder | null>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const chunksRef = useRef<Blob[]>([])
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const cancelVoiceRef = useRef(false)
  const voiceMimeRef = useRef("")
  const [dictating, setDictating] = useState(false)
  const [interimTranscript, setInterimTranscript] = useState("")
  const dictationCtrlRef = useRef<ContinuousDictationController | null>(null)
  const lastHandledVoiceSignalRef = useRef(voiceRecordSignal)

  const stopDictation = (abort = false) => {
    const ctrl = dictationCtrlRef.current
    dictationCtrlRef.current = null
    if (ctrl) {
      ctrl.stop(abort)
    }
    setDictating(false)
    setInterimTranscript("")
  }

  const startDictation = () => {
    if (dictating) {
      stopDictation(false)
      return
    }
    if (recording || sending || uploading > 0) return
    setError(null)
    const Ctor = getSpeechRecognitionCtor()
    if (!Ctor) {
      setError(
        locale === "en"
          ? "Live voice dictation is not supported in this browser."
          : "이 브라우저에서는 실시간 음성 받아쓰기를 지원하지 않습니다.",
      )
      return
    }
    const ctrl = new ContinuousDictationController({
      ctor: Ctor,
      lang: speechLangForLocale(locale),
      onFinalChunk: (delta) => {
        setDraft((p) => {
          const nextText = mergeTranscript(p.text, delta)
          return { ...setDraftText(p, nextText), caret: nextText.length }
        })
      },
      onInterimChange: (interim) => {
        setInterimTranscript(interim)
      },
      onAutoPause: () => {
        dictationCtrlRef.current = null
        setDictating(false)
        setInterimTranscript("")
      },
      onFatalError: (code) => {
        dictationCtrlRef.current = null
        setDictating(false)
        setInterimTranscript("")
        if (code === "not-allowed" || code === "service-not-allowed") {
          setError(
            locale === "en"
              ? "Microphone permission was denied or unavailable."
              : "마이크 권한이 거부되었거나 사용할 수 없습니다.",
          )
        } else {
          setError(
            locale === "en"
              ? "Could not start voice dictation."
              : "실시간 음성 받아쓰기를 시작할 수 없습니다.",
          )
        }
      },
    })
    dictationCtrlRef.current = ctrl
    setDictating(true)
    setInterimTranscript("")
    ctrl.start(0)
  }

  const stopVoiceResources = () => {
    if (timerRef.current) {
      clearInterval(timerRef.current)
      timerRef.current = null
    }
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) {
        track.stop()
      }
      streamRef.current = null
    }
    recorderRef.current = null
  }

  useEffect(() => {
    return () => {
      stopDictation(true)
      cancelVoiceRef.current = true
      const rec = recorderRef.current
      if (rec && rec.state !== "inactive") {
        try {
          rec.stop()
        } catch {
          // ignore
        }
      }
      stopVoiceResources()
    }
  }, [])

  const startVoiceRecording = async () => {
    if (!onUpload || recording || sending || uploading > 0) return
    setError(null)
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
      setError(locale === "en" ? "Voice recording is not supported in this browser." : "이 브라우저에서는 음성 녹음을 지원하지 않습니다.")
      return
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      const mime = pickVoiceMime()
      const recorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream)
      streamRef.current = stream
      recorderRef.current = recorder
      chunksRef.current = []
      cancelVoiceRef.current = false
      voiceMimeRef.current = recorder.mimeType || mime || "audio/webm"

      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) {
          chunksRef.current.push(ev.data)
        }
      }
      recorder.onstop = async () => {
        const cancelled = cancelVoiceRef.current
        const chunks = chunksRef.current
        const actualMime = voiceMimeRef.current
        chunksRef.current = []
        stopVoiceResources()
        setRecording(false)
        setRecordingSeconds(0)
        if (cancelled || chunks.length === 0) return
        const ext = voiceExtensionForMime(actualMime)
        const blob = new Blob(chunks, { type: actualMime })
        const file = new File([blob], `voice-${Date.now()}.${ext}`, { type: actualMime })
        setUploading((n) => n + 1)
        try {
          const uploaded = await onUpload(file)
          await onSend("", [uploaded.id], generateTxnId())
        } catch (err) {
          setError(describeSendError(err, locale))
        } finally {
          setUploading((n) => Math.max(0, n - 1))
        }
      }

      recorder.start()
      setRecording(true)
      setRecordingSeconds(0)
      timerRef.current = setInterval(() => {
        setRecordingSeconds((s) => s + 1)
      }, 1000)
    } catch {
      stopVoiceResources()
      setRecording(false)
      setRecordingSeconds(0)
      setError(locale === "en" ? "Microphone permission was denied or unavailable." : "마이크 권한이 거부되었거나 사용할 수 없습니다.")
    }
  }

  const cancelVoiceRecording = () => {
    cancelVoiceRef.current = true
    const rec = recorderRef.current
    if (rec && rec.state !== "inactive") {
      rec.stop()
    } else {
      stopVoiceResources()
      setRecording(false)
      setRecordingSeconds(0)
    }
  }

  const sendVoiceRecording = () => {
    cancelVoiceRef.current = false
    const rec = recorderRef.current
    if (rec && rec.state !== "inactive") {
      rec.stop()
    }
  }

  const handleVoiceButtonClick = () => {
    if (dictating) {
      stopDictation(false)
      return
    }
    if (recording || sending || uploading > 0) return
    if (getSpeechRecognitionCtor()) {
      startDictation()
      return
    }
    if (onUpload) {
      void startVoiceRecording()
      return
    }
    setError(
      locale === "en"
        ? "Voice input is not supported in this browser."
        : "이 브라우저에서는 음성 입력을 지원하지 않습니다.",
    )
  }

  React.useEffect(() => {
    if (!focusSignal) return
    const focusTextarea = () => {
      const el = areaRef.current
      if (!el) return
      el.focus()
      const end = el.value.length
      el.setSelectionRange(end, end)
    }
    focusTextarea()
    const rafId = typeof requestAnimationFrame === "function" ? requestAnimationFrame(focusTextarea) : 0
    return () => {
      if (rafId && typeof cancelAnimationFrame === "function") cancelAnimationFrame(rafId)
    }
  }, [focusSignal])

  React.useEffect(() => {
    if (voiceRecordSignal > lastHandledVoiceSignalRef.current) {
      lastHandledVoiceSignalRef.current = voiceRecordSignal
      void startVoiceRecording()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [voiceRecordSignal])

  const mention = mentionClosed ? null : mentionQueryAt(text, caret)
  const candidates = mention ? mentionCandidates(mention.query, mentionPeople ?? []) : []

  const choose = (candidate: MentionCandidate) => {
    if (!mention) return
    const next = applyMention(text, mention.start, caret, mentionInsertToken(candidate))
    setText(next.text)
    setCaret(next.caret)
    setPick(0)
    requestAnimationFrame(() => {
      areaRef.current?.focus()
      areaRef.current?.setSelectionRange(next.caret, next.caret)
    })
  }

  const send = async () => {
    if (sendingRef.current) return
    const body = text.trim()
    if ((!body && files.length === 0) || sending || uploading > 0) return
    sendingRef.current = true
    userEditedSinceSendRef.current = false
    sentBodyRef.current = body
    sendTickClearedRef.current = false
    setTimeout(() => {
      sendTickClearedRef.current = true
    }, 0)
    const txnId = resolveSendTxnId({ pendingTxnId })
    const sentTextRevision = textRevision
    const submittedFiles = [...files]
    const submittedIds = submittedFiles.map((f) => f.id)
    setDraft((p) => ({
      ...p,
      text: "",
      caret: 0,
      files: [],
      sending: true,
      error: null,
      queuedNotice: false,
      pendingTxnId: txnId,
    }))
    if (areaRef.current) {
      areaRef.current.value = ""
    }
    try {
      const res = await onSend(body, submittedIds, txnId)
      const isQueued = Boolean(res && typeof res === "object" && res.queued)
      if (body) {
        setLocalSentHistory((prev) => [body, ...prev].slice(0, 50))
      }
      historyStateRef.current = { index: -1, savedDraft: "" }
      const userEditedSinceSend = userEditedSinceSendRef.current
      setDraft((p) => {
        const clear = shouldClearDraftAfterSend(p, sentTextRevision, body, userEditedSinceSend)
        return {
          ...p,
          text: clear ? "" : p.text,
          caret: clear ? 0 : p.caret,
          files: p.files.filter((f) => !submittedIds.includes(f.id)),
          pendingTxnId: null,
          queuedNotice: isQueued,
        }
      })
    } catch (err) {
      const errorMessage = describeSendError(err, locale)
      setDraft((p) => restoreDraftOnSendError(p, body, submittedFiles, txnId, errorMessage))
    } finally {
      sendingRef.current = false
      userEditedSinceSendRef.current = false
      sendTickClearedRef.current = true
      setSending(false)
    }
  }

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (candidates.length > 0) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault()
        setPick((p) => (p + (e.key === "ArrowDown" ? 1 : candidates.length - 1)) % candidates.length)
        return
      }
      if ((e.key === "Enter" || e.key === "Tab") && !e.nativeEvent.isComposing) {
        e.preventDefault()
        choose(candidates[Math.min(pick, candidates.length - 1)])
        return
      }
      if (e.key === "Escape") {
        setMentionClosed(true)
        return
      }
    }
    if (
      (e.key === "ArrowUp" || e.key === "ArrowDown") &&
      !e.shiftKey &&
      !e.altKey &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.nativeEvent.isComposing
    ) {
      const el = e.currentTarget
      const res = stepComposerHistory({
        direction: e.key === "ArrowUp" ? "up" : "down",
        history: effectiveSentHistory,
        state: historyStateRef.current,
        currentText: text,
        selectionStart: el.selectionStart ?? text.length,
        selectionEnd: el.selectionEnd ?? text.length,
      })
      if (res.handled) {
        e.preventDefault()
        historyStateRef.current = res.state
        setText(res.text)
        setCaret(res.caret)
        requestAnimationFrame(() => {
          areaRef.current?.setSelectionRange(res.caret, res.caret)
        })
        return
      }
    }
    const action = composerKeyAction({ key: e.key, shiftKey: e.shiftKey, isComposing: e.nativeEvent.isComposing, keyCode: e.keyCode })
    if (action === "send") {
      e.preventDefault()
      void send()
    }
  }

  const onFiles = async (list: FileList | File[] | null) => {
    if (!list || !onUpload) return
    const arr = Array.from(list)
    if (arr.length === 0) return
    setError(null)
    setUploading((n) => n + 1)
    try {
      for (const f of arr) {
        const bad = checkAttachment(f.name, f.size, locale)
        if (bad) {
          setError(bad)
          continue
        }
        try {
          const a = await onUpload(f)
          setFiles((prev) => [...prev, a])
        } catch {
          setError(S.sendFailed)
        }
      }
    } finally {
      setUploading((n) => Math.max(0, n - 1))
      if (fileRef.current) fileRef.current.value = ""
    }
  }

  const onPaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    if (!onUpload) return
    const images = extractPastedImages(e.clipboardData)
    if (images.length === 0) return
    if (!e.clipboardData.getData("text/plain")) {
      e.preventDefault()
    }
    void onFiles(images)
  }

  return (
    <div data-testid={testId} className="relative shrink-0 border-t border-neutral-800 bg-neutral-950 px-3 sm:px-4 pt-2.5 pb-[max(0.5rem,env(safe-area-inset-bottom))]">
      {replyTo && (
        <div data-testid="reply-target-bar" className="mb-1.5 flex items-center justify-between gap-2 rounded-md border border-neutral-800 bg-neutral-900/80 px-2.5 py-1 text-xs text-neutral-400">
          <span className="truncate">
            <span className="font-medium text-neutral-200">{messageAuthorLabel(replyTo)}</span>
            {locale === "en" ? " — replying to: " : "님에게 답글 작성 중 · "}
            <span className="text-neutral-400">{replyTo.body.split("\n")[0].slice(0, 60)}</span>
          </span>
          <button
            type="button"
            data-testid="reply-target-cancel"
            onClick={onCancelReply}
            aria-label={S.cancel}
            className="shrink-0 p-0.5 rounded text-neutral-500 hover:text-white"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}
      {files.length > 0 && (
        <div className="mb-1.5 flex flex-wrap gap-1.5">
          {files.map((f) => (
            <span key={f.id} className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md border border-neutral-800 bg-neutral-900 text-xs text-neutral-300">
              {f.mime?.startsWith("image/") ? (
                <img
                  data-testid="composer-attachment-thumb"
                  src={attachmentHref(f, teamSlug)}
                  alt={f.name}
                  className="w-6 h-6 rounded object-cover shrink-0 border border-neutral-800"
                />
              ) : (
                <Paperclip className="w-3 h-3" />
              )}
              {f.name} <span className="text-neutral-500">{formatBytes(f.size)}</span>
              <button type="button" aria-label={`${f.name} ${S.removeFile}`} onClick={() => setFiles((p) => p.filter((x) => x.id !== f.id))} className="text-neutral-500 hover:text-white">
                <X className="w-3 h-3" />
              </button>
            </span>
          ))}
        </div>
      )}
      {candidates.length > 0 && (
        <ul role="listbox" data-testid="mention-list" className="absolute bottom-full left-3 sm:left-4 mb-1 w-56 rounded-lg border border-neutral-800 bg-neutral-950 py-1 shadow-xl z-20">
          {candidates.map((r, i) => (
            <li key={r.id} role="option" aria-selected={i === pick}>
              <button
                type="button"
                onMouseDown={(e) => {
                  e.preventDefault()
                  choose(r)
                }}
                className={`w-full text-left px-3 py-1.5 text-sm flex items-center justify-between ${
                  i === pick ? "bg-neutral-800 text-white" : "text-neutral-300 hover:bg-neutral-900"
                }`}
              >
                <span className="flex items-center gap-1.5 min-w-0 truncate">
                  <span>@{r.id}</span>
                  {r.kind === "group" && (
                    <span className="rounded bg-blue-950/80 border border-blue-800/60 px-1 py-0 text-[0.625rem] text-blue-300">
                      {locale === "en" ? "Group" : "그룹"}
                    </span>
                  )}
                </span>
                <span className="text-xs text-neutral-500">{r.label}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {dictating && (
        <div
          data-testid="voice-stt-bar"
          className="mb-2 flex items-center justify-between gap-2 rounded-lg border border-blue-800/70 bg-blue-950/40 px-3 py-2"
        >
          <div className="flex items-center gap-2 min-w-0">
            <span className="h-2.5 w-2.5 shrink-0 rounded-full bg-blue-400 animate-pulse" aria-hidden="true" />
            <span className="truncate text-xs text-blue-200">
              {interimTranscript || (locale === "en" ? "Listening..." : "음성 받아쓰기 중...")}
            </span>
          </div>
          <button
            type="button"
            data-testid="voice-stt-stop"
            onClick={() => stopDictation(false)}
            className="shrink-0 inline-flex items-center gap-1 rounded-md border border-blue-700/70 bg-neutral-900 px-2.5 py-1 text-xs font-medium text-blue-100 hover:bg-neutral-800"
          >
            <Square className="w-3 h-3" />
            {locale === "en" ? "Stop" : "중지"}
          </button>
        </div>
      )}
      {recording && (
        <div
          data-testid="voice-recording-bar"
          className="mb-2 flex items-center justify-between gap-2 rounded-lg border border-red-800/70 bg-red-950/40 px-3 py-2"
        >
          <div className="flex items-center gap-2 min-w-0">
            <span className="h-2.5 w-2.5 shrink-0 rounded-full bg-red-500 animate-pulse" aria-hidden="true" />
            <span className="text-sm font-mono font-semibold text-red-200">{formatRecordingTime(recordingSeconds)}</span>
            <span className="truncate text-xs text-red-300/90">{locale === "en" ? "Recording..." : "녹음 중..."}</span>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              data-testid="voice-record-cancel"
              onClick={cancelVoiceRecording}
              className="rounded-md border border-neutral-700 bg-neutral-900 px-3 py-1.5 text-sm font-medium text-neutral-200 hover:bg-neutral-800"
            >
              {locale === "en" ? "Cancel" : "취소"}
            </button>
            <button
              type="button"
              data-testid="voice-record-send"
              onClick={sendVoiceRecording}
              className="rounded-md bg-blue-600 px-3.5 py-1.5 text-sm font-semibold text-white hover:bg-blue-500"
            >
              {locale === "en" ? "Send" : "전송"}
            </button>
          </div>
        </div>
      )}
      <div className="flex items-end gap-1.5 sm:gap-2 rounded-lg border border-neutral-800 bg-neutral-900/80 px-2 py-1.5 focus-within:border-neutral-600">
        {!recording && (
          <button
            type="button"
            data-testid="voice-record-btn"
            aria-label={
              dictating
                ? locale === "en"
                  ? "Stop voice input"
                  : "음성 입력 중지"
                : locale === "en"
                  ? "Voice input (dictation / recording)"
                  : "음성 입력 (받아쓰기 · 녹음)"
            }
            title={
              dictating
                ? locale === "en"
                  ? "Stop voice input"
                  : "음성 입력 중지"
                : locale === "en"
                  ? "Voice input (dictation / recording)"
                  : "음성 입력 (받아쓰기 · 녹음)"
            }
            onClick={handleVoiceButtonClick}
            disabled={sending || uploading > 0}
            className={`shrink-0 min-h-[44px] min-w-[44px] flex items-center justify-center rounded-md disabled:opacity-40 ${
              dictating
                ? "text-blue-300 bg-blue-950/70 hover:bg-blue-900/70"
                : "text-neutral-400 hover:text-white hover:bg-neutral-800"
            }`}
          >
            <Mic className="w-4 h-4" />
          </button>
        )}
        {!recording && onOpenHandsFree && (
          <button
            type="button"
            data-testid="voice-handsfree-btn"
            aria-label={locale === "en" ? "Hands-free voice conversation" : "핸즈프리 음성 대화"}
            title={locale === "en" ? "Hands-free voice conversation" : "핸즈프리 음성 대화"}
            onClick={() => {
              const hadActiveDictation = dictating
              if (hadActiveDictation) {
                stopDictation(true)
              }
              onOpenHandsFree({ hadActiveDictation })
            }}
            disabled={sending || uploading > 0}
            className="shrink-0 min-h-[44px] min-w-[44px] flex items-center justify-center rounded-md text-neutral-400 hover:text-white hover:bg-neutral-800 disabled:opacity-40"
          >
            <Headphones className="w-4 h-4" />
          </button>
        )}
        {onUpload && (
          <>
            <button
              type="button"
              data-testid="composer-attach"
              aria-label={S.attach}
              title={S.attach}
              onClick={() => fileRef.current?.click()}
              className="shrink-0 min-h-[44px] min-w-[44px] flex items-center justify-center rounded-md text-neutral-400 hover:text-white hover:bg-neutral-800"
            >
              <Paperclip className="w-4 h-4" />
            </button>
            <input ref={fileRef} type="file" multiple hidden onChange={(e) => onFiles(e.target.files)} />
          </>
        )}
        <textarea
          ref={areaRef}
          data-testid="composer-input"
          aria-label={S.writePost}
          rows={1}
          value={text}
          placeholder={placeholder}
          onCompositionStart={() => {
            composingRef.current = true
          }}
          onCompositionEnd={() => {
            queueMicrotask(() => {
              composingRef.current = false
            })
          }}
          onChange={(e) => {
            if (sendingRef.current) {
              const inputType = (e.nativeEvent as InputEvent | undefined)?.inputType
              const isImeEcho = isImeEchoDuringSend({
                composing: composingRef.current,
                inputType,
                sendTickCleared: sendTickClearedRef.current,
                nextText: e.target.value,
                sentBody: sentBodyRef.current,
              })
              if (!isImeEcho) {
                userEditedSinceSendRef.current = true
              }
            }
            historyStateRef.current = { index: -1, savedDraft: "" }
            setText(e.target.value)
            setCaret(e.target.selectionStart ?? e.target.value.length)
            setMentionClosed(false)
            setPick(0)
          }}
          onSelect={(e) => setCaret(e.currentTarget.selectionStart ?? 0)}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
          className="flex-1 min-w-0 resize-none bg-transparent py-1 text-base sm:text-sm text-neutral-100 placeholder:text-neutral-500 focus:outline-none max-h-40 field-sizing-content"
        />
        <button
          type="button"
          data-testid="composer-send"
          aria-label={S.send}
          disabled={sending || uploading > 0 || (!text.trim() && files.length === 0)}
          onClick={() => void send()}
          className="shrink-0 min-h-[44px] min-w-[44px] flex items-center justify-center rounded-md bg-blue-600 hover:bg-blue-500 text-white disabled:opacity-40 disabled:bg-neutral-800 transition-colors"
        >
          <SendHorizontal className="w-4 h-4" />
        </button>
      </div>
      <div className="mt-1 hidden sm:block text-[0.6875rem] text-neutral-500">{S.keyHint}</div>
      {uploading > 0 && <div role="status" className="mt-1 text-xs text-neutral-400">{S.uploading}</div>}
      {queuedNotice && (
        <div role="status" data-testid="composer-queued" className="mt-1 text-xs text-amber-300">
          {locale === "en" ? "Queued offline. Will send when reconnected." : "오프라인 대기열에 저장되었습니다. 연결되면 전송됩니다."}
        </div>
      )}
      {error && (
        <div role="status" className="mt-1 text-xs text-red-400">
          {error}
        </div>
      )}
    </div>
  )
}
