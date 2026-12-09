import type { NextConfig } from "next"
import path from "node:path"

const apiTarget = `http://127.0.0.1:${process.env.NAIA_API_PORT || 3141}`

const nextConfig: NextConfig = {
  output: "standalone",
  // r2: hide the dev-only Next.js indicator (bottom-left #next-logo button,
  // shadow-DOM overlay at --top-z-index: 2147483647). It sat above the
  // full-detail sheet footer and overlapped the approval code-copy button on
  // phones, and no in-app z-index can outrank it. Dev-only effect; production
  // builds never render the indicator.
  devIndicators: false,
  // Core exposes TypeScript source to the schedule pages in the workspace.
  transpilePackages: ["@naia-adk/core"],
  // The custom dashboard server loads the Matrix package at runtime.
  outputFileTracingRoot: path.resolve(process.cwd(), "../.."),
  outputFileTracingIncludes: {
    "/*": ["./ax-messenger-gateway.mjs", "./messenger-gate.mjs", "../ax-messenger/package.json", "../ax-messenger/dist/**/*"],
  },
  redirects: async () => [{
    source: "/work",
    has: [{ type: "query", key: "view", value: "schedule" }],
    destination: "/schedule",
    permanent: false,
  }],
  // 포털 API만 백엔드로 넘긴다. Matrix API는 대시보드 커스텀 서버가 직접 처리한다.
  // 전부 넘기면 대시보드를 다른 기기에 열었을 때 /api/files로 작업 공간 전체 파일이 보이므로 포털만 넘긴다.
  rewrites: async () => [
    { source: "/api/portal", destination: `${apiTarget}/api/portal` },
    { source: "/api/portal/:path*", destination: `${apiTarget}/api/portal/:path*` },
  ],
}

export default nextConfig
