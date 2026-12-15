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
WORK_DIR=""; LEDGER_DIR=""; SCOPE_MODE="${NAIA_SCOPE_MODE:-full}"
REVIEW_MODE="${NAIA_REVIEW_MODE:-}"
R2_FINDINGS=""; WRITE_SHARED=0
UI_CHANGED="${NAIA_UI_CHANGED:-}"; BROWSER_UT="${NAIA_BROWSER_UT:-}"; BROWSER_UT_EVIDENCE="${NAIA_BROWSER_UT_EVIDENCE:-}"
REPO_DIR="${NAIA_REPO_DIR:-}"; BASE_REF="${NAIA_BASE_REF:-}"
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
    --blind) REVIEW_MODE="blind"; shift ;;
    --review-mode) REVIEW_MODE="${2:-}"; shift 2 ;;
    --r2-findings) R2_FINDINGS="${2:-}"; shift 2 ;;
    --ui-changed) UI_CHANGED="true"; shift ;;
    --browser-ut) BROWSER_UT="true"; shift ;;
    --browser-ut-evidence) BROWSER_UT_EVIDENCE="${2:-}"; shift 2 ;;
    --repo-dir) REPO_DIR="${2:-}"; shift 2 ;;
    --base-ref) BASE_REF="${2:-}"; shift 2 ;;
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
        ledger_dir: m.ledger_dir || "",
        repo_dir: m.repo_dir || "",
        base_ref: m.base_ref || "",
        ui_changed: m.ui_changed === true || String(m.ui_changed || "").toLowerCase() === "true" ? "true" : "",
        browser_ut: m.browser_ut === true || String(m.browser_ut || "").toLowerCase() === "true" ? "true" : "",
        browser_ut_evidence: m.browser_ut_evidence || "",
        review_mode: m.review_mode || "",
      }));
    } catch { process.stdout.write("{}"); }
  ')"
  read_meta() { printf '%s' "$META_EXTRACTED" | K="$1" node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const o=JSON.parse(s);process.stdout.write(String(o[process.env.K]??""));})'; }
  [[ -n "$STAGE" ]] || STAGE="$(read_meta stage)"
  [[ -n "$ROLE" ]] || ROLE="$(read_meta role)"
  [[ -n "$CARD_ID" ]] || CARD_ID="$(read_meta card_id)"
  [[ -n "$CARD_ATTEMPT_ID" ]] || CARD_ATTEMPT_ID="$(read_meta attempt_id)"
  [[ -n "$LEDGER_DIR" ]] || LEDGER_DIR="$(read_meta ledger_dir)"
  [[ -n "$REPO_DIR" ]] || REPO_DIR="$(read_meta repo_dir)"
  [[ -n "$BASE_REF" ]] || BASE_REF="$(read_meta base_ref)"
  [[ -n "$UI_CHANGED" ]] || UI_CHANGED="$(read_meta ui_changed)"
  [[ -n "$BROWSER_UT" ]] || BROWSER_UT="$(read_meta browser_ut)"
  [[ -n "$BROWSER_UT_EVIDENCE" ]] || BROWSER_UT_EVIDENCE="$(read_meta browser_ut_evidence)"
  [[ -n "$REVIEW_MODE" ]] || REVIEW_MODE="$(read_meta review_mode)"
fi
REVIEW_MODE="${REVIEW_MODE:-standard}"
if [[ "$REVIEW_MODE" != "standard" && "$REVIEW_MODE" != "blind" ]]; then
  echo "result: failed reason=INVALID_REVIEW_MODE" >&2
  exit 2
fi
LEDGER_DIR="${LEDGER_DIR:-${NAIA_WORK_LEDGER_DIR:-/var/lib/nextain-ax-portal/work-ledger}}"

if [[ "${NAIA_DIFF_POLICY_CHECKED:-0}" != "1" && ( -n "$REPO_DIR" || -n "${NAIA_DIFF_FILES:-}" ) ]]; then
  DIFF_ARGS=(check-diff-policy --stage "${STAGE:-impl}")
  if [[ -n "$REPO_DIR" ]]; then DIFF_ARGS+=(--repo-dir "$REPO_DIR"); fi
  if [[ -n "$BASE_REF" ]]; then DIFF_ARGS+=(--base-ref "$BASE_REF"); fi
  if [[ -n "${NAIA_DIFF_FILES:-}" ]]; then DIFF_ARGS+=(--files "$NAIA_DIFF_FILES"); fi
  if [[ -n "${NAIA_EXPECTED_WORKSPACE_SHA:-}" ]]; then DIFF_ARGS+=(--expected-workspace-sha "$NAIA_EXPECTED_WORKSPACE_SHA"); fi
  DIFF_JSON=""
  if ! DIFF_JSON="$(node "$SCRIPT_DIR/pipeline-core.mjs" "${DIFF_ARGS[@]}" 2>/dev/null)"; then
    DIFF_CODE="$(printf '%s' "$DIFF_JSON" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(String(JSON.parse(s).code||"DIFF_POLICY_FAILED"));}catch{process.stdout.write("DIFF_POLICY_FAILED");}})')"
    echo "result: failed reason=$DIFF_CODE"
    exit 1
  fi
  DIFF_HEAD="$(printf '%s' "$DIFF_JSON" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(String(JSON.parse(s).head_sha||""));}catch{}})')"
  DIFF_WSHA="$(printf '%s' "$DIFF_JSON" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(String(JSON.parse(s).workspace_sha256||""));}catch{}})')"
  DIFF_UPG="$(printf '%s' "$DIFF_JSON" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(String(JSON.parse(s).upgraded===true?"1":"0"));}catch{process.stdout.write("0");}})')"
  if [[ -n "$DIFF_HEAD" && -z "${NAIA_REVIEWED_SHA:-}" ]]; then export NAIA_REVIEWED_SHA="$DIFF_HEAD"; fi
  if [[ -n "$DIFF_WSHA" ]]; then export NAIA_WORKSPACE_SHA="$DIFF_WSHA"; fi
  if [[ "$DIFF_UPG" == "1" ]]; then export NAIA_REVIEW_UPGRADED="1"; fi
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
EXP_ATT="$ATTEMPT_ID" EXP_SHA="$REVIEWED_SHA" EXP_ORIG="$ORIGIN_SHA" EXP_ROUND="$ROUND" EXP_GEN="$GEN" EXP_STAGE="$STAGE" EXP_WSHA="${NAIA_WORKSPACE_SHA:-}" EXP_UPG="${NAIA_REVIEW_UPGRADED:-0}" EXP_RMODE="$REVIEW_MODE" node -e '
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
    review_mode: process.env.EXP_RMODE || "standard",
    ...(process.env.EXP_WSHA ? { workspace_sha256: process.env.EXP_WSHA } : {}),
    review_upgraded: process.env.EXP_UPG === "1",
  };
  fs.writeFileSync(process.argv[1], JSON.stringify(obj, null, 2) + "\n");
' "$EXP_TMP"
mv -f "$EXP_TMP" "$RV_DIR/.expected.json"

PROMPT="$RV_DIR/review-prompt.md"
PROMPT_ARGS=(
  build-review-prompt
  --work-dir "$WORK_DIR"
  --slug "$SLUG"
  --gen "$GEN"
  --round "$ROUND"
  --attempt "$ATTEMPT"
  --review-mode "$REVIEW_MODE"
  --out "$PROMPT"
)
if [[ -n "$REPO_DIR" ]]; then PROMPT_ARGS+=(--repo-dir "$REPO_DIR"); fi
if [[ -n "$BASE_REF" ]]; then PROMPT_ARGS+=(--base-ref "$BASE_REF"); fi
node "$SCRIPT_DIR/pipeline-core.mjs" "${PROMPT_ARGS[@]}"
cp -f "$PROMPT" "$RV_DIR/prompt.md"

OUT="$RV_DIR/review.md"
if "${REVIEWER[@]}" "$PROMPT" "$RV_DIR" > "$OUT" 2> "$RV_DIR/reviewer.stderr"; then
  RC=0
else
  RC=$?
fi

VERDICT="UNKNOWN"
REASON=""
R2_SCOPE_CHECKED="0"
BROWSER_UT_CHECKED="0"
PARSED_JSON="{}"

# FAIL CLOSED on non-zero reviewer exit code: never write PASS or exit 0.
if [[ "$RC" -ne 0 ]]; then
  VERDICT="FAIL"
  REASON="REVIEWER_NONZERO_EXIT"
else
  if [[ "$STAGE" == "design" ]]; then
    ADJ_JSON="$(node "$SCRIPT_DIR/pipeline-core.mjs" adjudicate-design --file "$OUT" || true)"
    PARSED_JSON="$ADJ_JSON"
    VERDICT="$(printf '%s' "$ADJ_JSON" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);process.stdout.write(String(j.verdict||"UNKNOWN"));}catch{process.stdout.write("UNKNOWN");}})')"
    REASON="$(printf '%s' "$ADJ_JSON" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);process.stdout.write(String(j.reason||""));}catch{}})')"
  else
    V_JSON="$(node "$SCRIPT_DIR/pipeline-core.mjs" verdict --file "$OUT" || true)"
    PARSED_JSON="$V_JSON"
    VERDICT="$(printf '%s' "$V_JSON" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);process.stdout.write(String(j.verdict||"UNKNOWN"));}catch{process.stdout.write("UNKNOWN");}})')"
  fi

  if [[ "$ROUND" == "1" ]]; then
    R1F_TMP="$RV_DIR/.r1-findings.json.tmp.$$"
    P_JSON="$PARSED_JSON" P_VERD="$VERDICT" node -e '
      const fs = require("fs");
      let p = {};
      try { p = JSON.parse(process.env.P_JSON || "{}"); } catch {}
      const blockers = Array.isArray(p.blockers) ? p.blockers : (Array.isArray(p.parsed?.blockers) ? p.parsed.blockers : []);
      const implNotes = Array.isArray(p.implNotes) ? p.implNotes : (Array.isArray(p.forwardedNotes) ? p.forwardedNotes : (Array.isArray(p.parsed?.implNotes) ? p.parsed.implNotes : []));
      fs.writeFileSync(process.argv[1], JSON.stringify({
        schema: 2,
        round: 1,
        verdict: process.env.P_VERD,
        r1_blockers: blockers,
        r1_impl_notes: implNotes,
      }, null, 2) + "\n");
    ' "$R1F_TMP"
    mv -f "$R1F_TMP" "$RV_DIR/.r1-findings.json"
  fi

  if [[ "$ROUND" == "2" && -n "$R2_FINDINGS" && -f "$R2_FINDINGS" ]]; then
    R2_SCOPE_CHECKED="1"
    R2_PAYLOAD_TMP="$RV_DIR/.r2-scope-input.json.tmp.$$"
    R2_SRC="$R2_FINDINGS" P_JSON="$PARSED_JSON" P_VERD="$VERDICT" node -e '
      const fs = require("fs");
      const src = JSON.parse(fs.readFileSync(process.env.R2_SRC, "utf8"));
      if (Array.isArray(src.findings) || typeof src.r1FixConsistent === "boolean") {
        fs.writeFileSync(process.argv[1], JSON.stringify(src, null, 2) + "\n");
        process.exit(0);
      }
      let p = {};
      try { p = JSON.parse(process.env.P_JSON || "{}"); } catch {}
      const r2Blockers = Array.isArray(p.blockers) ? p.blockers : (Array.isArray(p.parsed?.blockers) ? p.parsed.blockers : []);
      const r2Notes = Array.isArray(p.implNotes) ? p.implNotes : (Array.isArray(p.forwardedNotes) ? p.forwardedNotes : (Array.isArray(p.parsed?.implNotes) ? p.parsed.implNotes : []));
      const norm = (s) => String(s || "").trim().toLowerCase().replace(/\s+/g, " ");
      const r1Set = new Set((Array.isArray(src.r1_blockers) ? src.r1_blockers : []).map(norm));
      const findings = [];
      r2Blockers.forEach((b, idx) => {
        findings.push({ id: `r2-b-${idx + 1}`, text: b, severity: "BLOCKER", inR1Scope: r1Set.has(norm(b)) });
      });
      r2Notes.forEach((n, idx) => {
        findings.push({ id: `r2-n-${idx + 1}`, text: n, severity: "IMPL_NOTE", inR1Scope: false });
      });
      const bareFail = process.env.P_VERD === "FAIL" && r2Blockers.length === 0 && r2Notes.length === 0;
      fs.writeFileSync(process.argv[1], JSON.stringify({ r1FixConsistent: !bareFail, findings }, null, 2) + "\n");
    ' "$R2_PAYLOAD_TMP"
    mv -f "$R2_PAYLOAD_TMP" "$RV_DIR/.r2-scope-input.json"
    R2_JSON="$(node "$SCRIPT_DIR/pipeline-core.mjs" check-r2-scope --file "$RV_DIR/.r2-scope-input.json" || true)"
    VERDICT="$(printf '%s' "$R2_JSON" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);process.stdout.write(String(j.verdict||"FAIL"));}catch{process.stdout.write("FAIL");}})')"
    REASON="$(printf '%s' "$R2_JSON" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);process.stdout.write(String(j.reason||""));}catch{}})')"
  fi

  # Enforce browser-ut-gate.mjs before approving final PASS when UI changed or browser_ut is required.
  if [[ "$VERDICT" == "PASS" && ( "$WRITE_SHARED" == "1" || "$ROUND" == "2" ) ]]; then
    if [[ "$UI_CHANGED" == "true" || "$UI_CHANGED" == "1" || "$BROWSER_UT" == "true" || "$BROWSER_UT" == "1" ]]; then
      BROWSER_UT_CHECKED="1"
      EVIDENCE_PATH="${BROWSER_UT_EVIDENCE:-$WORK_DIR/browser-ut-evidence.json}"
      if [[ ! -f "$EVIDENCE_PATH" ]]; then
        VERDICT="FAIL"
        REASON="BROWSER_UT_EVIDENCE_MISSING"
      elif ! node "$SCRIPT_DIR/browser-ut-gate.mjs" --evidence "$EVIDENCE_PATH" > "$RV_DIR/browser-ut-gate.out" 2>&1; then
        VERDICT="FAIL"
        REASON="BROWSER_UT_GATE_FAILED"
      fi
    fi
  fi
fi

{
  echo "verdict: $VERDICT"
  echo ""
  cat "$OUT"
} > "$OUT.tmp.$$" && mv -f "$OUT.tmp.$$" "$OUT"

NOW="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
RCPT_TMP="$RV_DIR/.receipt.json.tmp.$$"
R_ATT="$ATTEMPT_ID" R_CARD_ATT="$CARD_ATTEMPT_ID" R_ROLE="$ROLE" R_CARD="$CARD_ID" R_SHA="$REVIEWED_SHA" R_ORIG="$ORIGIN_SHA" R_SCOPE="$SCOPE_MODE" R_RMODE="$REVIEW_MODE" R_VERD="$VERDICT" R_RC="$RC" R_REASON="$REASON" R_NOW="$NOW" R_R2C="$R2_SCOPE_CHECKED" R_BUTC="$BROWSER_UT_CHECKED" R_WSHA="${NAIA_WORKSPACE_SHA:-}" node -e '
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
    ...(process.env.R_WSHA ? { workspace_sha256: process.env.R_WSHA } : {}),
    scope_mode: process.env.R_SCOPE || "full",
    review_mode: process.env.R_RMODE || "standard",
    verdict: process.env.R_VERD,
    verdict_first_line: "verdict: " + process.env.R_VERD,
    reviewer_exit: Number(process.env.R_RC),
    r2_scope_checked: process.env.R_R2C === "1",
    browser_ut_checked: process.env.R_BUTC === "1",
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
if [[ "$REASON" == "BROWSER_UT_EVIDENCE_MISSING" || "$REASON" == "BROWSER_UT_GATE_FAILED" ]]; then
  echo "result: failed dir=$RV_DIR verdict=FAIL reason=$REASON"
  exit 1
fi

# Publish canonical schema-2 verified receipt on final PASS; NEVER silently skip.
if [[ "$VERDICT" == "PASS" && ( "$WRITE_SHARED" == "1" || "$ROUND" == "2" ) ]]; then
  if [[ -z "$LEDGER_DIR" || -z "$ROLE" || -z "$CARD_ID" || -z "$CARD_ATTEMPT_ID" ]]; then
    echo "result: failed dir=$RV_DIR reason=RECEIPT_CONTEXT_MISSING" >&2
    exit 1
  fi
  if ! node "$SCRIPT_DIR/pipeline-core.mjs" write-receipt \
    --ledger-dir "$LEDGER_DIR" \
    --role "$ROLE" \
    --card-id "$CARD_ID" \
    --attempt-id "$CARD_ATTEMPT_ID" \
    --work-dir "$WORK_DIR" \
    --reviewed-sha "$REVIEWED_SHA" \
    --origin-sha256 "$ORIGIN_SHA" \
    --scope-mode "$SCOPE_MODE" \
    --verdict PASS >/dev/null; then
    echo "result: failed dir=$RV_DIR reason=RECEIPT_PUBLISH_FAILED" >&2
    exit 1
  fi
fi

echo "result: done dir=$RV_DIR verdict=$VERDICT attempt=$ATTEMPT_ID"
exit 0
