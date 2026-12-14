#!/usr/bin/env bash
# chain-next.sh - run the q unit: review chain after a successful w unit.
#
# Entry records `$W/.q-entered.json` first. The shared 429 pre-check
# (`r429.sh is $W`) runs BEFORE any `.done` (`^exit 0`) read: a rate-limited
# w never opens review. Only a non-429 `exit 0` w proceeds to r1/r2 review
# rounds (via review-spawn.sh); the final verdict is recorded in
# `$W/.review-chain.done` and the exit code propagates to the caller.
# w failures are never retried here - only new-task-v2-sweep retries w.
set -euo pipefail
SCRIPT_FILE="$(realpath -e "${BASH_SOURCE[0]}")"
SCRIPT_DIR="$(dirname "$SCRIPT_FILE")"

W="${1:-}"
if [[ -z "$W" ]]; then echo "usage: chain-next.sh <workdir>" >&2; exit 2; fi
ATTEMPT="${NAIA_Q_ATTEMPT:-q1}"
UNIT="${NAIA_Q_UNIT:-manual}"

NOW="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
cat > "$W/.q-entered.json" <<EOF
{
  "attempt_id": "$ATTEMPT",
  "unit": "$UNIT",
  "pid": $$,
  "entered_at": "$NOW"
}
EOF

if "$SCRIPT_DIR/r429.sh" is "$W" >/dev/null 2>&1; then
  echo "result: blocked state=WAITING reason=rate_limit_429"
  exit 0
fi

if [[ ! -f "$W/.done" ]] || ! head -n1 "$W/.done" | grep -q '^exit 0'; then
  echo "result: blocked state=WAITING reason=w_not_succeeded"
  exit 0
fi

SLUG="$(basename "$W")"
REVIEWER_CMD="${NAIA_REVIEW_CMD:-}"
if [[ -z "$REVIEWER_CMD" ]]; then
  echo "result: blocked reason=NO_REVIEW_CMD" >&2
  exit 4
fi

GEN="${NAIA_GEN:-1}"
set -f
read -r -a RC_ARGS <<< "$REVIEWER_CMD"
set +f
if ! "$SCRIPT_DIR/review-spawn.sh" --slug "$SLUG" --gen "$GEN" --round 1 --attempt 1 \
    --work-root "$(dirname "$W")" --reviewer-cmd "${RC_ARGS[@]}"; then
  echo "result: failed stage=r1"
  exit 1
fi
R1_DIR="$(dirname "$W")/rv-$SLUG-g$GEN-r1-a1"
R1_VERDICT="$(head -n1 "$R1_DIR/review.md" | sed -E 's/^verdict:[[:space:]]*//I;s/[[:space:]]*$//')"
if [[ "$R1_VERDICT" != "PASS" ]]; then
  echo "result: failed stage=r1 verdict=$R1_VERDICT"
  exit 1
fi

if ! "$SCRIPT_DIR/review-spawn.sh" --slug "$SLUG" --gen "$GEN" --round 2 --attempt 1 \
    --work-root "$(dirname "$W")" --reviewer-cmd "${RC_ARGS[@]}"; then
  echo "result: failed stage=r2"
  exit 1
fi
R2_DIR="$(dirname "$W")/rv-$SLUG-g$GEN-r2-a1"
R2_VERDICT="$(head -n1 "$R2_DIR/review.md" | sed -E 's/^verdict:[[:space:]]*//I;s/[[:space:]]*$//')"
if [[ "$R2_VERDICT" != "PASS" ]]; then
  echo "result: failed stage=r2 verdict=$R2_VERDICT"
  exit 1
fi

cat > "$W/.review-chain.done" <<EOF
{
  "schema": 2,
  "attempt_id": "$ATTEMPT",
  "r1_dir": "$R1_DIR",
  "r2_dir": "$R2_DIR",
  "verdict": "PASS",
  "done_at": "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
}
EOF
echo "result: done verdict=PASS"
exit 0
