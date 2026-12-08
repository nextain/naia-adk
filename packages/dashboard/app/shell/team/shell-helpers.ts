const SAFE_SHELL_PATH_RE = /^\/(?![/\\])[^\x00-\x1f\x7f]*$/
const SAFE_TEAM_SLUG_RE = /^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/
const TEAM_ONBOARDING_PATH_RE = /^\/team\/new(?:\/|\?|#|$)/i

/**
 * Validate a relative path received from NAIA Shell postMessage navigation.
 * Rejects protocol-relative URLs, backslashes, C0/DEL control characters, and external schemes.
 */
export function isSafeShellPath(raw: unknown): raw is string {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 512) return false
  if (!SAFE_SHELL_PATH_RE.test(raw)) return false
  if (raw.includes("\\")) return false
  return true
}

/**
 * Return true if the safe path targets the team onboarding wizard (/team/new, /team/new/, /team/new?..., /team/new#...).
 */
export function isTeamOnboardingPath(rawPath: string): boolean {
  return isSafeShellPath(rawPath) && TEAM_ONBOARDING_PATH_RE.test(rawPath)
}

/**
 * Extract a validated team slug from a safe shell path (e.g. "/team/acme-ai").
 * Rejects reserved path segment "new".
 */
export function extractTeamSlugFromPath(rawPath: string): string | null {
  if (!isSafeShellPath(rawPath)) return null
  const match = rawPath.match(/^\/team\/([a-z0-9][a-z0-9-]{1,30}[a-z0-9])(?:\/|\?|#|$)/i)
  if (!match) return null
  const slug = match[1].toLowerCase()
  if (slug === "new") return null
  return SAFE_TEAM_SLUG_RE.test(slug) ? slug : null
}

/**
 * Determine whether a candidate origin is explicitly permitted by the server-provided allowlist.
 * Never returns "*" — returns null when no trusted parent origin is verified.
 */
export function resolveAllowedParentOrigin(
  candidateUrlOrOrigin: string | null | undefined,
  allowedOrigins: readonly string[],
): string | null {
  if (!candidateUrlOrOrigin || allowedOrigins.length === 0) return null
  try {
    const parsed = new URL(candidateUrlOrOrigin)
    return allowedOrigins.includes(parsed.origin) ? parsed.origin : null
  } catch {
    return null
  }
}
