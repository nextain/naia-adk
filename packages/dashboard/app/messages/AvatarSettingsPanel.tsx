"use client"

import React, { useState } from "react"
import { RotateCcw, Upload, X } from "lucide-react"
import { ActorAvatar } from "./MessageItem"
import {
  AVATAR_EMOJI_PRESETS,
  AVATAR_MAX_BYTES,
  avatarKey,
  getMessengerStrings,
  type AvatarMap,
  type MentionRole,
} from "./messenger"
import { useLocale } from "../i18n/provider.tsx"

export interface AvatarSettingsPanelProps {
  me: { id: string; kind: "human" | "agent" } | null
  roles: readonly MentionRole[]
  avatars: AvatarMap
  onUploadSelf: (file: File) => Promise<void>
  onEmojiSelf: (emoji: string) => Promise<void>
  onResetSelf: () => Promise<void>
  onUploadAgent: (roleId: string, file: File) => Promise<void>
  onEmojiAgent: (roleId: string, emoji: string) => Promise<void>
  onResetAgent: (roleId: string) => Promise<void>
  onClose: () => void
}

const ALLOWED_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"])

export function AvatarSettingsPanel({
  me,
  roles,
  avatars,
  onUploadSelf,
  onEmojiSelf,
  onResetSelf,
  onUploadAgent,
  onEmojiAgent,
  onResetAgent,
  onClose,
}: AvatarSettingsPanelProps) {
  const S = getMessengerStrings(useLocale())
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const runAction = async (key: string, fn: () => Promise<void>) => {
    setError(null)
    setBusyKey(key)
    try {
      await fn()
    } catch {
      setError(S.avatarSaveFailed)
    } finally {
      setBusyKey(null)
    }
  }

  const handleFile = (key: string, file: File | undefined, upload: (f: File) => Promise<void>) => {
    if (!file) return
    if (file.type && !ALLOWED_TYPES.has(file.type)) {
      setError(S.avatarBadType)
      return
    }
    if (file.size > AVATAR_MAX_BYTES) {
      setError(S.avatarTooBig)
      return
    }
    void runAction(key, () => upload(file))
  }

  const selfAvatar = me ? avatars[avatarKey(me.kind, me.id)] ?? null : null

  return (
    <div
      data-testid="avatar-settings-panel"
      role="dialog"
      aria-label={S.avatarSettings}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
    >
      <div className="w-full max-w-lg max-h-[85vh] flex flex-col rounded-xl border border-neutral-800 bg-neutral-950 text-neutral-100 shadow-2xl">
        <div className="flex items-center justify-between border-b border-neutral-800 px-4 py-3">
          <h2 className="text-sm font-semibold">{S.avatarSettings}</h2>
          <button
            type="button"
            onClick={onClose}
            aria-label={S.closePanel}
            data-testid="avatar-settings-close"
            className="rounded p-1 text-neutral-400 hover:bg-neutral-800 hover:text-white"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="overflow-y-auto p-4 space-y-5">
          {error && (
            <div role="alert" data-testid="avatar-settings-error" className="rounded-md border border-rose-800 bg-rose-950/60 px-3 py-2 text-xs text-rose-200">
              {error}
            </div>
          )}

          <section data-testid="avatar-self-section" className="space-y-3">
            <h3 className="text-xs font-semibold uppercase tracking-wide text-neutral-400">{S.avatarSelfSection}</h3>
            <div className="flex flex-wrap items-center gap-3 rounded-lg border border-neutral-800 bg-neutral-900/60 p-3">
              <ActorAvatar id={me?.id ?? "me"} kind={me?.kind ?? "human"} avatar={selfAvatar} size="md" />
              <div className="min-w-0 flex-1 space-y-2">
                <div className="flex flex-wrap items-center gap-2">
                  <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-neutral-700 bg-neutral-800 px-2.5 py-1 text-xs text-neutral-100 hover:bg-neutral-700">
                    <Upload className="w-3.5 h-3.5" />
                    <span>{S.avatarUpload}</span>
                    <input
                      type="file"
                      accept="image/png,image/jpeg,image/webp,image/gif"
                      data-testid="avatar-self-upload"
                      disabled={busyKey === "self"}
                      className="sr-only"
                      onChange={(e) => {
                        const f = e.target.files?.[0]
                        e.target.value = ""
                        handleFile("self", f, onUploadSelf)
                      }}
                    />
                  </label>
                  <button
                    type="button"
                    data-testid="avatar-self-reset"
                    disabled={busyKey === "self"}
                    onClick={() => void runAction("self", onResetSelf)}
                    className="inline-flex items-center gap-1 rounded-md border border-neutral-700 bg-neutral-900 px-2.5 py-1 text-xs text-neutral-300 hover:bg-neutral-800 hover:text-white disabled:opacity-50"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                    <span>{S.avatarReset}</span>
                  </button>
                </div>
                <div className="flex flex-wrap items-center gap-1" aria-label={S.avatarPresets}>
                  {AVATAR_EMOJI_PRESETS.map((emoji) => (
                    <button
                      key={emoji}
                      type="button"
                      data-emoji={emoji}
                      disabled={busyKey === "self"}
                      onClick={() => void runAction("self", () => onEmojiSelf(emoji))}
                      className="rounded border border-neutral-800 bg-neutral-950 px-1.5 py-0.5 text-sm hover:border-neutral-600 hover:bg-neutral-800 disabled:opacity-50"
                    >
                      {emoji}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          </section>

          <section data-testid="avatar-agents-section" className="space-y-2.5">
            <h3 className="text-xs font-semibold uppercase tracking-wide text-neutral-400">{S.avatarAgentsSection}</h3>
            <div className="space-y-2">
              {roles.map((role) => {
                const av = avatars[avatarKey("agent", role.id)] ?? null
                const rowBusy = busyKey === `agent:${role.id}`
                return (
                  <div
                    key={role.id}
                    data-testid={`avatar-agent-row-${role.id}`}
                    className="flex flex-wrap items-center gap-3 rounded-lg border border-neutral-800 bg-neutral-900/60 p-3"
                  >
                    <ActorAvatar id={role.id} kind="agent" avatar={av} size="md" />
                    <div className="min-w-0 flex-1 space-y-1.5">
                      <div className="flex items-center gap-2">
                        <span className="text-xs font-medium text-neutral-100">{role.label}</span>
                        <span className="text-[0.8125rem] text-neutral-500">@{role.id}</span>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <label className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-neutral-700 bg-neutral-800 px-2 py-0.5 text-xs text-neutral-100 hover:bg-neutral-700">
                          <Upload className="w-3 h-3" />
                          <span>{S.avatarUpload}</span>
                          <input
                            type="file"
                            accept="image/png,image/jpeg,image/webp,image/gif"
                            data-testid={`avatar-agent-upload-${role.id}`}
                            disabled={rowBusy}
                            className="sr-only"
                            onChange={(e) => {
                              const f = e.target.files?.[0]
                              e.target.value = ""
                              handleFile(`agent:${role.id}`, f, (file) => onUploadAgent(role.id, file))
                            }}
                          />
                        </label>
                        <button
                          type="button"
                          data-testid={`avatar-agent-reset-${role.id}`}
                          disabled={rowBusy}
                          onClick={() => void runAction(`agent:${role.id}`, () => onResetAgent(role.id))}
                          className="inline-flex items-center gap-1 rounded-md border border-neutral-700 bg-neutral-900 px-2 py-0.5 text-xs text-neutral-300 hover:bg-neutral-800 hover:text-white disabled:opacity-50"
                        >
                          <RotateCcw className="w-3 h-3" />
                          <span>{S.avatarReset}</span>
                        </button>
                      </div>
                      <div className="flex flex-wrap items-center gap-1">
                        {AVATAR_EMOJI_PRESETS.map((emoji) => (
                          <button
                            key={emoji}
                            type="button"
                            data-emoji={emoji}
                            disabled={rowBusy}
                            onClick={() => void runAction(`agent:${role.id}`, () => onEmojiAgent(role.id, emoji))}
                            className="rounded border border-neutral-800 bg-neutral-950 px-1.5 py-0.5 text-sm hover:border-neutral-600 hover:bg-neutral-800 disabled:opacity-50"
                          >
                            {emoji}
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>
                )
              })}
            </div>
          </section>
        </div>
      </div>
    </div>
  )
}
