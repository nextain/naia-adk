// Gate entry for the schedule default-layers browser UT.
// The real driver lives in schedule-default-layers.browser.test.tsx (kept out
// of the default `*.test.ts` gate glob so it never auto-runs twice); this file
// only re-exports it so `pnpm test` with NAIA_BROWSER_UT=1 executes the suite.
// Runs solo: the driver waits for any other `next dev` browser suite (:3221)
// to finish first, because two suites sharing DASH_DIR/.next corrupt routes.
import "./schedule-default-layers.browser.test.tsx"
