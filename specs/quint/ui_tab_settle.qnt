// Formal state-machine model of AxDashboardApp <-> AxDashboardEmbed tab & controller lifecycle.
// Models the exact 2026-11-30 oscillation livelock bug (Wave 4.7 -> fixed in Wave 4.9 628b0cbb):
//   In Wave 4.7: openDoc -> loadLedgerLazy() -> track("work") overwrote tabRef="work"
//                -> initialTab prop flipped "docs"->"work" -> useMemo destroyed & recreated controller -> livelock.
//   In Wave 4.9: data fetch wrappers NEVER overwrite tabRef; initialTab is pinned per rev.

module web_shell_tabs {
  type TabId = str // "docs" | "work" | "schedule" | "decisions"

  var userSelectedTab: TabId
  var tabRef: TabId
  var initialTabProp: TabId
  var controllerEpoch: int
  var docOpen: bool
  var ledgerLoading: bool
  var remountsSinceUserAction: int

  action init = all {
    userSelectedTab' = "docs",
    tabRef' = "docs",
    initialTabProp' = "docs",
    controllerEpoch' = 1,
    docOpen' = false,
    ledgerLoading' = false,
    remountsSinceUserAction' = 0,
  }

  // User clicks a top tab: updates userSelectedTab and tabRef, resets remount counter.
  action userClickTab(t: TabId): bool = all {
    userSelectedTab' = t,
    tabRef' = t,
    initialTabProp' = initialTabProp, // pinned per rev; does NOT trigger controller recreation
    controllerEpoch' = controllerEpoch,
    docOpen' = if (t == "docs") docOpen else false,
    ledgerLoading' = false,
    remountsSinceUserAction' = 0,
  }

  // Opening a doc triggers lazy background ledger load for the right-hand cards side panel.
  // Wave 4.9 invariant: loadLedgerLazy does NOT overwrite tabRef or initialTabProp!
  action openDocAndLoadLedgerLazy = all {
    userSelectedTab == "docs",
    userSelectedTab' = userSelectedTab,
    tabRef' = tabRef,
    initialTabProp' = initialTabProp,
    controllerEpoch' = controllerEpoch,
    docOpen' = true,
    ledgerLoading' = true,
    remountsSinceUserAction' = remountsSinceUserAction,
  }

  // Background ledger fetch settles cleanly without mutating active tab or remounting controller.
  action finishLedgerLazy = all {
    ledgerLoading == true,
    userSelectedTab' = userSelectedTab,
    tabRef' = tabRef,
    initialTabProp' = initialTabProp,
    controllerEpoch' = controllerEpoch,
    docOpen' = docOpen,
    ledgerLoading' = false,
    remountsSinceUserAction' = remountsSinceUserAction,
  }

  // Explicit workspace rev bump (e.g. external tool write): allowed at most once per write event,
  // snapshots current tabRef into initialTabProp cleanly.
  action workspaceRevBump = all {
    remountsSinceUserAction == 0,
    userSelectedTab' = userSelectedTab,
    tabRef' = tabRef,
    initialTabProp' = tabRef,
    controllerEpoch' = controllerEpoch + 1,
    docOpen' = false,
    ledgerLoading' = false,
    remountsSinceUserAction' = remountsSinceUserAction + 1,
  }

  action step = any {
    nondet t = oneOf(Set("docs", "work", "schedule", "decisions"))
    userClickTab(t),
    openDocAndLoadLedgerLazy,
    finishLedgerLazy,
    workspaceRevBump,
  }

  // === Safety Invariants ===
  // 1. Background data fetches never hijack the user's active tabRef.
  val dataFetchNeverMutatesActiveTab =
    tabRef == userSelectedTab

  // 2. Controller never oscillates / livelocks without user action.
  val noControllerRemountLoop =
    remountsSinceUserAction <= 1

  // 3. When a doc is open, active tabRef must remain "docs".
  val openDocImpliesDocsTab =
    docOpen implies (tabRef == "docs")

  val allInvariants = all {
    dataFetchNeverMutatesActiveTab,
    noControllerRemountLoop,
    openDocImpliesDocsTab,
  }
}
