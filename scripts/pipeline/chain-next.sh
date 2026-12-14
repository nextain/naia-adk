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
STAGE=""
if [[ -f "$W/.launch/meta.json" ]]; then
  STAGE="$(M_PATH="$W/.launch/meta.json" node -e 'const fs=require("fs");try{process.stdout.write(String(JSON.parse(fs.readFileSync(process.env.M_PATH,"utf8")).stage||""));}catch{}')"
fi

if [[ "$STAGE" == "design" ]]; then
  LOOP_JSON="$(node "$SCRIPT_DIR/pipeline-core.mjs" evaluate-design-loop --gen "$GEN")"
  LOOP_DECISION="$(printf '%s' "$LOOP_JSON" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{process.stdout.write(String(JSON.parse(s).decision||"continue"));})')"
  if [[ "$LOOP_DECISION" == "escalate" ]]; then
    CAP_TMP="$W/.design-loop-capped.json.tmp.$$"
    printf '%s\n' "$LOOP_JSON" > "$CAP_TMP"
    mv -f "$CAP_TMP" "$W/.design-loop-capped.json"
    echo "result: blocked state=design_loop_capped gen=$GEN"
    exit 1
  fi
fi

set -f
read -r -a RC_ARGS <<< "$REVIEWER_CMD"
set +f

COMMON_ARGS=(--slug "$SLUG" --gen "$GEN" --attempt 1 --work-root "$(dirname "$W")" --work-dir "$W")
if [[ -n "$STAGE" ]]; then COMMON_ARGS+=(--stage "$STAGE"); fi

if ! "$SCRIPT_DIR/review-spawn.sh" "${COMMON_ARGS[@]}" --round 1 --reviewer-cmd "${RC_ARGS[@]}"; then
  echo "result: failed stage=r1"
  exit 1
fi
R1_DIR="$(dirname "$W")/rv-$SLUG-g$GEN-r1-a1"
R1_VERDICT="$(head -n1 "$R1_DIR/review.md" | sed -E 's/^verdict:[[:space:]]*//I;s/[[:space:]]*$//')"
if [[ "$R1_VERDICT" != "PASS" ]]; then
  echo "result: failed stage=r1 verdict=$R1_VERDICT"
  exit 1
fi

if ! "$SCRIPT_DIR/review-spawn.sh" "${COMMON_ARGS[@]}" --round 2 --write-shared-receipt --reviewer-cmd "${RC_ARGS[@]}"; then
  echo "result: failed stage=r2"
  exit 1
fi
R2_DIR="$(dirname "$W")/rv-$SLUG-g$GEN-r2-a1"
R2_VERDICT="$(head -n1 "$R2_DIR/review.md" | sed -E 's/^verdict:[[:space:]]*//I;s/[[:space:]]*$//')"
if [[ "$R2_VERDICT" != "PASS" ]]; then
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
