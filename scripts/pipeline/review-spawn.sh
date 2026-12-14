#!/usr/bin/env bash
# review-spawn.sh - run one deterministic review attempt.
#
# Creates `$WORK_ROOT/rv-<slug>-g<gen>-r<round>-a<attempt>` with `.expected.json`,
# executes the reviewer command with the prompt file, fails CLOSED when reviewer
# exit code is non-zero (NEVER writes `verdict: PASS` or exits 0 on RC != 0),
# parses/adjudicates verdicts via `pipeline-core.mjs`, and atomically writes
# `.receipt.json` (plus the canonical schema-2 shared receipt under
# `NAIA_WORK_LEDGER_DIR/receipts/<role>/rcpt-<sha24>.json` on final PASS).
set -euo pipefail
SCRIPT_FILE="$(realpath -e "${BASH_SOURCE[0]}")"
SCRIPT_DIR="$(dirname "$SCRIPT_FILE")"

SLUG=""; GEN=""; ROUND=""; ATTEMPT=""; WORK_ROOT=""
STAGE=""; ROLE="${NAIA_ROLE:-}"; CARD_ID="${NAIA_CARD_ID:-}"; CARD_ATTEMPT_ID="${NAIA_CARD_ATTEMPT_ID:-}"
WORK_DIR=""; LEDGER_DIR="${NAIA_WORK_LEDGER_DIR:-}"; SCOPE_MODE="${NAIA_SCOPE_MODE:-full}"
R2_FINDINGS=""; WRITE_SHARED=0
REVIEWER=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --slug) SLUG="${2:-}"; shift 2 ;;
    --gen) GEN="${2:-}"; shift 2 ;;
    --round) ROUND="${2:-}"; shift 2 ;;
    --attempt) ATTEMPT="${2:-}"; shift 2 ;;
    --work-root) WORK_ROOT="${2:-}"; shift 2 ;;
    --stage) STAGE="${2:-}"; shift 2 ;;
    --role) ROLE="${2:-}"; shift 2 ;;
    --card-id) CARD_ID="${2:-}"; shift 2 ;;
    --card-attempt-id) CARD_ATTEMPT_ID="${2:-}"; shift 2 ;;
    --work-dir) WORK_DIR="${2:-}"; shift 2 ;;
    --ledger-dir) LEDGER_DIR="${2:-}"; shift 2 ;;
    --scope-mode) SCOPE_MODE="${2:-}"; shift 2 ;;
    --r2-findings) R2_FINDINGS="${2:-}"; shift 2 ;;
    --write-shared-receipt) WRITE_SHARED=1; shift ;;
    --reviewer-cmd) shift; while [[ $# -gt 0 ]]; do REVIEWER+=("$1"); shift; done ;;
    *) echo "usage: review-spawn.sh --slug S --gen N --round 1|2 --attempt A --work-root D [options] --reviewer-cmd <cmd...>" >&2; exit 2 ;;
  esac
done
if [[ -z "$SLUG" || -z "$GEN" || -z "$ROUND" || -z "$ATTEMPT" || -z "$WORK_ROOT" || ${#REVIEWER[@]} -eq 0 ]]; then
  echo "usage: review-spawn.sh --slug S --gen N --round 1|2 --attempt A --work-root D [options] --reviewer-cmd <cmd...>" >&2
  exit 2
fi
if [[ "$ROUND" != "1" && "$ROUND" != "2" ]]; then
  echo "result: failed reason=ROUND_MUST_BE_1_OR_2" >&2
  exit 2
fi

WORK_DIR="${WORK_DIR:-$WORK_ROOT/$SLUG}"
META_FILE="$WORK_DIR/.launch/meta.json"
if [[ -f "$META_FILE" ]]; then
  META_EXTRACTED="$(META_FILE="$META_FILE" node -e '
    const fs = require("fs");
    try {
      const m = JSON.parse(fs.readFileSync(process.env.META_FILE, "utf8"));
      process.stdout.write(JSON.stringify({
        stage: m.stage || "",
        role: m.role || "",
        card_id: m.card_id || "",
        attempt_id: m.attempt_id || "",
      }));
    } catch { process.stdout.write("{}"); }
  ')"
  read_meta() { printf '%s' "$META_EXTRACTED" | K="$1" node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const o=JSON.parse(s);process.stdout.write(String(o[process.env.K]??""));})'; }
  [[ -n "$STAGE" ]] || STAGE="$(read_meta stage)"
  [[ -n "$ROLE" ]] || ROLE="$(read_meta role)"
  [[ -n "$CARD_ID" ]] || CARD_ID="$(read_meta card_id)"
  [[ -n "$CARD_ATTEMPT_ID" ]] || CARD_ATTEMPT_ID="$(read_meta attempt_id)"
fi

ORIGIN_SHA="${NAIA_ORIGIN_SHA:-}"
if [[ -z "$ORIGIN_SHA" && -f "$WORK_DIR/.origin-verified.json" ]]; then
  ORIGIN_SHA="$(ORIGIN_V="$WORK_DIR/.origin-verified.json" node -e 'const fs=require("fs");try{const o=JSON.parse(fs.readFileSync(process.env.ORIGIN_V,"utf8"));process.stdout.write(String(o.origin_sha256||""));}catch{}')"
fi
ORIGIN_SHA="${ORIGIN_SHA:-unknown}"

RV_DIR="$WORK_ROOT/rv-$SLUG-g$GEN-r$ROUND-a$ATTEMPT"
mkdir -p "$RV_DIR"
ATTEMPT_ID="a$ATTEMPT"
CARD_ATTEMPT_ID="${CARD_ATTEMPT_ID:-$ATTEMPT_ID}"
REVIEWED_SHA="${NAIA_REVIEWED_SHA:-$GEN}"

EXP_TMP="$RV_DIR/.expected.json.tmp.$$"
EXP_ATT="$ATTEMPT_ID" EXP_SHA="$REVIEWED_SHA" EXP_ORIG="$ORIGIN_SHA" EXP_ROUND="$ROUND" EXP_GEN="$GEN" EXP_STAGE="$STAGE" node -e '
  const fs = require("fs");
  const obj = {
    schema: 2,
    attempt_id: process.env.EXP_ATT,
    reviewed_sha: process.env.EXP_SHA,
    origin_sha256: process.env.EXP_ORIG,
    origin_sha: process.env.EXP_ORIG,
    round: Number(process.env.EXP_ROUND),
    generation: Number(process.env.EXP_GEN),
    stage: process.env.EXP_STAGE || null,
  };
  fs.writeFileSync(process.argv[1], JSON.stringify(obj, null, 2) + "\n");
' "$EXP_TMP"
mv -f "$EXP_TMP" "$RV_DIR/.expected.json"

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

VERDICT="UNKNOWN"
REASON=""

# FAIL CLOSED on non-zero reviewer exit code: never write PASS or exit 0.
if [[ "$RC" -ne 0 ]]; then
  VERDICT="FAIL"
  REASON="REVIEWER_NONZERO_EXIT"
else
  if [[ "$STAGE" == "design" ]]; then
    ADJ_JSON="$(node "$SCRIPT_DIR/pipeline-core.mjs" adjudicate-design --file "$OUT" || true)"
    VERDICT="$(printf '%s' "$ADJ_JSON" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);process.stdout.write(String(j.verdict||"UNKNOWN"));}catch{process.stdout.write("UNKNOWN");}})')"
    REASON="$(printf '%s' "$ADJ_JSON" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);process.stdout.write(String(j.reason||""));}catch{}})')"
  else
    V_JSON="$(node "$SCRIPT_DIR/pipeline-core.mjs" verdict --file "$OUT" || true)"
    VERDICT="$(printf '%s' "$V_JSON" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);process.stdout.write(String(j.verdict||"UNKNOWN"));}catch{process.stdout.write("UNKNOWN");}})')"
  fi

  if [[ "$ROUND" == "2" && -n "$R2_FINDINGS" && -f "$R2_FINDINGS" ]]; then
    R2_JSON="$(node "$SCRIPT_DIR/pipeline-core.mjs" check-r2-scope --file "$R2_FINDINGS" || true)"
    VERDICT="$(printf '%s' "$R2_JSON" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);process.stdout.write(String(j.verdict||"FAIL"));}catch{process.stdout.write("FAIL");}})')"
    REASON="$(printf '%s' "$R2_JSON" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);process.stdout.write(String(j.reason||""));}catch{}})')"
  fi
fi

{
  echo "verdict: $VERDICT"
  echo ""
  cat "$OUT"
} > "$OUT.tmp.$$" && mv -f "$OUT.tmp.$$" "$OUT"

NOW="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
RCPT_TMP="$RV_DIR/.receipt.json.tmp.$$"
R_ATT="$ATTEMPT_ID" R_CARD_ATT="$CARD_ATTEMPT_ID" R_ROLE="$ROLE" R_CARD="$CARD_ID" R_SHA="$REVIEWED_SHA" R_ORIG="$ORIGIN_SHA" R_SCOPE="$SCOPE_MODE" R_VERD="$VERDICT" R_RC="$RC" R_REASON="$REASON" R_NOW="$NOW" node -e '
  const fs = require("fs");
  const obj = {
    schema: 2,
    role: process.env.R_ROLE || null,
    card_id: process.env.R_CARD || null,
    attempt_id: process.env.R_ATT,
    card_attempt_id: process.env.R_CARD_ATT,
    reviewed_sha: process.env.R_SHA,
    origin_sha256: process.env.R_ORIG,
    origin_sha: process.env.R_ORIG,
    scope_mode: process.env.R_SCOPE || "full",
    verdict: process.env.R_VERD,
    verdict_first_line: "verdict: " + process.env.R_VERD,
    reviewer_exit: Number(process.env.R_RC),
    verified_at: process.env.R_NOW,
    ...(process.env.R_REASON ? { reason: process.env.R_REASON } : {}),
  };
  fs.writeFileSync(process.argv[1], JSON.stringify(obj, null, 2) + "\n");
' "$RCPT_TMP"
mv -f "$RCPT_TMP" "$RV_DIR/.receipt.json"

if [[ "$RC" -ne 0 ]]; then
  echo "result: failed dir=$RV_DIR verdict=FAIL reason=REVIEWER_NONZERO_EXIT reviewer_exit=$RC"
  exit 1
fi
if [[ "$VERDICT" == "UNKNOWN" ]]; then
  echo "result: failed dir=$RV_DIR reason=UNPARSEABLE_VERDICT"
  exit 1
fi

# Publish canonical schema-2 verified receipt on final PASS when ledger context is present.
if [[ "$VERDICT" == "PASS" && ( "$WRITE_SHARED" == "1" || "$ROUND" == "2" ) ]]; then
  if [[ -n "$LEDGER_DIR" && -n "$ROLE" && -n "$CARD_ID" ]]; then
    node "$SCRIPT_DIR/pipeline-core.mjs" write-receipt \
      --ledger-dir "$LEDGER_DIR" \
      --role "$ROLE" \
      --card-id "$CARD_ID" \
      --attempt-id "$CARD_ATTEMPT_ID" \
      --work-dir "$WORK_DIR" \
      --reviewed-sha "$REVIEWED_SHA" \
      --origin-sha256 "$ORIGIN_SHA" \
      --scope-mode "$SCOPE_MODE" \
      --verdict PASS >/dev/null
  fi
fi

echo "result: done dir=$RV_DIR verdict=$VERDICT attempt=$ATTEMPT_ID"
exit 0
