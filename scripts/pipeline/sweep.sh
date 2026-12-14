#!/usr/bin/env bash
# sweep.sh - v2 active chain watcher (read-only).
#
# Reads English verdicts (`result: done`, `verdict: PASS`) plus optional
# localized aliases from NAIA_PIPELINE_ALIASES_FILE (JSON: any listed string
# is accepted wherever the canonical English token is), v2 attempt review
# directories (`rv-<slug>-g<gen>-r<1|2>-a<att>`), `.pipeline-terminal.json`,
# and child handoff envelopes. Alerts (stdout, one per line):
#   chain_broken  - stage: design r1 PASS with no r2, terminal, or handoff
#   failed        - terminal failed marker present
# Always exits 0 (watcher); `--dry` is accepted and implies read-only.
set -euo pipefail
SCRIPT_FILE="$(realpath -e "${BASH_SOURCE[0]}")"
SCRIPT_DIR="$(dirname "$SCRIPT_FILE")"

DRY=0
ROOTS=()
for a in "$@"; do
  if [[ "$a" == "--dry" ]]; then DRY=1; else ROOTS+=("$a"); fi
done
if [[ ${#ROOTS[@]} -eq 0 ]]; then ROOTS=("."); fi

PASS_TOKENS="verdict: PASS"
DONE_TOKENS="result: done"
if [[ -n "${NAIA_PIPELINE_ALIASES_FILE:-}" && -f "${NAIA_PIPELINE_ALIASES_FILE:-}" ]]; then
  EXTRA="$(node -e 'const fs=require("fs");const d=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));const v=[];const walk=x=>{if(typeof x==="string")v.push(x);else if(Array.isArray(x))x.forEach(walk);else if(x&&typeof x==="object")Object.values(x).forEach(walk)};walk(d);for(const x of new Set(v.filter(Boolean)))console.log(x)' "$NAIA_PIPELINE_ALIASES_FILE" | sed -E 's/[][\\.^$*+?{}()|]/\\\\&/g' | tr '\n' '|' | sed -E 's/\|$//')"
  if [[ -n "$EXTRA" ]]; then
    PASS_TOKENS="$PASS_TOKENS|$EXTRA"
    DONE_TOKENS="$DONE_TOKENS|$EXTRA"
  fi
fi

is_pass_line() { echo "$1" | grep -q -E "$PASS_TOKENS" || return 1; }
is_done_line() { echo "$1" | grep -q -E "$DONE_TOKENS" || return 1; }

alerts=0
for root in "${ROOTS[@]}"; do
  [[ -d "$root" ]] || continue
  for d in "$root"/*/; do
    [[ -d "$d" ]] || continue
    d="${d%/}"
    meta="$d/.launch/meta.json"
    [[ -f "$meta" ]] || continue
    stage="$(grep -m1 -o -E '"stage"[[:space:]]*:[[:space:]]*"[^"]*"' "$meta" | sed -E 's/.*: *"//;s/"$//' || true)"

    if [[ -f "$d/.pipeline-terminal.json" ]]; then
      if grep -q '"finalization_done"[[:space:]]*:[[:space:]]*true' "$d/.pipeline-terminal.json"; then
        continue
      fi
      if grep -q '"status"[[:space:]]*:[[:space:]]*"failed"' "$d/.pipeline-terminal.json"; then
        echo "alert=failed dir=$d"
        alerts=$((alerts + 1))
        continue
      fi
    fi

    if [[ "$stage" == "design" ]]; then
      if [[ -f "$d/.design-clean-pass.json" ]]; then continue; fi
      r1pass=0; r2present=0
      for rv in "$d"/rv-*-g*-r1-a*; do
        [[ -d "$rv" ]] || continue
        if [[ -f "$rv/review.md" ]] && is_pass_line "$(head -n1 "$rv/review.md")"; then r1pass=1; fi
      done
      for rv in "$d"/rv-*-g*-r2-a*; do [[ -d "$rv" ]] && r2present=1; done
      if [[ -f "$d/.child-fix-envelope.json" ]]; then continue; fi
      if [[ "$r1pass" == "1" && "$r2present" == "0" ]]; then
        echo "alert=chain_broken dir=$d detail=r1_PASS_without_r2_or_handoff"
        alerts=$((alerts + 1))
        continue
      fi
      if [[ "$r1pass" == "1" && "$r2present" == "1" ]]; then continue; fi
    fi

    if [[ -f "$d/RESULT.md" ]]; then
      first="$(grep -m1 -v '^[[:space:]]*$' "$d/RESULT.md" || true)"
      if is_done_line "$first"; then continue; fi
    fi
  done
done
echo "result: done alerts=$alerts"
exit 0
