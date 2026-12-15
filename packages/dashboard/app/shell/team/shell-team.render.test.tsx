import { describe, it } from "node:test"
import assert from "node:assert/strict"
import React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { I18nProvider } from "../../i18n/provider.tsx"
import {
  isSafeShellPath,
  isTeamOnboardingPath,
  extractTeamSlugFromPath,
  resolveAllowedParentOrigin,
} from "./shell-helpers.ts"
import { NaiaShellTeamView } from "./NaiaShellTeamView.tsx"

describe("NAIA Shell /shell/team helpers & SSR", () => {
  it("validates relative shell navigation paths and rejects protocol-relative, backslash, control chars, and schemes", () => {
    assert.equal(isSafeShellPath("/team/acme-ai"), true)
    assert.equal(isSafeShellPath("/team/new"), true)
    assert.equal(isSafeShellPath("/team/acme-ai?tab=docs"), true)

    assert.equal(isSafeShellPath("//evil.example/team/acme-ai"), false)
    assert.equal(isSafeShellPath("/\\evil.example"), false)
    assert.equal(isSafeShellPath("https://evil.example/team/acme-ai"), false)
    assert.equal(isSafeShellPath("javascript:alert(1)"), false)
    assert.equal(isSafeShellPath("/team/acme-ai\r\nInjected: 1"), false)
    assert.equal(isSafeShellPath("/team/acme-ai\x00"), false)
    assert.equal(isSafeShellPath("/team/acme-ai\x1b"), false)
    assert.equal(isSafeShellPath(""), false)
    assert.equal(isSafeShellPath(null), false)
  })

  it("identifies onboarding paths and extracts validated team slugs while rejecting reserved 'new'", () => {
    assert.equal(isTeamOnboardingPath("/team/new"), true)
    assert.equal(isTeamOnboardingPath("/team/new/"), true)
    assert.equal(isTeamOnboardingPath("/team/new?preset=product"), true)
    assert.equal(isTeamOnboardingPath("/team/new#step1"), true)
    assert.equal(isTeamOnboardingPath("/team/NEW"), true)
    assert.equal(isTeamOnboardingPath("/team/acme-ai"), false)

    assert.equal(extractTeamSlugFromPath("/team/acme-ai"), "acme-ai")
    assert.equal(extractTeamSlugFromPath("/team/Acme-AI/invite"), "acme-ai")
    assert.equal(extractTeamSlugFromPath("/team/new"), null)
    assert.equal(extractTeamSlugFromPath("/team/new/"), null)
    assert.equal(extractTeamSlugFromPath("/team/NEW#step1"), null)
    assert.equal(extractTeamSlugFromPath("/team/a"), null)
    assert.equal(extractTeamSlugFromPath("//evil.example/team/acme-ai"), null)
  })

  it("pins parent origin strictly to allowedOrigins and never falls back to wildcard", () => {
    const allowed = ["https://shell.naia.land", "http://localhost:4173"]
    assert.equal(resolveAllowedParentOrigin("https://shell.naia.land/apps/team", allowed), "https://shell.naia.land")
    assert.equal(resolveAllowedParentOrigin("http://localhost:4173/", allowed), "http://localhost:4173")
    assert.equal(resolveAllowedParentOrigin("https://evil.example.com/", allowed), null)
    assert.equal(resolveAllowedParentOrigin("*", allowed), null)
    assert.equal(resolveAllowedParentOrigin("https://shell.naia.land", []), null)
    assert.equal(resolveAllowedParentOrigin(null, allowed), null)
  })

  it("renders NaiaShellTeamView cleanly in SSR for loading and initialSlug workspace modes", () => {
    const loadingHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <NaiaShellTeamView locale="ko" />
      </I18nProvider>,
    )
    assert.ok(loadingHtml.includes('data-testid="naia-shell-team-root"'))
    assert.ok(loadingHtml.includes('data-testid="naia-shell-loading"'))
    assert.ok(loadingHtml.includes('href="/settings/external-agents"'))
    assert.ok(loadingHtml.includes('data-testid="team-external-agents-link"'))

    const workspaceHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <NaiaShellTeamView initialSlug="acme-ai" locale="en" />
      </I18nProvider>,
    )
    assert.ok(workspaceHtml.includes('data-testid="team-workspace-page"'))
    assert.ok(workspaceHtml.includes("www.naia.land/team/acme-ai"))

    const reservedNewHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <NaiaShellTeamView initialSlug="new" locale="en" />
      </I18nProvider>,
    )
    assert.ok(reservedNewHtml.includes('data-testid="naia-shell-loading"'))
    assert.ok(!reservedNewHtml.includes('data-testid="team-workspace-page"'))
  })
})

describe("NaiaShellTeamView F1-B gates (appended, existing assertions untouched)", () => {
  it("default shows disabled bridge chip + notif setting and unlocks via featureGates", () => {
    const lockedHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <NaiaShellTeamView initialSlug="acme-ai" locale="ko" />
      </I18nProvider>,
    )
    assert.ok(lockedHtml.includes('data-feature-gate="disabled"'))
    assert.ok(lockedHtml.includes('data-feature-id="bridgeStatusChip"'))
    assert.ok(lockedHtml.includes('data-feature-id="multiTeamNotifications"'))
    assert.ok(lockedHtml.includes('data-testid="naia-shell-team-root"'))

    const unlockedHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <NaiaShellTeamView
          initialSlug="acme-ai"
          locale="ko"
          featureGates={{
            bridgeStatusChip: true,
            multiTeamNotifications: true,
            onpremServerMode: true,
            pairingExecution: true,
            mobileVoiceCommand: true,
            bridgeOfflineQueue: true,
            groupStorageBinding: true,
            groupSkillBinding: true,
            billingPlanEdit: true,
            modelRoutingEdit: true,
            customDomainVerify: true,
            onpremBundleIssue: true,
            tier3HarnessPreview: true,
          }}
        />
      </I18nProvider>,
    )
    assert.ok(!unlockedHtml.includes('data-feature-gate="disabled"'))
    assert.ok(unlockedHtml.includes('data-testid="naia-shell-team-root"'))
  })
})
