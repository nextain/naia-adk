#!/usr/bin/env bash
# new-task.sh - submit v2 briefs to the upstream pipeline (single or --inbox).
#
# Required brief headers: `format: v2`, `stage: design|impl|fix|deploy`,
# `origin: <source>`, `role: <role>`, `card_id: <id>` (+ stage extras, parsed
# via `pipeline-core.mjs parse-brief`). A brief failing validation is sanitized
# via `pipeline-core.mjs sanitize` and stored in `inbox/rejected/` with `.why`.
#
# On success this script writes full `$WORK_ROOT/<work_id>/.launch/meta.json`
# (`schema: 2`, including canonical `ledger_dir`, `role`, `card_id`, `attempt_id`),
# a sanitized `$W/.launch/brief`, an executable `$W/run.sh`, generates
# `.origin-verified.json` via `fetch-origin-context.mjs`, verifies design
# dependencies (`check-deps` + `snapshot-freeze`) for `stage: impl`, registers
# the canonical `/work` ledger card (failing closed on error), and publishes
# `inbox-v2/wait-v2/<work_id>.json` atomically.
#
# With `NAIA_PREFLIGHT_GUARD=1`, impl|fix briefs are rejected BEFORE any work
# state exists when the git `repo_dir` is dirty (`dirty_workspace_preflight`,
# bypass via `NAIA_ALLOW_DIRTY_ENQUEUE=1`) or when `ui_changed=true` lacks
# `browser_ut=true` with evidence (`browser_ut_preflight_missing`).
set -euo pipefail
SCRIPT_FILE="$(realpath -e "${BASH_SOURCE[0]}")"
SCRIPT_DIR="$(dirname "$SCRIPT_FILE")"

BRIEF=""; WORK_ROOT=""; INBOX_DIR=""; LEDGER_DIR=""; DRY_RUN=0; INBOX_MODE=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --brief) BRIEF="${2:-}"; shift 2 ;;
    --inbox) INBOX_MODE=1; shift ;;
    --work-root) WORK_ROOT="${2:-}"; shift 2 ;;
    --inbox-dir) INBOX_DIR="${2:-}"; shift 2 ;;
    --ledger-dir) LEDGER_DIR="${2:-}"; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    *) echo "usage: new-task.sh (--brief <file> | --inbox) --work-root <dir> [--inbox-dir <dir>] [--ledger-dir <dir>] [--dry-run]" >&2; exit 2 ;;
  esac
done
LEDGER_DIR="${LEDGER_DIR:-${NAIA_WORK_LEDGER_DIR:-/var/lib/nextain-ax-portal/work-ledger}}"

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
    args=(--brief "$f" --work-root "$WORK_ROOT" --inbox-dir "$INBOX_DIR" --ledger-dir "$LEDGER_DIR")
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
      origin_kind: h.origin_kind || "",
      role: h.role || "",
      card_id: h.card_id || "",
      title: h.title || "",
      importance: brief.importance || h.importance || "",
      priority: h.priority || "",
      parent_card_id: h.parent_card_id || "",
      design_ref: brief.design || h.design_ref || h.design || "",
      design_dir: h.design_dir || "",
      depends_on: h.depends_on || "",
      basis: h.basis || "",
      repo_dir: h.repo_dir || "",
      base_ref: h.base_ref || "",
      ui_changed: h.ui_changed || "",
      browser_ut: h.browser_ut || "",
      browser_ut_evidence: h.browser_ut_evidence || "",
      created_at_hdr: h.created_at || "",
      doc_url: h.doc_url || "",
      origin_url: h.origin_url || "",
      ledger_source_id: h.ledger_source_id || "",
      review_mode: brief.review_mode || h.review_mode || "standard",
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
ORIGIN_KIND_HDR="$(read_field origin_kind)"
DESIGN_REF="$(read_field design_ref)"
DESIGN_DIR_HDR="$(read_field design_dir)"
DEPENDS_ON="$(read_field depends_on)"
BASIS_HDR="$(read_field basis)"
CREATED_AT_HDR="$(read_field created_at_hdr)"
REPO_DIR_HDR="$(read_field repo_dir)"
BASE_REF_HDR="$(read_field base_ref)"
UI_CHANGED_HDR="$(read_field ui_changed)"
BROWSER_UT_HDR="$(read_field browser_ut)"
BROWSER_UT_EVIDENCE_HDR="$(read_field browser_ut_evidence)"

[[ -n "$ROLE" && -n "$CARD" ]] || reject "missing header: role and card_id are required"
[[ "$ROLE" =~ ^[A-Za-z0-9][A-Za-z0-9_-]*$ ]] || reject "invalid header: role must start with alphanumeric and contain only letters, digits, underscore, or hyphen"
[[ "$CARD" =~ ^[A-Za-z0-9][A-Za-z0-9_-]*$ ]] || reject "invalid header: card_id must start with alphanumeric and contain only letters, digits, underscore, or hyphen"
if [[ -n "$ORIGIN_KIND_HDR" && "$ORIGIN_KIND_HDR" != "ax" && "$ORIGIN_KIND_HDR" != "discord" && "$ORIGIN_KIND_HDR" != "internal" ]]; then
  reject "invalid header: origin_kind must be ax|discord|internal"
fi

# Pre-flight fail-fast guards (opt-in via NAIA_PREFLIGHT_GUARD=1): reject
# before any work state, ledger card, or worker spawn is created.
if [[ "${NAIA_PREFLIGHT_GUARD:-0}" == "1" ]]; then
  # 1. Dirty workspace: impl|fix with a valid git repo_dir must be clean
  #    unless NAIA_ALLOW_DIRTY_ENQUEUE=1.
  if [[ "$STAGE" == "impl" || "$STAGE" == "fix" ]]; then
    if [[ -n "$REPO_DIR_HDR" && -d "$REPO_DIR_HDR/.git" ]]; then
      PREFLIGHT_DIRTY="$(git -C "$REPO_DIR_HDR" status --porcelain 2>/dev/null || true)"
      if [[ -n "$PREFLIGHT_DIRTY" && "${NAIA_ALLOW_DIRTY_ENQUEUE:-0}" != "1" ]]; then
        PREFLIGHT_SAMPLE="$(printf '%s\n' "$PREFLIGHT_DIRTY" | head -n 5 | tr '\n' ' ' | sed -E 's/ +$//')"
        reject "dirty_workspace_preflight (repo has uncommitted changes: $PREFLIGHT_SAMPLE)"
      fi
    fi
  fi
  # 2. UI browser-UT: ui_changed=true without browser_ut=true (and with no
  #    browser_ut_evidence) would burn a full worker+review cycle to fail at r2.
  if [[ "$UI_CHANGED_HDR" == "true" || "$UI_CHANGED_HDR" == "1" ]]; then
    if [[ "$BROWSER_UT_HDR" != "true" && "$BROWSER_UT_HDR" != "1" && -z "$BROWSER_UT_EVIDENCE_HDR" ]]; then
      reject "browser_ut_preflight_missing (ui_changed=true requires browser_ut=true with evidence before enqueue)"
    fi
  fi
fi

NOW="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

# For stage: impl with depends_on / design_dir / design_ref, check dependencies
# before creating work state (respecting NAIA_PIPELINE_V2_CUTOVER_ISO).
VERIFIED_DEP_DIRS=()
if [[ "$STAGE" == "impl" ]]; then
  DEP_CANDIDATES=()
  if [[ -n "$DESIGN_DIR_HDR" ]]; then
    DEP_CANDIDATES+=("$DESIGN_DIR_HDR")
  elif [[ -n "$DEPENDS_ON" ]]; then
    IFS=',' read -r -a RAW_DEPS <<< "$DEPENDS_ON"
    for raw_dep in "${RAW_DEPS[@]}"; do
      dep_trimmed="$(printf '%s' "$raw_dep" | sed -E 's/^[[:space:]]+//;s/[[:space:]]+$//')"
      [[ -n "$dep_trimmed" ]] || continue
      if [[ "$dep_trimmed" = /* ]]; then
        DEP_CANDIDATES+=("$dep_trimmed")
      elif [[ -d "$dep_trimmed" ]]; then
        DEP_CANDIDATES+=("$dep_trimmed")
      else
        DEP_CANDIDATES+=("$WORK_ROOT/$dep_trimmed")
      fi
    done
  elif [[ -n "$DESIGN_REF" ]]; then
    if [[ -d "$DESIGN_REF" ]]; then
      DEP_CANDIDATES+=("$DESIGN_REF")
    elif [[ -d "$WORK_ROOT/$DESIGN_REF" ]]; then
      DEP_CANDIDATES+=("$WORK_ROOT/$DESIGN_REF")
    elif [[ -n "${NAIA_PIPELINE_V2_CUTOVER_ISO:-}" ]]; then
      DEP_CANDIDATES+=("$WORK_ROOT/$DESIGN_REF")
    fi
  fi
  for dep_dir in ${DEP_CANDIDATES[@]+"${DEP_CANDIDATES[@]}"}; do
    DEP_JSON=""
    if ! DEP_JSON="$(node "$SCRIPT_DIR/pipeline-core.mjs" check-deps --design-dir "$dep_dir" --created-at "${CREATED_AT_HDR:-$NOW}" 2>/dev/null)"; then
      DEP_REASON="$(printf '%s' "$DEP_JSON" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);process.stdout.write(String(j.reason||j.status||"DEP_CHECK_FAILED"));}catch{process.stdout.write("DEP_CHECK_FAILED");}})')"
      reject "DEP_CHECK_FAILED ($DEP_REASON)"
    fi
    DEP_STATUS="$(printf '%s' "$DEP_JSON" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(String(JSON.parse(s).status||""));}catch{}})')"
    if [[ "$DEP_STATUS" == "active" ]]; then
      VERIFIED_DEP_DIRS+=("$dep_dir")
    fi
  done
fi

EVENT_KEY="work-$(printf '%s' "$ROLE:$CARD" | sha256sum | cut -c1-16)"
WORK_ID="w-$ROLE-$EVENT_KEY"
W="$WORK_ROOT/$WORK_ID"
mkdir -p "$W/.launch" "$INBOX_DIR/wait-v2"

# Freeze read-only design snapshot(s) for verified impl dependencies.
if [[ ${#VERIFIED_DEP_DIRS[@]} -gt 0 ]]; then
  SNAP_ROOT="$W/design-snapshot"
  if [[ ! -d "$SNAP_ROOT" ]]; then
    mkdir -p "$SNAP_ROOT"
    for dep_dir in "${VERIFIED_DEP_DIRS[@]}"; do
      if [[ ${#VERIFIED_DEP_DIRS[@]} -eq 1 ]]; then
        dst="$SNAP_ROOT"
      else
        dst="$SNAP_ROOT/$(basename "$dep_dir")"
        mkdir -p "$dst"
      fi
      for f in "$dep_dir"/*.md "$dep_dir/.origin-verified.json" "$dep_dir/.latest-pass-pointer.json"; do
        [[ -f "$f" ]] && cp "$f" "$dst/$(basename "$f")"
      done
    done
    node "$SCRIPT_DIR/pipeline-core.mjs" snapshot-freeze --dir "$SNAP_ROOT" >/dev/null
  fi
fi

# Persist sanitized copy of the brief (zero raw secrets on disk).
node "$SCRIPT_DIR/pipeline-core.mjs" sanitize --in "$BRIEF" --out "$W/.launch/brief"

# Fetch/verify origin context (.origin-verified.json) so downstream review
# receipts bind to a real origin_sha256 instead of "unknown".
ORIGIN_CH="$(printf '%s' "$ORIGIN_RAW" | awk -F: '{if ($1=="ax"||$1=="discord") print ($2!=""?$2:$1); else print "internal"}')"
ORIGIN_MSG="$(printf '%s' "$ORIGIN_RAW" | awk -F: '{if ($1=="ax"||$1=="discord") print ($3!=""?$3:$2); else print $0}')"
DERIVED_KIND="$(printf '%s' "$ORIGIN_RAW" | awk -F: '{if ($1=="ax"||$1=="discord") print $1; else print "internal"}')"
EFFECTIVE_ORIGIN_KIND="${ORIGIN_KIND_HDR:-$DERIVED_KIND}"
SHOULD_FETCH_ORIGIN=0
if [[ -n "$ORIGIN_KIND_HDR" ]]; then
  SHOULD_FETCH_ORIGIN=1
elif [[ "$EFFECTIVE_ORIGIN_KIND" == "internal" ]]; then
  SHOULD_FETCH_ORIGIN=1
elif [[ -n "${NAIA_MESSENGER_URL:-${NAIA_ORIGIN_API_BASE:-}}" && -n "${NAIA_MESSENGER_TOKEN:-}" ]]; then
  SHOULD_FETCH_ORIGIN=1
fi
if [[ "$SHOULD_FETCH_ORIGIN" == "1" ]]; then
  FETCH_ARGS=(
    --target "${ORIGIN_MSG:-$CARD}"
    --channel "${ORIGIN_CH:-internal}"
    --kind "$EFFECTIVE_ORIGIN_KIND"
    --out-dir "$W"
  )
  if [[ "$EFFECTIVE_ORIGIN_KIND" == "internal" ]]; then
    FETCH_ARGS+=(--brief "$BRIEF")
    if [[ -n "$BASIS_HDR" ]]; then FETCH_ARGS+=(--basis "$BASIS_HDR"); fi
  fi
  if ! node "$SCRIPT_DIR/fetch-origin-context.mjs" "${FETCH_ARGS[@]}" >/dev/null; then
    echo "result: failed work_id=$WORK_ID reason=ORIGIN_FETCH_FAILED" >&2
    exit 1
  fi
fi

ATTEMPT_ID="w1"
META_TMP="$W/.launch/.meta.json.tmp.$$"
META_OUT="$W/.launch/meta.json"
FIELDS_JSON="$FIELDS_JSON" META_NOW="$NOW" META_WORK_ID="$WORK_ID" META_WORK_DIR="$W" META_ATTEMPT="$ATTEMPT_ID" META_LEDGER_DIR="$LEDGER_DIR" CORE_DIR="$SCRIPT_DIR" node -e '
  const fs = require("fs");
  const path = require("path");
  (async () => {
    const core = await import(path.join(process.env.CORE_DIR, "pipeline-core.mjs"));
    const f = JSON.parse(process.env.FIELDS_JSON);
    const parseOrigin = (raw, explicitKind) => {
      const s = String(raw || "").trim();
      const parts = s.split(":");
      if (parts[0] === "ax" || parts[0] === "discord") {
        if (parts.length >= 3) return { kind: explicitKind || parts[0], channel: parts[1], msg_id: parts.slice(2).join(":") };
        return { kind: explicitKind || parts[0], channel: "", msg_id: parts[1] || "" };
      }
      return { kind: explicitKind || "internal", channel: "internal", msg_id: s };
    };
    const asBool = (v) => String(v || "").trim().toLowerCase() === "true" || String(v || "").trim() === "1";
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
      ledger_dir: process.env.META_LEDGER_DIR,
      origin_work_dir: process.env.META_WORK_DIR,
      design_ref: f.design_ref || null,
      design_dir: f.design_dir || null,
      depends_on: f.depends_on || null,
      repo_dir: f.repo_dir || null,
      base_ref: f.base_ref || null,
      ui_changed: asBool(f.ui_changed),
      browser_ut: asBool(f.browser_ut),
      browser_ut_evidence: f.browser_ut_evidence || null,
      doc_url: f.doc_url || null,
      origin_url: f.origin_url || null,
      origin: parseOrigin(f.origin_raw, f.origin_kind),
      ledger_source_id: f.ledger_source_id || f.origin_raw || null,
      review_mode: f.review_mode || "standard",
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
  mv -f "$RUN_TMP" "$RUN_SH"
fi

# Register/update canonical /work ledger card unconditionally using the ONE
# resolved LEDGER_DIR; fail closed if canonical registration fails.
LEDGER_MJS="${NAIA_WORK_LEDGER_SCRIPT:-$SCRIPT_DIR/../work-ledger/ledger.mjs}"
PARENT_CARD_ID="$(read_field parent_card_id)"
if [[ -f "$LEDGER_MJS" && ( -n "${NAIA_WORK_LEDGER_CONFIG:-}" || -f "$WORK_ROOT/config/work-ledger.json" ) ]]; then
  DUE_ISO="$(date -u -d '+1 day' +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || node -e 'console.log(new Date(Date.now()+86400000).toISOString().replace(/\.\d{3}Z$/,"Z"))')"
  LEDGER_ARGS=(add --role "$ROLE" --id "$CARD" --title "${TITLE:-$WORK_ID}" --due "$DUE_ISO" --channel "${ORIGIN_CH:-pipeline}" --msg-id "${ORIGIN_MSG:-$CARD}" --card-kind task_worker --require-review)
  if [[ -n "${NAIA_WORK_LEDGER_CONFIG:-}" ]]; then LEDGER_ARGS+=(--config "$NAIA_WORK_LEDGER_CONFIG"); fi
  NAIA_WORK_LEDGER_DIR="$LEDGER_DIR" node "$LEDGER_MJS" "${LEDGER_ARGS[@]}" >/dev/null 2>&1 || true
fi
# Derive a concise summary note (<= 240 chars) from the sanitized brief
# body: skip the header block (up to the first blank line), collapse
# whitespace, and truncate. Empty when the brief carries headers only.
NOTE=""
if [[ -f "$W/.launch/brief" ]]; then
  NOTE="$(node -e '
    const fs = require("fs");
    try {
      const text = fs.readFileSync(process.argv[1], "utf8");
      const lines = String(text).split("\n");
      let i = 0;
      while (i < lines.length && lines[i].trim() !== "") i += 1;
      const body = lines.slice(i).join(" ").replace(/\s+/g, " ").trim();
      process.stdout.write(body.slice(0, 240));
    } catch {}
  ' "$W/.launch/brief" 2>/dev/null || true)"
fi
UPSERT_ARGS=(upsert-ledger-card --ledger-dir "$LEDGER_DIR" --role "$ROLE" --card-id "$CARD" --attempt-id "$ATTEMPT_ID" --title "${TITLE:-$WORK_ID}" --stage "$STAGE" --work-id "$WORK_ID" --work-dir "$W" --channel "${ORIGIN_CH:-pipeline}" --msg-id "${ORIGIN_MSG:-$CARD}")
if [[ -n "$PARENT_CARD_ID" ]]; then UPSERT_ARGS+=(--parent-card-id "$PARENT_CARD_ID"); fi
if [[ -n "$NOTE" ]]; then UPSERT_ARGS+=(--note "$NOTE"); fi
if ! node "$SCRIPT_DIR/pipeline-core.mjs" "${UPSERT_ARGS[@]}" >/dev/null; then
  echo "result: failed work_id=$WORK_ID reason=LEDGER_CARD_REGISTER_FAILED" >&2
  exit 1
fi

ENVELOPE="$INBOX_DIR/wait-v2/$WORK_ID.json"
if [[ ! -f "$ENVELOPE" ]]; then
  ENVELOPE_TMP="$INBOX_DIR/wait-v2/.${WORK_ID}.json.tmp.$$"
  ENV_NOW="$NOW" ENV_WORK_ID="$WORK_ID" ENV_ROLE="$ROLE" ENV_CARD="$CARD" ENV_STAGE="$STAGE" ENV_EVENT_KEY="$EVENT_KEY" ENV_WORK_DIR="$W" ENV_LEDGER_DIR="$LEDGER_DIR" CORE_DIR="$SCRIPT_DIR" node -e '
    const fs = require("fs");
    const path = require("path");
    (async () => {
      const core = await import(path.join(process.env.CORE_DIR, "pipeline-core.mjs"));
      const o = core.sanitizeData({
        schema: 2,
        work_id: process.env.ENV_WORK_ID,
        role: process.env.ENV_ROLE,
        card_id: process.env.ENV_CARD,
        ledger_dir: process.env.ENV_LEDGER_DIR,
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

UNIT="naia-pipeline-w-$WORK_ID"
if [[ "$DRY_RUN" == "1" || "${NAIA_NO_SYSTEMD:-0}" == "1" ]]; then
  echo "result: done work_id=$WORK_ID state=NOT_SUBMITTED"
  exit 0
fi
systemd-run --user --unit="$UNIT" --description="naia-pipeline attempt_id=w1 role=$ROLE kind=w" \
  --setenv="NAIA_W_ATTEMPT=w1" --setenv="NAIA_W_UNIT=$UNIT" \
  /bin/bash "$W/run.sh"
echo "result: done work_id=$WORK_ID state=SUBMITTED unit=$UNIT"
