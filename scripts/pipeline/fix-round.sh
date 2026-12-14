#!/usr/bin/env bash
# fix-round.sh - open the deterministic child fix round for a parent work dir.
#
# The child number is derived from the parent (parent fx number + 1; a plain
# work dir is generation 0, so its child is fx1) and the child work id is
# fixed: `w-<role>-fx<child>-<sha16(parent_work_dir)>`. Under the inbox lock
# the parent processes exactly one of three branches, in order:
#   1. terminal preserved: inbox-v2/failed/<child>.json or
#      <child_dir>/.pipeline-terminal.json exists -> keep the terminal result.
#   2. in-flight reuse: wait-v2/<child>.json or started/<child>.json exists ->
#      reuse the existing child envelope (no duplicate spawn).
#   3. fresh register: publish wait-v2/<child>.json once, then record
#      .child-fix-envelope.json + .review-chain.done.
# `--plan` prints the branch decision without side effects.
set -euo pipefail
SCRIPT_FILE="$(realpath -e "${BASH_SOURCE[0]}")"
SCRIPT_DIR="$(dirname "$SCRIPT_FILE")"

PARENT=""; ROLE=""; WORK_ROOT=""; PLAN=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --parent-work) PARENT="${2:-}"; shift 2 ;;
    --role) ROLE="${2:-}"; shift 2 ;;
    --work-root) WORK_ROOT="${2:-}"; shift 2 ;;
    --plan) PLAN=1; shift ;;
    *) echo "usage: fix-round.sh --parent-work <dir> --role <r> [--work-root <dir>] [--plan]" >&2; exit 2 ;;
  esac
done
if [[ -z "$PARENT" || -z "$ROLE" ]]; then
  echo "usage: fix-round.sh --parent-work <dir> --role <r> [--work-root <dir>] [--plan]" >&2
  exit 2
fi
WORK_ROOT="${WORK_ROOT:-$(dirname "$PARENT")}"

parent_base="$(basename "$PARENT")"
if [[ "$parent_base" =~ -fx([0-9]+)(-|$) ]]; then
  parent_fx="${BASH_REMATCH[1]}"
else
  parent_fx=0
fi
child_fx=$((parent_fx + 1))
child_hash="$(printf '%s' "$PARENT" | sha256sum | cut -c1-16)"
CHILD_ID="w-$ROLE-fx$child_fx-$child_hash"
CHILD_DIR="$WORK_ROOT/$CHILD_ID"
WAIT_F="$WORK_ROOT/inbox-v2/wait-v2/$CHILD_ID.json"
STARTED_F="$WORK_ROOT/inbox-v2/started/$CHILD_ID.json"
FAILED_F="$WORK_ROOT/inbox-v2/failed/$CHILD_ID.json"

branch=""
if [[ -f "$FAILED_F" || -f "$CHILD_DIR/.pipeline-terminal.json" ]]; then
  branch="terminal-preserved"
elif [[ -f "$WAIT_F" || -f "$STARTED_F" ]]; then
  branch="inflight-reuse"
else
  branch="fresh-register"
fi

if [[ "$PLAN" == "1" ]]; then
  echo "child_work_id=$CHILD_ID branch=$branch child_fx=$child_fx"
  exit 0
fi

LOCK="$WORK_ROOT/.inbox.lock"
mkdir -p "$WORK_ROOT/inbox-v2/wait-v2" "$WORK_ROOT/inbox-v2/started" "$WORK_ROOT/inbox-v2/failed"
if ! mkdir "$LOCK" 2>/dev/null; then
  echo "result: blocked reason=LOCK_BUSY" >&2
  exit 4
fi
trap 'rmdir "$LOCK"' EXIT

if [[ -f "$FAILED_F" || -f "$CHILD_DIR/.pipeline-terminal.json" ]]; then
  branch="terminal-preserved"
elif [[ -f "$WAIT_F" || -f "$STARTED_F" ]]; then
  branch="inflight-reuse"
else
  branch="fresh-register"
  NOW="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  cat > "$WAIT_F" <<EOF
{
  "schema": 2,
  "work_id": "$CHILD_ID",
  "role": "$ROLE",
  "stage": "fix",
  "parent_work_dir": "$PARENT",
  "work_dir": "$CHILD_DIR",
  "w_attempt": "w1",
  "q_attempt": "q1",
  "w_failures": 0,
  "q_failures": 0,
  "created_at": "$NOW"
}
EOF
fi

cat > "$PARENT/.child-fix-envelope.json" <<EOF
{
  "schema": 2,
  "child_work_id": "$CHILD_ID",
  "child_dir": "$CHILD_DIR",
  "branch": "$branch",
  "parent_work_dir": "$PARENT"
}
EOF
touch "$PARENT/.review-chain.done"
echo "result: done child_work_id=$CHILD_ID branch=$branch"
