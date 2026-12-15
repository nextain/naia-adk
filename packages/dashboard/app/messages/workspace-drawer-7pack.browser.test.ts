// Gate entry for the workspace drawer + messenger UX 7-pack browser UT.
// The real driver lives in workspace-drawer-7pack.browser.test.tsx (kept out
// of the default `*.test.ts` gate glob so it never auto-runs twice); this file
// only re-exports it so `pnpm test` with NAIA_BROWSER_UT=1 executes the suite.
// Runs solo: the driver waits for any other `next dev` browser suite (:3221,
// :3222) to finish first, because suites sharing DASH_DIR/.next corrupt routes.
import "./workspace-drawer-7pack.browser.test.tsx"
