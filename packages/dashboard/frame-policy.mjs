const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"])

/**
 * Parse comma-separated NAIA_SHELL_ALLOWED_ORIGINS into strict normalized origins.
 * Allows https:// origins and loopback http:// (localhost, 127.0.0.1, [::1]) only.
 * Rejects wildcards, paths, queries, fragments, credentials, or whitespace/semicolons.
 */
export function parseAllowedShellOrigins(env = process.env) {
  const raw = env && typeof env.NAIA_SHELL_ALLOWED_ORIGINS === "string"
    ? env.NAIA_SHELL_ALLOWED_ORIGINS
    : ""
  if (!raw.trim()) return []

  const seen = new Set()
  const out = []
  for (const part of raw.split(",")) {
    const token = part.trim()
    if (!token) continue
    if (token.includes("*") || /[\s;,'"`\\]/.test(token)) continue
    let parsed
    try {
      parsed = new URL(token)
    } catch {
      continue
    }
    if (parsed.username || parsed.password) continue
    if (parsed.pathname !== "/" || parsed.search || parsed.hash) continue
    // Ensure input did not contain trailing path segments or trailing slash variations beyond origin
    if (token.replace(/\/$/, "") !== parsed.origin) continue
    const isHttps = parsed.protocol === "https:"
    const isLoopbackHttp = parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())
    if (!isHttps && !isLoopbackHttp) continue
    if (!seen.has(parsed.origin)) {
      seen.add(parsed.origin)
      out.push(parsed.origin)
    }
  }
  return out
}

/**
 * Compute CSP frame-ancestors and X-Frame-Options headers for dashboard & API proxy responses.
 * Public read-only mode (NAIA_DASHBOARD_PUBLIC=1) and forceSameOrigin ALWAYS hard-lock SAMEORIGIN.
 */
export function buildFrameHeaders(env = process.env, opts = {}) {
  const forceSameOrigin = Boolean(opts && opts.forceSameOrigin)
  const isPublic = Boolean(env && env.NAIA_DASHBOARD_PUBLIC === "1")
  if (forceSameOrigin || isPublic) {
    return {
      cspFrameAncestors: "frame-ancestors 'self'",
      xFrameOptions: "SAMEORIGIN",
      allowedOrigins: [],
    }
  }
  const allowedOrigins = parseAllowedShellOrigins(env)
  if (allowedOrigins.length === 0) {
    return {
      cspFrameAncestors: "frame-ancestors 'self'",
      xFrameOptions: "SAMEORIGIN",
      allowedOrigins: [],
    }
  }
  return {
    cspFrameAncestors: `frame-ancestors 'self' ${allowedOrigins.join(" ")}`,
    xFrameOptions: null,
    allowedOrigins,
  }
}

export function isAllowedShellOrigin(origin, env = process.env, opts = {}) {
  if (typeof origin !== "string" || !origin) return false
  const { allowedOrigins } = buildFrameHeaders(env, opts)
  return allowedOrigins.includes(origin)
}
