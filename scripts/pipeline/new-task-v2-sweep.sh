#!/usr/bin/env bash
# new-task-v2-sweep.sh - v2 inbox sweeper: 5-state classification, bounded
# retry, atomic envelope transition, and crash-safe 3-step failure finalization.
#
# Five mutually exclusive states per unit (systemctl queried first; on query
# failure the state is left unchanged):
#   FAILED (429-first, abnormal exit, reboot-vanished) / SUCCEEDED /
#   RUNNING / STARTING (entry wait - never a failure) / NOT_SUBMITTED
# (Plus WAITING when chain-next recorded an explicit `.q-waiting.json` marker.)
# `r429.sh is $W` always runs BEFORE any `.done` (`^exit 0\b`) read, and `.done`
# requires matching `.w-entered.json`.
#
# Failure finalization is 3 ordered idempotent steps per sweep pass:
#   (a) guarantee `$W/.pipeline-terminal.json` failed marker (with
#       fail_wake_key), (b) move the envelope to `failed/`, (c) publish the
#       owner wake file once (skipped when the wake file, its session ACK, or
#       its archived copy already exists - SIGKILL recovery posts 0
#       duplicates, 1 post total).
#
# Subcommands (tests drive these directly):
#   classify --workdir D --attempt A --kind w|q --unit U
#   finalize --workdir D --role R --work-id W [--reason R]
#   sweep [--work-root D] [--once]
set -euo pipefail
SCRIPT_FILE="$(realpath -e "${BASH_SOURCE[0]}")"
SCRIPT_DIR="$(dirname "$SCRIPT_FILE")"

unit_query() {
  local unit="$1"
  if [[ -n "${SYSTEMCTL_STUB_FILE:-}" && -f "${SYSTEMCTL_STUB_FILE:-}" ]]; then
    local line
    line="$(grep -m1 -E "^$unit=" "$SYSTEMCTL_STUB_FILE" || true)"
    if [[ -z "$line" ]]; then echo "QUERY_FAILED"; return 0; fi
    echo "${line#*=}"
    return 0
  fi
  local out
  if ! out="$(systemctl --user show "$unit" -p LoadState -p ActiveState -p Description 2>/dev/null)"; then
    echo "QUERY_FAILED"
    return 0
  fi
  local load="" active="" desc="" has_kv=0 line
  while IFS= read -r line; do
    case "$line" in
      LoadState=*) load="${line#LoadState=}"; has_kv=1 ;;
      ActiveState=*) active="${line#ActiveState=}"; has_kv=1 ;;
      Description=*) desc="${line#Description=}"; has_kv=1 ;;
    esac
  done <<< "$out"
  if [[ "$has_kv" == "1" ]]; then
    printf '%s:%s:%s\n' "$load" "$active" "$desc"
  else
    echo "$out" | paste -sd':' -
  fi
}

reset_failed_unit() {
  local unit="$1"
  if [[ "${NAIA_NO_SYSTEMD:-0}" != "1" ]]; then
    systemctl --user reset-failed "$unit" 2>/dev/null || true
  fi
}

json_prop() {
  local f="$1" key="$2"
  [[ -f "$f" ]] || return 0
  F_PATH="$f" F_KEY="$key" node -e '
    const fs = require("fs");
    try {
      const o = JSON.parse(fs.readFileSync(process.env.F_PATH, "utf8"));
      const v = o?.[process.env.F_KEY];
      if (v !== undefined && v !== null) process.stdout.write(String(v));
    } catch {}
  '
}

entered_attempt() {
  json_prop "$1" attempt_id
}

done_first_line() { [[ -f "$1/.done" ]] && head -n1 "$1/.done" || true; }

resolve_wake_dir() {
  local workdir="$1" role="$2"
  if [[ -n "${NAIA_WAKE_DIR_TEMPLATE:-}" ]]; then
    local tpl="$NAIA_WAKE_DIR_TEMPLATE"
    tpl="${tpl//\{role\}/$role}"
    tpl="${tpl//%ROLE%/$role}"
    printf '%s' "$tpl"
    return 0
  fi
  if [[ -n "${NAIA_WAKE_ROOT:-}" ]]; then
    printf '%s' "$NAIA_WAKE_ROOT/$role"
    return 0
  fi
  if [[ -n "${NAIA_WAKE_DIR:-}" ]]; then
    local d="$NAIA_WAKE_DIR"
    d="${d//\{role\}/$role}"
    printf '%s' "$d"
    return 0
  fi
  printf '%s' "$workdir/wake/$role"
}

cmd_classify() {
  local workdir="" attempt="" kind="" unit=""
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --workdir) workdir="${2:-}"; shift 2 ;;
      --attempt) attempt="${2:-}"; shift 2 ;;
      --kind) kind="${2:-}"; shift 2 ;;
      --unit) unit="${2:-}"; shift 2 ;;
      *) echo "usage: classify --workdir D --attempt A --kind w|q --unit U" >&2; exit 2 ;;
    esac
  done
  if [[ -z "$workdir" || -z "$attempt" || -z "$kind" || -z "$unit" ]]; then
    echo "usage: classify --workdir D --attempt A --kind w|q --unit U" >&2; exit 2
  fi
  local q
  q="$(unit_query "$unit")"
  if [[ "$q" == "QUERY_FAILED" ]]; then echo "state=UNKNOWN reason=query_failed"; exit 0; fi
  local load active desc
  load="$(echo "$q" | cut -d: -f1)"; active="$(echo "$q" | cut -d: -f2)"; desc="$(echo "$q" | cut -d: -f3-)"
  local entered done_line
  if [[ "$kind" == "w" ]]; then entered="$workdir/.w-entered.json"; else entered="$workdir/.q-entered.json"; fi
  local ent_attempt
  ent_attempt="$(entered_attempt "$entered" || true)"

  if [[ "$kind" == "w" ]]; then
    done_line="$(done_first_line "$workdir")"
    if [[ -f "$workdir/.done" && -f "$entered" && "$ent_attempt" == "$attempt" ]]; then
      if "$SCRIPT_DIR/r429.sh" is "$workdir" >/dev/null 2>&1; then echo "state=FAILED reason=rate_limit_429"; exit 0; fi
      if ! echo "$done_line" | grep -qE '^exit 0([[:space:]]|$)'; then echo "state=FAILED reason=abnormal_exit"; exit 0; fi
      echo "state=SUCCEEDED"; exit 0
    fi
    if [[ "$load" == "not-found" && -f "$entered" && "$ent_attempt" == "$attempt" && ! -f "$workdir/.done" ]]; then
      echo "state=FAILED reason=unit_vanished_after_entry"; exit 0
    fi
  else
    local chain="$workdir/.review-chain.done"
    local chain_attempt=""
    if [[ -f "$chain" ]]; then chain_attempt="$(json_prop "$chain" attempt_id)"; fi
    if [[ -n "$chain_attempt" && "$chain_attempt" == "$attempt" ]]; then
      echo "state=SUCCEEDED"; exit 0
    fi
    # Explicit wait marker written by chain-next.sh on 429 or unfinished w:
    # never misclassify as FAILED(unit_inactive) or unit_vanished_after_entry.
    local wait_file="$workdir/.q-waiting.json"
    if [[ -f "$wait_file" ]]; then
      local wait_att wait_reason
      wait_att="$(json_prop "$wait_file" attempt_id)"
      wait_reason="$(json_prop "$wait_file" reason)"
      if [[ "$wait_att" == "$attempt" ]]; then
        echo "state=WAITING reason=${wait_reason:-waiting}"
        exit 0
      fi
    fi
    # Deterministic non-transient review failure (verdict=FAIL, diff_policy_failed, design_loop_capped):
    # classify with explicit reason so sweep finalizes once instead of burning 3 redundant retries.
    local rfail_file="$workdir/.review-verdict-fail.json"
    if [[ -f "$rfail_file" ]]; then
      local rfail_att rfail_reason
      rfail_att="$(json_prop "$rfail_file" attempt_id)"
      rfail_reason="$(json_prop "$rfail_file" reason)"
      if [[ "$rfail_att" == "$attempt" ]]; then
        echo "state=FAILED reason=${rfail_reason:-review_verdict_fail}"
        exit 0
      fi
    fi
    if [[ "$load" == "not-found" && -f "$entered" && "$ent_attempt" == "$attempt" && ! -f "$chain" ]]; then
      echo "state=FAILED reason=unit_vanished_after_entry"; exit 0
    fi
  fi

  if [[ "$load" == "loaded" ]] && echo "$desc" | grep -qE "(^|[[:space:]])attempt_id=${attempt}([[:space:]]|$)" ; then
    case "$active" in
      failed|inactive)
        if [[ "$kind" == "q" ]]; then
          local c_att=""
          if [[ -f "$workdir/.review-chain.done" ]]; then c_att="$(json_prop "$workdir/.review-chain.done" attempt_id)"; fi
          if [[ "$c_att" != "$attempt" ]]; then
            echo "state=FAILED reason=unit_inactive"; exit 0
          fi
        else
          if [[ ! -f "$workdir/.done" || ! -f "$entered" || "$ent_attempt" != "$attempt" ]]; then
            echo "state=FAILED reason=unit_inactive"; exit 0
          fi
        fi
        ;;
    esac
    if [[ -f "$entered" && "$ent_attempt" == "$attempt" ]]; then echo "state=RUNNING"; exit 0; fi
    if [[ ! -f "$entered" ]]; then echo "state=STARTING"; exit 0; fi
  fi

  if [[ "$load" == "not-found" && ! -f "$entered" ]]; then
    if [[ "$kind" == "w" ]]; then
      if [[ ! -f "$workdir/.done" ]]; then echo "state=NOT_SUBMITTED"; exit 0; fi
      echo "state=UNKNOWN reason=stale_done_without_entry"; exit 0
    else
      if [[ ! -f "$workdir/.review-chain.done" ]]; then echo "state=NOT_SUBMITTED"; exit 0; fi
      echo "state=UNKNOWN reason=stale_chain_done_without_entry"; exit 0
    fi
  fi
  echo "state=UNKNOWN reason=unmatched"
}

cmd_finalize() {
  local workdir="" role="" work_id="" reason="failed"
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --workdir) workdir="${2:-}"; shift 2 ;;
      --role) role="${2:-}"; shift 2 ;;
      --work-id) work_id="${2:-}"; shift 2 ;;
      --reason) reason="${2:-}"; shift 2 ;;
      *) echo "usage: finalize --workdir D --role R --work-id W [--reason R]" >&2; exit 2 ;;
    esac
  done
  if [[ -z "$workdir" || -z "$role" || -z "$work_id" ]]; then
    echo "usage: finalize --workdir D --role R --work-id W [--reason R]" >&2; exit 2
  fi
  local wake_dir
  wake_dir="$(resolve_wake_dir "$workdir" "$role")"
  local meta_ledger=""
  if [[ -f "$workdir/.launch/meta.json" ]]; then
    meta_ledger="$(json_prop "$workdir/.launch/meta.json" ledger_dir)"
  fi
  local ledger_dir="${meta_ledger:-${NAIA_WORK_LEDGER_DIR:-/var/lib/nextain-ax-portal/work-ledger}}"
  local key_hex
  key_hex="$(printf '%s' "$work_id" | sha256sum | cut -c1-16)"
  local fail_key="pf-$key_hex"
  local ts
  ts="$(date -u +%Y%m%d%H%M%S)$(date -u +%N | cut -c1-3)"
  local fail_file="${ts}-${fail_key}-route-${role}.md"
  local terminal="$workdir/.pipeline-terminal.json"
  if [[ -f "$terminal" ]]; then
    local existing_key existing_file existing_ts
    existing_key="$(json_prop "$terminal" fail_wake_key)"
    existing_file="$(json_prop "$terminal" fail_wake_file)"
    existing_ts="$(json_prop "$terminal" failed_ts_17digit)"
    [[ -n "$existing_key" ]] && fail_key="$existing_key"
    [[ -n "$existing_ts" ]] && ts="$existing_ts"
    [[ -n "$existing_file" ]] && fail_file="$existing_file"
  fi

  crash_after() { [[ "${NAIA_CRASH_AFTER_STEP:-0}" == "$1" ]] && exit 1 || true; }

  # (a) terminal marker (atomic via Node JSON)
  local fin_done
  fin_done="$(json_prop "$terminal" finalization_done)"
  if [[ ! -f "$terminal" || "$fin_done" != "true" ]]; then
    local terminal_tmp="$workdir/.pipeline-terminal.json.tmp.$$"
    T_REASON="$reason" T_TS="$ts" T_KEY="$fail_key" T_FILE="$fail_file" T_WID="$work_id" node -e '
      const fs = require("fs");
      const obj = {
        schema: 2,
        status: "failed",
        work_id: process.env.T_WID,
        reason: process.env.T_REASON,
        failed_ts_17digit: process.env.T_TS,
        fail_wake_key: process.env.T_KEY,
        fail_wake_file: process.env.T_FILE,
        finalization_done: false,
      };
      fs.writeFileSync(process.argv[1], JSON.stringify(obj, null, 2) + "\n");
    ' "$terminal_tmp"
    mv -f "$terminal_tmp" "$terminal"
  fi
  crash_after 1

  # (b) envelope -> failed/
  local root
  root="$(dirname "$workdir")"
  local src=""
  for d in wait-v2 started; do
    if [[ -f "$root/inbox-v2/$d/$work_id.json" ]]; then src="$root/inbox-v2/$d/$work_id.json"; break; fi
  done
  mkdir -p "$root/inbox-v2/failed"
  if [[ -n "$src" ]]; then mv -f "$src" "$root/inbox-v2/failed/$work_id.json"; fi
  crash_after 2

  # (c) publish wake once
  mkdir -p "$wake_dir" "$wake_dir/.archived"
  local ack="$ledger_dir/wake-received/$role/$fail_key.acked.json"
  if [[ ! -f "$wake_dir/$fail_file" && ! -f "$ack" && ! -f "$wake_dir/.archived/$fail_file" ]]; then
    local wake_tmp="$wake_dir/.${fail_file}.tmp.$$"
    {
      echo "[PIPELINE_FAILED] work_id=$work_id role=$role reason=$reason"
      echo ""
      echo "The pipeline run failed. Inspect the work directory for logs."
    } > "$wake_tmp"
    mv -f "$wake_tmp" "$wake_dir/$fail_file"
  fi
  crash_after 3

  # (d) close the canonical ledger card as dropped (best effort; never fails finalize).
  fin_card="$(json_prop "$workdir/.launch/meta.json" card_id)"
  if [[ -n "$fin_card" ]]; then
    node "$SCRIPT_DIR/pipeline-core.mjs" close-ledger-card \
      --ledger-dir "${meta_ledger:-${NAIA_WORK_LEDGER_DIR:-/var/lib/nextain-ax-portal/work-ledger}}" \
      --role "$role" --card-id "$fin_card" --status dropped --reason "$reason" \
      --work-dir "$workdir" >/dev/null 2>&1 || true
  fi

  # (e) mark finalization complete only after (a)(b)(c) all verified
  if [[ -f "$terminal" ]] && [[ -f "$root/inbox-v2/failed/$work_id.json" ]] \
    && { [[ -f "$wake_dir/$fail_file" || -f "$ack" || -f "$wake_dir/.archived/$fail_file" ]]; }; then
    TERMINAL_PATH="$terminal" /usr/bin/env node -e '
      const fs = require("fs");
      const p = process.env.TERMINAL_PATH;
      const t = JSON.parse(fs.readFileSync(p, "utf8"));
      t.finalization_done = true;
      const tmp = p + ".tmp-" + process.pid;
      fs.writeFileSync(tmp, JSON.stringify(t, null, 2) + "\n");
      fs.renameSync(tmp, p);
    '
  fi
  echo "result: done work_id=$work_id fail_wake_key=$fail_key"
}

json_field() {
  json_prop "$1" "$2"
}

sweep_submit() {
  local kind="$1" workdir="$2" unit="$3" attempt="$4" role="$5"
  if [[ "${NAIA_NO_SYSTEMD:-0}" == "1" ]]; then
    echo "submit-pending kind=$kind unit=$unit attempt=$attempt" >> "$workdir/.submit-pending"
    return 0
  fi
  if [[ "$kind" == "w" ]]; then
    [[ -f "$workdir/run.sh" ]] || { echo "result: blocked reason=NO_RUN_SH work=$workdir" >&2; return 1; }
    systemd-run --user --unit="$unit" --description="naia-pipeline attempt_id=$attempt role=$role kind=w" \
      --setenv="NAIA_W_ATTEMPT=$attempt" --setenv="NAIA_W_UNIT=$unit" \
      /bin/bash "$workdir/run.sh"
  else
    NAIA_Q_ATTEMPT="$attempt" NAIA_Q_UNIT="$unit" systemd-run --user --unit="$unit" \
      --description="naia-pipeline attempt_id=$attempt role=$role kind=q" \
      --setenv="NAIA_Q_ATTEMPT=$attempt" --setenv="NAIA_Q_UNIT=$unit" \
      /bin/bash "$SCRIPT_DIR/chain-next.sh" "$workdir"
  fi
}

sweep_bump_retry() {
  local env_file="$1" side="$2" workdir="$3" reason="${4:-failed}"
  local next_attempt
  next_attempt="$(TERMINAL_BUMP="$env_file" SIDE_BUMP="$side" WORK_DIR="$workdir" FAIL_REASON="$reason" /usr/bin/env node -e '
    const fs = require("fs");
    const path = require("path");
    const p = process.env.TERMINAL_BUMP;
    const side = process.env.SIDE_BUMP;
    const workdir = process.env.WORK_DIR;
    const env = JSON.parse(fs.readFileSync(p, "utf8"));
    const prevAttempt = env[side + "_attempt"] || (side + "1");
    const n = Number(env[side + "_failures"] ?? 0) + 1;
    const nextAttempt = side + String(n + 1);
    env[side + "_failures"] = n;
    env[side + "_attempt"] = nextAttempt;
    const tmp = path.join(path.dirname(p), "." + path.basename(p) + ".tmp-" + process.pid);
    fs.writeFileSync(tmp, JSON.stringify(env, null, 2) + "\n");
    fs.renameSync(tmp, p);
    const logLine = JSON.stringify({
      at: new Date().toISOString(),
      side,
      prev_attempt: prevAttempt,
      next_attempt: nextAttempt,
      failures: n,
      reason: process.env.FAIL_REASON,
    }) + "\n";
    fs.appendFileSync(path.join(workdir, ".dispatch-failures.jsonl"), logLine);
    if (side === "w") {
      const metaPath = path.join(workdir, ".launch", "meta.json");
      if (fs.existsSync(metaPath)) {
        try {
          const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
          meta.attempt_id = nextAttempt;
          if (!meta.ledger_dir) {
            meta.ledger_dir = env.ledger_dir || process.env.NAIA_WORK_LEDGER_DIR || "/var/lib/nextain-ax-portal/work-ledger";
          }
          const mtmp = metaPath + ".tmp-" + process.pid;
          fs.writeFileSync(mtmp, JSON.stringify(meta, null, 2) + "\n");
          fs.renameSync(mtmp, metaPath);
        } catch {}
      }
    }
    process.stdout.write(nextAttempt);
  ')"
  if [[ "$side" == "w" ]]; then
    rm -f "$workdir/.done" "$workdir/.w-entered.json"
    local r="" c="" ld=""
    if [[ -f "$workdir/.launch/meta.json" ]]; then
      r="$(json_prop "$workdir/.launch/meta.json" role)"
      c="$(json_prop "$workdir/.launch/meta.json" card_id)"
      ld="$(json_prop "$workdir/.launch/meta.json" ledger_dir)"
    fi
    [[ -n "$r" ]] || r="$(json_prop "$env_file" role)"
    [[ -n "$c" ]] || c="$(json_prop "$env_file" card_id)"
    [[ -n "$ld" ]] || ld="$(json_prop "$env_file" ledger_dir)"
    ld="${ld:-${NAIA_WORK_LEDGER_DIR:-/var/lib/nextain-ax-portal/work-ledger}}"
    if [[ -n "$r" && -n "$c" ]]; then
      if ! node "$SCRIPT_DIR/pipeline-core.mjs" upsert-ledger-card \
        --ledger-dir "$ld" --role "$r" --card-id "$c" --attempt-id "$next_attempt" \
        --work-dir "$workdir" >/dev/null; then
        echo "result: failed workdir=$workdir reason=LEDGER_CARD_UPDATE_FAILED attempt=$next_attempt" >&2
        return 1
      fi
    fi
  else
    rm -f "$workdir/.review-chain.done" "$workdir/.q-entered.json" "$workdir/.q-waiting.json"
  fi
}

transition_to_started() {
  local root="$1" env_file="$2" work_id="$3" workdir="$4"
  local started_dir="$root/inbox-v2/started"
  local started_file="$started_dir/$work_id.json"
  mkdir -p "$started_dir" "$workdir/.launch"
  if [[ "$env_file" == "$root/inbox-v2/wait-v2/$work_id.json" && -f "$env_file" ]]; then
    mv -f "$env_file" "$started_file"
  fi
  if [[ ! -f "$workdir/.launch/dispatched" ]]; then
    local disp_tmp="$workdir/.launch/.dispatched.tmp.$$"
    D_WID="$work_id" D_NOW="$(date -u +%Y-%m-%dT%H:%M:%SZ)" node -e '
      const fs = require("fs");
      fs.writeFileSync(process.argv[1], JSON.stringify({ work_id: process.env.D_WID, dispatched_at: process.env.D_NOW }, null, 2) + "\n");
    ' "$disp_tmp"
    mv -f "$disp_tmp" "$workdir/.launch/dispatched"
  fi
}

cmd_sweep() {
  local root=""
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --work-root) root="${2:-}"; shift 2 ;;
      --once) shift ;;
      *) echo "usage: sweep [--work-root D] [--once]" >&2; exit 2 ;;
    esac
  done
  root="${root:-${NAIA_WORK_ROOT:-./work}}"

  # Crash recovery: sanitize and unlink any leftover *.raw.md in wait-v2/.
  for raw_f in "$root"/inbox-v2/wait-v2/*.raw.md; do
    [[ -f "$raw_f" ]] || continue
    stem="$(basename "$raw_f" .raw.md)"
    node "$SCRIPT_DIR/pipeline-core.mjs" sanitize --in "$raw_f" --out "$root/inbox-v2/wait-v2/${stem}.sanitized.md" >/dev/null 2>&1 || true
    rm -f "$raw_f"
  done

  local envelopes=()
  for d in wait-v2 started; do
    for f in "$root"/inbox-v2/"$d"/*.json; do [[ -f "$f" ]] && envelopes+=("$f"); done
  done
  for f in "$root"/inbox-v2/failed/*.json; do
    [[ -f "$f" ]] || continue
    wd="$(json_field "$f" work_dir)"
    if [[ -n "$wd" && -f "$wd/.pipeline-terminal.json" ]] && [[ "$(json_prop "$wd/.pipeline-terminal.json" finalization_done)" == "true" ]]; then
      continue
    fi
    envelopes+=("$f")
  done
  local swept=0 finalized=0
  for env_file in ${envelopes[@]+"${envelopes[@]}"}; do
    swept=$((swept + 1))
    work_id="$(json_field "$env_file" work_id)"
    role="$(json_field "$env_file" role)"
    workdir="$(json_field "$env_file" work_dir)"
    [[ -n "$work_id" && -n "$workdir" && -d "$workdir" ]] || { echo "sweep: skip unreadable $env_file"; continue; }
    if [[ -f "$workdir/.pipeline-terminal.json" ]] && [[ "$(json_prop "$workdir/.pipeline-terminal.json" finalization_done)" == "true" ]]; then
      echo "sweep: terminal $work_id"
      continue
    fi
    if [[ -f "$workdir/.pipeline-terminal.json" ]] && [[ "$(json_prop "$workdir/.pipeline-terminal.json" status)" == "failed" ]] && [[ "$(json_prop "$workdir/.pipeline-terminal.json" finalization_done)" != "true" ]]; then
      "$0" finalize --workdir "$workdir" --role "$role" --work-id "$work_id" || true
      finalized=$((finalized + 1))
      continue
    fi
    w_attempt="$(json_field "$env_file" w_attempt)"; [[ -z "$w_attempt" ]] && w_attempt="w1"
    q_attempt="$(json_field "$env_file" q_attempt)"; [[ -z "$q_attempt" ]] && q_attempt="q1"
    w_failures="$(json_field "$env_file" w_failures)"; [[ -z "$w_failures" ]] && w_failures="0"
    q_failures="$(json_field "$env_file" q_failures)"; [[ -z "$q_failures" ]] && q_failures="0"
    w_unit="naia-pipeline-w-$work_id"
    q_unit="naia-pipeline-q-$work_id"
    ws="$("$0" classify --workdir "$workdir" --attempt "$w_attempt" --kind w --unit "$w_unit")"
    qs="$("$0" classify --workdir "$workdir" --attempt "$q_attempt" --kind q --unit "$q_unit")"
    echo "sweep: $work_id w=$ws q=$qs"

    # Transition wait-v2 -> started atomically once both w and q are active or succeeded.
    if [[ ( "$ws" == "state=RUNNING" || "$ws" == "state=SUCCEEDED" ) && ( "$qs" == "state=RUNNING" || "$qs" == "state=SUCCEEDED" ) ]]; then
      transition_to_started "$root" "$env_file" "$work_id" "$workdir"
      env_file="$root/inbox-v2/started/$work_id.json"
    fi

    if [[ "$ws" == "state=SUCCEEDED" && "$qs" == "state=SUCCEEDED" ]]; then
      local terminal_tmp="$workdir/.pipeline-terminal.json.tmp.$$"
      T_WID="$work_id" node -e '
        const fs = require("fs");
        const obj = {
          schema: 2,
          status: "done",
          work_id: process.env.T_WID,
          finalization_done: true,
        };
        fs.writeFileSync(process.argv[1], JSON.stringify(obj, null, 2) + "\n");
      ' "$terminal_tmp"
      mv -f "$terminal_tmp" "$workdir/.pipeline-terminal.json"
      # Close the canonical ledger card as done (best effort; never fails sweep).
      local done_card done_ledger
      done_card="$(json_field "$env_file" card_id)"
      if [[ -z "$done_card" && -f "$workdir/.launch/meta.json" ]]; then
        done_card="$(json_prop "$workdir/.launch/meta.json" card_id)"
      fi
      done_ledger="$(json_field "$env_file" ledger_dir)"
      if [[ -z "$done_ledger" && -f "$workdir/.launch/meta.json" ]]; then
        done_ledger="$(json_prop "$workdir/.launch/meta.json" ledger_dir)"
      fi
      if [[ -n "$done_card" ]]; then
        node "$SCRIPT_DIR/pipeline-core.mjs" close-ledger-card \
          --ledger-dir "${done_ledger:-${NAIA_WORK_LEDGER_DIR:-/var/lib/nextain-ax-portal/work-ledger}}" \
          --role "$role" --card-id "$done_card" --status done \
          --work-dir "$workdir" >/dev/null 2>&1 || true
      fi
      finalized=$((finalized + 1))
      continue
    fi
    if [[ "$ws" == "state=STARTING" || "$qs" == "state=STARTING" ]]; then
      continue
    fi
    if [[ "$ws" == "state=NOT_SUBMITTED" ]]; then
      sweep_submit w "$workdir" "$w_unit" "$w_attempt" "$role" || true
      continue
    fi
    if [[ "$qs" == state=WAITING* && "$ws" == "state=SUCCEEDED" ]]; then
      rm -f "$workdir/.q-waiting.json" "$workdir/.q-entered.json"
      reset_failed_unit "$q_unit"
      sweep_submit q "$workdir" "$q_unit" "$q_attempt" "$role" || true
      continue
    fi
    if [[ "$qs" == "state=NOT_SUBMITTED" && "$ws" == "state=SUCCEEDED" ]]; then
      sweep_submit q "$workdir" "$q_unit" "$q_attempt" "$role" || true
      continue
    fi
    if [[ "$ws" == state=FAILED* ]]; then
      if [[ "$w_failures" -lt 3 ]]; then
        reset_failed_unit "$w_unit"
        sweep_bump_retry "$env_file" w "$workdir" "$ws"
        sweep_submit w "$workdir" "$w_unit" "w$((w_failures + 2))" "$role" || true
      else
        reset_failed_unit "$w_unit"
        "$0" finalize --workdir "$workdir" --role "$role" --work-id "$work_id" --reason "w_retry_exhausted" || true
        finalized=$((finalized + 1))
      fi
      continue
    fi
    if [[ "$qs" == state=FAILED* ]]; then
      local q_reason="${qs#state=FAILED reason=}"
      if [[ "$q_reason" == "review_verdict_fail" || "$q_reason" == "diff_policy_failed" || "$q_reason" == "design_loop_capped" || "$q_reason" == "browser_ut_gate_failed" || "$q_reason" == "browser_ut_evidence_missing" ]]; then
        reset_failed_unit "$q_unit"
        "$0" finalize --workdir "$workdir" --role "$role" --work-id "$work_id" --reason "$q_reason" || true
        finalized=$((finalized + 1))
      elif [[ "$q_failures" -lt 3 ]]; then
        reset_failed_unit "$q_unit"
        sweep_bump_retry "$env_file" q "$workdir" "$qs"
        sweep_submit q "$workdir" "$q_unit" "q$((q_failures + 2))" "$role" || true
      else
        reset_failed_unit "$q_unit"
        "$0" finalize --workdir "$workdir" --role "$role" --work-id "$work_id" --reason "q_retry_exhausted" || true
        finalized=$((finalized + 1))
      fi
      continue
    fi
  done
  echo "result: done swept=$swept finalized=$finalized"
}

sub="${1:-sweep}"
case "$sub" in
  classify) shift; cmd_classify "$@" ;;
  finalize) shift; cmd_finalize "$@" ;;
  sweep) shift; cmd_sweep "$@" ;;
  *) echo "usage: new-task-v2-sweep.sh {classify|finalize|sweep} [...]" >&2; exit 2 ;;
esac
