import { NextResponse } from "next/server"
import type { NextRequest } from "next/server"
import { hostGuard } from "./host-guard.mjs"
import { buildFrameHeaders } from "./frame-policy.mjs"

export const config = {
  matcher: [
    "/:path*",
  ],
  runtime: "nodejs",
}

export function middleware(request: NextRequest) {
  const host = request.headers.get("host") || undefined
  if (!hostGuard(host)) {
    return new NextResponse("Misdirected Request", {
      status: 421,
      headers: {
        "content-type": "text/plain; charset=utf-8",
      },
    })
  }

  const requestHeaders = new Headers(request.headers)
  requestHeaders.delete("x-naia-lang-query")
  const queryLang = request.nextUrl.searchParams.get("lang")
  if (queryLang) {
    requestHeaders.set("x-naia-lang-query", queryLang)
  }

  const response = NextResponse.next({
    request: {
      headers: requestHeaders,
    },
  })
  const frame = buildFrameHeaders(process.env)
  response.headers.set("Content-Security-Policy", frame.cspFrameAncestors)
  if (frame.xFrameOptions) {
    response.headers.set("X-Frame-Options", frame.xFrameOptions)
  } else {
    response.headers.delete("X-Frame-Options")
  }
  return response
}
