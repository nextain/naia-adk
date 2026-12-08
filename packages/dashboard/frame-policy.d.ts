export interface FrameHeadersPolicy {
  cspFrameAncestors: string
  xFrameOptions: "SAMEORIGIN" | null
  allowedOrigins: string[]
}

export interface FramePolicyOptions {
  forceSameOrigin?: boolean
}

export function parseAllowedShellOrigins(env?: NodeJS.ProcessEnv | Record<string, string | undefined>): string[]

export function buildFrameHeaders(
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>,
  opts?: FramePolicyOptions,
): FrameHeadersPolicy

export function isAllowedShellOrigin(
  origin: string | undefined | null,
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>,
  opts?: FramePolicyOptions,
): boolean
