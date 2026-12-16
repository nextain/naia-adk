import { readFileSync } from "node:fs"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, it } from "node:test"
import React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { AlertBanner, ChannelList, ChannelSettingsPanel, MessengerView, ThreadMainView, ThreadPanel } from "./MessengerView"
import { I18nProvider } from "../i18n/provider"
import { getDict } from "../i18n/index"
import { ApprovalCard, MessageItem } from "./MessageItem"
import { MessageBody, linkifyDocPaths } from "./MessageBody"
import { DocMarkdown as MessageDocMarkdown } from "./MessageMarkdown"
import { DocMarkdown as DocsDocMarkdown } from "../docs/DocMarkdown"
import { PublishReview } from "../docs/PublishReview"
import { Composer } from "./Composer"
import { HandsFreeVoiceOverlay } from "./HandsFreeVoiceOverlay"
import { DocPreview } from "./DocPreview"
import { NavTabs } from "../components/Nav"
import { normalizeMessage, setMentionRoles, type Channel, type Message, type MessengerState } from "./messenger"

setMentionRoles([
  { id: "coder", label: "코더" },
  { id: "planner", label: "플래너" },
  { id: "designer", label: "디자이너" },
])

const now = new Date("2026-11-08T12:00:00Z")
const m = (id: string, extra: Record<string, unknown> = {}) =>
  normalizeMessage({ id, channel_id: "work", author_id: "owner", author_kind: "human", body: "안녕하세요", created_at: "2026-11-08T11:00:00Z", ...extra })

const TABLE = "| 일 | 담당 | 상태 |\n|---|---|---|\n| 메신저 화면 | 코더 | 진행 |\n| 서버 | 플래너 | 완료 |"
const LONG_CODE = "```ts\n" + Array.from({ length: 40 }, (_, i) => `const line${i} = ${i}`).join("\n") + "\n```"
const APPROVAL_BODY = "1. 제목: [배포] 메신저 1차 올리기\n2. 요약: 대시보드 대화창을 운영에 올립니다.\n3. 문서: https://dashboard.example.com/d/a1b2c3"

const state = (): MessengerState => ({
  channels: [
    { id: "work", name: "업무-요청", kind: "channel", unread: 0 },
    { id: "infra", name: "사내-인프라", kind: "channel", unread: 4 },
    { id: "free", name: "자유", kind: "channel", unread: 0 },
    { id: "dm-coder", name: "coder", kind: "dm", unread: 1 },
  ],
  messages: {
    work: [
      m("m1", { body: `이번 주 진행 표입니다.\n\n${TABLE}` }),
      m("m2", { author_id: "coder", author_kind: "agent", body: LONG_CODE, reactions: [{ emoji: "👍", count: 2, mine: true }] }),
      m("m3", { author_id: "coder", author_kind: "agent", body: APPROVAL_BODY, approval: { plan_code: "PLAN-AB12CD", step_code: "STEP-EF34GH", status: "pending" } }),
      m("m4", { reply_to_id: "m1", thread_root_id: "m1", body: "확인했습니다" }),
      m("m5", { reply_to_id: "m1", thread_root_id: "m1", body: "저도요" }),
    ],
  },
  alerts: [],
})

const render = (el: React.ReactElement) => renderToStaticMarkup(el)

describe("대화 화면 (메신저 1차)", () => {
  it("위 탭에 대화가 있고 /messages 에서 켜진다", () => {
    const html = render(<NavTabs pathname="/messages/work" hasBoard={true} />)
    const tab = html.match(/<a[^>]*data-testid="nav-tab-messages"[^>]*>/)?.[0] ?? ""
    assert.ok(tab.includes('href="/messages"'))
    assert.ok(tab.includes('aria-current="page"'))
    assert.ok(html.includes(">대화<"))
  })

  it("채널·개인 대화 목록과 안 읽은 수, 지금 채널은 수를 숨긴다", () => {
    const html = render(<MessengerView initialState={state()} initialChannelId="work" disableStream now={now} />)
    assert.ok(html.includes(">채널<") && html.includes(">개인 대화<"))
    assert.equal((html.match(/data-testid="channel-item"/g) ?? []).length, 4)
    const badges = [...html.matchAll(/data-testid="channel-unread"[^>]*>(\d+)</g)].map((x) => x[1])
    assert.deepEqual(badges, ["4", "1"])
    assert.ok(html.includes(">코더<"), "개인 대화는 역할 이름을 한국어로")
    assert.ok(html.includes("# 업무-요청"))
  })

  it("글 목록: GFM 표를 표로 그리고 표 복사 단추, 긴 코드는 접는다, 답글은 스레드로 묶는다", () => {
    const html = render(<MessengerView initialState={state()} initialChannelId="work" disableStream now={now} />)
    assert.ok(html.includes("<table"))
    assert.ok(html.includes("<th") && html.includes("메신저 화면"))
    assert.ok(html.includes('data-testid="msg-table-copy"') && html.includes(">표 복사<"))
    assert.ok(html.includes('data-testid="msg-code-fold"') && html.includes("코드 40줄 모두 보기"))
    assert.ok(html.includes("답글 2개"))
    assert.ok(!html.includes("확인했습니다"), "답글은 본문 목록에 나오지 않는다")
    assert.ok(html.includes('aria-pressed="true"') && html.includes("👍"))
    assert.ok(html.includes(">에이전트<"))
    assert.ok(html.includes("#업무-요청에 글 쓰기") && html.includes("Enter 보내기 · Shift+Enter 줄바꿈"))
  })

  it("승인 카드: 제목·요약·문서·코드, 사람에게만 승인·거절·코드 복사", () => {
    const msg = state().messages.work[2]
    const human = render(<ApprovalCard message={msg} viewerKind="human" />)
    assert.ok(human.includes("[배포] 메신저 1차 올리기"))
    assert.ok(human.includes("대시보드 대화창을 운영에 올립니다."))
    assert.ok(human.includes('href="/d/a1b2c3"'))
    assert.ok(human.includes("PLAN-AB12CD STEP-EF34GH"))
    for (const id of ["approval-approve", "approval-reject", "approval-copy-code"]) assert.ok(human.includes(`data-testid="${id}"`), id)
    assert.ok(human.includes("승인 기다림"))
    const agent = render(<ApprovalCard message={msg} viewerKind="agent" />)
    for (const id of ["approval-approve", "approval-reject", "approval-copy-code"]) assert.ok(!agent.includes(`data-testid="${id}"`), id)
    const done = render(
      <ApprovalCard message={{ ...msg, approval: { ...msg.approval!, status: "approved", decided_by: "owner", decided_at: "2026-11-08T11:30:00Z" } }} viewerKind="human" />,
    )
    assert.ok(done.includes("승인됨") && !done.includes('data-testid="approval-approve"'))
  })

  it("승인 카드: 승인 단추만으로는 보내지 않는다(코드 입력 칸은 누르기 전엔 닫혀 있고, 보내는 함수는 불리지 않는다)", () => {
    const msg = state().messages.work[2]
    let calls = 0
    const html = render(<ApprovalCard message={msg} viewerKind="human" onDecide={async () => void calls++} />)
    assert.ok(html.includes('data-testid="approval-approve"'))
    assert.ok(!html.includes('data-testid="approval-confirm-input"') && !html.includes('data-testid="approval-confirm-submit"'))
    assert.equal(calls, 0)
  })

  it("승인 카드: 첫 문서 줄만 보고, 대시보드 문서(/d/)가 아니면 링크를 만들지 않는다", () => {
    const msg = state().messages.work[2]
    const twoLines = APPROVAL_BODY.replace("3. 문서: https://dashboard.example.com/d/a1b2c3", "3. 문서: https://evil.test/login\n3. 문서: https://dashboard.example.com/d/a1b2c3")
    const html = render(<ApprovalCard message={{ ...msg, body: twoLines }} viewerKind="human" />)
    assert.ok(!html.includes('data-testid="approval-doc-link"'))
    assert.ok(!html.includes('href="https://evil.test/login"'))
    assert.ok(html.includes('data-testid="approval-doc-text"') && html.includes("https://evil.test/login"))
  })

  it("30분 무응답은 위 빨간 띠", () => {
    const s = { ...state(), alerts: [{ message_id: "m1", channel_id: "work", target_id: "coder" }] }
    const html = render(<MessengerView initialState={s} initialChannelId="work" disableStream now={now} />)
    assert.ok(html.includes('data-testid="messenger-alert"') && html.includes('role="alert"'))
    assert.ok(html.includes("bg-rose-800"))
    assert.ok(html.includes("무응답 알림"))
    assert.ok(html.includes("# 업무-요청 · 코더 답이 30분째 없습니다"))
    assert.ok(!render(<MessengerView initialState={state()} initialChannelId="work" disableStream />).includes("messenger-alert"))
  })

  it("오른쪽 나뉜 창: 스레드와 문서 미리보기(기존 문서 보기)", () => {
    const thread = render(<MessengerView initialState={state()} initialChannelId="work" initialPanel={{ kind: "thread", rootId: "m1" }} disableStream now={now} />)
    assert.ok(thread.includes('data-testid="thread-panel"') && thread.includes("확인했습니다") && thread.includes("저도요"))
    assert.ok(thread.includes('data-testid="thread-composer"'))
    const doc = render(
      <DocPreview
        docKey="/d/a1b2c3"
        onClose={() => undefined}
        initial={{ kind: "ready", source: "adk", path: "common/plan.md", content: "# 메신저 계획\n\n| 가 | 나 |\n|---|---|\n| 1 | 2 |" }}
      />,
    )
    assert.ok(doc.includes("문서 미리보기") && doc.includes("plan.md"))
    assert.ok(doc.includes('data-print="doc-body"'), "문서 화면의 DocMarkdown 을 그대로 쓴다")
    assert.ok(doc.includes("메신저 계획") && doc.includes("<table"))
    assert.ok(doc.includes("source=adk&amp;path=common%2Fplan.md"))
  })

  it("글 속 /d/ 주소는 미리보기 링크가 된다(코드 안은 그대로)", () => {
    const html = render(<MessageBody body={"문서 /d/a1b2c3 보세요 `/d/zzzzzz`"} onOpenDoc={() => undefined} />)
    assert.ok(html.includes('data-doc-key="/d/a1b2c3"'))
    assert.ok(!html.includes('data-doc-key="/d/zzzzzz"'))
    assert.equal(linkifyDocPaths("```\n/d/abc\n```"), "```\n/d/abc\n```")
  })

  it("입력창: 첨부 단추와 @ 자동 완성 목록", () => {
    const html = render(<Composer placeholder="쓰기" initialText="@" onSend={async () => undefined} onUpload={async () => ({ id: "a", name: "a" })} />)
    assert.ok(html.includes('data-testid="composer-attach"'))
    assert.ok(html.includes('data-testid="mention-list"') && html.includes("@coder") && html.includes("@designer"))
  })

  it("rebuilds @ mention suggestions after the shared role list refreshes dynamically", () => {
    const { getMentionRoles } = require("./messenger") as typeof import("./messenger")
    const original = getMentionRoles()
    const candidates = (roles: typeof original) => render(<Composer placeholder="Write" initialText="@" mentionPeople={roles.map((role) => ({ ...role, kind: "role" as const }))} onSend={async () => undefined} />)
    try {
      setMentionRoles([{ id: "existing-agent", label: "Existing" }])
      const beforeRefresh = candidates(getMentionRoles())
      assert.ok(beforeRefresh.includes("@existing-agent"))
      assert.ok(!beforeRefresh.includes("@new-agent"))
      setMentionRoles([{ id: "existing-agent", label: "Existing" }, { id: "new-agent", label: "New Agent" }])
      const afterRefresh = candidates(getMentionRoles())
      assert.ok(afterRefresh.includes("@new-agent"))
      const viewSource = readFileSync(new URL("./MessengerView.tsx", import.meta.url), "utf8")
      assert.match(viewSource, /fetchMessengerRoles\(f\)/)
      assert.match(viewSource, /setMentionRoles\(roles\)/)
      assert.match(viewSource, /rolesVersion/)
      assert.match(viewSource, /unknown agent arrives over SSE|incoming\?\.author_kind === \"agent\"/)
    } finally {
      setMentionRoles(original)
    }
  })

  it("스레드를 전환할 때 스레드 작성기 Composer 에 threadRoot.id 키를 부여해 이전 스레드의 입력·첨부 상태를 분리한다", () => {
    const findElement = (node: React.ReactNode, pred: (el: React.ReactElement) => boolean): React.ReactElement | null => {
      if (!node || typeof node !== "object") return null
      if (Array.isArray(node)) {
        for (const item of node) {
          const hit = findElement(item, pred)
          if (hit) return hit
        }
        return null
      }
      if (!React.isValidElement(node)) return null
      if (pred(node)) return node
      return findElement((node.props as { children?: React.ReactNode }).children, pred)
    }
    const baseActions = {
      onReact: () => undefined,
      onOpenThread: () => undefined,
      onOpenDoc: () => undefined,
      onDecide: async () => undefined,
      onAddToSchedule: () => undefined,
    }
    const s = state()
    const panelA = ThreadPanel({
      threadRoot: s.messages.work[0],
      threadReplies: [],
      activeChannel: s.channels[0],
      focusId: null,
      now,
      actions: baseActions,
      onClose: () => undefined,
      onSend: async () => undefined,
      onUpload: async () => ({ id: "a", name: "a" }),
    })
    const panelB = ThreadPanel({
      threadRoot: s.messages.work[1],
      threadReplies: [],
      activeChannel: s.channels[0],
      focusId: null,
      now,
      actions: baseActions,
      onClose: () => undefined,
      onSend: async () => undefined,
      onUpload: async () => ({ id: "a", name: "a" }),
    })
    const composerA = findElement(panelA, (el) => el.type === Composer)
    const composerB = findElement(panelB, (el) => el.type === Composer)
    assert.equal(composerA?.key, "m1")
    assert.equal(composerB?.key, "m2")
    assert.notEqual(composerA?.key, composerB?.key)

    const htmlB = render(<MessengerView initialState={s} initialChannelId="work" initialPanel={{ kind: "thread", rootId: "m2" }} disableStream now={now} />)
    assert.ok(htmlB.includes('data-testid="thread-panel"') && htmlB.includes('data-testid="thread-composer"'))
  })

  it("글 하나: 반응 고르기 단추와 답글 단추", () => {
    const html = render(<MessageItem message={m("x")} onReply={() => undefined} onReact={() => undefined} now={now} />)
    assert.ok(html.includes('data-testid="msg-reaction-add"') && html.includes('data-testid="msg-reply"'))
  })

  it("PR-4: 안전한 task_id 배지 링크를 표시하고 XSS 값은 무시한다", () => {
    const withTask = render(<MessageItem message={{ ...m("t1"), task_id: "TASK-2026-009" } as any} now={now} />)
    assert.ok(withTask.includes('data-testid="msg-task-link"'))
    assert.ok(withTask.includes('href="/work?task=TASK-2026-009"'))
    assert.ok(withTask.includes("TASK-2026-009"))

    const withXss = render(<MessageItem message={{ ...m("t2"), task_id: '"><script>alert(1)</script>' } as any} now={now} />)
    assert.ok(!withXss.includes('data-testid="msg-task-link"'))
    assert.ok(!withXss.includes("<script>"))
  })

  it("PR-4: 오프라인 대기열(queued) 상태 배지를 표시한다", () => {
    const queued = render(<MessageItem message={{ ...m("q1"), delivery_status: "queued" } as any} now={now} />)
    assert.ok(queued.includes('data-testid="msg-queued-badge"'))
  })

  it("PR-4 polish: Composer retains pendingTxnId on pure retry, but resets it on text/file edit", async () => {
    const mod = (await import("./Composer.tsx")) as any
    assert.equal(typeof mod.setDraftText, "function")
    assert.equal(typeof mod.setDraftFiles, "function")
    assert.equal(typeof mod.resolveSendTxnId, "function")

    const initial = mod.createComposerDraft("hello")
    const firstTxn = mod.resolveSendTxnId(initial)
    assert.equal(typeof firstTxn, "string")
    const afterFailedSend = { ...initial, pendingTxnId: firstTxn, error: "failed" }
    // Pure retry reuses pendingTxnId
    assert.equal(mod.resolveSendTxnId(afterFailedSend), firstTxn)

    // Editing text resets pendingTxnId to undefined, yielding a fresh txn_id
    const afterTextEdit = mod.setDraftText(afterFailedSend, "hello edited")
    assert.equal(afterTextEdit.pendingTxnId, undefined)
    const freshTxn = mod.resolveSendTxnId(afterTextEdit)
    assert.notEqual(freshTxn, firstTxn)

    // Editing files also resets pendingTxnId to undefined
    const afterFailed2 = { ...afterTextEdit, pendingTxnId: freshTxn }
    const afterFileEdit = mod.setDraftFiles(afterFailed2, (prev: any[]) => [...prev, { id: "att-1", name: "a.txt" }])
    assert.equal(afterFileEdit.pendingTxnId, undefined)
    assert.notEqual(mod.resolveSendTxnId(afterFileEdit), freshTxn)
  })

  it("PR-4 fix: Composer textarea onChange wires setText through setDraftText to reset pendingTxnId", async () => {
    const mod = (await import("./Composer.tsx")) as any
    let draft = { ...mod.createComposerDraft("initial"), pendingTxnId: "txn-before-edit" }
    const update = (next: any) => {
      draft = typeof next === "function" ? next(draft) : next
    }
    let capturedTree: React.ReactElement | null = null
    function Harness() {
      capturedTree = Composer({
        placeholder: "쓰기",
        onSend: async () => undefined,
        draftControl: { draft, update },
      })
      return capturedTree
    }
    render(<Harness />)
    const findElement = (node: React.ReactNode, pred: (el: React.ReactElement) => boolean): React.ReactElement | null => {
      if (!node || typeof node !== "object") return null
      if (Array.isArray(node)) {
        for (const item of node) {
          const hit = findElement(item, pred)
          if (hit) return hit
        }
        return null
      }
      if (!React.isValidElement(node)) return null
      if (pred(node)) return node
      return findElement((node.props as { children?: React.ReactNode }).children, pred)
    }
    const textarea = findElement(capturedTree, (el) => el.type === "textarea" && (el.props as any)["data-testid"] === "composer-input")
    assert.ok(textarea, "composer-input textarea should be rendered")
    ;(textarea.props as any).onChange({ target: { value: "edited text", selectionStart: 11 } })
    assert.equal(draft.text, "edited text")
    assert.equal(draft.pendingTxnId, undefined, "Composer setText must reset pendingTxnId via setDraftText")
  })

  it("PR-5: 새 채널 버튼/폼과 멤버·설정 패널의 관리자 vs 일반 멤버 권한별 UI 렌더링", () => {
    const adminState: MessengerState = {
      ...state(),
      channels: [
        { id: "sec", name: "보안방", kind: "channel", visibility: "private", my_role: "admin", unread: 0 } as any,
      ],
      messages: { sec: [] },
    }
    const members = [
      { memberId: "owner", role: "admin" as const, addedAt: 1000 },
      { memberId: "bob", role: "member" as const, addedAt: 2000 },
    ]
    const adminHtml = render(
      <MessengerView
        initialState={adminState}
        initialChannelId="sec"
        initialPanel={{ kind: "channel-settings" } as any}
        initialChannelMembers={members as any}
        initialShowCreateChannel={true as any}
        disableStream
        now={now}
      />,
    )
    assert.ok(adminHtml.includes('data-testid="new-channel-btn"'), "새 채널 버튼이 있어야 한다")
    assert.ok(adminHtml.includes('data-testid="create-channel-form"'), "새 채널 생성 폼이 있어야 한다")
    assert.ok(adminHtml.includes('data-testid="mobile-header-more-btn"'), "더보기 메뉴 버튼이 있어야 한다")
    assert.ok(adminHtml.includes('data-testid="channel-settings-panel"'), "멤버·설정 패널이 열려 있어야 한다")
    assert.ok(adminHtml.includes("관리자") && adminHtml.includes("멤버"), "역할 배지가 표시되어야 한다")
    assert.ok(adminHtml.includes('data-testid="channel-edit-form"'), "관리자에게는 채널 수정 폼이 보여야 한다")
    assert.ok(adminHtml.includes('data-testid="channel-invite-form"'), "관리자에게는 멤버 초대 폼이 보여야 한다")
    assert.ok(adminHtml.includes('data-testid="channel-member-remove"'), "관리자에게는 멤버 제거 버튼이 보여야 한다")

    const memberState: MessengerState = {
      ...adminState,
      channels: [
        { id: "sec", name: "보안방", kind: "channel", visibility: "private", my_role: "member", unread: 0 } as any,
      ],
    }
    const memberHtml = render(
      <MessengerView
        initialState={memberState}
        initialChannelId="sec"
        initialPanel={{ kind: "channel-settings" } as any}
        initialChannelMembers={members as any}
        disableStream
        now={now}
      />,
    )
    assert.ok(memberHtml.includes('data-testid="channel-settings-panel"'), "일반 멤버도 멤버 목록 패널은 볼 수 있다")
    assert.ok(!memberHtml.includes('data-testid="channel-edit-form"'), "일반 멤버에게는 채널 수정 폼이 숨겨져야 한다")
    assert.ok(!memberHtml.includes('data-testid="channel-invite-form"'), "일반 멤버에게는 멤버 초대 폼이 숨겨져야 한다")
    assert.ok(!memberHtml.includes('data-testid="channel-member-remove"'), "일반 멤버에게는 멤버 제거 버튼이 숨겨져야 한다")
  })

  it("PR-6: 사이드바 다이렉트 메시지 섹션·+ 새 DM 폼과 상단 메시지 검색 입력·결과 렌더링", () => {
    const dmState: MessengerState = {
      ...state(),
      channels: [
        { id: "자유", name: "자유", kind: "channel", visibility: "public", unread: 0 },
        { id: "dm:alice:bob", name: "bob", kind: "dm", visibility: "private", unread: 2 },
      ],
      messages: { 자유: [], "dm:alice:bob": [] },
    }
    const html = render(
      <MessengerView
        initialState={dmState}
        initialChannelId="자유"
        initialShowCreateDm={true as any}
        initialSearchResults={[
          { id: "m-hit-1", channel_id: "dm:alice:bob", author: "bob", body: "검색된 DM 메시지", created_at: 1700000000000, thread_root_id: null },
        ] as any}
        disableStream
        now={now}
      />,
    )
    assert.ok(html.includes('data-testid="new-dm-btn"'), "+ 새 DM 버튼이 있어야 한다")
    assert.ok(html.includes('data-testid="create-dm-form"'), "+ 새 DM 생성 폼이 있어야 한다")
    assert.ok(html.includes('data-testid="message-search-input"'), "메시지 검색 입력창이 있어야 한다")
    assert.ok(html.includes('data-testid="message-search-results"'), "메시지 검색 결과 패널이 있어야 한다")
    assert.ok(html.includes("검색된 DM 메시지"), "검색 결과 본문이 렌더링되어야 한다")
  })

  it("PR-7: 채널 사이드바 @N 멘션 배지 및 헤더 @ 멘션 버튼·멘션함 패널 렌더링", () => {
    const mentionState: MessengerState = {
      ...state(),
      channels: [
        { id: "자유", name: "자유", kind: "channel", visibility: "public", unread: 0, unread_mentions_count: 0 } as any,
        { id: "업무-요청", name: "업무-요청", kind: "channel", visibility: "public", unread: 4, unread_mentions_count: 2 } as any,
      ],
      messages: { 자유: [], "업무-요청": [] },
    }
    const html = render(
      <MessengerView
        initialState={mentionState}
        initialChannelId="자유"
        initialShowMentions={true as any}
        initialMentions={[
          {
            message_id: "m-men-1",
            channel_id: "업무-요청",
            author: "alice",
            body: "@demo2 확인 부탁해",
            created_at: 1700000000000,
            thread_root_id: null,
            unread: true,
          },
        ] as any}
        disableStream
        now={now}
      />,
    )
    assert.ok(html.includes('data-testid="channel-unread-mentions"'), "채널 사이드바에 @N 멘션 배지가 있어야 한다")
    assert.ok(html.includes("@2"), "채널 사이드바에 @2 멘션 수가 표시되어야 한다")
    assert.ok(html.includes('data-testid="mentions-inbox-btn"'), "헤더에 @ 멘션 버튼이 있어야 한다")
    assert.ok(html.includes('data-testid="mentions-inbox-panel"'), "멘션함 패널이 렌더링되어야 한다")
    assert.ok(html.includes("@demo2 확인 부탁해"), "멘션함 패널에 멘션 본문이 표시되어야 한다")
  })

  it("PR-8: MessageItem shows edit/delete for own message, hides for other member, renders (수정됨) and 삭제된 메시지입니다", () => {
    const now = new Date("2026-12-01T08:00:00Z")
    const ownMsg = normalizeMessage({
      id: "m-own",
      channel_id: "자유",
      author_id: "alice",
      author_kind: "human",
      body: "내 메시지",
      created_at: "2026-12-01T07:00:00Z",
      edited_at: "2026-12-01T07:05:00Z",
    })
    const ownHtml = renderToStaticMarkup(
      <MessageItem
        message={ownMsg}
        viewerId="alice"
        onEdit={() => undefined}
        onDelete={() => undefined}
        now={now}
      />,
    )
    assert.ok(ownHtml.includes('data-testid="msg-edit"'), "본인 메시지에 수정 버튼이 있어야 한다")
    assert.ok(ownHtml.includes('data-testid="msg-delete"'), "본인 메시지에 삭제 버튼이 있어야 한다")
    assert.ok(ownHtml.includes("(수정됨)"), "edited_at이 있으면 (수정됨) 배지가 표시되어야 한다")

    const otherMsg = normalizeMessage({
      id: "m-other",
      channel_id: "자유",
      author_id: "bob",
      author_kind: "human",
      body: "남의 메시지",
      created_at: "2026-12-01T07:00:00Z",
    })
    const otherHtml = renderToStaticMarkup(
      <MessageItem
        message={otherMsg}
        viewerId="alice"
        isChannelAdmin={false}
        onEdit={() => undefined}
        onDelete={() => undefined}
        now={now}
      />,
    )
    assert.ok(!otherHtml.includes('data-testid="msg-edit"'), "타인 메시지에 수정 버튼이 없어야 한다")
    assert.ok(!otherHtml.includes('data-testid="msg-delete"'), "일반 멤버에게 타인 메시지 삭제 버튼이 없어야 한다")

    const deletedMsg = normalizeMessage({
      id: "m-del",
      channel_id: "자유",
      author_id: "alice",
      author_kind: "human",
      body: "",
      created_at: "2026-12-01T07:00:00Z",
      deleted_at: "2026-12-01T07:10:00Z",
    } as any)
    const deletedHtml = renderToStaticMarkup(
      <MessageItem
        message={deletedMsg}
        viewerId="alice"
        onEdit={() => undefined}
        onDelete={() => undefined}
        now={now}
      />,
    )
    assert.ok(deletedHtml.includes("삭제된 메시지입니다"), "deleted_at이 있으면 삭제된 메시지입니다가 표시되어야 한다")
    assert.ok(!deletedHtml.includes('data-testid="msg-edit"'), "삭제된 메시지에는 수정 버튼이 없어야 한다")
  })

  it("PR-9: MessageItem renders pin/unpin buttons and handles deleteError safely; MessengerView renders pinned-messages-bar", async () => {
    const mod = (await import("./MessageItem")) as any
    const msg = normalizeMessage({
      id: "m-pin-1",
      channel_id: "자유",
      author_id: "alice",
      author_kind: "human",
      body: "고정할 공지입니다",
      created_at: "2026-12-01T07:00:00Z",
    })

    // Pin button when not pinned
    const unpinnedHtml = renderToStaticMarkup(
      <MessageItem
        message={msg}
        viewerId="alice"
        canPin={true}
        isPinned={false}
        onPin={() => undefined}
        onUnpin={() => undefined}
        now={now}
      />,
    )
    assert.ok(unpinnedHtml.includes('data-testid="msg-pin"'), "고정 버튼이 렌더링되어야 한다")
    assert.ok(unpinnedHtml.includes("고정"), "고정 라벨이 있어야 한다")

    // Unpin button when pinned
    const pinnedHtml = renderToStaticMarkup(
      <MessageItem
        message={msg}
        viewerId="alice"
        canPin={true}
        isPinned={true}
        onPin={() => undefined}
        onUnpin={() => undefined}
        now={now}
      />,
    )
    assert.ok(pinnedHtml.includes('data-testid="msg-unpin"'), "고정 해제 버튼이 렌더링되어야 한다")
    assert.ok(pinnedHtml.includes("고정 해제"), "고정 해제 라벨이 있어야 한다")

    // deleteError handling: runMessageDelete catches rejection without unhandled rejection
    assert.equal(typeof mod.runMessageDelete, "function", "runMessageDelete 헬퍼가 export되어야 한다")
    let capturedError: string | null = null
    const ok = await mod.runMessageDelete(
      async () => {
        throw new Error("HTTP 500")
      },
      msg,
      (err: string | null) => {
        capturedError = err
      },
    )
    assert.equal(ok, false)
    assert.ok(capturedError, "삭제 실패 시 deleteError 메시지가 설정되어야 한다")

    const errHtml = renderToStaticMarkup(
      <MessageItem
        message={msg}
        viewerId="alice"
        initialDeleteError="삭제하지 못했습니다."
        now={now}
      />,
    )
    assert.ok(errHtml.includes('data-testid="msg-delete-error"'), "deleteError UI 배너가 렌더링되어야 한다")

    // MessengerView renders pinned-messages-bar
    const state: MessengerState = {
      channels: [{ id: "자유", name: "자유", kind: "channel", unread: 0, my_role: "admin" }],
      messages: { 자유: [msg] },
      alerts: [],
    }
    const viewHtml = renderToStaticMarkup(
      <MessengerView
        initialChannelId="자유"
        viewerId="alice"
        initialState={state}
        initialPins={[
          {
            message_id: "m-pin-1",
            channel_id: "자유",
            pinned_by: "alice",
            pinned_at: "2026-12-01T07:05:00Z",
            author: "alice",
            body: "고정할 공지입니다",
            created_at: "2026-12-01T07:00:00Z",
          },
        ]}
        disableStream
        now={now}
      />,
    )
    assert.ok(viewHtml.includes('data-testid="pinned-messages-bar"'), "고정 메시지 바가 렌더링되어야 한다")
    assert.ok(viewHtml.includes("고정된 메시지 본문이 표시되어야 한다") || viewHtml.includes("고정할 공지입니다"), "고정된 메시지 본문이 표시되어야 한다")
  })

  it("PR-10: MessageItem handles pinError safely via runMessagePin and renders msg-pin-error banner", async () => {
    const mod = (await import("./MessageItem")) as any
    const msg = normalizeMessage({
      id: "m-pin-err-1",
      channel_id: "자유",
      author_id: "alice",
      author_kind: "human",
      body: "고정 실패 테스트",
      created_at: "2026-12-01T07:00:00Z",
    })

    assert.equal(typeof mod.runMessagePin, "function", "runMessagePin 헬퍼가 export되어야 한다")
    let capturedError: string | null = null
    const ok = await mod.runMessagePin(
      async () => {
        throw new Error("HTTP 500")
      },
      msg,
      (err: string | null) => {
        capturedError = err
      },
    )
    assert.equal(ok, false)
    assert.ok(capturedError, "고정/해제 실패 시 pinError 메시지가 설정되어야 한다")

    const errHtml = renderToStaticMarkup(
      <MessageItem
        message={msg}
        viewerId="alice"
        initialPinError="고정 상태를 변경하지 못했습니다."
        now={now}
      />,
    )
    assert.ok(errHtml.includes('data-testid="msg-pin-error"'), "pinError UI 배너가 렌더링되어야 한다")
    assert.ok(errHtml.includes("고정 상태를 변경하지 못했습니다."), "pinError 문구가 표시되어야 한다")
  })

  it("scroll-fix: globals.css defines --dashboard-nav-height, MessengerView uses fallback + overflow-hidden, and jump-to-bottom-btn toggles with atBottom", () => {
    const here = path.dirname(fileURLToPath(import.meta.url))
    const globalsCss = fs.readFileSync(path.resolve(here, "../globals.css"), "utf8")
    assert.match(globalsCss, /:root\s*\{[\s\S]*--dashboard-nav-height\s*:\s*3\.5rem\s*;/, "globals.css :root must define --dashboard-nav-height: 3.5rem;")

    const defaultHtml = render(<MessengerView initialState={state()} initialChannelId="work" disableStream now={now} />)
    const rootTag = defaultHtml.match(/<div[^>]*data-testid="messenger"[^>]*>/)?.[0] ?? ""
    assert.ok(rootTag.includes("h-dvh"), `Expected h-dvh on messenger root, got: ${rootTag}`)
    assert.ok(rootTag.includes("overflow-hidden"), `Expected overflow-hidden on messenger root, got: ${rootTag}`)
    assert.ok(!defaultHtml.includes('data-testid="jump-to-bottom-btn"'), "jump-to-bottom-btn must be hidden when atBottom is true")

    const scrolledUpHtml = render(
      <MessengerView initialState={state()} initialChannelId="work" initialAtBottom={false as any} disableStream now={now} />,
    )
    assert.ok(scrolledUpHtml.includes('data-testid="jump-to-bottom-btn"'), "jump-to-bottom-btn must render when atBottom is false")
    assert.ok(scrolledUpHtml.includes("맨 아래로"), "jump-to-bottom-btn must show 맨 아래로 label")
  })

  it("inline-reply vs explicit-thread: MessageItem renders msg-reply, msg-thread, and msg-reply-ref; Composer renders reply-target-bar", () => {
    const parent = m("p1", { author_id: "owner", author_name: "대표", body: "원본 메시지입니다" })
    const inlineReply = m("r1", { author_id: "coder", author_kind: "agent", body: "인라인 답글입니다", reply_to_id: "p1", thread_root_id: null })

    const itemHtml = render(
      <MessageItem
        message={inlineReply}
        replyParent={parent as any}
        onReply={() => {}}
        onOpenThread={() => {}}
        now={now}
      />,
    )
    assert.ok(itemHtml.includes('data-testid="msg-reply"'), "MessageItem must render msg-reply button")
    assert.ok(itemHtml.includes('data-testid="msg-thread"'), "MessageItem must render msg-thread button")
    assert.ok(itemHtml.includes('data-testid="msg-reply-ref"'), "MessageItem must render msg-reply-ref bar for inline reply")
    assert.ok(itemHtml.includes("원본 메시지입니다"), "msg-reply-ref must include parent body preview")

    const composerHtml = render(
      <Composer
        placeholder="글 쓰기"
        replyTo={parent}
        onCancelReply={() => {}}
        onSend={async () => {}}
      />,
    )
    assert.ok(composerHtml.includes('data-testid="reply-target-bar"'), "Composer must render reply-target-bar when replyTo is set")
    assert.ok(composerHtml.includes('data-testid="reply-target-cancel"'), "Composer must render reply-target-cancel button")
  })

  it("Composer renders thumbnail preview for image attachments and MessageBody highlights Hangul/Unicode mentions without matching emails", async () => {
    const { createComposerDraft } = await import("./Composer")
    const draft = {
      ...createComposerDraft(""),
      files: [
        { id: "att-img-1", name: "pasted-image-1.png", mime: "image/png", size: 128 },
        { id: "att-pdf-1", name: "spec.pdf", mime: "application/pdf", size: 1024 },
      ],
    }
    const composerHtml = render(
      <Composer
        placeholder="글 쓰기"
        draftControl={{ draft, update: () => {} }}
        onSend={async () => {}}
        onUpload={async () => ({ id: "a", name: "a.png" })}
      />,
    )
    assert.ok(composerHtml.includes('data-testid="composer-attachment-thumb"'), "Image attachment should render composer-attachment-thumb")
    assert.ok(composerHtml.includes("/api/portal/messenger/attachments/att-img-1"), "Thumbnail src should point to attachment endpoint")
    assert.equal((composerHtml.match(/data-testid="composer-attachment-thumb"/g) ?? []).length, 1, "Non-image attachment must not render thumbnail")

    const bodyHtml = render(
      <MessageBody body={"안녕 @지나 @민호 @전체 @everyone @luke 확인 부탁! 메일 a@b.com 과 `@코드멘션`은 제외"} />,
    )
    const highlighted = [...bodyHtml.matchAll(/data-testid="msg-mention"[^>]*>([^<]+)</g)].map((x) => x[1])
    assert.deepEqual(highlighted, ["@지나", "@민호", "@전체", "@everyone", "@luke"])
  })

  it("MessageItem renders circular msg-avatar (image, emoji, fallback) and AvatarSettingsPanel renders self & agent sections in ko/en", async () => {
    const imgAvatarHtml = render(
      <MessageItem
        message={m("av-1")}
        now={now}
        avatar={{ actor_id: "owner", actor_kind: "human", image_url: "/api/portal/messenger/avatars/human/owner/image?v=1", emoji: null, updated_at: 1 }}
      />,
    )
    assert.ok(imgAvatarHtml.includes('data-testid="msg-avatar"'), "MessageItem must render data-testid=msg-avatar")
    assert.ok(imgAvatarHtml.includes("/api/portal/messenger/avatars/human/owner/image?v=1"), "Custom image avatar must render <img>")

    const emojiAvatarHtml = render(
      <MessageItem
        message={m("av-2", { author_id: "coder", author_kind: "agent" })}
        now={now}
        avatar={{ actor_id: "coder", actor_kind: "agent", image_url: null, emoji: "🤖", updated_at: 2 }}
      />,
    )
    assert.ok(emojiAvatarHtml.includes('data-testid="msg-avatar"') && emojiAvatarHtml.includes("🤖"))

    const { AvatarSettingsPanel } = await import("./AvatarSettingsPanel")
    const panelHtml = render(
      <AvatarSettingsPanel
        me={{ id: "owner", kind: "human" }}
        roles={[{ id: "coder", label: "코더" }, { id: "planner", label: "플래너" }]}
        avatars={{}}
        onUploadSelf={async () => {}}
        onEmojiSelf={async () => {}}
        onResetSelf={async () => {}}
        onUploadAgent={async () => {}}
        onEmojiAgent={async () => {}}
        onResetAgent={async () => {}}
        onClose={() => {}}
      />,
    )
    for (const id of [
      "avatar-settings-panel",
      "avatar-self-section",
      "avatar-self-upload",
      "avatar-self-reset",
      "avatar-agents-section",
      "avatar-agent-row-coder",
      "avatar-agent-upload-coder",
    ]) {
      assert.ok(panelHtml.includes(`data-testid="${id}"`), `Missing ${id}`)
    }
    const { I18nProvider } = await import("../i18n/provider.tsx")
    const enPanelHtml = render(
      <I18nProvider initialLocale="en">
        <AvatarSettingsPanel
          me={{ id: "owner", kind: "human" }}
          roles={[{ id: "coder", label: "Coder" }]}
          avatars={{}}
          onUploadSelf={async () => {}}
          onEmojiSelf={async () => {}}
          onResetSelf={async () => {}}
          onUploadAgent={async () => {}}
          onEmojiAgent={async () => {}}
          onResetAgent={async () => {}}
          onClose={() => {}}
        />
      </I18nProvider>,
    )
    assert.ok(enPanelHtml.includes("Icon settings") && enPanelHtml.includes("My icon") && enPanelHtml.includes("Agent icons"))
  })

  it("MessageBody renders /docs?source=...&path=... as msg-doc-link and DocPreview renders selection quote bar in ko/en", async () => {
    const bareBody = "문서 확인: /docs?source=adk&path=common/messenger-quickstart.md"
    assert.ok(
      linkifyDocPaths(bareBody).includes("[/docs?source=adk&path=common/messenger-quickstart.md]"),
      "linkifyDocPaths must linkify bare /docs?source=...&path=... paths",
    )

    const bodyHtml = render(
      <MessageBody
        body="참고: https://ax.nextain.io/docs?source=adk&path=common/messenger-quickstart.md"
        onOpenDoc={() => {}}
      />,
    )
    assert.ok(bodyHtml.includes('data-testid="msg-doc-link"'), "MessageBody must render /docs?... as msg-doc-link")
    assert.ok(
      bodyHtml.includes('data-doc-key="/docs?source=adk&amp;path=common%2Fmessenger-quickstart.md"'),
      `unexpected doc key in bodyHtml: ${bodyHtml}`,
    )

    const docProps = {
      docKey: "/docs?source=adk&path=common%2Fmessenger-quickstart.md",
      onClose: () => {},
      onQuoteToChat: () => {},
      initialSelectedQuote: "SQLite DB와 기본 채널을 만듭니다.",
      initial: { kind: "ready" as const, source: "adk", path: "common/messenger-quickstart.md", content: "# 빠른 시작\n\nSQLite DB와 기본 채널을 만듭니다." },
    }
    const koHtml = render(<DocPreview {...(docProps as React.ComponentProps<typeof DocPreview>)} />)
    assert.ok(koHtml.includes('data-testid="doc-selection-quote-bar"'), "DocPreview must render doc-selection-quote-bar")
    assert.ok(koHtml.includes('data-testid="doc-quote-to-chat-btn"'), "DocPreview must render doc-quote-to-chat-btn")
    assert.ok(koHtml.includes("대화창에 인용"), "Korean quote button label missing")

    const { I18nProvider } = await import("../i18n/provider.tsx")
    const enHtml = render(
      <I18nProvider initialLocale="en">
        <DocPreview {...(docProps as React.ComponentProps<typeof DocPreview>)} />
      </I18nProvider>,
    )
    assert.ok(enHtml.includes("Quote to chat"), "English quote button label missing")
  })

  it("renders chat-header-owner when owner is set, omits when unset, and renders ChannelSettingsPanel owner selector in ko and en", async () => {
    const ownedChannel = {
      id: "ops-owned",
      name: "운영",
      kind: "channel" as const,
      visibility: "public" as const,
      owner_agent_id: "jina",
      unread: 0,
    }
    const mentionOnlyChannel = {
      id: "general-free",
      name: "자유",
      kind: "channel" as const,
      visibility: "public" as const,
      owner_agent_id: null,
      unread: 0,
    }
    const roles = [
      { id: "jina", label: "지나" },
      { id: "minho", label: "민호" },
    ]
    const viewOwnedKo = render(
      <MessengerView
        initialChannelId="ops-owned"
        initialState={{
          channels: [ownedChannel, mentionOnlyChannel],
          messages: {},
          alerts: [],
          roles,
        }}
        viewerId="owner"
      />,
    )
    assert.ok(viewOwnedKo.includes('data-testid="chat-header-owner"'), "chat-header-owner missing")
    assert.ok(viewOwnedKo.includes("담당: 지나"), "Expected Korean owner badge label '담당: 지나'")

    const viewMentionOnlyKo = render(
      <MessengerView
        initialChannelId="general-free"
        initialState={{
          channels: [ownedChannel, mentionOnlyChannel],
          messages: {},
          alerts: [],
          roles,
        }}
        viewerId="owner"
      />,
    )
    assert.ok(!viewMentionOnlyKo.includes('data-testid="chat-header-owner"'), "chat-header-owner must be omitted when owner is unset")

    const panelKo = render(
      <ChannelSettingsPanel
        channel={ownedChannel}
        members={[]}
        isAdmin={false}
        roles={roles}
        onClose={() => {}}
        onUpdateChannel={async () => {}}
        onAddMember={async () => {}}
        onRemoveMember={async () => {}}
      />,
    )
    assert.ok(panelKo.includes('data-testid="channel-owner-select"'), "channel-owner-select missing")
    assert.ok(panelKo.includes('data-testid="channel-owner-save"'), "channel-owner-save missing")
    assert.ok(panelKo.includes("담당 에이전트"), "Korean owner section label missing")

    const { I18nProvider } = await import("../i18n/provider.tsx")
    const panelEn = render(
      <I18nProvider initialLocale="en">
        <ChannelSettingsPanel
          channel={ownedChannel}
          members={[]}
          isAdmin={false}
          roles={roles}
          onClose={() => {}}
          onUpdateChannel={async () => {}}
          onAddMember={async () => {}}
          onRemoveMember={async () => {}}
        />
      </I18nProvider>,
    )
    assert.ok(panelEn.includes("Owner agent"), "English owner section label missing")
  })

  it("renders groups-settings-btn, GroupsPanel (ko + en), and Composer @group badge", async () => {
    const mod = (await import("./MessengerView.tsx")) as any
    const { Composer } = await import("./Composer.tsx")
    const { I18nProvider } = await import("../i18n/provider.tsx")
    assert.equal(typeof mod.GroupsPanel, "function", "GroupsPanel must be exported")
    const GroupsPanel = mod.GroupsPanel

    const groups = [
      {
        id: "g1",
        handle: "devteam",
        name: "개발팀",
        members: [{ member_id: "jina", member_kind: "agent" }],
        created_at: 1700000000000,
      },
    ]
    const roles = [
      { id: "minho", label: "민호" },
      { id: "jina", label: "지나" },
    ]

    const panelKo = render(
      <GroupsPanel
        groups={groups}
        roles={roles}
        onClose={() => {}}
        onCreateGroup={async () => {}}
        onDeleteGroup={async () => {}}
        onAddMember={async () => {}}
        onRemoveMember={async () => {}}
      />,
    )
    assert.ok(panelKo.includes('data-testid="groups-panel"'), "groups-panel missing")
    assert.ok(panelKo.includes('data-testid="group-create-form"'), "group-create-form missing")
    assert.ok(panelKo.includes("@devteam"), "group handle missing")
    assert.ok(panelKo.includes("개발팀"), "group name missing")

    const panelEn = render(
      <I18nProvider initialLocale="en">
        <GroupsPanel
          groups={groups}
          roles={roles}
          onClose={() => {}}
          onCreateGroup={async () => {}}
          onDeleteGroup={async () => {}}
          onAddMember={async () => {}}
          onRemoveMember={async () => {}}
        />
      </I18nProvider>,
    )
    assert.ok(panelEn.includes("Groups"), "English Groups title missing")

    const composerKo = render(
      <Composer
        placeholder="write"
        initialText="@dev"
        mentionPeople={[{ id: "devteam", label: "개발팀", kind: "group", insertText: "devteam" }]}
        onSend={async () => {}}
      />,
    )
    assert.ok(composerKo.includes("그룹"), "Korean group badge missing in Composer autocomplete")

    const composerEn = render(
      <I18nProvider initialLocale="en">
        <Composer
          placeholder="write"
          initialText="@dev"
          mentionPeople={[{ id: "devteam", label: "개발팀", kind: "group", insertText: "devteam" }]}
          onSend={async () => {}}
        />
      </I18nProvider>,
    )
    assert.ok(composerEn.includes("Group"), "English Group badge missing in Composer autocomplete")
  })

  it("AlertBanner renders dismiss-all button in ko and en and supports server-persisted dismiss", async () => {
    const { I18nProvider } = await import("../i18n/provider.tsx")
    const alerts = [
      { message_id: "m1", channel_id: "c1", target_id: "jina", stage: "alert30", body: "@jina 확인" },
    ]
    const htmlKo = render(
      <AlertBanner
        alerts={alerts}
        channels={[{ id: "c1", name: "나이아-adk", kind: "channel", visibility: "public", unread: 0 }]}
        onOpen={() => {}}
        onDismiss={() => {}}
        onDismissAll={() => {}}
      />,
    )
    assert.ok(htmlKo.includes('data-testid="alert-dismiss-all"'), "alert-dismiss-all button missing")
    assert.ok(htmlKo.includes("모두 닫기"), "Korean dismiss-all label missing")

    const htmlEn = render(
      <I18nProvider initialLocale="en">
        <AlertBanner
          alerts={alerts}
          channels={[{ id: "c1", name: "naia-adk", kind: "channel", visibility: "public", unread: 0 }]}
          onOpen={() => {}}
          onDismiss={() => {}}
          onDismissAll={() => {}}
        />
      </I18nProvider>,
    )
    assert.ok(htmlEn.includes("Dismiss all"), "English dismiss-all label missing")
  })

  it("Sidebar header keeps title and action buttons single-line (whitespace-nowrap)", () => {
    const html = render(
      <MessengerView
        disableStream
        initialChannelId="c1"
        initialState={{
          channels: [{ id: "c1", name: "자유", kind: "channel", visibility: "public", unread: 0 }],
          messages: { c1: [] },
          alerts: [],
        }}
      />,
    )
    assert.ok(html.includes('data-testid="messenger-sidebar-brand-icon"'), "sidebar brand icon testid missing")
    assert.ok(html.includes('whitespace-nowrap'), "whitespace-nowrap missing on sidebar header")
    assert.ok(html.includes('data-testid="messenger-sidebar-actions"'), "sidebar actions container missing")
  })

  it("MessageItem renders clickable image button for lightbox preview instead of direct download link", () => {
    const msg = {
      id: "m-img-1",
      channel_id: "c1",
      author_id: "owner",
      author_kind: "human" as const,
      author_name: "Owner",
      body: "스크린샷입니다",
      created_at: new Date().toISOString(),
      attachments: [
        { id: "att-1", name: "shot.png", mime: "image/png", size: 1234, url: "/api/portal/messenger/attachments/att-1" },
      ],
      reactions: [],
      reply_to_id: null,
      thread_root_id: null,
      approval: null,
    }
    const html = render(
      <MessageItem
        message={msg}
        onReact={() => {}}
        onReply={() => {}}
      />,
    )
    assert.ok(html.includes('data-testid="msg-image-preview-btn"'), "image preview trigger button missing")
  })

  it("globals.css defines --color-amber-100 and --color-amber-200 under html[data-theme=\"light\"]", async () => {
    const css = readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../globals.css"), "utf8")
    const lightBlock = css.slice(css.indexOf('html[data-theme="light"]'))
    assert.ok(lightBlock.includes("--color-amber-100:"), "--color-amber-100 missing in light theme")
    assert.ok(lightBlock.includes("--color-amber-200:"), "--color-amber-200 missing in light theme")
  })

  it("globals.css defines light-theme WCAG AA contrast tokens for emerald, green, rose, red, blue, and purple", async () => {
    const css = readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../globals.css"), "utf8")
    const lightBlock = css.slice(css.indexOf('html[data-theme="light"]'))
    for (const token of [
      "--color-emerald-100:",
      "--color-emerald-200:",
      "--color-green-100:",
      "--color-green-200:",
      "--color-rose-100:",
      "--color-rose-200:",
      "--color-red-100:",
      "--color-red-200:",
      "--color-blue-100:",
      "--color-purple-100:",
      "--color-purple-200:",
    ]) {
      assert.ok(lightBlock.includes(token), `${token} missing in html[data-theme="light"]`)
    }
  })

  it("MessengerView header renders single workspace-drawer-toggle button in ko and en (no duplicate tabs)", async () => {
    const { I18nProvider } = await import("../i18n/provider.tsx")
    const htmlKo = render(
      <MessengerView
        disableStream
        initialChannelId="c1"
        initialState={{
          channels: [{ id: "c1", name: "자유", kind: "channel", unread: 0 }],
          messages: { c1: [] },
          alerts: [],
        }}
      />,
    )
    assert.ok(htmlKo.includes('data-testid="workspace-drawer-toggle"'), "workspace-drawer-toggle missing in MessengerView header")
    assert.ok(htmlKo.includes("워크스페이스"), "Korean workspace toggle label missing")
    assert.ok(!htmlKo.includes('data-testid="workspace-tab-docs"'), "workspace-tab-docs must not be duplicated in MessengerView header")

    const htmlEn = render(
      <I18nProvider initialLocale="en">
        <MessengerView
          disableStream
          initialChannelId="c1"
          initialState={{
            channels: [{ id: "c1", name: "general", kind: "channel", unread: 0 }],
            messages: { c1: [] },
            alerts: [],
          }}
        />
      </I18nProvider>,
    )
    assert.ok(htmlEn.includes('data-testid="workspace-drawer-toggle"'), "workspace-drawer-toggle missing in MessengerView header (en)")
    assert.ok(htmlEn.includes("Workspace"), "English workspace toggle label missing")
  })

  it("WorkspaceDrawer renders all 4 tabs with cite buttons and ko/en i18n", async () => {
    const { WorkspaceDrawer, formatWorkspaceCite } = await import("./WorkspaceDrawer.tsx")
    const { I18nProvider } = await import("../i18n/provider.tsx")

    const docsHtml = render(
      <WorkspaceDrawer
        tab="docs"
        onTabChange={() => {}}
        onClose={() => {}}
        onCiteToChat={() => {}}
        initialData={{
          docs: {
            sources: [{ name: "common", label: "공통" }],
            source: "common",
            path: "",
            folders: ["guides"],
            files: [{ name: "README.md", path: "README.md" }],
          },
        }}
      />,
    )
    assert.ok(docsHtml.includes('data-testid="workspace-drawer"'), "workspace-drawer testid missing")
    assert.ok(docsHtml.includes("README.md"), "doc file item missing")
    assert.ok(docsHtml.includes('data-testid="workspace-cite-btn"'), "workspace-cite-btn missing in docs tab")
    assert.ok(docsHtml.includes("전체 화면 열기"), "Korean Open full page link missing")

    const schedHtml = render(
      <WorkspaceDrawer
        tab="schedule"
        onTabChange={() => {}}
        onClose={() => {}}
        onCiteToChat={() => {}}
        initialScheduleLayers={{ personal: true, milestone: true, agent: true, group: true }}
        initialData={{
          schedule: [{ id: "s1", title: "주간 회의", startDate: "2026-12-05", endDate: "2026-12-05" }],
        }}
      />,
    )
    assert.ok(schedHtml.includes("주간 회의"), "schedule item title missing")
    assert.ok(schedHtml.includes('data-testid="workspace-cite-btn"'), "cite button missing in schedule tab")

    const decHtml = render(
      <WorkspaceDrawer
        tab="decisions"
        onTabChange={() => {}}
        onClose={() => {}}
        onCiteToChat={() => {}}
        initialData={{
          decisions: [{ id: "d1", title: "배포 승인", status: "pending", kind: "approval" }],
        }}
      />,
    )
    assert.ok(decHtml.includes("배포 승인"), "decision item title missing")
    assert.ok(decHtml.includes('data-testid="workspace-cite-btn"'), "cite button missing in decisions tab")

    const workHtmlEn = render(
      <I18nProvider initialLocale="en">
        <WorkspaceDrawer
          tab="work"
          onTabChange={() => {}}
          onClose={() => {}}
          onCiteToChat={() => {}}
          initialData={{
            work: [{ id: "w1", title: "Fix contrast", role: "jina", status: "open" }],
          }}
        />
      </I18nProvider>,
    )
    assert.ok(workHtmlEn.includes("Fix contrast"), "work card title missing")
    assert.ok(workHtmlEn.includes("Open full page"), "English Open full page link missing")
    assert.ok(workHtmlEn.includes("Cite"), "English Cite label missing")

    const cited = formatWorkspaceCite("schedule", { title: "주간 회의", meta: "2026-12-05" }, "ko")
    assert.ok(cited.includes("주간 회의") && cited.includes("2026-12-05"), "formatWorkspaceCite output invalid")
  })

  it("WorkspaceDrawer parsers handle live /api/portal, /api/portal/folder entries, and /api/portal/ledger items", async () => {
    const mod = await import("./WorkspaceDrawer.tsx")
    assert.equal(typeof mod.parsePortalSourcesResponse, "function", "parsePortalSourcesResponse export missing")
    assert.equal(typeof mod.parsePortalFolderResponse, "function", "parsePortalFolderResponse export missing")
    assert.equal(typeof mod.parsePortalLedgerResponse, "function", "parsePortalLedgerResponse export missing")

    const sourcesParsed = mod.parsePortalSourcesResponse({
      sources: [{ id: "adk", title: "ADK 문서" }],
    })
    assert.deepEqual(sourcesParsed, [{ name: "adk", label: "ADK 문서" }])

    const folderParsed = mod.parsePortalFolderResponse(
      {
        entries: [
          { name: "guides", path: "guides", type: "directory" },
          { name: "messenger-quickstart.md", path: "messenger-quickstart.md", type: "file" },
        ],
        total: 2,
        truncated: false,
      } as any,
      "",
    )
    assert.deepEqual(folderParsed.folders, ["guides"])
    assert.deepEqual(folderParsed.files, [{ name: "messenger-quickstart.md", path: "messenger-quickstart.md" }])

    const ledgerParsed = mod.parsePortalLedgerResponse({
      configured: true,
      available: true,
      items: [
        { id: "w1", title: "Open task", role: "jina", status: "in_progress" },
        { id: "w2", title: "Done task", role: "minho", status: "done" },
      ],
    } as any)
    assert.equal(ledgerParsed.length, 1)
    assert.equal(ledgerParsed[0].id, "w1")
    assert.equal(ledgerParsed[0].title, "Open task")
  })

  it("Composer renders voice-record-btn on BOTH desktop and mobile (no sm:hidden) with safe-area bottom padding", () => {
    const html = renderToStaticMarkup(
      <Composer
        placeholder="메시지 입력"
        onSend={async () => {}}
        onUpload={async () => ({ id: "a1", name: "voice.webm", mime: "audio/webm", size: 100 })}
      />,
    )
    assert.match(html, /data-testid="voice-record-btn"/)
    const btnMatch = html.match(/<button[^>]*data-testid="voice-record-btn"[^>]*>/)
    assert.ok(btnMatch, "voice-record-btn button tag must exist")
    assert.doesNotMatch(btnMatch[0], /\bsm:hidden\b/, "voice-record-btn must NOT have sm:hidden so it works on both desktop and mobile")
    assert.match(html, /pb-\[max\(0\.5rem,env\(safe-area-inset-bottom\)\)\]/, "Composer must include safe-area-inset-bottom padding")
  })

  it("MessageItem renders inline audio player for audio/* attachments", () => {
    const msg: Message = {
      id: "m-voice-1",
      channel_id: "c1",
      author_id: "ceo",
      author_kind: "human",
      body: "",
      reply_to_id: null,
      thread_root_id: null,
      created_at: "2026-12-04T00:00:00.000Z",
      reactions: [],
      attachments: [
        { id: "att-v1", name: "voice-1700000000.webm", mime: "audio/webm", size: 4096 },
      ],
      approval: null,
    }
    const html = renderToStaticMarkup(<MessageItem message={msg} />)
    assert.match(html, /<audio[^>]*data-testid="msg-audio-player"[^>]*>/)
    assert.match(html, /controls/)
    assert.match(html, /preload="metadata"/)
  })

  it("DocPreview uses canonical ../docs/DocMarkdown and renders fenced mermaid blocks without crashing", () => {
    const src = readFileSync(new URL("./DocPreview.tsx", import.meta.url), "utf8")
    assert.match(src, /from\s+["']\.\.\/docs\/DocMarkdown["']/, "DocPreview must import canonical DocMarkdown from ../docs/DocMarkdown")
    const html = renderToStaticMarkup(
      <DocPreview
        docKey="/d/common/diagram.md"
        onClose={() => {}}
        initial={{
          kind: "ready",
          source: "adk",
          path: "common/diagram.md",
          content: "# Diagram\n\n```mermaid\ngraph TD\n  A --> B\n```\n",
        }}
      />,
    )
    assert.match(html, /data-testid="doc-preview"/)
    assert.match(html, /Diagram/)
  })

  it("DocPreview memoizes DocMarkdown on [state, tab] so selectedQuote updates do not remount selection DOM", () => {
    const src = readFileSync(new URL("./DocPreview.tsx", import.meta.url), "utf8")
    assert.match(
      src,
      /const\s+renderedDoc\s*=\s*useMemo\(\s*\(\)\s*=>[\s\S]*?<DocMarkdown\b[\s\S]*?\[state,\s*tab\]/,
      "DocPreview must memoize <DocMarkdown> with useMemo(..., [state, tab]) to preserve text selection when selectedQuote changes",
    )
    assert.match(src, /\{renderedDoc\}/, "DocPreview must render memoized renderedDoc")
    const html = renderToStaticMarkup(
      <DocPreview
        docKey="/d/common/guide.md"
        onClose={() => {}}
        onQuoteToChat={() => {}}
        initialSelectedQuote="Important section"
        initial={{
          kind: "ready",
          source: "adk",
          path: "common/guide.md",
          content: "# Important section\n\nBody text here.\n",
        }}
      />,
    )
    assert.match(html, /data-testid="doc-selection-quote-bar"/)
    assert.match(html, /data-testid="doc-quote-to-chat-btn"/)
    assert.match(html, /Important section/)
    assert.match(html, /Body text here\./)
  })

  it("ChannelList renders active threads indented beneath their parent channel with ko/en i18n strings", () => {
    const channels: Channel[] = [
      { id: "자유", name: "자유", kind: "channel", visibility: "public", unread: 0 },
      { id: "dm:1", name: "jina", kind: "dm", visibility: "private", unread: 0 },
    ]
    const threads = [
      {
        id: "t-1",
        channel_id: "자유",
        title: "테스트 스레드",
        body: "첫 메시지",
        author_id: "alice",
        reply_count: 3,
        last_activity_at: 1700000000000,
      },
    ]
    const html = renderToStaticMarkup(
      <ChannelList
        channels={channels}
        activeId="자유"
        onSelect={() => {}}
        threads={threads as any}
        activeThreadId="t-1"
        onSelectThread={() => {}}
      />,
    )
    assert.match(html, /data-testid="sidebar-thread-item-t-1"/)
    assert.match(html, /테스트 스레드/)
    assert.match(html, /↳/)
    assert.equal(getDict("ko")["msg.newThread" as keyof ReturnType<typeof getDict>], "+ 스레드")
    assert.equal(getDict("en")["msg.newThread" as keyof ReturnType<typeof getDict>], "+ Thread")
  })

  it("MessengerView renders messenger-notify-btn with ko and en notification labels", () => {
    const html = renderToStaticMarkup(
      <MessengerView
        disableStream
        initialState={{
          channels: [{ id: "자유", name: "자유", kind: "channel", visibility: "public", unread: 0 }],
          messages: { 자유: [] },
          alerts: [],
        }}
        initialChannelId="자유"
      />,
    )
    assert.match(html, /data-testid="messenger-notify-btn"/)
    assert.equal(getDict("ko")["msg.notifyEnable" as keyof ReturnType<typeof getDict>], "알림 켜기")
    assert.equal(getDict("ko")["msg.notifyEnabled" as keyof ReturnType<typeof getDict>], "알림 켜짐")
    assert.equal(getDict("ko")["msg.notifyBlocked" as keyof ReturnType<typeof getDict>], "알림 차단됨")
    assert.equal(getDict("en")["msg.notifyEnable" as keyof ReturnType<typeof getDict>], "Enable alerts")
    assert.equal(getDict("en")["msg.notifyEnabled" as keyof ReturnType<typeof getDict>], "Alerts on")
    assert.equal(getDict("en")["msg.notifyBlocked" as keyof ReturnType<typeof getDict>], "Alerts blocked")
  })

  it("renders GroupsPageView (ko + en) with existing groups, rename input, member add/remove, delete, and back link", async () => {
    const { I18nProvider } = await import("../i18n/provider.tsx")
    const mod = (await import("./groups/GroupsPageView")) as {
      GroupsPageView?: React.ComponentType<any>
    }
    assert.equal(typeof mod.GroupsPageView, "function", "GroupsPageView must be exported")
    const GroupsPageView = mod.GroupsPageView!

    const sampleGroups = [
      {
        id: "grp-1",
        handle: "devteam",
        name: "개발팀",
        created_at: "2026-12-04T00:00:00Z",
        members: [
          { member_id: "jina", member_kind: "agent" as const },
          { member_id: "alex", member_kind: "human" as const },
        ],
      },
    ]
    const sampleRoles = [
      { id: "jina", label: "지나" },
      { id: "minho", label: "민호" },
    ]

    const htmlKo = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <GroupsPageView
          disableStream
          initialGroups={sampleGroups}
          initialRoles={sampleRoles}
        />
      </I18nProvider>,
    )
    assert.match(htmlKo, /data-testid="groups-page"/)
    assert.match(htmlKo, /data-testid="groups-team-guide"/)
    assert.match(htmlKo, /data-testid="groups-page-list"/)
    assert.match(htmlKo, /data-testid="group-create-form"/)
    assert.match(htmlKo, /data-testid="groups-back-to-messages"/)
    assert.match(htmlKo, /href="\/messages"/)
    assert.match(htmlKo, /대화로 돌아가기/)
    assert.match(htmlKo, /@devteam/)
    assert.match(htmlKo, /개발팀/)
    assert.match(htmlKo, /data-testid="group-rename-input-grp-1"/)
    assert.match(htmlKo, /data-testid="group-rename-submit-grp-1"/)
    assert.match(htmlKo, /data-testid="group-remove-member-devteam-jina"/)
    assert.match(htmlKo, /data-testid="group-quick-add-devteam-minho"/)
    assert.match(htmlKo, /data-testid="group-delete-devteam"/)

    const htmlEn = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <GroupsPageView
          disableStream
          initialGroups={sampleGroups}
          initialRoles={sampleRoles}
        />
      </I18nProvider>,
    )
    assert.match(htmlEn, /Back to Messages/)
    assert.match(htmlEn, /Manage Groups/)
    assert.match(htmlEn, /data-testid="groups-team-guide"/)

    // Sidebar groups-settings-btn links to /messages/groups
    const mvHtml = renderToStaticMarkup(
      <MessengerView
        disableStream
        initialState={{
          channels: [{ id: "자유", name: "자유", kind: "channel", visibility: "public", unread: 0 }],
          messages: { 자유: [] },
          alerts: [],
        }}
        initialChannelId="자유"
      />,
    )
    assert.match(mvHtml, /href="\/messages\/groups"[^>]*data-testid="groups-settings-btn"|data-testid="groups-settings-btn"[^>]*href="\/messages\/groups"/)
  })

  it("renders GroupsPageView docs-box, visibility, and master agent controls and status badges (ko + en)", async () => {
    const { I18nProvider } = await import("../i18n/provider.tsx")
    const { GroupsPageView } = await import("./groups/GroupsPageView")

    const sampleGroups = [
      {
        id: "grp-dev",
        handle: "dev",
        name: "개발",
        has_docs_box: true,
        visibility: "open" as const,
        master_agent_id: "minho",
        created_at: 1000,
        members: [{ member_id: "minho", member_kind: "agent" as const }],
      },
      {
        id: "grp-admin",
        handle: "admin",
        name: "행정",
        has_docs_box: true,
        visibility: "restricted" as const,
        master_agent_id: "jina",
        created_at: 2000,
        members: [{ member_id: "jina", member_kind: "agent" as const }],
      },
      {
        id: "grp-tf",
        handle: "tf",
        name: "임시TF",
        has_docs_box: false,
        visibility: "open" as const,
        master_agent_id: null,
        created_at: 3000,
        members: [],
      },
    ]
    const sampleRoles = [
      { id: "jina", label: "지나" },
      { id: "minho", label: "민호" },
    ]

    const htmlKo = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <GroupsPageView disableStream initialGroups={sampleGroups} initialRoles={sampleRoles} />
      </I18nProvider>,
    )
    // Create form controls
    assert.match(htmlKo, /data-testid="group-create-docs-box"/)
    assert.match(htmlKo, /data-testid="group-create-visibility"/)
    assert.match(htmlKo, /data-testid="group-create-master-agent"/)
    // Badges
    assert.match(htmlKo, /data-testid="group-docs-badge-dev"/)
    assert.match(htmlKo, /문서함 · 공개/)
    assert.match(htmlKo, /data-testid="group-docs-badge-admin"/)
    assert.match(htmlKo, /문서함 · 격리/)
    assert.doesNotMatch(htmlKo, /data-testid="group-docs-badge-tf"/)
    assert.match(htmlKo, /data-testid="group-master-badge-dev"/)
    assert.match(htmlKo, /마스터: @minho/)
    assert.match(htmlKo, /data-testid="group-master-badge-admin"/)
    assert.match(htmlKo, /마스터: @jina/)
    assert.doesNotMatch(htmlKo, /data-testid="group-master-badge-tf"/)
    // Per-card edit controls
    assert.match(htmlKo, /data-testid="group-edit-docs-box-grp-dev"/)
    assert.match(htmlKo, /data-testid="group-edit-visibility-grp-dev"/)
    assert.match(htmlKo, /data-testid="group-edit-master-agent-grp-dev"/)
    assert.match(htmlKo, /data-testid="group-save-settings-grp-dev"/)

    const htmlEn = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <GroupsPageView disableStream initialGroups={sampleGroups} initialRoles={sampleRoles} />
      </I18nProvider>,
    )
    assert.match(htmlEn, /Docs · Open/)
    assert.match(htmlEn, /Docs · Restricted/)
    assert.match(htmlEn, /Master: @minho/)
  })

  it("renders compact single-row sidebar icon buttons with localized aria-label and title (ko + en)", async () => {
    const { I18nProvider } = await import("../i18n/provider.tsx")
    const htmlKo = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <MessengerView
          disableStream
          initialState={{
            channels: [{ id: "자유", name: "자유", kind: "channel", visibility: "public", unread: 0 }],
            messages: { 자유: [] },
            alerts: [],
          }}
          initialChannelId="자유"
        />
      </I18nProvider>,
    )
    for (const [testid, label] of [
      ["new-channel-btn", "새 채널"],
      ["new-dm-btn", "새 DM"],
      ["groups-settings-btn", "그룹"],
      ["avatar-settings-btn", "아이콘 설정"],
      ["messenger-notify-btn", "알림 켜기"],
    ] as const) {
      const re = new RegExp(`data-testid="${testid}"[^>]*aria-label="${label}"|aria-label="${label}"[^>]*data-testid="${testid}"`)
      assert.match(htmlKo, re, `${testid} should have ko aria-label="${label}"`)
    }

    const htmlEn = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <MessengerView
          disableStream
          initialState={{
            channels: [{ id: "자유", name: "자유", kind: "channel", visibility: "public", unread: 0 }],
            messages: { 자유: [] },
            alerts: [],
          }}
          initialChannelId="자유"
        />
      </I18nProvider>,
    )
    for (const [testid, label] of [
      ["new-channel-btn", "New Channel"],
      ["new-dm-btn", "New DM"],
      ["groups-settings-btn", "Groups"],
      ["avatar-settings-btn", "Icon settings"],
      ["messenger-notify-btn", "Enable alerts"],
    ] as const) {
      const re = new RegExp(`data-testid="${testid}"[^>]*aria-label="${label}"|aria-label="${label}"[^>]*data-testid="${testid}"`)
      assert.match(htmlEn, re, `${testid} should have en aria-label="${label}"`)
    }
  })

  it("renders sidebar category headers/dividers, single workspace-drawer-toggle (no duplicate workspace-tab-docs), and mentions-inbox-btn in sidebar", async () => {
    const { I18nProvider } = await import("../i18n/provider.tsx")
    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <MessengerView
          disableStream
          initialState={{
            channels: [
              { id: "자유", name: "자유", kind: "channel", visibility: "public", unread: 0, category: null },
              { id: "dev", name: "개발", kind: "channel", visibility: "public", unread: 0, category: "프로젝트" },
            ],
            messages: { 자유: [] },
            alerts: [],
            roles: [{ id: "jina", label: "지나" }],
          }}
          initialChannelId="자유"
        />
      </I18nProvider>,
    )
    assert.match(html, /data-testid="channel-category-header-프로젝트"/)
    assert.match(html, /data-testid="workspace-drawer-toggle"/)
    assert.doesNotMatch(html, /data-testid="workspace-tab-docs"/, "workspace tabs must not be duplicated in channel header when drawer is closed")
    // mentions-inbox-btn should appear inside the sidebar (before messenger-main)
    const sidebarEnd = html.indexOf('data-testid="messenger-main"')
    const mentionsIdx = html.indexOf('data-testid="mentions-inbox-btn"')
    assert.ok(mentionsIdx > 0 && mentionsIdx < sidebarEnd, "mentions-inbox-btn should be in left sidebar")

    // ChannelList renders thread owner badge
    const clHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <ChannelList
          channels={[{ id: "자유", name: "자유", kind: "channel", visibility: "public", unread: 0 }]}
          activeId="자유"
          onSelect={() => {}}
          threads={[
            { id: "t1", channel_id: "자유", title: "스레드1", body: "본문", author_id: "owner", reply_count: 0, last_activity_at: 1000, owner_agent_id: "jina" },
          ]}
          roles={[{ id: "jina", label: "지나" }]}
        />
      </I18nProvider>,
    )
    assert.match(clHtml, /data-testid="sidebar-thread-item-t1"/)
    assert.doesNotMatch(clHtml, /data-testid="sidebar-thread-item-t1"[\s\S]*지나/)
  })

  it("renders actor profile popover (human/AI badge, managed channels, DM & Edit Icon buttons) and work-first emoji picker (ko + en)", async () => {
    const { I18nProvider } = await import("../i18n/provider.tsx")
    const { ReactionBar } = await import("./MessageItem.tsx")
    const agentMsg = {
      id: "m-agent",
      channel_id: "자유",
      author_id: "jina",
      author_kind: "agent" as const,
      body: "안녕하세요",
      created_at: new Date().toISOString(),
      reactions: [],
      attachments: [],
      reply_to_id: null,
      thread_root_id: null,
      approval: null,
    }
    const profileHtmlKo = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <MessageItem
          message={agentMsg}
          initialProfileOpen
          channels={[
            { id: "dev", name: "개발", kind: "channel", visibility: "public", unread: 0, owner_agent_id: "jina" },
          ]}
          roles={[{ id: "jina", label: "지나" }]}
        />
      </I18nProvider>,
    )
    assert.match(profileHtmlKo, /data-testid="actor-profile-popover"/)
    assert.match(profileHtmlKo, /AI 에이전트/)
    assert.match(profileHtmlKo, /담당 채널/)
    assert.match(profileHtmlKo, /#개발/)
    assert.match(profileHtmlKo, /data-testid="profile-dm-btn"[^>]*>1:1 대화</)
    assert.match(profileHtmlKo, /data-testid="profile-avatar-btn"[^>]*>아이콘 설정</)

    const pickerKo = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <ReactionBar message={agentMsg} initialPickerOpen />
      </I18nProvider>,
    )
    assert.match(pickerKo, /data-testid="msg-reaction-picker"/)
    assert.ok(pickerKo.indexOf("업무") < pickerKo.indexOf("소통"), "Work section should appear before Team section (ko)")
    assert.match(pickerKo, /확인/)
    assert.match(pickerKo, /좀더 생각해보기/)

    const pickerEn = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <ReactionBar message={agentMsg} initialPickerOpen />
      </I18nProvider>,
    )
    assert.ok(pickerEn.indexOf("Work") < pickerEn.indexOf("Team"), "Work section should appear before Team section (en)")
    assert.match(pickerEn, /Check/)
    assert.match(pickerEn, /Think more/)
  })

  it("omits sidebar-channel-owner badge and keeps draggable attribute on non-DM channels", async () => {
    const { I18nProvider } = await import("../i18n/provider.tsx")
    const channels = [
      { id: "dev", name: "개발", kind: "channel" as const, visibility: "public" as const, unread: 0, owner_agent_id: "jina" },
      { id: "general", name: "자유", kind: "channel" as const, visibility: "public" as const, unread: 0, owner_agent_id: null },
      { id: "dm:owner:jina", name: "owner · jina", kind: "dm" as const, unread: 0 },
    ]
    const htmlKo = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <ChannelList
          channels={channels}
          activeId="dev"
          onSelect={() => {}}
          roles={[{ id: "jina", label: "지나" }]}
        />
      </I18nProvider>,
    )
    assert.doesNotMatch(htmlKo, /data-testid="sidebar-channel-owner-dev"/)
    assert.doesNotMatch(htmlKo, /data-testid="sidebar-channel-owner-general"/)
    assert.doesNotMatch(htmlKo, /data-testid="sidebar-channel-owner-dm:owner:jina"/)
    assert.match(htmlKo, /data-channel-id="dev"[^>]*draggable="true"|draggable="true"[^>]*data-channel-id="dev"/)

    const htmlEn = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <ChannelList
          channels={channels}
          activeId="dev"
          onSelect={() => {}}
          roles={[{ id: "jina", label: "Jina" }]}
        />
      </I18nProvider>,
    )
    assert.doesNotMatch(htmlEn, /data-testid="sidebar-channel-owner-dev"/)
  })

  it("renders channel rename/delete controls in ChannelSettingsPanel and thread rename/delete controls in ThreadPanel (ko+en)", async () => {
    const { I18nProvider } = await import("../i18n/provider.tsx")
    const ch = { id: "dev", name: "개발", kind: "channel" as const, visibility: "public" as const, unread: 0, my_role: "admin" as const }
    const rootMsg = {
      id: "root-1",
      channel_id: "dev",
      author_id: "owner",
      author_kind: "human" as const,
      body: "첫 글",
      thread_title: "배포 스레드",
      created_at: new Date(1000).toISOString(),
      reactions: [],
      attachments: [],
      reply_to_id: null,
      thread_root_id: null,
      approval: null,
    }

    for (const locale of ["ko", "en"] as const) {
      const settingsHtml = renderToStaticMarkup(
        <I18nProvider initialLocale={locale}>
          <ChannelSettingsPanel
            channel={ch}
            members={[]}
            isAdmin={true}
            roles={[]}
            onClose={() => {}}
            onUpdateChannel={async () => {}}
            onDeleteChannel={async () => {}}
            onAddMember={async () => {}}
            onRemoveMember={async () => {}}
          />
        </I18nProvider>,
      )
      assert.match(settingsHtml, /data-testid="channel-rename-input"/)
      assert.match(settingsHtml, /data-testid="channel-rename-save"/)
      assert.match(settingsHtml, /data-testid="channel-delete-btn"/)

      const threadHtml = renderToStaticMarkup(
        <I18nProvider initialLocale={locale}>
          <ThreadPanel
            threadRoot={rootMsg}
            threadReplies={[]}
            activeChannel={ch}
            focusId={null}
            now={new Date(2000)}
            actions={{
              onReact: () => {},
              onOpenThread: () => {},
              onOpenDoc: () => {},
              onDecide: async () => {},
              onAddToSchedule: () => {},
            }}
            onClose={() => {}}
            onSend={async () => {}}
            onUpload={async () => ({ id: "a", name: "a", mime: "text/plain", size: 1 })}
            onRenameThread={async () => {}}
            onDeleteThread={async () => {}}
          />
        </I18nProvider>,
      )
      assert.match(threadHtml, /data-testid="thread-rename-input"/)
      assert.match(threadHtml, /data-testid="thread-rename-save"/)
      assert.match(threadHtml, /data-testid="thread-delete-btn"/)
    }
  })

  it("renders collapsible channel-threads-toggle in ChannelList and Discord-style breadcrumb in ThreadMainView (ko+en)", async () => {
    const { I18nProvider } = await import("../i18n/provider.tsx")
    const mod = (await import("./MessengerView")) as any
    const ch: Channel = { id: "c1", name: "개발", kind: "channel", visibility: "public", unread: 0, my_role: "admin" }
    const chEmpty: Channel = { id: "c2", name: "자유", kind: "channel", visibility: "public", unread: 0 }
    const rootMsg: Message = {
      id: "t1",
      channel_id: "c1",
      author_id: "owner",
      author_kind: "human",
      body: "배포 논의 시작",
      thread_title: "배포 논의",
      created_at: new Date(1000).toISOString(),
      reactions: [],
      attachments: [],
      reply_to_id: null,
      thread_root_id: null,
      approval: null,
    }
    const threads = [
      { id: "t1", channel_id: "c1", title: "배포 논의", body: "배포 논의 시작", owner_agent_id: "jina", reply_count: 2, created_at: 1000 },
    ] as any

    assert.equal(typeof mod.ThreadMainView, "function")

    for (const locale of ["ko", "en"] as const) {
      const clHtml = renderToStaticMarkup(
        <I18nProvider initialLocale={locale}>
          <ChannelList
            channels={[ch, chEmpty]}
            activeId="c1"
            onSelect={() => {}}
            threads={threads}
            activeThreadId="t1"
            onSelectThread={() => {}}
          />
        </I18nProvider>,
      )
      assert.match(clHtml, /data-testid="channel-threads-toggle-c1"/)
      assert.match(clHtml, /aria-expanded="true"/)
      assert.doesNotMatch(clHtml, /data-testid="channel-threads-toggle-c2"/)
      assert.match(clHtml, /data-testid="sidebar-thread-item-t1"/)

      const mainThreadHtml = renderToStaticMarkup(
        <I18nProvider initialLocale={locale}>
          <mod.ThreadMainView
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
            onUpdateThreadOwner={async () => {}}
            onRenameThread={async () => {}}
            onDeleteThread={async () => {}}
            workspaceOpen={false}
            onToggleWorkspace={() => {}}
          />
        </I18nProvider>,
      )
      assert.match(mainThreadHtml, /data-testid="thread-main-view"/)
      assert.match(mainThreadHtml, /data-testid="thread-breadcrumb"/)
      assert.match(mainThreadHtml, /data-testid="thread-breadcrumb-channel"/)
      assert.match(mainThreadHtml, /# 개발/)
      assert.match(mainThreadHtml, /›/)
      assert.match(mainThreadHtml, /배포 논의/)
      assert.match(mainThreadHtml, /data-testid="chat-header-owner"/)
      assert.doesNotMatch(mainThreadHtml, /data-testid="thread-owner-select"/)
      assert.doesNotMatch(mainThreadHtml, /data-testid="thread-rename-input"/)
      assert.doesNotMatch(mainThreadHtml, /data-testid="thread-delete-btn"/)
      assert.match(mainThreadHtml, /data-testid="mobile-header-more-btn"/)
      assert.match(mainThreadHtml, /data-testid="workspace-drawer-toggle"/)
    }
  })

  it("MessengerView renders localized pwa-install-btn (ko + en) when installable", async () => {
    const { I18nProvider } = await import("../i18n/provider.tsx")
    const fakePrompt = {
      prompt: async () => {},
      userChoice: Promise.resolve({ outcome: "accepted" as const }),
    }
    const baseState = {
      channels: [{ id: "자유", name: "자유", kind: "channel" as const, visibility: "public" as const, unread: 0 }],
      messages: { 자유: [] },
      alerts: [],
    }
    const koHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <MessengerView
          disableStream
          initialState={baseState}
          initialChannelId="자유"
          initialInstallPrompt={fakePrompt}
        />
      </I18nProvider>,
    )
    assert.match(koHtml, /data-testid="pwa-install-btn"/)
    assert.match(koHtml, /앱 설치/)

    const enHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <MessengerView
          disableStream
          initialState={baseState}
          initialChannelId="자유"
          initialInstallPrompt={fakePrompt}
        />
      </I18nProvider>,
    )
    assert.match(enHtml, /data-testid="pwa-install-btn"/)
    assert.match(enHtml, /Install App/)

    const hiddenHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <MessengerView
          disableStream
          initialState={baseState}
          initialChannelId="자유"
        />
      </I18nProvider>,
    )
    assert.doesNotMatch(hiddenHtml, /data-testid="pwa-install-btn"/)
  })

  it("MessengerView renders pwa-install-btn in sidebar-pwa-footer, not in sidebar top header", async () => {
    const { I18nProvider } = await import("../i18n/provider.tsx")
    const fakePrompt = {
      prompt: async () => {},
      userChoice: Promise.resolve({ outcome: "accepted" as const }),
    }
    const baseState = {
      channels: [{ id: "자유", name: "자유", kind: "channel" as const, visibility: "public" as const, unread: 0 }],
      messages: { 자유: [] },
      alerts: [],
    }
    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <MessengerView
          disableStream
          initialState={baseState}
          initialChannelId="자유"
          initialInstallPrompt={fakePrompt}
        />
      </I18nProvider>,
    )
    const footerIdx = html.indexOf('data-testid="sidebar-pwa-footer"')
    assert.ok(footerIdx !== -1, "expected sidebar-pwa-footer to be rendered when installable")
    const installIdx = html.indexOf('data-testid="pwa-install-btn"')
    assert.ok(installIdx > footerIdx, "expected pwa-install-btn inside sidebar-pwa-footer, not in sidebar top header")
    const footerHtml = html.slice(footerIdx)
    assert.match(footerHtml, /data-testid="pwa-install-btn"/)
    assert.match(footerHtml, /w-full/)
    assert.match(footerHtml, /justify-center/)

    const hiddenHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <MessengerView
          disableStream
          initialState={baseState}
          initialChannelId="자유"
        />
      </I18nProvider>,
    )
    assert.doesNotMatch(hiddenHtml, /data-testid="sidebar-pwa-footer"/)
  })

  it("MessengerView renders server-provided thread unread count on initial render and wires ResizeObserver + markThreadRead", async () => {
    const { readFileSync } = await import("node:fs")
    const { fileURLToPath } = await import("node:url")
    const { I18nProvider } = await import("../i18n/provider.tsx")
    const baseState = {
      channels: [{ id: "자유", name: "자유", kind: "channel" as const, visibility: "public" as const, unread: 0 }],
      messages: { 자유: [] },
      alerts: [],
    }
    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <MessengerView
          disableStream
          initialState={baseState}
          initialChannelId="자유"
          initialThreads={[
            {
              id: "th-unread-root-1",
              channel_id: "자유",
              title: "미읽음 스레드",
              body: "루트",
              author_id: "owner",
              reply_count: 3,
              last_activity_at: 1700000000000,
              unread: 3,
            } as any,
          ]}
        />
      </I18nProvider>,
    )
    assert.match(html, /data-testid="thread-unread-badge-th-unread-root-1"[^>]*>3</)

    const viewSrc = readFileSync(fileURLToPath(new URL("./MessengerView.tsx", import.meta.url)), "utf8")
    assert.match(viewSrc, /ResizeObserver/, "expected ResizeObserver bottom-scroll tracking in MessengerView.tsx")
    assert.match(viewSrc, /markThreadRead\(/, "expected markThreadRead call in MessengerView.tsx")
  })

  it("MessageItem renders inline edit textarea when initialEditing is true", async () => {
    const { I18nProvider } = await import("../i18n/provider.tsx")
    const { MessageItem } = await import("./MessageItem.tsx")
    const msg = {
      id: "m-edit-1",
      channel_id: "자유",
      author_id: "ceo",
      author_kind: "human" as const,
      body: "원본 메시지",
      created_at: new Date().toISOString(),
      reactions: [],
      attachments: [],
      reply_to_id: null,
      thread_root_id: null,
      approval: null,
    }
    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <MessageItem
          message={msg}
          viewerId="ceo"
          viewerKind="human"
          initialEditing
          onEdit={async () => {}}
        />
      </I18nProvider>,
    )
    assert.match(html, /data-testid="msg-edit-form"/)
    assert.match(html, /data-testid="msg-edit-input"/)
    assert.match(html, /원본 메시지/)
  })

  it("WorkspaceDrawer renders + New Doc button and Expand button in ko and en", async () => {
    const { I18nProvider } = await import("../i18n/provider.tsx")
    const { WorkspaceDrawer } = await import("./WorkspaceDrawer.tsx")
    const initialData = {
      docs: {
        sources: [{ name: "adk", label: "ADK" }],
        source: "adk",
        path: "common",
        folders: [],
        files: [{ name: "guide.md", path: "common/guide.md" }],
      },
    }
    const koHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <WorkspaceDrawer
          tab="docs"
          onTabChange={() => {}}
          onClose={() => {}}
          expanded={false}
          onToggleExpand={() => {}}
          initialData={initialData}
        />
      </I18nProvider>,
    )
    assert.match(koHtml, /data-testid="workspace-new-doc-btn"/)
    assert.match(koHtml, /\+ 새 문서/)
    assert.match(koHtml, /data-testid="workspace-expand-btn"/)
    assert.match(koHtml, /넓게 보기/)

    const enHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <WorkspaceDrawer
          tab="docs"
          onTabChange={() => {}}
          onClose={() => {}}
          expanded={true}
          onToggleExpand={() => {}}
          initialData={initialData}
        />
      </I18nProvider>,
    )
    assert.match(enHtml, /data-testid="workspace-new-doc-btn"/)
    assert.match(enHtml, /\+ New Doc/)
    assert.match(enHtml, /data-testid="workspace-expand-btn"/)
    assert.match(enHtml, /Restore/)
  })

  it("DocPreview renders Edit button (ko+en), Expand button, and inline editor when initialEditing is true", async () => {
    const { I18nProvider } = await import("../i18n/provider.tsx")
    const { DocPreview } = await import("./DocPreview.tsx")
    const readyState = {
      kind: "ready" as const,
      source: "adk",
      path: "common/guide.md",
      content: "# Hello World",
      baseHash: "a".repeat(64),
    }
    const koHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <DocPreview
          docKey="adk/common/guide.md"
          onClose={() => {}}
          expanded={false}
          onToggleExpand={() => {}}
          initial={readyState}
        />
      </I18nProvider>,
    )
    assert.match(koHtml, /data-testid="doc-preview-edit-btn"/)
    assert.match(koHtml, /편집/)
    assert.match(koHtml, /data-testid="workspace-expand-btn"/)

    const enHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <DocPreview
          docKey="adk/common/guide.md"
          onClose={() => {}}
          initial={readyState}
        />
      </I18nProvider>,
    )
    assert.match(enHtml, /data-testid="doc-preview-edit-btn"/)
    assert.match(enHtml, /Edit/)

    const editHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <DocPreview
          docKey="adk/common/guide.md"
          onClose={() => {}}
          initial={readyState}
          initialEditing
        />
      </I18nProvider>,
    )
    assert.match(editHtml, /data-testid="doc-preview-editor"/)
    assert.match(editHtml, /data-testid="doc-preview-save-btn"/)
    assert.match(editHtml, /data-testid="doc-preview-cancel-btn"/)
    assert.match(editHtml, /# Hello World/)
  })

  it("DocPreview renders collapsible doc-backlinks-section with linked chats, work, and empty state (ko+en)", async () => {
    const { I18nProvider } = await import("../i18n/provider.tsx")
    const { DocPreview } = await import("./DocPreview.tsx")
    const readyState = {
      kind: "ready" as const,
      source: "adk",
      path: "common/guide.md",
      content: "# Guide",
      baseHash: "a".repeat(64),
    }
    const backlinks = {
      messages: [
        {
          id: "msg-42",
          channel_id: "ch-infra",
          author: "jina",
          body: "See /d/adk/common/guide.md for details",
          created_at: 1700000000000,
          thread_root_id: null,
        },
      ],
      work: [
        {
          id: "W-101",
          title: "Update common/guide.md",
          role: "jina",
          status: "open",
        },
      ],
    }

    const koHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <DocPreview
          docKey="adk/common/guide.md"
          onClose={() => {}}
          initial={readyState}
          initialBacklinks={backlinks}
        />
      </I18nProvider>,
    )
    assert.match(koHtml, /data-testid="doc-backlinks-section"/)
    assert.match(koHtml, /연결된 대화 · 작업/)
    assert.match(koHtml, /data-testid="doc-backlink-msg-msg-42"/)
    assert.match(koHtml, /href="\/messages\/ch-infra\/msg-42"/)
    assert.match(koHtml, /data-testid="doc-backlink-work-W-101"/)
    assert.match(koHtml, /href="\/work\?id=W-101"/)

    const enHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <DocPreview
          docKey="adk/common/guide.md"
          onClose={() => {}}
          initial={readyState}
          initialBacklinks={{ messages: [], work: [] }}
        />
      </I18nProvider>,
    )
    assert.match(enHtml, /data-testid="doc-backlinks-section"/)
    assert.match(enHtml, /Linked Chats &amp; Work/)
    assert.match(enHtml, /data-testid="doc-backlinks-empty"/)
  })

  it("ThreadMainView renders thread-message-list container and thread-jump-to-bottom-btn when scrolled up (ko+en)", async () => {
    const { I18nProvider } = await import("../i18n/provider.tsx")
    const mod = (await import("./MessengerView.tsx")) as Record<string, unknown>
    const ThreadMainView = mod.ThreadMainView as React.ComponentType<Record<string, unknown>>
    const threadRoot = {
      id: "t-root",
      channel_id: "ch-1",
      author_id: "alice",
      author_kind: "human" as const,
      body: "Root message",
      reply_to_id: null,
      thread_root_id: null,
      thread_title: "Scroll Thread",
      created_at: "2026-12-05T00:00:00Z",
      reactions: [],
      attachments: [],
      approval: null,
    }
    const threadReplies = [
      {
        id: "t-r1",
        channel_id: "ch-1",
        author_id: "alice",
        author_kind: "human" as const,
        body: "Reply 1",
        reply_to_id: "t-root",
        thread_root_id: "t-root",
        created_at: "2026-12-05T00:01:00Z",
        reactions: [],
        attachments: [],
        approval: null,
      },
    ]
    const activeChannel = { id: "ch-1", name: "general", kind: "public", unread: 0 }
    const baseProps = {
      threadRoot,
      threadReplies,
      activeChannel,
      focusId: null,
      now: new Date("2026-12-05T00:05:00Z"),
      avatars: {},
      actions: {
        onReact: () => {},
        onDecide: () => {},
        onEdit: () => {},
        onDelete: () => {},
        onPin: () => {},
        onReply: () => {},
        onOpenDoc: () => {},
      },
      onBackToChannel: () => {},
      onSend: async () => ({ queued: false }),
      onUpload: async () => ({ id: "a1", filename: "f", content_type: "text/plain", size_bytes: 1, url: "/a1" }),
      mentionPeople: [],
    }

    const atBottomHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <ThreadMainView {...baseProps} />
      </I18nProvider>,
    )
    assert.match(atBottomHtml, /data-testid="thread-message-list"/)
    assert.doesNotMatch(atBottomHtml, /data-testid="thread-jump-to-bottom-btn"/)

    const scrolledUpKoHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <ThreadMainView {...baseProps} initialAtBottom={false} />
      </I18nProvider>,
    )
    assert.match(scrolledUpKoHtml, /data-testid="thread-message-list"/)
    assert.match(scrolledUpKoHtml, /data-testid="thread-jump-to-bottom-btn"/)
    assert.match(scrolledUpKoHtml, /맨 아래로/)

    const scrolledUpEnHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <ThreadMainView {...baseProps} initialAtBottom={false} />
      </I18nProvider>,
    )
    assert.match(scrolledUpEnHtml, /data-testid="thread-jump-to-bottom-btn"/)
    assert.match(scrolledUpEnHtml, /Jump to bottom/)
  })

  it("renders msg-actions inline at bottom inside msg-footer (never absolute/top-right) with msg-reply first", () => {
    const message: Message = {
      id: "m-reply-ux",
      channel_id: "ch-1",
      reply_to_id: null,
      thread_root_id: null,
      author_id: "alice",
      author_kind: "human",
      body: "답글 UX 확인 메시지",
      created_at: "2026-12-05T04:00:00Z",
      reactions: [],
      attachments: [],
      approval: null,
    }
    const html = renderToStaticMarkup(
      <MessageItem
        message={message}
        viewerId="alice"
        viewerKind="human"
        isChannelAdmin
        canPin
        onReply={() => {}}
        onOpenThread={() => {}}
        onAddToSchedule={() => {}}
        onEdit={() => {}}
        onDelete={() => {}}
        onPin={() => {}}
      />,
    )
    const actionsMatch = html.match(/<div[^>]*data-testid="msg-actions"[^>]*>([\s\S]*?)<\/div>/)
    assert.ok(actionsMatch, "msg-actions container must be rendered")
    const actionsTag = actionsMatch[0]
    assert.doesNotMatch(actionsTag, /\b(?:sm:)?absolute\b/, "msg-actions must stay inline at bottom (never absolute)")
    assert.doesNotMatch(actionsTag, /\bsm:right-3\b/, "msg-actions must not float at top-right")
    assert.doesNotMatch(actionsTag, /\bsm:top-1\.5\b/, "msg-actions must not float at top")
    assert.match(actionsTag, /\bmax-sm:opacity-100\b/, "msg-actions must remain visible on mobile")

    const actionsInner = actionsMatch[1]
    const testIds = Array.from(actionsInner.matchAll(/data-testid="([^"]+)"/g)).map((m) => m[1])
    assert.equal(testIds[0], "msg-reply", "msg-reply must be the first action button")
    for (const expectedId of ["msg-reply", "msg-thread", "msg-pin", "msg-edit", "msg-delete", "msg-add-schedule"]) {
      assert.ok(testIds.includes(expectedId), `msg-actions must keep ${expectedId}`)
    }
  })
})

describe("mobile UX — font sizes, thread unread badge, and header mentions shortcut", () => {
  it("renders thread-unread-badge-* and mobile text-[0.9375rem] sm:text-sm in ChannelList", () => {
    const html = renderToStaticMarkup(
      <ChannelList
        channels={[
          { id: "ch-1", name: "나이아-adk", kind: "channel", unread: 0 },
        ]}
        activeId="ch-1"
        onSelect={() => {}}
        threads={[
          {
            id: "th-1",
            channel_id: "ch-1",
            title: "모바일 UX",
            body: "모바일 UX",
            reply_count: 2,
          } as any,
        ]}
        threadUnreadByRoot={{ "th-1": 3 }}
        activeThreadId={null}
        onSelectThread={() => {}}
      />,
    )
    assert.match(html, /data-testid="thread-unread-badge-th-1"/)
    assert.match(html, />3<\/span>/)
    assert.match(html, /text-\[0\.9375rem\][^"]*sm:text-sm/)
  })

  it("removes duplicate header-mentions-btn from MessengerView and ThreadMainView headers and shows unread badge + chevron on sidebar mentions-inbox-btn", () => {
    const s = state()
    s.channels[1] = { ...s.channels[1], unread_mentions_count: 4 }

    const koHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <MessengerView initialState={s} initialChannelId="work" viewerId="owner" />
      </I18nProvider>,
    )
    assert.doesNotMatch(koHtml, /data-testid="header-mentions-btn"/)
    assert.doesNotMatch(koHtml, /data-testid="header-mentions-badge"/)
    assert.match(koHtml, /data-testid="mentions-inbox-btn"/)
    assert.match(koHtml, /data-testid="mentions-inbox-badge"/)
    assert.match(koHtml, />4<\/span>/)

    const enHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <MessengerView initialState={s} initialChannelId="work" viewerId="owner" />
      </I18nProvider>,
    )
    assert.doesNotMatch(enHtml, /data-testid="header-mentions-btn"/)
    assert.match(enHtml, /data-testid="mentions-inbox-btn"/)
    assert.match(enHtml, /data-testid="mentions-inbox-badge"/)

    const threadHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <ThreadMainView
          threadRoot={m("m1", { thread_title: "스레드 제목" })}
          threadReplies={[]}
          activeChannel={s.channels[0]}
          focusId={null}
          now={now}
          actions={{
            onReact: () => {},
            onOpenThread: () => {},
            onDecide: async () => {},
            onOpenDoc: () => {},
            onAddToSchedule: () => {},
          }}
          onBackToChannel={() => {}}
          onSend={async () => {}}
          onUpload={async () => ({ id: "a1", name: "a.txt", size: 1, mime: "text/plain" })}
          onOpenMentions={() => {}}
          totalUnreadMentions={2}
        />
      </I18nProvider>,
    )
    assert.doesNotMatch(threadHtml, /data-testid="header-mentions-btn"/)
    assert.doesNotMatch(threadHtml, /data-testid="header-mentions-badge"/)
  })

  it("uses mobile-friendly font sizes on Composer textarea and MessageItem body", () => {
    const composerHtml = renderToStaticMarkup(
      <Composer
        placeholder="메시지 입력"
        onSend={async () => {}}
        onUpload={async () => ({ id: "a1", name: "a.txt", size: 1, mime: "text/plain" })}
      />,
    )
    const textareaMatch = composerHtml.match(/<textarea[^>]*>/)
    assert.ok(textareaMatch, "Composer must render a textarea")
    assert.match(textareaMatch[0], /\btext-base\b/)
    assert.match(textareaMatch[0], /\bsm:text-sm\b/)

    const msgHtml = renderToStaticMarkup(
      <MessageItem
        message={m("m-font", { body: "모바일 가독성 테스트" })}
        viewerId="owner"
        viewerKind="human"
        onReply={() => {}}
        onOpenThread={() => {}}
        onAddToSchedule={() => {}}
      />,
    )
    const bodyMatch = msgHtml.match(/<div[^>]*data-testid="msg-body"[^>]*>/)
    assert.ok(bodyMatch, "MessageItem must render msg-body")
    assert.doesNotMatch(bodyMatch[0], /text-\[15px\]/, "msg-body must not hardcode text-[15px]")
    assert.doesNotMatch(bodyMatch[0], /\bsm:text-sm\b/, "msg-body must not hardcode sm:text-sm")
    assert.match(
      bodyMatch[0],
      /text-\[length:var\(--naia-body-font-size,16px\)\]/,
      "msg-body must scale with --naia-body-font-size",
    )
  })

  it("WorkspaceDrawer renders SSOT docTabs (ko/en) without workspace-dev-docs-tab and filters sectionsForTab per tab", async () => {
    const { WorkspaceDrawer } = await import("./WorkspaceDrawer.tsx")
    const { docTabs } = await import("../docs/tabs.ts")
    const adkSources = [
      {
        name: "adk",
        label: "ADK 문서",
        tree: [
          {
            name: "common",
            type: "directory" as const,
            children: [{ name: "guide.md", type: "file" as const, title: "공통 가이드" }],
          },
          {
            name: "brand-marketing",
            type: "directory" as const,
            children: [{ name: "brand.md", type: "file" as const, title: "브랜드 가이드" }],
          },
          {
            name: "developer",
            type: "directory" as const,
            children: [{ name: "arch.md", type: "file" as const, title: "아키텍처" }],
          },
          { name: "unclassified.md", type: "file" as const, title: "미분류 문서" },
        ],
      },
    ]

    const htmlKo = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <WorkspaceDrawer
          tab="docs"
          onTabChange={() => {}}
          onClose={() => {}}
          initialData={{
            docs: {
              sources: adkSources,
              source: "adk",
              path: "",
              folders: [],
              files: [],
            },
          }}
        />
      </I18nProvider>,
    )
    assert.doesNotMatch(htmlKo, /data-testid="workspace-dev-docs-tab"/, "legacy workspace-dev-docs-tab must not render")
    for (const tabItem of docTabs("ko")) {
      assert.match(htmlKo, new RegExp(`data-testid="workspace-doc-tab-${tabItem.id}"`))
      assert.ok(htmlKo.includes(tabItem.label), `ko tab label ${tabItem.label} must render`)
    }
    assert.ok(htmlKo.includes(">common<"), "common tab must show common folder")
    assert.ok(!htmlKo.includes(">brand-marketing<"), "common tab must not show brand-marketing folder")
    assert.ok(!htmlKo.includes(">developer<"), "common tab must not show developer folder")

    const htmlEn = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <WorkspaceDrawer
          tab="docs"
          onTabChange={() => {}}
          onClose={() => {}}
          initialData={{
            docs: {
              sources: adkSources,
              source: "adk",
              path: "",
              folders: [],
              files: [],
            },
          }}
        />
      </I18nProvider>,
    )
    assert.doesNotMatch(htmlEn, /data-testid="workspace-dev-docs-tab"/)
    for (const tabItem of docTabs("en")) {
      assert.match(htmlEn, new RegExp(`data-testid="workspace-doc-tab-${tabItem.id}"`))
      const escapedLabel = tabItem.label.replace(/&/g, "&amp;")
      assert.ok(htmlEn.includes(escapedLabel), `en tab label ${tabItem.label} must render`)
    }

    const htmlBrand = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <WorkspaceDrawer
          tab="docs"
          onTabChange={() => {}}
          onClose={() => {}}
          initialDocTab="brand"
          initialData={{
            docs: {
              sources: adkSources,
              source: "adk",
              path: "",
              folders: [],
              files: [],
            },
          }}
        />
      </I18nProvider>,
    )
    assert.ok(htmlBrand.includes(">brand-marketing<"), "brand tab must show brand-marketing folder")
    assert.ok(!htmlBrand.includes(">common<"), "brand tab must not show common folder")
    assert.ok(!htmlBrand.includes(">developer<"), "brand tab must not show developer folder")

    const htmlDev = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <WorkspaceDrawer
          tab="docs"
          onTabChange={() => {}}
          onClose={() => {}}
          initialDocTab="developer"
          initialData={{
            docs: {
              sources: adkSources,
              source: "adk",
              path: "",
              folders: [],
              files: [],
            },
          }}
        />
      </I18nProvider>,
    )
    assert.ok(htmlDev.includes(">developer<"), "developer tab must show developer folder")
    assert.ok(htmlDev.includes("미분류 문서"), "developer tab must show unclassified docs")
    assert.ok(!htmlDev.includes(">common<"), "developer tab must not show common folder")
    assert.ok(!htmlDev.includes(">brand-marketing<"), "developer tab must not show brand-marketing folder")
  })

  it("WorkspaceDrawer renders dynamic unit tabs from units[] and filters sections per unit", async () => {
    const { WorkspaceDrawer } = await import("./WorkspaceDrawer")
    const unitSources = [
      {
        name: "adk",
        label: "ADK 문서",
        tree: [
          {
            name: "common",
            path: "common",
            type: "directory" as const,
            children: [{ name: "start.md", path: "common/start.md", type: "file" as const, title: "시작" }],
          },
          {
            name: "developer",
            path: "developer",
            type: "directory" as const,
            children: [{ name: "arch.md", path: "developer/arch.md", type: "file" as const, title: "아키텍처" }],
          },
          { name: "orphan.md", path: "orphan.md", type: "file" as const, title: "미분류" },
        ],
      },
    ]
    const dynamicUnits = [
      { id: "base", label: { ko: "기본", en: "Base" }, kind: "base" as const, docs: [{ source: "adk", path: "common" }] },
      { id: "dev", label: { ko: "개발", en: "Engineering" }, kind: "department" as const, docs: [{ source: "adk", path: "developer" }] },
      { id: "adk", label: { ko: "ADK", en: "ADK" }, kind: "platform" as const, docs: [] },
    ]
    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <WorkspaceDrawer
          tab="docs"
          onTabChange={() => {}}
          onClose={() => {}}
          initialDocTab="dev"
          initialData={{
            docs: {
              sources: unitSources,
              units: dynamicUnits,
              source: "adk",
              path: "",
              folders: [],
              files: [],
            },
          }}
        />
      </I18nProvider>,
    )
    assert.match(html, /data-testid="workspace-doc-tab-base"/)
    assert.match(html, /data-testid="workspace-doc-tab-dev"/)
    assert.match(html, /data-testid="workspace-doc-tab-adk"/)
    assert.ok(html.includes(">기본<"))
    assert.ok(html.includes(">개발<"))
    assert.ok(html.includes(">developer<"), "dev unit tab must show developer folder")
    assert.ok(!html.includes(">common<"), "dev unit tab must not show common folder")
  })

  it("channel-scroll-lock: MessengerView keeps message-list at bottom on channel entry/switch and clears thread focusId on return", () => {
    const html = render(<MessengerView initialState={state()} initialChannelId="work" disableStream now={now} />)
    assert.match(html, /data-testid="message-list"/, "message-list container must render")
    assert.doesNotMatch(
      html,
      /data-testid="jump-to-bottom-btn"/,
      "jump-to-bottom-btn must remain hidden (atBottom=true) on channel entry",
    )

    const here = path.dirname(fileURLToPath(import.meta.url))
    const viewSrc = fs.readFileSync(path.resolve(here, "./MessengerView.tsx"), "utf8")
    assert.match(
      viewSrc,
      /shouldIgnoreScrollEvent\(/,
      "MessengerView message-list onScroll must guard layout-expansion events with shouldIgnoreScrollEvent",
    )
    assert.match(
      viewSrc,
      /pendingChannelBottomRef/,
      "MessengerView must track pendingChannelBottomRef for channel entry/switch auto-scroll",
    )
    assert.match(
      viewSrc,
      /onBackToChannel=\{\(\) => \{[\s\S]*?setFocusId\(null\)/,
      "onBackToChannel must clear focusId when returning from thread root to main channel",
    )
  })

  it("thread-open-scroll: selectSidebarThread clears focusId, fetches out-of-window thread messages, and ThreadMainView locks bottom scroll", () => {
    const here = path.dirname(fileURLToPath(import.meta.url))
    const viewSrc = fs.readFileSync(path.resolve(here, "./MessengerView.tsx"), "utf8")
    const clientSrc = fs.readFileSync(path.resolve(here, "./messenger.ts"), "utf8")

    // 1. fetchThreadMessages helper exists in messenger.ts
    assert.match(
      clientSrc,
      /export async function fetchThreadMessages\(/,
      "messenger.ts must export fetchThreadMessages helper",
    )
    assert.match(
      clientSrc,
      /\/channels\/\$\{encodeURIComponent\(channelId\)\}\/threads\/\$\{encodeURIComponent\(rootId\)\}\/messages/,
      "fetchThreadMessages must call GET /channels/:id/threads/:rootId/messages",
    )

    // 2. selectSidebarThread always calls setFocusId(null) and never focuses th.id
    const selectBlock = viewSrc.match(/const selectSidebarThread = \(th: ChannelThread\) => \{[\s\S]*?\n  \}/)?.[0] ?? ""
    assert.ok(selectBlock.length > 0, "selectSidebarThread must exist in MessengerView.tsx")
    assert.match(selectBlock, /setFocusId\(null\)/, "selectSidebarThread must always call setFocusId(null)")
    assert.doesNotMatch(selectBlock, /setFocusId\(th\.id\)/, "selectSidebarThread must not focus thread root id")
    assert.match(
      viewSrc,
      /fetchThreadMessages\(/,
      "MessengerView must call fetchThreadMessages to load out-of-window threads",
    )

    // 3. ThreadMainView applies pendingThreadBottomRef + scrollLockUntilRef + shouldIgnoreScrollEvent
    const threadViewStart = viewSrc.indexOf("export function ThreadMainView(")
    const threadViewEnd = viewSrc.indexOf("export function ", threadViewStart + 1)
    const threadViewBlock = threadViewStart >= 0 ? viewSrc.slice(threadViewStart, threadViewEnd > 0 ? threadViewEnd : undefined) : ""
    assert.ok(threadViewBlock.length > 0, "ThreadMainView must exist")
    assert.match(
      threadViewBlock,
      /pendingThreadBottomRef/,
      "ThreadMainView must use pendingThreadBottomRef for entry/switch bottom lock",
    )
    assert.match(
      threadViewBlock,
      /scrollLockUntilRef/,
      "ThreadMainView must use scrollLockUntilRef for entry/switch bottom lock",
    )
    assert.match(
      threadViewBlock,
      /shouldIgnoreScrollEvent\(/,
      "ThreadMainView onScroll must guard layout-expansion events with shouldIgnoreScrollEvent",
    )

    // 4. ThreadMainView renders with jump-to-bottom-btn hidden on entry
    const s = state()
    const rootMsg = s.messages.work[0]
    const threadHtml = render(
      <I18nProvider initialLocale="ko">
        <ThreadMainView
          threadRoot={rootMsg}
          threadReplies={[]}
          activeChannel={s.channels[0]}
          focusId={null}
          now={now}
          actions={{
            onReact: () => {},
            onOpenThread: () => {},
            onOpenDoc: () => {},
            onDecide: async () => {},
            onAddToSchedule: () => {},
          }}
          onBackToChannel={() => {}}
          onSend={async () => {}}
          onUpload={async () => ({ id: "a1", message_id: null, name: "a.txt", mime: "text/plain", size: 1, sha256: "x" })}
          mentionPeople={[]}
          draftControl={{ draft: { text: "", textRevision: 0, caret: 0, files: [], uploading: 0, sending: false, error: null, pick: 0, mentionClosed: false }, update: () => {} }}
        />
      </I18nProvider>,
    )
    assert.match(threadHtml, /data-testid="thread-main-view"/)
    assert.doesNotMatch(
      threadHtml,
      /data-testid="jump-to-bottom-btn"/,
      "ThreadMainView must not show jump-to-bottom-btn on initial entry",
    )
  })

  it("msg-render-perf: MessageItem uses React.memo with areMessageItemPropsEqual, MessageBody uses useMemo, and MessengerView guards atBottomRef", async () => {
    const itemMod = (await import("./MessageItem.tsx")) as Record<string, any>
    const viewMod = (await import("./MessengerView.tsx")) as Record<string, any>

    assert.equal(typeof itemMod.areMessageItemPropsEqual, "function", "MessageItem must export areMessageItemPropsEqual")
    assert.equal(viewMod.areMessageItemPropsEqual, itemMod.areMessageItemPropsEqual, "MessengerView must re-export areMessageItemPropsEqual")
    assert.equal(
      (itemMod.MessageItem as any)?.$$typeof,
      Symbol.for("react.memo"),
      "MessageItem must be wrapped with React.memo",
    )
    assert.equal(
      (itemMod.MessageItem as any)?.compare,
      itemMod.areMessageItemPropsEqual,
      "MessageItem React.memo must use areMessageItemPropsEqual comparator",
    )

    const bodySrc = readFileSync(new URL("./MessageBody.tsx", import.meta.url), "utf8")
    assert.match(bodySrc, /useMemo\(/, "MessageBody must memoize markdown/mention rendering with useMemo")

    const viewSrc = readFileSync(new URL("./MessengerView.tsx", import.meta.url), "utf8")
    assert.match(viewSrc, /atBottomRef\.current !== nearBottom/, "MessengerView onScroll must guard setAtBottom with atBottomRef")

    // Existing render behavior remains intact
    const html = render(
      <I18nProvider initialLocale="ko">
        <MessageItem
          message={{
            id: "m-memo-1",
            channel_id: "c1",
            author_id: "minho",
            author_kind: "agent",
            author_name: "민호",
            body: "hello @naia",
            reply_to_id: null,
            thread_root_id: null,
            thread_title: null,
            created_at: "2026-12-05T10:00:00.000Z",
            edited_at: null,
            deleted_at: null,
            reactions: [],
            attachments: [],
            approval: null,
          }}
          now={new Date("2026-12-05T10:01:00.000Z")}
        />
      </I18nProvider>,
    )
    assert.match(html, /data-message-id="m-memo-1"/)
    assert.match(html, /@naia/)
  })

  it("WorkspaceDrawer renders markdown H1 title with filename tooltip and preserves title in parsePortalFolderResponse", async () => {
    const { WorkspaceDrawer, parsePortalFolderResponse } = await import("./WorkspaceDrawer.tsx")
    const parsed = parsePortalFolderResponse(
      {
        entries: [
          {
            name: "28-short-u-links.md",
            path: "developer/28-short-u-links.md",
            type: "file",
            title: "사내 단축 URL 운영 가이드",
          },
          {
            name: "plain.md",
            path: "developer/plain.md",
            type: "file",
          },
        ],
      },
      "developer",
    )
    assert.equal(parsed.files[0]?.title, "사내 단축 URL 운영 가이드")
    assert.equal(parsed.files[1]?.title, undefined)

    const html = render(
      <I18nProvider initialLocale="ko">
        <WorkspaceDrawer
          tab="docs"
          onTabChange={() => {}}
          onClose={() => {}}
          initialData={{
            docs: {
              sources: [{ name: "adk", label: "ADK 문서" }],
              source: "adk",
              path: "developer",
              folders: [],
              files: parsed.files,
            },
          }}
        />
      </I18nProvider>,
    )

    assert.ok(html.includes(">사내 단축 URL 운영 가이드<"), "WorkspaceDrawer 파일 행에 한글 title이 렌더링되어야 한다")
    assert.ok(
      html.includes('title="사내 단축 URL 운영 가이드 (28-short-u-links.md)"'),
      "WorkspaceDrawer 파일 행 title 속성에 한글 제목과 영문 파일명이 포함되어야 한다",
    )
    assert.ok(html.includes('title="plain.md"'), "title이 없는 파일은 파일명을 tooltip으로 유지해야 한다")
  })

  it("MessageItem wires shouldToggleMessageActionsOnClick and renders enlarged mobile touch targets (min-h-[40px])", async () => {
    const mod = (await import("./MessageItem")) as Record<string, unknown>
    assert.equal(
      typeof mod.shouldToggleMessageActionsOnClick,
      "function",
      "MessageItem must export shouldToggleMessageActionsOnClick",
    )
    const html = render(
      <I18nProvider initialLocale="ko">
        <MessageItem
          message={m("tap-1")}
          viewerId="alice"
          viewerKind="human"
          onReply={() => undefined}
          onOpenThread={() => undefined}
          onEdit={() => undefined}
          onDelete={() => undefined}
          now={now}
        />
      </I18nProvider>,
    )
    assert.ok(html.includes('data-testid="msg-actions"'), "MessageItem must render msg-actions bar")
    assert.ok(html.includes('data-testid="msg-reply"'), "MessageItem must render msg-reply button")
    assert.ok(html.includes("min-h-[40px]"), "MessageItem mobile action buttons must include enlarged touch target min-h-[40px]")
  })

  it("ux-declutter: renders PC+mobile mobile-header-more-btn without sm:hidden, moves owner to chat-header-owner, and keeps workspace-drawer-toggle visible on mobile (ko+en)", () => {
    const s = state()
    const rootMsg = s.messages.work[0]
    const roles = [{ id: "jina", label: "지나" }]
    const ownedState: MessengerState = {
      ...s,
      channels: s.channels.map((c, i) => (i === 0 ? { ...c, owner_agent_id: "jina" } : c)),
      roles,
    }

    for (const [locale, moreLabel] of [
      ["ko", "더보기"],
      ["en", "More"],
    ] as const) {
      const mainHtml = render(
        <I18nProvider initialLocale={locale}>
          <MessengerView initialState={ownedState} initialChannelId="work" disableStream now={now} />
        </I18nProvider>,
      )
      assert.doesNotMatch(mainHtml, /data-testid="sidebar-channel-owner-/, `MessengerView (${locale}) must not render sidebar channel owner badge`)
      assert.match(mainHtml, /data-testid="chat-header-owner"/, `MessengerView (${locale}) must render chat-header-owner when owner is set`)
      assert.match(
        mainHtml,
        /<button[^>]*data-testid="mobile-header-more-btn"[^>]*>/,
        `MessengerView (${locale}) must render mobile-header-more-btn`,
      )
      const mainMoreBtn = mainHtml.match(/<button[^>]*data-testid="mobile-header-more-btn"[^>]*>/)?.[0] ?? ""
      assert.doesNotMatch(mainMoreBtn, /\bsm:hidden\b/, `MessengerView (${locale}) mobile-header-more-btn must be visible on PC and mobile (no sm:hidden)`)
      assert.ok(
        mainMoreBtn.includes(`aria-label="${moreLabel}"`),
        `MessengerView (${locale}) mobile-header-more-btn must have aria-label="${moreLabel}"`,
      )
      const mainWsBtn = mainHtml.match(/<button[^>]*data-testid="workspace-drawer-toggle"[^>]*>/)?.[0] ?? ""
      assert.match(
        mainWsBtn,
        /\binline-flex\b/,
        `MessengerView (${locale}) inline workspace-drawer-toggle must be visible on mobile (inline-flex)`,
      )
      assert.doesNotMatch(
        mainWsBtn,
        /\bhidden sm:(?:inline-)?flex\b/,
        `MessengerView (${locale}) inline workspace-drawer-toggle must not be hidden on mobile`,
      )

      const threadHtml = render(
        <I18nProvider initialLocale={locale}>
          <ThreadMainView
            threadRoot={rootMsg}
            threadReplies={[]}
            activeChannel={ownedState.channels[0]}
            threadOwnerAgentId="jina"
            roles={roles}
            focusId={null}
            now={now}
            actions={{
              onReact: () => {},
              onOpenThread: () => {},
              onOpenDoc: () => {},
              onDecide: async () => {},
              onAddToSchedule: () => {},
            }}
            onBackToChannel={() => {}}
            onBackToList={() => {}}
            onToggleWorkspace={() => {}}
            onOpenMentions={() => {}}
            onSend={async () => {}}
            onUpload={async () => ({ id: "a1", message_id: null, name: "a.txt", mime: "text/plain", size: 1, sha256: "x" })}
            mentionPeople={[]}
            draftControl={{ draft: { text: "", textRevision: 0, caret: 0, files: [], uploading: 0, sending: false, error: null, pick: 0, mentionClosed: false }, update: () => {} }}
          />
        </I18nProvider>,
      )
      assert.match(threadHtml, /data-testid="chat-header-owner"/, `ThreadMainView (${locale}) must render chat-header-owner when owner is set`)
      assert.match(
        threadHtml,
        /<button[^>]*data-testid="mobile-header-more-btn"[^>]*>/,
        `ThreadMainView (${locale}) must render mobile-header-more-btn`,
      )
      const threadMoreBtn = threadHtml.match(/<button[^>]*data-testid="mobile-header-more-btn"[^>]*>/)?.[0] ?? ""
      assert.doesNotMatch(threadMoreBtn, /\bsm:hidden\b/, `ThreadMainView (${locale}) mobile-header-more-btn must be visible on PC and mobile (no sm:hidden)`)
      assert.ok(
        threadMoreBtn.includes(`aria-label="${moreLabel}"`),
        `ThreadMainView (${locale}) mobile-header-more-btn must have aria-label="${moreLabel}"`,
      )
      const threadWsBtn = threadHtml.match(/<button[^>]*data-testid="workspace-drawer-toggle"[^>]*>/)?.[0] ?? ""
      assert.match(
        threadWsBtn,
        /\binline-flex\b/,
        `ThreadMainView (${locale}) inline workspace-drawer-toggle must be visible on mobile (inline-flex)`,
      )
      assert.doesNotMatch(
        threadWsBtn,
        /\bhidden sm:(?:inline-)?flex\b/,
        `ThreadMainView (${locale}) inline workspace-drawer-toggle must not be hidden on mobile`,
      )
    }
  })

  it("now가 undefined일 때도 최근 50건 밖 스레드(activeThreadMeta 폴백)를 크래시 없이 ThreadMainView로 렌더한다", () => {
    const html = render(
      <MessengerView
        initialState={state()}
        initialChannelId="work"
        initialPanel={{ kind: "thread", rootId: "old-thread-outside-50" }}
        initialThreads={[
          {
            id: "old-thread-outside-50",
            channel_id: "work",
            title: "오래된 스레드",
            body: "",
            author_id: "owner",
            owner_agent_id: null,
            reply_count: 3,
            last_activity_at: 1730000000,
          },
        ]}
        disableStream
      />,
    )
    assert.match(html, /data-testid="thread-main-view"/)
    assert.ok(html.includes("오래된 스레드"))
  })

  it("MessengerView는 fetchFnRef+useCallback으로 f 참조를 안정화하고 스레드 조회 useEffect 의존성에서 f를 제거해 무한 루프를 차단한다", () => {
    const viewSrc = readFileSync(new URL("./MessengerView.tsx", import.meta.url), "utf8")
    // 1. Must NOT create a fresh inline wrapper function on every render
    assert.doesNotMatch(
      viewSrc,
      /const\s+f\s*=\s*fetchFn\s*\?\?\s*\(\(\.\.\.args/,
      "MessengerView must not recreate `f` on every render via `fetchFn ?? ((...args) => fetch(...args))`",
    )
    // 2. Must stabilize `f` using fetchFnRef + useCallback(..., [])
    assert.match(
      viewSrc,
      /const\s+fetchFnRef\s*=\s*useRef\s*\(\s*fetchFn\s*\)/,
      "MessengerView must store latest fetchFn in fetchFnRef",
    )
    assert.match(
      viewSrc,
      /const\s+f\s*=\s*useCallback\s*\([\s\S]*?fetchFnRef\.current\s*\?\?\s*fetch[\s\S]*?,\s*\[\s*\]\s*\)/,
      "MessengerView must stabilize `f` with useCallback(..., []) delegating to fetchFnRef.current ?? fetch",
    )
    // 3. Thread fetch useEffect must depend only on [activeId, activeThreadId] (no unstable `f` dependency)
    assert.match(
      viewSrc,
      /fetchThreadMessages\s*\(\s*activeId\s*,\s*activeThreadId\s*,\s*f\s*\)[\s\S]*?\}\s*,\s*\[\s*activeId\s*,\s*activeThreadId\s*\]\s*\)/,
      "fetchThreadMessages useEffect must depend only on [activeId, activeThreadId] so setState re-renders never re-trigger fetchThreadMessages/markThreadRead",
    )
  })

  it("refreshes external mention roles when an unknown agent arrives over SSE", () => {
    const source = readFileSync(new URL("./MessengerView.tsx", import.meta.url), "utf8")
    assert.match(source, /refreshRoles\(\)[\s\S]*?focus/)
    assert.match(source, /visibilitychange/)
    assert.match(source, /incoming\?\.author_kind === \"agent\"[\s\S]*?refreshRoles\(\)/)
    assert.match(source, /Date\.now\(\)[\s\S]*?5000/)
  })

  it("renders mentions-inbox-panel as inline accordion block with max-h-60, clear button (ko/en), and keeps panel open on mention-inbox-item click", async () => {
    const sampleMentions = [
      {
        message_id: "01M100",
        channel_id: "work",
        author: "minho",
        body: "@owner 확인 부탁드립니다",
        created_at: 1730000000000,
        thread_root_id: null,
        unread: true,
      },
    ]

    const koHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <MessengerView
          initialState={state()}
          initialChannelId="work"
          initialShowMentions
          initialMentions={sampleMentions}
          disableStream
        />
      </I18nProvider>,
    )
    const panelMatch = koHtml.match(/<div[^>]*data-testid="mentions-inbox-panel"[^>]*>/)
    assert.ok(panelMatch, "mentions-inbox-panel must render when open")
    assert.doesNotMatch(panelMatch[0], /\babsolute\b/, "mentions-inbox-panel must not be an absolute popup")
    assert.doesNotMatch(panelMatch[0], /\bshadow-xl\b/, "mentions-inbox-panel must not use popup shadow-xl")
    assert.match(panelMatch[0], /\bmax-h-60\b/, "mentions-inbox-panel must have max-h-60")
    assert.match(panelMatch[0], /\boverflow-y-auto\b/, "mentions-inbox-panel must be scrollable")
    assert.match(koHtml, /data-testid="mentions-clear-btn"/)
    assert.ok(koHtml.includes("비우기"), "ko locale must show 비우기 button")

    const enHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <MessengerView
          initialState={state()}
          initialChannelId="work"
          initialShowMentions
          initialMentions={sampleMentions}
          disableStream
        />
      </I18nProvider>,
    )
    assert.match(enHtml, /data-testid="mentions-clear-btn"/)
    assert.ok(enHtml.includes("Clear"), "en locale must show Clear button")

    // Empty mentions disables clear button
    const emptyHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <MessengerView
          initialState={state()}
          initialChannelId="work"
          initialShowMentions
          initialMentions={[]}
          disableStream
        />
      </I18nProvider>,
    )
    const emptyClearBtn = emptyHtml.match(/<button[^>]*data-testid="mentions-clear-btn"[^>]*>/)
    assert.ok(emptyClearBtn, "mentions-clear-btn should render in header")
    assert.match(emptyClearBtn[0], /\bdisabled\b/, "mentions-clear-btn must be disabled when mentions is empty")

    // Clicking mention-inbox-item must NOT close the mentions panel
    const { readFileSync } = await import("node:fs")
    const { resolve } = await import("node:path")
    const src = readFileSync(resolve(process.cwd(), "app/messages/MessengerView.tsx"), "utf8")
    const itemIdx = src.indexOf('data-testid="mention-inbox-item"')
    assert.ok(itemIdx > 0, "mention-inbox-item must exist in MessengerView.tsx")
    const itemBlock = src.slice(itemIdx, itemIdx + 320)
    assert.doesNotMatch(itemBlock, /setMentionsOpen\(false\)/, "clicking mention-inbox-item must keep mentions panel open")
  })

  it("markChannelMentionsReadInList, resolveMentionChannelLabel, and mentions-inbox-panel channel name rendering", async () => {
    const mod = (await import("./MessengerView.tsx")) as any
    assert.equal(typeof mod.markChannelMentionsReadInList, "function", "markChannelMentionsReadInList must be exported")
    assert.equal(typeof mod.resolveMentionChannelLabel, "function", "resolveMentionChannelLabel must be exported")

    const sampleChannels = [
      { id: "ch-01m8ycdtyezarsc5e373", name: "ax사업", kind: "channel" as const },
      { id: "dm-01m8dm", name: "naia", kind: "dm" as const },
    ]
    assert.equal(mod.resolveMentionChannelLabel("ch-01m8ycdtyezarsc5e373", sampleChannels), "#ax사업")
    assert.equal(mod.resolveMentionChannelLabel("dm-01m8dm", sampleChannels), "naia")
    assert.equal(mod.resolveMentionChannelLabel("ch-unknown", sampleChannels), "ch-unknown")

    const list = [
      { message_id: "m1", channel_id: "ch-1", author: "a", body: "@owner 1", created_at: 1, thread_root_id: null, unread: true },
      { message_id: "m2", channel_id: "ch-1", author: "a", body: "@owner 2", created_at: 2, thread_root_id: "t1", unread: true },
      { message_id: "m3", channel_id: "ch-1", author: "a", body: "@owner 3", created_at: 3, thread_root_id: "t2", unread: true },
      { message_id: "m4", channel_id: "ch-2", author: "b", body: "@owner 4", created_at: 4, thread_root_id: null, unread: true },
    ]
    // Thread read: only ch-1 / t1 becomes unread: false
    const afterThread = mod.markChannelMentionsReadInList(list, "ch-1", "t1")
    assert.equal(afterThread.find((m: any) => m.message_id === "m1").unread, true)
    assert.equal(afterThread.find((m: any) => m.message_id === "m2").unread, false)
    assert.equal(afterThread.find((m: any) => m.message_id === "m3").unread, true)
    assert.equal(afterThread.find((m: any) => m.message_id === "m4").unread, true)

    // Channel read: all ch-1 mentions become unread: false, ch-2 stays true
    const afterChannel = mod.markChannelMentionsReadInList(list, "ch-1")
    assert.equal(afterChannel.find((m: any) => m.message_id === "m1").unread, false)
    assert.equal(afterChannel.find((m: any) => m.message_id === "m2").unread, false)
    assert.equal(afterChannel.find((m: any) => m.message_id === "m3").unread, false)
    assert.equal(afterChannel.find((m: any) => m.message_id === "m4").unread, true)

    // Rendered mentions-inbox-panel shows #ax사업 instead of raw ch-01m8ycdtyezarsc5e373
    const baseState = state()
    const customState = {
      ...baseState,
      channels: [
        ...baseState.channels,
        { id: "ch-01m8ycdtyezarsc5e373", name: "ax사업", kind: "channel" as const, visibility: "public" as const, unread: 0 },
      ],
    }
    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <MessengerView
          initialState={customState}
          initialChannelId="work"
          initialShowMentions
          initialMentions={[
            {
              message_id: "01M200",
              channel_id: "ch-01m8ycdtyezarsc5e373",
              author: "minho",
              body: "@owner 확인",
              created_at: 1730000000000,
              thread_root_id: null,
              unread: true,
            },
          ]}
          disableStream
        />
      </I18nProvider>,
    )
    const itemMatch = html.match(/<button[^>]*data-testid="mention-inbox-item"[^>]*>[\s\S]*?<\/button>/)
    assert.ok(itemMatch, "mention-inbox-item must render")
    assert.ok(itemMatch[0].includes("#ax사업"), "mention-inbox-item must display #ax사업")
    assert.ok(!itemMatch[0].includes("ch-01m8ycdtyezarsc5e373"), "mention-inbox-item must not display raw channel_id")
  })

  it("WorkspaceDrawer renders workspace-doc-search (ko/en), filters deep nested docs, and renders workspace-docs-split 2-pane view when expanded", async () => {
    const { WorkspaceDrawer } = await import("./WorkspaceDrawer.tsx")
    const sampleTree = [
      { name: "README.md", type: "file" as const, title: "워크스페이스 홈" },
      {
        name: "developer",
        type: "dir" as const,
        children: [
          {
            name: "deep",
            type: "dir" as const,
            children: [
              { name: "short-links.md", type: "file" as const, title: "단축 링크 가이드" },
            ],
          },
        ],
      },
    ]

    // 1. Search input renders with ko/en placeholder and filters deeply nested doc immediately
    const koSearchHtml = render(
      <I18nProvider initialLocale="ko">
        <WorkspaceDrawer
          tab="docs"
          onTabChange={() => {}}
          onClose={() => {}}
          initialDocSearch="단축 링크"
          initialData={{
            docs: {
              sources: [{ name: "adk", label: "ADK", tree: sampleTree }],
              source: "adk",
              path: "",
              folders: ["developer"],
              files: [{ name: "README.md", path: "README.md", title: "워크스페이스 홈" }],
            },
          }}
        />
      </I18nProvider>,
    )
    assert.match(koSearchHtml, /data-testid="workspace-doc-search"/)
    assert.ok(koSearchHtml.includes("문서 제목·경로 검색…"), "ko search placeholder must render")
    assert.ok(koSearchHtml.includes("단축 링크 가이드"), "deep nested doc must appear in search results")
    assert.ok(koSearchHtml.includes("developer/deep/short-links.md"), "deep nested doc path must be visible")

    const enEmptySearchHtml = render(
      <I18nProvider initialLocale="en">
        <WorkspaceDrawer
          tab="docs"
          onTabChange={() => {}}
          onClose={() => {}}
          initialDocSearch="nonexistent-xyz"
          initialData={{
            docs: {
              sources: [{ name: "adk", label: "ADK", tree: sampleTree }],
              source: "adk",
              path: "",
              folders: ["developer"],
              files: [{ name: "README.md", path: "README.md", title: "워크스페이스 홈" }],
            },
          }}
        />
      </I18nProvider>,
    )
    assert.ok(enEmptySearchHtml.includes("Search docs by title or path…"), "en search placeholder must render")
    assert.ok(enEmptySearchHtml.includes("No matching documents."), "en empty search state must render")

    // 2. Expanded mode renders 2-pane workspace-docs-split with both explorer list and DocPreview simultaneously
    const splitHtml = render(
      <I18nProvider initialLocale="ko">
        <WorkspaceDrawer
          tab="docs"
          onTabChange={() => {}}
          onClose={() => {}}
          expanded={true}
          initialSelectedDocKey="/d/adk/README.md"
          initialData={{
            docs: {
              sources: [{ name: "adk", label: "ADK", tree: sampleTree }],
              source: "adk",
              path: "",
              folders: ["developer"],
              files: [{ name: "README.md", path: "README.md", title: "워크스페이스 홈" }],
            },
          }}
        />
      </I18nProvider>,
    )
    assert.match(splitHtml, /data-testid="workspace-docs-split"/)
    assert.match(splitHtml, /w-64 shrink-0 border-r/)
    assert.match(splitHtml, /data-testid="workspace-doc-search"/)
    assert.match(splitHtml, /data-testid="workspace-doc-item"/)
    assert.match(splitHtml, /data-testid="doc-preview"/)
  })

  it("renders WorkspaceDrawer schedule calendar view and work dashboard view (ko/en)", async () => {
    const { WorkspaceDrawer } = await import("./WorkspaceDrawer.tsx")
    const sampleSchedule = [
      { id: "s1", title: "주간 동기화", startDate: "2026-12-10" },
      { id: "s2", title: "배포 점검", startDate: "2026-12-10" },
      { id: "s3", title: "월말 회고", startDate: "2026-12-20" },
    ]
    const koScheduleHtml = render(
      <I18nProvider initialLocale="ko">
        <WorkspaceDrawer
          tab="schedule"
          onTabChange={() => {}}
          onClose={() => {}}
          onCiteToChat={() => {}}
          initialScheduleLayers={{ personal: true, milestone: true, agent: true, group: true }}
          initialData={{ schedule: sampleSchedule }}
        />
      </I18nProvider>,
    )
    assert.match(koScheduleHtml, /data-testid="workspace-schedule-view-calendar"/)
    assert.match(koScheduleHtml, /data-testid="workspace-schedule-view-list"/)
    assert.match(koScheduleHtml, /data-testid="workspace-schedule-calendar"/)
    assert.match(koScheduleHtml, /data-testid="workspace-cal-day-2026-12-10"/)
    assert.match(koScheduleHtml, /data-testid="workspace-cal-badge-2026-12-10"/)
    assert.ok(koScheduleHtml.includes("달력"), "ko calendar toggle label must render")
    assert.ok(koScheduleHtml.includes("목록"), "ko list toggle label must render")

    const enScheduleHtml = render(
      <I18nProvider initialLocale="en">
        <WorkspaceDrawer
          tab="schedule"
          onTabChange={() => {}}
          onClose={() => {}}
          initialScheduleLayers={{ personal: true, milestone: true, agent: true, group: true }}
          initialData={{ schedule: sampleSchedule }}
        />
      </I18nProvider>,
    )
    assert.match(enScheduleHtml, /data-testid="workspace-schedule-calendar"/)
    assert.ok(enScheduleHtml.includes("Calendar"), "en calendar toggle label must render")
    assert.ok(enScheduleHtml.includes("List"), "en list toggle label must render")

    const sampleWork = [
      { id: "w1", title: "API 마이그레이션", role: "dev", status: "in_progress", group_id: "backend" },
      { id: "w2", title: "문서 검수", role: "ops", status: "pending", group: "docs-team" },
      { id: "w3", title: "릴리스 배포", role: "dev", status: "done", group_id: "backend" },
    ]
    const koWorkHtml = render(
      <I18nProvider initialLocale="ko">
        <WorkspaceDrawer
          tab="work"
          onTabChange={() => {}}
          onClose={() => {}}
          onCiteToChat={() => {}}
          initialData={{ work: sampleWork }}
        />
      </I18nProvider>,
    )
    assert.match(koWorkHtml, /data-testid="workspace-work-dashboard"/)
    assert.ok(koWorkHtml.includes("진행 중"), "ko in-progress card must render")
    assert.ok(koWorkHtml.includes("대기"), "ko pending card must render")
    assert.ok(koWorkHtml.includes("완료"), "ko done card must render")
    assert.ok(koWorkHtml.includes("전체 그룹"), "ko all groups chip must render")
    assert.ok(koWorkHtml.includes("backend"), "dynamic group chip must render")

    const enWorkHtml = render(
      <I18nProvider initialLocale="en">
        <WorkspaceDrawer
          tab="work"
          onTabChange={() => {}}
          onClose={() => {}}
          initialData={{ work: sampleWork }}
        />
      </I18nProvider>,
    )
    assert.match(enWorkHtml, /data-testid="workspace-work-dashboard"/)
    assert.ok(enWorkHtml.includes("In Progress"), "en in-progress card must render")
    assert.ok(enWorkHtml.includes("Pending"), "en pending card must render")
    assert.ok(enWorkHtml.includes("Done"), "en done card must render")
    assert.ok(enWorkHtml.includes("All Groups"), "en all groups chip must render")
  })

  it("승인된 카드만 그려지고 같은 코드의 사람 글은 따로 없다 (버튼 승인은 코드 글을 남기지 않는다)", async () => {
    const { MessageItem } = await import("./MessageItem.tsx")
    const approvedCard = {
      id: "m-approved-only",
      channel_id: "업무-요청",
      author_id: "naia",
      author_kind: "agent" as const,
      body: "1. 제목: [메일] 적용\n2. 요약: 적용 승인 부탁합니다\n3. 문서: https://ax.nextain.io/d/a1b2c3\n4. 승인 코드: MAIL-AB12CD",
      reply_to_id: null,
      thread_root_id: null,
      created_at: "2026-12-10T00:00:00Z",
      attachments: [],
      reactions: [],
      approval: { plan_code: "MAIL-AB12CD", step_code: "", status: "approved" as const },
    }
    // 버튼 승인 뒤 채널 글 목록 = 카드 하나뿐이다.
    const channel: Message[] = [approvedCard]
    const html = channel
      .map((message) =>
        render(
          <I18nProvider initialLocale="ko">
            <MessageItem message={message} viewerId="me" viewerKind="human" onDelete={() => {}} />
          </I18nProvider>,
        ),
      )
      .join("")
    assert.equal(html.split('data-testid="approval-code"').length - 1, 1, "승인 카드 코드는 한 곳")
    assert.equal(html.split("MAIL-AB12CD").length - 1, 1, "같은 코드가 다른 글로 또 보이지 않는다")
    assert.equal(channel.filter((m) => m.author_kind === "human" && m.body.trim() === "MAIL-AB12CD").length, 0)
  })

  it("MessageItem renders approval code copy bar only for non-human messages without duplicate template button and guards msg-delete behind 2-step confirm modal", async () => {
    const { MessageItem } = await import("./MessageItem.tsx")
    const agentApprovalMsg = {
      id: "m-approval-copy",
      channel_id: "업무-요청",
      author_id: "naia",
      author_kind: "agent" as const,
      body: "배포 승인 부탁드립니다: DEPLOY-86CD51 및 `PLAN-1A2B3C`",
      reply_to_id: null,
      thread_root_id: null,
      created_at: "2026-12-06T00:00:00Z",
      attachments: [],
      reactions: [],
      approval: null,
    }

    const koHtml = render(
      <I18nProvider initialLocale="ko">
        <MessageItem
          message={agentApprovalMsg}
          viewerId="me"
          viewerKind="human"
          onDelete={() => {}}
        />
      </I18nProvider>,
    )
    assert.match(koHtml, /data-testid="msg-approval-code-bar"/)
    assert.match(koHtml, /data-testid="msg-copy-code-btn"/)
    assert.doesNotMatch(koHtml, /data-testid="msg-copy-approve-template-btn"/)
    assert.ok(koHtml.includes("DEPLOY-86CD51"), "detected DEPLOY code must render in copy bar")
    assert.ok(koHtml.includes("PLAN-1A2B3C"), "detected backtick code must render in copy bar")

    const oneCardHtml = render(
      <I18nProvider initialLocale="ko">
        <MessageItem
          message={{
            ...agentApprovalMsg,
            id: "one-post-card",
            body: "1. 제목: [메일] 적용\n2. 요약: 적용 승인 부탁합니다\n3. 문서: https://ax.nextain.io/d/a1b2c3\n4. 승인 코드: MAIL-AB12CD",
            approval: { plan_code: "MAIL-AB12CD", step_code: "", status: "pending" },
          }}
          viewerId="me"
          viewerKind="human"
          onDelete={() => {}}
        />
      </I18nProvider>,
    )
    assert.equal(oneCardHtml.split("MAIL-AB12CD").length - 1, 1, "코드는 카드에 한 번만 보인다")
    assert.match(oneCardHtml, /data-testid="approval-copy-code"/)
    assert.doesNotMatch(oneCardHtml, /data-testid="msg-copy-code-btn"/)
    assert.doesNotMatch(oneCardHtml, /data-testid="msg-approval-code-bar"/)

    const humanApprovalReplyHtml = render(
      <I18nProvider initialLocale="ko">
        <MessageItem
          message={{ ...agentApprovalMsg, id: "m-approval-human", author_id: "me", author_kind: "human" as const }}
          viewerId="me"
          viewerKind="human"
          onDelete={() => {}}
        />
      </I18nProvider>,
    )
    assert.doesNotMatch(
      humanApprovalReplyHtml,
      /data-testid="msg-approval-code-bar"/,
      "human-authored messages must not render msg-approval-code-bar",
    )

    const deletedHtml = render(
      <I18nProvider initialLocale="ko">
        <MessageItem
          message={{ ...agentApprovalMsg, deleted_at: "2026-12-06T00:00:00Z" }}
          viewerId="me"
          viewerKind="human"
          onDelete={() => {}}
        />
      </I18nProvider>,
    )
    assert.doesNotMatch(deletedHtml, /data-testid="msg-approval-code-bar"/)

    const { readFileSync } = await import("node:fs")
    const { resolve } = await import("node:path")
    const src = readFileSync(resolve(process.cwd(), "app/messages/MessageItem.tsx"), "utf8")
    const delIdx = src.indexOf('data-testid="msg-delete"')
    assert.ok(delIdx > 0, "msg-delete button must exist in MessageItem.tsx")
    const delBlock = src.slice(delIdx, delIdx + 320)
    assert.doesNotMatch(delBlock, /handleDelete\(/, "msg-delete click must NOT call handleDelete directly")
    assert.match(delBlock, /setConfirmDeleteOpen\(true\)/, "msg-delete click must open confirm modal")
    assert.match(src, /data-testid="msg-delete-confirm-modal"/, "confirm modal must exist")
    assert.match(src, /data-testid="msg-delete-cancel-btn"/, "confirm modal cancel button must exist")
    assert.match(src, /data-testid="msg-delete-confirm-btn"/, "confirm modal confirm button must exist")
  })

  it("MessageItem suppresses msg-approval-code-bar in general channels and renders it only for #업무-요청 or message.approval", async () => {
    const { MessageItem } = await import("./MessageItem.tsx")
    const baseMsg = {
      id: "m-approval-fp",
      channel_id: "ch-01m8zaxqsrnavcmhse98g1sgng",
      author_id: "naia",
      author_kind: "agent" as const,
      reply_to_id: null,
      thread_root_id: null,
      created_at: "2026-12-07T00:00:00Z",
      attachments: [],
      reactions: [],
      approval: null,
    }

    const generalPlaceholderHtml = render(
      <I18nProvider initialLocale="ko">
        <MessageItem
          message={{
            ...baseMsg,
            id: "m-approval-fp-1",
            body: "기존 `ChatApprovalCard.tsx`가 무클릭 코드 입력(`APPROVE-XXXXXXXX`) 전용이라",
          }}
          viewerId="me"
          viewerKind="human"
        />
      </I18nProvider>,
    )
    assert.doesNotMatch(
      generalPlaceholderHtml,
      /data-testid="msg-approval-code-bar"/,
      "placeholder code in general channel must not render msg-approval-code-bar",
    )

    const generalApprovalTextHtml = render(
      <I18nProvider initialLocale="ko">
        <MessageItem
          message={{
            ...baseMsg,
            id: "m-approval-fp-2",
            body: "승인 코드: DEPLOY-86CD51 및 화면 `SCR-04` 논의",
          }}
          viewerId="me"
          viewerKind="human"
        />
      </I18nProvider>,
    )
    assert.doesNotMatch(
      generalApprovalTextHtml,
      /data-testid="msg-approval-code-bar"/,
      "general channel must never render msg-approval-code-bar even with approval keywords",
    )

    const workChannelTechIdHtml = render(
      <I18nProvider initialLocale="ko">
        <MessageItem
          message={{
            ...baseMsg,
            id: "m-approval-fp-3",
            channel_id: "업무-요청",
            body: "화면 `SCR-04` 확인 부탁드립니다.",
          }}
          viewerId="me"
          viewerKind="human"
        />
      </I18nProvider>,
    )
    assert.doesNotMatch(
      workChannelTechIdHtml,
      /data-testid="msg-approval-code-bar"/,
      "non-approval technical ID like SCR-04 must not render msg-approval-code-bar even in #업무-요청",
    )

    const workChannelHtml = render(
      <I18nProvider initialLocale="ko">
        <MessageItem
          message={{
            ...baseMsg,
            id: "m-approval-ok-1",
            channel_id: "업무-요청",
            body: "`DEPLOY-86CD51` 확인 부탁드립니다.",
          }}
          viewerId="me"
          viewerKind="human"
        />
      </I18nProvider>,
    )
    assert.match(workChannelHtml, /data-testid="msg-approval-code-bar"/)

    const explicitApprovalObjHtml = render(
      <I18nProvider initialLocale="ko">
        <MessageItem
          message={{
            ...baseMsg,
            id: "m-approval-ok-2",
            body: "승인 코드: DEPLOY-86CD51",
            approval: {
              plan_code: "PLAN-1A2B3C",
              step_code: "STEP-01",
              status: "pending",
              decided_by: null,
              decided_at: null,
            },
          }}
          viewerId="me"
          viewerKind="human"
        />
      </I18nProvider>,
    )
    assert.match(explicitApprovalObjHtml, /data-testid="approval-code"/)
    assert.match(explicitApprovalObjHtml, /PLAN-1A2B3C STEP-01/)
    assert.match(explicitApprovalObjHtml, /data-testid="approval-copy-code"/)
    assert.doesNotMatch(
      explicitApprovalObjHtml,
      /data-testid="msg-approval-code-bar"/,
      "structured message.approval must render ApprovalCard only, never a scraped msg-approval-code-bar",
    )

    const emptyApprovalObjHtml = render(
      <I18nProvider initialLocale="ko">
        <MessageItem
          message={{
            ...baseMsg,
            id: "m-approval-ok-3",
            channel_id: "general",
            body: "승인 코드: DEPLOY-86CD51",
            approval: {
              plan_code: "",
              step_code: "",
              status: "pending",
              decided_by: null,
              decided_at: null,
            },
          }}
          viewerId="me"
          viewerKind="human"
        />
      </I18nProvider>,
    )
    assert.match(
      emptyApprovalObjHtml,
      /data-testid="msg-approval-code-bar"/,
      "empty plan_code/step_code must fall back to msg-approval-code-bar",
    )
    assert.match(emptyApprovalObjHtml, /DEPLOY-86CD51/)
  })

  it("MessageItem renders exactly one copy button for CEO re-submission card", () => {
    const resubmitBody = [
      "1. 제목: [메일 발송] 고객 안내문 재상정",
      "2. 요약: 앞 코드 `MAIL-727484`, `MAIL-618290`는 쓰지 않습니다. 문구 수정본으로 재상정합니다.",
      "3. 문서: https://docs.example.test/d/mail-v3",
      "4. 승인 코드:",
      "이 채널에 아래 한 줄만 적어 주세요.",
      "MAIL-839102",
    ].join("\n")
    const structuredHtml = render(
      <I18nProvider initialLocale="ko">
        <MessageItem
          message={{
            id: "m-resubmit-1",
            channel_id: "업무-요청",
            author_id: "alpha",
            author_kind: "agent" as const,
            reply_to_id: null,
            thread_root_id: null,
            created_at: "2026-12-11T00:00:00Z",
            attachments: [],
            reactions: [],
            body: resubmitBody,
            approval: {
              plan_code: "MAIL-839102",
              step_code: "",
              status: "pending",
              decided_by: null,
              decided_at: null,
            },
          }}
          viewerId="me"
          viewerKind="human"
        />
      </I18nProvider>,
    )
    assert.match(structuredHtml, /data-testid="approval-code"/)
    assert.doesNotMatch(structuredHtml, /data-testid="msg-approval-code-bar"/)
    assert.doesNotMatch(structuredHtml, /data-testid="msg-copy-code-btn"/)

    const fallbackHtml = render(
      <I18nProvider initialLocale="ko">
        <MessageItem
          message={{
            id: "m-resubmit-2",
            channel_id: "업무-요청",
            author_id: "alpha",
            author_kind: "agent" as const,
            reply_to_id: null,
            thread_root_id: null,
            created_at: "2026-12-11T00:00:00Z",
            attachments: [],
            reactions: [],
            body: resubmitBody,
            approval: null,
          }}
          viewerId="me"
          viewerKind="human"
        />
      </I18nProvider>,
    )
    assert.match(fallbackHtml, /data-testid="msg-approval-code-bar"/)
    const copyButtons = fallbackHtml.match(/data-testid="msg-copy-code-btn"/g) ?? []
    assert.equal(copyButtons.length, 1, "re-submission card must render exactly one copy button")
    assert.match(fallbackHtml, /title="코드 복사: MAIL-839102"/)
    assert.doesNotMatch(fallbackHtml, /title="코드 복사: MAIL-727484"/)
    assert.doesNotMatch(fallbackHtml, /title="코드 복사: MAIL-618290"/)
  })
})

describe("MessengerView PWA back-button guard", () => {
  it("registers naiaPwaGuard history sentinel, popstate handler, and exit toast", () => {
    const src = readFileSync(new URL("./MessengerView.tsx", import.meta.url), "utf8")
    assert.match(src, /naiaPwaGuard/, "MessengerView must tag history sentinel with naiaPwaGuard")
    assert.match(src, /addEventListener\("popstate"/, "MessengerView must listen to popstate")
    assert.match(src, /resolveMobileBackAction/, "MessengerView must delegate back action to resolveMobileBackAction")
    assert.match(src, /data-testid="pwa-back-exit-toast"/, "MessengerView must render pwa-back-exit-toast")
    assert.match(src, /msg\.backAgainToExit/, "MessengerView must use msg.backAgainToExit i18n key")
  })
})

describe("DocPreview in-frame link navigation wiring", () => {
  it("WorkspaceDrawer and MessengerView pass onNavigateDoc and DocPreview intercepts links via resolveInFrameDocKey", () => {
    const docPreviewSrc = readFileSync(new URL("./DocPreview.tsx", import.meta.url), "utf8")
    const drawerSrc = readFileSync(new URL("./WorkspaceDrawer.tsx", import.meta.url), "utf8")
    const viewSrc = readFileSync(new URL("./MessengerView.tsx", import.meta.url), "utf8")

    assert.match(docPreviewSrc, /export function resolveInFrameDocKey\(/, "DocPreview must export resolveInFrameDocKey")
    assert.match(docPreviewSrc, /onNavigateDoc\?:\s*\(nextDocKey:\s*string\)\s*=>\s*void/, "DocPreview must accept optional onNavigateDoc prop")
    assert.match(docPreviewSrc, /resolveInFrameDocKey\(/, "DocPreview click handler must call resolveInFrameDocKey")
    assert.match(docPreviewSrc, /data-testid="doc-preview-back-btn"/, "DocPreview must render doc-preview-back-btn for history back")

    const drawerMatches = drawerSrc.match(/onNavigateDoc=\{\(nextKey\)\s*=>\s*setSelectedDocKey\(nextKey\)\}/g) ?? []
    assert.ok(drawerMatches.length >= 2, "WorkspaceDrawer must pass onNavigateDoc to both DocPreview render branches")

    assert.match(
      viewSrc,
      /onNavigateDoc=\{\(nextKey\)\s*=>\s*setPanel\(\{\s*kind:\s*"doc",\s*key:\s*nextKey\s*\}\)\}/,
      "MessengerView must pass onNavigateDoc to standalone DocPreview",
    )
  })
})

describe("Assistant DM top section & WorkspaceDrawer personal schedule", () => {
  it("ChannelList renders assistant-dm-section above channels and quick-open button when DM is not yet open", () => {
    const viewSrc = readFileSync(new URL("./MessengerView.tsx", import.meta.url), "utf8")
    assert.match(viewSrc, /data-testid="assistant-dm-section"/, "ChannelList must render assistant-dm-section")
    assert.match(viewSrc, /data-testid="assistant-dm-quick-open"/, "ChannelList must render assistant-dm-quick-open")
    assert.match(viewSrc, /partitionSidebarDms\(/, "ChannelList must use partitionSidebarDms")
    assert.match(viewSrc, /naia_pinned_assistant_dm/, "MessengerView must support naia_pinned_assistant_dm localStorage key")
    const assistantIdx = viewSrc.indexOf('data-testid="assistant-dm-section"')
    const channelsIdx = viewSrc.indexOf("{regularChannels.length > 0 && (")
    assert.ok(assistantIdx > 0 && channelsIdx > 0 && assistantIdx < channelsIdx, "assistant-dm-section must appear above regularChannels")
  })

  it("WorkspaceDrawer normalizes personal schedule, filters, and sorts personal before company", async () => {
    const drawerMod = await import("./WorkspaceDrawer.tsx") as Record<string, unknown>
    assert.equal(typeof drawerMod.normalizePersonalScheduleItems, "function", "normalizePersonalScheduleItems must be exported")
    assert.equal(typeof drawerMod.filterAndSortWorkspaceSchedule, "function", "filterAndSortWorkspaceSchedule must be exported")

    const normalizePersonalScheduleItems = drawerMod.normalizePersonalScheduleItems as (
      rawItems: unknown,
      fromYmd: string,
      toYmd: string,
    ) => Array<{ id: string; title: string; startDate?: string; endDate?: string; layer?: "personal" | "company" }>
    const filterAndSortWorkspaceSchedule = drawerMod.filterAndSortWorkspaceSchedule as (
      items: Array<{ id: string; title: string; startDate?: string; layer?: "personal" | "company" }>,
      filter: "all" | "personal" | "company",
    ) => Array<{ id: string; title: string; startDate?: string; layer?: "personal" | "company" }>

    const personal = normalizePersonalScheduleItems(
      [
        { id: "p1", title: "치과 예약", start: "2026-12-10T10:00", end: "2026-12-10T11:00", allDay: false, memo: "" },
        { id: "p2", title: "지난달 일정", start: "2026-11-20", end: "2026-11-20", allDay: true, memo: "" },
      ],
      "2026-12-01",
      "2026-12-31",
    )
    assert.equal(personal.length, 1)
    assert.equal(personal[0].id, "p1")
    assert.equal(personal[0].layer, "personal")

    const mixed = [
      { id: "c1", title: "회사 회의", startDate: "2026-12-10T09:00", layer: "company" as const },
      { id: "p1", title: "치과 예약", startDate: "2026-12-10T10:00", layer: "personal" as const },
      { id: "c2", title: "주간 점검", startDate: "2026-12-05T09:00" },
    ]
    const allSorted = filterAndSortWorkspaceSchedule(mixed, "all")
    assert.deepEqual(
      allSorted.map((x) => x.id),
      ["p1", "c2", "c1"],
    )
    assert.deepEqual(
      filterAndSortWorkspaceSchedule(mixed, "personal").map((x) => x.id),
      ["p1"],
    )
    assert.deepEqual(
      filterAndSortWorkspaceSchedule(mixed, "company").map((x) => x.id),
      ["c2", "c1"],
    )

    const drawerSrc = readFileSync(new URL("./WorkspaceDrawer.tsx", import.meta.url), "utf8")
    assert.match(drawerSrc, /\/schedule-personal/, "WorkspaceDrawer must fetch /schedule-personal")
    assert.match(drawerSrc, /Promise\.allSettled/, "WorkspaceDrawer must use Promise.allSettled for graceful fallback")
    assert.match(drawerSrc, /data-testid="workspace-schedule-filter"/, "WorkspaceDrawer must render workspace-schedule-filter")
    assert.match(drawerSrc, /workspace-schedule-filter-all/, "WorkspaceDrawer must render all filter button")
    assert.match(drawerSrc, /workspace-schedule-filter-personal/, "WorkspaceDrawer must render personal filter button")
    assert.match(drawerSrc, /workspace-schedule-filter-agent/, "WorkspaceDrawer must render agent schedule filter button")
    assert.match(drawerSrc, /workspace-schedule-filter-group/, "WorkspaceDrawer must render group schedule filter button")
    assert.match(drawerSrc, /<WorkerPanel/, "WorkspaceDrawer must render live AI concurrent threads section")
    const workerPanelSrc = readFileSync(new URL("./WorkerPanel.tsx", import.meta.url), "utf8")
    assert.match(workerPanelSrc, /workspace-work-live-threads/, "WorkerPanel must carry the live AI concurrent threads section")
  })
})

describe("Workspace approval badge, popup button, icon-only controls, compact logo, and root redirect", () => {
  it("shows always-visible 1-click ShieldCheck approval buttons (amber when pending, neutral at zero)", () => {
    const htmlWithPending = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <MessengerView
          initialState={state()}
          initialChannelId="work"
          initialPendingDecisionsCount={3}
          disableStream
          now={now}
        />
      </I18nProvider>,
    )
    assert.match(htmlWithPending, /data-testid="workspace-drawer-toggle"/)
    assert.match(htmlWithPending, /data-testid="messenger-approval-badge-btn"/)
    assert.match(htmlWithPending, /data-testid="mobile-sidebar-approval-badge-btn"/)
    const pendingBtn = htmlWithPending.match(/<button[^>]*data-testid="messenger-approval-badge-btn"[^>]*>[\s\S]*?<\/button>/)?.[0] ?? ""
    assert.match(pendingBtn, /border-amber-600\/70/, "pending button must be amber highlighted")
    assert.match(pendingBtn, /<svg/, "ShieldCheck icon must render")
    assert.match(pendingBtn, />3</, "pending count must render")
    assert.match(pendingBtn, /h-7/, "button must be full-height like the WorkspaceDrawer toggle")
    const toggle = htmlWithPending.match(/<button[^>]*data-testid="workspace-drawer-toggle"[^>]*>[\s\S]*?<\/button>/)?.[0] ?? ""
    assert.doesNotMatch(toggle, /workspace-toggle-approval-badge/, "workspace toggle must not carry the approval badge")
    const sidebarBtn = htmlWithPending.match(/<button[^>]*data-testid="mobile-sidebar-workspace-btn"[^>]*>[\s\S]*?<\/button>/)?.[0] ?? ""
    assert.doesNotMatch(sidebarBtn, /mobile-sidebar-workspace-badge/, "mobile sidebar toggle must not carry the approval badge")

    const htmlWithZero = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <MessengerView
          initialState={state()}
          initialChannelId="work"
          initialPendingDecisionsCount={0}
          disableStream
          now={now}
        />
      </I18nProvider>,
    )
    assert.match(htmlWithZero, /data-testid="workspace-drawer-toggle"/)
    assert.match(
      htmlWithZero,
      /data-testid="messenger-approval-badge-btn"/,
      "messenger-approval-badge-btn must ALWAYS render, even when pendingDecisionsCount is 0",
    )
    assert.match(
      htmlWithZero,
      /data-testid="mobile-sidebar-approval-badge-btn"/,
      "mobile-sidebar-approval-badge-btn must ALWAYS render, even when pendingDecisionsCount is 0",
    )
    const zeroBtn = htmlWithZero.match(/<button[^>]*data-testid="messenger-approval-badge-btn"[^>]*>[\s\S]*?<\/button>/)?.[0] ?? ""
    assert.match(zeroBtn, /<svg/, "ShieldCheck icon must render at zero")
    assert.match(zeroBtn, /border-neutral-800/, "zero button must be neutral")
    assert.doesNotMatch(zeroBtn, />0</, "zero count must not render count clutter")
  })

  it("renders workspace-approval-popup-btn in open WorkspaceDrawer header with icon-only tabs and wires DecisionsDrawer popup", async () => {
    const { WorkspaceDrawer } = await import("./WorkspaceDrawer.tsx")
    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <WorkspaceDrawer
          tab="docs"
          onTabChange={() => {}}
          onClose={() => {}}
          pendingDecisionsCount={2}
          onOpenDecisionsPopup={() => {}}
        />
      </I18nProvider>,
    )
    assert.match(html, /data-testid="workspace-approval-popup-btn"/)
    assert.match(html, /data-testid="workspace-approval-popup-badge"[^>]*>2<\/span>/)

    // Icon-only tabs: visible label is sr-only, button has title and aria-label
    for (const tabId of ["docs", "schedule", "decisions", "work"]) {
      const btnMatch = html.match(new RegExp(`<button[^>]*data-testid="workspace-tab-${tabId}"[^>]*>[\\s\\S]*?<\\/button>`))
      assert.ok(btnMatch, `workspace-tab-${tabId} must render`)
      assert.match(btnMatch[0], /aria-label="/, `workspace-tab-${tabId} must have aria-label`)
      assert.match(btnMatch[0], /title="/, `workspace-tab-${tabId} must have title`)
      assert.match(btnMatch[0], /class="sr-only"/, `workspace-tab-${tabId} must hide text label with sr-only`)
    }

    // MessengerView wires DecisionsDrawer popup and refreshes via fetchDecisions
    const viewSrc = readFileSync(new URL("./MessengerView.tsx", import.meta.url), "utf8")
    assert.match(viewSrc, /<DecisionsDrawer\b/, "MessengerView must render DecisionsDrawer popup")
    assert.match(viewSrc, /onOpenDecisionsPopup=/, "MessengerView must pass onOpenDecisionsPopup to WorkspaceDrawer")
    assert.match(viewSrc, /fetchDecisions\(/, "MessengerView must refresh pending count via fetchDecisions()")
  })

  it("replaces sidebar 대화 title with compact brand icon, removes DecisionsBadge from Nav, and redirects / to /messages", async () => {
    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <MessengerView initialState={state()} initialChannelId="work" disableStream now={now} />
      </I18nProvider>,
    )
    assert.match(html, /data-testid="messenger-sidebar-brand-icon"/)
    assert.doesNotMatch(html, /data-testid="messenger-sidebar-title"[^>]*>대화<\/span>/)

    const navSrc = readFileSync(new URL("../components/Nav.tsx", import.meta.url), "utf8")
    assert.doesNotMatch(navSrc, /<DecisionsBadge\b/, "Nav.tsx must not render duplicate DecisionsBadge")

    const pageSrc = readFileSync(new URL("../page.tsx", import.meta.url), "utf8")
    assert.match(pageSrc, /redirect\(["']\/messages["']\)/, "root app/page.tsx must redirect to /messages")

    const { DEV_NAV_LINKS } = await import("../components/nav-tabs.ts")
    const overviewLink = DEV_NAV_LINKS.find((l) => l.labelKey === "nav.overview")
    assert.equal(overviewLink?.href, "/overview", "DEV_NAV_LINKS overview must point to /overview")
  })

  it("P0 묶음 A: MessengerView는 h-dvh 단일 헤더 + nav-settings-btn + settings-app-install-btn을 렌더링한다", () => {
    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <MessengerView initialState={state()} initialChannelId="work" disableStream now={now} />
      </I18nProvider>,
    )
    assert.match(html, /data-testid="messenger"[^>]*class="[^"]*\bh-dvh\b/, "MessengerView container must use h-dvh")
    assert.doesNotMatch(html, /calc\(100dvh-var\(--dashboard-nav-height/, "MessengerView must not subtract removed nav height")
    assert.match(html, /data-testid="nav-settings-btn"/, "MessengerView must render nav-settings-btn")

    const viewSrc = readFileSync(new URL("./MessengerView.tsx", import.meta.url), "utf8")
    assert.match(viewSrc, /data-testid="settings-app-install-btn"/, "Settings popover must include settings-app-install-btn")
  })

  it("P0 묶음 A: 스레드 내 특정 메시지 답글은 msg-reply-ref를 표시하고, 삭제된 보이스 메시지는 첨부/오디오를 숨긴다", () => {
    const parentMsg = {
      id: "m-reply-1",
      channel_id: "work",
      author_kind: "human" as const,
      author_id: "u1",
      author_name: "Alice",
      body: "스레드 안의 첫 답글",
      reply_to_id: "m-root",
      thread_root_id: "m-root",
      task_id: null,
      created_at: now.toISOString(),
      edited_at: null,
      deleted_at: null,
      reactions: [],
      attachments: [],
      approval: null,
    }
    const childReply = {
      ...parentMsg,
      id: "m-reply-2",
      body: "특정 메시지에 대한 답글",
      reply_to_id: "m-reply-1",
      thread_root_id: "m-root",
    }
    const htmlReply = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <MessageItem message={childReply} replyParent={parentMsg} now={now} />
      </I18nProvider>,
    )
    assert.match(htmlReply, /data-testid="msg-reply-ref"/, "스레드 내 특정 메시지 답글은 msg-reply-ref를 표시해야 한다")

    const deletedVoiceMsg = {
      ...parentMsg,
      id: "m-voice-del",
      body: "",
      deleted_at: now.toISOString(),
      attachments: [
        { id: "att-1", message_id: "m-voice-del", name: "voice.webm", mime: "audio/webm", size: 1234 },
      ],
    }
    const htmlDeleted = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <MessageItem message={deletedVoiceMsg} now={now} />
      </I18nProvider>,
    )
    assert.doesNotMatch(htmlDeleted, /data-testid="msg-audio-player"/, "삭제된 보이스 메시지는 오디오 플레이어를 숨겨야 한다")
    assert.doesNotMatch(htmlDeleted, /data-testid="msg-attachment"/, "삭제된 메시지는 첨부 링크를 숨겨야 한다")
  })
})

describe("P0 묶음 B: unread jump controls, PWA exit confirm modal, and push onboarding prompt", () => {
  it("renders floating unread jump controls when unread channels exist and hides when none", () => {
    const s = state()
    s.channels = s.channels.map((c, idx) => (idx === 0 ? { ...c, unread: 3 } : { ...c, unread: 0 }))
    const htmlWithUnread = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <MessengerView initialState={s} initialChannelId="work" disableStream now={now} />
      </I18nProvider>,
    )
    assert.ok(htmlWithUnread.includes('data-testid="unread-jump-controls"'), "must render unread-jump-controls")
    assert.ok(htmlWithUnread.includes('data-testid="unread-jump-prev"'), "must render unread-jump-prev")
    assert.ok(htmlWithUnread.includes('data-testid="unread-jump-next"'), "must render unread-jump-next")

    const sNone = state()
    sNone.channels = sNone.channels.map((c) => ({ ...c, unread: 0 }))
    const htmlNoUnread = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <MessengerView initialState={sNone} initialChannelId="work" disableStream now={now} />
      </I18nProvider>,
    )
    assert.ok(!htmlNoUnread.includes('data-testid="unread-jump-controls"'), "must hide unread-jump-controls when 0 unread")
  })

  it("renders pwa-exit-confirm-modal and pwa-push-onboarding-prompt when open", () => {
    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <MessengerView
          initialState={state()}
          initialChannelId="work"
          disableStream
          now={now}
          initialExitConfirmOpen
          initialPushPromptOpen
        />
      </I18nProvider>,
    )
    assert.ok(html.includes('data-testid="pwa-exit-confirm-modal"'), "must render pwa-exit-confirm-modal")
    assert.ok(html.includes("앱을 종료할까요?"), "exit modal must show confirmation message")
    assert.ok(html.includes('data-testid="pwa-push-onboarding-prompt"'), "must render pwa-push-onboarding-prompt")
    assert.ok(html.includes("알림 켜기"), "push prompt must show enable button")
    assert.ok(html.includes("나중에"), "push prompt must show later button")
  })
})

describe("WorkspaceDrawer schedule legend, spanning cells, milestone highlight, and list icon parity", () => {
  it("renders legend, spanning multi-day cells, selected day summary, and matching kind icons in calendar & list views", async () => {
    const { WorkspaceDrawer } = await import("./WorkspaceDrawer")
    const items = [
      { id: "c1", title: "전사 워크숍", startDate: "2026-12-06", endDate: "2026-12-08", category: "company" },
      { id: "m1", title: "v2 출시 마일스톤", startDate: "2026-12-06", kind: "milestone" },
      { id: "p1", title: "치과 검진", startDate: "2026-12-06", layer: "personal" as const },
    ]

    const htmlCal = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <WorkspaceDrawer
          tab="schedule"
          onTabChange={() => {}}
          onClose={() => {}}
          initialSelectedCalDate="2026-12-06"
          initialScheduleLayers={{ personal: true, milestone: true, agent: true, group: true }}
          initialData={{ schedule: items }}
        />
      </I18nProvider>,
    )

    assert.ok(htmlCal.includes('data-testid="workspace-schedule-legend"'), "legend must be rendered")
    assert.ok(htmlCal.includes("개인"), "legend must include personal label")
    assert.ok(htmlCal.includes("에이전트"), "legend must include agent label")
    assert.ok(htmlCal.includes("그룹"), "legend must include group label")
    assert.ok(htmlCal.includes("마일스톤"), "legend must include milestone label")

    assert.ok(htmlCal.includes('data-testid="workspace-cal-day-2026-12-06"'), "Dec 6 cell must exist")
    assert.ok(htmlCal.includes('data-testid="workspace-cal-day-2026-12-07"'), "Dec 7 cell must exist")
    assert.ok(htmlCal.includes('data-testid="workspace-cal-day-2026-12-08"'), "Dec 8 cell must exist")
    assert.ok(htmlCal.includes("전사 워크숍"), "calendar cell must show title preview for spanning event")

    assert.ok(htmlCal.includes('data-testid="workspace-schedule-selected-day"'), "selected day section must exist")
    assert.ok(
      htmlCal.includes("2026-12-06 (개인 1 · 에이전트 0 · 그룹 1 · 마일스톤 1)"),
      "selected day header must show kind count summary",
    )
    assert.ok(htmlCal.includes('data-schedule-kind="personal"'), "selected day list must render personal kind icon/badge")
    assert.ok(htmlCal.includes('data-schedule-kind="milestone"'), "selected day list must render milestone kind icon/badge")
    assert.ok(htmlCal.includes('data-schedule-kind="company"'), "selected day list must render company kind icon/badge")
    assert.ok(htmlCal.includes("12-06 ~ 12-08"), "spanning event must show MM-DD ~ MM-DD range")

    const htmlList = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <WorkspaceDrawer
          tab="schedule"
          onTabChange={() => {}}
          onClose={() => {}}
          initialScheduleViewMode="list"
          initialScheduleLayers={{ personal: true, milestone: true, agent: true, group: true }}
          initialData={{ schedule: items }}
        />
      </I18nProvider>,
    )

    assert.ok(htmlList.includes('data-testid="workspace-schedule-list"'), "list view must render workspace-schedule-list")
    assert.ok(htmlList.includes('data-schedule-kind="personal"'), "list view must render personal kind icon/badge")
    assert.ok(htmlList.includes('data-schedule-kind="milestone"'), "list view must render milestone kind icon/badge")
    assert.ok(htmlList.includes('data-schedule-kind="company"'), "list view must render company kind icon/badge")
    assert.ok(htmlList.includes("12-06 ~ 12-08"), "list view must show MM-DD ~ MM-DD span range")
    assert.ok(
      htmlList.indexOf("치과 검진") < htmlList.indexOf("v2 출시 마일스톤") &&
        htmlList.indexOf("v2 출시 마일스톤") < htmlList.indexOf("전사 워크숍"),
      "list view must sort personal -> milestone -> company",
    )
  })
})

describe("voice STT & TTS SSR rendering (Phase 1)", () => {
  it("Composer renders a single unified voice-record-btn without voice-stt-btn in both ko and en (no sm:hidden)", () => {
    const htmlKo = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <Composer placeholder="메시지 입력" onSend={async () => {}} onUpload={async () => ({ id: "a1", name: "a.webm", mime: "audio/webm", size: 10 })} />
      </I18nProvider>,
    )
    assert.ok(htmlKo.includes('data-testid="voice-record-btn"'), "single voice-record-btn must be rendered")
    assert.ok(!htmlKo.includes('data-testid="voice-stt-btn"'), "duplicate voice-stt-btn must not be rendered")
    assert.ok(!/data-testid="voice-record-btn"[^>]*sm:hidden/.test(htmlKo), "voice-record-btn must not have sm:hidden")
    assert.ok(htmlKo.includes("음성 입력"), "ko aria-label/title must be localized")

    const htmlKoNoUpload = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <Composer placeholder="메시지 입력" onSend={async () => {}} />
      </I18nProvider>,
    )
    assert.ok(htmlKoNoUpload.includes('data-testid="voice-record-btn"'), "single voice-record-btn must render even without onUpload for STT")
    assert.ok(!htmlKoNoUpload.includes('data-testid="voice-stt-btn"'), "voice-stt-btn must not render without onUpload")

    const htmlEn = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <Composer placeholder="Write a message" onSend={async () => {}} onUpload={async () => ({ id: "a1", name: "a.webm", mime: "audio/webm", size: 10 })} />
      </I18nProvider>,
    )
    assert.ok(htmlEn.includes('data-testid="voice-record-btn"'), "single voice-record-btn must render in en")
    assert.ok(!htmlEn.includes('data-testid="voice-stt-btn"'), "duplicate voice-stt-btn must not render in en")
    assert.ok(htmlEn.includes("Voice input"), "en aria-label/title must be localized")
  })

  it("MessageItem renders msg-tts-btn for non-deleted non-empty text and hides it for deleted or code-only messages", () => {
    const baseMsg = {
      id: "m-tts-1",
      channel_id: "ch1",
      author_id: "naia",
      author_kind: "agent" as const,
      author_name: "NAIA",
      body: "안녕하세요 **테스트** 메시지입니다.",
      created_at: "2026-12-06T10:00:00.000Z",
      edited_at: null,
      deleted_at: null,
      reply_to_id: null,
      thread_root_id: null,
      attachments: [],
      reactions: [],
      approval: null,
    }

    const htmlKo = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <MessageItem message={baseMsg} onReply={() => {}} />
      </I18nProvider>,
    )
    assert.ok(htmlKo.includes('data-testid="msg-tts-btn"'), "msg-tts-btn must render for normal message")
    assert.ok(htmlKo.includes("읽어주기"), "ko TTS label must be present")

    const htmlEn = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <MessageItem message={baseMsg} onReply={() => {}} />
      </I18nProvider>,
    )
    assert.ok(htmlEn.includes('data-testid="msg-tts-btn"'), "msg-tts-btn must render in en")
    assert.ok(htmlEn.includes("Read aloud"), "en TTS label must be present")

    const htmlDeleted = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <MessageItem message={{ ...baseMsg, deleted_at: "2026-12-06T10:05:00.000Z" }} onReply={() => {}} />
      </I18nProvider>,
    )
    assert.ok(!htmlDeleted.includes('data-testid="msg-tts-btn"'), "deleted message must not render msg-tts-btn")

    const htmlCodeOnly = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <MessageItem message={{ ...baseMsg, body: "```ts\nconst x = 1\n```" }} onReply={() => {}} />
      </I18nProvider>,
    )
    assert.ok(!htmlCodeOnly.includes('data-testid="msg-tts-btn"'), "code-only message must not render msg-tts-btn")
  })
})

describe("P0 mobile UX hotfix: settings rightmost, mobile workspace entry, sidebar relative", () => {
  it("exposes mobile-sidebar-workspace-btn, keeps workspace-drawer-toggle visible on mobile, and adds relative to sidebar", () => {
    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <MessengerView initialState={state()} initialChannelId="work" disableStream now={now} />
      </I18nProvider>,
    )
    assert.match(html, /data-testid="mobile-sidebar-workspace-btn"/, "sidebar must render mobile-sidebar-workspace-btn")
    const wsBtnMatch = html.match(/<button[^>]*data-testid="workspace-drawer-toggle"[^>]*>/)
    assert.ok(wsBtnMatch, "workspace-drawer-toggle must render")
    assert.doesNotMatch(wsBtnMatch[0], /\bhidden\s+sm:inline-flex\b/, "workspace-drawer-toggle must not hide on mobile")
    assert.match(wsBtnMatch[0], /\binline-flex\b/, "workspace-drawer-toggle must use inline-flex")

    const sidebarMatch = html.match(/<aside[^>]*data-testid="messenger-sidebar"[^>]*>/)
    assert.ok(sidebarMatch, "messenger-sidebar must render")
    assert.match(sidebarMatch[0], /\brelative\b/, "messenger-sidebar must have relative class for floating unread jump")
  })

  it("places nav-settings-btn at the rightmost (last) position in both sidebar actions and chat header", () => {
    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <MessengerView initialState={state()} initialChannelId="work" disableStream now={now} />
      </I18nProvider>,
    )
    const actionsIdx = html.indexOf('data-testid="messenger-sidebar-actions"')
    const notifyIdx = html.indexOf('data-testid="messenger-notify-btn"', actionsIdx)
    const sidebarSettingsIdx = html.indexOf('data-testid="nav-settings-btn"', actionsIdx)
    assert.ok(actionsIdx >= 0 && notifyIdx > actionsIdx && sidebarSettingsIdx > notifyIdx, "sidebar nav-settings-btn must appear after messenger-notify-btn (rightmost)")

    const mainIdx = html.indexOf('data-testid="messenger-main"')
    const moreIdx = html.indexOf('data-testid="mobile-header-more-btn"', mainIdx)
    const chatSettingsIdx = html.indexOf('data-testid="nav-settings-btn"', mainIdx)
    assert.ok(mainIdx >= 0 && moreIdx > mainIdx && chatSettingsIdx > moreIdx, "chat header nav-settings-btn must appear after mobile-header-more-btn (rightmost)")
  })

  it("wires mobile full-screen overlay classes for workspace drawer and unreadTargetSelector in MessengerView", () => {
    const viewSrc = readFileSync(new URL("./MessengerView.tsx", import.meta.url), "utf8")
    assert.match(viewSrc, /fixed inset-0 z-40 sm:static sm:inset-auto sm:z-auto/, "workspace drawer container must use mobile full-screen overlay classes")
    assert.match(viewSrc, /unreadTargetSelector\(target\)/, "jumpTo must use unreadTargetSelector(target)")
  })
})

describe("WorkspaceDrawer calendar week-row continuous span bars", () => {
  it("renders multi-day event as a single spanning bar inside workspace-cal-week-* with grid-column span", async () => {
    const { WorkspaceDrawer } = await import("./WorkspaceDrawer")
    const items = [
      { id: "span-ws", title: "전사 워크숍", startDate: "2026-12-07", endDate: "2026-12-09", category: "company" },
      { id: "single-p", title: "치과 검진", startDate: "2026-12-07", layer: "personal" as const },
    ]

    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <WorkspaceDrawer
          tab="schedule"
          onTabChange={() => {}}
          onClose={() => {}}
          initialSelectedCalDate="2026-12-07"
          initialScheduleLayers={{ personal: true, milestone: true, agent: true, group: true }}
          initialData={{ schedule: items }}
        />
      </I18nProvider>,
    )

    assert.ok(html.includes('data-testid="workspace-cal-week-0"'), "week 0 wrapper must exist")
    assert.ok(html.includes('data-testid="workspace-cal-week-1"'), "week 1 wrapper must exist")
    assert.ok(html.includes('data-testid="workspace-cal-span-span-ws"'), "spanning bar must have workspace-cal-span-<id>")
    assert.ok(html.includes('data-span-cols="3"'), "spanning bar must expose data-span-cols=3")
    assert.match(
      html,
      /data-testid="workspace-cal-span-span-ws"[^>]*style="[^"]*grid-column:\s*2\s*\/\s*span 3/,
      "spanning bar must position across columns 2 / span 3",
    )
    assert.ok(html.includes('data-testid="workspace-cal-day-2026-12-07"'), "day cell testid must be preserved")
    assert.ok(html.includes('data-testid="workspace-cal-badge-2026-12-07"'), "day badge testid must be preserved")
    assert.ok(html.includes('data-testid="workspace-cal-personal-dot-2026-12-07"'), "personal dot testid must be preserved")
  })

  it("MessengerView 사이드바에 가시적인 그룹 관리 링크와 그룹 수 배지가 렌더링된다", () => {
    const html = render(
      <I18nProvider initialLocale="ko">
        <MessengerView
          initialState={state()}
          initialChannelId="work"
          initialGroups={[
            {
              id: "g1",
              handle: "dev",
              name: "개발팀",
              created_at: 1000,
              has_docs_box: true,
              visibility: "open",
              master_agent_id: null,
              members: [],
            },
            {
              id: "g2",
              handle: "ops",
              name: "운영팀",
              created_at: 2000,
              has_docs_box: false,
              visibility: "open",
              master_agent_id: null,
              members: [],
            },
          ]}
          disableStream
          now={now}
        />
      </I18nProvider>,
    )
    assert.ok(html.includes('data-testid="sidebar-groups-nav-link"'), "sidebar groups nav link must render")
    assert.ok(html.includes('href="/messages/groups"'), "sidebar groups nav link must point to /messages/groups")
    assert.ok(html.includes("그룹 관리"), "sidebar groups nav link must display Korean label")
    assert.ok(html.includes('data-testid="sidebar-groups-count"'), "sidebar groups count badge must render when groups.length > 0")
    assert.ok(html.includes(">2<"), "sidebar groups count badge must display 2")
  })

  it("MessageItem: 하단 1줄 푸터(msg-footer) 안에 [액션 아이콘] -> [이모티콘 리액션] -> [댓글] 순서로 합쳐 렌더한다", () => {
    const msg = m("m-footer-1row", {
      body: "테스트 메시지입니다",
      reactions: [{ emoji: "👍", count: 1, mine: false }],
    })
    const html = render(
      <I18nProvider initialLocale="ko">
        <MessageItem
          message={msg}
          replyCount={3}
          viewerId="owner"
          viewerKind="human"
          onReact={() => {}}
          onReply={() => {}}
          onOpenThread={() => {}}
          onAddToSchedule={() => {}}
          onPin={() => {}}
          onEdit={() => {}}
          onDelete={() => {}}
          now={now}
        />
      </I18nProvider>,
    )

    const footerIdx = html.indexOf('data-testid="msg-footer"')
    const actionsIdx = html.indexOf('data-testid="msg-actions"')
    const reactionsIdx = html.indexOf('data-testid="msg-reactions"')
    const threadOpenIdx = html.indexOf('data-testid="msg-thread-open"')
    assert.ok(footerIdx >= 0, "msg-footer single-row wrapper must render")
    assert.ok(footerIdx < actionsIdx && actionsIdx < reactionsIdx && reactionsIdx < threadOpenIdx, "bottom row order must be msg-actions -> msg-reactions -> msg-thread-open inside msg-footer")

    const actionsTag = html.match(/<div[^>]*data-testid="msg-actions"[^>]*>/)?.[0] ?? ""
    assert.ok(actionsTag.length > 0, "msg-actions must render")
    assert.doesNotMatch(actionsTag, /\b(?:sm:)?absolute\b/, "msg-actions must never float absolute")
    assert.ok(actionsTag.includes("hidden") && actionsTag.includes("sm:flex"), "msg-actions keeps responsive visibility classes")

    for (const tid of [
      "msg-footer",
      "msg-reactions",
      "msg-thread-open",
      "msg-actions",
      "msg-reply",
      "msg-thread",
      "msg-add-schedule",
      "msg-tts-btn",
      "msg-pin",
      "msg-edit",
      "msg-delete",
    ]) {
      assert.ok(html.includes(`data-testid="${tid}"`), `must preserve data-testid="${tid}"`)
    }
  })
})

describe("remarkSafeBr 안전 <br> 줄바꿈 렌더", () => {
  const TABLE_WITH_BR = [
    "| 항목 | 설명 |",
    "|---|---|",
    "| 줄바꿈 | 첫째 줄<br>둘째 줄<br/>셋째 줄<BR />넷째 줄 |",
  ].join("\n")

  const CODE_WITH_BR = "인라인 `<br>` 보존\n\n```html\n<div><br></div>\n```"
  const UNSAFE_HTML = "안전 테스트 <script>alert(1)</script> 및 <img src=x onerror=alert(1)> 끝"

  const EXPECTED_BR_RE = /첫째 줄<br\s*\/>\n?둘째 줄<br\s*\/>\n?셋째 줄<br\s*\/>\n?넷째 줄/

  it("MessageBody: 표 셀 <br>/<br/>/<BR />를 <br/> 요소로 렌더하고 리터럴 &lt;br&gt;을 남기지 않는다", () => {
    const html = render(<MessageBody body={TABLE_WITH_BR} />)
    assert.match(html, EXPECTED_BR_RE, `expected <br/> elements in table cell, got: ${html}`)
    assert.ok(!html.includes("&lt;br&gt;") && !html.includes("&lt;br/&gt;") && !html.includes("&lt;BR /&gt;"))
  })

  it("MessageBody: 인라인 코드와 펜스 코드 블록 안의 <br>은 리터럴 텍스트로 유지한다", () => {
    const html = render(<MessageBody body={CODE_WITH_BR} />)
    assert.ok(html.includes("<code") && html.includes("&lt;br&gt;"), `inline/fenced code <br> must stay escaped, got: ${html}`)
    assert.ok(!html.includes("<code><br/></code>"), "inline code must not contain <br/> element")
    assert.ok(!html.includes("<pre><code") || !html.includes("<div><br/></div>"), "fenced code must not render <br/> element")
  })

  it("MessageBody: <script> 및 <img onerror> 등 비-<br> HTML은 여전히 이스케이프(무해화)된다", () => {
    const html = render(<MessageBody body={UNSAFE_HTML} />)
    assert.ok(!html.includes("<script>"), "raw <script> must not be rendered")
    assert.ok(!html.includes("<img "), "raw <img> must not be rendered")
    assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"))
    assert.ok(html.includes("&lt;img src=x onerror=alert(1)&gt;"))
  })

  it("MessageMarkdown(DocMarkdown), docs/DocMarkdown, PublishReview에서도 표 셀 <br> 렌더와 XSS 무해화가 동작한다", () => {
    const combined = `${TABLE_WITH_BR}\n\n${UNSAFE_HTML}`

    const msgDocHtml = render(
      <I18nProvider initialLocale="ko">
        <MessageDocMarkdown content={combined} sourceId="s1" path="a.md" />
      </I18nProvider>,
    )
    assert.match(msgDocHtml, EXPECTED_BR_RE)
    assert.ok(!msgDocHtml.includes("<script>") && !msgDocHtml.includes("<img "))

    const docsHtml = render(
      <I18nProvider initialLocale="ko">
        <DocsDocMarkdown content={combined} sourceId="s1" path="a.md" activeTab="developer" />
      </I18nProvider>,
    )
    assert.match(docsHtml, EXPECTED_BR_RE)
    assert.ok(!docsHtml.includes("<script>") && !docsHtml.includes("<img "))

    const publishHtml = render(
      <PublishReview
        preview={{
          ok: true,
          slug: "test-slug",
          review_id: "r1",
          revision_id: "rev-1",
          saved_revision: "rev-1",
          preview_hash: "h1",
          frontmatter: {},
          can_approve: false,
          assets: [],
          media_map: {},
          issues: [],
          previews: {
            blog: {
              ko: {
                site: "blog",
                language: "ko",
                title: "제목",
                summary: "요약",
                body: combined,
                targets: ["blog"],
                languages: { blog: ["ko"] },
                date: "2026-12-07",
                frontmatter: {},
                media_map: {},
              },
            },
          },
        }}
        view="blog:ko"
        onChangeView={() => {}}
        onReload={() => {}}
        onClose={() => {}}
        onApprove={() => {}}
      />,
    )
    assert.match(publishHtml, EXPECTED_BR_RE)
    assert.ok(!publishHtml.includes("<script>") && !publishHtml.includes("onerror="))
  })

  it("트림: (https://ax.nextain.io/d/4e3b56)과 및 한글 조사가 붙은 URL에서 )과 이하를 링크에서 분리한다", () => {
    const html = render(
      <MessageBody body="최신 5분 스크립트 정본(https://ax.nextain.io/d/4e3b56)과 1:1 동기화 완료 및 https://ax.nextain.io/d/4e3b56에서 확인 (균형 괄호 https://en.wikipedia.org/wiki/Foo_(bar) 유지)" />,
    )
    assert.ok(html.includes('href="https://ax.nextain.io/d/4e3b56"'), html)
    assert.ok(!html.includes('href="https://ax.nextain.io/d/4e3b56)'), html)
    assert.ok(!html.includes("4e3b56)%EA%B3%BC"), html)
    assert.ok(html.includes("</a>)과"), html)
    assert.ok(html.includes("</a>에서"), html)
    assert.ok(html.includes('href="https://en.wikipedia.org/wiki/Foo_(bar)"'), html)
  })
})

describe("Mobile Hands-Free Voice Mode SSR markup (v2.4)", () => {
  it("Composer renders 44x44px voice-record-btn and conditional voice-handsfree-btn", () => {
    const withoutHandsFree = renderToStaticMarkup(
      <Composer placeholder="메시지 입력" onSend={async () => {}} />,
    )
    assert.match(withoutHandsFree, /data-testid="voice-record-btn"[^>]*min-h-\[44px\] min-w-\[44px\]/)
    assert.doesNotMatch(withoutHandsFree, /data-testid="voice-handsfree-btn"/)

    const withHandsFree = renderToStaticMarkup(
      <Composer
        placeholder="메시지 입력"
        onSend={async () => {}}
        onOpenHandsFree={() => {}}
      />,
    )
    assert.match(withHandsFree, /data-testid="voice-handsfree-btn"[^>]*min-h-\[44px\] min-w-\[44px\]/)
  })

  it("HandsFreeVoiceOverlay renders dialog, 112px main button, distinct state labels, ko/en, and conditional fallback", () => {
    const listeningEmpty = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <HandsFreeVoiceOverlay
          scopeKey="ch-1:"
          activeChannelId="ch-1"
          scopeLabel="#나이아-adk"
          messages={[]}
          onSend={async () => {}}
          onClose={() => {}}
          initialState="LISTENING"
          initialBuffer=""
        />
      </I18nProvider>,
    )
    assert.match(listeningEmpty, /role="dialog"/)
    assert.match(listeningEmpty, /aria-modal="true"/)
    assert.match(listeningEmpty, /data-testid="handsfree-main-btn"[^>]*w-28 h-28/)
    assert.ok(listeningEmpty.includes("듣는 중 · 탭하여 일시정지"))

    const listeningWithBuf = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <HandsFreeVoiceOverlay
          scopeKey="ch-1:"
          activeChannelId="ch-1"
          scopeLabel="#나이아-adk"
          messages={[]}
          onSend={async () => {}}
          onClose={() => {}}
          initialState="LISTENING"
          initialBuffer="안녕하세요 긴 문장 테스트"
        />
      </I18nProvider>,
    )
    assert.ok(listeningWithBuf.includes("지금 전송"))
    assert.match(listeningWithBuf, /data-testid="handsfree-clear-btn"/)

    const speakingEn = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <HandsFreeVoiceOverlay
          scopeKey="ch-1:"
          activeChannelId="ch-1"
          scopeLabel="#naia-adk"
          messages={[]}
          onSend={async () => {}}
          onClose={() => {}}
          initialState="SPEAKING"
        />
      </I18nProvider>,
    )
    assert.ok(speakingEn.includes("Speaking · Tap to interrupt"))
    assert.doesNotMatch(speakingEn, /data-testid="handsfree-fallback-record-btn"/)

    const errorNoFallback = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <HandsFreeVoiceOverlay
          scopeKey="ch-1:"
          activeChannelId="ch-1"
          scopeLabel="#나이아-adk"
          messages={[]}
          onSend={async () => {}}
          onClose={() => {}}
          initialState="ERROR"
          initialError="마이크 오류"
        />
      </I18nProvider>,
    )
    assert.match(errorNoFallback, /data-testid="handsfree-error-banner"/)
    assert.doesNotMatch(errorNoFallback, /data-testid="handsfree-fallback-record-btn"/)
  })
})

describe("DocPreview binary asset rendering & multi-tenant team query", () => {
  it("renders PNG as <img> and PDF as <object> with fallback download link and appends &team= under TeamSlugContext", async () => {
    const { TeamSlugContext } = await import("../team/TeamSlugContext.tsx")

    const pngHtml = renderToStaticMarkup(
      <TeamSlugContext.Provider value="acme">
        <I18nProvider initialLocale="ko">
          <DocPreview
            docKey="/d/adk/assets/shot.png"
            onClose={() => {}}
            initial={{
              kind: "ready",
              source: "adk",
              path: "assets/shot.png",
              content: "",
              fileKind: "image",
            }}
          />
        </I18nProvider>
      </TeamSlugContext.Provider>,
    )
    assert.ok(pngHtml.includes('data-testid="doc-preview-image"'), "PNG should render doc-preview-image")
    assert.ok(
      pngHtml.includes('src="/api/portal/asset?source=adk&amp;path=assets%2Fshot.png&amp;team=acme"'),
      "PNG asset URL must include &team=acme",
    )
    assert.ok(!pngHtml.includes('data-testid="doc-preview-edit-btn"'), "Binary PNG should hide Edit button")

    const pdfHtml = renderToStaticMarkup(
      <TeamSlugContext.Provider value="acme">
        <I18nProvider initialLocale="ko">
          <DocPreview
            docKey="/d/adk/reports/spec.pdf"
            onClose={() => {}}
            initial={{
              kind: "ready",
              source: "adk",
              path: "reports/spec.pdf",
              content: "",
              fileKind: "pdf",
            }}
          />
        </I18nProvider>
      </TeamSlugContext.Provider>,
    )
    assert.ok(pdfHtml.includes('data-testid="doc-preview-pdf-container"'))
    assert.ok(
      pdfHtml.includes('data="/api/portal/asset?source=adk&amp;path=reports%2Fspec.pdf&amp;team=acme"'),
      "PDF object data URL must include &team=acme",
    )
    assert.ok(
      pdfHtml.includes('data-testid="doc-preview-pdf-download"'),
      "PDF object must include unsupported-browser fallback download link",
    )
    assert.ok(
      pdfHtml.includes('href="/api/portal/asset?source=adk&amp;path=reports%2Fspec.pdf&amp;download=1&amp;team=acme"'),
      "PDF fallback download link must include &download=1&team=acme",
    )
    assert.ok(!pdfHtml.includes('data-testid="doc-preview-edit-btn"'), "Binary PDF should hide Edit button")
  })

  it("DocPreview and WorkspaceDrawer render clickable document location breadcrumbs", async () => {
    const { TeamSlugContext } = await import("../team/TeamSlugContext.tsx")
    const { WorkspaceDrawer } = await import("./WorkspaceDrawer")

    const linkBreadcrumbHtml = renderToStaticMarkup(
      <TeamSlugContext.Provider value="acme">
        <I18nProvider initialLocale="ko">
          <DocPreview
            docKey="/d/adk/docs/business/edu/guide.md"
            onClose={() => {}}
            initial={{
              kind: "ready",
              source: "adk",
              path: "docs/business/edu/guide.md",
              content: "# Guide",
            }}
          />
        </I18nProvider>
      </TeamSlugContext.Provider>,
    )
    assert.ok(linkBreadcrumbHtml.includes('data-testid="doc-preview-breadcrumb"'), "DocPreview must render breadcrumb nav")
    assert.ok(linkBreadcrumbHtml.includes('data-testid="doc-preview-crumb-0"'), "DocPreview must render root source crumb")
    assert.ok(linkBreadcrumbHtml.includes('data-testid="doc-preview-crumb-2"'), "DocPreview must render parent folder crumb")
    assert.ok(
      linkBreadcrumbHtml.includes('href="/docs?tab=developer&amp;source=adk&amp;path=docs%2Fbusiness"'),
      "DocPreview folder crumb link must point to parent folder in /docs",
    )
    assert.ok(
      linkBreadcrumbHtml.includes('aria-current="page"') && linkBreadcrumbHtml.includes(">guide.md<"),
      "DocPreview breadcrumb must highlight current document",
    )

    const buttonBreadcrumbHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <DocPreview
          docKey="/d/adk/docs/business/guide.md"
          onClose={() => {}}
          onNavigateFolder={() => {}}
          initial={{
            kind: "ready",
            source: "adk",
            path: "docs/business/guide.md",
            content: "# Guide",
          }}
        />
      </I18nProvider>,
    )
    assert.ok(
      buttonBreadcrumbHtml.includes('<button type="button" data-testid="doc-preview-crumb-1"'),
      "DocPreview must render interactive button crumbs when onNavigateFolder is provided",
    )

    const drawerHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <WorkspaceDrawer
          tab="docs"
          onTabChange={() => {}}
          onClose={() => {}}
          initialData={{
            docs: {
              sources: [{ name: "adk", label: "ADK 문서" }],
              source: "adk",
              path: "docs/business/edu",
              folders: ["assets"],
              files: [{ name: "guide.md", path: "docs/business/edu/guide.md" }],
            },
          }}
        />
      </I18nProvider>,
    )
    assert.ok(drawerHtml.includes('data-testid="workspace-docs-breadcrumb"'), "WorkspaceDrawer must render folder breadcrumb nav")
    assert.ok(drawerHtml.includes('data-testid="workspace-docs-breadcrumb-up"'), "WorkspaceDrawer must render parent up button")
    assert.ok(drawerHtml.includes(">ADK 문서<") && drawerHtml.includes(">business<") && drawerHtml.includes(">edu<"))
    assert.ok(drawerHtml.includes('title="business"') && drawerHtml.includes('title="edu"'), "Truncated crumbs must include title tooltips")

    // Cross-tab & unclassified section resolution via resolveWorkspaceFolderTarget
    const { resolveWorkspaceFolderTarget } = await import("./WorkspaceDrawer")
    const unitSources = [
      {
        id: "adk",
        title: "ADK 문서",
        tree: [
          {
            name: "common",
            path: "common",
            type: "directory" as const,
            children: [{ name: "start.md", path: "common/start.md", type: "file" as const }],
          },
          {
            name: "brand-marketing",
            path: "brand-marketing",
            type: "directory" as const,
            children: [{ name: "tone.md", path: "brand-marketing/tone.md", type: "file" as const }],
          },
          {
            name: "misc",
            path: "misc",
            type: "directory" as const,
            children: [{ name: "notes.md", path: "misc/notes.md", type: "file" as const }],
          },
        ],
      },
    ]
    const units = [
      { id: "base", label: { ko: "기본", en: "Base" }, kind: "base" as const, docs: [{ source: "adk", path: "common" }] },
      { id: "marketing", label: { ko: "마케팅", en: "Marketing" }, kind: "department" as const, docs: [{ source: "adk", path: "brand-marketing" }] },
    ]
    const crossTab = resolveWorkspaceFolderTarget({
      sourceId: "adk",
      folderPath: "brand-marketing",
      tabSources: unitSources,
      units,
      currentTab: "base",
      locale: "ko",
    })
    assert.equal(crossTab.tabId, "marketing", "Cross-tab breadcrumb must switch to owning unit tab")
    assert.deepEqual(crossTab.drilldown, { sourceId: "adk", unclassified: false, path: "brand-marketing" })

    const unclassifiedTarget = resolveWorkspaceFolderTarget({
      sourceId: "adk",
      folderPath: "misc",
      tabSources: unitSources,
      units,
      currentTab: "marketing",
      locale: "ko",
    })
    assert.equal(unclassifiedTarget.tabId, "base", "Unclassified folder must route to base fallback unit")
    assert.deepEqual(unclassifiedTarget.drilldown, { sourceId: "adk", unclassified: true, path: "misc" })

    const rootTarget = resolveWorkspaceFolderTarget({
      sourceId: "adk",
      folderPath: "",
      tabSources: unitSources,
      units,
      currentTab: "marketing",
      locale: "ko",
    })
    assert.equal(rootTarget.drilldown, null, "Root folder must clear drilldown")

    // Nested binding ancestor folder (marketing binds docs/business/marketing; clicking ancestor docs/business)
    const nestedSources = [
      {
        id: "adk",
        title: "ADK 문서",
        tree: [
          {
            name: "docs",
            path: "docs",
            type: "directory" as const,
            children: [
              {
                name: "business",
                path: "docs/business",
                type: "directory" as const,
                children: [
                  {
                    name: "marketing",
                    path: "docs/business/marketing",
                    type: "directory" as const,
                    children: [{ name: "plan.md", path: "docs/business/marketing/plan.md", type: "file" as const }],
                  },
                ],
              },
            ],
          },
        ],
      },
    ]
    const nestedUnits = [
      { id: "marketing", label: { ko: "마케팅", en: "Marketing" }, kind: "department" as const, docs: [{ source: "adk", path: "docs/business/marketing" }] },
      { id: "base", label: { ko: "기본", en: "Base" }, kind: "base" as const, docs: [{ source: "adk", path: "common" }] },
    ]
    const ancestorTarget = resolveWorkspaceFolderTarget({
      sourceId: "adk",
      folderPath: "docs/business",
      tabSources: nestedSources,
      units: nestedUnits,
      currentTab: "marketing",
      locale: "ko",
    })
    assert.equal(ancestorTarget.tabId, "marketing", "Ancestor folder of nested binding must resolve to the tab whose tree retains it")
    assert.deepEqual(ancestorTarget.drilldown, { sourceId: "adk", unclassified: false, path: "docs/business" })

    const missingFolderTarget = resolveWorkspaceFolderTarget({
      sourceId: "adk",
      folderPath: "does/not/exist",
      tabSources: nestedSources,
      units: nestedUnits,
      currentTab: "marketing",
      locale: "ko",
    })
    assert.equal(missingFolderTarget.drilldown, null, "Non-existent folder must return drilldown=null instead of empty unrelated section")
  })
})
