// F1-B single feature-gate control (PLAN.md v2.3 §4.1-2).
// Every Gate 2 deferred option defaults to `false` (disabled gray UI).
// Unlocked (Gate 3) mode is exercised via the optional `featureGates` prop.

export type TeamFeatureGateId =
  | "bridgeStatusChip"
  | "multiTeamNotifications"
  | "onpremServerMode"
  | "pairingExecution"
  | "mobileVoiceCommand"
  | "bridgeOfflineQueue"
  | "groupStorageBinding"
  | "groupSkillBinding"
  | "billingPlanEdit"
  | "modelRoutingEdit"
  | "customDomainVerify"
  | "onpremBundleIssue"
  | "tier3HarnessPreview"

export type TeamFeatureGates = Record<TeamFeatureGateId, boolean>

export const DEFAULT_TEAM_FEATURE_GATES: TeamFeatureGates = {
  bridgeStatusChip: false,
  multiTeamNotifications: false,
  onpremServerMode: false,
  pairingExecution: false,
  mobileVoiceCommand: false,
  bridgeOfflineQueue: false,
  groupStorageBinding: false,
  groupSkillBinding: false,
  billingPlanEdit: false,
  modelRoutingEdit: false,
  customDomainVerify: false,
  onpremBundleIssue: false,
  tier3HarnessPreview: false,
}

export function resolveTeamFeatureGates(
  overrides?: Partial<TeamFeatureGates>,
): TeamFeatureGates {
  return { ...DEFAULT_TEAM_FEATURE_GATES, ...(overrides ?? {}) }
}

/** Shared visual treatment for every disabled Gate 2 placeholder. */
export const TEAM_FEATURE_DISABLED_CLASS =
  "opacity-50 cursor-not-allowed bg-neutral-900/40 border-neutral-800 text-neutral-500"
