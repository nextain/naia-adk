// Gate entry for the decisions single-pill + 1-click approval browser UT.
// The real driver lives in decisions-single-1click.browser.test.tsx (kept out
// of the default `*.test.ts` gate glob so it never auto-runs twice); this file
// only re-exports it so `pnpm test` with NAIA_BROWSER_UT=1 executes the suite.
// Runs solo: the driver waits for any other `next dev` browser suite (:3222,
// :3223, :3224) to finish first, because suites sharing DASH_DIR/.next corrupt routes.
import "./decisions-single-1click.browser.test.tsx"
