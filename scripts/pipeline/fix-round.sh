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
#   3. fresh register: create `$CHILD_DIR` BEFORE publishing
#      `wait-v2/<child>.json` atomically, then record `.child-fix-envelope.json`
#      and `.review-chain.done` (with `attempt_id`) atomically via Node JSON.
# `--plan` prints the branch decision without side effects.
set -euo pipefail
SCRIPT_FILE="$(realpath -e "${BASH_SOURCE[0]}")"
SCRIPT_DIR="$(dirname "$SCRIPT_FILE")"

PARENT=""; ROLE=""; WORK_ROOT=""; Q_ATTEMPT="${NAIA_Q_ATTEMPT:-q1}"; PLAN=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --parent-work) PARENT="${2:-}"; shift 2 ;;
    --role) ROLE="${2:-}"; shift 2 ;;
    --work-root) WORK_ROOT="${2:-}"; shift 2 ;;
    --q-attempt) Q_ATTEMPT="${2:-}"; shift 2 ;;
    --plan) PLAN=1; shift ;;
    *) echo "usage: fix-round.sh --parent-work <dir> --role <r> [--work-root <dir>] [--q-attempt <att>] [--plan]" >&2; exit 2 ;;
  esac
done
if [[ -z "$PARENT" || -z "$ROLE" ]]; then
  echo "usage: fix-round.sh --parent-work <dir> --role <r> [--work-root <dir>] [--q-attempt <att>] [--plan]" >&2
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

NOW="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

if [[ -f "$FAILED_F" || -f "$CHILD_DIR/.pipeline-terminal.json" ]]; then
  branch="terminal-preserved"
elif [[ -f "$WAIT_F" || -f "$STARTED_F" ]]; then
  branch="inflight-reuse"
else
  branch="fresh-register"
  # Create child work directory & launch metadata BEFORE publishing wait-v2 envelope.
  mkdir -p "$CHILD_DIR/.launch"

  CHILD_META_TMP="$CHILD_DIR/.launch/.meta.json.tmp.$$"
  PARENT_DIR="$PARENT" CHILD_ID="$CHILD_ID" CHILD_DIR="$CHILD_DIR" ROLE="$ROLE" NOW="$NOW" node -e '
    const fs = require("fs");
    const path = require("path");
    let parentMeta = {};
    const pmPath = path.join(process.env.PARENT_DIR, ".launch", "meta.json");
    if (fs.existsSync(pmPath)) {
      try { parentMeta = JSON.parse(fs.readFileSync(pmPath, "utf8")); } catch {}
    }
    const meta = {
      schema: 2,
      created_at: process.env.NOW,
      role: process.env.ROLE,
      name: process.env.CHILD_ID,
      title: parentMeta.title ? `fix: ${parentMeta.title}` : process.env.CHILD_ID,
      stage: "fix",
      importance: parentMeta.importance ?? null,
      priority: parentMeta.priority ?? null,
      card_id: process.env.CHILD_ID,
      parent_card_id: parentMeta.card_id ?? null,
      ledger_dir: parentMeta.ledger_dir || process.env.NAIA_WORK_LEDGER_DIR || "/var/lib/nextain-ax-portal/work-ledger",
      origin_work_dir: parentMeta.origin_work_dir ?? process.env.PARENT_DIR,
      design_ref: parentMeta.design_ref ?? null,
      doc_url: parentMeta.doc_url ?? null,
      origin_url: parentMeta.origin_url ?? null,
      origin: parentMeta.origin ?? { kind: "internal", channel: "internal", msg_id: process.env.CHILD_ID },
      ledger_source_id: parentMeta.ledger_source_id ?? null,
      attempt_id: "w1",
    };
    fs.writeFileSync(process.argv[1], JSON.stringify(meta, null, 2) + "\n");
  ' "$CHILD_META_TMP"
  mv -f "$CHILD_META_TMP" "$CHILD_DIR/.launch/meta.json"

  if [[ ! -f "$CHILD_DIR/run.sh" ]]; then
    RUN_TMP="$CHILD_DIR/.run.sh.tmp.$$"
    cat > "$RUN_TMP" <<'RUNEOF'
#!/usr/bin/env bash
set -euo pipefail
W="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ATTEMPT="${NAIA_W_ATTEMPT:-w1}"
UNIT="${NAIA_W_UNIT:-manual}"
NOW="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
ENT_TMP="$W/.w-entered.json.tmp.$$"
ENT_ATT="$ATTEMPT" ENT_UNIT="$UNIT" ENT_PID="$$" ENT_NOW="$NOW" node -e '
  const fs = require("fs");
  const obj = { attempt_id: process.env.ENT_ATT, unit: process.env.ENT_UNIT, pid: Number(process.env.ENT_PID), entered_at: process.env.ENT_NOW };
  fs.writeFileSync(process.argv[1], JSON.stringify(obj, null, 2) + "\n");
' "$ENT_TMP"
mv -f "$ENT_TMP" "$W/.w-entered.json"
ATT_LOG="$W/out.${ATTEMPT}.log"
: > "$ATT_LOG"
RC=0
if [[ -n "${NAIA_WORKER_CMD:-}" ]]; then
  set +e
  /bin/bash -c "$NAIA_WORKER_CMD" "$W" > "$ATT_LOG" 2>&1
  RC=$?
  set -e
else
  echo "worker-noop work_dir=$W attempt=$ATTEMPT" > "$ATT_LOG"
fi
cat "$ATT_LOG" >> "$W/out.log" 2>/dev/null || true
DONE_TMP="$W/.done.tmp.$$"
printf 'exit %d attempt=%s\n' "$RC" "$ATTEMPT" > "$DONE_TMP"
mv -f "$DONE_TMP" "$W/.done"
exit "$RC"
RUNEOF
    chmod 0755 "$RUN_TMP"
    mv -f "$RUN_TMP" "$CHILD_DIR/run.sh"
  fi

  CHILD_LEDGER_DIR="$(M_PATH="$CHILD_DIR/.launch/meta.json" node -e 'const fs=require("fs");try{process.stdout.write(String(JSON.parse(fs.readFileSync(process.env.M_PATH,"utf8")).ledger_dir||""));}catch{}')"
  WAIT_TMP="$WORK_ROOT/inbox-v2/wait-v2/.${CHILD_ID}.json.tmp.$$"
  CHILD_ID="$CHILD_ID" ROLE="$ROLE" PARENT_DIR="$PARENT" CHILD_DIR="$CHILD_DIR" LEDGER_DIR="$CHILD_LEDGER_DIR" NOW="$NOW" node -e '
    const fs = require("fs");
    const envObj = {
      schema: 2,
      work_id: process.env.CHILD_ID,
      role: process.env.ROLE,
      card_id: process.env.CHILD_ID,
      ledger_dir: process.env.LEDGER_DIR || "",
      stage: "fix",
      parent_work_dir: process.env.PARENT_DIR,
      work_dir: process.env.CHILD_DIR,
      w_attempt: "w1",
      q_attempt: "q1",
      w_failures: 0,
      q_failures: 0,
      created_at: process.env.NOW,
    };
    fs.writeFileSync(process.argv[1], JSON.stringify(envObj, null, 2) + "\n");
  ' "$WAIT_TMP"
  mv -f "$WAIT_TMP" "$WAIT_F"
fi

ENV_PTR_TMP="$PARENT/.child-fix-envelope.json.tmp.$$"
CHILD_ID="$CHILD_ID" CHILD_DIR="$CHILD_DIR" BRANCH="$branch" PARENT_DIR="$PARENT" node -e '
  const fs = require("fs");
  const obj = {
    schema: 2,
    child_work_id: process.env.CHILD_ID,
    child_dir: process.env.CHILD_DIR,
    branch: process.env.BRANCH,
    parent_work_dir: process.env.PARENT_DIR,
  };
  fs.writeFileSync(process.argv[1], JSON.stringify(obj, null, 2) + "\n");
' "$ENV_PTR_TMP"
mv -f "$ENV_PTR_TMP" "$PARENT/.child-fix-envelope.json"

CHAIN_TMP="$PARENT/.review-chain.done.tmp.$$"
Q_ATT="$Q_ATTEMPT" CHILD_ID="$CHILD_ID" BRANCH="$branch" NOW="$NOW" node -e '
  const fs = require("fs");
  const obj = {
    schema: 2,
    attempt_id: process.env.Q_ATT,
    verdict: "HANDOFF",
    child_work_id: process.env.CHILD_ID,
    branch: process.env.BRANCH,
    done_at: process.env.NOW,
  };
  fs.writeFileSync(process.argv[1], JSON.stringify(obj, null, 2) + "\n");
' "$CHAIN_TMP"
mv -f "$CHAIN_TMP" "$PARENT/.review-chain.done"

echo "result: done child_work_id=$CHILD_ID branch=$branch"
