#!/usr/bin/env bash
# review-spawn.sh - run one deterministic review attempt.
#
# Creates `$WORK_ROOT/rv-<slug>-g<gen>-r<round>-a<attempt>` with `.expected.json`
# (attempt_id, reviewed_sha, origin_sha), executes the reviewer command with the
# prompt file, and writes `.receipt.json` whose first line is the verdict
# (`verdict: PASS|FAIL`). A receipt whose attempt_id, sha, or policy fields do
# not match the active expectation is rejected (generation increments,
# consecutive passes reset - enforced by the caller via pipeline-core).
set -euo pipefail
SCRIPT_FILE="$(realpath -e "${BASH_SOURCE[0]}")"
SCRIPT_DIR="$(dirname "$SCRIPT_FILE")"

SLUG=""; GEN=""; ROUND=""; ATTEMPT=""; WORK_ROOT=""; REVIEWER=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --slug) SLUG="${2:-}"; shift 2 ;;
    --gen) GEN="${2:-}"; shift 2 ;;
    --round) ROUND="${2:-}"; shift 2 ;;
    --attempt) ATTEMPT="${2:-}"; shift 2 ;;
    --work-root) WORK_ROOT="${2:-}"; shift 2 ;;
    --reviewer-cmd) shift; while [[ $# -gt 0 ]]; do REVIEWER+=("$1"); shift; done ;;
    *) echo "usage: review-spawn.sh --slug S --gen N --round 1|2 --attempt A --work-root D --reviewer-cmd <cmd...>" >&2; exit 2 ;;
  esac
done
if [[ -z "$SLUG" || -z "$GEN" || -z "$ROUND" || -z "$ATTEMPT" || -z "$WORK_ROOT" || ${#REVIEWER[@]} -eq 0 ]]; then
  echo "usage: review-spawn.sh --slug S --gen N --round 1|2 --attempt A --work-root D --reviewer-cmd <cmd...>" >&2
  exit 2
fi
if [[ "$ROUND" != "1" && "$ROUND" != "2" ]]; then
  echo "result: failed reason=ROUND_MUST_BE_1_OR_2" >&2
  exit 2
fi

RV_DIR="$WORK_ROOT/rv-$SLUG-g$GEN-r$ROUND-a$ATTEMPT"
mkdir -p "$RV_DIR"
ATTEMPT_ID="a$ATTEMPT"
REVIEWED_SHA="${NAIA_REVIEWED_SHA:-$GEN}"
ORIGIN_SHA="${NAIA_ORIGIN_SHA:-unknown}"
cat > "$RV_DIR/.expected.json" <<EOF
{
  "schema": 2,
  "attempt_id": "$ATTEMPT_ID",
  "reviewed_sha": "$REVIEWED_SHA",
  "origin_sha": "$ORIGIN_SHA",
  "round": $ROUND,
  "generation": $GEN
}
EOF

PROMPT="$RV_DIR/prompt.md"
{
  echo "# review prompt: $SLUG generation $GEN round $ROUND attempt $ATTEMPT"
  echo ""
  echo "Targets (in priority order): ORIGIN.md, ORIGIN-FULL.md, git diff,"
  echo "raw test and browser UT logs. RESULT.md is a builder claim, not evidence."
  if [[ "$ROUND" == "2" ]]; then
    echo ""
    echo "SCOPE LOCK (r2): FAIL only on BLOCKER findings already in r1 scope or"
    echo "r1-fix inconsistency. Novel speculative findings are IMPL_NOTE only."
  fi
} > "$PROMPT"

OUT="$RV_DIR/review.md"
if "${REVIEWER[@]}" "$PROMPT" "$RV_DIR" > "$OUT" 2> "$RV_DIR/reviewer.stderr"; then
  RC=0
else
  RC=$?
fi
FIRST_LINE="$(grep -m1 -v '^[[:space:]]*$' "$OUT" || true)"
VERDICT="UNKNOWN"
if echo "$FIRST_LINE" | grep -qiE '^(verdict|result)[[:space:]]*:[[:space:]]*PASS'; then VERDICT="PASS"; fi
if echo "$FIRST_LINE" | grep -qiE '^(verdict|result)[[:space:]]*:[[:space:]]*FAIL'; then VERDICT="FAIL"; fi

{
  echo "verdict: $VERDICT"
  echo ""
  cat "$OUT"
} > "$OUT.tmp" && mv "$OUT.tmp" "$OUT"

cat > "$RV_DIR/.receipt.json" <<EOF
{
  "schema": 2,
  "attempt_id": "$ATTEMPT_ID",
  "reviewed_sha": "$REVIEWED_SHA",
  "origin_sha": "$ORIGIN_SHA",
  "verdict_first_line": "verdict: $VERDICT",
  "reviewer_exit": $RC
}
EOF

if [[ "$VERDICT" == "UNKNOWN" ]]; then
  echo "result: failed dir=$RV_DIR reason=UNPARSEABLE_VERDICT"
  exit 1
fi
echo "result: done dir=$RV_DIR verdict=$VERDICT attempt=$ATTEMPT_ID"
exit 0
