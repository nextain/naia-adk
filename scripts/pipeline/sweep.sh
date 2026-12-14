#!/usr/bin/env bash
# sweep.sh - v2 active chain watcher (read-only).
#
# Reads anchored English verdicts (`result: done`, `verdict: PASS`) plus
# optional localized aliases from NAIA_PIPELINE_ALIASES_FILE, v2 attempt
# review directories (`rv-<slug>-g<gen>-r<1|2>-a<att>`), checks ONLY the
# latest generation `gN` (so superseded generations do not cause false alerts),
# `.pipeline-terminal.json`, and verified child handoff envelopes.
# Alerts (stdout, one per line):
#   chain_broken  - stage: design latest gN r1 PASS with no r2, terminal, or valid handoff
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
  PASS_EXTRA="$(node -e 'const fs=require("fs");const d=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));for(const x of (Array.isArray(d.verdict_pass)?d.verdict_pass:[]))if(typeof x==="string")console.log(x.replace(/[[\]\\^$.*+?{}()|]/g, String.fromCharCode(92)+"$&"))' "$NAIA_PIPELINE_ALIASES_FILE" | tr '\n' '|' | sed -E 's/\|$//')"
  DONE_EXTRA="$(node -e 'const fs=require("fs");const d=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));for(const k of ["result_done","done_result","done_result_aliases"])for(const x of (Array.isArray(d[k])?d[k]:[]))if(typeof x==="string")console.log(x.replace(/[[\]\\^$.*+?{}()|]/g, String.fromCharCode(92)+"$&"))' "$NAIA_PIPELINE_ALIASES_FILE" | tr '\n' '|' | sed -E 's/\|$//')"
  [[ -z "$PASS_EXTRA" ]] || PASS_TOKENS="$PASS_TOKENS|$PASS_EXTRA"
  [[ -z "$DONE_EXTRA" ]] || DONE_TOKENS="$DONE_TOKENS|$DONE_EXTRA"
fi

is_pass_line() { printf '%s\n' "$1" | grep -q -E "^[[:space:]]*(${PASS_TOKENS})([[:space:]]|$)" || return 1; }
is_done_line() { printf '%s\n' "$1" | grep -q -E "^[[:space:]]*(${DONE_TOKENS})([[:space:]]|$)" || return 1; }

child_handoff_valid() {
  local root="$1" workdir="$2"
  local ptr="$workdir/.child-fix-envelope.json"
  [[ -f "$ptr" ]] || return 1
  local cid cdir
  cid="$(P_FILE="$ptr" node -e 'const fs=require("fs");try{process.stdout.write(String(JSON.parse(fs.readFileSync(process.env.P_FILE,"utf8")).child_work_id||""));}catch{}')"
  cdir="$(P_FILE="$ptr" node -e 'const fs=require("fs");try{process.stdout.write(String(JSON.parse(fs.readFileSync(process.env.P_FILE,"utf8")).child_dir||""));}catch{}')"
  [[ -n "$cid" ]] || return 1
  if [[ -f "$root/inbox-v2/wait-v2/$cid.json" || -f "$root/inbox-v2/started/$cid.json" || -f "$root/inbox-v2/failed/$cid.json" ]]; then
    return 0
  fi
  if [[ -n "$cdir" && -f "$cdir/.pipeline-terminal.json" ]]; then
    return 0
  fi
  if [[ -f "$root/$cid/.pipeline-terminal.json" ]]; then
    return 0
  fi
  return 1
}

alerts=0
for root in "${ROOTS[@]}"; do
  [[ -d "$root" ]] || continue
  for d in "$root"/*/; do
    [[ -d "$d" ]] || continue
    d="${d%/}"
    meta="$d/.launch/meta.json"
    [[ -f "$meta" ]] || continue
    stage="$(M_FILE="$meta" node -e 'const fs=require("fs");try{process.stdout.write(String(JSON.parse(fs.readFileSync(process.env.M_FILE,"utf8")).stage||""));}catch{}')"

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
      work_slug="$(basename "$d")"
      max_gen=0
      for rv in "$root"/rv-"$work_slug"-g*-r1-a* "$d"/rv-*-g*-r1-a*; do
        [[ -d "$rv" && -f "$rv/review.md" ]] || continue
        g="$(basename "$rv" | sed -nE 's/^rv-.*-g([0-9]+)-r1-a[0-9]+$/\1/p')"
        if [[ -n "$g" && "$g" -gt "$max_gen" ]]; then max_gen="$g"; fi
      done
      if [[ "$max_gen" -gt 0 ]]; then
        r1_pass=0
        r2_pass=0
        for r1rv in "$root"/rv-"$work_slug"-g"$max_gen"-r1-a* "$d"/rv-*-g"$max_gen"-r1-a*; do
          [[ -d "$r1rv" && -f "$r1rv/review.md" ]] || continue
          if is_pass_line "$(head -n1 "$r1rv/review.md")"; then r1_pass=1; fi
        done
        for r2rv in "$root"/rv-"$work_slug"-g"$max_gen"-r2-a* "$d"/rv-*-g"$max_gen"-r2-a*; do
          [[ -d "$r2rv" && -f "$r2rv/review.md" ]] || continue
          if is_pass_line "$(head -n1 "$r2rv/review.md")"; then r2_pass=1; fi
        done
        if child_handoff_valid "$root" "$d"; then continue; fi
        if [[ "$r1_pass" == "1" && "$r2_pass" == "0" ]]; then
          echo "alert=chain_broken dir=$d detail=r1_PASS_without_r2_or_handoff"
          alerts=$((alerts + 1))
          continue
        fi
        if [[ "$r1_pass" == "1" && "$r2_pass" == "1" ]]; then continue; fi
      fi
    fi

    if [[ -f "$d/RESULT.md" ]]; then
      first="$(grep -m1 -v '^[[:space:]]*$' "$d/RESULT.md" || true)"
      if is_done_line "$first"; then continue; fi
    fi
  done
done
echo "result: done alerts=$alerts"
exit 0
