#!/usr/bin/env bash
# deploy-stage.sh - commit-only deploy gate (dev + prod) + runner invocation.
#
# Delegates validation to `pipeline-core.mjs validate-deploy`:
#  - Allows valid `env: dev` deploys when runner `allowed_env === "dev"`
#  - Enforces runner allowlist (`NAIA_DEPLOY_ALLOWED_RUNNERS` / `--allowed-runners`)
#    and wrapper-proof non-deploy command rejection (`sudo /bin/cat`, `env true`)
#  - For `env: prod`: ALWAYS requires `ledgerDir`, `role`, `source_work` with
#    canonical schema-2 `PASS` receipt binding (fails closed with
#    `NON_CANONICAL_RECEIPT_PATH`), 3-way approval match, and live AX approval
#    verification (`liveApprovalVerified === true`, fails closed with
#    `APPROVAL_UNVERIFIED` when messenger API URL/token is missing or unreachable).
# On READY the runner command runs; success requires exit 0 and
# `SUCCESS commit=<commit>` on stdout, then `$W/.deploy-receipt.json` is
# written atomically via Node JSON.
set -euo pipefail
SCRIPT_FILE="$(realpath -e "${BASH_SOURCE[0]}")"
SCRIPT_DIR="$(dirname "$SCRIPT_FILE")"

BRIEF=""; RUNNERS=""; RECEIPT=""; APPROVAL=""; WORKDIR=""
LEDGER_DIR=""; ROLE=""; ATTEMPT=""; APPROVAL_API_URL=""; APPROVAL_TOKEN=""; ALLOWED_RUNNERS=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --brief) BRIEF="${2:-}"; shift 2 ;;
    --runners) RUNNERS="${2:-}"; shift 2 ;;
    --receipt) RECEIPT="${2:-}"; shift 2 ;;
    --approval) APPROVAL="${2:-}"; shift 2 ;;
    --workdir) WORKDIR="${2:-}"; shift 2 ;;
    --ledger-dir) LEDGER_DIR="${2:-}"; shift 2 ;;
    --role) ROLE="${2:-}"; shift 2 ;;
    --attempt) ATTEMPT="${2:-}"; shift 2 ;;
    --approval-api-url) APPROVAL_API_URL="${2:-}"; shift 2 ;;
    --approval-token) APPROVAL_TOKEN="${2:-}"; shift 2 ;;
    --allowed-runners) ALLOWED_RUNNERS="${2:-}"; shift 2 ;;
    *) echo "usage: deploy-stage.sh --brief <file> --runners <json> [--receipt <json>] [--approval <json|null>] --workdir <dir> [--ledger-dir <dir>] [--role <r>] [--attempt <a>] [--approval-api-url <url>] [--approval-token <tok>] [--allowed-runners <csv>]" >&2; exit 2 ;;
  esac
done
if [[ -z "$BRIEF" || -z "$RUNNERS" || -z "$WORKDIR" ]]; then
  echo "usage: deploy-stage.sh --brief <file> --runners <json> [--receipt <json>] [--approval <json|null>] --workdir <dir>" >&2
  exit 2
fi

VAL_ARGS=(validate-deploy --brief "$BRIEF" --runners "$RUNNERS")
if [[ -n "$RECEIPT" ]]; then VAL_ARGS+=(--receipt "$RECEIPT"); fi
if [[ -n "$APPROVAL" ]]; then VAL_ARGS+=(--approval "$APPROVAL"); fi
if [[ -n "$LEDGER_DIR" ]]; then VAL_ARGS+=(--ledger-dir "$LEDGER_DIR"); fi
if [[ -n "$ROLE" ]]; then VAL_ARGS+=(--role "$ROLE"); fi
if [[ -n "$ATTEMPT" ]]; then VAL_ARGS+=(--attempt "$ATTEMPT"); fi
if [[ -n "$APPROVAL_API_URL" ]]; then VAL_ARGS+=(--approval-api-url "$APPROVAL_API_URL"); fi
if [[ -n "$APPROVAL_TOKEN" ]]; then VAL_ARGS+=(--approval-token "$APPROVAL_TOKEN"); fi
if [[ -n "$ALLOWED_RUNNERS" ]]; then VAL_ARGS+=(--allowed-runners "$ALLOWED_RUNNERS"); fi

VALID=""
if ! VALID="$(node "$SCRIPT_DIR/pipeline-core.mjs" "${VAL_ARGS[@]}")"; then
  CODE="$(printf '%s' "$VALID" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(String(JSON.parse(s).code||"DEPLOY_REJECTED"));}catch{process.stdout.write("DEPLOY_REJECTED");}})')"
  echo "result: failed code=$CODE"
  exit 1
fi

STATUS="$(printf '%s' "$VALID" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).status))')"
if [[ "$STATUS" != "READY" ]]; then
  CODE="$(printf '%s' "$VALID" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).code))')"
  echo "result: failed code=$CODE"
  exit 1
fi

DEPLOY_ENV="$(printf '%s' "$VALID" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).env))')"
COMMIT="$(printf '%s' "$VALID" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).commit))')"
RUNNER_NAME="$(printf '%s' "$VALID" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).runner))')"

mkdir -p "$WORKDIR"
OUT="$WORKDIR/deploy.out"
mapfile -t CMD < <(printf '%s' "$VALID" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).cmd.join("\n")))')
if ! "${CMD[@]}" > "$OUT" 2>&1; then
  echo "result: failed code=RUNNER_NONZERO runner=$RUNNER_NAME"
  exit 1
fi
if ! grep -q "SUCCESS commit=$COMMIT" "$OUT"; then
  echo "result: failed code=RUNNER_NO_SUCCESS_MARKER runner=$RUNNER_NAME"
  exit 1
fi

RCPT_TMP="$WORKDIR/.deploy-receipt.json.tmp.$$"
D_ENV="$DEPLOY_ENV" D_RUNNER="$RUNNER_NAME" D_COMMIT="$COMMIT" D_NOW="$(date -u +%Y-%m-%dT%H:%M:%SZ)" node -e '
  const fs = require("fs");
  const obj = {
    schema: 2,
    env: process.env.D_ENV,
    runner: process.env.D_RUNNER,
    deployed_commit: process.env.D_COMMIT,
    deployed_at: process.env.D_NOW,
  };
  fs.writeFileSync(process.argv[1], JSON.stringify(obj, null, 2) + "\n");
' "$RCPT_TMP"
mv -f "$RCPT_TMP" "$WORKDIR/.deploy-receipt.json"
echo "result: done env=$DEPLOY_ENV runner=$RUNNER_NAME commit=$COMMIT"
