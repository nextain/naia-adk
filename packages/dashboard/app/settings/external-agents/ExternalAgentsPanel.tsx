"use client"

import React, { useCallback, useEffect, useMemo, useState } from "react"

export type ExternalAgentPreset = "muse" | "dots" | "buzz" | "claude-duet" | "custom"
export type ExternalAgentTransport = "https" | "tailnet"
export type ExternalInviteStatus =
  | "open"
  | "pending"
  | "approved"
  | "redeemed"
  | "rejected"
  | "expired"
  | "expired_token"
  | "revoked"

export interface ExternalInviteItem {
  id: string
  status: ExternalInviteStatus
  preset: ExternalAgentPreset
  roleId: string
  label: string
  aliases: string[]
  allowedChannels: string[]
  rateLimitPerMin: number
  transport: ExternalAgentTransport
  createdBy: string
  createdAt: number
  expiresAt: number
  claimedAt: number | null
  claimedName: string | null
  claimClientVersion: string | null
  claimIp: string | null
  claimUserAgent: string | null
  claimReferer: string | null
  approvedBy: string | null
  approvedAt: number | null
  rejectedBy: string | null
  rejectedAt: number | null
  rejectReason: string | null
  tokenExpiresAt: number | null
  redeemedAt: number | null
}

export interface ExternalAgentItem {
  roleId: string
  label: string
  aliases: string[]
  preset: ExternalAgentPreset
  allowedChannels: string[]
  minCreatedAt: number
  rateLimitPerMin: number
  transport: ExternalAgentTransport
  tokenHashPrefix: string
  approvedBy: string
  approvedAt: number
  lastClaimIp: string | null
}

interface MessengerChannelItem {
  id: string
  name: string
  kind?: string
}

interface MessengerRoleItem {
  id: string
  label: string
  aliases?: string[]
  external?: boolean
}

const PRESETS: { id: ExternalAgentPreset; title: string; defaultLabel: string; defaultSlug: string }[] = [
  { id: "muse", title: "Muse (Meta)", defaultLabel: "뮤즈", defaultSlug: "muse" },
  { id: "dots", title: "Dots (OpenAI)", defaultLabel: "도츠", defaultSlug: "dots" },
  { id: "buzz", title: "Buzz (Naver)", defaultLabel: "버즈", defaultSlug: "buzz" },
  { id: "claude-duet", title: "Claude Duet (Anthropic)", defaultLabel: "클로드 듀엣", defaultSlug: "claude-duet" },
  { id: "custom", title: "Custom", defaultLabel: "외부 에이전트", defaultSlug: "agent" },
]

const TTL_OPTIONS = [
  { seconds: 300, label: "5분" },
  { seconds: 600, label: "10분" },
  { seconds: 900, label: "15분" },
] as const

const ROLE_ID_RE = /^[a-z][a-z0-9_-]{0,63}$/

export function suggestRoleId(preset: ExternalAgentPreset, label: string): string {
  const asciiSlug = label
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
  if (asciiSlug && /^[a-z]/.test(asciiSlug)) {
    return asciiSlug.endsWith("-ext") ? asciiSlug : `${asciiSlug}-ext`
  }
  const meta = PRESETS.find((p) => p.id === preset)
  const fallback = meta?.defaultSlug ?? "agent"
  return `${fallback}-ext`
}

function formatCountdown(targetMs: number, nowMs: number): string {
  const remainSec = Math.max(0, Math.ceil((targetMs - nowMs) / 1000))
  const mm = String(Math.floor(remainSec / 60)).padStart(2, "0")
  const ss = String(remainSec % 60).padStart(2, "0")
  return `${mm}:${ss}`
}

function formatTimestamp(ms: number | null): string {
  if (!ms) return "-"
  try {
    return new Date(ms).toLocaleString("ko-KR", {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    })
  } catch {
    return String(ms)
  }
}

function presetTitle(preset: ExternalAgentPreset): string {
  return PRESETS.find((p) => p.id === preset)?.title ?? preset
}

export interface ActiveSecretBox {
  inviteId: string
  pairUrl: string
  copyPrompt: string
  expiresAt: number
}

export function shouldClearActiveSecretBox(
  activeSecretBox: ActiveSecretBox | null,
  invites: readonly ExternalInviteItem[],
  nowMs: number,
): boolean {
  if (!activeSecretBox) return false
  const match = invites.find((i) => i.id === activeSecretBox.inviteId)
  return Boolean((match && match.status !== "open") || nowMs >= activeSecretBox.expiresAt)
}

export interface ExternalAgentsPanelProps {
  initialInvites?: ExternalInviteItem[]
  initialAgents?: ExternalAgentItem[]
  initialError?: string | null
  initialActiveSecretBox?: ActiveSecretBox | null
}

export async function fetchExternalAgentsSnapshot(fetchImpl: typeof fetch = fetch): Promise<{
  invites?: ExternalInviteItem[]
  agents?: ExternalAgentItem[]
  channels?: MessengerChannelItem[]
  roles?: MessengerRoleItem[]
  error: string | null
}> {
  const [invRes, agRes, chRes, roleRes] = await Promise.all([
    fetchImpl("/api/portal/messenger/ext-invites", { cache: "no-store" }),
    fetchImpl("/api/portal/messenger/ext-agents", { cache: "no-store" }),
    fetchImpl("/api/portal/messenger/channels", { cache: "no-store" }),
    fetchImpl("/api/portal/messenger/roles", { cache: "no-store" }),
  ])
  const loadErrors: string[] = []
  let invites: ExternalInviteItem[] | undefined
  let agents: ExternalAgentItem[] | undefined
  let channels: MessengerChannelItem[] | undefined
  let roles: MessengerRoleItem[] | undefined

  if (invRes.ok) {
    const data = await invRes.json()
    invites = Array.isArray(data.invites) ? data.invites : []
  } else {
    const data = await invRes.json().catch(() => ({}))
    loadErrors.push(data?.error ?? `페어링 목록을 불러오지 못했습니다 (${invRes.status})`)
  }
  if (agRes.ok) {
    const data = await agRes.json()
    agents = Array.isArray(data.agents) ? data.agents : []
  } else {
    const data = await agRes.json().catch(() => ({}))
    loadErrors.push(data?.error ?? `외부 에이전트 목록을 불러오지 못했습니다 (${agRes.status})`)
  }
  if (chRes.ok) {
    const data = await chRes.json()
    const rawList: MessengerChannelItem[] = Array.isArray(data)
      ? data
      : Array.isArray(data?.channels)
        ? data.channels
        : []
    channels = rawList.filter((c) => !c.kind || c.kind === "channel")
  }
  if (roleRes.ok) {
    const data = await roleRes.json()
    roles = Array.isArray(data.roles) ? data.roles : []
  }
  return {
    invites,
    agents,
    channels,
    roles,
    error: loadErrors.length > 0 ? loadErrors[0] : null,
  }
}

export function ExternalAgentsPanel(props: ExternalAgentsPanelProps = {}) {
  const [invites, setInvites] = useState<ExternalInviteItem[]>(props.initialInvites ?? [])
  const [agents, setAgents] = useState<ExternalAgentItem[]>(props.initialAgents ?? [])
  const [channels, setChannels] = useState<MessengerChannelItem[]>([])
  const [roles, setRoles] = useState<MessengerRoleItem[]>([])
  const [loading, setLoading] = useState(
    props.initialInvites === undefined && props.initialAgents === undefined,
  )
  const [error, setError] = useState<string | null>(props.initialError ?? null)
  const [notice, setNotice] = useState<string | null>(null)

  // Form state
  const [preset, setPreset] = useState<ExternalAgentPreset>("muse")
  const [label, setLabel] = useState("뮤즈")
  const [roleId, setRoleId] = useState("muse-ext")
  const [roleIdTouched, setRoleIdTouched] = useState(false)
  const [aliasesInput, setAliasesInput] = useState("")
  const [selectedChannels, setSelectedChannels] = useState<string[]>([])
  const [rateLimitPerMin, setRateLimitPerMin] = useState(60)
  const [ttlSeconds, setTtlSeconds] = useState<number>(300)
  const [transport, setTransport] = useState<ExternalAgentTransport>("https")
  const [submitting, setSubmitting] = useState(false)

  // Ephemeral copy-paste pairing URL kept ONLY in local tab state while invite is open
  const [activeSecretBox, setActiveSecretBox] = useState<ActiveSecretBox | null>(
    props.initialActiveSecretBox ?? null,
  )
  const [copiedKey, setCopiedKey] = useState<"prompt" | "url" | null>(null)
  const [busyActionId, setBusyActionId] = useState<string | null>(null)
  const [revokeConfirmRole, setRevokeConfirmRole] = useState<string | null>(null)
  const [nowMs, setNowMs] = useState(() => Date.now())

  const refreshAll = useCallback(async () => {
    try {
      const snap = await fetchExternalAgentsSnapshot()
      if (snap.invites !== undefined) setInvites(snap.invites)
      if (snap.agents !== undefined) setAgents(snap.agents)
      if (snap.channels !== undefined) setChannels(snap.channels)
      if (snap.roles !== undefined) setRoles(snap.roles)
      if (snap.error) setError(snap.error)
    } catch (err: any) {
      setError(err?.message ?? "외부 에이전트 목록을 불러오지 못했습니다.")
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void refreshAll()
  }, [refreshAll])

  // Clear local secret copy box only when its invite leaves "open" state or expires
  useEffect(() => {
    if (shouldClearActiveSecretBox(activeSecretBox, invites, nowMs)) {
      setActiveSecretBox(null)
    }
  }, [invites, activeSecretBox, nowMs])

  const openInvites = useMemo(() => invites.filter((i) => i.status === "open"), [invites])
  const otherOpenInvites = useMemo(
    () => openInvites.filter((i) => i.id !== activeSecretBox?.inviteId),
    [openInvites, activeSecretBox],
  )
  const pendingInvites = useMemo(() => invites.filter((i) => i.status === "pending"), [invites])
  const approvedWaitingInvites = useMemo(() => invites.filter((i) => i.status === "approved"), [invites])
  const hasLiveActivity = openInvites.length > 0 || pendingInvites.length > 0 || approvedWaitingInvites.length > 0

  // 1s clock for countdown timers while any live invite exists
  useEffect(() => {
    if (!hasLiveActivity) return
    const timer = setInterval(() => setNowMs(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [hasLiveActivity])

  // Persistent SSE subscription for real-time updates (does not reconnect on state transitions)
  useEffect(() => {
    let es: EventSource | null = null
    if (typeof EventSource !== "undefined") {
      try {
        es = new EventSource("/api/portal/messenger/stream")
        const onUpdate = () => {
          void refreshAll()
        }
        es.addEventListener("ext_invite_updated", onUpdate)
        es.addEventListener("roles_updated", onUpdate)
        es.addEventListener("ext_agent_revoked", onUpdate)
      } catch {
        es = null
      }
    }
    return () => {
      if (es) es.close()
    }
  }, [refreshAll])

  // 3s fallback polling while open/pending/approved invites exist
  useEffect(() => {
    if (!hasLiveActivity) return
    const poll = setInterval(() => {
      void refreshAll()
    }, 3000)
    return () => clearInterval(poll)
  }, [hasLiveActivity, refreshAll])

  const handlePresetChange = (nextPreset: ExternalAgentPreset) => {
    setPreset(nextPreset)
    const meta = PRESETS.find((p) => p.id === nextPreset)
    if (meta) {
      setLabel(meta.defaultLabel)
      if (!roleIdTouched) {
        setRoleId(`${meta.defaultSlug}-ext`)
      }
    }
  }

  const handleLabelChange = (nextLabel: string) => {
    setLabel(nextLabel)
    if (!roleIdTouched) {
      setRoleId(suggestRoleId(preset, nextLabel))
    }
  }

  const toggleChannel = (channelId: string) => {
    setSelectedChannels((prev) =>
      prev.includes(channelId) ? prev.filter((id) => id !== channelId) : [...prev, channelId],
    )
  }

  const roleIdCollision = useMemo(() => {
    const trimmed = roleId.trim().toLowerCase()
    if (!trimmed) return null
    if (!ROLE_ID_RE.test(trimmed)) return "소문자 영문으로 시작하며 a-z, 0-9, _, - 만 사용할 수 있습니다."
    if (roles.some((r) => r.id.toLowerCase() === trimmed)) {
      return `역할 ID "${trimmed}"가 이미 사용 중입니다.`
    }
    return null
  }, [roleId, roles])

  const handleOpenPairing = async (e: React.FormEvent) => {
    e.preventDefault()
    setError(null)
    setNotice(null)
    if (roleIdCollision) {
      setError(roleIdCollision)
      return
    }
    if (selectedChannels.length === 0) {
      setError("허용할 채널을 최소 1개 이상 선택하세요.")
      return
    }
    const aliases = aliasesInput
      .split(/[,\s]+/)
      .map((s) => s.trim())
      .filter(Boolean)

    setSubmitting(true)
    try {
      const res = await fetch("/api/portal/messenger/ext-invites", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          preset,
          label: label.trim(),
          roleId: roleId.trim(),
          aliases,
          allowedChannels: selectedChannels,
          rateLimitPerMin: Number(rateLimitPerMin) || 60,
          ttlSeconds,
          transport,
        }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        setError(data?.error ?? `페어링 창 열기 실패 (${res.status})`)
        return
      }
      if (data.invite) {
        setInvites((prev) => [data.invite, ...prev.filter((i) => i.id !== data.invite.id)])
      }
      setActiveSecretBox({
        inviteId: data.invite.id,
        pairUrl: data.pairUrl,
        copyPrompt: data.copyPrompt ?? `이거 읽고 연결해줘: ${data.pairUrl}`,
        expiresAt: data.invite.expiresAt,
      })
      setNotice("WPS 페어링 창이 열렸습니다. 아래 문구를 외부 에이전트에 붙여넣어 주세요.")
      await refreshAll()
    } catch (err: any) {
      setError(err?.message ?? "페어링 요청 중 오류가 발생했습니다.")
    } finally {
      setSubmitting(false)
    }
  }

  const handleCopy = async (text: string, key: "prompt" | "url") => {
    try {
      await navigator.clipboard.writeText(text)
      setCopiedKey(key)
      setTimeout(() => setCopiedKey(null), 2000)
    } catch {
      setError("클립보드 복사에 실패했습니다.")
    }
  }

  const handleCancelInvite = async (inviteId: string) => {
    setBusyActionId(inviteId)
    setError(null)
    try {
      const res = await fetch(`/api/portal/messenger/ext-invites/${encodeURIComponent(inviteId)}`, {
        method: "DELETE",
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        setError(data?.error ?? "페어링 창 취소 실패")
      } else {
        if (activeSecretBox?.inviteId === inviteId) setActiveSecretBox(null)
        setNotice("페어링 창을 취소했습니다.")
        await refreshAll()
      }
    } finally {
      setBusyActionId(null)
    }
  }

  const handleApprove = async (inviteId: string) => {
    setBusyActionId(inviteId)
    setError(null)
    try {
      const res = await fetch(`/api/portal/messenger/ext-invites/${encodeURIComponent(inviteId)}/approve`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        setError(data?.error ?? "승인 처리에 실패했습니다.")
      } else {
        setNotice(`@${data.role?.roleId ?? ""} 승인 완료 — 에이전트가 120초 이내에 1회성 토큰을 수령합니다.`)
        await refreshAll()
      }
    } finally {
      setBusyActionId(null)
    }
  }

  const handleReject = async (inviteId: string) => {
    setBusyActionId(inviteId)
    setError(null)
    try {
      const res = await fetch(`/api/portal/messenger/ext-invites/${encodeURIComponent(inviteId)}/reject`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reason: "관리자 거절" }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        setError(data?.error ?? "거절 처리에 실패했습니다.")
      } else {
        setNotice("연결 요청을 거절했습니다.")
        await refreshAll()
      }
    } finally {
      setBusyActionId(null)
    }
  }

  const handleRevokeAgent = async (targetRoleId: string) => {
    setBusyActionId(targetRoleId)
    setError(null)
    try {
      const res = await fetch(`/api/portal/messenger/ext-agents/${encodeURIComponent(targetRoleId)}`, {
        method: "DELETE",
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        setError(data?.error ?? "토큰 폐기에 실패했습니다.")
      } else {
        setRevokeConfirmRole(null)
        setNotice(`@${targetRoleId} 토큰 및 동적 역할이 즉시 폐기되었습니다.`)
        await refreshAll()
      }
    } finally {
      setBusyActionId(null)
    }
  }

  return (
    <div className="max-w-4xl mx-auto p-6 space-y-8 text-neutral-100">
      <div className="flex items-center justify-between gap-4 border-b border-neutral-800 pb-4">
        <div>
          <div className="text-xs text-neutral-400 mb-1">
            <a href="/settings" className="hover:text-neutral-200 underline">
              설정
            </a>{" "}
            / 외부 에이전트
          </div>
          <h1 className="text-2xl font-semibold">외부 에이전트 관리 (WPS 2단계 페어링)</h1>
          <p className="text-sm text-neutral-400 mt-1">
            서버 재시작 없이 외부 AI 에이전트를 채널 범위 제한 토큰으로 연결하고, 실시간으로 승인·폐기합니다.
          </p>
        </div>
      </div>

      {error && (
        <div
          role="alert"
          className="p-3 rounded-lg border border-red-800 bg-red-950/50 text-red-200 text-sm"
        >
          {error}
        </div>
      )}
      {notice && (
        <div className="p-3 rounded-lg border border-emerald-800 bg-emerald-950/40 text-emerald-200 text-sm">
          {notice}
        </div>
      )}

      {/* Pending Claims Section (Top priority, Amber border) */}
      {pendingInvites.length > 0 && (
        <section className="space-y-3" aria-labelledby="pending-claims-heading">
          <h2 id="pending-claims-heading" className="text-lg font-semibold text-amber-300">
            승인 대기 중인 연결 요청 ({pendingInvites.length})
          </h2>
          <div className="space-y-3">
            {pendingInvites.map((inv) => (
              <div
                key={inv.id}
                data-testid={`pending-claim-${inv.id}`}
                className="p-4 rounded-lg border border-amber-600/70 bg-amber-950/20 space-y-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="px-2 py-0.5 text-xs rounded bg-amber-900/60 text-amber-200 font-medium">
                      {presetTitle(inv.preset)}
                    </span>
                    <span className="font-semibold text-neutral-100">{inv.label}</span>
                    <span className="font-mono text-xs text-neutral-400">@{inv.roleId}</span>
                  </div>
                  <span className="text-xs text-neutral-400">요청 시각: {formatTimestamp(inv.claimedAt)}</span>
                </div>

                <div className="p-3 rounded bg-neutral-900/80 border border-neutral-800 text-xs space-y-1">
                  <div className="text-amber-300 font-medium mb-1">
                    참고 정보 (비검증·스푸핑 가능 — 관리자 직접 확인 필요)
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-1 text-neutral-300">
                    <div>
                      <span className="text-neutral-500">요청 이름:</span> {inv.claimedName ?? "(미입력)"}
                    </div>
                    <div>
                      <span className="text-neutral-500">IP:</span>{" "}
                      <span className="font-mono">{inv.claimIp ?? "-"}</span>
                    </div>
                    <div className="sm:col-span-2 truncate">
                      <span className="text-neutral-500">User-Agent:</span>{" "}
                      <span className="font-mono">{inv.claimUserAgent ?? "-"}</span>
                    </div>
                    <div className="sm:col-span-2 truncate">
                      <span className="text-neutral-500">Referer:</span>{" "}
                      <span className="font-mono">{inv.claimReferer ?? "-"}</span>
                    </div>
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap gap-1.5 text-xs">
                    {inv.allowedChannels.map((ch) => (
                      <span key={ch} className="px-2 py-0.5 rounded bg-neutral-800 text-neutral-300">
                        #{ch}
                      </span>
                    ))}
                    <span className="px-2 py-0.5 rounded bg-neutral-800 text-neutral-400">
                      {inv.rateLimitPerMin}/분
                    </span>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={busyActionId === inv.id}
                      onClick={() => handleReject(inv.id)}
                      className="px-3 py-1.5 rounded-md text-sm font-medium bg-neutral-800 text-neutral-200 hover:bg-red-900/60 hover:text-red-100 disabled:opacity-50"
                    >
                      거절
                    </button>
                    <button
                      type="button"
                      disabled={busyActionId === inv.id}
                      onClick={() => handleApprove(inv.id)}
                      className="px-3 py-1.5 rounded-md text-sm font-medium bg-emerald-600 text-white hover:bg-emerald-500 disabled:opacity-50"
                    >
                      승인
                    </button>
                  </div>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Active Open Pairing Window Banner */}
      {activeSecretBox && (
        <section
          data-testid="active-pairing-banner"
          className="p-4 rounded-lg border border-sky-700 bg-sky-950/30 space-y-3"
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="inline-block w-2 h-2 rounded-full bg-sky-400 animate-pulse" />
              <h2 className="font-semibold text-sky-200">WPS 페어링 창 열림</h2>
            </div>
            <span className="font-mono text-sm px-2 py-0.5 rounded bg-sky-900/60 text-sky-200">
              남은 시간 {formatCountdown(activeSecretBox.expiresAt, nowMs)}
            </span>
          </div>
          <p className="text-xs text-neutral-300">
            아래 한 줄을 외부 에이전트 채팅창에 그대로 붙여넣으세요. 에이전트가 요청을 보내면 위에 승인 카드가 자동으로 표시됩니다.
          </p>
          <div className="p-3 rounded bg-neutral-950 border border-neutral-800 font-mono text-xs break-all select-all text-sky-100">
            {activeSecretBox.copyPrompt}
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => handleCopy(activeSecretBox.copyPrompt, "prompt")}
                className="px-3 py-1.5 rounded-md text-xs font-medium bg-sky-600 text-white hover:bg-sky-500"
              >
                {copiedKey === "prompt" ? "복사됨" : "프롬프트 복사"}
              </button>
              <button
                type="button"
                onClick={() => handleCopy(activeSecretBox.pairUrl, "url")}
                className="px-3 py-1.5 rounded-md text-xs font-medium bg-neutral-800 text-neutral-200 hover:bg-neutral-700"
              >
                {copiedKey === "url" ? "URL 복사됨" : "URL만 복사"}
              </button>
            </div>
            <button
              type="button"
              disabled={busyActionId === activeSecretBox.inviteId}
              onClick={() => handleCancelInvite(activeSecretBox.inviteId)}
              className="px-3 py-1.5 rounded-md text-xs font-medium bg-neutral-800 text-red-300 hover:bg-red-950 disabled:opacity-50"
            >
              페어링 창 취소
            </button>
          </div>
        </section>
      )}

      {/* Other Open Pairing Windows (e.g. after reload or from another tab) */}
      {otherOpenInvites.length > 0 && (
        <section data-testid="open-invites-list" className="space-y-2">
          <h2 className="text-sm font-semibold text-sky-300">
            열려 있는 페어링 창 ({otherOpenInvites.length})
          </h2>
          {otherOpenInvites.map((inv) => (
            <div
              key={inv.id}
              data-testid={`open-invite-${inv.id}`}
              className="p-3 rounded-lg border border-sky-800/70 bg-sky-950/20 flex flex-wrap items-center justify-between gap-3 text-sm"
            >
              <div className="flex items-center gap-2">
                <span className="px-2 py-0.5 text-xs rounded bg-sky-900/60 text-sky-200 font-medium">
                  {presetTitle(inv.preset)}
                </span>
                <span className="font-medium text-neutral-100">{inv.label}</span>
                <span className="font-mono text-xs text-neutral-400">@{inv.roleId}</span>
                <span className="font-mono text-xs text-sky-300">
                  남은 시간 {formatCountdown(inv.expiresAt, nowMs)}
                </span>
              </div>
              <button
                type="button"
                disabled={busyActionId === inv.id}
                onClick={() => handleCancelInvite(inv.id)}
                className="px-3 py-1 rounded-md text-xs font-medium bg-neutral-800 text-red-300 hover:bg-red-950 disabled:opacity-50"
              >
                취소
              </button>
            </div>
          ))}
        </section>
      )}

      {/* Approved — Waiting for 120s single-use token pickup */}
      {approvedWaitingInvites.length > 0 && (
        <section className="space-y-2">
          {approvedWaitingInvites.map((inv) => (
            <div
              key={inv.id}
              className="p-3 rounded-lg border border-emerald-800/70 bg-emerald-950/20 flex items-center justify-between gap-3 text-sm"
            >
              <div>
                <span className="font-medium text-emerald-200">{inv.label}</span>{" "}
                <span className="font-mono text-xs text-neutral-400">@{inv.roleId}</span> — 승인 완료, 에이전트 1회성 토큰 수령 대기 중
              </div>
              {inv.tokenExpiresAt && (
                <span className="font-mono text-xs text-emerald-300">
                  {formatCountdown(inv.tokenExpiresAt, nowMs)}
                </span>
              )}
            </div>
          ))}
        </section>
      )}

      {/* Open New WPS Pairing Window Form */}
      <section className="p-5 rounded-lg border border-neutral-800 bg-neutral-950/60 space-y-4">
        <h2 className="text-lg font-semibold text-neutral-200">새 외부 에이전트 페어링 창 열기</h2>
        <form onSubmit={handleOpenPairing} className="space-y-4">
          <div>
            <label className="block text-xs font-medium text-neutral-400 mb-2">에이전트 프리셋</label>
            <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
              {PRESETS.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => handlePresetChange(p.id)}
                  className={`px-3 py-2 rounded-md border text-xs font-medium text-left transition-colors ${
                    preset === p.id
                      ? "border-sky-500 bg-sky-950/50 text-sky-100"
                      : "border-neutral-800 bg-neutral-900 text-neutral-300 hover:border-neutral-700"
                  }`}
                >
                  {p.title}
                </button>
              ))}
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label htmlFor="ext-label" className="block text-xs font-medium text-neutral-400 mb-1">
                표시 이름
              </label>
              <input
                id="ext-label"
                type="text"
                required
                maxLength={40}
                value={label}
                onChange={(e) => handleLabelChange(e.target.value)}
                className="w-full px-3 py-2 rounded-md bg-neutral-900 border border-neutral-800 text-sm text-neutral-100 focus:outline-none focus:border-sky-500"
              />
            </div>

            <div>
              <label htmlFor="ext-role-id" className="block text-xs font-medium text-neutral-400 mb-1">
                역할 ID (@멘션 식별자)
              </label>
              <input
                id="ext-role-id"
                type="text"
                required
                maxLength={64}
                value={roleId}
                onChange={(e) => {
                  setRoleIdTouched(true)
                  setRoleId(e.target.value)
                }}
                className="w-full px-3 py-2 rounded-md bg-neutral-900 border border-neutral-800 font-mono text-sm text-neutral-100 focus:outline-none focus:border-sky-500"
              />
              {roleIdCollision && <p className="text-xs text-red-400 mt-1">{roleIdCollision}</p>}
            </div>
          </div>

          <div>
            <label htmlFor="ext-aliases" className="block text-xs font-medium text-neutral-400 mb-1">
              멘션 별칭 (쉼표 또는 공백 구분, 선택)
            </label>
            <input
              id="ext-aliases"
              type="text"
              placeholder="예: muse, 뮤즈봇"
              value={aliasesInput}
              onChange={(e) => setAliasesInput(e.target.value)}
              className="w-full px-3 py-2 rounded-md bg-neutral-900 border border-neutral-800 text-sm text-neutral-100 focus:outline-none focus:border-sky-500"
            />
          </div>

          <div>
            <div className="text-xs font-medium text-neutral-400 mb-2">허용 채널 (최소 1개 선택)</div>
            {channels.length === 0 ? (
              <div className="text-xs text-neutral-500">불러온 채널이 없습니다.</div>
            ) : (
              <div className="flex flex-wrap gap-2">
                {channels.map((ch) => {
                  const active = selectedChannels.includes(ch.id)
                  return (
                    <label
                      key={ch.id}
                      className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md border text-xs cursor-pointer transition-colors ${
                        active
                          ? "border-sky-500 bg-sky-950/50 text-sky-100"
                          : "border-neutral-800 bg-neutral-900 text-neutral-300 hover:border-neutral-700"
                      }`}
                    >
                      <input
                        type="checkbox"
                        checked={active}
                        onChange={() => toggleChannel(ch.id)}
                        className="accent-sky-500"
                      />
                      #{ch.name || ch.id}
                    </label>
                  )
                })}
              </div>
            )}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div>
              <label htmlFor="ext-rate-limit" className="block text-xs font-medium text-neutral-400 mb-1">
                분당 요청 제한 (req/min)
              </label>
              <input
                id="ext-rate-limit"
                type="number"
                min={1}
                max={10000}
                value={rateLimitPerMin}
                onChange={(e) => setRateLimitPerMin(Number(e.target.value))}
                className="w-full px-3 py-2 rounded-md bg-neutral-900 border border-neutral-800 text-sm text-neutral-100"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-neutral-400 mb-1">유효 시간 (TTL)</label>
              <div className="flex gap-2">
                {TTL_OPTIONS.map((opt) => (
                  <button
                    key={opt.seconds}
                    type="button"
                    onClick={() => setTtlSeconds(opt.seconds)}
                    className={`flex-1 py-2 rounded-md border text-xs font-medium ${
                      ttlSeconds === opt.seconds
                        ? "border-sky-500 bg-sky-950/50 text-sky-100"
                        : "border-neutral-800 bg-neutral-900 text-neutral-300"
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>

            <div>
              <label className="block text-xs font-medium text-neutral-400 mb-1">전송 방식</label>
              <div className="flex gap-2">
                {(["https", "tailnet"] as const).map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    onClick={() => setTransport(mode)}
                    className={`flex-1 py-2 rounded-md border text-xs font-medium ${
                      transport === mode
                        ? "border-sky-500 bg-sky-950/50 text-sky-100"
                        : "border-neutral-800 bg-neutral-900 text-neutral-300"
                    }`}
                  >
                    {mode === "https" ? "HTTPS" : "Tailnet"}
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div className="flex justify-end">
            <button
              type="submit"
              disabled={submitting || Boolean(roleIdCollision)}
              className="px-4 py-2 rounded-md text-sm font-medium bg-sky-600 text-white hover:bg-sky-500 disabled:opacity-50"
            >
              {submitting ? "여는 중..." : "WPS 페어링 창 열기"}
            </button>
          </div>
        </form>
      </section>

      {/* Active External Agents List */}
      <section className="space-y-3" aria-labelledby="active-agents-heading">
        <div className="flex items-center justify-between">
          <h2 id="active-agents-heading" className="text-lg font-semibold text-neutral-200">
            활성 외부 에이전트 ({agents.length})
          </h2>
          <button
            type="button"
            onClick={() => void refreshAll()}
            className="text-xs text-neutral-400 hover:text-neutral-200"
          >
            새로고침
          </button>
        </div>

        {loading ? (
          <div className="p-4 rounded-lg border border-neutral-800 text-sm text-neutral-400">불러오는 중...</div>
        ) : agents.length === 0 ? (
          <div className="p-4 rounded-lg border border-neutral-800 text-sm text-neutral-400">
            등록된 외부 에이전트가 없습니다. 위에서 WPS 페어링 창을 열어 새 에이전트를 연결하세요.
          </div>
        ) : (
          <div className="space-y-3">
            {agents.map((agent) => (
              <div
                key={agent.roleId}
                data-testid={`active-agent-${agent.roleId}`}
                className="p-4 rounded-lg border border-neutral-800 bg-neutral-950/60 space-y-2.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="px-2 py-0.5 text-xs rounded bg-neutral-800 text-neutral-300">
                      {presetTitle(agent.preset)}
                    </span>
                    <span className="font-semibold text-neutral-100">{agent.label}</span>
                    <span className="font-mono text-xs text-sky-300">@{agent.roleId}</span>
                    {agent.aliases.map((alias) => (
                      <span key={alias} className="font-mono text-xs px-1.5 py-0.5 rounded bg-neutral-900 text-neutral-400">
                        @{alias}
                      </span>
                    ))}
                  </div>
                  {revokeConfirmRole === agent.roleId ? (
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => setRevokeConfirmRole(null)}
                        className="px-2.5 py-1 rounded text-xs bg-neutral-800 text-neutral-300 hover:bg-neutral-700"
                      >
                        취소
                      </button>
                      <button
                        type="button"
                        disabled={busyActionId === agent.roleId}
                        onClick={() => handleRevokeAgent(agent.roleId)}
                        className="px-2.5 py-1 rounded text-xs font-medium bg-red-600 text-white hover:bg-red-500 disabled:opacity-50"
                      >
                        즉시 폐기 확인
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setRevokeConfirmRole(agent.roleId)}
                      className="px-3 py-1 rounded text-xs font-medium bg-neutral-800 text-red-300 hover:bg-red-950"
                    >
                      즉시 폐기
                    </button>
                  )}
                </div>

                <div className="flex flex-wrap gap-1.5 text-xs">
                  {agent.allowedChannels.map((ch) => (
                    <span key={ch} className="px-2 py-0.5 rounded bg-neutral-800 text-neutral-200">
                      #{ch}
                    </span>
                  ))}
                  <span className="px-2 py-0.5 rounded bg-neutral-900 border border-neutral-800 text-neutral-300">
                    제한: {agent.rateLimitPerMin}/분
                  </span>
                  <span className="px-2 py-0.5 rounded bg-neutral-900 border border-neutral-800 text-neutral-300">
                    시작 컷오프: {formatTimestamp(agent.minCreatedAt)}
                  </span>
                  <span className="px-2 py-0.5 rounded bg-neutral-900 border border-neutral-800 text-neutral-400 uppercase">
                    {agent.transport}
                  </span>
                  <span className="px-2 py-0.5 rounded bg-neutral-900 border border-neutral-800 font-mono text-neutral-500">
                    hash:{agent.tokenHashPrefix}…
                  </span>
                </div>

                <div className="text-xs text-neutral-500 flex flex-wrap gap-x-4 gap-y-1">
                  <span>승인자: {agent.approvedBy}</span>
                  <span>승인 시각: {formatTimestamp(agent.approvedAt)}</span>
                  {agent.lastClaimIp && (
                    <span>
                      연결 IP: <span className="font-mono">{agent.lastClaimIp}</span>
                    </span>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  )
}
