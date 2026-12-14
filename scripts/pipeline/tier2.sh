#!/usr/bin/env bash
# tier2.sh - minimal upstream worker/reviewer candidate picker.
# Configuration lives in exactly one place: the tier profile JSON file
# (TIER_PROFILE_FILE env var, else ./tier-profile.json). Model names and
# command templates never live in this script.
#
#   tier2.sh names [--phase impl|design]
#   tier2.sh pick [--phase impl|design] [--mode pinned|dynamic] [--candidate ID] [--tier N] [--maker K] [--no-resume] [--allow-same-family-session] <role>
#   tier2.sh check-cross-family <id-a> <id-b>
#   tier2.sh line <id>
#
# When `--phase <step>` is passed, reads `profile.worker_steps[step].candidates`
# (failing closed with exit 2 on unknown/unconfigured step; never silently
# falling back to `tiers`).
set -euo pipefail
SCRIPT_FILE="$(realpath -e "${BASH_SOURCE[0]}")"
SCRIPT_DIR="$(dirname "$SCRIPT_FILE")"

TIER_N="${TIER_N:-2}"
PROFILE="${TIER_PROFILE_FILE:-./tier-profile.json}"

profile_get() {
  /usr/bin/env node -e '
    const fs = require("fs");
    const profile = JSON.parse(fs.readFileSync(process.env.PROFILE_PATH, "utf8"));
    const tier = String(process.env.TIER_N || "2");
    const phase = process.env.PICK_PHASE || "";
    const tierCands = (profile.tiers && profile.tiers[tier] && Array.isArray(profile.tiers[tier].candidates))
      ? profile.tiers[tier].candidates
      : [];
    const allTierCands = [];
    if (profile.tiers && typeof profile.tiers === "object") {
      for (const t of Object.values(profile.tiers)) {
        if (t && Array.isArray(t.candidates)) allTierCands.push(...t.candidates);
      }
    }
    const resolveCand = (entry) => {
      if (typeof entry === "string") {
        const found = tierCands.find((c) => (c.id || c.cli) === entry)
          || allTierCands.find((c) => (c.id || c.cli) === entry);
        return found || { id: entry, cli: entry, weight: 1 };
      }
      return entry;
    };

    if (phase) {
      const steps = profile.worker_steps && typeof profile.worker_steps === "object"
        ? profile.worker_steps
        : (profile.phases && typeof profile.phases === "object" ? profile.phases : null);
      const stepSpec = steps ? steps[phase] : null;
      if (!stepSpec || !Array.isArray(stepSpec.candidates) || stepSpec.candidates.length === 0) {
        console.error(`result: failed code=UNKNOWN_WORKER_STEP phase=${phase}`);
        process.exit(2);
      }
      const resolved = stepSpec.candidates.map(resolveCand);
      process.stdout.write(JSON.stringify(resolved));
      process.exit(0);
    }
    process.stdout.write(JSON.stringify(tierCands));
  '
}

need_profile() {
  if [[ ! -f "$PROFILE" ]]; then
    echo "result: failed code=MISSING_TIER_PROFILE path=$PROFILE" >&2
    exit 2
  fi
}

cmd="${1:-}"
case "$cmd" in
  names)
    need_profile
    shift || true
    phase=""
    while [[ $# -gt 0 ]]; do
      case "$1" in
        --phase) phase="${2:-}"; shift 2 ;;
        --tier) TIER_N="${2:-$TIER_N}"; shift 2 ;;
        *) echo "usage: tier2.sh names [--phase impl|design] [--tier N]" >&2; exit 2 ;;
      esac
    done
    CANDS_JSON="$(PROFILE_PATH="$PROFILE" TIER_N="$TIER_N" PICK_PHASE="$phase" profile_get)"
    printf '%s' "$CANDS_JSON" \
      | /usr/bin/env node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{for(const c of JSON.parse(s)){console.log(c.id||c.cli);}})'
    ;;
  pick)
    need_profile
    shift || true
    phase=""; mode="dynamic"; role=""; candidate=""; maker=""
    while [[ $# -gt 0 ]]; do
      case "$1" in
        --phase) phase="${2:-}"; shift 2 ;;
        --mode) mode="${2:-dynamic}"; shift 2 ;;
        --candidate) candidate="${2:-}"; shift 2 ;;
        --tier) TIER_N="${2:-$TIER_N}"; shift 2 ;;
        --maker) maker="${2:-}"; shift 2 ;;
        --no-resume|--allow-same-family-session) shift ;;
        *) role="$1"; shift ;;
      esac
    done
    if [[ -z "$role" ]]; then echo "usage: tier2.sh pick [--phase P] [--mode pinned|dynamic] [--candidate ID] [--tier N] <role>" >&2; exit 2; fi
    CANDS_JSON="$(PROFILE_PATH="$PROFILE" TIER_N="$TIER_N" PICK_PHASE="$phase" profile_get)"
    printf '%s' "$CANDS_JSON" \
      | PICK_MODE="$mode" PICK_CAND="$candidate" PICK_MAKER="$maker" /usr/bin/env node -e '
        let s = "";
        process.stdin.on("data", (d) => { s += d; }).on("end", () => {
          let cands = JSON.parse(s).filter((c) => (c.weight ?? 1) > 0);
          if (process.env.PICK_CAND) {
            const pinned = cands.find((c) => (c.id || c.cli) === process.env.PICK_CAND);
            if (!pinned) { console.error("result: failed code=UNKNOWN_CANDIDATE"); process.exit(1); }
            console.log(pinned.id || pinned.cli);
            return;
          }
          if (process.env.PICK_MAKER) {
            const makerObj = cands.find((c) => (c.id || c.cli) === process.env.PICK_MAKER);
            if (makerObj && makerObj.family) {
              cands = cands.filter((c) => c.family !== makerObj.family);
            }
          }
          if (cands.length === 0) { console.error("result: failed code=NO_CANDIDATE"); process.exit(1); }
          let pick = cands[0];
          if (process.env.PICK_MODE !== "pinned") {
            const total = cands.reduce((a, c) => a + (c.weight ?? 1), 0);
            let r = Math.random() * total;
            for (const c of cands) { r -= (c.weight ?? 1); if (r <= 0) { pick = c; break; } }
          }
          console.log(pick.id || pick.cli);
        });
      '
    ;;
  check-cross-family)
    need_profile
    a="${2:-}"; b="${3:-}"
    if [[ -z "$a" || -z "$b" ]]; then echo "usage: tier2.sh check-cross-family <id-a> <id-b>" >&2; exit 2; fi
    CANDS_JSON="$(PROFILE_PATH="$PROFILE" TIER_N="$TIER_N" PICK_PHASE="" profile_get)"
    printf '%s' "$CANDS_JSON" \
      | CHECK_A="$a" CHECK_B="$b" /usr/bin/env node -e '
        let s = "";
        process.stdin.on("data", (d) => { s += d; }).on("end", () => {
          const cands = JSON.parse(s);
          const fa = (cands.find((c) => (c.id || c.cli) === process.env.CHECK_A) || {}).family;
          const fb = (cands.find((c) => (c.id || c.cli) === process.env.CHECK_B) || {}).family;
          if (fa && fb && fa !== fb) { console.log(`cross-family ${process.env.CHECK_A} ${process.env.CHECK_B}`); }
          else { console.error("result: failed code=SAME_FAMILY"); process.exit(1); }
        });
      '
    ;;
  line)
    need_profile
    key="${2:-}"
    if [[ -z "$key" ]]; then echo "usage: tier2.sh line <id>" >&2; exit 2; fi
    CANDS_JSON="$(PROFILE_PATH="$PROFILE" TIER_N="$TIER_N" PICK_PHASE="" profile_get)"
    printf '%s' "$CANDS_JSON" \
      | LINE_KEY="$key" /usr/bin/env node -e '
        let s = "";
        process.stdin.on("data", (d) => { s += d; }).on("end", () => {
          const c = JSON.parse(s).find((x) => (x.id || x.cli) === process.env.LINE_KEY);
          if (!c) { console.error("result: failed code=UNKNOWN_CANDIDATE"); process.exit(1); }
          console.log(`# tier2: cli=${c.cli} model=${c.model} effort=${c.effort} id=${c.id || c.cli}`);
        });
      '
    ;;
  *)
    echo "usage: tier2.sh {names|pick|check-cross-family|line} [...]" >&2
    exit 2
    ;;
esac
