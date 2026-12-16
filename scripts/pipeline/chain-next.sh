#!/usr/bin/env bash
# chain-next.sh - run the q unit: review chain after a successful w unit.
#
# Entry records `$W/.q-entered.json` atomically. The shared 429 pre-check
# (`r429.sh is $W`) runs BEFORE any `.done` (`^exit 0\b`) read: a rate-limited
# or unfinished `w` records an explicit `$W/.q-waiting.json` marker so
# `new-task-v2-sweep.sh` classifies `q` as `WAITING` instead of `FAILED(unit_inactive)`.
# Only a non-429 `exit 0` `w` proceeds to r1/r2 review rounds (via review-spawn.sh
# and pipeline-core.mjs); the final verdict is written atomically to
# `$W/.review-chain.done` and any failure propagates non-zero exit.
#
# With `NAIA_ECONOMY_MODE=1`, a clean small r1 PASS skips r2: when
# `NAIA_REVIEW_UPGRADED != 1`, stage is impl|fix, UI unchanged, r1 has
# 0 blockers, and the git diff is `<= NAIA_ECONOMY_MAX_LINES` (default 250),
# the canonical schema-2 shared PASS receipt is published from r1 and
# `$W/.review-chain.done` records `r2_skipped: true, economy_mode: true`.
set -euo pipefail
SCRIPT_FILE="$(realpath -e "${BASH_SOURCE[0]}")"
SCRIPT_DIR="$(dirname "$SCRIPT_FILE")"

W="${1:-}"
if [[ -z "$W" ]]; then echo "usage: chain-next.sh <workdir>" >&2; exit 2; fi
ATTEMPT="${NAIA_Q_ATTEMPT:-q1}"
UNIT="${NAIA_Q_UNIT:-manual}"
NOW="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

write_json_atomic() {
  local target="$1"
  local tmp="${target}.tmp.$$"
  shift
  "$@" "$tmp"
  mv -f "$tmp" "$target"
}

write_q_entered() {
  ENT_ATT="$ATTEMPT" ENT_UNIT="$UNIT" ENT_PID="$$" ENT_NOW="$NOW" node -e '
    const fs = require("fs");
    const obj = {
      attempt_id: process.env.ENT_ATT,
      unit: process.env.ENT_UNIT,
      pid: Number(process.env.ENT_PID),
      entered_at: process.env.ENT_NOW,
    };
    fs.writeFileSync(process.argv[1], JSON.stringify(obj, null, 2) + "\n");
  ' "$1"
}

write_q_waiting() {
  local reason="$1"
  local out="$2"
  W_ATT="$ATTEMPT" W_REASON="$reason" W_NOW="$(date -u +%Y-%m-%dT%H:%M:%SZ)" node -e '
    const fs = require("fs");
    const obj = {
      schema: 2,
      attempt_id: process.env.W_ATT,
      state: "WAITING",
      reason: process.env.W_REASON,
      waiting_at: process.env.W_NOW,
    };
    fs.writeFileSync(process.argv[1], JSON.stringify(obj, null, 2) + "\n");
  ' "$out"
}

write_json_atomic "$W/.q-entered.json" write_q_entered

if "$SCRIPT_DIR/r429.sh" is "$W" >/dev/null 2>&1; then
  write_json_atomic "$W/.q-waiting.json" write_q_waiting "rate_limit_429"
  echo "result: blocked state=WAITING reason=rate_limit_429"
  exit 0
fi

if [[ ! -f "$W/.done" ]] || ! head -n1 "$W/.done" | grep -qE '^exit 0([[:space:]]|$)'; then
  write_json_atomic "$W/.q-waiting.json" write_q_waiting "w_not_succeeded"
  echo "result: blocked state=WAITING reason=w_not_succeeded"
  exit 0
fi

rm -f "$W/.q-waiting.json"

SLUG="$(basename "$W")"
REVIEWER_CMD="${NAIA_REVIEW_CMD:-}"
if [[ -z "$REVIEWER_CMD" ]]; then
  echo "result: blocked reason=NO_REVIEW_CMD" >&2
  exit 4
fi

GEN="${NAIA_GEN:-1}"
STAGE=""; ROLE="${NAIA_ROLE:-}"; CARD_ID="${NAIA_CARD_ID:-}"; CARD_ATTEMPT_ID="${NAIA_CARD_ATTEMPT_ID:-}"
LEDGER_DIR=""; REPO_DIR="${NAIA_REPO_DIR:-}"; BASE_REF="${NAIA_BASE_REF:-}"
UI_CHANGED="${NAIA_UI_CHANGED:-}"; BROWSER_UT="${NAIA_BROWSER_UT:-}"; BROWSER_UT_EVIDENCE="${NAIA_BROWSER_UT_EVIDENCE:-}"
if [[ -f "$W/.launch/meta.json" ]]; then
  META_JSON="$(M_PATH="$W/.launch/meta.json" node -e '
    const fs = require("fs");
    try {
      const m = JSON.parse(fs.readFileSync(process.env.M_PATH, "utf8"));
      process.stdout.write(JSON.stringify({
        stage: m.stage || "",
        role: m.role || "",
        card_id: m.card_id || "",
        attempt_id: m.attempt_id || "",
        ledger_dir: m.ledger_dir || "",
        repo_dir: m.repo_dir || "",
        base_ref: m.base_ref || "",
        ui_changed: m.ui_changed === true || String(m.ui_changed || "").toLowerCase() === "true" ? "true" : "",
        browser_ut: m.browser_ut === true || String(m.browser_ut || "").toLowerCase() === "true" ? "true" : "",
        browser_ut_evidence: m.browser_ut_evidence || "",
      }));
    } catch { process.stdout.write("{}"); }
  ')"
  read_m() { printf '%s' "$META_JSON" | K="$1" node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const o=JSON.parse(s);process.stdout.write(String(o[process.env.K]??""));})'; }
  STAGE="$(read_m stage)"
  [[ -n "$ROLE" ]] || ROLE="$(read_m role)"
  [[ -n "$CARD_ID" ]] || CARD_ID="$(read_m card_id)"
  [[ -n "$CARD_ATTEMPT_ID" ]] || CARD_ATTEMPT_ID="$(read_m attempt_id)"
  LEDGER_DIR="$(read_m ledger_dir)"
  [[ -n "$REPO_DIR" ]] || REPO_DIR="$(read_m repo_dir)"
  [[ -n "$BASE_REF" ]] || BASE_REF="$(read_m base_ref)"
  [[ -n "$UI_CHANGED" ]] || UI_CHANGED="$(read_m ui_changed)"
  [[ -n "$BROWSER_UT" ]] || BROWSER_UT="$(read_m browser_ut)"
  [[ -n "$BROWSER_UT_EVIDENCE" ]] || BROWSER_UT_EVIDENCE="$(read_m browser_ut_evidence)"
fi
LEDGER_DIR="${LEDGER_DIR:-${NAIA_WORK_LEDGER_DIR:-/var/lib/nextain-ax-portal/work-ledger}}"
CARD_ATTEMPT_ID="${CARD_ATTEMPT_ID:-w1}"
if [[ -z "$REPO_DIR" && -d "$W/repo/.git" ]]; then
  REPO_DIR="$W/repo"
fi

rm -f "$W/.review-verdict-fail.json"

write_review_fail_marker() {
  local stg="$1" rsn="$2" rdir="$3"
  local tmp_f="$W/.review-verdict-fail.json.tmp.$$"
  RF_ATT="$ATTEMPT" RF_STG="$stg" RF_RSN="$rsn" RF_DIR="$rdir" RF_NOW="$(date -u +%Y-%m-%dT%H:%M:%SZ)" node -e '
    const fs = require("fs");
    const obj = {
      schema: 2,
      attempt_id: process.env.RF_ATT,
      stage: process.env.RF_STG,
      reason: process.env.RF_RSN,
      review_dir: process.env.RF_DIR || null,
      failed_at: process.env.RF_NOW,
    };
    fs.writeFileSync(process.argv[1], JSON.stringify(obj, null, 2) + "\n");
  ' "$tmp_f"
  mv -f "$tmp_f" "$W/.review-verdict-fail.json"
}

# Enforce deterministic diff/workspace policy (dirty workspace, --no-renames,
# protected paths, fix <=3 files, impl >=8 upgrade) when a git repo or file list is present.
if [[ -n "$REPO_DIR" || -n "${NAIA_DIFF_FILES:-}" ]]; then
  DIFF_ARGS=(check-diff-policy --stage "${STAGE:-impl}")
  if [[ -n "$REPO_DIR" ]]; then DIFF_ARGS+=(--repo-dir "$REPO_DIR"); fi
  if [[ -n "$BASE_REF" ]]; then DIFF_ARGS+=(--base-ref "$BASE_REF"); fi
  if [[ -n "${NAIA_DIFF_FILES:-}" ]]; then DIFF_ARGS+=(--files "$NAIA_DIFF_FILES"); fi
  if [[ -n "${NAIA_EXPECTED_WORKSPACE_SHA:-}" ]]; then DIFF_ARGS+=(--expected-workspace-sha "$NAIA_EXPECTED_WORKSPACE_SHA"); fi
  DIFF_JSON=""
  if ! DIFF_JSON="$(node "$SCRIPT_DIR/pipeline-core.mjs" "${DIFF_ARGS[@]}" 2>/dev/null)"; then
    DIFF_CODE="$(printf '%s' "$DIFF_JSON" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(String(JSON.parse(s).code||"DIFF_POLICY_FAILED"));}catch{process.stdout.write("DIFF_POLICY_FAILED");}})')"
    write_review_fail_marker "diff-policy" "diff_policy_failed" ""
    echo "result: failed stage=diff-policy code=$DIFF_CODE"
    exit 1
  fi
  DIFF_HEAD="$(printf '%s' "$DIFF_JSON" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(String(JSON.parse(s).head_sha||""));}catch{}})')"
  DIFF_WSHA="$(printf '%s' "$DIFF_JSON" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(String(JSON.parse(s).workspace_sha256||""));}catch{}})')"
  DIFF_UPG="$(printf '%s' "$DIFF_JSON" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(String(JSON.parse(s).upgraded===true?"1":"0"));}catch{process.stdout.write("0");}})')"
  if [[ -n "$DIFF_HEAD" && -z "${NAIA_REVIEWED_SHA:-}" ]]; then export NAIA_REVIEWED_SHA="$DIFF_HEAD"; fi
  if [[ -n "$DIFF_WSHA" ]]; then export NAIA_WORKSPACE_SHA="$DIFF_WSHA"; fi
  if [[ "$DIFF_UPG" == "1" ]]; then export NAIA_REVIEW_UPGRADED="1"; fi
  export NAIA_DIFF_POLICY_CHECKED="1"
fi

if [[ "$STAGE" == "design" ]]; then
  LOOP_JSON="$(node "$SCRIPT_DIR/pipeline-core.mjs" evaluate-design-loop --gen "$GEN")"
  LOOP_DECISION="$(printf '%s' "$LOOP_JSON" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{process.stdout.write(String(JSON.parse(s).decision||"continue"));})')"
  if [[ "$LOOP_DECISION" == "escalate" ]]; then
    CAP_TMP="$W/.design-loop-capped.json.tmp.$$"
    printf '%s\n' "$LOOP_JSON" > "$CAP_TMP"
    mv -f "$CAP_TMP" "$W/.design-loop-capped.json"
    write_review_fail_marker "design" "design_loop_capped" ""
    echo "result: blocked state=design_loop_capped gen=$GEN"
    exit 1
  fi
fi

set -f
read -r -a RC_ARGS <<< "$REVIEWER_CMD"
set +f

COMMON_ARGS=(
  --slug "$SLUG"
  --gen "$GEN"
  --attempt 1
  --work-root "$(dirname "$W")"
  --work-dir "$W"
  --ledger-dir "$LEDGER_DIR"
)
if [[ -n "$ROLE" ]]; then COMMON_ARGS+=(--role "$ROLE"); fi
if [[ -n "$CARD_ID" ]]; then COMMON_ARGS+=(--card-id "$CARD_ID"); fi
if [[ -n "$CARD_ATTEMPT_ID" ]]; then COMMON_ARGS+=(--card-attempt-id "$CARD_ATTEMPT_ID"); fi
if [[ -n "$STAGE" ]]; then COMMON_ARGS+=(--stage "$STAGE"); fi
if [[ "$UI_CHANGED" == "true" || "$UI_CHANGED" == "1" ]]; then COMMON_ARGS+=(--ui-changed); fi
if [[ "$BROWSER_UT" == "true" || "$BROWSER_UT" == "1" ]]; then COMMON_ARGS+=(--browser-ut); fi
if [[ -n "$BROWSER_UT_EVIDENCE" ]]; then COMMON_ARGS+=(--browser-ut-evidence "$BROWSER_UT_EVIDENCE"); fi

handle_deterministic_spawn_fail() {
  local stg="$1" rdir="$2"
  local rcpt="$rdir/.receipt.json"
  [[ -f "$rcpt" ]] || return 1
  local raw_reason
  raw_reason="$(R_PATH="$rcpt" node -e '
    const fs = require("fs");
    try {
      const r = JSON.parse(fs.readFileSync(process.env.R_PATH, "utf8"));
      if (Number(r.reviewer_exit) === 0 && typeof r.reason === "string") {
        process.stdout.write(r.reason);
      }
    } catch {}
  ')"
  case "$raw_reason" in
    BROWSER_UT_EVIDENCE_MISSING)
      write_review_fail_marker "$stg" "browser_ut_evidence_missing" "$rdir"
      echo "result: failed stage=$stg reason=BROWSER_UT_EVIDENCE_MISSING"
      return 0
      ;;
    BROWSER_UT_GATE_FAILED)
      write_review_fail_marker "$stg" "browser_ut_gate_failed" "$rdir"
      echo "result: failed stage=$stg reason=BROWSER_UT_GATE_FAILED"
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

R1_DIR="$(dirname "$W")/rv-$SLUG-g$GEN-r1-a1"
rm -f "$R1_DIR/.receipt.json"
if ! "$SCRIPT_DIR/review-spawn.sh" "${COMMON_ARGS[@]}" --round 1 --reviewer-cmd "${RC_ARGS[@]}"; then
  if ! handle_deterministic_spawn_fail "r1" "$R1_DIR"; then
    echo "result: failed stage=r1"
  fi
  exit 1
fi
R1_VERDICT="$(head -n1 "$R1_DIR/review.md" | sed -E 's/^verdict:[[:space:]]*//I;s/[[:space:]]*$//')"
if [[ "$R1_VERDICT" != "PASS" ]]; then
  write_review_fail_marker "r1" "review_verdict_fail" "$R1_DIR"
  echo "result: failed stage=r1 verdict=$R1_VERDICT"
  exit 1
fi

# Economy mode (NAIA_ECONOMY_MODE=1): skip r2 on a clean, small r1 PASS.
# ALL conditions must hold; anything missing or uncertain falls through to
# the normal r2 below (fail-closed).
if [[ "${NAIA_ECONOMY_MODE:-0}" == "1" ]]; then
  ECONOMY_MAX_LINES="${NAIA_ECONOMY_MAX_LINES:-250}"
  ECONOMY_ELIGIBLE=0
  if [[ "${NAIA_REVIEW_UPGRADED:-0}" != "1" ]] \
    && [[ "$STAGE" == "impl" || "$STAGE" == "fix" ]] \
    && [[ "$UI_CHANGED" != "true" && "$UI_CHANGED" != "1" ]]; then
    ECONOMY_BLOCKERS="unknown"
    if [[ -f "$R1_DIR/.r1-findings.json" ]]; then
      ECONOMY_BLOCKERS="$(R1F="$R1_DIR/.r1-findings.json" node -e '
        const fs = require("fs");
        try {
          const j = JSON.parse(fs.readFileSync(process.env.R1F, "utf8"));
          const b = Array.isArray(j.blockers) ? j.blockers : (Array.isArray(j.r1_blockers) ? j.r1_blockers : null);
          process.stdout.write(b === null ? "unknown" : String(b.length));
        } catch { process.stdout.write("unknown"); }
      ' 2>/dev/null || echo "unknown")"
    fi
    if [[ "$ECONOMY_BLOCKERS" == "0" ]] \
      && [[ -n "${REPO_DIR:-}" && -n "${BASE_REF:-}" && -d "$REPO_DIR/.git" ]] \
      && [[ -n "${ROLE:-}" && -n "${CARD_ID:-}" && -n "${CARD_ATTEMPT_ID:-}" && -n "${LEDGER_DIR:-}" ]]; then
      if ECON_DIFF="$(git -C "$REPO_DIR" diff --numstat "${BASE_REF}..HEAD" 2>/dev/null)"; then
        ECONOMY_LINES="$(printf '%s' "$ECON_DIFF" | awk '{a+=$1; b+=$2} END {print (a+b)+0}')"
        if [[ "$ECONOMY_LINES" =~ ^[0-9]+$ ]] && [[ "$ECONOMY_LINES" -le "$ECONOMY_MAX_LINES" ]]; then
          ECONOMY_ELIGIBLE=1
        fi
      fi
    fi
  fi
  if [[ "$ECONOMY_ELIGIBLE" == "1" ]]; then
    ECON_ORIGIN_SHA="${NAIA_ORIGIN_SHA:-}"
    if [[ -z "$ECON_ORIGIN_SHA" && -f "$W/.origin-verified.json" ]]; then
      ECON_ORIGIN_SHA="$(ORIGIN_V="$W/.origin-verified.json" node -e 'const fs=require("fs");try{const o=JSON.parse(fs.readFileSync(process.env.ORIGIN_V,"utf8"));process.stdout.write(String(o.origin_sha256||""));}catch{}')"
    fi
    ECON_ORIGIN_SHA="${ECON_ORIGIN_SHA:-unknown}"
    ECON_REVIEWED_SHA="${NAIA_REVIEWED_SHA:-$GEN}"
    if node "$SCRIPT_DIR/pipeline-core.mjs" write-receipt \
      --ledger-dir "$LEDGER_DIR" \
      --role "$ROLE" \
      --card-id "$CARD_ID" \
      --attempt-id "$CARD_ATTEMPT_ID" \
      --work-dir "$W" \
      --reviewed-sha "$ECON_REVIEWED_SHA" \
      --origin-sha256 "$ECON_ORIGIN_SHA" \
      --scope-mode "${NAIA_SCOPE_MODE:-full}" \
      --verdict PASS >/dev/null; then
      ECON_TMP="$W/.review-chain.done.tmp.$$"
      C_ATT="$ATTEMPT" C_R1="$R1_DIR" C_NOW="$(date -u +%Y-%m-%dT%H:%M:%SZ)" node -e '
        const fs = require("fs");
        const obj = {
          schema: 2,
          attempt_id: process.env.C_ATT,
          r1_dir: process.env.C_R1,
          r2_dir: null,
          r2_skipped: true,
          economy_mode: true,
          verdict: "PASS",
          done_at: process.env.C_NOW,
        };
        fs.writeFileSync(process.argv[1], JSON.stringify(obj, null, 2) + "\n");
      ' "$ECON_TMP"
      mv -f "$ECON_TMP" "$W/.review-chain.done"
      echo "result: done verdict=PASS economy_r2_skipped=1"
      exit 0
    fi
    # Receipt publish failed: fall through to normal r2 (fail-closed).
  fi
fi

R2_EXTRA=()
if [[ -f "$W/.r2-findings.json" ]]; then
  R2_EXTRA+=(--r2-findings "$W/.r2-findings.json")
elif [[ -f "$R1_DIR/.r1-findings.json" ]]; then
  R2_EXTRA+=(--r2-findings "$R1_DIR/.r1-findings.json")
fi

R2_DIR="$(dirname "$W")/rv-$SLUG-g$GEN-r2-a1"
rm -f "$R2_DIR/.receipt.json"
if ! "$SCRIPT_DIR/review-spawn.sh" "${COMMON_ARGS[@]}" --round 2 "${R2_EXTRA[@]}" --write-shared-receipt --reviewer-cmd "${RC_ARGS[@]}"; then
  if ! handle_deterministic_spawn_fail "r2" "$R2_DIR"; then
    echo "result: failed stage=r2"
  fi
  exit 1
fi
R2_VERDICT="$(head -n1 "$R2_DIR/review.md" | sed -E 's/^verdict:[[:space:]]*//I;s/[[:space:]]*$//')"
if [[ "$R2_VERDICT" != "PASS" ]]; then
  write_review_fail_marker "r2" "review_verdict_fail" "$R2_DIR"
  echo "result: failed stage=r2 verdict=$R2_VERDICT"
  exit 1
fi

CHAIN_TMP="$W/.review-chain.done.tmp.$$"
C_ATT="$ATTEMPT" C_R1="$R1_DIR" C_R2="$R2_DIR" C_NOW="$(date -u +%Y-%m-%dT%H:%M:%SZ)" node -e '
  const fs = require("fs");
  const obj = {
    schema: 2,
    attempt_id: process.env.C_ATT,
    r1_dir: process.env.C_R1,
    r2_dir: process.env.C_R2,
    verdict: "PASS",
    done_at: process.env.C_NOW,
  };
  fs.writeFileSync(process.argv[1], JSON.stringify(obj, null, 2) + "\n");
' "$CHAIN_TMP"
mv -f "$CHAIN_TMP" "$W/.review-chain.done"

echo "result: done verdict=PASS"
exit 0
