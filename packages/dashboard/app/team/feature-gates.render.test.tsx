// F1-B regression tests: single feature-gate control, disabled accessibility spec,
// dark-theme unification, and screen-by-screen Gate 2 active vs disabled UI.
// PLAN.md v2.3 §3.1 (S2/S3/S4/S6/S7/S8) · §4.1.
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { DEFAULT_TEAM_FEATURE_GATES, resolveTeamFeatureGates } from "./featureGates"
import type { TeamFeatureGates } from "./featureGates"
import { TeamOnboardingWizard } from "./new/TeamOnboardingWizard"
import { TeamAdminSettingsPanel } from "./TeamAdminSettingsPanel"
import { TeamWorkspaceShell } from "./TeamWorkspaceShell"
import { NaiaShellTeamView } from "../shell/team/NaiaShellTeamView"
import { GroupsPageView } from "../messages/groups/GroupsPageView"
import { I18nProvider } from "../i18n/provider.tsx"

const render = (el: React.ReactElement) => renderToStaticMarkup(el)

const ALL_ENABLED: TeamFeatureGates = Object.fromEntries(
  Object.keys(DEFAULT_TEAM_FEATURE_GATES).map((k) => [k, true]),
) as TeamFeatureGates

describe("TeamFeatureGates (single control)", () => {
  it("defaults every Gate 2 deferred option to false", () => {
    assert.deepEqual(DEFAULT_TEAM_FEATURE_GATES, {
      bridgeStatusChip: false,
      multiTeamNotifications: false,
      onpremServerMode: false,
      pairingExecution: false,
      mobileVoiceCommand: false,
      bridgeOfflineQueue: false,
      groupStorageBinding: false,
      groupSkillBinding: false,
      billingPlanEdit: false,
      modelRoutingEdit: false,
      customDomainVerify: false,
      onpremBundleIssue: false,
      tier3HarnessPreview: false,
    })
  })

  it("resolveTeamFeatureGates merges partial overrides over defaults", () => {
    const merged = resolveTeamFeatureGates({ onpremServerMode: true })
    assert.equal(merged.onpremServerMode, true)
    assert.equal(merged.pairingExecution, false)
  })
})

describe("F1-B S3 TeamOnboardingWizard gates", () => {
  it("default renders disabled on-prem radio + pairing block with badge, preserving elements", () => {
    const html = render(<TeamOnboardingWizard locale="ko" />)
    assert.ok(html.includes('data-feature-gate="disabled"'))
    assert.ok(html.includes('data-feature-id="onpremServerMode"'))
    assert.ok(html.includes("준비 중 · Tier 3"))
    assert.ok(html.includes('data-testid="team-bridge-prep-notice"'))
    assert.ok(html.includes('data-testid="team-preset-preview"'))
    assert.ok(html.includes("#개발-노트"))
    assert.ok(html.includes("기본"))
    assert.ok(!html.includes("마케팅·운영"), "default solo preset must not preview 마케팅·운영")
    // Existing elements preserved (never deleted/renamed)
    assert.ok(html.includes('data-testid="team-create-form"'))
    assert.ok(html.includes("24시간 팀 서버 (온프레미스)"))

    const createdHtml = render(
      <TeamOnboardingWizard
        locale="ko"
        initialCreated={{
          slug: "acme-lab",
          name: "Acme Lab",
          url: "/team/acme-lab",
          pairing_token: "tok_test_one_time_123456",
          install_cmd: "npx naia-bridge pair --team acme-lab --token tok_test_one_time_123456",
        }}
      />,
    )
    assert.ok(createdHtml.includes('data-testid="team-pairing-token"'))
    assert.ok(createdHtml.includes('data-testid="team-install-cmd"'))
    assert.ok(createdHtml.includes('data-feature-id="pairingExecution"'))
    assert.ok(createdHtml.includes("B2 브릿지 팀 모드 연결 예정"))
  })

  it("unlocked renders zero disabled gates", () => {
    const html = render(<TeamOnboardingWizard locale="ko" featureGates={ALL_ENABLED} />)
    assert.ok(!html.includes('data-feature-gate="disabled"'))
    assert.ok(html.includes('data-testid="team-create-form"'))
    assert.ok(html.includes("24시간 팀 서버 (온프레미스)"))
  })

  it("matches portal-teams.ts preset channels and groups for solo/product/marketing/custom via initialPreset", () => {
    const getPreview = (html: string) =>
      html.match(/data-testid="team-preset-preview"[\s\S]*?<\/div>\s*<span/)?.[0] ?? ""

    const solo = getPreview(render(<TeamOnboardingWizard locale="ko" initialPreset="solo" />))
    assert.ok(solo.includes("#일반"))
    assert.ok(solo.includes("#업무-요청"))
    assert.ok(solo.includes("#개발-노트"))
    assert.ok(solo.includes("기본"))
    assert.ok(!solo.includes("마케팅·운영"))
    assert.ok(!solo.includes("제품"))

    const product = getPreview(render(<TeamOnboardingWizard locale="ko" initialPreset="product" />))
    assert.ok(product.includes("#기획-스펙"))
    assert.ok(product.includes("#개발-리뷰"))
    assert.ok(product.includes("기본"))
    assert.ok(product.includes("제품"))
    assert.ok(!product.includes("마케팅·운영"))

    const marketing = getPreview(render(<TeamOnboardingWizard locale="ko" initialPreset="marketing" />))
    assert.ok(marketing.includes("#콘텐츠-일정"))
    assert.ok(marketing.includes("#지표-브리프"))
    assert.ok(marketing.includes("기본"))
    assert.ok(marketing.includes("마케팅·운영"))

    const custom = getPreview(render(<TeamOnboardingWizard locale="ko" initialPreset="custom" />))
    assert.ok(custom.includes("#일반"))
    assert.ok(custom.includes("#업무-요청"))
    assert.ok(custom.includes("기본"))
    assert.ok(!custom.includes("#개발-노트"))
    assert.ok(!custom.includes("마케팅·운영"))
  })
})

describe("F1-B S2 NaiaShellTeamView gates", () => {
  it("default keeps switcher/new-team active and shows disabled bridge chip + notif setting", () => {
    const html = render(
      <I18nProvider initialLocale="ko">
        <NaiaShellTeamView initialSlug="acme-ai" locale="ko" />
      </I18nProvider>,
    )
    assert.ok(html.includes('data-testid="naia-shell-team-root"'))
    assert.ok(html.includes('data-testid="naia-shell-back-personal"'))
    assert.ok(html.includes('data-feature-id="bridgeStatusChip"'))
    assert.ok(html.includes("준비 중 · 팀 브릿지 연결 예정"))
    assert.ok(html.includes('data-feature-id="multiTeamNotifications"'))
    assert.ok(html.includes('data-feature-gate="disabled"'))
    const chipMatch = html.match(/<span[^>]*data-testid="naia-shell-bridge-chip"[^>]*>/)
    assert.ok(chipMatch, "expected naia-shell-bridge-chip")
    const chipDescMatch = chipMatch[0].match(/aria-describedby="([^"]+)"/)
    assert.ok(chipDescMatch, "naia-shell-bridge-chip must define aria-describedby")
    assert.ok(html.includes(`id="${chipDescMatch[1]}"`), "bridge chip description element id must exist")
  })

  it("unlocked renders zero disabled gates", () => {
    const html = render(
      <I18nProvider initialLocale="ko">
        <NaiaShellTeamView initialSlug="acme-ai" locale="ko" featureGates={ALL_ENABLED} />
      </I18nProvider>,
    )
    assert.ok(!html.includes('data-feature-gate="disabled"'))
    assert.ok(html.includes('data-testid="naia-shell-back-personal"'))
  })
})

describe("F1-B S4 TeamWorkspaceShell gates", () => {
  it("default shows agent notice, disabled voice button and offline queue badge", () => {
    const html = render(<TeamWorkspaceShell slug="acme-lab" locale="ko" showMessenger={false} />)
    assert.ok(html.includes('data-testid="team-general-agent-notice"'))
    assert.ok(html.includes("Gate 3"))
    assert.ok(html.includes('data-feature-id="mobileVoiceCommand"'))
    assert.ok(html.includes('data-feature-id="bridgeOfflineQueue"'))
    assert.ok(html.includes('data-feature-gate="disabled"'))
    assert.ok(html.includes('data-testid="team-context-header"'))
    assert.ok(html.includes('data-testid="team-settings-toggle"'))
    const badgeMatch = html.match(/<span[^>]*data-testid="team-offline-queue-badge"[^>]*>/)
    assert.ok(badgeMatch, "expected team-offline-queue-badge")
    const badgeDescMatch = badgeMatch[0].match(/aria-describedby="([^"]+)"/)
    assert.ok(badgeDescMatch, "team-offline-queue-badge must define aria-describedby")
    assert.ok(html.includes(`id="${badgeDescMatch[1]}"`), "offline queue description element id must exist")
  })

  it("unlocked renders zero disabled gates but keeps the informational notice", () => {
    const html = render(
      <TeamWorkspaceShell slug="acme-lab" locale="ko" showMessenger={false} featureGates={ALL_ENABLED} />,
    )
    assert.ok(!html.includes('data-feature-gate="disabled"'))
    assert.ok(html.includes('data-testid="team-general-agent-notice"'))
  })
})

describe("F1-B S6 GroupsPageView gates", () => {
  it("default keeps CRUD active and shows disabled storage + skill binding placeholders", () => {
    const html = render(
      <I18nProvider initialLocale="ko">
        <GroupsPageView initialGroups={[]} initialRoles={[]} disableStream />
      </I18nProvider>,
    )
    assert.ok(html.includes('data-testid="group-create-form"'))
    assert.ok(html.includes('data-feature-id="groupStorageBinding"'))
    assert.ok(html.includes("저장소 연결(Blob/클라우드)"))
    assert.ok(html.includes('data-feature-id="groupSkillBinding"'))
    assert.ok(html.includes("그룹 SKILL.md 자동 바인딩"))
    assert.ok(html.includes('data-feature-gate="disabled"'))
  })

  it("unlocked renders zero disabled gates", () => {
    const html = render(
      <I18nProvider initialLocale="ko">
        <GroupsPageView initialGroups={[]} initialRoles={[]} disableStream featureGates={ALL_ENABLED} />
      </I18nProvider>,
    )
    assert.ok(!html.includes('data-feature-gate="disabled"'))
    assert.ok(html.includes('data-testid="group-create-form"'))
  })
})

describe("F1-B S7/S8 TeamAdminSettingsPanel gates", () => {
  it("default keeps billing/members/invite/nodes active and disables edit sections + Tier 3 card", () => {
    const html = render(<TeamAdminSettingsPanel slug="acme-lab" isAdmin={true} locale="ko" />)
    assert.ok(html.includes('data-testid="team-billing-card"'))
    assert.ok(html.includes('data-testid="team-invites-section"'))
    assert.ok(html.includes('data-testid="team-bridge-pool-card"'))
    assert.ok(html.includes('data-feature-id="billingPlanEdit"'))
    assert.ok(html.includes('data-feature-id="modelRoutingEdit"'))
    assert.ok(html.includes('data-feature-id="customDomainVerify"'))
    assert.ok(html.includes('data-feature-id="onpremBundleIssue"'))
    assert.ok(html.includes('data-feature-id="tier3HarnessPreview"'))
    assert.ok(html.includes('data-testid="team-domain-verify-section"'))
    assert.ok(html.includes('data-testid="team-onprem-bundle-section"'))
    assert.ok(html.includes('data-testid="team-tier3-harness-card"'))
    assert.ok(html.includes("준비 중 · Tier 3"))
    assert.ok(!html.includes('href="/skills"'), "must never link to unscoped host /skills")
    assert.ok(!html.includes('href="/decisions"'), "must never link to unscoped host /decisions")
  })

  it("unlocked renders zero disabled gates", () => {
    const html = render(
      <TeamAdminSettingsPanel slug="acme-lab" isAdmin={true} locale="ko" featureGates={ALL_ENABLED} />,
    )
    assert.ok(!html.includes('data-feature-gate="disabled"'))
    assert.ok(html.includes('data-testid="team-billing-card"'))
    assert.ok(html.includes('data-testid="team-tier3-harness-card"'))
  })

  it("isolates customDomain input under customDomainVerify while modelRoutingEdit stays disabled", () => {
    const html = render(
      <TeamAdminSettingsPanel
        slug="acme-lab"
        isAdmin={true}
        locale="ko"
        initialCustomDomain="team.example.io"
        featureGates={{ customDomainVerify: true }}
      />,
    )
    const routingFs = html.match(/<fieldset[^>]*data-feature-id="modelRoutingEdit"[^>]*>[\s\S]*?<\/fieldset>/)
    assert.ok(routingFs, "expected modelRoutingEdit fieldset")
    const routingTag = routingFs[0].match(/^<fieldset[^>]*>/)?.[0] ?? ""
    assert.ok(/(?:^|\s)disabled(?:="")?(?=\s|>)/.test(routingTag), "modelRoutingEdit must remain disabled")
    assert.ok(!routingFs[0].includes("team.example.io"), "customDomain input must not live inside modelRoutingEdit fieldset")

    const domainFs = html.match(/<fieldset[^>]*data-feature-id="customDomainVerify"[^>]*>[\s\S]*?<\/fieldset>/)
    assert.ok(domainFs, "expected customDomainVerify fieldset")
    const domainTag = domainFs[0].match(/^<fieldset[^>]*>/)?.[0] ?? ""
    assert.ok(!/(?:^|\s)disabled(?:="")?(?=\s|>)/.test(domainTag), "customDomainVerify must be enabled")
    assert.ok(domainFs[0].includes("team.example.io"), "customDomain input must live inside customDomainVerify fieldset")
  })

  it("guards handleSave, handleVerifyDomain, and handleGenerateOnprem on feature gates", () => {
    const abs = path.resolve(__dirname, "TeamAdminSettingsPanel.tsx")
    const src = fs.readFileSync(abs, "utf8")
    const saveBlock = src.match(/const handleSave = [\s\S]{0,200}/)?.[0] ?? ""
    const verifyBlock = src.match(/const handleVerifyDomain = [\s\S]{0,200}/)?.[0] ?? ""
    const onpremBlock = src.match(/const handleGenerateOnprem = [\s\S]{0,200}/)?.[0] ?? ""
    assert.ok(saveBlock.includes("if (!gates.modelRoutingEdit) return"), "handleSave must guard on gates.modelRoutingEdit")
    assert.ok(verifyBlock.includes("if (!gates.customDomainVerify) return"), "handleVerifyDomain must guard on gates.customDomainVerify")
    assert.ok(onpremBlock.includes("if (!gates.onpremBundleIssue) return"), "handleGenerateOnprem must guard on gates.onpremBundleIssue")
  })

  it("renders dark Tailwind semantic badges with zero light pastel inline hexes", () => {
    const html = render(
      <TeamAdminSettingsPanel
        slug="acme-lab"
        isAdmin={true}
        locale="ko"
        plan="team"
        billing={{
          monthly_cost: 30000,
          credit_balance: 0,
          billing_status: "soft_frozen",
          grace_days_remaining: 0,
          frozen_features: ["custom_domain"],
          data_preserved: true,
        }}
        initialRouting={{
          shared_single_cli: true,
          tier3: "codex:high",
          tier2_dev: "codex:med",
          tier2_review: "codex:isolated",
          review_mode: "isolated_session_fallback",
          advisory_add_second_cli: true,
          fallback_order: ["codex"],
        }}
        initialBridgeNodes={[
          { id: "n1", node_name: "box-1", host_os: "linux", mode: "local_bridge", cli_pool: [{ cli: "codex", models: ["gpt-5"] }], status: "online", last_seen_at: 1 },
          { id: "n2", node_name: "box-2", host_os: "linux", mode: "local_bridge", cli_pool: [{ cli: "claude", models: ["sonnet"] }], status: "offline", last_seen_at: 1 },
        ]}
        initialMembers={[
          { user_id: "alice", role: "owner", status: "active" },
          { user_id: "bob", role: "member", status: "read_only" },
        ]}
        initialDomainStatus={{ cname_verified: false, tls_status: "pending_dns" }}
      />,
    )
    assert.ok(html.includes("bg-red-950/60"))
    assert.ok(html.includes("bg-amber-950/60"))
    assert.ok(html.includes("bg-emerald-950/60"))
    assert.ok(html.includes("bg-blue-950/60"))
    assert.ok(html.includes("bg-neutral-800"))
    assert.ok(!/#(fee2e2|fef3c7|dcfce7|fef2f2|dbeafe|e0e7ff|f1f5f9|fffbeb|eff6ff|ecfdf5)/i.test(html))
  })
})

describe("F1-B dark theme unification (no light fallbacks)", () => {
  const files = [
    "app/team/new/TeamOnboardingWizard.tsx",
    "app/team/TeamAdminSettingsPanel.tsx",
    "app/team/TeamWorkspaceShell.tsx",
    "app/team/[slug]/invite/TeamInviteAcceptView.tsx",
  ]
  const LIGHT_PASTEL_RE = /#(fee2e2|fef3c7|dcfce7|fef2f2|dbeafe|e0e7ff|f1f5f9|fffbeb|eff6ff|ecfdf5)\b/i
  for (const rel of files) {
    it(`${rel} has zero var(--surface / --border, #fff, #f5f5f5, #f6f8fa, #d0d7de, or light pastel hexes`, () => {
      const abs = path.resolve(__dirname, "..", "..", rel)
      const src = fs.readFileSync(abs, "utf8")
      assert.ok(!src.includes("var(--surface"), `${rel} still uses var(--surface`)
      assert.ok(!src.includes("var(--border"), `${rel} still uses var(--border`)
      assert.ok(!/#fff(?![0-9a-fA-F])/.test(src), `${rel} still uses a #fff fallback`)
      assert.ok(!/#f5f5f5/i.test(src), `${rel} still uses #f5f5f5`)
      assert.ok(!src.includes("#f6f8fa"), `${rel} still uses #f6f8fa`)
      assert.ok(!src.includes("#d0d7de"), `${rel} still uses #d0d7de`)
      assert.ok(!LIGHT_PASTEL_RE.test(src), `${rel} still uses light pastel hex`)
    })
  }
})
