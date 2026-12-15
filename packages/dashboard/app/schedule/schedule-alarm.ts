"use client"

/** Shared client-side Important Alarm playback: Web Audio 2-tone chime, vibration, Korean TTS. */

export interface PlayAlarmOptions {
  title?: string
  sound?: boolean
  vibrate?: boolean
  speakTitle?: boolean
  lang?: string
}

export function playAlarmChime(onBlocked?: () => void): boolean {
  try {
    const Ctx = window.AudioContext
      || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    if (!Ctx) {
      onBlocked?.()
      return false
    }
    const ctx = new Ctx()
    // Autoplay policy can hand back a "suspended" context that never throws:
    // report blocked synchronously so the retry button renders, and still
    // attempt a best-effort resume() (the in-gesture retry path reaches "running").
    if (ctx.state === "suspended") {
      try {
        const resumed = ctx.resume?.() as unknown
        if (resumed && typeof (resumed as Promise<void>).then === "function") {
          void (resumed as Promise<void>).catch(() => undefined)
        }
      } catch {
        // resume() itself threw: blocked stands
      }
      onBlocked?.()
      try { void ctx.close()?.catch(() => undefined) } catch {
        // ignore close failures on a blocked context
      }
      return false
    }
    const now = ctx.currentTime
    const freqs = [880, 660, 880, 990]
    freqs.forEach((freq, idx) => {
      const osc = ctx.createOscillator()
      const gain = ctx.createGain()
      osc.type = "sine"
      osc.frequency.value = freq
      const start = now + idx * 0.28
      gain.gain.setValueAtTime(0.0001, start)
      gain.gain.exponentialRampToValueAtTime(0.5, start + 0.03)
      gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.26)
      osc.connect(gain)
      gain.connect(ctx.destination)
      osc.start(start)
      osc.stop(start + 0.3)
    })
    window.setTimeout(() => { void ctx.close().catch(() => undefined) }, 1600)
    return true
  } catch {
    onBlocked?.()
    return false
  }
}

export function vibrateAlarm(pattern: readonly number[] = [300, 150, 300, 150, 600]): boolean {
  try {
    if (typeof navigator !== "undefined" && typeof navigator.vibrate === "function") {
      return navigator.vibrate(pattern as number[])
    }
  } catch {
    // ignore
  }
  return false
}

export function speakAlarmTitle(title: string, lang = "ko-KR"): boolean {
  try {
    if (typeof window === "undefined" || !("speechSynthesis" in window) || !title.trim()) return false
    const synth = window.speechSynthesis
    synth.cancel()
    const utter = new SpeechSynthesisUtterance(`중요 일정 알림. ${title.trim()}`)
    utter.lang = lang.startsWith("en") ? "en-US" : "ko-KR"
    utter.rate = 1
    synth.speak(utter)
    return true
  } catch {
    return false
  }
}

/** Immediate test playback for the "알람 테스트" button (audio permission pre-check included). */
export function playTestAlarm(opts: PlayAlarmOptions = {}): { sound: boolean; vibrated: boolean; spoken: boolean } {
  const sound = opts.sound !== false ? playAlarmChime() : false
  const vibrated = opts.vibrate !== false ? vibrateAlarm() : false
  let spoken = false
  if (opts.speakTitle !== false && (opts.title ?? "").trim()) {
    try {
      if (typeof Notification !== "undefined" && Notification.permission === "default") {
        void Notification.requestPermission().catch(() => undefined)
      }
    } catch {
      // ignore permission pre-check failures
    }
    spoken = speakAlarmTitle(opts.title ?? "", opts.lang ?? "ko-KR")
  }
  return { sound, vibrated, spoken }
}
