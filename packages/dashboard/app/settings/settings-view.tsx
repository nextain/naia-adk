"use client"

import React, { useState } from "react"
import { useRouter } from "next/navigation"
import type { ServerHealthSnapshot, WorkspaceSettingsSnapshot } from "./settings-data.ts"
import { formatMessage, tFor } from "../i18n/index.ts"
import { useOptionalLocale } from "../i18n/provider.tsx"
import type { Locale, TranslationKey } from "../i18n/types.ts"

export const DISPLAY_NAME_ENDPOINT = "/api/workspace/settings/display-name"

export interface SubmitResult {
  ok: boolean
  workspaceDisplayName?: string
  displayNameSource?: "override-file" | "env" | "adk-json" | "default"
  error?: "invalid" | "failed"
}

export async function submitDisplayName(
  value: string,
  fetchImpl: typeof fetch = fetch,
): Promise<SubmitResult> {
  const name = value.trim()
  if (name.length < 1 || name.length > 80 || /[\0\r\n]/.test(name)) {
    return { ok: false, error: "invalid" }
  }
  try {
    const res = await fetchImpl(DISPLAY_NAME_ENDPOINT, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ displayName: name }),
    })
    if (!res.ok) return { ok: false, error: res.status === 400 ? "invalid" : "failed" }
    const data = await res.json()
    return {
      ok: true,
      workspaceDisplayName: data.workspaceDisplayName,
      displayNameSource: data.displayNameSource,
    }
  } catch {
    return { ok: false, error: "failed" }
  }
}

type DisplayNameStatus = "idle" | "saving" | "success" | "error-invalid" | "error-failed"

export interface SettingsViewProps {
  snapshot: WorkspaceSettingsSnapshot
  health?: ServerHealthSnapshot | null
  locale?: Locale
  refresh?: () => void
}

export function SettingsView({ snapshot, health = null, locale: localeProp, refresh }: SettingsViewProps) {
  const ctxLocale = useOptionalLocale()
  const locale = ctxLocale ?? localeProp ?? "ko"
  const { runners, tierProfile, reviewModels, configFiles } = snapshot
  const t = tFor(locale)
  const displayName = snapshot.workspaceDisplayName ?? "Naia ADK"
  const displayNameSource = snapshot.displayNameSource ?? "default"
  const editable = snapshot.displayNameEditable === true
  const [nameInput, setNameInput] = useState(displayName)
  const [saveStatus, setSaveStatus] = useState<DisplayNameStatus>("idle")

  async function onDisplayNameSubmit(e: React.FormEvent) {
    e.preventDefault()
    if (!editable || saveStatus === "saving") return
    setSaveStatus("saving")
    const r = await submitDisplayName(nameInput)
    if (r.ok) {
      setSaveStatus("success")
      refresh?.()
    } else {
      setSaveStatus(r.error === "invalid" ? "error-invalid" : "error-failed")
    }
  }

  return (
    <div className="space-y-6">
      <h1 className="text-2xl font-bold">{t("settings.title")}</h1>

      <section className="space-y-3" aria-labelledby="workspace-identity">
        <h2 id="workspace-identity" className="text-lg font-semibold text-neutral-300">
          {t("settings.displayName.title")}
        </h2>
        <div className="p-4 rounded-lg border border-neutral-800 space-y-3">
          <p className="text-sm text-neutral-400">{t("settings.displayName.description")}</p>
          <div className="flex items-center justify-between">
            <span className="text-neutral-400">{t("settings.displayName.current")}</span>
            <span className="flex items-center gap-2">
              <strong data-testid="current-display-name">{displayName}</strong>
              <span
                className="text-xs px-2 py-0.5 rounded bg-neutral-800 text-neutral-400"
                title={t("settings.displayName.source")}
              >
                {t(`settings.displayName.source.${displayNameSource}` as TranslationKey)}
              </span>
            </span>
          </div>
          <form onSubmit={onDisplayNameSubmit} className="flex flex-wrap items-center gap-2">
            <label htmlFor="display-name-input" className="sr-only">
              {t("settings.displayName.inputLabel")}
            </label>
            <input
              id="display-name-input"
              type="text"
              value={nameInput}
              maxLength={80}
              disabled={!editable}
              onChange={(e) => {
                setNameInput(e.target.value)
                if (saveStatus !== "saving") setSaveStatus("idle")
              }}
              className="flex-1 min-w-48 px-3 py-1.5 rounded-md bg-neutral-900 border border-neutral-700 text-sm disabled:opacity-50"
            />
            <button
              type="submit"
              disabled={!editable || saveStatus === "saving"}
              className="px-3 py-1.5 rounded-md text-sm bg-neutral-800 hover:bg-neutral-700 disabled:opacity-50"
            >
              {saveStatus === "saving" ? t("settings.displayName.saving") : t("settings.displayName.save")}
            </button>
          </form>
          {!editable && <p className="text-xs text-neutral-500">{t("settings.displayName.readOnly")}</p>}
          <p role="status" aria-live="polite" className="text-xs min-h-4">
            {saveStatus === "saving" && <span className="text-neutral-400">{t("settings.displayName.saving")}</span>}
            {saveStatus === "success" && <span className="text-green-400">{t("settings.displayName.saved")}</span>}
            {saveStatus === "error-invalid" && <span className="text-red-400">{t("settings.displayName.invalid")}</span>}
            {saveStatus === "error-failed" && <span className="text-red-400">{t("settings.displayName.failed")}</span>}
          </p>
        </div>
      </section>

      <div>
        <h2 className="text-lg font-semibold mb-3 text-neutral-300">{t("settings.llm")}</h2>
        <a
          href="/settings/llm"
          className="block p-4 rounded-lg border border-neutral-800 hover:border-neutral-600 transition-colors"
        >
          <div className="font-medium">LLM Providers &amp; Models</div>
          <div className="text-sm text-neutral-400 mt-0.5">
            {t("settings.llmDesc")}
          </div>
        </a>
      </div>

      <div>
        <h2 className="text-lg font-semibold mb-3 text-neutral-300">{t("settings.server")}</h2>
        <div className="p-4 rounded-lg border border-neutral-800 space-y-2">
          <div className="flex justify-between items-center">
            <span className="text-neutral-400">{t("settings.status")}</span>
            <span
              className={`text-xs px-2 py-0.5 rounded ${
                health ? "bg-green-900/30 text-green-400" : "bg-red-900/30 text-red-400"
              }`}
            >
              {health ? "connected" : "disconnected"}
            </span>
          </div>
          <div className="flex justify-between">
            <span className="text-neutral-400">{t("settings.apiPort")}</span>
            <span className="font-mono">3141</span>
          </div>
          <div className="flex justify-between">
            <span className="text-neutral-400">{t("settings.dashboardPort")}</span>
            <span className="font-mono">3142</span>
          </div>
          <div className="flex justify-between">
            <span className="text-neutral-400">{t("settings.host")}</span>
            <span className="font-mono">localhost</span>
          </div>
          {health?.root && (
            <div className="flex justify-between">
              <span className="text-neutral-400">{t("settings.workspace")}</span>
              <span className="font-mono text-xs truncate max-w-xs">{health.root}</span>
            </div>
          )}
        </div>
      </div>

      <div data-testid="settings-runners-section">
        <h2 className="text-lg font-semibold mb-3 text-neutral-300">{t("settings.runners")}</h2>
        <div className="space-y-2">
          {runners.map((runner) => (
            <div
              key={runner.id}
              data-testid={`runner-card-${runner.id}`}
              className="p-4 rounded-lg border border-neutral-800 space-y-2"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className="font-medium">{runner.label}</span>
                  <span className="text-xs font-mono text-neutral-500">({runner.binary})</span>
                </div>
                <div className="flex items-center gap-2">
                  {runner.profileHooksSupported && (
                    <span className="text-xs px-2 py-0.5 rounded bg-blue-900/30 text-blue-300">
                      profile hooks
                    </span>
                  )}
                  <span
                    className={`text-xs px-2 py-0.5 rounded ${
                      runner.configDetected
                        ? "bg-neutral-800 text-neutral-300"
                        : "bg-neutral-900 text-neutral-500"
                    }`}
                  >
                    {runner.configDetected ? "config detected" : "no local profile"}
                  </span>
                  <span
                    data-testid={`runner-availability-${runner.id}`}
                    className={`text-xs px-2 py-0.5 rounded ${
                      runner.available
                        ? "bg-green-900/30 text-green-400"
                        : "bg-neutral-800 text-neutral-500"
                    }`}
                  >
                    {runner.available ? "available" : "not found"}
                  </span>
                </div>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {runner.roles.map((role) => (
                  <span
                    key={role}
                    className="text-xs px-2 py-0.5 rounded bg-neutral-900 text-neutral-400 font-mono"
                  >
                    {role}
                  </span>
                ))}
              </div>
            </div>
          ))}
        </div>
      </div>

      <div data-testid="settings-tier-profile-section">
        <h2 className="text-lg font-semibold mb-3 text-neutral-300">
          {t("settings.tierProfile")} (<code className="text-sm font-mono">{tierProfile.path}</code>)
        </h2>
          <div className="p-4 rounded-lg border border-neutral-800 space-y-3">
          <div className="text-xs text-neutral-400">
            Source: <code className="font-mono text-neutral-200">{tierProfile.sourcePath ?? tierProfile.path}</code> ({tierProfile.sourceKind ?? "workspace-default"})
          </div>
          <div className="flex items-center justify-between">
            <span className="text-sm text-neutral-400">{t("settings.tierStatus")}</span>
            <span
              data-testid="tier-profile-status-badge"
              className={`text-xs px-2 py-0.5 rounded ${
                tierProfile.status === "configured"
                  ? "bg-green-900/30 text-green-400"
                  : tierProfile.status === "invalid"
                    ? "bg-red-900/30 text-red-400"
                    : "bg-amber-900/30 text-amber-300"
              }`}
            >
              {tierProfile.status}
            </span>
          </div>

          {tierProfile.status === "configured" && (
            <div className="space-y-2 text-sm">
              {tierProfile.priority.length > 0 && (
                <div className="flex justify-between">
                  <span className="text-neutral-400">{t("settings.cliPriority")}</span>
                  <span className="font-mono text-xs text-neutral-200">
                    {tierProfile.priority.join(" → ")}
                  </span>
                </div>
              )}
              {tierProfile.workerSteps.length > 0 && (
                <div className="flex justify-between">
                  <span className="text-neutral-400">{t("settings.workerSteps")}</span>
                  <span className="font-mono text-xs text-neutral-200">
                    {tierProfile.workerSteps.join(", ")}
                  </span>
                </div>
              )}
              <div className="space-y-1.5 pt-1">
                {tierProfile.tiers.map((tier) => (
                  <div
                    key={tier.tier}
                    data-testid={`tier-summary-${tier.tier}`}
                    className="p-2.5 rounded bg-neutral-900/70 border border-neutral-800 text-xs space-y-2"
                  >
                    <div className="flex items-center justify-between">
                      <span>
                      <span className="font-mono font-medium text-neutral-200">Tier {tier.tier}</span>
                      {tier.purpose && <span className="text-neutral-400 ml-2">— {tier.purpose}</span>}
                      </span>
                      <span className="font-mono text-neutral-300">{tier.mode ?? "default"} · {tier.maxParallel ?? "-"} parallel</span>
                    </div>
                    <div className="space-y-1">
                      {(tier.candidates ?? []).map((candidate) => (
                        <div key={candidate.id} className="font-mono text-neutral-400">
                          {candidate.id}: {candidate.cli}{candidate.model ? ` · ${candidate.model}` : ""}{candidate.effort ? ` · ${candidate.effort}` : ""}{candidate.weight !== undefined ? ` · w=${candidate.weight}` : ""}
                        </div>
                      ))}
                    </div>
                    <div className="font-mono text-neutral-500">
                      {formatMessage(t("settings.tierCandidates"), {
                        clis: tier.clis.join(", "),
                        count: tier.candidateCount,
                        s: tier.candidateCount === 1 ? "" : "s",
                      })}
                    </div>
                  </div>
                ))}
              </div>
              {(snapshot.roleBindings ?? tierProfile.roleBindings ?? []).length > 0 && <div className="pt-2 space-y-1"><div className="text-neutral-400">Role bindings</div>{(snapshot.roleBindings ?? tierProfile.roleBindings ?? []).map((binding) => <div key={binding.role} className="text-xs font-mono text-neutral-300">{binding.role}: {binding.configuredCli ?? "default"} → {binding.effectiveCli ?? "-"}{binding.fallbackActive ? " (fallback)" : ""}</div>)}</div>}
              {tierProfile.fallbackSummary && <div data-testid="tier-fallback-summary" className="pt-2 space-y-1.5 border-t border-neutral-800">
                <div className="text-neutral-400">Fallback</div>
                <div className="flex justify-between gap-3"><span className="text-neutral-400">{t("settings.fallbackAccounts")}</span><span className="font-mono text-neutral-200">{tierProfile.fallbackSummary.accountNames.join(", ") || "-"}</span></div>
                {tierProfile.fallbackSummary.quotaPolicy && <div className="flex justify-between gap-3"><span className="text-neutral-400">{t("settings.fallbackThresholds")}</span><span className="font-mono text-neutral-200">{tierProfile.fallbackSummary.quotaPolicy.minRemainingPct ?? "-"}% / {tierProfile.fallbackSummary.quotaPolicy.switchThresholdPct ?? "-"}%</span></div>}
                {tierProfile.fallbackSummary.quotaPolicy?.recoveryCheckIntervalSec !== undefined && <div className="flex justify-between gap-3"><span className="text-neutral-400">{t("settings.fallbackRecoveryInterval")}</span><span className="font-mono text-neutral-200">{tierProfile.fallbackSummary.quotaPolicy.recoveryCheckIntervalSec}s</span></div>}
                {tierProfile.fallbackSummary.recoverySignals && <div className="flex justify-between gap-3"><span className="text-neutral-400">{t("settings.fallbackRecoverySignals")}</span><span className="font-mono text-neutral-200">{tierProfile.fallbackSummary.recoverySignals.join(", ") || "-"}</span></div>}
              </div>}
            </div>
          )}

          {tierProfile.status === "missing" && (
            <div className="text-xs text-neutral-400 space-y-1">
              <p>
                {formatMessage(t("settings.tierMissingLead"), { path: tierProfile.path })}
              </p>
              <p>
                {formatMessage(t("settings.tierCopyGuide"), {
                  example: tierProfile.examplePath,
                  exampleState: tierProfile.exampleExists ? "present" : "missing",
                  path: tierProfile.path,
                })}
              </p>
            </div>
          )}

          {tierProfile.status === "invalid" && (
            <div className="text-xs text-red-400 space-y-1">
              <p>{t("settings.invalid")}: {tierProfile.error}</p>
              <p className="text-neutral-400">
                {formatMessage(t("settings.invalidGuide"), {
                  path: tierProfile.path,
                  example: tierProfile.examplePath,
                })}
              </p>
            </div>
          )}
        </div>
      </div>

      <div data-testid="settings-review-models-section">
        <h2 className="text-lg font-semibold mb-3 text-neutral-300">
          {t("settings.reviewModels")} (<code className="text-sm font-mono">review_models</code>)
        </h2>
        <div className="p-4 rounded-lg border border-neutral-800 space-y-3">
          <div className="flex items-center justify-between">
            <span className="text-sm text-neutral-400">{t("settings.approvalPolicy")}</span>
            <span
              data-testid="review-models-gate-badge"
              className="text-xs px-2 py-0.5 rounded bg-amber-900/30 text-amber-300 font-mono"
            >
              {reviewModels.approvalGate} {t("settings.approvalGate")}
            </span>
          </div>
          <p className="text-xs text-neutral-400">
            {formatMessage(t("settings.reviewModelsGuide"), {
              path: reviewModels.deployConfigPath,
              gate: reviewModels.approvalGate,
            })}
          </p>
          <div className="flex items-center justify-between text-xs">
            <span className="text-neutral-400">{t("settings.reviewRunners")}</span>
            <span className="font-mono text-neutral-200">
              {reviewModels.supportedRunners.join(", ")}
            </span>
          </div>
          <div className="flex items-center justify-between text-xs">
            <span className="text-neutral-400">
              {t("settings.deployConfig")} (<code className="font-mono">{reviewModels.deployConfigPath}</code>)
            </span>
            <span className="font-mono text-neutral-300">
              {reviewModels.deployConfigExists
                ? `present (${reviewModels.overrideCount} override${reviewModels.overrideCount === 1 ? "" : "s"})`
                : "not present (using policy defaults)"}
            </span>
          </div>
          {reviewModels.overrides.length > 0 && (
            <div className="space-y-1 pt-1">
              {reviewModels.overrides.map((ov) => (
                <div
                  key={ov.key}
                  className="p-2 rounded bg-neutral-900/70 border border-neutral-800 flex items-center justify-between text-xs font-mono"
                >
                  <span className="text-neutral-200">{ov.key}</span>
                  <span className="text-neutral-400">
                    runner: {ov.runner ?? "default"} · effort: {ov.effort ?? "default"}
                  </span>
                </div>
              ))}
            </div>
          )}
          <div className="flex items-center justify-between text-xs pt-1 border-t border-neutral-800/80">
            <span className="text-neutral-400">
              {t("settings.crossReview")} (<code className="font-mono">{reviewModels.reviewConfigPath}</code>)
            </span>
            <span className="font-mono text-neutral-300">
              {reviewModels.reviewConfigExists
                ? `present (${reviewModels.reviewerSlots.join(", ") || "0 slots"})`
                : "missing"}
            </span>
          </div>
        </div>
      </div>

      <div data-testid="settings-config-files-section">
        <h2 className="text-lg font-semibold mb-3 text-neutral-300">{t("settings.configFiles")}</h2>
        <div className="space-y-2">
          {configFiles.map((f) => (
            <div
              key={f.path}
              className="p-3 rounded-lg border border-neutral-800 hover:border-neutral-600 transition-colors flex items-center justify-between"
            >
              <div>
                <div className="font-medium font-mono text-sm">{f.name}</div>
                <div className="text-xs text-neutral-500">{f.path}</div>
              </div>
              <span
                className={`text-xs px-2 py-0.5 rounded ${
                  f.exists ? "bg-green-900/30 text-green-400" : "bg-neutral-800 text-neutral-500"
                }`}
              >
                {f.exists ? "present" : "missing"}
              </span>
            </div>
          ))}
        </div>
      </div>

      <div>
        <h2 className="text-lg font-semibold mb-3 text-neutral-300">{t("settings.dataDirs")}</h2>
        <div className="grid grid-cols-3 gap-3">
          {[
            { dir: "data-company", desc: "Company-wide docs", tier: "T2" },
            { dir: "data-teams", desc: "Team documents", tier: "T3" },
            { dir: "data-private", desc: "Personal data", tier: "T3+" },
            { dir: "projects", desc: "Project repos", tier: "T2" },
            { dir: "skills", desc: "AI skills", tier: "T1" },
            { dir: "scripts", desc: "Utility scripts", tier: "T1" },
          ].map((d) => (
            <div key={d.dir} className="p-3 rounded-lg border border-neutral-800">
              <div className="font-medium font-mono text-sm">{d.dir}/</div>
              <div className="text-xs text-neutral-400 mt-0.5">{d.desc}</div>
              <span className="text-xs px-2 py-0.5 rounded bg-neutral-800 text-neutral-500 mt-1 inline-block">
                {d.tier}
              </span>
            </div>
          ))}
        </div>
      </div>

      <section className="space-y-3" aria-labelledby="settings-agent-skills">
        <h2 id="settings-agent-skills" className="text-lg font-semibold text-neutral-300">
          {t("settings.skills.title")}
        </h2>
        <div className="p-4 rounded-lg border border-neutral-800 flex items-center justify-between gap-4">
          <p className="text-sm text-neutral-400">{t("settings.skills.description")}</p>
          <a
            href="/skills"
            data-testid="settings-skills-link"
            className="shrink-0 px-3 py-1.5 rounded-md text-sm font-medium bg-neutral-800 text-neutral-100 hover:bg-neutral-700 transition-colors whitespace-nowrap"
          >
            {t("settings.skills.open")}
          </a>
        </div>
      </section>

      <section className="space-y-3" aria-labelledby="settings-external-agents">
        <h2 id="settings-external-agents" className="text-lg font-semibold text-neutral-300">
          {t("settings.externalAgents.title")}
        </h2>
        <div className="p-4 rounded-lg border border-neutral-800 flex items-center justify-between gap-4">
          <p className="text-sm text-neutral-400">{t("settings.externalAgents.description")}</p>
          <a
            href="/settings/external-agents"
            data-testid="settings-external-agents-link"
            className="shrink-0 px-3 py-1.5 rounded-md text-sm font-medium bg-neutral-800 text-neutral-100 hover:bg-neutral-700 transition-colors whitespace-nowrap"
          >
            {t("settings.externalAgents.open")}
          </a>
        </div>
      </section>
    </div>
  )
}

export function SettingsViewRouted(props: Omit<SettingsViewProps, "refresh">) {
  const router = useRouter()
  return <SettingsView {...props} refresh={() => router.refresh()} />
}
