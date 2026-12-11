# Dashboard worker panel (live AI concurrent threads)

The work view's worker cell shows measured systemd units, host stats, and
plan usage at a glance. It starts collapsed and still shows a one-line
summary while collapsed.

## Behavior

- A toggle button collapses/expands the cell. The state persists in browser
  `localStorage` (`ax-worker-panel-open`); collapsed is the default.
- Collapsed summary: `Workers N/24 · CPU x% · RAM y% · Disk z% · Plan w%`
  (N = actually running units, 24 = max workers, disk/plan show the max).
- Expanded: CPU/RAM/disk/plan bars (highlighted past the warning level) plus
  per-role live workers (unit, description, elapsed, CPU, memory).
  Roles with no workers show a single `No running workers.` line.
- `N/24` counts services actually running under systemd; the `Issue slots`
  line below merges dev→review→queue of one chain into one slot
  (`publication.active_subagents`), so the two numbers can differ.

## Data flow

1. The projector `sync-ax-work-ledger.py` appends `workers` / `host` /
   `subscription` / `thresholds` to each role payload's `publication`
   (the same snapshot in every role file).
2. `@naia-adk/core` `loadWorkLedgers` validates and merges them
   (units deduped by name, first host/subscription wins).
3. The portal `/api/portal/ledger` passes them through and `WorkerPanel.tsx`
   renders them. Warning levels come only from the server-provided values.

## Config (single config: top-level `dashboard_panel` in `ledger-sources.json`) — example below

No new config file. A missing key skips that collection, and the cell shows
`–`/an empty list/`null` + `reason` (never a fake 0). There are no hardcoded
default commands, periods, or timeouts in the code.

- `host_mounts`: disk mounts to watch, e.g. `["/", "/home"]`.
  Missing means an empty disk list.
- `systemctl_timeout_sec`: timeout (seconds) for the batched systemd query.
  Missing means no per-unit detail (start time, CPU, memory) is collected;
  units still show by ledger title or name.
- `usage_command` + `subscription_cache_sec` + `usage_timeout_sec`: the usage
  command runs only when all three keys are present. If any is missing, nothing
  runs and `subscription` comes down as `null` + `reason: "not configured"`.
  A TTL cache keeps a slow command from blocking the projection cycle, and
  failures are cached for the TTL too. When the cache expires and the command
  then fails, the previous values are shown with `stale: true`.
- `stale_after_sec`: when the host snapshot (`host.observed_at`) is older than
  this, the cell shows `stale (last HH:MM)` in Seoul time. Missing means no
  staleness label. Travels down inside `thresholds.stale_after_sec`.
- `unowned_role`: panel-side bucket name for **units** no role claims.
  Missing means the literal `unassigned` group. This bucket file is
  rewritten every run (an empty list when there are no orphans), so stale
  ghost workers/cards never linger. Ledger **card** attribution is unchanged:
  cards stay in their own ledger file (source role on inference miss). A
  role-prefix-less orphan unit's synthesized card also shows on the
  `<unowned_role>` ledger line. When changing `unowned_role`, delete the
  old-named json file by hand.
- `warn`: bar warning levels in percent
  (`cpu_pct`, `ram_pct`, `disk_pct`, `sub_pct`); out-of-range values are dropped.
- Max workers (`max_subagents`) comes from the other single config
  `tier-profile.json` (`parallel.manual.total` or `tiers.2.max_parallel`).

## Unit "what is it doing" and the numbers

- Each unit description is a human-readable value, picked in order:
  (a) the linked ledger worker row/card title when a card names the unit,
  (b) otherwise the work-folder name mined ONLY from the `argv[]=` args of
  the unit ExecStart (e.g. `minho-alarm30-1211`: cut from `argv[]=` to the
  next ` ; `, look at `/`-leading args only, take the parent directory name
  for file args, drop digit-only names and names containing `]` — so the
  real `ExecStart` trailer `stop_time=[n/a]`·`status=0/0` can never leak in
  as a folder name),
  (c) otherwise the unit name. Raw command prefixes such as
  `/usr/bin/bash .../run-mem.sh` are never shown. systemd Description is
  deliberately not shown verbatim before (b): on real units it duplicates
  the ExecStart command line.
- The expanded `Issue slots` number is `publication.active_subagents`
  (passed through server and screen as-is), not the ledger liveThreads count.
