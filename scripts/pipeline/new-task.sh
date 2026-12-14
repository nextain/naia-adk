#!/usr/bin/env bash
# new-task.sh - submit one v2 brief to the upstream pipeline.
#
# Required brief headers: `format: v2`, `stage: design|impl|fix|deploy`,
# `origin: <source>`, `role: <role>`, `card_id: <id>` (+ stage extras, see
# pipeline-core.mjs parseBrief). A brief missing them is moved to
# `inbox/rejected/` with a `.why` file and an owner wake line.
#
# On success this script records `$WORK_ROOT/<work_id>/.launch/meta.json`
# (`schema: 2`, deterministic `work_id = w-<role>-work-<sha16>`) and publishes
# `inbox-v2/wait-v2/<work_id>.json`. Submission uses systemd-run unless
# NAIA_NO_SYSTEMD=1 (tests) or --dry-run.
set -euo pipefail
SCRIPT_FILE="$(realpath -e "${BASH_SOURCE[0]}")"
SCRIPT_DIR="$(dirname "$SCRIPT_FILE")"

BRIEF=""; WORK_ROOT=""; INBOX_DIR=""; DRY_RUN=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --brief) BRIEF="${2:-}"; shift 2 ;;
    --work-root) WORK_ROOT="${2:-}"; shift 2 ;;
    --inbox-dir) INBOX_DIR="${2:-}"; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    *) echo "usage: new-task.sh --brief <file> --work-root <dir> [--inbox-dir <dir>] [--dry-run]" >&2; exit 2 ;;
  esac
done
if [[ -z "$BRIEF" || -z "$WORK_ROOT" ]]; then
  echo "usage: new-task.sh --brief <file> --work-root <dir> [--inbox-dir <dir>] [--dry-run]" >&2
  exit 2
fi
INBOX_DIR="${INBOX_DIR:-$WORK_ROOT/inbox-v2}"

header() {
  grep -m1 -i -E "^$1[[:space:]]*:" "$BRIEF" | sed -E "s/^[^:]*:[[:space:]]*//;s/[[:space:]]*$//" || true
}

reject() {
  local reason="$1"
  mkdir -p "$WORK_ROOT/inbox/rejected"
  local base
  base="$(basename "$BRIEF")"
  cp "$BRIEF" "$WORK_ROOT/inbox/rejected/$base"
  echo "$reason" > "$WORK_ROOT/inbox/rejected/$base.why"
  echo "result: blocked reason=$reason wake=owner"
  exit 3
}

[[ -f "$BRIEF" ]] || reject "BRIEF_NOT_FOUND"
[[ "$(header format)" == "v2" ]] || reject "missing or invalid header: format: v2 is required"
STAGE="$(header stage)"
case "$STAGE" in design|impl|fix|deploy) : ;; *) reject "missing or invalid header: stage must be design|impl|fix|deploy" ;; esac
[[ -n "$(header origin)" ]] || reject "missing header: origin is required"
ROLE="$(header role)"
CARD="$(header card_id)"
[[ -n "$ROLE" && -n "$CARD" ]] || reject "missing header: role and card_id are required"
case "$STAGE" in
  design)
    imp="$(header importance)"
    [[ "$imp" == "normal" || "$imp" == "high" ]] || reject "stage: design requires importance: normal|high"
    ;;
  impl)
    [[ -n "$(header design)" ]] || reject "stage: impl requires design: <origin-ref>"
    ;;
  fix)
    [[ -n "$(header analysis)" ]] || reject "stage: fix requires analysis: <existing-behavior-analysis>"
    ;;
  deploy)
    for k in env commit source_work runner; do
      [[ -n "$(header "$k")" ]] || reject "stage: deploy requires header: $k"
    done
    ;;
esac

EVENT_KEY="work-$(printf '%s' "$ROLE:$CARD" | sha256sum | cut -c1-16)"
WORK_ID="w-$ROLE-$EVENT_KEY"
W="$WORK_ROOT/$WORK_ID"
mkdir -p "$W/.launch" "$INBOX_DIR/wait-v2"

NOW="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
TITLE="$(header title)"
cat > "$W/.launch/meta.json" <<EOF
{
  "schema": 2,
  "created_at": "$NOW",
  "role": "$ROLE",
  "name": "$WORK_ID",
  "title": "$TITLE",
  "stage": "$STAGE",
  "card_id": "$CARD",
  "origin_work_dir": "$W"
}
EOF

ENVELOPE="$INBOX_DIR/wait-v2/$WORK_ID.json"
if [[ ! -f "$ENVELOPE" ]]; then
  cat > "$ENVELOPE" <<EOF
{
  "schema": 2,
  "work_id": "$WORK_ID",
  "role": "$ROLE",
  "card_id": "$CARD",
  "stage": "$STAGE",
  "event_key": "$EVENT_KEY",
  "work_dir": "$W",
  "w_attempt": "w1",
  "q_attempt": "q1",
  "w_failures": 0,
  "q_failures": 0,
  "created_at": "$NOW"
}
EOF
fi

UNIT="naia-pipeline-w-$WORK_ID"
if [[ "$DRY_RUN" == "1" || "${NAIA_NO_SYSTEMD:-0}" == "1" ]]; then
  echo "result: done work_id=$WORK_ID state=NOT_SUBMITTED"
  exit 0
fi
systemd-run --user --unit="$UNIT" --description="naia-pipeline attempt_id=$WORK_ID role=$ROLE kind=w" /bin/bash "$W/run.sh"
echo "result: done work_id=$WORK_ID state=SUBMITTED unit=$UNIT"
