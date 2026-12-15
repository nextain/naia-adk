#!/usr/bin/env bash
# install-release.sh - atomic upstream release installer with v1 rollback.
#
# install:   install-release.sh --release <dir> --prefix <dir>
#   copies <dir> to `<prefix>.new-<ts>`, swaps the `<prefix>/current`
#   symlink atomically, keeps the previous release path for rollback.
# rollback:  install-release.sh --rollback --prefix <dir>
set -euo pipefail
SCRIPT_FILE="$(realpath -e "${BASH_SOURCE[0]}")"
SCRIPT_DIR="$(dirname "$SCRIPT_FILE")"

RELEASE=""; PREFIX=""; ROLLBACK=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --release) RELEASE="${2:-}"; shift 2 ;;
    --prefix) PREFIX="${2:-}"; shift 2 ;;
    --rollback) ROLLBACK=1; shift ;;
    *) echo "usage: install-release.sh --release <dir> --prefix <dir> | --rollback --prefix <dir>" >&2; exit 2 ;;
  esac
done
if [[ -z "$PREFIX" ]]; then
  echo "usage: install-release.sh --release <dir> --prefix <dir> | --rollback --prefix <dir>" >&2
  exit 2
fi

STATE="$PREFIX/.install-state.json"
if [[ "$ROLLBACK" == "1" ]]; then
  [[ -f "$STATE" ]] || { echo "result: failed code=NO_INSTALL_STATE" >&2; exit 1; }
  PREV="$(grep -m1 -o -E '"previous"[[:space:]]*:[[:space:]]*"[^"]*"' "$STATE" | sed -E 's/.*: *"//;s/"$//' || true)"
  CUR="$(grep -m1 -o -E '"current"[[:space:]]*:[[:space:]]*"[^"]*"' "$STATE" | sed -E 's/.*: *"//;s/"$//' || true)"
  [[ -n "$PREV" && -d "$PREV" ]] || { echo "result: failed code=NO_ROLLBACK_TARGET" >&2; exit 1; }
  ln -s "$PREV" "$PREFIX/.current.tmp.$$" && mv -Tf "$PREFIX/.current.tmp.$$" "$PREFIX/current"
  STATE_PATH="$STATE" /usr/bin/env node -e '
    const fs = require("fs");
    const p = process.env.STATE_PATH;
    const s = JSON.parse(fs.readFileSync(p, "utf8"));
    const cur = s.current; s.current = s.previous; s.previous = cur;
    s.rolled_back_at = new Date().toISOString();
    fs.writeFileSync(p, JSON.stringify(s, null, 2) + "\n");
  '
  echo "result: done action=rollback current=$PREV previous=$CUR"
  exit 0
fi

[[ -n "$RELEASE" && -d "$RELEASE" ]] || { echo "usage: install-release.sh --release <dir> --prefix <dir>" >&2; exit 2; }
mkdir -p "$PREFIX/releases"
TS="$(date -u +%Y%m%dT%H%M%SZ)-$$"
DEST="$PREFIX/releases/$(basename "$RELEASE")-$TS"
cp -a "$RELEASE" "$DEST"
REL_REAL="$(realpath -e "$RELEASE")"
LOCK_SRC=""
if [[ -f "$REL_REAL/vendor/ledger-lock.mjs" ]]; then
  LOCK_SRC="$REL_REAL/vendor/ledger-lock.mjs"
elif [[ -f "$REL_REAL/../../packages/core/ledger-lock.mjs" ]]; then
  LOCK_SRC="$REL_REAL/../../packages/core/ledger-lock.mjs"
fi
if [[ -n "$LOCK_SRC" ]]; then
  mkdir -p "$DEST/vendor"
  cp -p "$LOCK_SRC" "$DEST/vendor/ledger-lock.mjs"
fi
if [[ -f "$DEST/pipeline-core.mjs" ]]; then
  if ! TARGET_CORE="$DEST/pipeline-core.mjs" /usr/bin/env node -e 'import("node:url").then((u) => import(u.pathToFileURL(process.env.TARGET_CORE).href)).then(() => process.exit(0))' >/dev/null 2>&1; then
    echo "result: failed code=RELEASE_IMPORT_VERIFY_FAILED dest=$DEST" >&2
    rm -rf "$DEST"
    exit 1
  fi
fi
PREV=""
if [[ -L "$PREFIX/current" ]]; then PREV="$(readlink "$PREFIX/current")"; fi
ln -s "$DEST" "$PREFIX/.current.tmp.$$" && mv -Tf "$PREFIX/.current.tmp.$$" "$PREFIX/current"
cat > "$STATE" <<EOF
{
  "schema": 2,
  "current": "$DEST",
  "previous": "$PREV",
  "installed_at": "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
}
EOF
echo "result: done action=install current=$DEST previous=$PREV"
