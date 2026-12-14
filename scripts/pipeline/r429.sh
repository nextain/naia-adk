#!/usr/bin/env bash
# r429.sh - shared 429 (rate-limit) pre-check for w/q units.
# Usage: r429.sh is <workdir>
#   exit 0  -> the unit hit a rate limit (429) and must NOT count as success
#   exit != 0 -> no rate-limit signal
# Checked BEFORE any `$W/.done` (`^exit 0`) read so a `.done = exit 0`
# paired with a 429 log line is never mistaken for success.
set -euo pipefail
SCRIPT_FILE="$(realpath -e "${BASH_SOURCE[0]}")"
SCRIPT_DIR="$(dirname "$SCRIPT_FILE")"

RATE_RE='429|rate[_ -]?limit|too many requests|quota[_ -]?exceeded|RESOURCE_EXHAUSTED'

cmd="${1:-}"
if [[ "$cmd" != "is" ]]; then
  echo "usage: r429.sh is <workdir>" >&2
  exit 2
fi
workdir="${2:-}"
if [[ -z "$workdir" ]]; then
  echo "usage: r429.sh is <workdir>" >&2
  exit 2
fi

hit=0
for f in "$workdir/.done" "$workdir/out.log" "$workdir/run.log"; do
  if [[ -f "$f" ]] && grep -qiE "$RATE_RE" "$f" 2>/dev/null; then
    hit=1
    break
  fi
done

if [[ "$hit" == "1" ]]; then
  echo "rate_limited: $workdir"
  exit 0
fi
exit 1
