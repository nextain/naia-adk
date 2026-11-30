// Formal state-machine model of the ADK Brief -> Worker -> Review -> Ledger gate.
// Verifies invariants enacted after 2026-11-30 pipeline hardening:
//   1. NoPassWithoutReadableBasis: review cannot PASS if basis doc is auth-gated / unreadable.
//   2. NoSilentOriginDrop: if Discord origin existed, ORIGIN.md must reach both worker and review.
//   3. NoDuplicateActiveWorker: at most 1 active worker per card at any time.
//   4. TerminalCardMonotonic: once a card reaches done/dropped, it never silently reverts to open.
//   5. NoUnverifiedLiveClaim: live-execution requests cannot PASS on mock/static-only checks.

module adk_ledger_gate {
  type BriefState = str   // "none" | "submitted" | "rejected" | "started"
  type BasisKind  = str   // "none" | "auth_url_only" | "local_readable"
  type WorkerState = str  // "idle" | "running" | "done" | "failed"
  type ReviewState = str  // "none" | "pending" | "pass" | "fail"
  type CardState   = str  // "open" | "done" | "dropped"

  var briefState: BriefState
  var basisKind: BasisKind
  var hasDiscordOrigin: bool
  var originInjectedWorker: bool
  var originInjectedReview: bool
  var requiresLiveExec: bool
  var liveExecPerformed: bool
  var workerState: WorkerState
  var activeWorkers: int
  var reviewState: ReviewState
  var cardState: CardState
  var wasTerminal: bool

  action init = all {
    briefState' = "none",
    basisKind' = "none",
    hasDiscordOrigin' = false,
    originInjectedWorker' = false,
    originInjectedReview' = false,
    requiresLiveExec' = false,
    liveExecPerformed' = false,
    workerState' = "idle",
    activeWorkers' = 0,
    reviewState' = "none",
    cardState' = "open",
    wasTerminal' = false,
  }

  // Submit a brief with either auth-gated URL only or a readable local path,
  // and optionally a Discord origin + live-execution requirement.
  action submitBrief(bk: BasisKind, discordOrigin: bool, needLive: bool): bool = all {
    briefState == "none" or briefState == "rejected",
    cardState == "open",
    activeWorkers == 0,
    briefState' = "submitted",
    basisKind' = bk,
    hasDiscordOrigin' = discordOrigin,
    originInjectedWorker' = false,
    originInjectedReview' = false,
    requiresLiveExec' = needLive,
    liveExecPerformed' = false,
    workerState' = "idle",
    activeWorkers' = 0,
    reviewState' = "none",
    cardState' = cardState,
    wasTerminal' = wasTerminal,
  }

  // new-task.sh intake gate: rejects auth-gated URL-only basis docs immediately.
  action rejectAuthOnlyBrief = all {
    briefState == "submitted",
    basisKind == "auth_url_only",
    briefState' = "rejected",
    basisKind' = basisKind,
    hasDiscordOrigin' = hasDiscordOrigin,
    originInjectedWorker' = false,
    originInjectedReview' = false,
    requiresLiveExec' = requiresLiveExec,
    liveExecPerformed' = false,
    workerState' = "idle",
    activeWorkers' = 0,
    reviewState' = "none",
    cardState' = cardState,
    wasTerminal' = wasTerminal,
  }

  // new-task.sh intake gate: accepts readable local basis, injects ORIGIN.md if Discord origin exists,
  // and starts exactly 1 worker.
  action startWorker = all {
    briefState == "submitted",
    basisKind == "local_readable",
    cardState == "open",
    activeWorkers == 0,
    briefState' = "started",
    basisKind' = basisKind,
    hasDiscordOrigin' = hasDiscordOrigin,
    originInjectedWorker' = hasDiscordOrigin,
    originInjectedReview' = false,
    requiresLiveExec' = requiresLiveExec,
    liveExecPerformed' = false,
    workerState' = "running",
    activeWorkers' = 1,
    reviewState' = "none",
    cardState' = cardState,
    wasTerminal' = wasTerminal,
  }

  // Worker completes (either actually executed live or only static/mock).
  action finishWorker(didLive: bool): bool = all {
    workerState == "running",
    activeWorkers == 1,
    briefState' = briefState,
    basisKind' = basisKind,
    hasDiscordOrigin' = hasDiscordOrigin,
    originInjectedWorker' = originInjectedWorker,
    originInjectedReview' = hasDiscordOrigin, // make-review.sh injects $W/ORIGIN.md
    requiresLiveExec' = requiresLiveExec,
    liveExecPerformed' = didLive,
    workerState' = "done",
    activeWorkers' = 0,
    reviewState' = "pending",
    cardState' = cardState,
    wasTerminal' = wasTerminal,
  }

  // Reviewer passes ONLY when basis is readable, origin was injected if present,
  // and live-exec requirement (if any) was actually executed.
  action reviewPass = all {
    reviewState == "pending",
    basisKind == "local_readable",
    (not(hasDiscordOrigin) or originInjectedReview),
    (not(requiresLiveExec) or liveExecPerformed),
    briefState' = briefState,
    basisKind' = basisKind,
    hasDiscordOrigin' = hasDiscordOrigin,
    originInjectedWorker' = originInjectedWorker,
    originInjectedReview' = originInjectedReview,
    requiresLiveExec' = requiresLiveExec,
    liveExecPerformed' = liveExecPerformed,
    workerState' = workerState,
    activeWorkers' = activeWorkers,
    reviewState' = "pass",
    cardState' = cardState,
    wasTerminal' = wasTerminal,
  }

  // Reviewer fails whenever any gate condition is unmet (or defect found).
  action reviewFail = all {
    reviewState == "pending",
    briefState' = briefState,
    basisKind' = basisKind,
    hasDiscordOrigin' = hasDiscordOrigin,
    originInjectedWorker' = originInjectedWorker,
    originInjectedReview' = originInjectedReview,
    requiresLiveExec' = requiresLiveExec,
    liveExecPerformed' = liveExecPerformed,
    workerState' = workerState,
    activeWorkers' = activeWorkers,
    reviewState' = "fail",
    cardState' = cardState,
    wasTerminal' = wasTerminal,
  }

  // Close card once review passed (or drop explicitly).
  action closeCardDone = all {
    cardState == "open",
    reviewState == "pass",
    activeWorkers == 0,
    briefState' = briefState,
    basisKind' = basisKind,
    hasDiscordOrigin' = hasDiscordOrigin,
    originInjectedWorker' = originInjectedWorker,
    originInjectedReview' = originInjectedReview,
    requiresLiveExec' = requiresLiveExec,
    liveExecPerformed' = liveExecPerformed,
    workerState' = workerState,
    activeWorkers' = 0,
    reviewState' = reviewState,
    cardState' = "done",
    wasTerminal' = true,
  }

  action dropCard = all {
    cardState == "open",
    activeWorkers == 0,
    briefState' = briefState,
    basisKind' = basisKind,
    hasDiscordOrigin' = hasDiscordOrigin,
    originInjectedWorker' = originInjectedWorker,
    originInjectedReview' = originInjectedReview,
    requiresLiveExec' = requiresLiveExec,
    liveExecPerformed' = liveExecPerformed,
    workerState' = workerState,
    activeWorkers' = 0,
    reviewState' = reviewState,
    cardState' = "dropped",
    wasTerminal' = true,
  }

  // Retry after reviewFail resets briefState to none while keeping card open.
  action retryAfterFail = all {
    reviewState == "fail",
    cardState == "open",
    activeWorkers == 0,
    briefState' = "none",
    basisKind' = "none",
    hasDiscordOrigin' = false,
    originInjectedWorker' = false,
    originInjectedReview' = false,
    requiresLiveExec' = false,
    liveExecPerformed' = false,
    workerState' = "idle",
    activeWorkers' = 0,
    reviewState' = "none",
    cardState' = cardState,
    wasTerminal' = wasTerminal,
  }

  action step = any {
    nondet bk = oneOf(Set("auth_url_only", "local_readable"))
    nondet orig = oneOf(Set(true, false))
    nondet live = oneOf(Set(true, false))
    submitBrief(bk, orig, live),
    rejectAuthOnlyBrief,
    startWorker,
    nondet didLive = oneOf(Set(true, false))
    finishWorker(didLive),
    reviewPass,
    reviewFail,
    closeCardDone,
    dropCard,
    retryAfterFail,
  }

  // === Safety Invariants ===
  val noPassWithoutReadableBasis =
    (reviewState == "pass") implies (basisKind == "local_readable")

  val noSilentOriginDrop = all {
    ((workerState == "running" or workerState == "done") and hasDiscordOrigin)
      implies originInjectedWorker,
    ((reviewState == "pending" or reviewState == "pass") and hasDiscordOrigin)
      implies originInjectedReview,
  }

  val noDuplicateActiveWorker =
    activeWorkers >= 0 and activeWorkers <= 1

  val terminalCardMonotonic =
    wasTerminal implies (cardState == "done" or cardState == "dropped")

  val noUnverifiedLiveClaim =
    (reviewState == "pass" and requiresLiveExec) implies liveExecPerformed

  val allInvariants = all {
    noPassWithoutReadableBasis,
    noSilentOriginDrop,
    noDuplicateActiveWorker,
    terminalCardMonotonic,
    noUnverifiedLiveClaim,
  }
}
