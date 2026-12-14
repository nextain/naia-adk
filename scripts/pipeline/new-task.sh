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
[[ "$ROLE" =~ ^[A-Za-z0-9_-]+$ ]] || reject "invalid header: role must contain only letters, digits, underscore, or hyphen"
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
META_TMP="$W/.launch/.meta.json.tmp.$$"
META_OUT="$W/.launch/meta.json"
META_NOW="$NOW" META_ROLE="$ROLE" META_NAME="$WORK_ID" META_TITLE="$TITLE" META_STAGE="$STAGE" META_CARD="$CARD" META_WORK_DIR="$W" node -e 'const fs=require("fs"); const o={schema:2,created_at:process.env.META_NOW,role:process.env.META_ROLE,name:process.env.META_NAME,title:process.env.META_TITLE,stage:process.env.META_STAGE,card_id:process.env.META_CARD,origin_work_dir:process.env.META_WORK_DIR}; fs.writeFileSync(process.argv[1],JSON.stringify(o,null,2)+"\n");' "$META_TMP"
mv -f "$META_TMP" "$META_OUT"

ENVELOPE="$INBOX_DIR/wait-v2/$WORK_ID.json"
if [[ ! -f "$ENVELOPE" ]]; then
  ENVELOPE_TMP="$INBOX_DIR/wait-v2/.${WORK_ID}.json.tmp.$$"
  ENV_NOW="$NOW" ENV_WORK_ID="$WORK_ID" ENV_ROLE="$ROLE" ENV_CARD="$CARD" ENV_STAGE="$STAGE" ENV_EVENT_KEY="$EVENT_KEY" ENV_WORK_DIR="$W" node -e 'const fs=require("fs"); const o={schema:2,work_id:process.env.ENV_WORK_ID,role:process.env.ENV_ROLE,card_id:process.env.ENV_CARD,stage:process.env.ENV_STAGE,event_key:process.env.ENV_EVENT_KEY,work_dir:process.env.ENV_WORK_DIR,w_attempt:"w1",q_attempt:"q1",w_failures:0,q_failures:0,created_at:process.env.ENV_NOW}; fs.writeFileSync(process.argv[1],JSON.stringify(o,null,2)+"\n");' "$ENVELOPE_TMP"
  mv -f "$ENVELOPE_TMP" "$ENVELOPE"
fi

UNIT="naia-pipeline-w-$WORK_ID"
if [[ "$DRY_RUN" == "1" || "${NAIA_NO_SYSTEMD:-0}" == "1" ]]; then
  echo "result: done work_id=$WORK_ID state=NOT_SUBMITTED"
  exit 0
fi
systemd-run --user --unit="$UNIT" --description="naia-pipeline attempt_id=w1 role=$ROLE kind=w" /bin/bash "$W/run.sh"
echo "result: done work_id=$WORK_ID state=SUBMITTED unit=$UNIT"
