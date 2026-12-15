"use client"

import React, { useCallback, useEffect, useState } from "react"
import { ArrowLeft, Check, Plus, Trash2, Users, X } from "lucide-react"
import { useTeamSlug, appendTeamQuery, isSameOriginPortalUrl } from "../../team/TeamSlugContext.tsx"
import { useT } from "../../i18n/provider.tsx"
import {
  addGroupMember,
  createGroup,
  deleteGroup,
  fetchGroups,
  getMentionRoles,
  loadRoles,
  messengerUrl,
  removeGroupMember,
  updateGroup,
  type MentionRole,
  type MessengerGroup,
  type MessengerGroupMember,
  type MessengerGroupVisibility,
} from "../messenger"
import {
  TEAM_FEATURE_DISABLED_CLASS,
  resolveTeamFeatureGates,
  type TeamFeatureGates,
} from "../../team/featureGates"

export interface GroupsPageViewProps {
  initialGroups?: MessengerGroup[]
  initialRoles?: MentionRole[]
  disableStream?: boolean
  fetchFn?: typeof fetch
  onCreateGroup?: (input: {
    handle: string
    name: string
    has_docs_box?: boolean
    visibility?: MessengerGroupVisibility
    master_agent_id?: string | null
  }) => Promise<void>
  onUpdateGroup?: (
    groupId: string,
    patch: {
      name?: string
      handle?: string
      has_docs_box?: boolean
      visibility?: MessengerGroupVisibility
      master_agent_id?: string | null
    },
  ) => Promise<void>
  onDeleteGroup?: (groupId: string) => Promise<void>
  onAddMember?: (groupId: string, member: MessengerGroupMember) => Promise<void>
  onRemoveMember?: (groupId: string, memberId: string, memberKind: "human" | "agent") => Promise<void>
  /** F1-B: optional Gate 3 unlocks for testing. Defaults keep Gate 2 `disabled` gray UI. */
  featureGates?: Partial<TeamFeatureGates>
}

export function GroupsPageView({
  initialGroups,
  initialRoles,
  disableStream = false,
  fetchFn,
  onCreateGroup,
  onUpdateGroup,
  onDeleteGroup,
  onAddMember,
  onRemoveMember,
  featureGates,
}: GroupsPageViewProps) {
  const gates = resolveTeamFeatureGates(featureGates)
  const t = useT()
  const teamSlug = useTeamSlug()
  const f = useCallback(
    (...args: Parameters<typeof fetch>) => {
      const baseFetch = fetchFn ?? fetch
      if (!teamSlug) return baseFetch(...args)
      const [input, init] = args
      const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
      if (isSameOriginPortalUrl(urlStr)) {
        const headers = new Headers(
          init?.headers ?? (typeof input !== "string" && !(input instanceof URL) ? input.headers : undefined),
        )
        if (!headers.has("x-naia-team")) headers.set("x-naia-team", teamSlug)
        return baseFetch(input, { ...init, headers })
      }
      return baseFetch(...args)
    },
    [fetchFn, teamSlug],
  )

  const [groups, setGroups] = useState<MessengerGroup[]>(initialGroups ?? [])
  const [roles, setRoles] = useState<MentionRole[]>(() => initialRoles ?? [...getMentionRoles()])
  const [loading, setLoading] = useState(initialGroups === undefined)
  const [handle, setHandle] = useState("")
  const [name, setName] = useState("")
  const [createHasDocsBox, setCreateHasDocsBox] = useState(false)
  const [createVisibility, setCreateVisibility] = useState<MessengerGroupVisibility>("open")
  const [createMasterAgentId, setCreateMasterAgentId] = useState("")
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [renameInputs, setRenameInputs] = useState<Record<string, string>>({})
  const [settingsDrafts, setSettingsDrafts] = useState<
    Record<string, { has_docs_box: boolean; visibility: MessengerGroupVisibility; master_agent_id: string }>
  >({})
  const [humanInputs, setHumanInputs] = useState<Record<string, string>>({})

  const refreshGroups = useCallback(async () => {
    try {
      const next = await fetchGroups(f)
      setGroups(next)
    } catch {
      // keep current list on transient fetch failure
    }
  }, [f])

  useEffect(() => {
    let active = true
    ;(async () => {
      try {
        const [fetchedGroups, fetchedRoles] = await Promise.all([
          initialGroups === undefined ? fetchGroups(f).catch(() => []) : Promise.resolve(initialGroups),
          initialRoles === undefined ? loadRoles(f).catch(() => [...getMentionRoles()]) : Promise.resolve(initialRoles),
        ])
        if (!active) return
        setGroups(fetchedGroups)
        setRoles(fetchedRoles.length > 0 ? fetchedRoles : [...getMentionRoles()])
      } finally {
        if (active) setLoading(false)
      }
    })()
    return () => {
      active = false
    }
  }, [f, initialGroups, initialRoles])

  useEffect(() => {
    if (disableStream || typeof EventSource === "undefined") return
    const es = new EventSource(appendTeamQuery(messengerUrl("/stream"), teamSlug))
    const onGroupUpdated = () => {
      void refreshGroups()
    }
    es.addEventListener("group_updated", onGroupUpdated)
    return () => {
      es.removeEventListener("group_updated", onGroupUpdated)
      es.close()
    }
  }, [disableStream, refreshGroups, teamSlug])

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault()
    const trimmedHandle = handle.trim()
    const trimmedName = name.trim()
    if (!trimmedHandle || !trimmedName || busy) return
    setBusy(true)
    setError(null)
    const payload = {
      handle: trimmedHandle,
      name: trimmedName,
      has_docs_box: createHasDocsBox,
      visibility: createVisibility,
      master_agent_id: createMasterAgentId.trim() || null,
    }
    try {
      if (onCreateGroup) {
        await onCreateGroup(payload)
      } else {
        await createGroup(payload, f)
        await refreshGroups()
      }
      setHandle("")
      setName("")
      setCreateHasDocsBox(false)
      setCreateVisibility("open")
      setCreateMasterAgentId("")
    } catch {
      setError(t("msg.groupSaveFailed"))
    } finally {
      setBusy(false)
    }
  }

  const handleSaveSettings = async (
    groupId: string,
    draft: { has_docs_box: boolean; visibility: MessengerGroupVisibility; master_agent_id: string },
  ) => {
    if (busy) return
    setBusy(true)
    setError(null)
    const patch = {
      has_docs_box: draft.has_docs_box,
      visibility: draft.visibility,
      master_agent_id: draft.master_agent_id.trim() || null,
    }
    try {
      if (onUpdateGroup) {
        await onUpdateGroup(groupId, patch)
      } else {
        await updateGroup(groupId, patch, f)
        await refreshGroups()
      }
    } catch {
      setError(t("msg.groupSaveFailed"))
    } finally {
      setBusy(false)
    }
  }

  const handleRename = async (groupId: string, fallbackName: string) => {
    const nextName = (renameInputs[groupId] ?? fallbackName).trim()
    if (!nextName || busy) return
    setBusy(true)
    setError(null)
    try {
      if (onUpdateGroup) {
        await onUpdateGroup(groupId, { name: nextName })
      } else {
        await updateGroup(groupId, { name: nextName }, f)
        await refreshGroups()
      }
    } catch {
      setError(t("msg.groupSaveFailed"))
    } finally {
      setBusy(false)
    }
  }

  const handleDelete = async (groupId: string) => {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      if (onDeleteGroup) {
        await onDeleteGroup(groupId)
      } else {
        await deleteGroup(groupId, f)
        await refreshGroups()
      }
    } catch {
      setError(t("msg.groupSaveFailed"))
    } finally {
      setBusy(false)
    }
  }

  const handleAddMember = async (groupId: string, member: MessengerGroupMember) => {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      if (onAddMember) {
        await onAddMember(groupId, member)
      } else {
        await addGroupMember(groupId, member, f)
        await refreshGroups()
      }
    } catch {
      setError(t("msg.groupSaveFailed"))
    } finally {
      setBusy(false)
    }
  }

  const handleRemoveMember = async (groupId: string, memberId: string, memberKind: "human" | "agent") => {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      if (onRemoveMember) {
        await onRemoveMember(groupId, memberId, memberKind)
      } else {
        await removeGroupMember(groupId, memberId, memberKind, f)
        await refreshGroups()
      }
    } catch {
      setError(t("msg.groupSaveFailed"))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div
      data-testid="groups-page"
      data-ready={loading ? "false" : "true"}
      className="min-h-screen bg-neutral-50 text-neutral-900 dark:bg-neutral-950 dark:text-neutral-100"
    >
      <div className="mx-auto max-w-4xl px-4 py-6 sm:px-6 space-y-6">
        <header className="flex flex-col gap-3 border-b border-neutral-200 pb-4 dark:border-neutral-800 sm:flex-row sm:items-center sm:justify-between">
          <div className="space-y-1">
            <a
              href="/messages"
              data-testid="groups-back-to-messages"
              className="inline-flex items-center gap-1.5 text-xs font-medium text-blue-600 hover:text-blue-500 dark:text-blue-400 dark:hover:text-blue-300"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              <span>{t("msg.groupsBackToMessages")}</span>
            </a>
            <div className="flex items-center gap-2">
              <Users className="w-5 h-5 text-blue-600 dark:text-blue-400" />
              <h1 className="text-xl font-semibold tracking-tight">{t("msg.groupsPageTitle")}</h1>
            </div>
            <p className="text-xs text-neutral-600 dark:text-neutral-400">{t("msg.groupsPageSubtitle")}</p>
          </div>
        </header>

        <div
          data-testid="groups-team-guide"
          className="rounded-lg border border-blue-200 bg-blue-50/70 px-3.5 py-2.5 text-xs text-blue-900 dark:border-blue-900/60 dark:bg-blue-950/40 dark:text-blue-200"
        >
          {t("msg.groupsTeamGuide")}
        </div>

        <section className="rounded-xl border border-neutral-200 bg-white p-4 shadow-sm dark:border-neutral-800 dark:bg-neutral-900/60">
          <form data-testid="group-create-form" onSubmit={handleCreate} className="space-y-3">
            <h2 className="text-sm font-semibold text-neutral-800 dark:text-neutral-200">{t("msg.groupCreate")}</h2>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <input
                type="text"
                data-testid="group-handle-input"
                value={handle}
                onChange={(e) => setHandle(e.target.value)}
                placeholder={t("msg.groupHandle")}
                className="rounded-lg border border-neutral-300 bg-white px-3 py-2 text-sm text-neutral-900 placeholder:text-neutral-400 focus:border-blue-500 focus:outline-none dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-100"
              />
              <input
                type="text"
                data-testid="group-name-input"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={t("msg.groupName")}
                className="rounded-lg border border-neutral-300 bg-white px-3 py-2 text-sm text-neutral-900 placeholder:text-neutral-400 focus:border-blue-500 focus:outline-none dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-100"
              />
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <label className="inline-flex items-center gap-2 rounded-lg border border-neutral-200 bg-neutral-50 px-3 py-2 text-xs font-medium text-neutral-800 dark:border-neutral-800 dark:bg-neutral-950/60 dark:text-neutral-200">
                <input
                  type="checkbox"
                  data-testid="group-create-docs-box"
                  checked={createHasDocsBox}
                  onChange={(e) => setCreateHasDocsBox(e.target.checked)}
                  className="h-3.5 w-3.5 rounded border-neutral-300 text-blue-600 focus:ring-blue-500"
                />
                <span>{t("msg.groupDocsBox")}</span>
              </label>
              <label className="flex items-center gap-2 text-xs text-neutral-700 dark:text-neutral-300">
                <span className="shrink-0 font-medium">{t("msg.groupVisibility")}</span>
                <select
                  data-testid="group-create-visibility"
                  value={createVisibility}
                  onChange={(e) => setCreateVisibility(e.target.value === "restricted" ? "restricted" : "open")}
                  className="min-w-0 flex-1 rounded-lg border border-neutral-300 bg-white px-2.5 py-1.5 text-xs text-neutral-900 focus:border-blue-500 focus:outline-none dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-100"
                >
                  <option value="open">{t("msg.groupVisibilityOpen")}</option>
                  <option value="restricted">{t("msg.groupVisibilityRestricted")}</option>
                </select>
              </label>
              <label className="flex items-center gap-2 text-xs text-neutral-700 dark:text-neutral-300">
                <span className="shrink-0 font-medium">{t("msg.groupMasterAgent")}</span>
                <select
                  data-testid="group-create-master-agent"
                  value={createMasterAgentId}
                  onChange={(e) => setCreateMasterAgentId(e.target.value)}
                  className="min-w-0 flex-1 rounded-lg border border-neutral-300 bg-white px-2.5 py-1.5 text-xs text-neutral-900 focus:border-blue-500 focus:outline-none dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-100"
                >
                  <option value="">{t("msg.groupMasterNone")}</option>
                  {roles.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.label} (@{r.id})
                    </option>
                  ))}
                </select>
              </label>
            </div>
            {error && <p className="text-xs text-red-600 dark:text-red-400">{error}</p>}
            <div>
              <button
                type="submit"
                data-testid="group-create-submit"
                disabled={busy || !handle.trim() || !name.trim()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-4 py-2 text-xs font-medium text-white hover:bg-blue-500 disabled:opacity-40"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>{t("msg.create")}</span>
              </button>
            </div>
          </form>
        </section>

        <section
          data-testid="groups-page-integrations"
          className="grid grid-cols-1 gap-4 sm:grid-cols-2"
        >
          <fieldset
            disabled={!gates.groupStorageBinding}
            data-testid="group-storage-binding"
            data-feature-gate={gates.groupStorageBinding ? undefined : "disabled"}
            data-feature-id="groupStorageBinding"
            aria-describedby="group-storage-binding-desc"
            className={`rounded-xl border p-4 ${gates.groupStorageBinding ? "border-neutral-200 bg-white dark:border-neutral-800 dark:bg-neutral-900/60" : TEAM_FEATURE_DISABLED_CLASS}`}
            style={{ margin: 0 }}
          >
            <div className="flex items-center justify-between gap-2">
              <strong className="text-sm font-semibold">{t("team.groupStorageTitle")}</strong>
              {gates.groupStorageBinding ? null : (
                <span className="rounded-full bg-neutral-800 px-2 py-0.5 text-[0.8125rem] font-bold text-neutral-400">
                  {t("team.readySoon")}
                </span>
              )}
            </div>
            <p id="group-storage-binding-desc" className="mt-1 text-xs">
              {t("team.groupStorageDesc")}
            </p>
            <label className="mt-2 inline-flex items-center gap-2 text-xs font-medium">
              <input type="checkbox" className="h-3.5 w-3.5 rounded" />
              <span>{t("team.groupStorageTitle")}</span>
            </label>
          </fieldset>
          <fieldset
            disabled={!gates.groupSkillBinding}
            data-testid="group-skill-binding"
            data-feature-gate={gates.groupSkillBinding ? undefined : "disabled"}
            data-feature-id="groupSkillBinding"
            aria-describedby="group-skill-binding-desc"
            className={`rounded-xl border p-4 ${gates.groupSkillBinding ? "border-neutral-200 bg-white dark:border-neutral-800 dark:bg-neutral-900/60" : TEAM_FEATURE_DISABLED_CLASS}`}
            style={{ margin: 0 }}
          >
            <div className="flex items-center justify-between gap-2">
              <strong className="text-sm font-semibold">{t("team.groupSkillTitle")}</strong>
              {gates.groupSkillBinding ? null : (
                <span className="rounded-full bg-neutral-800 px-2 py-0.5 text-[0.8125rem] font-bold text-neutral-400">
                  {t("team.readySoon")}
                </span>
              )}
            </div>
            <p id="group-skill-binding-desc" className="mt-1 text-xs">
              {t("team.groupSkillDesc")}
            </p>
            <label className="mt-2 inline-flex items-center gap-2 text-xs font-medium">
              <input type="checkbox" role="switch" className="h-3.5 w-3.5 rounded" />
              <span>{t("team.groupSkillTitle")}</span>
            </label>
          </fieldset>
        </section>

        <section data-testid="groups-page-list" className="space-y-4">
          {loading ? (
            <p className="text-sm text-neutral-500 dark:text-neutral-400">{t("common.loading")}</p>
          ) : groups.length === 0 ? (
            <div className="rounded-xl border border-dashed border-neutral-300 bg-white p-8 text-center text-sm text-neutral-500 dark:border-neutral-800 dark:bg-neutral-900/40 dark:text-neutral-400">
              {t("msg.groupEmpty")}
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              {groups.map((g) => {
                const existingAgents = new Set(
                  g.members.filter((m) => m.member_kind === "agent").map((m) => m.member_id),
                )
                const renameVal = renameInputs[g.id] ?? g.name
                const humanVal = humanInputs[g.id] ?? ""
                const settingsDraft = settingsDrafts[g.id] ?? {
                  has_docs_box: Boolean(g.has_docs_box),
                  visibility: g.visibility === "restricted" ? "restricted" : "open",
                  master_agent_id: g.master_agent_id ?? "",
                }
                const hasCustomMasterOption =
                  Boolean(settingsDraft.master_agent_id) && !roles.some((r) => r.id === settingsDraft.master_agent_id)
                return (
                  <article
                    key={g.id}
                    data-testid={`group-card-${g.handle}`}
                    className="flex flex-col justify-between gap-4 rounded-xl border border-neutral-200 bg-white p-4 shadow-sm dark:border-neutral-800 dark:bg-neutral-900/50"
                  >
                    <div className="space-y-3">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="text-base font-semibold text-neutral-900 dark:text-neutral-100">
                              @{g.handle}
                            </span>
                            <span className="rounded-full bg-neutral-100 px-2 py-0.5 text-[0.8125rem] font-medium text-neutral-600 dark:bg-neutral-800 dark:text-neutral-300">
                              {t("msg.groupMembers")} {g.members.length}
                            </span>
                            {g.has_docs_box && (
                              <span
                                data-testid={`group-docs-badge-${g.handle}`}
                                className={
                                  g.visibility === "restricted"
                                    ? "rounded-full bg-amber-100 px-2 py-0.5 text-[0.8125rem] font-medium text-amber-800 dark:bg-amber-950/60 dark:text-amber-300"
                                    : "rounded-full bg-blue-100 px-2 py-0.5 text-[0.8125rem] font-medium text-blue-800 dark:bg-blue-950/60 dark:text-blue-300"
                                }
                              >
                                {g.visibility === "restricted"
                                  ? t("msg.groupBadgeDocsRestricted")
                                  : t("msg.groupBadgeDocsOpen")}
                              </span>
                            )}
                            {g.master_agent_id && (
                              <span
                                data-testid={`group-master-badge-${g.handle}`}
                                className="rounded-full bg-emerald-100 px-2 py-0.5 text-[0.8125rem] font-medium text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300"
                              >
                                {t("msg.groupBadgeMaster")}: @{g.master_agent_id}
                              </span>
                            )}
                          </div>
                          <p className="mt-0.5 truncate text-xs text-neutral-600 dark:text-neutral-400">{g.name}</p>
                        </div>
                        <button
                          type="button"
                          data-testid={`group-delete-${g.handle}`}
                          onClick={() => void handleDelete(g.id)}
                          className="inline-flex items-center gap-1 rounded-md border border-neutral-200 px-2 py-1 text-xs text-neutral-600 hover:border-red-300 hover:bg-red-50 hover:text-red-600 dark:border-neutral-800 dark:text-neutral-400 dark:hover:border-red-800 dark:hover:bg-red-950/40 dark:hover:text-red-300"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                          <span>{t("msg.groupDelete")}</span>
                        </button>
                      </div>

                      <form
                        data-testid={`group-rename-form-${g.id}`}
                        onSubmit={(e) => {
                          e.preventDefault()
                          void handleRename(g.id, g.name)
                        }}
                        className="flex items-center gap-2"
                      >
                        <input
                          type="text"
                          data-testid={`group-rename-input-${g.id}`}
                          value={renameVal}
                          onChange={(e) => setRenameInputs((prev) => ({ ...prev, [g.id]: e.target.value }))}
                          placeholder={t("msg.groupRenamePlaceholder")}
                          className="min-w-0 flex-1 rounded-md border border-neutral-300 bg-white px-2.5 py-1.5 text-xs text-neutral-900 focus:border-blue-500 focus:outline-none dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-100"
                        />
                        <button
                          type="submit"
                          data-testid={`group-rename-submit-${g.id}`}
                          disabled={busy || !renameVal.trim()}
                          className="shrink-0 rounded-md border border-neutral-300 bg-neutral-100 px-2.5 py-1.5 text-xs font-medium text-neutral-800 hover:bg-neutral-200 disabled:opacity-40 dark:border-neutral-700 dark:bg-neutral-800 dark:text-neutral-200 dark:hover:bg-neutral-700"
                        >
                          {t("msg.groupRename")}
                        </button>
                      </form>

                      <form
                        data-testid={`group-settings-form-${g.id}`}
                        onSubmit={(e) => {
                          e.preventDefault()
                          void handleSaveSettings(g.id, settingsDraft)
                        }}
                        className="space-y-2 rounded-lg border border-neutral-100 bg-neutral-50/70 p-2.5 dark:border-neutral-800 dark:bg-neutral-950/40"
                      >
                        <div className="flex flex-wrap items-center gap-2">
                          <label className="inline-flex items-center gap-1.5 text-xs text-neutral-800 dark:text-neutral-200">
                            <input
                              type="checkbox"
                              data-testid={`group-edit-docs-box-${g.id}`}
                              checked={settingsDraft.has_docs_box}
                              onChange={(e) =>
                                setSettingsDrafts((prev) => ({
                                  ...prev,
                                  [g.id]: { ...settingsDraft, has_docs_box: e.target.checked },
                                }))
                              }
                              className="h-3.5 w-3.5 rounded border-neutral-300 text-blue-600 focus:ring-blue-500"
                            />
                            <span>{t("msg.groupDocsBox")}</span>
                          </label>
                          <select
                            data-testid={`group-edit-visibility-${g.id}`}
                            aria-label={t("msg.groupVisibility")}
                            value={settingsDraft.visibility}
                            onChange={(e) =>
                              setSettingsDrafts((prev) => ({
                                ...prev,
                                [g.id]: {
                                  ...settingsDraft,
                                  visibility: e.target.value === "restricted" ? "restricted" : "open",
                                },
                              }))
                            }
                            className="rounded-md border border-neutral-300 bg-white px-2 py-1 text-xs text-neutral-900 focus:border-blue-500 focus:outline-none dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-100"
                          >
                            <option value="open">{t("msg.groupVisibilityOpen")}</option>
                            <option value="restricted">{t("msg.groupVisibilityRestricted")}</option>
                          </select>
                        </div>
                        <div className="flex items-center gap-2">
                          <select
                            data-testid={`group-edit-master-agent-${g.id}`}
                            aria-label={t("msg.groupMasterAgent")}
                            value={settingsDraft.master_agent_id}
                            onChange={(e) =>
                              setSettingsDrafts((prev) => ({
                                ...prev,
                                [g.id]: { ...settingsDraft, master_agent_id: e.target.value },
                              }))
                            }
                            className="min-w-0 flex-1 rounded-md border border-neutral-300 bg-white px-2 py-1 text-xs text-neutral-900 focus:border-blue-500 focus:outline-none dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-100"
                          >
                            <option value="">
                              {t("msg.groupMasterAgent")}: {t("msg.groupMasterNone")}
                            </option>
                            {hasCustomMasterOption && (
                              <option value={settingsDraft.master_agent_id}>@{settingsDraft.master_agent_id}</option>
                            )}
                            {roles.map((r) => (
                              <option key={r.id} value={r.id}>
                                {r.label} (@{r.id})
                              </option>
                            ))}
                          </select>
                          <button
                            type="submit"
                            data-testid={`group-save-settings-${g.id}`}
                            disabled={busy}
                            className="shrink-0 rounded-md border border-neutral-300 bg-neutral-100 px-2.5 py-1 text-xs font-medium text-neutral-800 hover:bg-neutral-200 disabled:opacity-40 dark:border-neutral-700 dark:bg-neutral-800 dark:text-neutral-200 dark:hover:bg-neutral-700"
                          >
                            {t("msg.groupSaveSettings")}
                          </button>
                        </div>
                      </form>

                      <div className="space-y-1.5">
                        <div className="text-[0.8125rem] font-medium text-neutral-500 dark:text-neutral-400">
                          {t("msg.groupMembers")}
                        </div>
                        {g.members.length === 0 ? (
                          <p className="text-xs text-neutral-400 dark:text-neutral-500">{t("msg.groupNoMembers")}</p>
                        ) : (
                          <div className="flex flex-wrap gap-1.5">
                            {g.members.map((m) => {
                              const roleMatch =
                                m.member_kind === "agent" ? roles.find((r) => r.id === m.member_id) : null
                              const label = roleMatch ? `${roleMatch.label} (${m.member_id})` : m.member_id
                              return (
                                <span
                                  key={`${m.member_kind}:${m.member_id}`}
                                  data-testid={`group-member-${g.handle}-${m.member_kind}-${m.member_id}`}
                                  className="inline-flex items-center gap-1 rounded-full border border-neutral-300 bg-neutral-100 px-2.5 py-0.5 text-xs text-neutral-800 dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-200"
                                >
                                  <span>{label}</span>
                                  <button
                                    type="button"
                                    data-testid={`group-remove-member-${g.handle}-${m.member_id}`}
                                    aria-label={`${m.member_id} ${t("msg.groupDelete")}`}
                                    onClick={() => void handleRemoveMember(g.id, m.member_id, m.member_kind)}
                                    className="text-neutral-500 hover:text-neutral-900 dark:hover:text-white"
                                  >
                                    <X className="w-3 h-3" />
                                  </button>
                                </span>
                              )
                            })}
                          </div>
                        )}
                      </div>

                      {roles.length > 0 && (
                        <div className="space-y-1.5">
                          <div className="text-[0.8125rem] font-medium text-neutral-500 dark:text-neutral-400">
                            {t("msg.quickAddAgents")}
                          </div>
                          <div className="flex flex-wrap gap-1.5">
                            {roles.map((r) => {
                              const added = existingAgents.has(r.id)
                              return (
                                <button
                                  key={r.id}
                                  type="button"
                                  data-testid={`group-quick-add-${g.handle}-${r.id}`}
                                  disabled={added || busy}
                                  onClick={() =>
                                    void handleAddMember(g.id, { member_id: r.id, member_kind: "agent" })
                                  }
                                  className="inline-flex items-center gap-1 rounded-md border border-neutral-300 bg-white px-2 py-1 text-[0.8125rem] text-neutral-700 hover:border-blue-500 hover:text-blue-600 disabled:opacity-45 dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-300 dark:hover:border-blue-500 dark:hover:text-white"
                                >
                                  {added ? <Check className="w-3 h-3 text-emerald-500" /> : <span>+</span>}
                                  <span>
                                    {r.label} ({r.id})
                                  </span>
                                </button>
                              )
                            })}
                          </div>
                        </div>
                      )}
                    </div>

                    <form
                      onSubmit={(e) => {
                        e.preventDefault()
                        const id = humanVal.trim()
                        if (!id) return
                        void handleAddMember(g.id, { member_id: id, member_kind: "human" }).then(() =>
                          setHumanInputs((prev) => ({ ...prev, [g.id]: "" })),
                        )
                      }}
                      className="flex items-center gap-2 border-t border-neutral-100 pt-3 dark:border-neutral-800/80"
                    >
                      <input
                        type="text"
                        data-testid={`group-add-human-input-${g.handle}`}
                        value={humanVal}
                        onChange={(e) => setHumanInputs((prev) => ({ ...prev, [g.id]: e.target.value }))}
                        placeholder={t("msg.groupAddHumanPlaceholder")}
                        className="min-w-0 flex-1 rounded-md border border-neutral-300 bg-white px-2.5 py-1.5 text-xs text-neutral-900 placeholder:text-neutral-400 focus:border-blue-500 focus:outline-none dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-100"
                      />
                      <button
                        type="submit"
                        data-testid={`group-add-human-submit-${g.handle}`}
                        disabled={busy || !humanVal.trim()}
                        className="shrink-0 rounded-md border border-neutral-300 bg-neutral-100 px-2.5 py-1.5 text-xs font-medium text-neutral-800 hover:bg-neutral-200 disabled:opacity-40 dark:border-neutral-700 dark:bg-neutral-800 dark:text-neutral-200 dark:hover:bg-neutral-700"
                      >
                        {t("msg.create")}
                      </button>
                    </form>
                  </article>
                )
              })}
            </div>
          )}
        </section>
      </div>
    </div>
  )
}
