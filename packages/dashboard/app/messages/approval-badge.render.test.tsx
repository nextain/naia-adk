import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { I18nProvider } from "../i18n/provider.tsx"
import { ThreadMainView } from "./MessengerView.tsx"

const rootMsg = {
  id: "m1",
  channel_id: "c1",
  author_id: "jina",
  author_kind: "agent",
  body: "스레드 본문",
  created_at: 1000,
  thread_title: "배포 논의",
  reactions: [],
  attachments: [],
  reply_to_id: null,
  thread_root_id: null,
  approval: null,
} as any

const ch = { id: "c1", name: "개발", kind: "channel", visibility: "public", unread: 0 } as any

function renderThread(pending: number, onOpenDecisionsPopup?: () => void) {
  return renderToStaticMarkup(
    <I18nProvider initialLocale="ko">
      <ThreadMainView
        threadRoot={rootMsg}
        threadReplies={[]}
        activeChannel={ch}
        threadOwnerAgentId="jina"
        roles={[{ id: "jina", label: "지나" }]}
        focusId={null}
        now={new Date(2000)}
        actions={{
          onReact: () => {},
          onOpenThread: () => {},
          onOpenDoc: () => {},
          onDecide: async () => {},
          onAddToSchedule: () => {},
        }}
        onBackToChannel={() => {}}
        onSend={async () => {}}
        onUpload={async () => ({ id: "a", name: "a", mime: "text/plain", size: 1 })}
        workspaceOpen={false}
        onToggleWorkspace={() => {}}
        pendingDecisionsCount={pending}
        onOpenDecisionsPopup={onOpenDecisionsPopup}
      />
    </I18nProvider>,
  )
}

describe("UX bundle section 3: approval badge opens DecisionsDrawer directly", () => {
  it("thread header renders an independent approval badge button, not a badge inside the workspace toggle", () => {
    const html = renderThread(3, () => {})
    assert.ok(html.includes('data-testid="messenger-approval-badge-btn"'), "independent badge button must render")
    assert.ok(html.includes(">3<"), "badge count must render")
    const toggle = html.match(/<button[^>]*data-testid="workspace-drawer-toggle"[^>]*>[\s\S]*?<\/button>/)?.[0] ?? ""
    assert.ok(toggle.length > 0, "workspace toggle must still render")
    assert.ok(!toggle.includes("workspace-toggle-approval-badge"), "workspace toggle must not carry the approval badge")
    assert.ok(!toggle.includes("messenger-approval-badge-btn"), "badge button must be separate from the toggle")
  })

  it("zero pending hides the badge button but keeps the workspace toggle", () => {
    const html = renderThread(0, () => {})
    assert.ok(!html.includes('data-testid="messenger-approval-badge-btn"'), "no badge button at zero")
    assert.ok(html.includes('data-testid="workspace-drawer-toggle"'), "workspace toggle stays")
  })

  it("MessengerView wires badge buttons to setDecisionsPopupOpen and keeps mobile sidebar toggle for docs", () => {
    let dir = __dirname
    for (let i = 0; i < 8; i++) {
      if (existsSync(path.join(dir, "app", "messages", "MessengerView.tsx"))) break
      dir = path.dirname(dir)
    }
    const src = readFileSync(path.join(dir, "app", "messages", "MessengerView.tsx"), "utf8")
    assert.ok(src.includes('data-testid="messenger-approval-badge-btn"'), "channel header badge button must exist")
    assert.ok(src.includes('data-testid="mobile-sidebar-approval-badge-btn"'), "mobile sidebar badge button must exist")
    assert.ok(src.includes("setDecisionsPopupOpen(true)"), "badge buttons must open DecisionsDrawer directly")
    const sidebarBtn = src.match(/data-testid="mobile-sidebar-workspace-btn"[\s\S]*?onClick=\{[^}]*\}/)?.[0] ?? ""
    assert.ok(!sidebarBtn.includes("setDecisionsPopupOpen"), "mobile sidebar workspace button must not open decisions")
  })
})
