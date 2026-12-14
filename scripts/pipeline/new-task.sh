#!/usr/bin/env bash
# new-task.sh - submit v2 briefs to the upstream pipeline (single or --inbox).
#
# Required brief headers: `format: v2`, `stage: design|impl|fix|deploy`,
# `origin: <source>`, `role: <role>`, `card_id: <id>` (+ stage extras, parsed
# via `pipeline-core.mjs parse-brief`). A brief failing validation is sanitized
# via `pipeline-core.mjs sanitize` and stored in `inbox/rejected/` with `.why`.
#
# On success this script writes full `$WORK_ROOT/<work_id>/.launch/meta.json`
# (`schema: 2`), a sanitized `$W/.launch/brief`, an executable `$W/run.sh`,
# publishes `inbox-v2/wait-v2/<work_id>.json` atomically, and registers/updates
# the canonical `/work` ledger card when `NAIA_WORK_LEDGER_DIR` is configured.
set -euo pipefail
SCRIPT_FILE="$(realpath -e "${BASH_SOURCE[0]}")"
SCRIPT_DIR="$(dirname "$SCRIPT_FILE")"

BRIEF=""; WORK_ROOT=""; INBOX_DIR=""; DRY_RUN=0; INBOX_MODE=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --brief) BRIEF="${2:-}"; shift 2 ;;
    --inbox) INBOX_MODE=1; shift ;;
    --work-root) WORK_ROOT="${2:-}"; shift 2 ;;
    --inbox-dir) INBOX_DIR="${2:-}"; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    *) echo "usage: new-task.sh (--brief <file> | --inbox) --work-root <dir> [--inbox-dir <dir>] [--dry-run]" >&2; exit 2 ;;
  esac
done

if [[ "$INBOX_MODE" == "1" ]]; then
  WORK_ROOT="${WORK_ROOT:-${NAIA_WORK_ROOT:-.}}"
  INBOX_DIR="${INBOX_DIR:-$WORK_ROOT/inbox-v2}"
  mkdir -p "$INBOX_DIR/wait-v2" "$WORK_ROOT/inbox/processed" "$WORK_ROOT/inbox/rejected"

  # Recover any crash-leftover .raw.md files under wait-v2 by sanitizing and unlinking.
  for raw_f in "$INBOX_DIR"/wait-v2/*.raw.md; do
    [[ -f "$raw_f" ]] || continue
    stem="$(basename "$raw_f" .raw.md)"
    san_out="$INBOX_DIR/wait-v2/${stem}.sanitized.md"
    node "$SCRIPT_DIR/pipeline-core.mjs" sanitize --in "$raw_f" --out "$san_out" >/dev/null 2>&1 || true
    rm -f "$raw_f"
  done

  processed=0
  rejected=0
  candidates=()
  for src_dir in "$INBOX_DIR" "$WORK_ROOT/inbox"; do
    [[ -d "$src_dir" ]] || continue
    for f in "$src_dir"/*.md; do
      [[ -f "$f" ]] && candidates+=("$f")
    done
  done
  for f in ${candidates[@]+"${candidates[@]}"}; do
    args=(--brief "$f" --work-root "$WORK_ROOT" --inbox-dir "$INBOX_DIR")
    if [[ "$DRY_RUN" == "1" ]]; then args+=(--dry-run); fi
    if "$SCRIPT_FILE" "${args[@]}"; then
      processed=$((processed + 1))
      mv -f "$f" "$WORK_ROOT/inbox/processed/$(basename "$f")" 2>/dev/null || rm -f "$f"
    else
      rc=$?
      if [[ "$rc" -eq 3 ]]; then
        rejected=$((rejected + 1))
        rm -f "$f"
      else
        exit "$rc"
      fi
    fi
  done
  echo "result: done mode=inbox processed=$processed rejected=$rejected"
  exit 0
fi

if [[ -z "$BRIEF" || -z "$WORK_ROOT" ]]; then
  echo "usage: new-task.sh (--brief <file> | --inbox) --work-root <dir> [--inbox-dir <dir>] [--dry-run]" >&2
  exit 2
fi
INBOX_DIR="${INBOX_DIR:-$WORK_ROOT/inbox-v2}"

reject() {
  local reason="$1"
  mkdir -p "$WORK_ROOT/inbox/rejected"
  local base
  base="$(basename "$BRIEF")"
  if [[ -f "$BRIEF" ]]; then
    node "$SCRIPT_DIR/pipeline-core.mjs" sanitize --in "$BRIEF" --out "$WORK_ROOT/inbox/rejected/$base"
  else
    printf 'missing brief\n' > "$WORK_ROOT/inbox/rejected/$base"
  fi
  printf '%s\n' "$reason" > "$WORK_ROOT/inbox/rejected/$base.why"
  echo "result: blocked reason=$reason wake=owner"
  exit 3
}

[[ -f "$BRIEF" ]] || reject "BRIEF_NOT_FOUND"

PARSE_JSON=""
if ! PARSE_JSON="$(node "$SCRIPT_DIR/pipeline-core.mjs" parse-brief --file "$BRIEF" 2>/dev/null)"; then
  ERR_MSG="$(printf '%s' "$PARSE_JSON" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);process.stdout.write((j.errors||["BRIEF_INVALID"]).join("; "));}catch{process.stdout.write("BRIEF_INVALID");}})')"
  reject "${ERR_MSG:-BRIEF_INVALID}"
fi

FIELDS_JSON="$(printf '%s' "$PARSE_JSON" | node -e '
  let s = "";
  process.stdin.on("data", (d) => { s += d; }).on("end", () => {
    const { brief } = JSON.parse(s);
    const h = brief.headers || {};
    const out = {
      stage: brief.stage || "",
      origin_raw: brief.origin || "",
      role: h.role || "",
      card_id: h.card_id || "",
      title: h.title || "",
      importance: brief.importance || h.importance || "",
      priority: h.priority || "",
      parent_card_id: h.parent_card_id || "",
      design_ref: brief.design || h.design_ref || h.design || "",
      doc_url: h.doc_url || "",
      origin_url: h.origin_url || "",
      ledger_source_id: h.ledger_source_id || "",
    };
    process.stdout.write(JSON.stringify(out));
  });
')"

read_field() {
  printf '%s' "$FIELDS_JSON" | FIELD_KEY="$1" node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const o=JSON.parse(s);process.stdout.write(String(o[process.env.FIELD_KEY]??""));})'
}

STAGE="$(read_field stage)"
ROLE="$(read_field role)"
CARD="$(read_field card_id)"
TITLE="$(read_field title)"
ORIGIN_RAW="$(read_field origin_raw)"

[[ -n "$ROLE" && -n "$CARD" ]] || reject "missing header: role and card_id are required"
[[ "$ROLE" =~ ^[A-Za-z0-9_-]+$ ]] || reject "invalid header: role must contain only letters, digits, underscore, or hyphen"

EVENT_KEY="work-$(printf '%s' "$ROLE:$CARD" | sha256sum | cut -c1-16)"
WORK_ID="w-$ROLE-$EVENT_KEY"
W="$WORK_ROOT/$WORK_ID"
mkdir -p "$W/.launch" "$INBOX_DIR/wait-v2"

# Persist sanitized copy of the brief (zero raw secrets on disk).
node "$SCRIPT_DIR/pipeline-core.mjs" sanitize --in "$BRIEF" --out "$W/.launch/brief"

NOW="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
ATTEMPT_ID="w1"
META_TMP="$W/.launch/.meta.json.tmp.$$"
META_OUT="$W/.launch/meta.json"
FIELDS_JSON="$FIELDS_JSON" META_NOW="$NOW" META_WORK_ID="$WORK_ID" META_WORK_DIR="$W" META_ATTEMPT="$ATTEMPT_ID" CORE_DIR="$SCRIPT_DIR" node -e '
  const fs = require("fs");
  const path = require("path");
  (async () => {
    const core = await import(path.join(process.env.CORE_DIR, "pipeline-core.mjs"));
    const f = JSON.parse(process.env.FIELDS_JSON);
    const parseOrigin = (raw) => {
      const s = String(raw || "").trim();
      const parts = s.split(":");
      if (parts[0] === "ax" || parts[0] === "discord") {
        if (parts.length >= 3) return { kind: parts[0], channel: parts[1], msg_id: parts.slice(2).join(":") };
        return { kind: parts[0], channel: "", msg_id: parts[1] || "" };
      }
      return { kind: "internal", channel: "internal", msg_id: s };
    };
    const meta = core.sanitizeData({
      schema: 2,
      created_at: process.env.META_NOW,
      role: f.role,
      name: process.env.META_WORK_ID,
      title: f.title,
      stage: f.stage,
      importance: f.importance || null,
      priority: f.priority || null,
      card_id: f.card_id,
      parent_card_id: f.parent_card_id || null,
      origin_work_dir: process.env.META_WORK_DIR,
      design_ref: f.design_ref || null,
      doc_url: f.doc_url || null,
      origin_url: f.origin_url || null,
      origin: parseOrigin(f.origin_raw),
      ledger_source_id: f.ledger_source_id || f.origin_raw || null,
      attempt_id: process.env.META_ATTEMPT,
    });
    fs.writeFileSync(process.argv[1], JSON.stringify(meta, null, 2) + "\n");
  })();
' "$META_TMP"
mv -f "$META_TMP" "$META_OUT"

# Generate executable $W/run.sh if absent so submission never references a missing script.
RUN_SH="$W/run.sh"
if [[ ! -f "$RUN_SH" ]]; then
  RUN_TMP="$W/.run.sh.tmp.$$"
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
  const obj = {
    attempt_id: process.env.ENT_ATT,
    unit: process.env.ENT_UNIT,
    pid: Number(process.env.ENT_PID),
    entered_at: process.env.ENT_NOW,
  };
  fs.writeFileSync(process.argv[1], JSON.stringify(obj, null, 2) + "\n");
' "$ENT_TMP"
mv -f "$ENT_TMP" "$W/.w-entered.json"

RC=0
if [[ -n "${NAIA_WORKER_CMD:-}" ]]; then
  set +e
  /bin/bash -c "$NAIA_WORKER_CMD" "$W" >> "$W/out.log" 2>&1
  RC=$?
  set -e
else
  echo "worker-noop work_dir=$W attempt=$ATTEMPT" >> "$W/out.log"
fi

DONE_TMP="$W/.done.tmp.$$"
printf 'exit %d attempt=%s\n' "$RC" "$ATTEMPT" > "$DONE_TMP"
mv -f "$DONE_TMP" "$W/.done"
exit "$RC"
RUNEOF
  chmod 0755 "$RUN_TMP"
  mv -f "$RUN_TMP" "$RUN_SH"
fi

ENVELOPE="$INBOX_DIR/wait-v2/$WORK_ID.json"
if [[ ! -f "$ENVELOPE" ]]; then
  ENVELOPE_TMP="$INBOX_DIR/wait-v2/.${WORK_ID}.json.tmp.$$"
  ENV_NOW="$NOW" ENV_WORK_ID="$WORK_ID" ENV_ROLE="$ROLE" ENV_CARD="$CARD" ENV_STAGE="$STAGE" ENV_EVENT_KEY="$EVENT_KEY" ENV_WORK_DIR="$W" CORE_DIR="$SCRIPT_DIR" node -e '
    const fs = require("fs");
    const path = require("path");
    (async () => {
      const core = await import(path.join(process.env.CORE_DIR, "pipeline-core.mjs"));
      const o = core.sanitizeData({
        schema: 2,
        work_id: process.env.ENV_WORK_ID,
        role: process.env.ENV_ROLE,
        card_id: process.env.ENV_CARD,
        stage: process.env.ENV_STAGE,
        event_key: process.env.ENV_EVENT_KEY,
        work_dir: process.env.ENV_WORK_DIR,
        w_attempt: "w1",
        q_attempt: "q1",
        w_failures: 0,
        q_failures: 0,
        created_at: process.env.ENV_NOW,
      });
      fs.writeFileSync(process.argv[1], JSON.stringify(o, null, 2) + "\n");
    })();
  ' "$ENVELOPE_TMP"
  mv -f "$ENVELOPE_TMP" "$ENVELOPE"
fi

# Register/update canonical /work ledger card when NAIA_WORK_LEDGER_DIR is configured.
if [[ -n "${NAIA_WORK_LEDGER_DIR:-}" ]]; then
  LEDGER_MJS="${NAIA_WORK_LEDGER_SCRIPT:-$SCRIPT_DIR/../work-ledger/ledger.mjs}"
  PARENT_CARD_ID="$(read_field parent_card_id)"
  ORIGIN_CH="$(printf '%s' "$ORIGIN_RAW" | awk -F: '{if ($1=="ax"||$1=="discord") print ($2!=""?$2:$1); else print "internal"}')"
  ORIGIN_MSG="$(printf '%s' "$ORIGIN_RAW" | awk -F: '{if ($1=="ax"||$1=="discord") print ($3!=""?$3:$2); else print $0}')"
  if [[ -f "$LEDGER_MJS" && ( -n "${NAIA_WORK_LEDGER_CONFIG:-}" || -f "$WORK_ROOT/config/work-ledger.json" ) ]]; then
    DUE_ISO="$(date -u -d '+1 day' +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || node -e 'console.log(new Date(Date.now()+86400000).toISOString().replace(/\.\d{3}Z$/,"Z"))')"
    LEDGER_ARGS=(add --role "$ROLE" --id "$CARD" --title "${TITLE:-$WORK_ID}" --due "$DUE_ISO" --channel "${ORIGIN_CH:-pipeline}" --msg-id "${ORIGIN_MSG:-$CARD}" --card-kind task_worker --require-review)
    if [[ -n "${NAIA_WORK_LEDGER_CONFIG:-}" ]]; then LEDGER_ARGS+=(--config "$NAIA_WORK_LEDGER_CONFIG"); fi
    node "$LEDGER_MJS" "${LEDGER_ARGS[@]}" >/dev/null 2>&1 || true
  fi
  UPSERT_ARGS=(upsert-ledger-card --ledger-dir "$NAIA_WORK_LEDGER_DIR" --role "$ROLE" --card-id "$CARD" --attempt-id "$ATTEMPT_ID" --title "${TITLE:-$WORK_ID}" --stage "$STAGE" --work-id "$WORK_ID" --work-dir "$W" --channel "${ORIGIN_CH:-pipeline}" --msg-id "${ORIGIN_MSG:-$CARD}")
  if [[ -n "$PARENT_CARD_ID" ]]; then UPSERT_ARGS+=(--parent-card-id "$PARENT_CARD_ID"); fi
  node "$SCRIPT_DIR/pipeline-core.mjs" "${UPSERT_ARGS[@]}" >/dev/null
fi

UNIT="naia-pipeline-w-$WORK_ID"
if [[ "$DRY_RUN" == "1" || "${NAIA_NO_SYSTEMD:-0}" == "1" ]]; then
  echo "result: done work_id=$WORK_ID state=NOT_SUBMITTED"
  exit 0
fi
systemd-run --user --unit="$UNIT" --description="naia-pipeline attempt_id=w1 role=$ROLE kind=w" \
  --setenv="NAIA_W_ATTEMPT=w1" --setenv="NAIA_W_UNIT=$UNIT" \
  /bin/bash "$W/run.sh"
echo "result: done work_id=$WORK_ID state=SUBMITTED unit=$UNIT"
