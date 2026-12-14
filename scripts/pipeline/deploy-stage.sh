#!/usr/bin/env bash
# deploy-stage.sh - commit-only prod deploy gate + runner invocation.
#
# The upstream engine dispatches `env: prod` only: any other env, an
# unregistered runner, a runner/env mismatch, a source-commit mismatch, or a
# missing/mismatched live prod approval receipt fails CLOSED before the runner
# is invoked (zero dev calls, zero runner calls on any rejection).
# On READY the runner command runs; success requires exit 0 and
# `SUCCESS commit=<commit>` on stdout, then `$W/.deploy-receipt.json` records
# the deployment.
set -euo pipefail
SCRIPT_FILE="$(realpath -e "${BASH_SOURCE[0]}")"
SCRIPT_DIR="$(dirname "$SCRIPT_FILE")"

BRIEF=""; RUNNERS=""; RECEIPT=""; APPROVAL=""; WORKDIR=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --brief) BRIEF="${2:-}"; shift 2 ;;
    --runners) RUNNERS="${2:-}"; shift 2 ;;
    --receipt) RECEIPT="${2:-}"; shift 2 ;;
    --approval) APPROVAL="${2:-}"; shift 2 ;;
    --workdir) WORKDIR="${2:-}"; shift 2 ;;
    *) echo "usage: deploy-stage.sh --brief <file> --runners <json> --receipt <json> [--approval <json|null>] --workdir <dir>" >&2; exit 2 ;;
  esac
done
if [[ -z "$BRIEF" || -z "$RUNNERS" || -z "$RECEIPT" || -z "$WORKDIR" ]]; then
  echo "usage: deploy-stage.sh --brief <file> --runners <json> --receipt <json> [--approval <json|null>] --workdir <dir>" >&2
  exit 2
fi

VALID="$(BRIEF_PATH="$BRIEF" RUNNERS_PATH="$RUNNERS" RECEIPT_PATH="$RECEIPT" APPROVAL_PATH="$APPROVAL" CORE_DIR="$SCRIPT_DIR" /usr/bin/env node -e '
const fs = require("fs");
const path = require("path");
(async () => {
  const core = await import(path.join(process.env.CORE_DIR, "pipeline-core.mjs"));
  const text = fs.readFileSync(process.env.BRIEF_PATH, "utf8");
  const parsed = core.parseBrief(text);
  if (!parsed.ok) { console.log(JSON.stringify({ status: "REJECT", code: "BRIEF_INVALID", detail: parsed.errors.join("; ") })); return; }
  const runners = JSON.parse(fs.readFileSync(process.env.RUNNERS_PATH, "utf8"));
  const receipt = JSON.parse(fs.readFileSync(process.env.RECEIPT_PATH, "utf8"));
  const approval = process.env.APPROVAL_PATH ? JSON.parse(fs.readFileSync(process.env.APPROVAL_PATH, "utf8")) : null;
  const verdict = core.validateDeployRequest({ brief: parsed.brief, runners, sourceReceipt: receipt, approval });
  if (!verdict.ok) { console.log(JSON.stringify({ status: "REJECT", code: verdict.code })); return; }
  const spec = runners[parsed.brief.runner];
  console.log(JSON.stringify({ status: "READY", code: verdict.code, commit: parsed.brief.commit, cmd: spec.cmd, runner: parsed.brief.runner }));
})();
')"
STATUS="$(printf '%s' "$VALID" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).status))')"
if [[ "$STATUS" != "READY" ]]; then
  CODE="$(printf '%s' "$VALID" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).code))')"
  echo "result: failed code=$CODE"
  exit 1
fi
COMMIT="$(printf '%s' "$VALID" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).commit))')"
RUNNER_NAME="$(printf '%s' "$VALID" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).runner))')"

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
cat > "$WORKDIR/.deploy-receipt.json" <<EOF
{
  "schema": 2,
  "env": "prod",
  "runner": "$RUNNER_NAME",
  "deployed_commit": "$COMMIT",
  "deployed_at": "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
}
EOF
echo "result: done env=prod runner=$RUNNER_NAME commit=$COMMIT"
