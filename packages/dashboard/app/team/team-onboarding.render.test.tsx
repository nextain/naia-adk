import assert from "node:assert/strict"
import { describe, it } from "node:test"
import React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { TeamOnboardingWizard } from "./new/TeamOnboardingWizard"
import { TeamAdminSettingsPanel } from "./TeamAdminSettingsPanel"
import { TeamWorkspaceShell } from "./TeamWorkspaceShell"

const render = (el: React.ReactElement) => renderToStaticMarkup(el)

describe("TeamOnboardingWizard (SP-00)", () => {
  it("renders team-create-form with user-friendly modes (no Track A/B) and 4 presets in Korean and English", () => {
    const koHtml = render(<TeamOnboardingWizard locale="ko" />)
    assert.ok(koHtml.includes('data-testid="team-create-form"'))
    assert.ok(koHtml.includes("www.naia.land/team/"))
    assert.ok(koHtml.includes("내 PC 연결 (기본)"))
    assert.ok(koHtml.includes("24시간 팀 서버 (온프레미스)"))
    assert.ok(!koHtml.includes("Track A"), "ko onboarding UI must not expose internal term 'Track A'")
    assert.ok(!koHtml.includes("Track B"), "ko onboarding UI must not expose internal term 'Track B'")
    assert.ok(koHtml.includes("1인 기업"))
    assert.ok(koHtml.includes("제품·개발"))
    assert.ok(koHtml.includes("콘텐츠·마케팅"))
    assert.ok(koHtml.includes("직접 구성"))

    const enHtml = render(<TeamOnboardingWizard locale="en" />)
    assert.ok(enHtml.includes('data-testid="team-create-form"'))
    assert.ok(enHtml.includes("Connect My PC (Default)"))
    assert.ok(enHtml.includes("24/7 Team Server (On-Premise)"))
    assert.ok(!enHtml.includes("Track A"), "en onboarding UI must not expose internal term 'Track A'")
    assert.ok(!enHtml.includes("Track B"), "en onboarding UI must not expose internal term 'Track B'")
    assert.ok(enHtml.includes("Solo"))
    assert.ok(enHtml.includes("Product"))
    assert.ok(enHtml.includes("Marketing"))
    assert.ok(enHtml.includes("Custom"))
  })

  it("renders team-created-card with one-time pairing token, install command, and /team/{slug} link", () => {
    const html = render(
      <TeamOnboardingWizard
        locale="ko"
        initialCreated={{
          slug: "acme-lab",
          name: "Acme Lab",
          url: "/team/acme-lab",
          pairing_token: "tok_test_one_time_123456",
          install_cmd: "npx naia-bridge pair --team acme-lab --token tok_test_one_time_123456",
        }}
      />
    )
    assert.ok(html.includes('data-testid="team-created-card"'))
    assert.ok(html.includes("tok_test_one_time_123456"))
    assert.ok(html.includes("npx naia-bridge pair --team acme-lab"))
    assert.ok(html.includes('href="/team/acme-lab"'))
  })
})

describe("TeamAdminSettingsPanel (admin-only routing & custom domain)", () => {
  it("renders team-admin-routing-panel for isAdmin=true in Korean and English", () => {
    const koHtml = render(
      <TeamAdminSettingsPanel
        slug="acme-lab"
        isAdmin={true}
        locale="ko"
        initialCustomDomain="team.example.io"
      />
    )
    assert.ok(koHtml.includes('data-testid="team-admin-routing-panel"'))
    assert.ok(koHtml.includes("3층"))
    assert.ok(koHtml.includes("2층"))
    assert.ok(koHtml.includes("CNAME"))
    assert.ok(koHtml.includes("team.example.io"))

    const enHtml = render(
      <TeamAdminSettingsPanel
        slug="acme-lab"
        isAdmin={true}
        locale="en"
        initialCustomDomain="team.example.io"
      />
    )
    assert.ok(enHtml.includes('data-testid="team-admin-routing-panel"'))
    assert.ok(enHtml.includes("Tier 3"))
    assert.ok(enHtml.includes("Tier 2"))
    assert.ok(enHtml.includes("CNAME"))
  })

  it("blocks editing and hides routing controls when isAdmin=false in Korean and English", () => {
    const koHtml = render(<TeamAdminSettingsPanel slug="acme-lab" isAdmin={false} locale="ko" />)
    assert.ok(!koHtml.includes('data-testid="team-admin-routing-panel"'))
    assert.ok(koHtml.includes('data-testid="team-admin-locked"'))
    assert.ok(koHtml.includes("관리자"))

    const enHtml = render(<TeamAdminSettingsPanel slug="acme-lab" isAdmin={false} locale="en" />)
    assert.ok(!enHtml.includes('data-testid="team-admin-routing-panel"'))
    assert.ok(enHtml.includes('data-testid="team-admin-locked"'))
    assert.ok(enHtml.includes("Admin"))
  })

  it("renders team-bridge-pool-card with connected nodes, CLI pool, cross-review badge, and single-model advisory in ko and en", () => {
    const koCrossHtml = render(
      <TeamAdminSettingsPanel
        slug="acme-lab"
        isAdmin={true}
        locale="ko"
        initialRouting={{
          shared_single_cli: false,
          tier3: "agy:high",
          tier2_dev: "agy:med",
          tier2_review: "claude:review",
          review_mode: "cross_provider",
          fallback_order: ["agy", "claude"],
        }}
        initialBridgeNodes={[
          {
            id: "node-1",
            node_name: "workstation-01",
            host_os: "linux",
            mode: "local_bridge",
            cli_pool: [
              { cli: "agy", models: ["gemini-4"] },
              { cli: "claude", models: ["claude-sonnet-4"] },
            ],
            status: "online",
            last_seen_at: 1796445000000,
          },
        ]}
      />
    )
    assert.ok(koCrossHtml.includes('data-testid="team-bridge-pool-card"'))
    assert.ok(koCrossHtml.includes("workstation-01"))
    assert.ok(koCrossHtml.includes("linux"))
    assert.ok(koCrossHtml.includes("agy"))
    assert.ok(koCrossHtml.includes("claude"))
    assert.ok(koCrossHtml.includes("교차 공급사"))

    const koSingleHtml = render(
      <TeamAdminSettingsPanel
        slug="acme-lab"
        isAdmin={true}
        locale="ko"
        initialRouting={{
          shared_single_cli: true,
          tier3: "codex:gpt-5:high",
          tier2_dev: "codex:gpt-5:med",
          tier2_review: "codex:isolated_session",
          review_mode: "isolated_session_fallback",
          advisory_add_second_cli: true,
          fallback_order: ["codex"],
        }}
        initialBridgeNodes={[
          {
            id: "node-2",
            node_name: "mini-pc",
            host_os: "darwin",
            mode: "onprem_bridge",
            cli_pool: [{ cli: "codex", models: ["gpt-5"] }],
            status: "offline",
            last_seen_at: 1796440000000,
          },
        ]}
      />
    )
    assert.ok(koSingleHtml.includes('data-testid="team-bridge-pool-card"'))
    assert.ok(koSingleHtml.includes("격리 세션 폴백"))
    assert.ok(koSingleHtml.includes("다른 CLI 1개 추가 시 교차 공급사 리뷰 활성화"))

    const enSingleHtml = render(
      <TeamAdminSettingsPanel
        slug="acme-lab"
        isAdmin={true}
        locale="en"
        initialRouting={{
          shared_single_cli: true,
          tier3: "codex:gpt-5:high",
          tier2_dev: "codex:gpt-5:med",
          tier2_review: "codex:isolated_session",
          review_mode: "isolated_session_fallback",
          advisory_add_second_cli: true,
          fallback_order: ["codex"],
        }}
        initialBridgeNodes={[
          {
            id: "node-2",
            node_name: "mini-pc",
            host_os: "darwin",
            mode: "onprem_bridge",
            cli_pool: [{ cli: "codex", models: ["gpt-5"] }],
            status: "offline",
            last_seen_at: 1796440000000,
          },
        ]}
      />
    )
    assert.ok(enSingleHtml.includes('data-testid="team-bridge-pool-card"'))
    assert.ok(enSingleHtml.includes("Isolated Session Fallback"))
    assert.ok(enSingleHtml.includes("Add 1 more CLI to enable cross-provider review"))
  })

  it("renders team-invites-section with member role/status badges, create invite button, and plan badge in ko and en", () => {
    const koHtml = render(
      <TeamAdminSettingsPanel
        slug="acme-lab"
        isAdmin={true}
        locale="ko"
        plan="team"
        initialMembers={[
          { user_id: "alice-owner", role: "owner", status: "active" },
          { user_id: "bob-member", role: "member", status: "read_only" },
        ]}
      />
    )
    assert.ok(koHtml.includes('data-testid="team-invites-section"'))
    assert.ok(koHtml.includes('data-testid="team-invite-create-btn"'))
    assert.ok(koHtml.includes("초대 링크 생성"))
    assert.ok(koHtml.includes("alice-owner"))
    assert.ok(koHtml.includes("owner"))
    assert.ok(koHtml.includes("bob-member"))
    assert.ok(koHtml.includes("read_only"))
    assert.ok(koHtml.includes("Team"))

    const enHtml = render(
      <TeamAdminSettingsPanel
        slug="acme-lab"
        isAdmin={true}
        locale="en"
        plan="pro"
        initialMembers={[{ user_id: "carol-admin", role: "admin", status: "active" }]}
      />
    )
    assert.ok(enHtml.includes('data-testid="team-invites-section"'))
    assert.ok(enHtml.includes('data-testid="team-invite-create-btn"'))
    assert.ok(enHtml.includes("Create Invite Link"))
    assert.ok(enHtml.includes("carol-admin"))
    assert.ok(enHtml.includes("admin"))
    assert.ok(enHtml.includes("Pro"))
  })

  it("renders team-billing-card with monthly credit cost and active/grace/soft_frozen badges in ko and en", () => {
    const koActive = render(
      <TeamAdminSettingsPanel
        slug="acme-lab"
        isAdmin={true}
        locale="ko"
        plan="pro"
        billing={{
          monthly_cost: 10000,
          credit_balance: 30000,
          billing_status: "active",
          grace_days_remaining: null,
          frozen_features: [],
          data_preserved: true,
        }}
      />
    )
    assert.ok(koActive.includes('data-testid="team-billing-card"'))
    assert.ok(koActive.includes("10,000 Cr"))
    assert.ok(koActive.includes("정상"))

    const koGrace = render(
      <TeamAdminSettingsPanel
        slug="acme-lab"
        isAdmin={true}
        locale="ko"
        plan="team"
        billing={{
          monthly_cost: 30000,
          credit_balance: 5000,
          billing_status: "grace",
          grace_days_remaining: 5,
          frozen_features: [],
          data_preserved: true,
        }}
      />
    )
    assert.ok(koGrace.includes('data-testid="team-billing-card"'))
    assert.ok(koGrace.includes("30,000 Cr"))
    assert.ok(koGrace.includes("유예"))
    assert.ok(koGrace.includes("5"))

    const koFrozen = render(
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
          frozen_features: ["custom_domain", "extra_seats_write"],
          data_preserved: true,
        }}
      />
    )
    assert.ok(koFrozen.includes('data-testid="team-billing-card"'))
    assert.ok(koFrozen.includes("일시중지"))
    assert.ok(koFrozen.includes("데이터 100% 보존"))

    const enFrozen = render(
      <TeamAdminSettingsPanel
        slug="acme-lab"
        isAdmin={true}
        locale="en"
        plan="pro"
        billing={{
          monthly_cost: 10000,
          credit_balance: 0,
          billing_status: "soft_frozen",
          grace_days_remaining: 0,
          frozen_features: ["custom_domain"],
          data_preserved: true,
        }}
      />
    )
    assert.ok(enFrozen.includes('data-testid="team-billing-card"'))
    assert.ok(enFrozen.includes("10,000 Cr"))
    assert.ok(enFrozen.includes("Soft Frozen"))
    assert.ok(enFrozen.includes("100% data preserved"))
  })

  it("renders domain CNAME/TLS verify and 24/7 on-prem install bundle sections for isAdmin=true (ko/en, no Track A/B) and hides for isAdmin=false", () => {
    const koHtml = render(
      <TeamAdminSettingsPanel
        slug="acme-lab"
        isAdmin={true}
        locale="ko"
        initialCustomDomain="team.example.io"
        initialDomainStatus={{ cname_verified: true, tls_status: "active" }}
      />
    )
    assert.ok(koHtml.includes('data-testid="team-domain-verify-section"'))
    assert.ok(koHtml.includes('data-testid="team-domain-tls-badge"'))
    assert.ok(koHtml.includes('data-testid="team-domain-verify-btn"'))
    assert.ok(koHtml.includes("teams.naia.land"))
    assert.ok(koHtml.includes('data-testid="team-onprem-bundle-section"'))
    assert.ok(koHtml.includes('data-testid="team-onprem-generate-btn"'))
    assert.ok(koHtml.includes("24시간 팀 서버 (온프레미스)"))
    assert.ok(!koHtml.includes("Track A"), "ko admin UI must not expose 'Track A'")
    assert.ok(!koHtml.includes("Track B"), "ko admin UI must not expose 'Track B'")

    const enHtml = render(
      <TeamAdminSettingsPanel
        slug="acme-lab"
        isAdmin={true}
        locale="en"
        initialCustomDomain="team.example.io"
        initialDomainStatus={{ cname_verified: false, tls_status: "pending_dns" }}
      />
    )
    assert.ok(enHtml.includes('data-testid="team-domain-verify-section"'))
    assert.ok(enHtml.includes('data-testid="team-domain-tls-badge"'))
    assert.ok(enHtml.includes('data-testid="team-domain-verify-btn"'))
    assert.ok(enHtml.includes('data-testid="team-onprem-bundle-section"'))
    assert.ok(enHtml.includes('data-testid="team-onprem-generate-btn"'))
    assert.ok(enHtml.includes("24/7 Team Server (On-Premise)"))
    assert.ok(!enHtml.includes("Track A"), "en admin UI must not expose 'Track A'")
    assert.ok(!enHtml.includes("Track B"), "en admin UI must not expose 'Track B'")

    const memberHtml = render(<TeamAdminSettingsPanel slug="acme-lab" isAdmin={false} locale="ko" />)
    assert.ok(!memberHtml.includes('data-testid="team-domain-verify-section"'))
    assert.ok(!memberHtml.includes('data-testid="team-onprem-bundle-section"'))
  })
})

describe("TeamWorkspaceShell (/team/[slug] admin settings toggle)", () => {
  it("renders team-settings-toggle button in header for ko and en", () => {
    const koHtml = render(<TeamWorkspaceShell slug="acme-lab" locale="ko" showMessenger={false} />)
    assert.ok(koHtml.includes('data-testid="team-context-header"'))
    assert.ok(koHtml.includes('data-testid="team-settings-toggle"'))
    assert.ok(koHtml.includes("관리자 설정"))
    assert.ok(koHtml.includes("www.naia.land/team/acme-lab"))

    const enHtml = render(<TeamWorkspaceShell slug="acme-lab" locale="en" showMessenger={false} />)
    assert.ok(enHtml.includes('data-testid="team-settings-toggle"'))
    assert.ok(enHtml.includes("Team Settings"))
  })

  it("renders TeamAdminSettingsPanel when initialSettingsOpen is true", () => {
    const html = render(
      <TeamWorkspaceShell slug="acme-lab" locale="ko" initialSettingsOpen={true} showMessenger={false} />
    )
    assert.ok(html.includes('data-testid="team-settings-toggle"'))
    assert.ok(html.includes('data-testid="team-admin-routing-panel"'))
    assert.ok(html.includes('data-testid="team-bridge-pool-card"'))
    assert.ok(html.includes('data-testid="team-invites-section"'))
  })

  it("prevents vertical single-character wrapping on mobile header actions (whitespace-nowrap & shrink-0)", () => {
    const html = render(<TeamWorkspaceShell slug="nextain-studio" locale="ko" showMessenger={false} />)
    const headerMatch = html.match(/<header[^>]*data-testid="team-context-header"[^>]*>/)
    assert.ok(headerMatch, "expected team-context-header")
    assert.ok(headerMatch[0].includes("flex-wrap"), "header must include flex-wrap")
    assert.ok(headerMatch[0].includes("items-center"), "header must include items-center")
    assert.ok(headerMatch[0].includes("justify-between"), "header must include justify-between")
    assert.ok(headerMatch[0].includes("gap-2"), "header must include gap-2")

    const codeMatch = html.match(/<code[^>]*>www\.naia\.land\/team\/nextain-studio<\/code>/)
    assert.ok(codeMatch, "expected team slug badge code element")
    assert.ok(codeMatch[0].includes("min-w-0"), "slug badge must include min-w-0")
    assert.ok(codeMatch[0].includes("truncate"), "slug badge must include truncate")

    const settingsBtnMatch = html.match(/<button[^>]*data-testid="team-settings-toggle"[^>]*>/)
    assert.ok(settingsBtnMatch, "expected team-settings-toggle button")
    assert.ok(settingsBtnMatch[0].includes("whitespace-nowrap"), "team-settings-toggle must include whitespace-nowrap")
    assert.ok(settingsBtnMatch[0].includes("shrink-0"), "team-settings-toggle must include shrink-0")

    const newTeamLinkMatch = html.match(/<a[^>]*href="\/team\/new"[^>]*>/)
    assert.ok(newTeamLinkMatch, "expected /team/new link")
    assert.ok(newTeamLinkMatch[0].includes("whitespace-nowrap"), "/team/new link must include whitespace-nowrap")
    assert.ok(newTeamLinkMatch[0].includes("shrink-0"), "/team/new link must include shrink-0")
  })
})

describe("TeamOnboardingWizard F1-B gates (appended, existing assertions untouched)", () => {
  it("default disables on-prem radio with Tier 3 badge and unlocks via featureGates", () => {
    const locked = render(<TeamOnboardingWizard locale="ko" />)
    assert.ok(locked.includes('data-feature-gate="disabled"'))
    assert.ok(locked.includes('data-feature-id="onpremServerMode"'))
    assert.ok(locked.includes("준비 중 · Tier 3"))
    assert.ok(locked.includes('data-testid="team-create-form"'))

    const unlocked = render(
      <TeamOnboardingWizard
        locale="ko"
        featureGates={{ onpremServerMode: true, pairingExecution: true }}
      />,
    )
    assert.ok(!unlocked.includes('data-feature-gate="disabled"'))
    assert.ok(unlocked.includes('data-testid="team-create-form"'))
    assert.ok(unlocked.includes("24시간 팀 서버 (온프레미스)"))
  })
})
