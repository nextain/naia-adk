// Gate entry for the font-size 1:1 parity browser UT.
// The real driver lives in font-size-parity.browser.test.tsx (kept out
// of the default `*.test.ts` gate glob so it never auto-runs twice); this file
// only re-exports it so `pnpm test` with NAIA_BROWSER_UT=1 executes the suite.
// Runs solo: the driver waits for any other `next dev` browser suite (:3221,
// :3222, :3223) to finish first, because suites sharing DASH_DIR/.next corrupt routes.
import "./font-size-parity.browser.test.tsx"
