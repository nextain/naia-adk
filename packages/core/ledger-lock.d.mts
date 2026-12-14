export declare const ERR_LEDGER_LOCK_TIMEOUT: "ERR_LEDGER_LOCK_TIMEOUT"

export declare class LedgerLockTimeoutError extends Error {
  code: "ERR_LEDGER_LOCK_TIMEOUT"
  file: string
  timeoutSec: number
  constructor(file: string, timeoutSec: number, diagnostic?: string)
}

export interface WithLockOptions {
  timeoutSec?: number
}

export interface AtomicJsonOptions {
  mode?: number | string
  fileMode?: number | string
}

export declare function resolveLedgerFileMode(
  options?: AtomicJsonOptions,
  env?: NodeJS.ProcessEnv,
): 0o660 | null

export declare function withLock<T>(
  file: string,
  fn: () => Promise<T>,
  options?: WithLockOptions,
): Promise<T>

export declare function atomicJson(
  file: string,
  value: unknown,
  options?: AtomicJsonOptions,
): Promise<void>
