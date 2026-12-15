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

# Strict HTTP/API/provider rate-limit signals only.
# Deliberately excludes bare `429` (timestamps/line numbers), `rate-limiter`
# filenames, and generic app errors such as `OPFS quota exceeded`.
RATE_RE='(HTTP(/[0-9.]+)?[[:space:]]+429\b|\bstatus([[:space:]]*code)?[[:space:]]*[:=][[:space:]]*429\b|\b429[[:space:]]+(Too[[:space:]]+Many[[:space:]]+Requests|rate[_ -]?limit|slow[[:space:]]+down|RESOURCE_EXHAUSTED)\b|\b(Too[[:space:]]+Many[[:space:]]+Requests|rate_limit_exceeded|rate_limit_error|tokens_per_minute|requests_per_minute|RESOURCE_EXHAUSTED|insufficient_quota|overloaded_error)\b|"(error|code|type)"[[:space:]]*:[[:space:]]*"(429|rate_limit|rate_limit_exceeded|too_many_requests|quota_exceeded|resource_exhausted)"|^(ERROR|FATAL|Error|ApiError|RateLimitError|HTTPError)[[:space:]:].*(\b429\b|rate[[:space:]_-]?limit|too[[:space:]]+many[[:space:]]+requests|quota[[:space:]]+exceeded|resource_exhausted))'
CODE_GREP_RE='^[^[:space:]]+\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|rb|php|sh|md|json|ya?ml):[0-9]+:'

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

# Prefer the current attempt's isolated log (`out.<attempt>.log`) when recorded
# in `.done`, so a stale 429 from an earlier attempt never poisons retries.
attempt=""
if [[ -f "$workdir/.done" ]]; then
  attempt="$(sed -n 's/.*attempt=\([A-Za-z0-9._-][A-Za-z0-9._-]*\).*/\1/p' "$workdir/.done" | head -n 1 || true)"
fi

log_files=()
if [[ -n "$attempt" && -f "$workdir/out.${attempt}.log" ]]; then
  log_files+=("$workdir/out.${attempt}.log")
elif [[ -f "$workdir/out.log" ]]; then
  log_files+=("$workdir/out.log")
fi
if [[ -f "$workdir/run.log" ]]; then
  log_files+=("$workdir/run.log")
fi

hit=0
if [[ -f "$workdir/.done" ]] && grep -qiE "$RATE_RE" "$workdir/.done" 2>/dev/null; then
  hit=1
fi

if [[ "$hit" == "0" ]]; then
  for f in "${log_files[@]}"; do
    # Inspect the tail of the current attempt log and ignore source-code grep hits (`file.ts:123:`).
    if tail -n 120 "$f" 2>/dev/null | grep -vE "$CODE_GREP_RE" | grep -qiE "$RATE_RE" 2>/dev/null; then
      hit=1
      break
    fi
  done
fi

if [[ "$hit" == "1" ]]; then
  echo "rate_limited: $workdir"
  exit 0
fi
exit 1
