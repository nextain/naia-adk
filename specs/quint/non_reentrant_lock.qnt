// Formal state-machine model for browser Web Locks (navigator.locks) non-reentrancy
// and chat turn / approval / TTS-tail liveness (Wave 4.9 -> Wave 4.12 regression spec).
//
// Models the exact Wave 4.9 P0 bug:
//   vivari-workspace-rpc.ts executeAxToolChecked held "naia-ax-opfs-write", then
//   called executeAxTool -> ax-store.ts withAxWriteLock("naia-ax-opfs-write").
//   In Chrome, navigator.locks is strictly non-reentrant -> permanent turn deadlock.
module web_locks_turn {
  var heldLocks: Set[str]
  var deadlocked: bool
  // "idle" | "awaiting_approval" | "running_tool" | "speaking_tts" | "stalled"
  var turnState: str
  var approvalPending: bool
  var ttsActive: bool
  var completedTurns: int

  action init = all {
    heldLocks' = Set(),
    deadlocked' = false,
    turnState' = "idle",
    approvalPending' = false,
    ttsActive' = false,
    completedTurns' = 0,
  }

  // User starts a new turn. If TTS voice tail is still active, it MUST be cancelled
  // before dispatching the new turn so the turn never stalls waiting for TTS.
  action userSendPrompt = all {
    turnState == "idle" or turnState == "speaking_tts",
    ttsActive' = false,
    turnState' = "running_tool",
    heldLocks' = heldLocks,
    deadlocked' = deadlocked,
    approvalPending' = approvalPending,
    completedTurns' = completedTurns,
  }

  // Sensitive write requires explicit user approval (no lock held while waiting).
  action requestApproval = all {
    turnState == "running_tool",
    heldLocks == Set(),
    turnState' = "awaiting_approval",
    approvalPending' = true,
    heldLocks' = heldLocks,
    deadlocked' = deadlocked,
    ttsActive' = ttsActive,
    completedTurns' = completedTurns,
  }

  // User approves (APPROVE-... or session allow); turn resumes cleanly without lock held.
  action resolveApproval = all {
    turnState == "awaiting_approval",
    approvalPending,
    heldLocks == Set(),
    turnState' = "running_tool",
    approvalPending' = false,
    heldLocks' = heldLocks,
    deadlocked' = deadlocked,
    ttsActive' = ttsActive,
    completedTurns' = completedTurns,
  }

  // Safe Wave 4.12 executeAxToolChecked: authorizeWrite runs unlocked, then
  // inner ax-store.ts withAxWriteLock acquires "naia-ax-opfs-write" once and releases it.
  action axToolAtomicWrite = all {
    turnState == "running_tool",
    not(approvalPending),
    not(heldLocks.contains("naia-ax-opfs-write")),
    heldLocks' = heldLocks,
    deadlocked' = deadlocked,
    turnState' = "speaking_tts",
    approvalPending' = approvalPending,
    ttsActive' = true,
    completedTurns' = completedTurns + 1,
  }

  // Direct OPFS file write (non-AX): acquires & releases "naia-ax-opfs-write" cleanly.
  action directOpfsWrite = all {
    turnState == "running_tool",
    not(approvalPending),
    not(heldLocks.contains("naia-ax-opfs-write")),
    heldLocks' = heldLocks,
    deadlocked' = deadlocked,
    turnState' = "idle",
    approvalPending' = approvalPending,
    ttsActive' = false,
    completedTurns' = completedTurns + 1,
  }

  // Natural completion of TTS playback returns turn to idle.
  action finishTts = all {
    turnState == "speaking_tts",
    ttsActive,
    ttsActive' = false,
    turnState' = "idle",
    heldLocks' = heldLocks,
    deadlocked' = deadlocked,
    approvalPending' = approvalPending,
    completedTurns' = completedTurns,
  }

  // Helper model of non-reentrant lock acquisition for nested calls:
  // If a caller holds lockName and requests lockName again, browser deadlocks.
  action acquireLock(lockName: str): bool = all {
    turnState == "running_tool",
    not(approvalPending),
    if (heldLocks.contains(lockName)) all {
      deadlocked' = true,
      heldLocks' = heldLocks,
      turnState' = "stalled",
    } else all {
      deadlocked' = deadlocked,
      heldLocks' = heldLocks.union(Set(lockName)),
      turnState' = turnState,
    },
    approvalPending' = approvalPending,
    ttsActive' = ttsActive,
    completedTurns' = completedTurns,
  }

  action releaseLock(lockName: str): bool = all {
    heldLocks.contains(lockName),
    heldLocks' = heldLocks.exclude(Set(lockName)),
    deadlocked' = deadlocked,
    turnState' = turnState,
    approvalPending' = approvalPending,
    ttsActive' = ttsActive,
    completedTurns' = completedTurns,
  }

  // Safe step: never re-acquires an already held lock.
  action step = any {
    userSendPrompt,
    requestApproval,
    resolveApproval,
    axToolAtomicWrite,
    directOpfsWrite,
    finishTts,
    all { not(heldLocks.contains("naia-ax-opfs-write")), acquireLock("naia-ax-opfs-write") },
    releaseLock("naia-ax-opfs-write"),
  }

  val noDeadlock = not(deadlocked) and turnState != "stalled"
  val noLockDuringApproval = approvalPending implies heldLocks == Set()
  val noTtsWhileRunning = (turnState == "running_tool") implies not(ttsActive)

  val allInvariants = noDeadlock and noLockDuringApproval and noTtsWhileRunning
}
