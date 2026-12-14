#!/usr/bin/env bash
# new-task-v2-sweep.sh - v2 inbox sweeper: 5-state classification, bounded
# retry, and crash-safe 3-step failure finalization.
#
# Five mutually exclusive states per unit (systemctl queried first; on query
# failure the state is left unchanged):
#   FAILED (429-first, abnormal exit, reboot-vanished) / SUCCEEDED /
#   RUNNING / STARTING (entry wait - never a failure) / NOT_SUBMITTED
# `r429.sh is $W` always runs BEFORE any `.done` (`^exit 0`) read.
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
#   sweep [--once]   (full loop; needs WORK_ROOT or --work-root)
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
  if ! out="$(systemctl --user show "$unit" -p LoadState -p ActiveState -p Description --value 2>/dev/null)"; then
    echo "QUERY_FAILED"
    return 0
  fi
  echo "$out" | paste -sd':' -
}

reset_failed_unit() {
  local unit="$1"
  if [[ "${NAIA_NO_SYSTEMD:-0}" != "1" ]]; then
    systemctl --user reset-failed "$unit" 2>/dev/null || true
  fi
}

entered_attempt() {
  local f="$1"
  [[ -f "$f" ]] || return 1
  grep -m1 -o -E '"attempt_id"[[:space:]]*:[[:space:]]*"[^"]*"' "$f" | sed -E 's/.*"attempt_id"[[:space:]]*:[[:space:]]*"//;s/"$//' || true
}

done_first_line() { [[ -f "$1/.done" ]] && head -n1 "$1/.done" || true; }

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
  local entered done_ok done_line
  if [[ "$kind" == "w" ]]; then entered="$workdir/.w-entered.json"; else entered="$workdir/.q-entered.json"; fi
  local ent_attempt
  ent_attempt="$(entered_attempt "$entered" || true)"

  if [[ "$kind" == "w" ]]; then
    done_line="$(done_first_line "$workdir")"
    if [[ -f "$workdir/.done" && ( "$ent_attempt" == "$attempt" || -z "$ent_attempt" ) ]]; then
      if "$SCRIPT_DIR/r429.sh" is "$workdir" >/dev/null 2>&1; then echo "state=FAILED reason=rate_limit_429"; exit 0; fi
      if ! echo "$done_line" | grep -q '^exit 0'; then echo "state=FAILED reason=abnormal_exit"; exit 0; fi
      echo "state=SUCCEEDED"; exit 0
    fi
    if [[ "$load" == "not-found" && -f "$entered" && "$ent_attempt" == "$attempt" && ! -f "$workdir/.done" ]]; then
      echo "state=FAILED reason=unit_vanished_after_entry"; exit 0
    fi
  else
    local chain="$workdir/.review-chain.done"
    if [[ -f "$chain" ]] && grep -q "\"attempt_id\"[[:space:]]*:[[:space:]]*\"$attempt\"" "$chain"; then
      echo "state=SUCCEEDED"; exit 0
    fi
    if [[ "$load" == "not-found" && -f "$entered" && "$ent_attempt" == "$attempt" && ! -f "$chain" ]]; then
      echo "state=FAILED reason=unit_vanished_after_entry"; exit 0
    fi
  fi

  if [[ "$load" == "loaded" ]] && echo "$desc" | grep -qE "(^|[[:space:]])attempt_id=${attempt}([[:space:]]|$)" ; then
    case "$active" in
      failed|inactive)
        if [[ "$kind" == "q" ]]; then
          if ! grep -q "\"attempt_id\"[[:space:]]*:[[:space:]]*\"$attempt\"" "$workdir/.review-chain.done" 2>/dev/null; then
            echo "state=FAILED reason=unit_inactive"; exit 0
          fi
        else
          if [[ ! -f "$workdir/.done" ]]; then echo "state=FAILED reason=unit_inactive"; exit 0; fi
        fi
        ;;
    esac
    if [[ -f "$entered" && "$ent_attempt" == "$attempt" ]]; then echo "state=RUNNING"; exit 0; fi
    if [[ ! -f "$entered" ]]; then echo "state=STARTING"; exit 0; fi
  fi

  if [[ "$load" == "not-found" && ! -f "$entered" ]]; then
    if [[ "$kind" == "w" && -f "$workdir/.done" ]]; then :; else echo "state=NOT_SUBMITTED"; exit 0; fi
    if [[ "$kind" == "q" && -f "$workdir/.review-chain.done" ]]; then :; else echo "state=NOT_SUBMITTED"; exit 0; fi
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
  local wake_dir="${NAIA_WAKE_DIR:-$workdir/wake}"
  local ledger_dir="${NAIA_WORK_LEDGER_DIR:-$workdir/work-ledger}"
  local key_hex
  key_hex="$(printf '%s' "$work_id" | sha256sum | cut -c1-16)"
  local fail_key="pf-$key_hex"
  local ts
  ts="$(date -u +%Y%m%d%H%M%S)$(date -u +%N | cut -c1-3)"
  local fail_file="${ts}-${fail_key}-route-${role}.md"
  local terminal="$workdir/.pipeline-terminal.json"
  if [[ -f "$terminal" ]]; then
    fail_key="$(grep -m1 -o -E '"fail_wake_key"[[:space:]]*:[[:space:]]*"[^"]*"' "$terminal" 2>/dev/null | sed -E 's/.*: *"([^"]*)"/\1/' || true)"
    fail_file="$(grep -m1 -o -E '"fail_wake_file"[[:space:]]*:[[:space:]]*"[^"]*"' "$terminal" 2>/dev/null | sed -E 's/.*: *"([^"]*)"/\1/' || true)"
    ts="$(grep -m1 -o -E '"failed_ts_17digit"[[:space:]]*:[[:space:]]*"[^"]*"' "$terminal" 2>/dev/null | sed -E 's/.*: *"([^"]*)"/\1/' || true)"
    [[ -n "$fail_key" ]] || fail_key="pf-$key_hex"
    [[ -n "$ts" ]] || ts="$(date -u +%Y%m%d%H%M%S)$(date -u +%N | cut -c1-3)"
    [[ -n "$fail_file" ]] || fail_file="${ts}-${fail_key}-route-${role}.md"
  fi

  crash_after() { [[ "${NAIA_CRASH_AFTER_STEP:-0}" == "$1" ]] && exit 1 || true; }

  # (a) terminal marker
  if [[ ! -f "$terminal" ]] || ! grep -q '"finalization_done"[[:space:]]*:[[:space:]]*true' "$terminal" 2>/dev/null; then
    local terminal_tmp="$workdir/.pipeline-terminal.json.tmp.$$"
    cat > "$terminal_tmp" <<EOF
{
  "schema": 2,
  "status": "failed",
  "reason": "$reason",
  "failed_ts_17digit": "$ts",
  "fail_wake_key": "$fail_key",
  "fail_wake_file": "$fail_file",
  "finalization_done": false
}
EOF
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
  if [[ -n "$src" ]]; then mv "$src" "$root/inbox-v2/failed/$work_id.json"; fi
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

  # (d) mark finalization complete only after (a)(b)(c) all verified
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
  local v
  v="$(grep -m1 -o -E "\"$2\"[[:space:]]*:[[:space:]]*\"[^\"]*\"" "$1" 2>/dev/null | sed -E 's/.*: *"([^"]*)"/\1/' || true)"
  if [[ -z "$v" ]]; then
    v="$(grep -m1 -o -E "\"$2\"[[:space:]]*:[[:space:]]*[0-9]+" "$1" 2>/dev/null | grep -o -E '[0-9]+$' || true)"
  fi
  printf '%s' "$v"
}

sweep_submit() {
  local kind="$1" workdir="$2" unit="$3" attempt="$4" role="$5"
  if [[ "${NAIA_NO_SYSTEMD:-0}" == "1" ]]; then
    echo "submit-pending kind=$kind unit=$unit attempt=$attempt" >> "$workdir/.submit-pending"
    return 0
  fi
  if [[ "$kind" == "w" ]]; then
    [[ -f "$workdir/run.sh" ]] || { echo "result: blocked reason=NO_RUN_SH work=$workdir" >&2; return 1; }
    systemd-run --user --unit="$unit" --description="naia-pipeline attempt_id=$attempt role=$role kind=w" /bin/bash "$workdir/run.sh"
  else
    NAIA_Q_ATTEMPT="$attempt" NAIA_Q_UNIT="$unit" systemd-run --user --unit="$unit" \
      --description="naia-pipeline attempt_id=$attempt role=$role kind=q" \
      --setenv="NAIA_Q_ATTEMPT=$attempt" --setenv="NAIA_Q_UNIT=$unit" \
      /bin/bash "$SCRIPT_DIR/chain-next.sh" "$workdir"
  fi
}

sweep_bump_retry() {
  local env_file="$1" side="$2" workdir="$3"
  TERMINAL_BUMP="$env_file" SIDE_BUMP="$side" /usr/bin/env node -e '
    const fs = require("fs");
    const p = process.env.TERMINAL_BUMP;
    const side = process.env.SIDE_BUMP;
    const env = JSON.parse(fs.readFileSync(p, "utf8"));
    const n = Number(env[side + "_failures"] ?? 0) + 1;
    env[side + "_failures"] = n;
    env[side + "_attempt"] = side + String(n + 1);
    fs.writeFileSync(p, JSON.stringify(env, null, 2) + "\n");
  '
  if [[ "$side" == "w" ]]; then
    rm -f "$workdir/.done" "$workdir/.w-entered.json"
  else
    rm -f "$workdir/.review-chain.done" "$workdir/.q-entered.json"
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
  local envelopes=()
  for d in wait-v2 started; do
    for f in "$root"/inbox-v2/"$d"/*.json; do [[ -f "$f" ]] && envelopes+=("$f"); done
  done
  for f in "$root"/inbox-v2/failed/*.json; do
    [[ -f "$f" ]] || continue
    wd="$(json_field "$f" work_dir)"
    if [[ -n "$wd" && -f "$wd/.pipeline-terminal.json" ]] && grep -q '"finalization_done"[[:space:]]*:[[:space:]]*true' "$wd/.pipeline-terminal.json"; then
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
    if [[ -f "$workdir/.pipeline-terminal.json" ]] && grep -q '"finalization_done"[[:space:]]*:[[:space:]]*true' "$workdir/.pipeline-terminal.json"; then
      echo "sweep: terminal $work_id"
      continue
    fi
    if [[ -f "$workdir/.pipeline-terminal.json" ]] && grep -q '"status"[[:space:]]*:[[:space:]]*"failed"' "$workdir/.pipeline-terminal.json" && ! grep -q '"finalization_done"[[:space:]]*:[[:space:]]*true' "$workdir/.pipeline-terminal.json"; then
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
    if [[ "$ws" == "state=SUCCEEDED" && "$qs" == "state=SUCCEEDED" ]]; then
      local terminal_tmp="$workdir/.pipeline-terminal.json.tmp.$$"
      cat > "$terminal_tmp" <<EOF
{
  "schema": 2,
  "status": "done",
  "work_id": "$work_id",
  "finalization_done": true
}
EOF
      mv -f "$terminal_tmp" "$workdir/.pipeline-terminal.json"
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
    if [[ "$qs" == "state=NOT_SUBMITTED" && "$ws" == "state=SUCCEEDED" ]]; then
      sweep_submit q "$workdir" "$q_unit" "$q_attempt" "$role" || true
      continue
    fi
    if [[ "$ws" == state=FAILED* ]]; then
      if [[ "$w_failures" -lt 3 ]]; then
        reset_failed_unit "$w_unit"
        sweep_bump_retry "$env_file" w "$workdir"
        sweep_submit w "$workdir" "$w_unit" "w$((w_failures + 2))" "$role" || true
      else
        "$0" finalize --workdir "$workdir" --role "$role" --work-id "$work_id" --reason "w_retry_exhausted" || true
        finalized=$((finalized + 1))
      fi
      continue
    fi
    if [[ "$qs" == state=FAILED* ]]; then
      if [[ "$q_failures" -lt 3 ]]; then
        reset_failed_unit "$q_unit"
        sweep_bump_retry "$env_file" q "$workdir"
        sweep_submit q "$workdir" "$q_unit" "q$((q_failures + 2))" "$role" || true
      else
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
