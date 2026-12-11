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
  line below merges dev→review→queue of one chain into one slot, so the two
  numbers can differ.

## Data flow

1. The projector `sync-ax-work-ledger.py` appends `workers` / `host` /
   `subscription` / `thresholds` to each role payload's `publication`
   (the same snapshot in every role file).
2. `@naia-adk/core` `loadWorkLedgers` validates and merges them
   (units deduped by name, first host/subscription wins).
3. The portal `/api/portal/ledger` passes them through and `WorkerPanel.tsx`
   renders them. Warning levels come only from the server-provided values.

## Config (single config: top-level `dashboard_panel` in `ledger-sources.json`)

No new config file. Missing keys render as `–`/empty lists, never an error.

- `host_mounts`: disk mounts to watch, e.g. `["/", "/home"]`.
- `subscription_cache_sec`: TTL (seconds) for the usage-command result, so a
  slow command never blocks the projection cycle.
- `usage_command`: plan-usage command, default `["muse", "usage"]`
  (reads `Window: N%` / `Weekly: N%`).
- `warn`: bar warning levels in percent
  (`cpu_pct`, `ram_pct`, `disk_pct`, `sub_pct`); out-of-range values are dropped.
- Max workers (`max_subagents`) comes from the other single config
  `tier-profile.json` (`parallel.manual.total` or `tiers.2.max_parallel`).

Unreadable values come down as `null` + `reason` (never a fake 0).
When the subscription cache expires and the command fails, the previous
values are shown with `stale: true`.
