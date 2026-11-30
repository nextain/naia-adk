#!/usr/bin/env bash
set -euo pipefail

find_quint() {
  if [ -n "${QUINT_BIN:-}" ] && [ -x "$QUINT_BIN" ]; then
    printf '%s\n' "$QUINT_BIN"
    return 0
  fi
  local root
  root="$(cd "$(dirname "$0")/.." && pwd)"
  for cand in \
    "$root/node_modules/.bin/quint" \
    "$(command -v quint || true)" \
    "${HOME:-}/.local/share/quint/node_modules/.bin/quint"; do
    if [ -n "$cand" ] && [ -x "$cand" ]; then
      printf '%s\n' "$cand"
      return 0
    fi
  done
  return 1
}

QUINT="$(find_quint || true)"
if [ -z "$QUINT" ]; then
  echo "ERROR: quint binary not found. Install @informalsystems/quint or set QUINT_BIN." >&2
  exit 2
fi

SAMPLES="${QUINT_SAMPLES:-10000}"
MAX_STEPS="${QUINT_MAX_STEPS:-25}"
SPEC_DIR="$(cd "$(dirname "$0")/../specs/quint" && pwd)"

echo "=== Quint Verification Harness ($("$QUINT" --version), samples=$SAMPLES, max-steps=$MAX_STEPS) ==="
PASS_COUNT=0
for qnt in "$SPEC_DIR"/*.qnt; do
  [ -f "$qnt" ] || continue
  base="$(basename "$qnt")"
  echo "--- Checking $base ---"
  "$QUINT" typecheck "$qnt"
  "$QUINT" run --max-samples="$SAMPLES" --max-steps="$MAX_STEPS" --invariant=allInvariants "$qnt"
  PASS_COUNT=$((PASS_COUNT + 1))
done
echo "=== QUINT_VERIFY_PASS ($PASS_COUNT models, 0 invariant violations) ==="
