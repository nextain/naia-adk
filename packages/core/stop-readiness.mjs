/**
 * Pure-ESM runtime mirror of `packages/core/src/stop-readiness.ts` so shared
 * Node hooks and CLI scripts can evaluate stop readiness without a TS build.
 */

export const DEFAULT_STOP_READINESS_POLICY = Object.freeze({
  schemaVersion: 1,
  check_open_ledger: true,
  check_unanswered_messages: true,
  escalation_routes: Object.freeze({
    infra_fix_target: "route:infra-fix",
    human_approval_target: "route:human-approval",
  }),
  stop_allowed_only_when_clear: true,
});

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

export function validateStopReadinessPolicy(raw) {
  const where = "stop-readiness policy";
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { valid: false, error: `${where}: must be a JSON object` };
  }
  if (raw.schemaVersion !== 1) {
    return { valid: false, error: `${where}: schemaVersion must be 1` };
  }
  for (const key of ["check_open_ledger", "check_unanswered_messages", "stop_allowed_only_when_clear"]) {
    if (typeof raw[key] !== "boolean") {
      return { valid: false, error: `${where}: ${key} must be a boolean` };
    }
  }
  const routes = raw.escalation_routes;
  if (typeof routes !== "object" || routes === null || Array.isArray(routes)) {
    return { valid: false, error: `${where}: escalation_routes must be an object` };
  }
  for (const key of ["infra_fix_target", "human_approval_target"]) {
    if (!isNonEmptyString(routes[key])) {
      return { valid: false, error: `${where}: escalation_routes.${key} must be a non-empty string` };
    }
  }
  return {
    valid: true,
    data: {
      schemaVersion: 1,
      check_open_ledger: raw.check_open_ledger,
      check_unanswered_messages: raw.check_unanswered_messages,
      escalation_routes: {
        infra_fix_target: routes.infra_fix_target,
        human_approval_target: routes.human_approval_target,
      },
      stop_allowed_only_when_clear: raw.stop_allowed_only_when_clear,
    },
  };
}

export function validateStopReadinessState(raw) {
  const where = "stop-readiness state";
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { valid: false, error: `${where}: must be a JSON object` };
  }
  for (const key of ["open_ledger_count", "unanswered_message_count"]) {
    const value = raw[key];
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
      return { valid: false, error: `${where}: ${key} must be a non-negative integer` };
    }
  }
  for (const key of ["needs_infra_fix", "needs_human_approval"]) {
    if (raw[key] !== undefined && typeof raw[key] !== "boolean") {
      return { valid: false, error: `${where}: ${key} must be a boolean when present` };
    }
  }
  return {
    valid: true,
    data: {
      open_ledger_count: raw.open_ledger_count,
      unanswered_message_count: raw.unanswered_message_count,
      ...(typeof raw.needs_infra_fix === "boolean" ? { needs_infra_fix: raw.needs_infra_fix } : {}),
      ...(typeof raw.needs_human_approval === "boolean" ? { needs_human_approval: raw.needs_human_approval } : {}),
    },
  };
}

export function evaluateStopReadiness(state, policy) {
  const s = validateStopReadinessState(state);
  if (!s.valid) throw new Error(s.error);
  const p = validateStopReadinessPolicy(policy);
  if (!p.valid) throw new Error(p.error);

  const reasons = [];
  const escalations = [];

  if (policy.check_open_ledger && state.open_ledger_count > 0) {
    const unit = state.open_ledger_count === 1 ? "item" : "items";
    reasons.push(`${state.open_ledger_count} open ledger ${unit} still pending; resolve or hand off before stopping`);
  }
  if (policy.check_unanswered_messages && state.unanswered_message_count > 0) {
    const unit = state.unanswered_message_count === 1 ? "message" : "messages";
    reasons.push(
      `${state.unanswered_message_count} unanswered ${unit} still pending; answer or hand off before stopping`,
    );
  }
  if (state.needs_infra_fix === true) {
    reasons.push("a harness/infra fix is still pending");
    escalations.push({
      kind: "infra_fix",
      target: policy.escalation_routes.infra_fix_target,
      detail: "route the pending harness/infra fix to the infra fix target before stopping",
    });
  }
  if (state.needs_human_approval === true) {
    reasons.push("a human approval is still pending");
    escalations.push({
      kind: "human_approval",
      target: policy.escalation_routes.human_approval_target,
      detail: "route the pending human approval to the human approval target before stopping",
    });
  }

  const allowStop = policy.stop_allowed_only_when_clear ? reasons.length === 0 : true;
  return { allowStop, reasons, escalations };
}

export function formatStopHookDecision(result) {
  if (result.allowStop) {
    return { decision: "approve", escalations: result.escalations };
  }
  return {
    decision: "block",
    reason: result.reasons.join("; ") || "stop readiness checks failed",
    escalations: result.escalations,
  };
}
