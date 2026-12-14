import assert from "node:assert/strict"
import { describe, it } from "node:test"
import React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import {
  ExternalAgentsPanel,
  fetchExternalAgentsSnapshot,
  shouldClearActiveSecretBox,
  suggestRoleId,
  type ActiveSecretBox,
  type ExternalInviteItem,
} from "./ExternalAgentsPanel.tsx"

function makeInvite(overrides: Partial<ExternalInviteItem> = {}): ExternalInviteItem {
  const now = Date.now()
  return {
    id: "inv-001",
    status: "open",
    preset: "muse",
    roleId: "muse-ext",
    label: "뮤즈",
    aliases: ["muse"],
    allowedChannels: ["general"],
    rateLimitPerMin: 60,
    transport: "https",
    createdBy: "admin",
    createdAt: now - 5_000,
    expiresAt: now + 295_000,
    claimedAt: null,
    claimedName: null,
    claimClientVersion: null,
    claimIp: null,
    claimUserAgent: null,
    claimReferer: null,
    approvedBy: null,
    approvedAt: null,
    rejectedBy: null,
    rejectedAt: null,
    rejectReason: null,
    tokenExpiresAt: null,
    redeemedAt: null,
    ...overrides,
  }
}

describe("ExternalAgentsPanel H6 & M5 regressions", () => {
  it("H6: does NOT clear activeSecretBox when invites list has not yet observed inviteId", () => {
    const now = 1_700_000_000_000
    const box: ActiveSecretBox = {
      inviteId: "inv-new",
      pairUrl: "https://ext.example.test/api/ext/pair/secret-token-value",
      copyPrompt: "이거 읽고 연결해줘: https://ext.example.test/api/ext/pair/secret-token-value",
      expiresAt: now + 300_000,
    }
    // Pre-fetch invites array does not yet contain inv-new
    assert.equal(shouldClearActiveSecretBox(box, [], now), false)
    // Present and still open -> stay visible
    assert.equal(shouldClearActiveSecretBox(box, [makeInvite({ id: "inv-new", status: "open" })], now), false)
    // Transitioned to pending (claimed) -> clear
    assert.equal(shouldClearActiveSecretBox(box, [makeInvite({ id: "inv-new", status: "pending" })], now), true)
    // Expired by wall clock -> clear
    assert.equal(shouldClearActiveSecretBox(box, [], box.expiresAt), true)
  })

  it("H6: renders active pairing banner with copyPrompt when activeSecretBox is set", () => {
    const now = Date.now()
    const box: ActiveSecretBox = {
      inviteId: "inv-open-1",
      pairUrl: "https://ext.example.test/api/ext/pair/abcdef123456",
      copyPrompt: "이거 읽고 연결해줘: https://ext.example.test/api/ext/pair/abcdef123456",
      expiresAt: now + 180_000,
    }
    const html = renderToStaticMarkup(
      <ExternalAgentsPanel
        initialInvites={[makeInvite({ id: "inv-open-1", status: "open", expiresAt: now + 180_000 })]}
        initialAgents={[]}
        initialActiveSecretBox={box}
      />,
    )
    assert.match(html, /data-testid="active-pairing-banner"/)
    assert.ok(html.includes(box.copyPrompt))
    // Active secret box invite is NOT duplicated in otherOpenInvites list
    assert.doesNotMatch(html, /data-testid="open-invite-inv-open-1"/)
  })

  it("M5: renders existing open invites after reload (activeSecretBox === null) with cancel button", () => {
    const openInv = makeInvite({ id: "inv-reloaded", status: "open", roleId: "dots-ext", label: "도츠" })
    const html = renderToStaticMarkup(
      <ExternalAgentsPanel initialInvites={[openInv]} initialAgents={[]} initialActiveSecretBox={null} />,
    )
    assert.match(html, /data-testid="open-invites-list"/)
    assert.match(html, /data-testid="open-invite-inv-reloaded"/)
    assert.ok(html.includes("@dots-ext"))
    assert.ok(html.includes("도츠"))
    assert.ok(html.includes("취소"))
  })

  it("M5: surfaces 403/503 API errors in fetchExternalAgentsSnapshot and renders alert banner", async () => {
    const fetch403 = (async (url: string) => {
      if (url.includes("/ext-invites")) {
        return new Response(JSON.stringify({ error: "Administrator account required" }), {
          status: 403,
          headers: { "content-type": "application/json" },
        })
      }
      if (url.includes("/ext-agents")) {
        return new Response(JSON.stringify({ error: "Administrator account required" }), {
          status: 403,
          headers: { "content-type": "application/json" },
        })
      }
      return new Response(JSON.stringify([]), { status: 200, headers: { "content-type": "application/json" } })
    }) as unknown as typeof fetch

    const snap = await fetchExternalAgentsSnapshot(fetch403)
    assert.equal(snap.error, "Administrator account required")

    const html = renderToStaticMarkup(
      <ExternalAgentsPanel initialInvites={[]} initialAgents={[]} initialError={snap.error} />,
    )
    assert.match(html, /role="alert"/)
    assert.ok(html.includes("Administrator account required"))
  })

  it("renders pending claim approval card with advisory disclaimer and approve/reject buttons", () => {
    const pending = makeInvite({
      id: "inv-pend-1",
      status: "pending",
      claimedName: "My Muse Bot",
      claimIp: "203.0.113.10",
      claimUserAgent: "node-fetch/1.0",
      claimedAt: Date.now(),
    })
    const html = renderToStaticMarkup(
      <ExternalAgentsPanel initialInvites={[pending]} initialAgents={[]} />,
    )
    assert.match(html, /data-testid="pending-claim-inv-pend-1"/)
    assert.ok(html.includes("My Muse Bot"))
    assert.ok(html.includes("203.0.113.10"))
    assert.ok(html.includes("승인"))
    assert.ok(html.includes("거절"))
  })

  it("suggestRoleId generates valid lowercase slugs", () => {
    assert.equal(suggestRoleId("muse", "뮤즈"), "muse-ext")
    assert.equal(suggestRoleId("custom", "My Helper"), "my-helper-ext")
  })
})
