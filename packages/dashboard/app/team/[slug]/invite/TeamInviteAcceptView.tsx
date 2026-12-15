"use client"

import React, { useCallback, useEffect, useState } from "react"
import type { Locale } from "../../../i18n"

export interface TeamInvitePreview {
  team_name?: string
  slug?: string
  role?: string | null
  valid: boolean
  reason?: string | null
}

export interface TeamInviteAcceptViewProps {
  slug: string
  token: string
  locale?: Locale
  fetchFn?: typeof fetch
  loginBaseUrl?: string
  onAccepted?: (targetUrl: string) => void
  initialPreview?: TeamInvitePreview | null
}

const SAFE_RELATIVE_PATH_RE = /^\/(?![/\\])[^\r\n\t]*$/

function isSafeLoginBaseUrl(base: string): boolean {
  if (SAFE_RELATIVE_PATH_RE.test(base)) return true
  try {
    const parsed = new URL(base)
    return parsed.protocol === "http:" || parsed.protocol === "https:"
  } catch {
    return false
  }
}

export function buildSafeLoginRedirectUrl(loginBaseUrl: string | undefined, nextPath: string): string | null {
  const base = typeof loginBaseUrl === "string" ? loginBaseUrl.trim() : ""
  if (!base || !isSafeLoginBaseUrl(base)) return null
  if (!SAFE_RELATIVE_PATH_RE.test(nextPath)) return null
  try {
    if (new URL(nextPath, "https://local.invalid").origin !== "https://local.invalid") return null
  } catch {
    return null
  }
  const sep = base.includes("?") ? "&" : "?"
  return `${base}${sep}next=${encodeURIComponent(nextPath)}`
}

export function TeamInviteAcceptView({
  slug,
  token,
  locale = "ko",
  fetchFn = fetch,
  loginBaseUrl = process.env.NEXT_PUBLIC_LOGIN_URL,
  onAccepted,
  initialPreview = null,
}: TeamInviteAcceptViewProps) {
  const isEn = locale === "en"
  const [preview, setPreview] = useState<TeamInvitePreview | null>(initialPreview)
  const [loadingPreview, setLoadingPreview] = useState<boolean>(!initialPreview && Boolean(slug && token))
  const [accepting, setAccepting] = useState(false)
  const [statusState, setStatusState] = useState<
    | { kind: "idle" }
    | { kind: "auth_required" }
    | { kind: "invalid_token"; message: string }
    | { kind: "expired"; message: string }
    | { kind: "error"; message: string }
    | { kind: "accepted"; targetUrl: string; alreadyMember?: boolean }
  >({ kind: "idle" })

  useEffect(() => {
    if (initialPreview || !slug || !token) {
      setLoadingPreview(false)
      return
    }
    let cancelled = false
    setLoadingPreview(true)
    fetchFn(`/api/portal/teams/${encodeURIComponent(slug)}/invites/preview`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ invite_token: token }),
    })
      .then(async (res) => {
        if (!res.ok) {
          if (!cancelled) setPreview({ valid: false, reason: "service_unavailable" })
          return
        }
        const data = (await res.json().catch(() => null)) as TeamInvitePreview | null
        if (cancelled) return
        if (data && typeof data === "object" && typeof data.valid === "boolean") {
          setPreview(data)
        } else {
          setPreview({ valid: false, reason: "invalid_token" })
        }
      })
      .catch(() => {
        if (!cancelled) setPreview({ valid: false, reason: "network_error" })
      })
      .finally(() => {
        if (!cancelled) setLoadingPreview(false)
      })
    return () => {
      cancelled = true
    }
  }, [slug, token, fetchFn, initialPreview])

  const handleAccept = useCallback(async () => {
    if (!slug || !token) return
    setAccepting(true)
    setStatusState({ kind: "idle" })
    try {
      const res = await fetchFn(`/api/portal/teams/${encodeURIComponent(slug)}/invites/accept`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ invite_token: token }),
      })
      const data = (await res.json().catch(() => null)) as
        | { error?: string; code?: string; already_member?: boolean }
        | null

      if (res.ok) {
        const targetUrl = `/team/${encodeURIComponent(slug)}`
        setStatusState({ kind: "accepted", targetUrl, alreadyMember: Boolean(data?.already_member) })
        if (onAccepted) {
          onAccepted(targetUrl)
        } else if (typeof window !== "undefined") {
          window.location.assign(targetUrl)
        }
        return
      }

      if (res.status === 401) {
        if (data?.code === "invalid_invite_token" || data?.error === "Invalid invite token") {
          setStatusState({
            kind: "invalid_token",
            message: isEn ? "This invite link is invalid." : "유효하지 않은 초대 링크입니다.",
          })
        } else {
          setStatusState({ kind: "auth_required" })
        }
        return
      }

      if (res.status === 410) {
        setStatusState({
          kind: "expired",
          message: isEn
            ? "This invite link has expired or has already been used."
            : "이미 사용되었거나 만료된 초대 링크입니다.",
        })
        return
      }

      if (res.status === 400 || res.status === 404) {
        setStatusState({
          kind: "invalid_token",
          message: isEn
            ? "Team or invite link could not be found."
            : "팀 또는 초대 링크를 찾을 수 없습니다.",
        })
        return
      }

      setStatusState({
        kind: "error",
        message: data?.error || (isEn ? "Failed to accept invite." : "초대 수락에 실패했습니다."),
      })
    } catch {
      setStatusState({
        kind: "error",
        message: isEn ? "Network error while accepting invite." : "초대 수락 중 네트워크 오류가 발생했습니다.",
      })
    } finally {
      setAccepting(false)
    }
  }, [slug, token, fetchFn, isEn, onAccepted])

  const nextPath = `/team/${encodeURIComponent(slug)}/invite?token=${encodeURIComponent(token)}`
  const loginRedirectUrl = buildSafeLoginRedirectUrl(loginBaseUrl, nextPath)

  const missingToken = !slug || !token
  const previewTransientError = preview && !preview.valid && (preview.reason === "service_unavailable" || preview.reason === "network_error")
  const previewExpired = preview && !preview.valid && (preview.reason === "expired" || preview.reason === "already_used")
  const previewInvalid = preview && !preview.valid && !previewExpired && !previewTransientError

  return (
    <main
      data-testid="team-invite-accept-view"
      className="mx-auto my-12 max-w-[480px] rounded-xl border border-neutral-800 bg-neutral-900 p-7 text-neutral-100 shadow-sm"
      data-dark-surface="#171717"
    >
      <h1 className="mt-0 mb-2 text-xl font-bold">
        {isEn ? "Team Invitation" : "팀 초대 수락"}
      </h1>
      <p className="mt-0 mb-4 text-sm text-neutral-400">
        {preview?.team_name
          ? isEn
            ? `You have been invited to join ${preview.team_name} (/team/${slug}).`
            : `${preview.team_name} (/team/${slug}) 팀에 초대되었습니다.`
          : isEn
            ? `Workspace: /team/${slug || "-"}`
            : `워크스페이스: /team/${slug || "-"}`}
      </p>

      {preview?.role && (
        <div
          data-testid="team-invite-role"
          className="mb-4 inline-block rounded-full border border-indigo-800 bg-indigo-950/60 px-2.5 py-0.5 text-xs font-semibold text-indigo-200"
        >
          {isEn ? `Role: ${preview.role}` : `부여 역할: ${preview.role}`}
        </div>
      )}

      {missingToken && (
        <div
          role="alert"
          data-testid="team-invite-missing-token"
          className="rounded-lg border border-red-800 bg-red-950/60 p-3 text-[13px] text-red-200"
        >
          {isEn ? "Invite token is missing from the URL." : "초대 토큰이 누락된 링크입니다. 팀 관리자에게 새 초대 링크를 요청해 주세요."}
        </div>
      )}

      {!missingToken && loadingPreview && (
        <div data-testid="team-invite-loading" className="text-[13px] text-neutral-400">
          {isEn ? "Checking invitation..." : "초대 정보를 확인하는 중입니다..."}
        </div>
      )}

      {!missingToken && !loadingPreview && previewExpired && (
        <div
          role="alert"
          data-testid="team-invite-expired"
          className="rounded-lg border border-amber-800 bg-amber-950/60 p-3 text-[13px] text-amber-200"
        >
          {isEn
            ? "This invite link has expired or has already been used."
            : "이미 사용되었거나 만료된 초대 링크입니다."}
        </div>
      )}

      {!missingToken && !loadingPreview && previewTransientError && (
        <div
          role="alert"
          data-testid="team-invite-transient-error"
          className="rounded-lg border border-amber-800 bg-amber-950/60 p-3 text-[13px] text-amber-200"
        >
          {isEn
            ? "Could not verify invitation right now. You can still try accepting below."
            : "일시적으로 초대 정보를 확인하지 못했습니다. 아래 버튼으로 다시 시도해 주세요."}
        </div>
      )}

      {!missingToken && !loadingPreview && previewInvalid && (
        <div
          role="alert"
          data-testid="team-invite-invalid"
          className="rounded-lg border border-red-800 bg-red-950/60 p-3 text-[13px] text-red-200"
        >
          {isEn ? "Invalid invite link." : "유효하지 않은 초대 링크입니다."}
        </div>
      )}

      {statusState.kind === "auth_required" && (
        <div
          role="alert"
          data-testid="team-invite-auth-required"
          className="my-3 rounded-lg border border-blue-800 bg-blue-950/60 p-3 text-[13px] text-blue-200"
        >
          <p className="m-0 mb-2">
            {isEn
              ? "Please sign in first, then click retry to accept this invitation."
              : "먼저 로그인한 뒤 아래 버튼으로 다시 시도해 주세요."}
          </p>
          <div className="flex flex-wrap gap-2">
            {loginRedirectUrl && (
              <a
                href={loginRedirectUrl}
                data-testid="team-invite-login-link"
                className="rounded-md bg-blue-600 px-3 py-1.5 font-semibold text-neutral-100 no-underline hover:bg-blue-500"
              >
                {isEn ? "Sign in" : "로그인하기"}
              </a>
            )}
            <button
              type="button"
              data-testid="team-invite-retry-btn"
              onClick={handleAccept}
              disabled={accepting}
              className="cursor-pointer rounded-md border border-neutral-700 bg-neutral-800 px-3 py-1.5 font-semibold text-neutral-100 hover:bg-neutral-700"
            >
              {isEn ? "Retry" : "다시 시도"}
            </button>
          </div>
        </div>
      )}

      {(statusState.kind === "invalid_token" || statusState.kind === "expired" || statusState.kind === "error") && (
        <div
          role="alert"
          data-testid="team-invite-error"
          className="my-3 rounded-lg border border-red-800 bg-red-950/60 p-3 text-[13px] text-red-200"
        >
          {statusState.message}
        </div>
      )}

      {statusState.kind === "accepted" && (
        <div
          data-testid="team-invite-accepted"
          className="mt-3 rounded-lg border border-emerald-800 bg-emerald-950/60 p-3 text-[13px] text-emerald-200"
        >
          {statusState.alreadyMember
            ? isEn
              ? "You are already a member of this team. Redirecting to workspace..."
              : "이미 이 팀의 멤버입니다. 워크스페이스로 이동합니다..."
            : isEn
              ? "Joined team! Redirecting to workspace..."
              : "팀 합류가 완료되었습니다! 워크스페이스로 이동합니다..."}{" "}
          <a href={statusState.targetUrl} className="font-semibold text-emerald-300 underline">
            {statusState.targetUrl}
          </a>
        </div>
      )}

      {!missingToken &&
        !loadingPreview &&
        !previewExpired &&
        !previewInvalid &&
        statusState.kind !== "accepted" &&
        statusState.kind !== "expired" &&
        statusState.kind !== "invalid_token" &&
        statusState.kind !== "auth_required" && (
        <button
          type="button"
          data-testid="team-invite-accept-btn"
          disabled={accepting}
          onClick={handleAccept}
          className="mt-3 w-full rounded-lg border-0 bg-blue-600 px-4 py-2.5 text-sm font-semibold text-neutral-100 hover:bg-blue-500 disabled:opacity-60"
          style={{
            cursor: accepting ? "wait" : "pointer",
          }}
        >
          {accepting ? (isEn ? "Accepting..." : "수락 중...") : isEn ? "Accept Invitation" : "초대 수락"}
        </button>
      )}
    </main>
  )
}
