import assert from "node:assert/strict"
import { describe, it } from "node:test"
import React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { TeamOnboardingWizard } from "./new/TeamOnboardingWizard"
import { TeamAdminSettingsPanel } from "./TeamAdminSettingsPanel"

const render = (el: React.ReactElement) => renderToStaticMarkup(el)

describe("TeamOnboardingWizard (SP-00)", () => {
  it("renders team-create-form with Track A/B modes and 4 presets in Korean and English", () => {
    const koHtml = render(<TeamOnboardingWizard locale="ko" />)
    assert.ok(koHtml.includes('data-testid="team-create-form"'))
    assert.ok(koHtml.includes("www.naia.land/team/"))
    assert.ok(koHtml.includes("내 PC + NAIA Bridge"))
    assert.ok(koHtml.includes("온프레미스 서버 + NAIA Bridge"))
    assert.ok(koHtml.includes("1인 기업"))
    assert.ok(koHtml.includes("제품·개발"))
    assert.ok(koHtml.includes("콘텐츠·마케팅"))
    assert.ok(koHtml.includes("직접 구성"))

    const enHtml = render(<TeamOnboardingWizard locale="en" />)
    assert.ok(enHtml.includes('data-testid="team-create-form"'))
    assert.ok(enHtml.includes("My PC + NAIA Bridge"))
    assert.ok(enHtml.includes("On-prem Server + NAIA Bridge"))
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
})
