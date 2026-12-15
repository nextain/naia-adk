import { describe, it } from "node:test"
import assert from "node:assert/strict"
import React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { TeamInviteAcceptView, buildSafeLoginRedirectUrl } from "./[slug]/invite/TeamInviteAcceptView"

describe("TeamInviteAcceptView (SSR & helpers)", () => {
  it("renders accept button and team info for valid preview (ko & en)", () => {
    const htmlKo = renderToStaticMarkup(
      <TeamInviteAcceptView
        slug="alpha-lab"
        token="tok_valid_123"
        locale="ko"
        initialPreview={{ team_name: "Alpha Lab", slug: "alpha-lab", role: "member", valid: true, reason: null }}
      />,
    )
    assert.match(htmlKo, /data-testid="team-invite-accept-view"/)
    assert.match(htmlKo, /Alpha Lab/)
    assert.match(htmlKo, /data-testid="team-invite-accept-btn"/)
    assert.match(htmlKo, /초대 수락/)

    const htmlEn = renderToStaticMarkup(
      <TeamInviteAcceptView
        slug="alpha-lab"
        token="tok_valid_123"
        locale="en"
        initialPreview={{ team_name: "Alpha Lab", slug: "alpha-lab", role: "admin", valid: true, reason: null }}
      />,
    )
    assert.match(htmlEn, /Accept Invitation/)
    assert.match(htmlEn, /Role: admin/)
  })

  it("renders expired alert when preview reports expired or already_used", () => {
    for (const reason of ["expired", "already_used"]) {
      const html = renderToStaticMarkup(
        <TeamInviteAcceptView
          slug="alpha-lab"
          token="tok_old"
          locale="ko"
          initialPreview={{ team_name: "Alpha Lab", slug: "alpha-lab", role: "member", valid: false, reason }}
        />,
      )
      assert.match(html, /data-testid="team-invite-expired"/)
      assert.doesNotMatch(html, /data-testid="team-invite-accept-btn"/)
    }
  })

  it("renders invalid alert when preview reports invalid_token, and keeps accept button on transient error", () => {
    const invalidHtml = renderToStaticMarkup(
      <TeamInviteAcceptView
        slug="alpha-lab"
        token="tok_bad"
        locale="ko"
        initialPreview={{ valid: false, reason: "invalid_token" }}
      />,
    )
    assert.match(invalidHtml, /data-testid="team-invite-invalid"/)
    assert.doesNotMatch(invalidHtml, /data-testid="team-invite-accept-btn"/)

    const transientHtml = renderToStaticMarkup(
      <TeamInviteAcceptView
        slug="alpha-lab"
        token="tok_retry"
        locale="ko"
        initialPreview={{ valid: false, reason: "service_unavailable" }}
      />,
    )
    assert.match(transientHtml, /data-testid="team-invite-transient-error"/)
    assert.match(transientHtml, /data-testid="team-invite-accept-btn"/)
  })

  it("renders missing token alert when token is empty", () => {
    const html = renderToStaticMarkup(<TeamInviteAcceptView slug="alpha-lab" token="" locale="ko" />)
    assert.match(html, /data-testid="team-invite-missing-token"/)
  })

  it("F1-B dark theme: container and semantic alerts/badges use dark Tailwind classes with zero light hexes", () => {
    const html = renderToStaticMarkup(
      <TeamInviteAcceptView
        slug="alpha-lab"
        token="tok_valid_123"
        locale="ko"
        initialPreview={{ team_name: "Alpha Lab", slug: "alpha-lab", role: "member", valid: true, reason: null }}
      />,
    )
    const missingHtml = renderToStaticMarkup(<TeamInviteAcceptView slug="alpha-lab" token="" locale="ko" />)
    const expiredHtml = renderToStaticMarkup(
      <TeamInviteAcceptView
        slug="alpha-lab"
        token="tok_old"
        locale="ko"
        initialPreview={{ team_name: "Alpha Lab", slug: "alpha-lab", role: "member", valid: false, reason: "expired" }}
      />,
    )
    for (const out of [html, missingHtml, expiredHtml]) {
      assert.ok(!/#(e0e7ff|fef2f2|fffbeb|eff6ff|f5f5f5|ecfdf5)\b/i.test(out), "must not emit light/pastel inline hex")
    }
    assert.match(html, /data-testid="team-invite-accept-view"/)
    assert.ok(html.includes("#171717"), "invite view must use the dark surface color")
    assert.ok(html.includes("bg-indigo-950/60") || html.includes("bg-blue-950/60"), "role badge must use dark Tailwind class")
    assert.ok(missingHtml.includes("bg-red-950/60"), "error alert must use dark Tailwind class")
    assert.ok(expiredHtml.includes("bg-amber-950/60"), "expired alert must use dark Tailwind class")
    assert.ok(!html.includes("var(--surface"), "invite view must not use var(--surface")
    assert.ok(!html.includes("var(--border"), "invite view must not use var(--border")
  })

  it("buildSafeLoginRedirectUrl rejects protocol-relative, backslash, and unsafe scheme redirects", () => {
    assert.equal(buildSafeLoginRedirectUrl("https://auth.example.com/login", "//evil.com"), null)
    assert.equal(buildSafeLoginRedirectUrl("https://auth.example.com/login", "/\\evil.com"), null)
    assert.equal(buildSafeLoginRedirectUrl("https://auth.example.com/login", "https://evil.com"), null)
    assert.equal(buildSafeLoginRedirectUrl("javascript:alert(1)", "/team/alpha/invite?token=1"), null)
    assert.equal(buildSafeLoginRedirectUrl("", "/team/alpha/invite?token=1"), null)
    assert.equal(
      buildSafeLoginRedirectUrl("https://auth.example.com/login", "/team/alpha/invite?token=1"),
      "https://auth.example.com/login?next=%2Fteam%2Falpha%2Finvite%3Ftoken%3D1",
    )
  })
})
