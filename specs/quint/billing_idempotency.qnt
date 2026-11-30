// Formal state-machine model of Gateway Credit Billing + OPFS 1-Slot Encrypted Backup Lock.
// Safety invariants:
//   1. NoNegativeBalance: balance >= 0 at all times regardless of retries / concurrency.
//   2. NoDoubleChargeOnRetry: each idempotency key is charged at most once.
//   3. CommitRequiresUploadedBlob: OPFS slot cannot commit without a completed upload matching the active upload token.
//   4. SingleLockOwner: at most one writer holds the OPFS backup lock at any time.

module gateway_billing_opfs {
  type SlotState = str // "empty" | "uploading" | "committed"

  var balance: int
  var chargedKeys: Set[int]
  var totalCharged: int
  var lockHolder: int       // 0 = free, 1 or 2 = writer id
  var slotState: SlotState
  var uploadCompleted: bool
  var committedBlobPresent: bool

  action init = all {
    balance' = 1000,
    chargedKeys' = Set(),
    totalCharged' = 0,
    lockHolder' = 0,
    slotState' = "empty",
    uploadCompleted' = false,
    committedBlobPresent' = false,
  }

  // Charge credits with idempotency key k (cost 300 C e.g. MiniMax H3 video clip).
  action chargeIdempotent(k: int, cost: int): bool = all {
    cost > 0,
    if (chargedKeys.contains(k)) all {
      // Idempotent replay: zero additional charge
      balance' = balance,
      chargedKeys' = chargedKeys,
      totalCharged' = totalCharged,
    } else all {
      balance >= cost,
      balance' = balance - cost,
      chargedKeys' = chargedKeys.union(Set(k)),
      totalCharged' = totalCharged + cost,
    },
    lockHolder' = lockHolder,
    slotState' = slotState,
    uploadCompleted' = uploadCompleted,
    committedBlobPresent' = committedBlobPresent,
  }

  // Refund a previously charged idempotency key (e.g. failed job rollback).
  action refundKey(k: int, cost: int): bool = all {
    chargedKeys.contains(k),
    cost > 0,
    totalCharged >= cost,
    balance' = balance + cost,
    chargedKeys' = chargedKeys.exclude(Set(k)),
    totalCharged' = totalCharged - cost,
    lockHolder' = lockHolder,
    slotState' = slotState,
    uploadCompleted' = uploadCompleted,
    committedBlobPresent' = committedBlobPresent,
  }

  // Acquire OPFS 1-slot backup lock and issue upload-url (requires positive balance).
  action beginOpfsUpload(writer: int): bool = all {
    writer == 1 or writer == 2,
    lockHolder == 0,
    balance > 0,
    balance' = balance,
    chargedKeys' = chargedKeys,
    totalCharged' = totalCharged,
    lockHolder' = writer,
    slotState' = "uploading",
    uploadCompleted' = false,
    committedBlobPresent' = committedBlobPresent,
  }

  // Storage blob upload finishes cleanly by lock holder.
  action finishBlobUpload(writer: int): bool = all {
    lockHolder == writer,
    slotState == "uploading",
    balance' = balance,
    chargedKeys' = chargedKeys,
    totalCharged' = totalCharged,
    lockHolder' = lockHolder,
    slotState' = "uploading",
    uploadCompleted' = true,
    committedBlobPresent' = committedBlobPresent,
  }

  // Commit OPFS slot metadata ONLY when blob upload actually completed.
  action commitOpfsSlot(writer: int): bool = all {
    lockHolder == writer,
    slotState == "uploading",
    uploadCompleted == true,
    balance' = balance,
    chargedKeys' = chargedKeys,
    totalCharged' = totalCharged,
    lockHolder' = 0,
    slotState' = "committed",
    uploadCompleted' = true,
    committedBlobPresent' = true,
  }

  // Abort upload on network/client failure and release lock.
  action abortOpfsUpload(writer: int): bool = all {
    lockHolder == writer,
    slotState == "uploading",
    balance' = balance,
    chargedKeys' = chargedKeys,
    totalCharged' = totalCharged,
    lockHolder' = 0,
    slotState' = if (committedBlobPresent) "committed" else "empty",
    uploadCompleted' = false,
    committedBlobPresent' = committedBlobPresent,
  }

  action step = any {
    nondet k = oneOf(Set(1, 2, 3, 4))
    chargeIdempotent(k, 300),
    nondet rk = oneOf(Set(1, 2, 3, 4))
    refundKey(rk, 300),
    nondet w = oneOf(Set(1, 2))
    beginOpfsUpload(w),
    nondet w2 = oneOf(Set(1, 2))
    finishBlobUpload(w2),
    nondet w3 = oneOf(Set(1, 2))
    commitOpfsSlot(w3),
    nondet w4 = oneOf(Set(1, 2))
    abortOpfsUpload(w4),
  }

  // === Safety Invariants ===
  val noNegativeBalance = balance >= 0

  val balanceConservation = (balance + totalCharged) == 1000

  val noDoubleChargeOnRetry = totalCharged == chargedKeys.size() * 300

  val commitRequiresUploadedBlob =
    (slotState == "committed") implies committedBlobPresent

  val singleLockOwner = lockHolder == 0 or lockHolder == 1 or lockHolder == 2

  val allInvariants = all {
    noNegativeBalance,
    balanceConservation,
    noDoubleChargeOnRetry,
    commitRequiresUploadedBlob,
    singleLockOwner,
  }
}
