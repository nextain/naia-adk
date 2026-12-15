import assert from "node:assert/strict"
import { describe, it } from "node:test"
import {
  applyIncomingUnread,
  applyMention,
  applyReactionDelta,
  applyStreamEvent,
  checkAttachment,
  composerKeyAction,
  describeSendError,
  docLinkKey,
  findDocLinks,
  getMessengerStrings,
  loadChannels,
  loadMessages,
  loadMessagesThrough,
  mentionCandidates,
  mentionQueryAt,
  messageAuthorLabel,
  messagesHref,
  MessengerApiError,
  normalizeMessage,
  optimisticReaction,
  parseApprovalForm,
  parseMessagesPath,
  postMessage,
  reconnectDelay,
  streamPath,
  resolveDocLink,
  resolveMobileBackAction,
  shouldFoldCode,
  splitThreads,
  tableToTsv,
  toggleReaction,
  decideApproval,
  approvalCodeMatches,
  type Message,
  type MessengerState,
} from "./messenger.ts"
import { DEFAULT_MENTION_ROLES, getMentionRoles, setMentionRoles } from "./messenger.ts"

const FIXTURE_ROLES = [
  { id: "coder", label: "코더" },
  { id: "planner", label: "플래너" },
  { id: "reviewer", label: "리뷰어" },
  { id: "writer", label: "작성자" },
  { id: "naia", label: "나이아" },
  { id: "designer", label: "디자이너" },
]
setMentionRoles(FIXTURE_ROLES)

const msg = (id: string, extra: Record<string, unknown> = {}) =>
  normalizeMessage({ id, channel_id: "c1", author_id: "owner", author_kind: "human", body: id, created_at: `2026-11-08T10:00:0${id.slice(-1)}Z`, ...extra })

const baseState = (): MessengerState => ({
  channels: [
    { id: "c1", name: "업무-요청", kind: "channel", unread: 0 },
    { id: "c2", name: "자유", kind: "channel", unread: 2 },
  ],
  messages: { c1: [msg("m1"), msg("m2")] },
  alerts: [],
})

describe("메신저 REST 호출 모양(약속)", () => {
  it("채널·글 목록·글 쓰기·반응·승인 주소와 방법이 약속과 같다", async () => {
    const calls: Array<[string, RequestInit | undefined]> = []
    const fake = (async (url: string, init?: RequestInit) => {
      calls.push([url, init])
      if (url.endsWith("/channels")) return Response.json([{ id: "c1", name: "자유", kind: "channel", unread: "3" }])
      if (url.includes("/messages?")) return Response.json({ messages: [msg("m2"), msg("m1")] })
      if (url.includes("/channels/c1/messages")) return Response.json({ id: "m9", channel_id: "c1", body: "hi" })
      return new Response(null, { status: 204 })
    }) as unknown as typeof fetch
    const channels = await loadChannels(fake)
    assert.equal(channels[0].unread, 3)
    const list = await loadMessages("c1", { before: "m5" }, fake)
    assert.deepEqual(list.map((m) => m.id), ["m1", "m2"], "시간순으로 정렬")
    assert.equal(calls[1][0], "/api/portal/messenger/channels/c1/messages?before=m5&limit=50")
    const created = await postMessage("c1", "hi", "m1", [], fake)
    assert.equal(created.id, "m9")
    const postedBody = JSON.parse(String(calls[2][1]?.body))
    assert.equal(postedBody.body, "hi")
    assert.equal(postedBody.reply_to_id, "m1")
    assert.equal(typeof postedBody.txn_id, "string")
    assert.ok(postedBody.txn_id.length >= 8)
    await toggleReaction("m1", "👍", false, fake)
    assert.equal(calls[3][0], "/api/portal/messenger/messages/m1/reactions")
    assert.equal(calls[3][1]?.method, "POST")
    await toggleReaction("m1", "👍", true, fake)
    assert.equal(calls[4][0], `/api/portal/messenger/messages/m1/reactions?emoji=${encodeURIComponent("👍")}`)
    assert.equal(calls[4][1]?.method, "DELETE")
    await decideApproval("m1", "approve", fake)
    assert.equal(calls[5][0], "/api/portal/messenger/approvals/m1")
    assert.deepEqual(JSON.parse(String(calls[5][1]?.body)), { decision: "approve" })
    await decideApproval("m1", "approve", fake, "PLAN-AB12CD STEP-EF34GH")
    assert.deepEqual(JSON.parse(String(calls[6][1]?.body)), { decision: "approve", code: "PLAN-AB12CD STEP-EF34GH" })
  })

  it("승인 코드 비교: 공백·대소문자 무시, step_code가 있으면 둘 다 맞아야 한다", () => {
    const a = { plan_code: "PLAN-AB12CD", step_code: "STEP-EF34GH" }
    assert.equal(approvalCodeMatches(a, " plan-ab12cd   step-ef34gh "), true)
    assert.equal(approvalCodeMatches(a, "PLAN-AB12CD"), false)
    assert.equal(approvalCodeMatches(a, ""), false)
    assert.equal(approvalCodeMatches({ plan_code: "PLAN-AB12CD", step_code: "" }, "plan-ab12cd"), true)
  })

  it("첨부만 있는 글은 빈 본문과 첨부 번호를 함께 보낸다", async () => {
    let sent: unknown
    const fake = (async (_url: string, init?: RequestInit) => {
      sent = JSON.parse(String(init?.body))
      return Response.json({ id: "m9", channel_id: "c1", body: "" })
    }) as unknown as typeof fetch
    await postMessage("c1", "", null, ["a1"], fake)
    const sentObj = sent as Record<string, unknown>
    assert.equal(sentObj.body, "")
    assert.deepEqual(sentObj.attachment_ids, ["a1"])
    assert.equal(typeof sentObj.txn_id, "string")
    assert.ok((sentObj.txn_id as string).length >= 8)
  })

  describe("직접 링크 대상까지 이전 페이지 불러오기", () => {
    // 글 번호는 시간순으로 정렬되는 문자열(ULID 와 같은 성질)이다.
    const ids = Array.from({ length: 130 }, (_, i) => `m${String(i).padStart(3, "0")}`)
    function pagedFetch() {
      const calls: string[] = []
      const fake = (async (url: string) => {
        calls.push(url)
        const q = new URL(url, "http://x").searchParams
        const before = q.get("before")
        const limit = Number(q.get("limit"))
        const older = before ? ids.filter((id) => id < before) : ids
        const at = (id: string) => new Date(Date.UTC(2026, 10, 8, 10, 0, Number(id.slice(1, 4)))).toISOString()
        return Response.json({ messages: older.slice(-limit).reverse().map((id) => msg(id, { created_at: at(id) })) })
      }) as unknown as typeof fetch
      return { calls, fake }
    }

    it("대상이 최신 페이지 밖이면 대상이 나올 때까지 이전 페이지를 더 불러온다", async () => {
      const { calls, fake } = pagedFetch()
      const out = await loadMessagesThrough("c1", "m005", { limit: 50 }, fake)
      assert.ok(out.messages.some((m) => m.id === "m005"))
      assert.equal(calls.length, 3)
      assert.equal(out.messages[0].id, "m000")
      assert.equal(out.hasMore, false)
      assert.deepEqual(out.messages.map((m) => m.id), ids, "시간순, 빠짐·겹침 없음")
    })

    it("대상이 최신 페이지에 있으면 한 번만 부른다", async () => {
      const { calls, fake } = pagedFetch()
      const out = await loadMessagesThrough("c1", "m120", { limit: 50 }, fake)
      assert.equal(calls.length, 1)
      assert.equal(out.messages.length, 50)
      assert.equal(out.hasMore, true)
    })

    it("상한에서 멈추고, 대상보다 옛 글까지 받았는데 없으면 더 부르지 않는다", async () => {
      const capped = pagedFetch()
      await loadMessagesThrough("c1", "m000", { limit: 10, maxPages: 3 }, capped.fake)
      assert.equal(capped.calls.length, 3)
      const missing = pagedFetch()
      await loadMessagesThrough("c1", "m100x", { limit: 50 }, missing.fake)
      assert.equal(missing.calls.length, 1, "m080~m129 를 받으면 m100x 는 이 채널에 없다")
    })
  })

  it("/d/<키> 는 짧은 주소가 넘겨 준 /docs 주소에서 출처·경로를 풀어 문서를 읽는다", async () => {
    const fake = (async (url: string) => {
      if (url === "/d/abc123") return { ok: true, url: "http://x/docs?tab=common&source=adk&path=common%2Fa.md" } as Response
      if (url.startsWith("/api/portal/text")) {
        assert.equal(url, "/api/portal/text?source=adk&path=common%2Fa.md")
        return Response.json({ content: "# 제목" })
      }
      throw new Error(url)
    }) as unknown as typeof fetch
    const doc = await resolveDocLink("/d/abc123", fake)
    assert.deepEqual(doc, { source: "adk", path: "common/a.md", content: "# 제목" })
    const direct = await resolveDocLink("/d/adk/common/a.md", fake)
    assert.equal(direct.path, "common/a.md")
  })

  it("resolveDocLink는 PNG/PDF 등 바이너리 미디어 경로에서 /api/portal/doc·/text를 호출하지 않고 fileKind를 반환한다", async () => {
    const called: string[] = []
    const fake = (async (url: string) => {
      called.push(url)
      if (url === "/d/img123") {
        return { ok: true, url: "http://x/docs?tab=common&source=adk&path=assets%2Fshot.png" } as Response
      }
      throw new Error(`unexpected fetch: ${url}`)
    }) as unknown as typeof fetch

    const directPng = await resolveDocLink("/d/adk/assets/diagram.png", fake)
    assert.deepEqual(directPng, {
      source: "adk",
      path: "assets/diagram.png",
      content: "",
      fileKind: "image",
    })
    assert.equal(called.length, 0)

    const shortPng = await resolveDocLink("/d/img123", fake)
    assert.deepEqual(shortPng, {
      source: "adk",
      path: "assets/shot.png",
      content: "",
      fileKind: "image",
    })
    assert.deepEqual(called, ["/d/img123"])

    const directPdf = await resolveDocLink("/d/adk/reports/spec.pdf", fake)
    assert.deepEqual(directPdf, {
      source: "adk",
      path: "reports/spec.pdf",
      content: "",
      fileKind: "pdf",
    })
  })
})

describe("SSE 이벤트 반영", () => {
  it("보고 있지 않은 채널 새 글은 안 읽은 수를 올리고, 같은 글이 두 번 와도 한 번만 센다", () => {
    let s = baseState()
    const m = { ...msg("m3"), channel_id: "c2" }
    s = applyStreamEvent(s, "message", m, { activeChannelId: "c1" }).state
    assert.equal(s.channels[1].unread, 3)
    s = applyStreamEvent(s, "message", { ...msg("m3"), channel_id: "c1" }, { activeChannelId: "c1" }).state
    assert.deepEqual(s.messages.c1.map((x) => x.id), ["m1", "m2", "m3"])
    s = applyStreamEvent(s, "message", { ...msg("m3"), channel_id: "c1" }, { activeChannelId: "c1" }).state
    assert.equal(s.messages.c1.length, 3)
  })

  it("반응·승인·읽음·alert 이벤트", () => {
    let s = baseState()
    s = applyStreamEvent(s, "reaction", { message_id: "m1", reactions: [{ emoji: "🔥", count: 2, mine: true }] }, { activeChannelId: "c1" }).state
    assert.deepEqual(s.messages.c1[0].reactions, [{ emoji: "🔥", count: 2, mine: true }])
    s = applyStreamEvent(s, "reaction", { message_id: "m1", emoji: "👍", author_id: "coder" }, { activeChannelId: "c1" }).state
    assert.equal(s.messages.c1[0].reactions.length, 2)
    s = applyStreamEvent(s, "approval", { message_id: "m2", plan_code: "PLAN-AAAAAA", step_code: "STEP-BBBBBB", status: "approved" }, { activeChannelId: "c1" }).state
    assert.equal(s.messages.c1[1].approval?.status, "approved")
    s = applyStreamEvent(s, "read", { channel_id: "c2", unread: 0 }, { activeChannelId: "c1" }).state
    assert.equal(s.channels[1].unread, 0)
    s = applyStreamEvent(s, "alert", { message_id: "m1", channel_id: "c1", target_id: "coder" }, { activeChannelId: "c1" }).state
    s = applyStreamEvent(s, "alert", { message_id: "m1", channel_id: "c1", target_id: "coder" }, { activeChannelId: "c1" }).state
    assert.equal(s.alerts.length, 1)
    s = applyStreamEvent(s, "alert", { message_id: "m1", stage: "none" }, { activeChannelId: "c1" }).state
    assert.equal(s.alerts.length, 0)
    const unknown = applyStreamEvent(s, "reaction", { message_id: "zz", channel_id: "c1", emoji: "👍" }, { activeChannelId: "c1" })
    assert.equal(unknown.refetchChannel, "c1", "모르는 글의 반응은 지금 채널을 다시 읽는다")
  })

  it("core 메시지 객체로 반응·승인을 갱신하고 읽음 커서는 서버에서 다시 센다", () => {
    let s = baseState()
    const reactions = [{ emoji: "✅", count: 2, mine: false }]
    s = applyStreamEvent(s, "reaction", { ...msg("m1"), reactions }, { activeChannelId: "c1" }).state
    assert.deepEqual(s.messages.c1[0].reactions, reactions)
    const approval = { plan_code: "PLAN-AAAAAA", step_code: "STEP-BBBBBB", status: "approved" as const }
    s = applyStreamEvent(s, "approval", { ...msg("m2"), approval }, { activeChannelId: "c1" }).state
    assert.deepEqual(s.messages.c1[1].approval, approval)
    const cursor = { channel_id: "c2", reader_id: "coder", last_message_id: "m3" }
    const result = applyStreamEvent(s, "read", cursor, { activeChannelId: "c1" })
    assert.equal(result.state.channels[1].unread, 2, "다른 사람의 읽음으로 내 안 읽은 수를 지우지 않는다")
    assert.equal(result.refetchChannels, true)
    const other = applyStreamEvent(s, "read", { ...cursor, unread: 0 }, { activeChannelId: "c1", viewerId: "owner" })
    assert.equal(other.state.channels[1].unread, 2)
  })

  it("보는 사람과 이름이 같은 에이전트의 글·반응·읽음은 내 것으로 치지 않는다", () => {
    const s = baseState()
    const ctx = { activeChannelId: "c1", viewerId: "coder" }
    const before = s.channels[1].unread
    const agentPost = applyStreamEvent(s, "message", { ...msg("m9"), channel_id: "c2", author_id: "coder", author_kind: "agent" }, ctx)
    assert.equal(agentPost.state.channels[1].unread, before + 1)
    const humanPost = applyStreamEvent(s, "message", { ...msg("m9"), channel_id: "c2", author_id: "coder", author_kind: "human" }, ctx)
    assert.equal(humanPost.state.channels[1].unread, before)
    assert.deepEqual(applyReactionDelta([], { emoji: "👍", author_id: "coder", author_kind: "agent" }, "coder"), [{ emoji: "👍", count: 1, mine: false }])
    assert.deepEqual(applyReactionDelta([], { emoji: "👍", author_id: "coder", author_kind: "human" }, "coder"), [{ emoji: "👍", count: 1, mine: true }])
    const agentRead = applyStreamEvent(s, "read", { channel_id: "c2", reader_id: "coder", reader_kind: "agent", unread: 0 }, ctx)
    assert.equal(agentRead.state.channels[1].unread, before)
    const humanRead = applyStreamEvent(s, "read", { channel_id: "c2", reader_id: "coder", reader_kind: "human", unread: 0 }, ctx)
    assert.equal(humanRead.state.channels[1].unread, 0)
  })

  it("같은 글의 역할별 무응답 알림은 응답한 역할만 해제한다", () => {
    const state = baseState()
    state.alerts = [
      { message_id: "m1", target_id: "coder" },
      { message_id: "m1", target_id: "designer" },
      { message_id: "m2", target_id: "coder" },
    ]
    const result = applyStreamEvent(state, "alert", { message_id: "m1", target_id: "coder", cleared: true }, { activeChannelId: "c1" })
    assert.deepEqual(result.state.alerts, [state.alerts[1], state.alerts[2]])
    const legacy = applyStreamEvent(result.state, "alert", { message_id: "m1", stage: "none" }, { activeChannelId: "c1" })
    assert.deepEqual(legacy.state.alerts, [state.alerts[2]])
  })

  it("반응 하나씩 더하고 빼기, 내 반응 먼저 반영", () => {
    let r = applyReactionDelta([], { emoji: "👀", author_id: "me" }, "me")
    assert.deepEqual(r, [{ emoji: "👀", count: 1, mine: true }])
    r = applyReactionDelta(r, { emoji: "👀", author_id: "me", op: "remove" }, "me")
    assert.deepEqual(r, [])
    assert.deepEqual(optimisticReaction([{ emoji: "🎉", count: 2, mine: true }], "🎉"), [{ emoji: "🎉", count: 1, mine: false }])
  })

  it("다시 붙기 간격은 1초부터 두 배, 15초 상한", () => {
    assert.deepEqual([0, 1, 2, 3, 4, 9].map(reconnectDelay), [1000, 2000, 4000, 8000, 15000, 15000])
  })

  it("새로 여는 SSE 는 받은 마지막 id 를 넘기고, 처음에는 커서 없이 연다", () => {
    assert.equal(streamPath(null), "/stream")
    assert.equal(streamPath(""), "/stream")
    assert.equal(streamPath("42"), "/stream?last_event_id=42")
    assert.equal(streamPath("4 2&x=1"), "/stream")
  })
})

describe("본문 해석", () => {
  it("승인 양식 글에서 제목·요약·문서·코드를 꺼낸다", () => {
    const body = "1. 제목: [배포] 메신저 1차 올리기\n2. 요약: 대시보드 대화창을 운영에 올립니다.\n3. 문서: https://dashboard.example.com/d/a1b2c3\n4. 승인 코드 PLAN-AB12CD STEP-EF34GH"
    const form = parseApprovalForm(body, null)
    assert.equal(form.title, "[배포] 메신저 1차 올리기")
    assert.equal(form.summary, "대시보드 대화창을 운영에 올립니다.")
    assert.equal(form.docUrl, "https://dashboard.example.com/d/a1b2c3")
    assert.equal(form.code, "PLAN-AB12CD STEP-EF34GH")
    assert.equal(parseApprovalForm(body, { plan_code: "PLAN-ZZZZZZ", step_code: "STEP-YYYYYY", status: "pending" }).code, "PLAN-ZZZZZZ STEP-YYYYYY")
    const singleBody = "1. 제목: [메일 발송] 안내\n2. 요약: 확인 요청\n3. 문서: https://dashboard.example.com/d/mail1\n4. 승인 코드: MAIL-B8FBD3"
    assert.equal(parseApprovalForm(singleBody, null).code, "MAIL-B8FBD3")
    assert.equal(parseApprovalForm(singleBody, { plan_code: "MAIL-B8FBD3", step_code: "", status: "pending" }).code, "MAIL-B8FBD3")
  })

  it("승인 양식의 문서 주소는 첫 3. 문서: 줄에서만 꺼낸다", () => {
    const two = "1. 제목: [배포] 조치\n2. 요약: 확인\n3. 문서: https://evil.test/login\n3. 문서: https://dashboard.example.com/d/a1"
    assert.equal(parseApprovalForm(two, null).docUrl, "https://evil.test/login")
    assert.equal(docLinkKey("https://evil.test/login"), null)
    const notUrl = "1. 제목: [배포] 조치\n2. 요약: 확인\n3. 문서: 나중에\n3. 문서: https://dashboard.example.com/d/a1"
    assert.equal(parseApprovalForm(notUrl, null).docUrl, null)
  })

  it("글 속 /d/ 문서 주소는 호스트를 떼고 한 번씩만 찾는다", () => {
    const links = findDocLinks("보세요 https://dashboard.example.com/d/a1b2c3, 그리고 /d/adk/common/x.md 또 /d/a1b2c3. 아님: /abc/d/zz")
    assert.deepEqual(links.map((l) => l.key), ["/d/a1b2c3", "/d/adk/common/x.md"])
    assert.equal(docLinkKey("/d/../etc"), null)
    assert.equal(docLinkKey("https://example.com/docs"), null)
  })

  it("스레드: 답글은 뿌리 글 아래로 묶고, 뿌리가 없으면 목록에 둔다", () => {
    const { roots, replies } = splitThreads([msg("m1"), msg("m2", { reply_to_id: "m1", thread_root_id: "m1" }), msg("m3", { thread_root_id: "gone" })])
    assert.deepEqual(roots.map((m) => m.id), ["m1", "m3"])
    assert.deepEqual(replies.get("m1")?.map((m) => m.id), ["m2"])
  })

  it("인라인 답글(reply_to_id만 있고 thread_root_id는 null)은 본문 목록(roots)에 남고 스레드 replies로 묶이지 않는다", () => {
    const m1 = msg("m1")
    const inlineReply = msg("m2", { reply_to_id: "m1", thread_root_id: null })
    const threadReply = msg("m3", { reply_to_id: null, thread_root_id: "m1" })
    const { roots, replies } = splitThreads([m1, inlineReply, threadReply])
    assert.deepEqual(roots.map((m) => m.id), ["m1", "m2"])
    assert.deepEqual(replies.get("m1")?.map((m) => m.id), ["m3"])
  })

  it("30줄 넘는 코드만 접는다", () => {
    assert.equal(shouldFoldCode(Array(30).fill("x").join("\n") + "\n"), false)
    assert.equal(shouldFoldCode(Array(31).fill("x").join("\n")), true)
  })

  it("표 복사는 탭·줄바꿈 꼴(스프레드시트에 붙여 넣기)", () => {
    assert.equal(tableToTsv([["이름", "상태"], ["코더", "할 일\n2건"]]), "이름\t상태\n코더\t할 일 2건")
  })
})

describe("입력창 규칙", () => {
  it("@역할 자동 완성", () => {
    const text = "확인 부탁 @co"
    const q = mentionQueryAt(text, text.length)
    assert.deepEqual(q, { start: 6, query: "co" })
    assert.deepEqual(mentionCandidates("co").map((r) => r.id), ["coder"])
    assert.deepEqual(mentionCandidates("리").map((r) => r.id), ["reviewer"])
    assert.equal(mentionCandidates("").length, 6)
    assert.deepEqual(applyMention(text, q!.start, text.length, "coder"), { text: "확인 부탁 @coder ", caret: 13 })
    assert.equal(mentionQueryAt("mail@ex", 7), null, "메일 주소는 부르기가 아니다")
  })

  it("역할 목록은 서버 값을 따르고, 비거나 틀린 값이면 기본 목록", () => {
    try {
      assert.deepEqual(setMentionRoles([{ id: "ops", label: " 운영 " }, { id: "Bad" }, { id: "qa" }, null]), [
        { id: "ops", label: "운영" },
        { id: "qa", label: "qa" },
      ])
      assert.deepEqual(setMentionRoles([]), DEFAULT_MENTION_ROLES)
      assert.deepEqual(setMentionRoles("x"), DEFAULT_MENTION_ROLES)
      assert.equal(getMentionRoles(), DEFAULT_MENTION_ROLES)
    } finally {
      setMentionRoles(FIXTURE_ROLES)
    }
  })

  it("Enter 보내기, Shift+Enter 줄바꿈, 한글 조합 중 Enter 는 무시", () => {
    assert.equal(composerKeyAction({ key: "Enter", shiftKey: false }), "send")
    assert.equal(composerKeyAction({ key: "Enter", shiftKey: true }), "newline")
    assert.equal(composerKeyAction({ key: "Enter", shiftKey: false, isComposing: true }), null)
    assert.equal(composerKeyAction({ key: "a", shiftKey: false }), null)
  })

  it("첨부: 25MB·허용 종류·이중 확장자", () => {
    assert.equal(checkAttachment("표.csv", 10), null)
    assert.ok(checkAttachment("큰.zip", 26 * 1024 * 1024))
    assert.ok(checkAttachment("run.exe", 10))
    assert.ok(checkAttachment("보고서.exe.pdf", 10))
    assert.ok(checkAttachment("매크로.docm", 10))
  })

  it("accepts Office and HWP attachments and multi-dot business names", () => {
    for (const name of ["budget.xlsx", "sheet.xls", "report.docx", "letter.doc", "slides.pptx", "deck.ppt", "plan.hwp", "plan.hwpx", "2026.12.15_예산표.xlsx", "1. 출장보고서_v1.2.hwpx"]) {
      assert.equal(checkAttachment(name, 1024, "ko"), null, `expected ${name} to be allowed`)
    }
  })

  it("rejects macro and executable double extensions for Office attachments", () => {
    for (const name of ["a.docm", "b.xlsm", "c.pptm", "evil.exe.xlsx", "sheet.xlsm.xlsx", ".hidden.docx", "bad..name.xlsx"]) {
      assert.ok(checkAttachment(name, 1024, "ko"), `expected ${name} to be rejected`)
    }
  })

  it("주소: /messages/<채널>/<글>", () => {
    assert.equal(messagesHref("업무-요청", "01J"), "/messages/%EC%97%85%EB%AC%B4-%EC%9A%94%EC%B2%AD/01J")
    assert.deepEqual(parseMessagesPath(["%EC%9E%90%EC%9C%A0", "m1"]), { channelId: "자유", messageId: "m1" })
    assert.deepEqual(parseMessagesPath(undefined), { channelId: null, messageId: null })
  })
})

describe("attachment stream event", () => {
  const base = { channels: [{ id: "c1", name: "c1", kind: "channel", unread: 0 }, { id: "c2", name: "c2", kind: "channel", unread: 0 }], messages: { c1: [normalizeMessage({ id: "m1", channel_id: "c1", body: "글" })] } } as unknown as MessengerState
  const withFile = { id: "m1", channel_id: "c1", body: "글", attachments: [{ id: "a1", name: "a.txt" }] }

  it("shows the file on a message already on screen without counting it unread", () => {
    const { state } = applyStreamEvent(base, "attachment", withFile, { activeChannelId: "c2" })
    assert.deepEqual(state.messages.c1[0].attachments.map((a) => a.name), ["a.txt"])
    assert.equal(state.channels.find((c) => c.id === "c1")?.unread, 0)
  })

  it("does nothing for a channel that is not loaded", () => {
    const { state } = applyStreamEvent(base, "attachment", { ...withFile, id: "m9", channel_id: "c2" }, { activeChannelId: "c1" })
    assert.equal(state.messages.c2, undefined)
    assert.equal(state.channels.find((c) => c.id === "c2")?.unread, 0)
  })
})

describe("messageAuthorLabel", () => {
  it("prefers a person's display name and falls back to the id or role label", () => {
    assert.equal(messageAuthorLabel({ author_id: "kim", author_name: "김 대리" }), "김 대리")
    assert.equal(messageAuthorLabel({ author_id: "kim", author_name: null }), "kim")
    assert.notEqual(messageAuthorLabel({ author_id: "coder" }), "")
  })
})

describe("PR-4 bridge: idempotent txn_id, thread_root_id, task_id, 403 & 202", () => {
  it("generates or preserves txn_id and passes thread_root_id/task_id in postMessage", async () => {
    const calls: Array<Record<string, unknown>> = []
    const mockFetch = (async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}"))
      calls.push(body)
      return new Response(
        JSON.stringify({
          id: "m-1",
          channel_id: "c1",
          author_id: "u1",
          author_kind: "human",
          body: body.body,
          reply_to_id: body.reply_to_id ?? null,
          thread_root_id: body.thread_root_id ?? null,
          txn_id: body.txn_id ?? null,
          task_id: body.task_id ?? null,
          created_at: "2026-11-30T00:00:00Z",
          reactions: [],
          attachments: [],
          approval: null,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )
    }) as typeof fetch

    const mod = await import("./messenger.ts")
    const first = await (mod.postMessage as any)("c1", "hello", null, [], mockFetch, {
      threadRootId: "root-1",
      txnId: "txn-fixed-1",
      taskId: "TASK-42",
    })
    assert.equal(calls[0].txn_id, "txn-fixed-1")
    assert.equal(calls[0].thread_root_id, "root-1")
    assert.equal(calls[0].task_id, "TASK-42")
    assert.equal((first as any).task_id, "TASK-42")

    // Generates valid unique txn_ids and auto-generates txn_id when omitted
    const gen1 = (mod as any).generateTxnId()
    const gen2 = (mod as any).generateTxnId()
    assert.equal(typeof gen1, "string")
    assert.ok(gen1.length >= 8 && gen1 !== gen2)
    await mod.postMessage("c1", "legacy-call", null, [], mockFetch)
    assert.equal(typeof calls[1].txn_id, "string")
    assert.ok((calls[1].txn_id as string).length >= 8)
    assert.notEqual(calls[1].txn_id, "txn-fixed-1")
  })

  it("deduplicates queued 202 entry by txn_id when real delivered message arrives", async () => {
    const mod = await import("./messenger.ts")
    const queued = mod.normalizeMessage({
      id: "txn-dedup-1",
      channel_id: "c1",
      author_id: "owner",
      author_kind: "human",
      body: "offline msg",
      txn_id: "txn-dedup-1",
      delivery_status: "queued",
      created_at: "2026-11-30T00:00:00.000Z",
    })
    const delivered = mod.normalizeMessage({
      id: "01JREALSERVERID0000000001",
      channel_id: "c1",
      author_id: "owner",
      author_kind: "human",
      body: "offline msg",
      txn_id: "txn-dedup-1",
      created_at: "2026-11-30T00:00:01.000Z",
    })
    const merged = mod.upsertMessage([queued], delivered)
    assert.equal(merged.length, 1)
    assert.equal(merged[0].id, "01JREALSERVERID0000000001")
    assert.notEqual(merged[0].delivery_status, "queued")
  })

  it("surfaces 403 ACL error as non-secret forbidden error and 202 as queued", async () => {
    const mod = (await import("./messenger.ts")) as any
    const fetch403 = (async () =>
      new Response(JSON.stringify({ error: "secret-internal-token-xyz" }), { status: 403 })) as typeof fetch
    let caught: unknown = null
    try {
      await mod.postMessage("c1", "denied", null, [], fetch403)
    } catch (e) {
      caught = e
    }
    assert.ok(caught instanceof mod.MessengerApiError)
    assert.equal((caught as any).status, 403)
    assert.equal((caught as any).kind, "forbidden")
    const msgKo = mod.describeSendError(caught, "ko")
    assert.ok(msgKo.includes("권한"))
    assert.ok(!msgKo.includes("secret-internal-token-xyz"))

    const fetch202 = (async () =>
      new Response(
        JSON.stringify({ id: "q-1", channel_id: "c1", body: "offline", txn_id: "txn-q" }),
        { status: 202, headers: { "content-type": "application/json" } },
      )) as typeof fetch
    const queued = await mod.postMessage("c1", "offline", null, [], fetch202, { txnId: "txn-q" })
    assert.equal(queued.delivery_status, "queued")
  })

  it("validates safeTaskId and taskHref strictly against XSS", async () => {
    const mod = (await import("./messenger.ts")) as any
    assert.equal(mod.safeTaskId("TASK-2026_01:a"), "TASK-2026_01:a")
    assert.equal(mod.taskHref("TASK-2026_01:a"), "/work?task=TASK-2026_01%3Aa")
    assert.equal(mod.safeTaskId("<script>alert(1)</script>"), null)
    assert.equal(mod.safeTaskId("javascript:alert(1)"), null)
    assert.equal(mod.safeTaskId("../etc/passwd"), null)
    assert.equal(mod.taskHref("<img onerror=1>"), null)
  })

  it("PR-5: createChannel, updateChannel, fetchChannelMembers, addChannelMember, removeChannelMember helpers", async () => {
    const mod = (await import("./messenger.ts")) as any
    const calls: Array<{ url: string; method: string; body?: any }> = []
    const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? "GET"
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined
      calls.push({ url, method, body })
      if (method === "POST" && url.endsWith("/channels")) {
        return new Response(JSON.stringify({ id: "ch-1", name: body.name, kind: "channel", visibility: body.visibility ?? "public", unread: 0, my_role: "admin" }), { status: 201 })
      }
      if (method === "PATCH" && url.endsWith("/channels/ch-1")) {
        return new Response(JSON.stringify({ id: "ch-1", name: body.name, kind: "channel", visibility: body.visibility, unread: 0, my_role: "admin" }), { status: 200 })
      }
      if (method === "GET" && url.endsWith("/channels/ch-1/members")) {
        return new Response(JSON.stringify({ members: [{ memberId: "owner", role: "admin", addedAt: 1000 }] }), { status: 200 })
      }
      if (method === "POST" && url.endsWith("/channels/ch-1/members")) {
        return new Response(JSON.stringify({ memberId: body.memberId, role: body.role ?? "member", addedAt: 2000 }), { status: 201 })
      }
      if (method === "DELETE" && url.endsWith("/channels/ch-1/members/bob")) {
        return new Response(JSON.stringify({ removed: true, memberId: "bob" }), { status: 200 })
      }
      return new Response("not found", { status: 404 })
    }) as typeof fetch

    const created = await mod.createChannel({ name: "새-채널", visibility: "private" }, fakeFetch)
    assert.equal(created.id, "ch-1")
    assert.equal(created.visibility, "private")

    const updated = await mod.updateChannel("ch-1", { name: "변경-채널", visibility: "public" }, fakeFetch)
    assert.equal(updated.name, "변경-채널")
    assert.equal(updated.visibility, "public")

    const members = await mod.fetchChannelMembers("ch-1", fakeFetch)
    assert.equal(members.length, 1)
    assert.equal(members[0].memberId, "owner")

    const added = await mod.addChannelMember("ch-1", { memberId: "bob", role: "member" }, fakeFetch)
    assert.equal(added.memberId, "bob")

    await mod.removeChannelMember("ch-1", "bob", fakeFetch)
    assert.equal(calls.length, 5)
  })

  it("PR-6: openDm and searchMessages helpers", async () => {
    const mod = (await import("./messenger.ts")) as any
    const calls: Array<{ url: string; method: string; body?: any }> = []
    const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? "GET"
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined
      calls.push({ url, method, body })
      if (method === "POST" && url.endsWith("/dms")) {
        return new Response(JSON.stringify({ id: "dm:alice:bob", name: "bob", kind: "dm", visibility: "private", unread: 0 }), { status: 201 })
      }
      if (method === "GET" && url.includes("/messages/search?")) {
        return new Response(JSON.stringify({
          results: [{ id: "m1", channel_id: "dm:alice:bob", author: "bob", body: "hello search", created_at: 1700000000000, thread_root_id: null }],
        }), { status: 200 })
      }
      return new Response("not found", { status: 404 })
    }) as typeof fetch

    const dm = await mod.openDm("bob", fakeFetch)
    assert.equal(dm.id, "dm:alice:bob")
    assert.equal(dm.kind, "dm")

    const results = await mod.searchMessages("hello", "dm:alice:bob", 10, fakeFetch)
    assert.equal(results.length, 1)
    assert.equal(results[0].id, "m1")
    assert.ok(calls[1].url.includes("q=hello"))
    assert.ok(calls[1].url.includes("channelId=dm%3Aalice%3Abob"))
    assert.ok(calls[1].url.includes("limit=10"))
  })

  it("PR-7: fetchMentions helper and Channel.unread_mentions_count normalization", async () => {
    const mod = (await import("./messenger.ts")) as any
    const calls: string[] = []
    const fakeFetch = (async (input: RequestInfo | URL) => {
      const url = String(input)
      calls.push(url)
      if (url.includes("/mentions")) {
        return new Response(
          JSON.stringify({
            mentions: [
              {
                message_id: "m-mention-1",
                channel_id: "자유",
                author: "alice",
                body: "@bob 확인 부탁해",
                created_at: 1700000000000,
                thread_root_id: null,
                unread: true,
              },
            ],
          }),
          { status: 200 },
        )
      }
      if (url.endsWith("/channels")) {
        return new Response(
          JSON.stringify([{ id: "자유", name: "자유", kind: "channel", unread: 3, unread_mentions_count: 2 }]),
          { status: 200 },
        )
      }
      return new Response("not found", { status: 404 })
    }) as typeof fetch

    const mentions = await mod.fetchMentions(true, 15, fakeFetch)
    assert.equal(mentions.length, 1)
    assert.equal(mentions[0].message_id, "m-mention-1")
    assert.equal(mentions[0].unread, true)
    assert.ok(calls[0].includes("/mentions"))
    assert.ok(calls[0].includes("unreadOnly=true"))
    assert.ok(calls[0].includes("limit=15"))

    const channels = await mod.loadChannels(fakeFetch)
    assert.equal(channels[0].unread_mentions_count, 2)
  })

  it("PR-8: editMessage/deleteMessage helpers and SSE message_updated/message_deleted state updates", async () => {
    const mod = (await import("./messenger.ts")) as any
    const calls: Array<{ url: string; method: string; body?: any }> = []
    const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? "GET"
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined
      calls.push({ url, method, body })
      if (method === "PATCH" && url.endsWith("/messages/m-1")) {
        return new Response(
          JSON.stringify({ id: "m-1", channel_id: "자유", author_id: "alice", author_kind: "human", body: body.body, created_at: "2026-12-01T00:00:00Z", edited_at: "2026-12-01T00:01:00Z" }),
          { status: 200 },
        )
      }
      if (method === "DELETE" && url.endsWith("/messages/m-1")) {
        return new Response(
          JSON.stringify({ id: "m-1", channel_id: "자유", author_id: "alice", author_kind: "human", body: "", created_at: "2026-12-01T00:00:00Z", deleted_at: "2026-12-01T00:02:00Z" }),
          { status: 200 },
        )
      }
      return new Response("not found", { status: 404 })
    }) as typeof fetch

    const edited = await mod.editMessage("m-1", "수정된 본문", fakeFetch)
    assert.equal(edited.body, "수정된 본문")
    assert.equal(edited.edited_at, "2026-12-01T00:01:00Z")
    assert.equal(calls[0].method, "PATCH")

    const deleted = await mod.deleteMessage("m-1", fakeFetch)
    assert.equal(deleted.body, "")
    assert.equal(deleted.deleted_at, "2026-12-01T00:02:00Z")
    assert.equal(calls[1].method, "DELETE")

    const initialState = {
      channels: [{ id: "자유", name: "자유", kind: "channel", unread: 0 }],
      messages: {
        자유: [
          mod.normalizeMessage({ id: "m-1", channel_id: "자유", author_id: "alice", author_kind: "human", body: "원본", created_at: "2026-12-01T00:00:00Z" }),
        ],
      },
      alerts: [],
    }
    const afterUpdate = mod.applyStreamEvent(initialState, "message_updated", edited, { activeChannelId: "자유", viewerId: "bob" })
    assert.equal(afterUpdate.state.messages["자유"][0].body, "수정된 본문")
    assert.equal(afterUpdate.state.messages["자유"][0].edited_at, "2026-12-01T00:01:00Z")

    const afterDelete = mod.applyStreamEvent(afterUpdate.state, "message_deleted", deleted, { activeChannelId: "자유", viewerId: "bob" })
    assert.equal(afterDelete.state.messages["자유"][0].body, "")
    assert.equal(afterDelete.state.messages["자유"][0].deleted_at, "2026-12-01T00:02:00Z")
  })

  it("PR-9: fetchChannelPins, pinMessage, unpinMessage, and pin_updated SSE event", async () => {
    const mod = (await import("./messenger.ts")) as any
    const calls: Array<{ url: string; method: string }> = []
    const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? "GET"
      calls.push({ url, method })
      if (method === "GET" && url.includes("/channels/") && url.endsWith("/pins")) {
        return new Response(
          JSON.stringify({
            pins: [
              {
                message_id: "m-1",
                channel_id: "자유",
                pinned_by: "alice",
                pinned_at: "2026-12-01T00:05:00Z",
                author: "alice",
                body: "공지 메시지",
                created_at: 1700000000000,
              },
            ],
          }),
          { status: 200 },
        )
      }
      if (method === "POST" && url.includes("/pins/m-1")) {
        return new Response(
          JSON.stringify({ message_id: "m-1", channel_id: "자유", pinned_by: "alice", pinned_at: "2026-12-01T00:05:00Z" }),
          { status: 200 },
        )
      }
      if (method === "DELETE" && url.includes("/pins/m-1")) {
        return new Response(JSON.stringify({ unpinned: true, channel_id: "자유", message_id: "m-1" }), { status: 200 })
      }
      return new Response("not found", { status: 404 })
    }) as typeof fetch

    const pins = await mod.fetchChannelPins("자유", fakeFetch)
    assert.equal(pins.length, 1)
    assert.equal(pins[0].message_id, "m-1")
    assert.equal(calls[0].method, "GET")

    const pinned = await mod.pinMessage("자유", "m-1", fakeFetch)
    assert.equal(pinned.message_id, "m-1")
    assert.equal(calls[1].method, "POST")

    await mod.unpinMessage("자유", "m-1", fakeFetch)
    assert.equal(calls[2].method, "DELETE")

    const initialState = {
      channels: [{ id: "자유", name: "자유", kind: "channel", unread: 0 }],
      messages: { 자유: [] },
      alerts: [],
    }
    const ev = mod.applyStreamEvent(
      initialState,
      "pin_updated",
      { channel_id: "자유", message_id: "m-1", action: "pinned" },
      { activeChannelId: "자유", viewerId: "alice" },
    )
    assert.equal(ev.refetchPins, "자유")
  })
})

describe("clipboard image paste & Unicode @mention autocomplete", () => {
  it("extractPastedImages detects items/files and renames extensionless images by MIME", async () => {
    const { extractPastedImages } = await import("./Composer.tsx")
    const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])
    const unnamedPng = new File([pngBytes], "image", { type: "image/png" })
    const namedJpg = new File([pngBytes], "photo.jpg", { type: "image/jpeg" })
    const textItem = { kind: "string", type: "text/plain", getAsFile: () => null }
    const imgItem1 = { kind: "file", type: "image/png", getAsFile: () => unnamedPng }
    const imgItem2 = { kind: "file", type: "image/jpeg", getAsFile: () => namedJpg }

    const fromItems = extractPastedImages({ items: [textItem, imgItem1, imgItem2], files: [] } as unknown as DataTransfer, 1700000000000)
    assert.equal(fromItems.length, 2)
    assert.equal(fromItems[0].name, "pasted-image-1700000000000.png")
    assert.equal(fromItems[0].type, "image/png")
    assert.equal(fromItems[1].name, "photo.jpg")

    const webpFile = new File([pngBytes], "", { type: "image/webp" })
    const pdfFile = new File([pngBytes], "doc.pdf", { type: "application/pdf" })
    const fromFiles = extractPastedImages({ items: [], files: [webpFile, pdfFile] } as unknown as DataTransfer, 1700000000001)
    assert.equal(fromFiles.length, 1)
    assert.equal(fromFiles[0].name, "pasted-image-1700000000001.webp")
  })

  it("mentionQueryAt supports Hangul Jamo, syllables, digits, _, -, . and bracket prefixes", () => {
    assert.deepEqual(mentionQueryAt("@ㅈ", 2), { start: 0, query: "ㅈ" })
    assert.deepEqual(mentionQueryAt("안녕 @지나", 6), { start: 3, query: "지나" })
    assert.deepEqual(mentionQueryAt("[@min_1.2-a", 11), { start: 1, query: "min_1.2-a" })
    assert.equal(mentionQueryAt("a@b.com", 7), null)
  })

  it("mentionCandidates matches Korean labels, Jamo, human participants, and @전체/@everyone with startsWith priority", async () => {
    const mod = await import("./messenger.ts")
    const prev = getMentionRoles()
    try {
      setMentionRoles([
        { id: "jina", label: "지나" },
        { id: "minho", label: "민호" },
        { id: "naia", label: "나이아" },
      ])
      const extras = [
        { id: "luke", label: "루크", kind: "human" as const },
        { id: "jina", label: "지나중복", kind: "human" as const },
      ]
      const byJamo = mod.mentionCandidates("ㅈ", extras)
      assert.ok(byJamo.some((c) => c.id === "jina"), "Jamo ㅈ should match 지나")

      const byKorean = mod.mentionCandidates("지", extras)
      assert.equal(byKorean[0].id, "jina")
      assert.equal(byKorean.filter((c) => c.id === "jina").length, 1, "deduplicated by id")

      const byHuman = mod.mentionCandidates("루", extras)
      assert.equal(byHuman[0].id, "luke")

      const byBroadcast = mod.mentionCandidates("전체", extras)
      assert.ok(byBroadcast.some((c) => c.id === "everyone"))

      const byBroadcastEn = mod.mentionCandidates("ev", extras)
      assert.ok(byBroadcastEn.some((c) => c.id === "everyone"))

      // startsWith ranked before includes
      const ranked = mod.mentionCandidates("아", extras)
      assert.ok(ranked.some((c) => c.id === "naia"), "substring 아 matches 나이아")

      assert.equal(mod.mentionInsertToken({ id: "jina", label: "지나" }), "지나")
      assert.equal(mod.mentionInsertToken({ id: "everyone", label: "전체", insertText: "전체" }), "전체")
      assert.equal(mod.mentionInsertToken({ id: "alice", label: "Alice Smith" }), "alice")
    } finally {
      setMentionRoles(prev)
    }
  })
})

describe("AX 문서 사이드패널 링크·인용 도우미", () => {
  it("docLinkKey recognizes /docs?source=...&path=... (relative and full URL) and rejects traversal or missing params", () => {
    assert.equal(
      docLinkKey("/docs?tab=common&source=adk&path=common/messenger-quickstart.md"),
      "/docs?source=adk&path=common%2Fmessenger-quickstart.md",
    )
    assert.equal(
      docLinkKey("https://ax.nextain.io/docs?source=adk&path=common/messenger-quickstart.md"),
      "/docs?source=adk&path=common%2Fmessenger-quickstart.md",
    )
    assert.equal(docLinkKey("/docs?source=adk&path=../secret.md"), null)
    assert.equal(docLinkKey("/docs?source=adk"), null)
    assert.equal(docLinkKey("/docs?path=common/a.md"), null)
    assert.equal(docLinkKey("/d/adk/common/messenger-quickstart.md"), "/d/adk/common/messenger-quickstart.md")
    assert.equal(docLinkKey("/d/../etc"), null)
  })

  it("formatDocQuoteForChat formats doc link header + > quoted lines and caps at 500 chars", async () => {
    const mod = (await import("./messenger.ts")) as Record<string, unknown>
    assert.equal(typeof mod.formatDocQuoteForChat, "function", "formatDocQuoteForChat must be exported")
    const formatDocQuoteForChat = mod.formatDocQuoteForChat as (args: { docKey: string; title: string; quote: string }) => string

    const formatted = formatDocQuoteForChat({
      docKey: "/docs?source=adk&path=common%2Fguide.md",
      title: "guide.md",
      quote: "  첫째 줄\n둘째 줄  ",
    })
    assert.equal(
      formatted,
      "> [📄 guide.md](/docs?source=adk&path=common%2Fguide.md)\n> 첫째 줄\n> 둘째 줄",
    )

    const longQuote = "가".repeat(600)
    const capped = formatDocQuoteForChat({
      docKey: "/d/abc",
      title: "long [doc]",
      quote: longQuote,
    })
    assert.ok(capped.startsWith("> [📄 long  doc ](/d/abc)\n> "), `unexpected header: ${capped.slice(0, 50)}`)
    assert.ok(capped.endsWith("…"), "long quote must be capped with ellipsis")
    assert.ok(capped.length < 560, `capped quote too long: ${capped.length}`)
  })

  it("appendQuoteToDraft preserves existing draft text and adds trailing newline", async () => {
    const mod = (await import("./messenger.ts")) as Record<string, unknown>
    assert.equal(typeof mod.appendQuoteToDraft, "function", "appendQuoteToDraft must be exported")
    const appendQuoteToDraft = mod.appendQuoteToDraft as (current: string, quoteBlock: string) => string

    const q = "> [📄 a.md](/d/a)\n> hello"
    assert.equal(appendQuoteToDraft("", q), `${q}\n`)
    assert.equal(appendQuoteToDraft("   ", q), `${q}\n`)
    assert.equal(appendQuoteToDraft("검토 부탁드립니다", q), `검토 부탁드립니다\n\n${q}\n`)
  })

  it("mentionCandidates includes groups, matches by handle/name/Jamo, and inserts @handle", async () => {
    const mod = (await import("./messenger.ts")) as any
    const groupCandidates = [
      { id: "devteam", label: "개발팀", kind: "group", insertText: "devteam" },
    ]
    const byHandle = mod.mentionCandidates("dev", groupCandidates)
    assert.ok(byHandle.some((c: any) => c.id === "devteam" && c.kind === "group"), "Expected @dev to match devteam group")

    const byName = mod.mentionCandidates("개발", groupCandidates)
    assert.ok(byName.some((c: any) => c.id === "devteam" && c.kind === "group"), "Expected @개발 to match 개발팀 group")

    const byJamo = mod.mentionCandidates("ㄱㅂ", groupCandidates)
    assert.ok(byJamo.some((c: any) => c.id === "devteam" && c.kind === "group"), "Expected @ㄱㅂ to match 개발팀 group")

    assert.equal(mod.mentionInsertToken(byHandle[0]), "devteam")
    assert.equal(typeof mod.fetchGroups, "function", "fetchGroups must be exported")
    assert.equal(typeof mod.createGroup, "function", "createGroup must be exported")
  })

  it("handles alert_dismissed SSE (single & all), exports dismissAlert/dismissAllAlerts, and resolves last channel", async () => {
    const mod = (await import("./messenger.ts")) as any
    assert.equal(typeof mod.dismissAlert, "function", "dismissAlert must be exported")
    assert.equal(typeof mod.dismissAllAlerts, "function", "dismissAllAlerts must be exported")
    assert.equal(typeof mod.resolveInitialChannelId, "function", "resolveInitialChannelId must be exported")

    const baseState = {
      channels: [
        { id: "c1", name: "업무-요청", kind: "public", unread: 0 },
        { id: "c2", name: "자유", kind: "public", unread: 0 },
      ],
      messages: {},
      alerts: [
        { message_id: "m1", channel_id: "c1", target_id: "jina", stage: "alert30", body: "a" },
        { message_id: "m2", channel_id: "c2", target_id: "minho", stage: "alert30", body: "b" },
      ],
    }
    const afterSingle = mod.applyStreamEvent(baseState, "alert_dismissed", { message_id: "m1", target_id: "jina" })
    assert.equal(afterSingle.state.alerts.length, 1)
    assert.equal(afterSingle.state.alerts[0].message_id, "m2")

    const afterAll = mod.applyStreamEvent(baseState, "alert_dismissed", { all: true })
    assert.equal(afterAll.state.alerts.length, 0)

    // Last channel resolution: saved channel exists -> restore; missing -> fallback to first
    assert.equal(mod.resolveInitialChannelId(baseState.channels, "c2"), "c2")
    assert.equal(mod.resolveInitialChannelId(baseState.channels, "deleted-chan"), "c1")
    assert.equal(mod.resolveInitialChannelId(baseState.channels, null), "c1")
  })

  it("allows audio voice extensions in checkAttachment and exports voice recording helpers", async () => {
    const mod = (await import("./messenger.ts")) as any
    for (const ext of ["webm", "ogg", "m4a", "mp4", "mp3", "wav"]) {
      assert.equal(mod.checkAttachment(`voice-123.${ext}`, 1024, "ko"), null, `expected .${ext} to be allowed`)
    }
    const composerMod = (await import("./Composer.tsx")) as any
    assert.equal(typeof composerMod.pickVoiceMime, "function", "pickVoiceMime must be exported")
    assert.equal(typeof composerMod.voiceExtensionForMime, "function", "voiceExtensionForMime must be exported")
    assert.equal(typeof composerMod.formatRecordingTime, "function", "formatRecordingTime must be exported")

    assert.equal(composerMod.formatRecordingTime(0), "00:00")
    assert.equal(composerMod.formatRecordingTime(5), "00:05")
    assert.equal(composerMod.formatRecordingTime(65), "01:05")

    assert.equal(
      composerMod.pickVoiceMime((m: string) => m === "audio/webm;codecs=opus" || m === "audio/mp4"),
      "audio/webm;codecs=opus",
    )
    assert.equal(
      composerMod.pickVoiceMime((m: string) => m === "audio/mp4"),
      "audio/mp4",
    )
    assert.equal(
      composerMod.pickVoiceMime(() => false),
      "",
    )

    assert.equal(composerMod.voiceExtensionForMime("audio/webm;codecs=opus"), "webm")
    assert.equal(composerMod.voiceExtensionForMime("audio/mp4"), "m4a")
    assert.equal(composerMod.voiceExtensionForMime("audio/ogg"), "ogg")
  })
})

describe("PWA & Push Notifications", () => {
  it("urlBase64ToUint8Array decodes base64url VAPID key without padding", async () => {
    const mod = await import("./pwa-push.ts")
    const bytes = mod.urlBase64ToUint8Array("AQID_-8")
    assert.deepEqual(Array.from(bytes), [1, 2, 3, 255, 239])
  })

  // ax-pwa-no-popup-while-open-20261210 changed the rule: while the app is
  // visible, other-channel mail must NOT pop an OS notification (it surfaces
  // as an unread count instead). Only the hidden tab notifies. The
  // visible+different-channel case below was therefore flipped true -> false.
  it("shouldNotifyIncomingMessage only fires for granted permission, other authors, and hidden tab", async () => {
    const mod = await import("./pwa-push.ts")
    assert.equal(
      mod.shouldNotifyIncomingMessage({
        permission: "granted",
        visibilityState: "hidden",
        activeChannelId: "c1",
        viewerId: "alice",
        message: { id: "m1", channel_id: "c1", author_id: "bob", author_kind: "human", body: "hi" },
      }),
      true,
    )
    assert.equal(
      mod.shouldNotifyIncomingMessage({
        permission: "granted",
        visibilityState: "visible",
        activeChannelId: "c1",
        viewerId: "alice",
        message: { id: "m2", channel_id: "c2", author_id: "naia", author_kind: "agent", body: "ping" },
      }),
      false,
    )
    assert.equal(
      mod.shouldNotifyIncomingMessage({
        permission: "granted",
        visibilityState: "visible",
        activeChannelId: "c1",
        viewerId: "alice",
        message: { id: "m3", channel_id: "c1", author_id: "bob", author_kind: "human", body: "same active visible" },
      }),
      false,
    )
    assert.equal(
      mod.shouldNotifyIncomingMessage({
        permission: "granted",
        visibilityState: "hidden",
        activeChannelId: "c1",
        viewerId: "alice",
        message: { id: "m4", channel_id: "c1", author_id: "alice", author_kind: "human", body: "own msg" },
      }),
      false,
    )
    assert.equal(
      mod.shouldNotifyIncomingMessage({
        permission: "denied",
        visibilityState: "hidden",
        activeChannelId: "c1",
        viewerId: "alice",
        message: { id: "m5", channel_id: "c2", author_id: "bob", author_kind: "human", body: "denied" },
      }),
      false,
    )
  })

  it("subscribeMessengerPush registers SW, subscribes with VAPID key when available, and gracefully succeeds without VAPID", async () => {
    const mod = await import("./pwa-push.ts")
    const posted: Array<{ url: string; body: unknown }> = []
    let registeredPath = ""
    const fakeSub = {
      endpoint: "https://push.example.test/sub/1",
      toJSON: () => ({
        endpoint: "https://push.example.test/sub/1",
        keys: { p256dh: "p256dh-val", auth: "auth-val" },
      }),
    }
    const fakeReg = {
      pushManager: {
        getSubscription: async () => null,
        subscribe: async () => fakeSub,
      },
    }
    const resWithVapid = await mod.subscribeMessengerPush({
      requestPermission: async () => "granted",
      registerServiceWorker: async (path: string) => {
        registeredPath = path
        return fakeReg as any
      },
      fetchFn: (async (url: string, init?: RequestInit) => {
        if (url.endsWith("/push/public-key")) {
          return new Response(JSON.stringify({ publicKey: "AQID_-8" }), { status: 200 })
        }
        posted.push({ url, body: init?.body ? JSON.parse(String(init.body)) : null })
        return new Response(JSON.stringify({ endpoint: fakeSub.endpoint }), { status: 201 })
      }) as typeof fetch,
    })
    assert.equal(registeredPath, "/sw.js")
    assert.equal(resWithVapid.permission, "granted")
    assert.equal(resWithVapid.webPush, true)
    assert.equal(posted.length, 1)
    assert.ok(posted[0].url.endsWith("/push/subscriptions"), `expected /push/subscriptions, got ${posted[0].url}`)
    assert.equal((posted[0].body as any).endpoint, "https://push.example.test/sub/1")
    assert.deepEqual((posted[0].body as any).keys, { p256dh: "p256dh-val", auth: "auth-val" })

    const resWithoutVapid = await mod.subscribeMessengerPush({
      requestPermission: async () => "granted",
      registerServiceWorker: async () => fakeReg as any,
      fetchFn: (async () => new Response("Not Found", { status: 404 })) as typeof fetch,
    })
    assert.equal(resWithoutVapid.permission, "granted")
    assert.equal(resWithoutVapid.webPush, false)
  })

  it("syncAppUnreadBadge updates OS app badge and document.title and safely no-ops when API is missing", async () => {
    const mod = (await import("./pwa-push.ts")) as Record<string, any>
    assert.equal(typeof mod.syncAppUnreadBadge, "function", "syncAppUnreadBadge must be exported")
    assert.equal(typeof mod.isStandalonePwa, "function", "isStandalonePwa must be exported")

    const setCalls: number[] = []
    let clearCalls = 0
    const fakeDoc = { title: "NAIA AX" }
    const fakeNav = {
      setAppBadge: (n: number) => {
        setCalls.push(n)
        return Promise.resolve()
      },
      clearAppBadge: () => {
        clearCalls += 1
        return Promise.resolve()
      },
    }

    mod.syncAppUnreadBadge(5, fakeDoc, fakeNav)
    assert.deepEqual(setCalls, [5])
    assert.equal(fakeDoc.title, "(5) NAIA AX")

    mod.syncAppUnreadBadge(0, fakeDoc, fakeNav)
    assert.equal(clearCalls, 1)
    assert.equal(fakeDoc.title, "NAIA AX")

    // Safe no-op when navigator lacks badge API
    const docOnly = { title: "NAIA AX" }
    mod.syncAppUnreadBadge(3, docOnly, {})
    assert.equal(docOnly.title, "(3) NAIA AX")
    mod.syncAppUnreadBadge(0, docOnly, {})
    assert.equal(docOnly.title, "NAIA AX")

    // isStandalonePwa checks matchMedia and iOS navigator.standalone
    assert.equal(mod.isStandalonePwa({ matchMedia: () => ({ matches: true }) }, {}), true)
    assert.equal(mod.isStandalonePwa({ matchMedia: () => ({ matches: false }) }, { standalone: true }), true)
    assert.equal(mod.isStandalonePwa({ matchMedia: () => ({ matches: false }) }, { standalone: false }), false)
  })

  it("layout.tsx sets viewport.viewportFit = 'cover' for standalone mobile PWA ergonomics", async () => {
    const fs = await import("node:fs")
    const layoutSrc = fs.readFileSync(
      new URL("../layout.tsx", import.meta.url),
      "utf8",
    )
    assert.match(layoutSrc, /viewportFit:\s*["']cover["']/)
  })

  it("manifest.ts, sw.js, and PNG icons (192x192, 512x512) are valid PWA assets", async () => {
    const fs = await import("node:fs")
    const manifestMod = await import("../manifest.ts")
    const m = manifestMod.default()
    assert.equal(m.name, "NAIA Team")
    assert.equal(m.short_name, "NAIA Team")
    assert.equal(m.start_url, "/messages")
    assert.equal(m.display, "standalone")
    assert.equal(m.background_color, "#0b1220")
    assert.equal(m.theme_color, "#0b1220")
    assert.ok(Array.isArray(m.icons) && m.icons.length >= 2)
    assert.ok(m.icons.some((i: any) => i.src === "/icons/icon-192.png" && i.sizes === "192x192"))
    assert.ok(m.icons.some((i: any) => i.src === "/icons/icon-512.png" && i.sizes === "512x512"))

    const swSrc = fs.readFileSync(new URL("../../public/sw.js", import.meta.url), "utf8")
    assert.match(swSrc, /addEventListener\(\s*["']install["']/)
    assert.match(swSrc, /addEventListener\(\s*["']activate["']/)
    assert.match(swSrc, /addEventListener\(\s*["']push["']/)
    assert.match(swSrc, /addEventListener\(\s*["']notificationclick["']/)
    assert.match(swSrc, /showNotification/)

    for (const [file, size] of [
      ["../../public/icons/icon-192.png", 192],
      ["../../public/icons/icon-512.png", 512],
    ] as const) {
      const buf = fs.readFileSync(new URL(file, import.meta.url))
      assert.ok(buf.length > 32, `${file} must be non-empty`)
      assert.deepEqual(Array.from(buf.subarray(0, 4)), [0x89, 0x50, 0x4e, 0x47], `${file} must have PNG signature`)
      const width = buf.readUInt32BE(16)
      const height = buf.readUInt32BE(20)
      assert.equal(width, size, `${file} width`)
      assert.equal(height, size, `${file} height`)
    }
  })
})

describe("UX Polish helpers (last-channel restore, drag-and-drop, composer history)", () => {
  it("resolveRestoredChannelId restores saved channel when initialChannelId is null/undefined", async () => {
    const mod = await import("./messenger.ts") as Record<string, unknown>
    assert.equal(typeof mod.resolveRestoredChannelId, "function", "resolveRestoredChannelId must be exported")
    const resolveRestoredChannelId = mod.resolveRestoredChannelId as (
      channels: Array<{ id: string; name: string; kind: string; unread: number }>,
      initialChannelId: string | null | undefined,
      savedId: string | null,
    ) => string | null
    const channels = [
      { id: "업무-요청", name: "업무-요청", kind: "channel", unread: 0 },
      { id: "자유", name: "자유", kind: "channel", unread: 0 },
    ]
    assert.equal(resolveRestoredChannelId(channels, null, "자유"), "자유")
    assert.equal(resolveRestoredChannelId(channels, undefined, "자유"), "자유")
    assert.equal(resolveRestoredChannelId(channels, "업무-요청", "자유"), "업무-요청")
    assert.equal(resolveRestoredChannelId(channels, null, "missing"), "업무-요청")
  })

  it("hasDraggedFiles detects Files in DataTransfer types, files, and items", async () => {
    const mod = await import("./messenger.ts") as Record<string, unknown>
    assert.equal(typeof mod.hasDraggedFiles, "function", "hasDraggedFiles must be exported")
    const hasDraggedFiles = mod.hasDraggedFiles as (dt: {
      types?: ArrayLike<string> | null
      files?: ArrayLike<unknown> | null
      items?: ArrayLike<{ kind?: string | null }> | null
    } | null | undefined) => boolean
    assert.equal(hasDraggedFiles({ types: ["Files"] }), true)
    assert.equal(hasDraggedFiles({ types: ["files"] }), true)
    assert.equal(hasDraggedFiles({ types: ["application/x-moz-file"] }), true)
    assert.equal(hasDraggedFiles({ types: ["text/plain", "Files"] }), true)
    assert.equal(hasDraggedFiles({ types: ["text/plain"], files: [{}] }), true)
    assert.equal(hasDraggedFiles({ types: [], items: [{ kind: "file" }] }), true)
    assert.equal(hasDraggedFiles({ types: [], items: [{ kind: "string" }] }), false)
    assert.equal(hasDraggedFiles({ types: ["text/plain"] }), false)
    assert.equal(hasDraggedFiles(null), false)
  })

  it("extractDroppedFiles prefers dataTransfer.files and falls back to file items", async () => {
    const mod = await import("./messenger.ts") as Record<string, unknown>
    assert.equal(typeof mod.extractDroppedFiles, "function", "extractDroppedFiles must be exported")
    const extractDroppedFiles = mod.extractDroppedFiles as (dt: {
      files?: ArrayLike<File> | null
      items?: ArrayLike<{ kind?: string | null; getAsFile?: () => File | null }> | null
    } | null | undefined) => File[]

    const f1 = new File(["a"], "a.txt", { type: "text/plain" })
    const f2 = new File(["b"], "b.png", { type: "image/png" })
    assert.deepEqual(extractDroppedFiles({ files: [f1, f2] }), [f1, f2])
    assert.deepEqual(
      extractDroppedFiles({
        files: [],
        items: [
          { kind: "string", getAsFile: () => f1 },
          { kind: "file", getAsFile: () => f2 },
          { kind: "file", getAsFile: () => null },
        ],
      }),
      [f2],
    )
    assert.deepEqual(extractDroppedFiles(null), [])
    assert.deepEqual(extractDroppedFiles({}), [])
  })

  it("resolveDropDraftTarget routes thread view drops to thread draft and channel drops to main draft", async () => {
    const mod = await import("./messenger.ts") as Record<string, unknown>
    assert.equal(typeof mod.resolveDropDraftTarget, "function", "resolveDropDraftTarget must be exported")
    const resolveDropDraftTarget = mod.resolveDropDraftTarget as (params: {
      activeId: string | null | undefined
      threadRootId: string | null | undefined
      draftKey: string | null | undefined
    }) => { kind: "thread" | "main"; key: string } | null

    assert.deepEqual(
      resolveDropDraftTarget({ activeId: "ch-1", threadRootId: "msg-1", draftKey: '["ch-1","msg-1"]' }),
      { kind: "thread", key: '["ch-1","msg-1"]' },
    )
    assert.deepEqual(
      resolveDropDraftTarget({ activeId: "ch-1", threadRootId: null, draftKey: null }),
      { kind: "main", key: "ch-1" },
    )
    assert.deepEqual(
      resolveDropDraftTarget({ activeId: "ch-1", threadRootId: "msg-1", draftKey: null }),
      { kind: "main", key: "ch-1" },
    )
    assert.equal(
      resolveDropDraftTarget({ activeId: null, threadRootId: null, draftKey: null }),
      null,
    )
  })

  it("stepComposerHistory recalls sent messages on ArrowUp and restores draft on ArrowDown", async () => {
    const mod = await import("./messenger.ts") as Record<string, unknown>
    assert.equal(typeof mod.stepComposerHistory, "function", "stepComposerHistory must be exported")
    const stepComposerHistory = mod.stepComposerHistory as (params: {
      direction: "up" | "down"
      history: readonly string[]
      state: { index: number; savedDraft: string }
      currentText: string
      selectionStart: number
      selectionEnd: number
    }) => { handled: boolean; text: string; caret: number; state: { index: number; savedDraft: string } }

    const history = ["second msg", "first msg"]
    const init = { index: -1, savedDraft: "" }

    // Non-empty non-history text should NOT be intercepted
    const ignored = stepComposerHistory({ direction: "up", history, state: init, currentText: "typing...", selectionStart: 9, selectionEnd: 9 })
    assert.equal(ignored.handled, false)

    // Empty -> ArrowUp recalls newest
    const r1 = stepComposerHistory({ direction: "up", history, state: init, currentText: "", selectionStart: 0, selectionEnd: 0 })
    assert.equal(r1.handled, true)
    assert.equal(r1.text, "second msg")
    assert.equal(r1.state.index, 0)

    // ArrowUp again recalls older
    const r2 = stepComposerHistory({ direction: "up", history, state: r1.state, currentText: r1.text, selectionStart: r1.caret, selectionEnd: r1.caret })
    assert.equal(r2.handled, true)
    assert.equal(r2.text, "first msg")
    assert.equal(r2.state.index, 1)

    // ArrowDown moves back to newest
    const r3 = stepComposerHistory({ direction: "down", history, state: r2.state, currentText: r2.text, selectionStart: r2.caret, selectionEnd: r2.caret })
    assert.equal(r3.handled, true)
    assert.equal(r3.text, "second msg")
    assert.equal(r3.state.index, 0)

    // ArrowDown again restores empty draft
    const r4 = stepComposerHistory({ direction: "down", history, state: r3.state, currentText: r3.text, selectionStart: r3.caret, selectionEnd: r3.caret })
    assert.equal(r4.handled, true)
    assert.equal(r4.text, "")
    assert.equal(r4.state.index, -1)
  })

  it("reorders channels with reorderChannelList, reorderChannels API, and channels_reordered SSE", async () => {
    const mod = await import("./messenger.ts") as any
    assert.equal(typeof mod.reorderChannelList, "function", "reorderChannelList should be exported")
    assert.equal(typeof mod.reorderChannels, "function", "reorderChannels should be exported")

    const channels = [
      { id: "c1", name: "업무-요청", kind: "channel", unread: 0, sort_order: 0 },
      { id: "c2", name: "사내-인프라", kind: "channel", unread: 0, sort_order: 1 },
      { id: "c3", name: "자유", kind: "channel", unread: 0, sort_order: 2 },
      { id: "dm:owner:jina", name: "owner · jina", kind: "dm", unread: 0, sort_order: 0 },
    ]

    const moved = mod.reorderChannelList(channels, "c3", "c1")
    assert.deepEqual(moved.map((c: any) => c.id), ["c3", "c1", "c2", "dm:owner:jina"])

    // Same id or DM id -> unchanged
    assert.deepEqual(mod.reorderChannelList(channels, "c1", "c1").map((c: any) => c.id), ["c1", "c2", "c3", "dm:owner:jina"])
    assert.deepEqual(mod.reorderChannelList(channels, "dm:owner:jina", "c1").map((c: any) => c.id), ["c1", "c2", "c3", "dm:owner:jina"])

    // applyStreamEvent handles channels_reordered
    const res = mod.applyStreamEvent(
      { channels, messages: {}, alerts: [] },
      "channels_reordered",
      { order: ["c2", "c3", "c1"] },
      { activeChannelId: "c1" },
    )
    assert.deepEqual(res.state.channels.map((c: any) => c.id), ["c2", "c3", "c1", "dm:owner:jina"])

    // reorderChannels calls POST /api/portal/messenger/channels/reorder
    let capturedUrl = ""
    let capturedInit: any = null
    const fakeFetch = async (url: string, init: any) => {
      capturedUrl = url
      capturedInit = init
      return new Response(JSON.stringify({ channels: moved }), { status: 200, headers: { "content-type": "application/json" } })
    }
    const apiRes = await mod.reorderChannels(["c3", "c1", "c2"], fakeFetch)
    assert.equal(capturedUrl, "/api/portal/messenger/channels/reorder")
    assert.equal(capturedInit?.method, "POST")
    assert.deepEqual(JSON.parse(capturedInit?.body), { order: ["c3", "c1", "c2"] })
    assert.deepEqual(apiRes.map((c: any) => c.id), ["c3", "c1", "c2", "dm:owner:jina"])
  })

  it("supports deleteChannel, deleteChannelThread, and channel_deleted/thread_deleted SSE events", async () => {
    const mod = (await import("./messenger")) as any
    assert.equal(typeof mod.deleteChannel, "function")
    assert.equal(typeof mod.deleteChannelThread, "function")

    const calls: Array<{ url: string; method?: string }> = []
    const fakeFetch = async (url: string, init?: any) => {
      calls.push({ url, method: init?.method })
      return new Response(JSON.stringify({ id: "ok" }), { status: 200, headers: { "content-type": "application/json" } })
    }

    await mod.deleteChannel("ch-1", fakeFetch)
    await mod.deleteChannelThread("ch-1", "root-1", fakeFetch)
    assert.deepEqual(calls, [
      { url: "/api/portal/messenger/channels/ch-1", method: "DELETE" },
      { url: "/api/portal/messenger/channels/ch-1/threads/root-1", method: "DELETE" },
    ])

    const state = {
      channels: [
        { id: "ch-1", name: "하나", kind: "channel" as const, unread: 0 },
        { id: "ch-2", name: "둘", kind: "channel" as const, unread: 0 },
      ],
      messages: {
        "ch-1": [
          { id: "root-1", channel_id: "ch-1", author_id: "owner", body: "root", created_at: 1, reactions: [], attachments: [] },
          { id: "rep-1", channel_id: "ch-1", author_id: "owner", body: "rep", thread_root_id: "root-1", created_at: 2, reactions: [], attachments: [] },
        ],
      },
      alerts: [{ message_id: "root-1", channel_id: "ch-1", target_id: "naia", stage: "reminded" }],
    }

    const afterThreadDel = mod.applyStreamEvent(state, "thread_deleted", { id: "root-1", channel_id: "ch-1" }, { activeChannelId: "ch-1" })
    assert.ok(afterThreadDel.state.messages["ch-1"].every((m: any) => Boolean(m.deleted_at)))

    const afterChDel = mod.applyStreamEvent(state, "channel_deleted", { id: "ch-1" }, { activeChannelId: "ch-1" })
    assert.deepEqual(afterChDel.state.channels.map((c: any) => c.id), ["ch-2"])
    assert.equal(afterChDel.state.messages["ch-1"], undefined)
    assert.equal(afterChDel.state.alerts.length, 0)
  })

  it("persists collapsed sidebar channel threads in localStorage safely", async () => {
    const mod = (await import("./messenger")) as any
    assert.equal(mod.COLLAPSED_THREADS_STORAGE_KEY, "naia-messenger-collapsed-threads")
    assert.equal(typeof mod.loadCollapsedThreadChannels, "function")
    assert.equal(typeof mod.saveCollapsedThreadChannels, "function")

    const store = new Map<string, string>()
    const origWindow = (globalThis as any).window
    ;(globalThis as any).window = {
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => { store.set(k, v) },
      },
    }
    try {
      assert.deepEqual(mod.loadCollapsedThreadChannels(), {})
      mod.saveCollapsedThreadChannels({ "ch-1": true, "ch-2": false })
      assert.deepEqual(mod.loadCollapsedThreadChannels(), { "ch-1": true, "ch-2": false })
      store.set(mod.COLLAPSED_THREADS_STORAGE_KEY, "{broken-json")
      assert.deepEqual(mod.loadCollapsedThreadChannels(), {})
    } finally {
      ;(globalThis as any).window = origWindow
    }
  })

  it("shouldSaveInlineEditKey and handleInlineEditKeyDown handle Enter save, Shift+Enter newline, Escape cancel, and IME guard", async () => {
    const mod = (await import("./MessageItem.tsx")) as Record<string, any>
    assert.equal(typeof mod.shouldSaveInlineEditKey, "function", "shouldSaveInlineEditKey must be exported")
    assert.equal(typeof mod.handleInlineEditKeyDown, "function", "handleInlineEditKeyDown must be exported")

    assert.equal(mod.shouldSaveInlineEditKey({ key: "Enter", shiftKey: false, nativeEvent: { isComposing: false } }), true)
    assert.equal(mod.shouldSaveInlineEditKey({ key: "Enter", shiftKey: true, nativeEvent: { isComposing: false } }), false)
    assert.equal(mod.shouldSaveInlineEditKey({ key: "Enter", shiftKey: false, nativeEvent: { isComposing: true } }), false)
    assert.equal(mod.shouldSaveInlineEditKey({ key: "Enter", shiftKey: false, isComposing: true }), false)
    assert.equal(mod.shouldSaveInlineEditKey({ key: "Enter", shiftKey: false, keyCode: 229 }), false)
    assert.equal(mod.shouldSaveInlineEditKey({ key: "Enter", shiftKey: false, nativeEvent: { keyCode: 229 } }), false)
    assert.equal(mod.shouldSaveInlineEditKey({ key: "Escape", shiftKey: false }), false)

    let saved = 0
    let cancelled = 0
    let prevented = 0
    const mkEvt = (overrides: Record<string, unknown>) => ({
      key: "Enter",
      shiftKey: false,
      nativeEvent: { isComposing: false },
      preventDefault: () => { prevented += 1 },
      ...overrides,
    })

    assert.equal(
      mod.handleInlineEditKeyDown(mkEvt({}), { onSave: () => { saved += 1 }, onCancel: () => { cancelled += 1 } }),
      "save",
    )
    assert.equal(saved, 1)
    assert.equal(prevented, 1)

    assert.equal(
      mod.handleInlineEditKeyDown(mkEvt({ shiftKey: true }), { onSave: () => { saved += 1 }, onCancel: () => { cancelled += 1 } }),
      "noop",
    )
    assert.equal(saved, 1)
    assert.equal(prevented, 1)

    assert.equal(
      mod.handleInlineEditKeyDown(mkEvt({ nativeEvent: { isComposing: true } }), { onSave: () => { saved += 1 }, onCancel: () => { cancelled += 1 } }),
      "noop",
    )
    assert.equal(saved, 1)

    assert.equal(
      mod.handleInlineEditKeyDown(mkEvt({ key: "Escape" }), { onSave: () => { saved += 1 }, onCancel: () => { cancelled += 1 } }),
      "cancel",
    )
    assert.equal(cancelled, 1)
    assert.equal(prevented, 2)
  })

  it("parsePortalSourcesResponse hides empty 0-file sources when multiple sources exist, but keeps all if all are empty", async () => {
    const { parsePortalSourcesResponse } = await import("./WorkspaceDrawer.tsx")
    const mixed = parsePortalSourcesResponse({
      sources: [
        { id: "company-docs", title: "회사 문서", tree: [{ name: "readme.md", type: "file" }] },
        { id: "naia-comm", title: "공동작업 허브", tree: [] },
      ],
    })
    assert.deepEqual(mixed.map((s) => s.name), ["company-docs"])

    const allEmpty = parsePortalSourcesResponse({
      sources: [
        { id: "company-docs", title: "회사 문서", tree: [] },
        { id: "naia-comm", title: "공동작업 허브", tree: [] },
      ],
    })
    assert.deepEqual(allEmpty.map((s) => s.name), ["company-docs", "naia-comm"])

    const singleEmpty = parsePortalSourcesResponse({
      sources: [{ id: "naia-comm", title: "공동작업 허브", tree: [] }],
    })
    assert.deepEqual(singleEmpty.map((s) => s.name), ["naia-comm"])
  })

  it("clampSidePaneWidth allows dragging up to 85% of wide viewports and enforces min 320 / max>=720", async () => {
    const { clampSidePaneWidth } = await import("./MessengerView.tsx")
    assert.equal(clampSidePaneWidth(1190, 1400), 1190)
    assert.equal(clampSidePaneWidth(1350, 1400), 1190)
    assert.equal(clampSidePaneWidth(200, 1400), 320)
    assert.equal(clampSidePaneWidth(720, 800), 720)
    assert.equal(clampSidePaneWidth(900, 800), 720)
  })

  it("normalizeNewDocPath auto-appends .md and joins folderPath cleanly", async () => {
    const { normalizeNewDocPath } = await import("./WorkspaceDrawer.tsx")
    assert.equal(normalizeNewDocPath("", "meeting-notes"), "meeting-notes.md")
    assert.equal(normalizeNewDocPath("common", "guide"), "common/guide.md")
    assert.equal(normalizeNewDocPath("common", "guide.md"), "common/guide.md")
    assert.equal(normalizeNewDocPath("", "  /draft/spec  "), "draft/spec.md")
    assert.equal(normalizeNewDocPath("", "   "), "")
  })

  it("extractDocBacklinkQueries and matchBacklinkWorkItems match doc path and short key", async () => {
    const { extractDocBacklinkQueries, matchBacklinkWorkItems } = await import("./DocPreview.tsx")
    const queries = extractDocBacklinkQueries("3f49de", "common/guide.md")
    assert.ok(queries.includes("3f49de"))
    assert.ok(queries.includes("common/guide.md"))
    assert.ok(queries.includes("guide.md"))

    const work = [
      { id: "W-1", title: "Review common/guide.md updates", role: "jina", status: "open" },
      { id: "W-2", title: "Unrelated task", role: "alpha", status: "open" },
      { id: "W-3", title: "Follow up on /d/3f49de", role: "minho", status: "in_progress" },
    ]
    const matched = matchBacklinkWorkItems(work, queries)
    assert.deepEqual(matched.map((w) => w.id), ["W-1", "W-3"])
  })

  it("shouldAutoScrollToBottom forces scroll for own messages, respects nearBottom, and suppresses on focusId", async () => {
    const mod = (await import("./messenger.ts")) as Record<string, unknown>
    assert.equal(typeof mod.shouldAutoScrollToBottom, "function")
    const shouldAutoScrollToBottom = mod.shouldAutoScrollToBottom as (opts: {
      isOwnMessage?: boolean
      nearBottom: boolean
      focusId?: string | null
    }) => boolean

    assert.equal(shouldAutoScrollToBottom({ isOwnMessage: true, nearBottom: false }), true)
    assert.equal(shouldAutoScrollToBottom({ isOwnMessage: true, nearBottom: false, focusId: "m-1" }), true)
    assert.equal(shouldAutoScrollToBottom({ isOwnMessage: false, nearBottom: true }), true)
    assert.equal(shouldAutoScrollToBottom({ isOwnMessage: false, nearBottom: false }), false)
    assert.equal(shouldAutoScrollToBottom({ isOwnMessage: false, nearBottom: true, focusId: "m-1" }), false)
    assert.equal(shouldAutoScrollToBottom({ nearBottom: true, focusId: null }), true)
  })

  it("scrollContainerToBottom scrolls immediately and re-adjusts on next animation frame", async () => {
    const mod = (await import("./messenger.ts")) as Record<string, unknown>
    assert.equal(typeof mod.scrollContainerToBottom, "function")
    const scrollContainerToBottom = mod.scrollContainerToBottom as (
      el: { scrollTop: number; scrollHeight: number } | null | undefined,
      scheduleFrame?: (cb: () => void) => unknown,
    ) => void

    assert.doesNotThrow(() => scrollContainerToBottom(null))

    const el = { scrollTop: 0, scrollHeight: 400 }
    const queued: Array<() => void> = []
    scrollContainerToBottom(el, (cb) => {
      queued.push(cb)
      return 1
    })
    assert.equal(el.scrollTop, 400)
    assert.equal(queued.length, 1)

    // Simulate layout/markdown/image height growth before next frame
    el.scrollHeight = 680
    queued[0]()
    assert.equal(el.scrollTop, 680)
  })

  it("createReplySelectHandler sets replyTarget and triggers composer focus immediately", async () => {
    const mod = (await import("./messenger.ts")) as Record<string, unknown>
    assert.equal(typeof mod.createReplySelectHandler, "function")
    const createReplySelectHandler = mod.createReplySelectHandler as (
      setReplyTarget: (m: Message) => void,
      focusComposer: () => void,
    ) => (m: Message) => void

    const calls: string[] = []
    let target: Message | null = null
    let focusSignal = 0
    const onReply = createReplySelectHandler(
      (m) => {
        target = m
        calls.push("reply")
      },
      () => {
        focusSignal += 1
        calls.push("focus")
      },
    )

    const sample: Message = {
      id: "m-focus-1",
      channel_id: "ch-1",
      reply_to_id: null,
      thread_root_id: null,
      author_id: "alice",
      author_kind: "human",
      body: "hello",
      created_at: "2026-12-05T04:00:00Z",
      reactions: [],
      attachments: [],
      approval: null,
    }
    onReply(sample)
    assert.equal(target?.id, "m-focus-1")
    assert.equal(focusSignal, 1)
    assert.deepEqual(calls, ["reply", "focus"])
  })
})

describe("mobile UX — applyIncomingUnread & thread unread isolation", () => {
  const makeState = (): MessengerState => ({
    channels: [
      { id: "ch-1", name: "general", kind: "channel", unread: 0 },
      { id: "ch-2", name: "dev", kind: "channel", unread: 2 },
    ],
    messages: { "ch-1": [], "ch-2": [] },
    alerts: [],
    threadUnreadByRoot: {},
  })

  it("increments threadUnreadByRoot[rootId] for thread messages without polluting parent channel unread", () => {
    const s0 = makeState()
    const threadMsg = msg("m-th-1", {
      channel_id: "ch-1",
      thread_root_id: "root-1",
      author_id: "coder",
      author_kind: "agent",
    })
    const s1 = applyIncomingUnread(s0, threadMsg, "owner", "ch-2", null)
    assert.equal(s1.threadUnreadByRoot?.["root-1"], 1)
    assert.equal(s1.channels.find((c) => c.id === "ch-1")?.unread, 0)
  })

  it("does not increment threadUnreadByRoot when viewer is already inside that active thread", () => {
    const s0 = makeState()
    const threadMsg = msg("m-th-2", {
      channel_id: "ch-1",
      thread_root_id: "root-1",
      author_id: "coder",
      author_kind: "agent",
    })
    const s1 = applyIncomingUnread(s0, threadMsg, "owner", "ch-1", "root-1")
    assert.equal(s1.threadUnreadByRoot?.["root-1"] ?? 0, 0)
    assert.equal(s1.channels.find((c) => c.id === "ch-1")?.unread, 0)
  })

  it("ignores viewer's own human messages for both thread and channel unread", () => {
    const s0 = makeState()
    const ownThreadMsg = msg("m-own-th", {
      channel_id: "ch-1",
      thread_root_id: "root-1",
      author_id: "owner",
      author_kind: "human",
    })
    const ownChannelMsg = msg("m-own-ch", {
      channel_id: "ch-2",
      thread_root_id: null,
      author_id: "owner",
      author_kind: "human",
    })
    const s1 = applyIncomingUnread(s0, ownThreadMsg, "owner", "ch-1", null)
    const s2 = applyIncomingUnread(s1, ownChannelMsg, "owner", "ch-1", null)
    assert.equal(s2.threadUnreadByRoot?.["root-1"] ?? 0, 0)
    assert.equal(s2.channels.find((c) => c.id === "ch-2")?.unread, 2)
  })

  it("increments channel unread for regular channel messages in an inactive channel", () => {
    const s0 = makeState()
    const chMsg = msg("m-ch-1", {
      channel_id: "ch-2",
      thread_root_id: null,
      author_id: "coder",
      author_kind: "agent",
    })
    const s1 = applyIncomingUnread(s0, chMsg, "owner", "ch-1", null)
    assert.equal(s1.channels.find((c) => c.id === "ch-2")?.unread, 3)
    assert.deepEqual(s1.threadUnreadByRoot, {})
  })
})

describe("findDeveloperDocsTarget", () => {
  it("returns { source, path: 'developer' } when a source root tree has a developer directory", async () => {
    const mod = await import("./WorkspaceDrawer.tsx")
    assert.equal(typeof mod.findDeveloperDocsTarget, "function", "findDeveloperDocsTarget export missing")

    assert.deepEqual(
      mod.findDeveloperDocsTarget([
        { name: "company", label: "회사 문서", tree: [{ name: "guide.md", type: "file" }] },
        {
          name: "docs",
          label: "문서",
          tree: [
            { name: "common", type: "dir" },
            { name: "developer", type: "dir" },
          ],
        },
      ]),
      { source: "docs", path: "developer" },
    )

    assert.deepEqual(
      mod.findDeveloperDocsTarget([
        {
          name: "tenant-docs",
          tree: [{ name: "developer", type: "directory" }],
        },
      ]),
      { source: "tenant-docs", path: "developer" },
    )
  })

  it("returns null when no source has a root developer directory", async () => {
    const mod = await import("./WorkspaceDrawer.tsx")
    assert.equal(typeof mod.findDeveloperDocsTarget, "function", "findDeveloperDocsTarget export missing")

    assert.equal(
      mod.findDeveloperDocsTarget([
        { name: "docs", tree: [{ name: "developer", type: "file" }, { name: "guides", type: "dir" }] },
        { name: "empty", tree: [] },
      ]),
      null,
    )
    assert.equal(mod.findDeveloperDocsTarget([]), null)
  })
})

describe("shouldIgnoreScrollEvent", () => {
  it("ignores layout-expansion scroll events during channel switch lock and allows user scroll-up after release", async () => {
    const mod = (await import("./messenger.ts")) as Record<string, unknown>
    assert.equal(typeof mod.shouldIgnoreScrollEvent, "function", "shouldIgnoreScrollEvent export missing")
    const shouldIgnoreScrollEvent = mod.shouldIgnoreScrollEvent as (opts: {
      pendingChannelScroll: boolean
      nowMs: number
      lockUntilMs: number
    }) => boolean

    // Pending channel scroll always ignores scroll events even after time window
    assert.equal(
      shouldIgnoreScrollEvent({ pendingChannelScroll: true, nowMs: 2000, lockUntilMs: 1000 }),
      true,
    )
    // Active time lock ignores scroll events even after pending flag clears
    assert.equal(
      shouldIgnoreScrollEvent({ pendingChannelScroll: false, nowMs: 1100, lockUntilMs: 1250 }),
      true,
    )
    // Once pending is false and lock expired, scroll events are processed normally
    assert.equal(
      shouldIgnoreScrollEvent({ pendingChannelScroll: false, nowMs: 1250, lockUntilMs: 1250 }),
      false,
    )
    assert.equal(
      shouldIgnoreScrollEvent({ pendingChannelScroll: false, nowMs: 1500, lockUntilMs: 1250 }),
      false,
    )

    // Simulate channel switch: scrollTop=0 with growing scrollHeight fires onScroll(nearBottom=false)
    let stick = true
    let atBottom = true
    const onScroll = (nearBottom: boolean, state: { pendingChannelScroll: boolean; nowMs: number; lockUntilMs: number }) => {
      if (shouldIgnoreScrollEvent(state)) return
      stick = nearBottom
      atBottom = nearBottom
    }

    onScroll(false, { pendingChannelScroll: true, nowMs: 1010, lockUntilMs: 1250 })
    assert.equal(stick, true, "stick must stay true while pendingChannelScroll is active")
    assert.equal(atBottom, true, "atBottom must stay true while pendingChannelScroll is active")

    onScroll(false, { pendingChannelScroll: false, nowMs: 1200, lockUntilMs: 1250 })
    assert.equal(stick, true, "stick must stay true while time lock is active")
    assert.equal(atBottom, true, "atBottom must stay true while time lock is active")

    // After lock release, user scrolling up sets stick=false and shows jump-to-bottom
    onScroll(false, { pendingChannelScroll: false, nowMs: 1300, lockUntilMs: 1250 })
    assert.equal(stick, false, "user scroll-up after lock release must set stick=false")
    assert.equal(atBottom, false, "user scroll-up after lock release must set atBottom=false")
  })
})

describe("areMessageItemPropsEqual", () => {
  it("skips re-render for same message with new callback references, and re-renders on UI-affecting prop changes", async () => {
    const mod = (await import("./MessageItem.tsx")) as Record<string, any>
    assert.equal(typeof mod.areMessageItemPropsEqual, "function", "areMessageItemPropsEqual must be exported")
    const cmp = mod.areMessageItemPropsEqual as (prev: any, next: any) => boolean

    const baseMsg = {
      id: "m1",
      channel_id: "c1",
      author_id: "minho",
      author_kind: "agent" as const,
      author_name: "민호",
      body: "hello world",
      reply_to_id: null,
      thread_root_id: null,
      thread_title: null,
      created_at: "2026-12-05T10:00:00.000Z",
      edited_at: null,
      deleted_at: null,
      reactions: [{ emoji: "👍", count: 1, mine: false }],
      attachments: [],
      approval: { status: "pending" as const, decided_by: null, decided_at: null },
    }
    const baseNow = new Date("2026-12-05T10:05:00.000Z")
    const baseProps = {
      message: baseMsg,
      replyCount: 2,
      replyParent: { ...baseMsg, id: "p1", body: "parent" },
      highlighted: false,
      isChannelAdmin: false,
      isPinned: false,
      avatar: { actor_kind: "agent", actor_id: "minho", emoji: "🤖", image_url: null, updated_at: "2026-12-05T09:00:00Z" },
      now: baseNow,
      onReact: () => {},
      onReply: () => {},
      onOpenThread: () => {},
      onOpenDoc: () => {},
      onEdit: () => {},
      onDelete: () => {},
    }

    // (1) Same message + different callback references + same minute bucket -> true (skip re-render)
    assert.equal(
      cmp(baseProps, {
        ...baseProps,
        message: { ...baseMsg, reactions: [{ emoji: "👍", count: 1, mine: false }], attachments: [] },
        now: new Date("2026-12-05T10:05:20.000Z"),
        onReact: () => {},
        onReply: () => {},
        onOpenThread: () => {},
        onOpenDoc: () => {},
        onEdit: () => {},
        onDelete: () => {},
      }),
      true,
      "must return true when only callback references or sub-minute now change",
    )

    // (2) UI-affecting changes -> false (re-render)
    assert.equal(cmp(baseProps, { ...baseProps, message: { ...baseMsg, body: "updated body" } }), false, "body change must re-render")
    assert.equal(cmp(baseProps, { ...baseProps, message: { ...baseMsg, edited_at: "2026-12-05T10:06:00Z" } }), false, "edited_at change must re-render")
    assert.equal(cmp(baseProps, { ...baseProps, message: { ...baseMsg, deleted_at: "2026-12-05T10:06:00Z" } }), false, "deleted_at change must re-render")
    assert.equal(
      cmp(baseProps, { ...baseProps, message: { ...baseMsg, reactions: [{ emoji: "👍", count: 2, mine: true }] } }),
      false,
      "reactions change must re-render",
    )
    assert.equal(
      cmp(baseProps, { ...baseProps, message: { ...baseMsg, approval: { status: "approved", decided_by: "user", decided_at: "2026-12-05T10:06:00Z" } } }),
      false,
      "approval.status change must re-render",
    )
    assert.equal(cmp(baseProps, { ...baseProps, highlighted: true }), false, "highlighted change must re-render")
    assert.equal(cmp(baseProps, { ...baseProps, isChannelAdmin: true }), false, "isChannelAdmin change must re-render")
    assert.equal(cmp(baseProps, { ...baseProps, replyCount: 3 }), false, "replyCount change must re-render")
    assert.equal(
      cmp(baseProps, { ...baseProps, avatar: { ...baseProps.avatar, updated_at: "2026-12-05T10:07:00Z" } }),
      false,
      "avatar.updated_at change must re-render",
    )
    assert.equal(
      cmp(baseProps, { ...baseProps, now: new Date("2026-12-06T00:01:00.000Z") }),
      false,
      "displayed time bucket change (next day) must re-render",
    )
  })
})

describe("shouldToggleMessageActionsOnClick", () => {
  it("toggles on plain message body click and ignores interactive elements, text selection, editing, or deleted messages", async () => {
    const mod = (await import("./MessageItem.tsx")) as Record<string, unknown>
    const fn = mod.shouldToggleMessageActionsOnClick as (opts: {
      closestInteractiveTag: string | null
      selectedText: string
      isEditing: boolean
      isDeleted: boolean
    }) => boolean
    assert.equal(typeof fn, "function", "MessageItem must export shouldToggleMessageActionsOnClick")

    assert.equal(
      fn({ closestInteractiveTag: null, selectedText: "", isEditing: false, isDeleted: false }),
      true,
      "plain message body tap/click must return true",
    )
    assert.equal(
      fn({ closestInteractiveTag: null, selectedText: "   ", isEditing: false, isDeleted: false }),
      true,
      "whitespace-only selection must still return true",
    )

    for (const tag of ["A", "BUTTON", "INPUT", "TEXTAREA", "SELECT", "AUDIO", "VIDEO", "SUMMARY", "LABEL", "a", "button"]) {
      assert.equal(
        fn({ closestInteractiveTag: tag, selectedText: "", isEditing: false, isDeleted: false }),
        false,
        `interactive tag ${tag} must return false`,
      )
    }

    assert.equal(
      fn({ closestInteractiveTag: null, selectedText: "selected text", isEditing: false, isDeleted: false }),
      false,
      "non-empty text selection must return false",
    )
    assert.equal(
      fn({ closestInteractiveTag: null, selectedText: "", isEditing: true, isDeleted: false }),
      false,
      "editing state must return false",
    )
    assert.equal(
      fn({ closestInteractiveTag: null, selectedText: "", isEditing: false, isDeleted: true }),
      false,
      "deleted message must return false",
    )
  })
})

describe("postMessage transient retry and error status preservation", () => {
  it("retries once with the exact same txn_id on 502/503/504/429/408 and succeeds", async () => {
    for (const status of [502, 503, 504, 429, 408]) {
      const seenTxnIds: string[] = []
      const fakeFetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
        const parsed = JSON.parse(String(init?.body ?? "{}")) as { txn_id?: string }
        seenTxnIds.push(parsed.txn_id ?? "")
        if (seenTxnIds.length === 1) {
          return new Response("transient", { status })
        }
        return new Response(
          JSON.stringify({
            id: `m-${status}`,
            channel_id: "c1",
            body: "hello",
            txn_id: parsed.txn_id,
            created_at: 1730000000,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }) as typeof fetch

      const msg = await postMessage("c1", "hello", null, [], fakeFetch, { retryDelayMs: 0 } as Parameters<typeof postMessage>[5])
      assert.equal(msg.id, `m-${status}`)
      assert.equal(seenTxnIds.length, 2, `status ${status} must retry exactly once`)
      assert.ok(seenTxnIds[0].length > 0, "txn_id must be generated")
      assert.equal(seenTxnIds[1], seenTxnIds[0], `status ${status} retry must reuse identical txn_id`)
    }
  })

  it("retries once with the exact same txn_id on network TypeError and succeeds", async () => {
    const seenTxnIds: string[] = []
    const fakeFetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as { txn_id?: string }
      seenTxnIds.push(parsed.txn_id ?? "")
      if (seenTxnIds.length === 1) {
        throw new TypeError("Failed to fetch")
      }
      return new Response(
        JSON.stringify({
          id: "m-net",
          channel_id: "c1",
          body: "hello",
          txn_id: parsed.txn_id,
          created_at: 1730000000,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )
    }) as typeof fetch

    const msg = await postMessage("c1", "hello", null, [], fakeFetch, { retryDelayMs: 0 } as Parameters<typeof postMessage>[5])
    assert.equal(msg.id, "m-net")
    assert.equal(seenTxnIds.length, 2)
    assert.equal(seenTxnIds[1], seenTxnIds[0])
  })

  it("does NOT retry on 400/401/403/404 and throws MessengerApiError with preserved status", async () => {
    for (const status of [400, 401, 403, 404]) {
      let calls = 0
      const fakeFetch = (async () => {
        calls += 1
        return new Response("client error", { status })
      }) as typeof fetch

      await assert.rejects(
        () => postMessage("c1", "hello", null, [], fakeFetch, { retryDelayMs: 0 } as Parameters<typeof postMessage>[5]),
        (err: unknown) => {
          assert.ok(err instanceof MessengerApiError, `status ${status} must throw MessengerApiError`)
          assert.equal(err.status, status)
          assert.equal(err.kind, status === 403 ? "forbidden" : "http")
          return true
        },
      )
      assert.equal(calls, 1, `status ${status} must not be retried`)
    }
  })

  it("throws MessengerApiError after 1 retry when transient error persists", async () => {
    let calls = 0
    const fakeFetch = (async () => {
      calls += 1
      return new Response("bad gateway", { status: 502 })
    }) as typeof fetch

    await assert.rejects(
      () => postMessage("c1", "hello", null, [], fakeFetch, { retryDelayMs: 0 } as Parameters<typeof postMessage>[5]),
      (err: unknown) => {
        assert.ok(err instanceof MessengerApiError)
        assert.equal(err.status, 502)
        assert.equal(err.kind, "http")
        return true
      },
    )
    assert.equal(calls, 2, "transient failure must attempt at most 1 retry (2 total calls)")
  })
})

describe("describeSendError", () => {
  it("returns specific ko and en messages for 401, 403, 429, 502/503/504/408, other HTTP, and network errors", () => {
    const koFallback = getMessengerStrings("ko").sendFailed
    const enFallback = getMessengerStrings("en").sendFailed

    // 401
    const ko401 = describeSendError(new MessengerApiError(401, "http", "Unauthorized"), "ko")
    const en401 = describeSendError(new MessengerApiError(401, "http", "Unauthorized"), "en")
    assert.notEqual(ko401, koFallback)
    assert.notEqual(en401, enFallback)
    assert.match(ko401, /세션|로그인/)
    assert.match(en401, /session|sign in|log in/i)

    // 429
    const ko429 = describeSendError(new MessengerApiError(429, "http", "Too Many Requests"), "ko")
    const en429 = describeSendError(new MessengerApiError(429, "http", "Too Many Requests"), "en")
    assert.notEqual(ko429, koFallback)
    assert.notEqual(en429, enFallback)
    assert.match(ko429, /요청|잠시/)
    assert.match(en429, /too many|wait|moment/i)

    // 504 (and 502/503/408)
    for (const status of [502, 503, 504, 408]) {
      const koT = describeSendError(new MessengerApiError(status, "http", `HTTP ${status}`), "ko")
      const enT = describeSendError(new MessengerApiError(status, "http", `HTTP ${status}`), "en")
      assert.ok(koT.includes(String(status)), `ko message for ${status} must include status code`)
      assert.ok(enT.includes(String(status)), `en message for ${status} must include status code`)
      assert.notEqual(koT, koFallback)
      assert.notEqual(enT, enFallback)
    }

    // Other HTTP (e.g. 500)
    const ko500 = describeSendError(new MessengerApiError(500, "http", "Internal"), "ko")
    const en500 = describeSendError(new MessengerApiError(500, "http", "Internal"), "en")
    assert.ok(ko500.includes(koFallback) && ko500.includes("HTTP 500"))
    assert.ok(en500.includes(enFallback) && en500.includes("HTTP 500"))

    // Network TypeError
    const koNet = describeSendError(new TypeError("Failed to fetch"), "ko")
    const enNet = describeSendError(new TypeError("Failed to fetch"), "en")
    assert.notEqual(koNet, koFallback)
    assert.notEqual(enNet, enFallback)
    assert.match(koNet, /네트워크|연결/)
    assert.match(enNet, /network|connection/i)

    // Unknown fallback preserved
    assert.equal(describeSendError(new Error("boom"), "ko"), koFallback)
    assert.equal(describeSendError(new Error("boom"), "en"), enFallback)
  })
})

describe("mentions inbox clear cursor and filtering", () => {
  it("persists naia_mentions_cleared_after safely and hides cleared mentions while showing newer arrivals", async () => {
    const mod = await import("./messenger") as Record<string, unknown>
    assert.equal(mod.MENTIONS_CLEARED_AFTER_KEY, "naia_mentions_cleared_after")

    const readCursor = mod.readMentionsClearedAfter as (storage?: Pick<Storage, "getItem"> | null) => { clearedAt: number; lastMessageId?: string } | null
    const writeCursor = mod.writeMentionsClearedAfter as (cursor: { clearedAt: number; lastMessageId?: string }, storage?: Pick<Storage, "setItem"> | null) => void
    const computeCursor = mod.computeMentionsClearedCursor as (mentions: Array<{ message_id: string; channel_id: string; author: string; body: string; created_at: number | string; thread_root_id: string | null; unread: boolean }>, nowMs?: number) => { clearedAt: number; lastMessageId?: string }
    const filterCleared = mod.filterClearedMentions as <T extends { message_id: string; created_at: number | string }>(mentions: T[], cursor: { clearedAt: number; lastMessageId?: string } | null) => T[]
    const collectUnread = mod.collectUnreadMentionLatestByChannel as (mentions: Array<{ message_id: string; channel_id: string; created_at: number | string; unread: boolean }>) => Array<{ channelId: string; lastMessageId: string }>

    assert.equal(typeof readCursor, "function")
    assert.equal(typeof writeCursor, "function")
    assert.equal(typeof computeCursor, "function")
    assert.equal(typeof filterCleared, "function")
    assert.equal(typeof collectUnread, "function")

    // SSR / null storage safety
    assert.equal(readCursor(null), null)
    assert.doesNotThrow(() => writeCursor({ clearedAt: 1000 }, null))

    const store = new Map<string, string>()
    const fakeStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v) },
    }

    const oldMentions = [
      { message_id: "01M001", channel_id: "ch-1", author: "a", body: "old 1", created_at: 1000, thread_root_id: null, unread: true },
      { message_id: "01M002", channel_id: "ch-1", author: "b", body: "old 2", created_at: 2000, thread_root_id: null, unread: true },
      { message_id: "01M003", channel_id: "ch-2", author: "c", body: "old 3", created_at: 1500, thread_root_id: null, unread: false },
    ]

    const unreadTargets = collectUnread(oldMentions)
    assert.deepEqual(unreadTargets, [{ channelId: "ch-1", lastMessageId: "01M002" }])

    const cursor = computeCursor(oldMentions, 1800)
    assert.equal(cursor.clearedAt, 2000)
    assert.equal(cursor.lastMessageId, "01M003")

    writeCursor(cursor, fakeStorage)
    assert.ok(store.has("naia_mentions_cleared_after"))
    const restored = readCursor(fakeStorage)
    assert.deepEqual(restored, cursor)

    // Reopening after clear hides all previously cleared mentions
    assert.deepEqual(filterCleared(oldMentions, restored), [])

    // Newly arrived mentions after clear are shown
    const withNew = [
      ...oldMentions,
      { message_id: "01M004", channel_id: "ch-2", author: "d", body: "new 1", created_at: 2500, thread_root_id: null, unread: true },
    ]
    const visible = filterCleared(withNew, restored)
    assert.equal(visible.length, 1)
    assert.equal(visible[0].message_id, "01M004")
  })
})

describe("WorkspaceDrawer docs helpers (dir parsing, flattenPortalTree, pickDefaultDoc, filterFlattenedDocs, resolveAutoSelectedDocKey)", () => {
  it("parsePortalFolderResponse classifies both 'directory' and 'dir' entries as folders", async () => {
    const { parsePortalFolderResponse } = await import("./WorkspaceDrawer.tsx")
    const parsed = parsePortalFolderResponse(
      {
        entries: [
          { name: "developer", type: "dir" },
          { name: "common", type: "directory" },
          { name: "README.md", type: "file", title: "시작 가이드" },
        ],
      },
      "",
    )
    assert.deepEqual(parsed.folders, ["developer", "common"])
    assert.equal(parsed.files.length, 1)
    assert.equal(parsed.files[0]?.name, "README.md")
    assert.equal(parsed.files[0]?.title, "시작 가이드")
  })

  it("flattenPortalTree recursively extracts docs and filters by activeSource", async () => {
    const mod = (await import("./WorkspaceDrawer.tsx")) as Record<string, unknown>
    assert.equal(typeof mod.flattenPortalTree, "function", "flattenPortalTree must be exported")
    const flattenPortalTree = mod.flattenPortalTree as (
      sources: Array<{ name: string; label?: string; tree?: unknown[] }>,
      activeSource?: string,
    ) => Array<{ source: string; name: string; path: string; title?: string }>

    const sources = [
      {
        name: "adk",
        label: "ADK",
        tree: [
          { name: "README.md", type: "file", title: "ADK 홈" },
          {
            name: "developer",
            type: "dir",
            children: [
              {
                name: "product",
                type: "directory",
                children: [
                  { name: "guide.md", type: "file", title: "제품 가이드" },
                ],
              },
            ],
          },
        ],
      },
      {
        name: "ops",
        label: "Ops",
        tree: [{ name: "runbook.md", type: "file", title: "운영 런북" }],
      },
    ]

    const all = flattenPortalTree(sources)
    assert.equal(all.length, 3)
    assert.deepEqual(
      all.map((d) => `${d.source}:${d.path}`),
      ["adk:README.md", "adk:developer/product/guide.md", "ops:runbook.md"],
    )
    assert.equal(all[1]?.title, "제품 가이드")

    const onlyAdk = flattenPortalTree(sources, "adk")
    assert.equal(onlyAdk.length, 2)
    assert.ok(onlyAdk.every((d) => d.source === "adk"))
  })

  it("pickDefaultDoc prefers README.md, then index.md, then first .md file", async () => {
    const mod = (await import("./WorkspaceDrawer.tsx")) as Record<string, unknown>
    assert.equal(typeof mod.pickDefaultDoc, "function", "pickDefaultDoc must be exported")
    const pickDefaultDoc = mod.pickDefaultDoc as (
      source: { name: string; tree?: unknown[] } | null | undefined,
    ) => { source: string; name: string; path: string; title?: string } | null

    // 1. README.md preferred over other files and index.md
    const withReadme = pickDefaultDoc({
      name: "adk",
      tree: [
        { name: "alpha.md", type: "file" },
        { name: "index.md", type: "file" },
        { name: "README.md", type: "file", title: "홈" },
      ],
    })
    assert.equal(withReadme?.path, "README.md")

    // 2. index.md preferred when no README.md
    const withIndex = pickDefaultDoc({
      name: "adk",
      tree: [
        { name: "alpha.md", type: "file" },
        { name: "index.md", type: "file" },
      ],
    })
    assert.equal(withIndex?.path, "index.md")

    // 3. First .md file when neither README.md nor index.md exists
    const nestedOnly = pickDefaultDoc({
      name: "adk",
      tree: [
        { name: "notes.txt", type: "file" },
        {
          name: "guides",
          type: "dir",
          children: [{ name: "intro.md", type: "file", title: "소개" }],
        },
      ],
    })
    assert.equal(nestedOnly?.path, "guides/intro.md")

    // 4. null when no .md exists
    assert.equal(pickDefaultDoc({ name: "empty", tree: [{ name: "a.txt", type: "file" }] }), null)
    assert.equal(pickDefaultDoc(null), null)
  })

  it("filterFlattenedDocs matches title/name/path case-insensitively and caps at 40", async () => {
    const mod = (await import("./WorkspaceDrawer.tsx")) as Record<string, unknown>
    assert.equal(typeof mod.filterFlattenedDocs, "function", "filterFlattenedDocs must be exported")
    const filterFlattenedDocs = mod.filterFlattenedDocs as (
      docs: Array<{ source: string; name: string; path: string; title?: string }>,
      query: string,
      limit?: number,
    ) => Array<{ source: string; name: string; path: string; title?: string }>

    const docs = Array.from({ length: 50 }, (_, i) => ({
      source: "adk",
      name: `doc-${i}.md`,
      path: `developer/nested/doc-${i}.md`,
      title: i === 7 ? "특수 검색 가이드" : `문서 ${i}`,
    }))

    assert.equal(filterFlattenedDocs(docs, "특수 검색").length, 1)
    assert.equal(filterFlattenedDocs(docs, "특수 검색")[0]?.path, "developer/nested/doc-7.md")
    assert.equal(filterFlattenedDocs(docs, "DEVELOPER/NESTED").length, 40)
    assert.equal(filterFlattenedDocs(docs, "   ").length, 0)
  })

  it("resolveAutoSelectedDocKey auto-selects default doc only on live portal load when not browsing list", async () => {
    const mod = (await import("./WorkspaceDrawer.tsx")) as Record<string, unknown>
    assert.equal(typeof mod.resolveAutoSelectedDocKey, "function", "resolveAutoSelectedDocKey must be exported")
    const resolveAutoSelectedDocKey = mod.resolveAutoSelectedDocKey as (args: {
      hasInitialDocs: boolean
      userBrowsingList: boolean
      selectedDocKey: string | null
      source: { name: string; tree?: unknown[] } | null | undefined
    }) => string | null

    const src = {
      name: "adk",
      tree: [{ name: "README.md", type: "file", title: "ADK 홈" }],
    }

    assert.equal(
      resolveAutoSelectedDocKey({ hasInitialDocs: false, userBrowsingList: false, selectedDocKey: null, source: src }),
      "/d/adk/README.md",
    )
    assert.equal(
      resolveAutoSelectedDocKey({ hasInitialDocs: true, userBrowsingList: false, selectedDocKey: null, source: src }),
      null,
    )
    assert.equal(
      resolveAutoSelectedDocKey({ hasInitialDocs: false, userBrowsingList: true, selectedDocKey: null, source: src }),
      null,
    )
    assert.equal(
      resolveAutoSelectedDocKey({
        hasInitialDocs: false,
        userBrowsingList: false,
        selectedDocKey: "/d/adk/other.md",
        source: src,
      }),
      "/d/adk/other.md",
    )
  })
})

describe("WorkspaceDrawer calendar & work dashboard helpers", () => {
  it("buildCalendarMonthGrid builds Sunday-start 35 or 42 cells with month boundaries", async () => {
    const mod = (await import("./WorkspaceDrawer.tsx")) as Record<string, unknown>
    assert.equal(typeof mod.buildCalendarMonthGrid, "function", "buildCalendarMonthGrid must be exported")
    const buildCalendarMonthGrid = mod.buildCalendarMonthGrid as (
      year: number,
      monthIndex0: number,
    ) => Array<{ dateStr: string; day: number; inCurrentMonth: boolean }>

    // 2026-12: Dec 1 is Tuesday (dow=2), 31 days -> 2+31=33 -> 35 cells
    const dec2026 = buildCalendarMonthGrid(2026, 11)
    assert.equal(dec2026.length, 35)
    assert.equal(dec2026[0]?.dateStr, "2026-11-29")
    assert.equal(dec2026[0]?.inCurrentMonth, false)
    assert.equal(dec2026[2]?.dateStr, "2026-12-01")
    assert.equal(dec2026[2]?.day, 1)
    assert.equal(dec2026[2]?.inCurrentMonth, true)
    assert.equal(dec2026[32]?.dateStr, "2026-12-31")
    assert.equal(dec2026[32]?.inCurrentMonth, true)
    assert.equal(dec2026[34]?.dateStr, "2027-01-02")
    assert.equal(dec2026[34]?.inCurrentMonth, false)

    // 2026-08: Aug 1 is Saturday (dow=6), 31 days -> 6+31=37 -> 42 cells
    const aug2026 = buildCalendarMonthGrid(2026, 7)
    assert.equal(aug2026.length, 42)
    assert.equal(aug2026[6]?.dateStr, "2026-08-01")
    assert.equal(aug2026[6]?.inCurrentMonth, true)
  })

  it("groupScheduleByDate groups schedule items by YYYY-MM-DD from startDate, start_at, or date", async () => {
    const mod = (await import("./WorkspaceDrawer.tsx")) as Record<string, unknown>
    assert.equal(typeof mod.groupScheduleByDate, "function", "groupScheduleByDate must be exported")
    const groupScheduleByDate = mod.groupScheduleByDate as (
      items: Array<{ id: string; title: string; startDate?: string; start_at?: string; date?: string }>,
    ) => Record<string, Array<{ id: string; title: string }>>

    const grouped = groupScheduleByDate([
      { id: "1", title: "A", startDate: "2026-12-10" },
      { id: "2", title: "B", start_at: "2026-12-10T14:00:00Z" },
      { id: "3", title: "C", date: "2026-12-15" },
    ])
    assert.equal(grouped["2026-12-10"]?.length, 2)
    assert.equal(grouped["2026-12-15"]?.length, 1)
  })

  it("summarizeWorkspaceWork counts statuses and aggregates dynamic groups", async () => {
    const mod = (await import("./WorkspaceDrawer.tsx")) as Record<string, unknown>
    assert.equal(typeof mod.summarizeWorkspaceWork, "function", "summarizeWorkspaceWork must be exported")
    const summarizeWorkspaceWork = mod.summarizeWorkspaceWork as (
      items: Array<{ id: string; title: string; role: string; status: string; group_id?: string | null; group?: string | null }>,
    ) => { total: number; inProgress: number; pending: number; done: number; groups: Array<{ key: string; count: number }> }

    const summary = summarizeWorkspaceWork([
      { id: "w1", title: "T1", role: "dev", status: "running", group_id: "platform" },
      { id: "w2", title: "T2", role: "dev", status: "review", group: "platform" },
      { id: "w3", title: "T3", role: "ops", status: "pending" },
      { id: "w4", title: "T4", role: "qa", status: "completed", group: "qa-team" },
      { id: "w5", title: "T5", role: "ops", status: "blocked" },
    ])
    assert.equal(summary.total, 5)
    assert.equal(summary.inProgress, 2)
    assert.equal(summary.pending, 2)
    assert.equal(summary.done, 1)
    const groupMap = Object.fromEntries(summary.groups.map((g) => [g.key, g.count]))
    assert.equal(groupMap["platform"], 2)
    assert.equal(groupMap["ops"], 2)
    assert.equal(groupMap["qa-team"], 1)
  })

  it("summarizeWorkspaceWork classifies canonical 'open' status as inProgress", async () => {
    const mod = (await import("./WorkspaceDrawer.tsx")) as Record<string, unknown>
    const summarizeWorkspaceWork = mod.summarizeWorkspaceWork as (
      items: Array<{ id: string; title: string; status: string }>,
    ) => { total: number; inProgress: number; pending: number; done: number; groups: Array<{ key: string; count: number }> }

    const summary = summarizeWorkspaceWork([{ id: "w1", title: "t", status: "open" }])
    assert.equal(summary.total, 1)
    assert.equal(summary.inProgress, 1)
    assert.equal(summary.pending, 0)
    assert.equal(summary.done, 0)
  })
})

describe("Approval code extraction & template helpers", () => {
  it("extractApprovalCodesFromBody extracts known prefixes and backtick codes, ignores URLs/words, deduplicates and caps at 5", async () => {
    const mod = (await import("./messenger.ts")) as Record<string, unknown>
    assert.equal(typeof mod.extractApprovalCodesFromBody, "function", "extractApprovalCodesFromBody must be exported")
    const extract = mod.extractApprovalCodesFromBody as (body: string) => string[]

    // Known prefixes + backtick-wrapped code + deduplication
    const body = [
      "배포 요청: DEPLOY-86CD51 확인 부탁드립니다.",
      "메일 발송: MAIL-1A2B3C (중복: DEPLOY-86CD51)",
      "커스텀 코드: `PLAN-9F8E7D`",
      "일반 URL: https://example.com/DEPLOY-999999/test?code=MAIL-888888",
      "일반 단어: well-known, multi-step-1234, foo-bar123",
    ].join("\n")
    assert.deepEqual(extract(body), ["DEPLOY-86CD51", "MAIL-1A2B3C", "PLAN-9F8E7D"])

    // Cap at 5 unique codes
    const many = "DEPLOY-AAAA11 MAIL-BBBB22 APPROVE-CCCC33 ADK-DDDD44 NAIA-EEEE55 AX-FFFF66 PROD-GGGG77"
    assert.deepEqual(extract(many), [
      "DEPLOY-AAAA11",
      "MAIL-BBBB22",
      "APPROVE-CCCC33",
      "ADK-DDDD44",
      "NAIA-EEEE55",
    ])

    // Empty / non-matching
    assert.deepEqual(extract(""), [])
    assert.deepEqual(extract("hello-world test-1234 https://naia.land/d/ADK-123456"), [])
  })

  it("extractApprovalCodesFromBody ignores placeholder codes and fenced code blocks while preserving valid codes", async () => {
    const mod = (await import("./messenger.ts")) as Record<string, unknown>
    const extract = mod.extractApprovalCodesFromBody as (body: string) => string[]

    assert.deepEqual(
      extract("기존 `ChatApprovalCard.tsx`가 무클릭 코드 입력(`APPROVE-XXXXXXXX`) 전용이라"),
      [],
    )
    assert.deepEqual(extract("예시: `DEPLOY-XXXX`, `APPROVE-000000`, `DEPLOY-EXAMPLE`"), [])
    assert.deepEqual(extract("```\nDEPLOY-86CD51\n```"), [])
    assert.deepEqual(extract("화면 `SCR-04`, 이슈 `TECH-01`, 인코딩 `UTF-8` 확인"), [])
    assert.deepEqual(
      extract("승인 코드: DEPLOY-86CD51, PROD-WEB-PICKLE-AF29, `PLAN-1A2B3C`, `STEP-01`, MAIL-217BBD"),
      ["DEPLOY-86CD51", "PROD-WEB-PICKLE-AF29", "PLAN-1A2B3C", "STEP-01", "MAIL-217BBD"],
    )
  })

  it("hasApprovalCodeContext returns true only for #업무-요청 channel or explicit approval object", async () => {
    const mod = (await import("./messenger.ts")) as Record<string, unknown>
    assert.equal(typeof mod.hasApprovalCodeContext, "function", "hasApprovalCodeContext must be exported")
    const hasCtx = mod.hasApprovalCodeContext as (
      body: string,
      opts?: { channelId?: string | null; hasApproval?: boolean },
    ) => boolean

    assert.equal(
      hasCtx("기존 `ChatApprovalCard.tsx`가 무클릭 코드 입력(`APPROVE-XXXXXXXX`) 전용이라", {
        channelId: "ch-01m8zaxqsrnavcmhse98g1sgng",
        hasApproval: false,
      }),
      false,
    )
    assert.equal(
      hasCtx("예시 `승인 코드` 언급", {
        channelId: "ch-01m8zaxqsrnavcmhse98g1sgng",
        hasApproval: false,
      }),
      false,
    )
    assert.equal(
      hasCtx("승인 코드: DEPLOY-86CD51", {
        channelId: "ch-01m8zaxqsrnavcmhse98g1sgng",
        hasApproval: false,
      }),
      false,
    )
    assert.equal(
      hasCtx("승인 요청: `SCR-04`", {
        channelId: "ch-01m8zaxqsrnavcmhse98g1sgng",
      }),
      false,
    )
    assert.equal(hasCtx("DEPLOY-86CD51", { channelId: "업무-요청" }), true)
    assert.equal(hasCtx("DEPLOY-86CD51", { channelId: "general", hasApproval: true }), true)
  })

  it("formatApprovalCopyTemplate formats ko and en approval copy templates", async () => {
    const mod = (await import("./messenger.ts")) as Record<string, unknown>
    assert.equal(typeof mod.formatApprovalCopyTemplate, "function", "formatApprovalCopyTemplate must be exported")
    const format = mod.formatApprovalCopyTemplate as (code: string, locale?: "ko" | "en") => string

    assert.equal(format("DEPLOY-86CD51", "ko"), "DEPLOY-86CD51 승인")
    assert.equal(format("DEPLOY-86CD51", "en"), "DEPLOY-86CD51 approve")
    assert.equal(format("MAIL-1A2B3C"), "MAIL-1A2B3C 승인")
  })
})

describe("resolveMobileBackAction priority & double-back exit guard", () => {
  it("prioritizes close-panel > close-thread > show-channel-list > prompt-exit > allow-exit", () => {
    assert.equal(
      resolveMobileBackAction({
        hasOpenPanel: true,
        hasActiveThread: true,
        isMobileChatView: true,
        nowMs: 10_000,
        lastExitPromptMs: 9_500,
      }),
      "close-panel",
    )
    assert.equal(
      resolveMobileBackAction({
        hasOpenPanel: false,
        hasActiveThread: true,
        isMobileChatView: true,
        nowMs: 10_000,
        lastExitPromptMs: 9_500,
      }),
      "close-thread",
    )
    assert.equal(
      resolveMobileBackAction({
        hasOpenPanel: false,
        hasActiveThread: false,
        isMobileChatView: true,
        nowMs: 10_000,
        lastExitPromptMs: 9_500,
      }),
      "show-channel-list",
    )
    assert.equal(
      resolveMobileBackAction({
        hasOpenPanel: false,
        hasActiveThread: false,
        isMobileChatView: false,
        nowMs: 10_000,
        lastExitPromptMs: 0,
      }),
      "prompt-exit",
    )
    assert.equal(
      resolveMobileBackAction({
        hasOpenPanel: false,
        hasActiveThread: false,
        isMobileChatView: false,
        nowMs: 11_500,
        lastExitPromptMs: 10_000,
      }),
      "allow-exit",
    )
    assert.equal(
      resolveMobileBackAction({
        hasOpenPanel: false,
        hasActiveThread: false,
        isMobileChatView: false,
        nowMs: 12_000,
        lastExitPromptMs: 10_000,
      }),
      "allow-exit",
    )
    assert.equal(
      resolveMobileBackAction({
        hasOpenPanel: false,
        hasActiveThread: false,
        isMobileChatView: false,
        nowMs: 12_001,
        lastExitPromptMs: 10_000,
      }),
      "prompt-exit",
    )
  })

  it("honors custom exitWindowMs", () => {
    assert.equal(
      resolveMobileBackAction({
        hasOpenPanel: false,
        hasActiveThread: false,
        isMobileChatView: false,
        nowMs: 10_800,
        lastExitPromptMs: 10_000,
        exitWindowMs: 1000,
      }),
      "allow-exit",
    )
    assert.equal(
      resolveMobileBackAction({
        hasOpenPanel: false,
        hasActiveThread: false,
        isMobileChatView: false,
        nowMs: 11_001,
        lastExitPromptMs: 10_000,
        exitWindowMs: 1000,
      }),
      "prompt-exit",
    )
  })
})

describe("resolveInFrameDocKey (DocPreview in-frame link navigation)", () => {
  it("resolves /docs?source&path, /d/<key>, relative .md, parent ../, and rejects root-escape / external / anchor links", async () => {
    const { resolveInFrameDocKey } = await import("./DocPreview.tsx")
    // 1. /docs?source=adk&path=business%2F01.md -> /d/adk/business/01.md
    assert.equal(
      resolveInFrameDocKey("/docs?source=adk&path=business%2F01.md", "adk", "README.md"),
      "/d/adk/business/01.md",
    )
    // Same-origin absolute /docs URL
    assert.equal(
      resolveInFrameDocKey(
        "https://dashboard.example.com/docs?source=adk&path=business%2F01.md#intro",
        "adk",
        "README.md",
        "https://dashboard.example.com",
      ),
      "/d/adk/business/01.md",
    )
    // 2. /d/abc123 -> /d/abc123 (hash stripped)
    assert.equal(resolveInFrameDocKey("/d/abc123", "adk", "README.md"), "/d/abc123")
    assert.equal(resolveInFrameDocKey("/d/abc123#sec", "adk", "README.md"), "/d/abc123")
    assert.equal(resolveInFrameDocKey("/d/adk/../secret.md", "adk", "README.md"), null)
    // 3. Relative markdown link
    assert.equal(
      resolveInFrameDocKey("01-personal.md", "adk", "business/교육프로그램/00-index.md"),
      "/d/adk/business/교육프로그램/01-personal.md",
    )
    assert.equal(
      resolveInFrameDocKey("./sub/a.md#section-1", "adk", "business/교육프로그램/00-index.md"),
      "/d/adk/business/교육프로그램/sub/a.md",
    )
    // 4. Parent relative link & root escape rejection
    assert.equal(
      resolveInFrameDocKey("../common/a.md", "adk", "business/교육프로그램/00-index.md"),
      "/d/adk/business/common/a.md",
    )
    assert.equal(
      resolveInFrameDocKey("../../../etc/passwd", "adk", "business/교육프로그램/00-index.md"),
      null,
    )
    assert.equal(
      resolveInFrameDocKey("../../../etc/passwd.md", "adk", "business/교육프로그램/00-index.md"),
      null,
    )
    // 5. External URL, #anchor, empty, mailto/tel/javascript -> null
    assert.equal(
      resolveInFrameDocKey("https://example.com/a.md", "adk", "README.md", "https://dashboard.example.com"),
      null,
    )
    assert.equal(resolveInFrameDocKey("#anchor", "adk", "README.md"), null)
    assert.equal(resolveInFrameDocKey("", "adk", "README.md"), null)
    assert.equal(resolveInFrameDocKey("mailto:test@example.com", "adk", "README.md"), null)
    assert.equal(resolveInFrameDocKey("tel:010-0000-0000", "adk", "README.md"), null)
    assert.equal(resolveInFrameDocKey("javascript:alert(1)", "adk", "README.md"), null)
  })
})

describe("Group client helpers (Stage 4)", () => {
  it("createGroup and updateGroup forward has_docs_box, visibility, and master_agent_id", async () => {
    const { createGroup, updateGroup } = await import("./messenger.ts")
    const calls: Array<{ url: string; method?: string; body?: unknown }> = []
    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        url: String(input),
        method: init?.method,
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      })
      return new Response(
        JSON.stringify({
          id: "g1",
          handle: "admin",
          name: "행정",
          has_docs_box: true,
          visibility: "restricted",
          master_agent_id: "jina",
          members: [],
          created_at: 1000,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )
    }) as typeof fetch

    await createGroup(
      {
        handle: "admin",
        name: "행정",
        has_docs_box: true,
        visibility: "restricted",
        master_agent_id: "jina",
      },
      mockFetch,
    )
    await updateGroup(
      "g1",
      {
        has_docs_box: false,
        visibility: "open",
        master_agent_id: null,
      },
      mockFetch,
    )

    assert.equal(calls.length, 2)
    assert.equal(calls[0].method, "POST")
    assert.deepEqual(calls[0].body, {
      handle: "admin",
      name: "행정",
      has_docs_box: true,
      visibility: "restricted",
      master_agent_id: "jina",
    })
    assert.equal(calls[1].method, "PATCH")
    assert.deepEqual(calls[1].body, {
      has_docs_box: false,
      visibility: "open",
      master_agent_id: null,
    })
  })
})

describe("assistant DM sidebar pinning and fetchMessengerRoles", () => {
  it("fetchMessengerRoles preserves roles and assistantRoleId from /roles response", async () => {
    const mod = await import("./messenger.ts") as Record<string, unknown>
    assert.equal(typeof mod.fetchMessengerRoles, "function", "fetchMessengerRoles must be exported")
    const fetchMessengerRoles = mod.fetchMessengerRoles as (
      fetchFn?: typeof fetch,
    ) => Promise<{ roles: Array<{ id: string; label: string }>; assistantRoleId: string | null }>

    const mockFetch = (async () =>
      new Response(
        JSON.stringify({
          roles: [
            { id: "assistant", label: "비서" },
            { id: "reviewer", label: "검토" },
          ],
          assistantRoleId: "assistant",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )) as unknown as typeof fetch

    const res = await fetchMessengerRoles(mockFetch)
    assert.equal(res.assistantRoleId, "assistant")
    assert.equal(res.roles.length, 2)
  })

  it("partitionSidebarDms separates pinned assistant DM without duplicates", async () => {
    const mod = await import("./messenger.ts") as Record<string, unknown>
    assert.equal(typeof mod.partitionSidebarDms, "function", "partitionSidebarDms must be exported")
    const partitionSidebarDms = mod.partitionSidebarDms as (
      dmChannels: Array<{ id: string; name: string; kind: "dm"; unread: number }>,
      pinnedAssistantId: string | null | undefined,
      viewerId?: string | null,
      roles?: Array<{ id: string; label: string }>,
    ) => { pinnedDm: { id: string } | null; otherDms: Array<{ id: string }> }

    const dms = [
      { id: "dm:reviewer", name: "reviewer", kind: "dm" as const, unread: 0 },
      { id: "dm:assistant", name: "assistant", kind: "dm" as const, unread: 2 },
      { id: "dm:ops", name: "ops", kind: "dm" as const, unread: 0 },
    ]
    const partitioned = partitionSidebarDms(dms, "assistant")
    assert.equal(partitioned.pinnedDm?.id, "dm:assistant")
    assert.deepEqual(
      partitioned.otherDms.map((d) => d.id),
      ["dm:reviewer", "dm:ops"],
    )

    const none = partitionSidebarDms(dms, null)
    assert.equal(none.pinnedDm, null)
    assert.equal(none.otherDms.length, 3)

    // Real production DM names ("luke · alpha" with hash IDs) match assistant ID & extract peer ID for face avatars
    const extractDmPeerId = mod.extractDmPeerId as (
      ch: { id: string; name: string },
      viewerId?: string | null,
      roles?: Array<{ id: string; label: string }>,
    ) => string
    const roles = [
      { id: "alpha", label: "알파" },
      { id: "jina", label: "지나" },
      { id: "minho", label: "민호" },
    ]
    assert.equal(extractDmPeerId({ id: "dm:abc123", name: "luke · jina" }, "luke", roles), "jina")
    assert.equal(extractDmPeerId({ id: "dm:def456", name: "luke · alpha" }, null, roles), "alpha")
    assert.equal(extractDmPeerId({ id: "dm:ghi789", name: "luke · 알파" }, "luke", roles), "alpha")
    // When viewerId does not match any token in channel.name, fall through to role resolution (never return parts[0] human handle)
    assert.equal(extractDmPeerId({ id: "dm:jkl012", name: "luke · alpha" }, "owner", roles), "alpha")
    assert.equal(extractDmPeerId({ id: "dm:mno345", name: "luke · 알파" }, "owner", roles), "alpha")

    const prodDms = [
      { id: "dm:111", name: "luke · jina", kind: "dm" as const, unread: 0 },
      { id: "dm:222", name: "luke · alpha", kind: "dm" as const, unread: 1 },
      { id: "dm:333", name: "luke · minho", kind: "dm" as const, unread: 0 },
    ]
    const prodPartitioned = partitionSidebarDms(prodDms, "alpha")
    assert.equal(prodPartitioned.pinnedDm?.id, "dm:222")
    assert.deepEqual(prodPartitioned.otherDms.map((d) => d.id), ["dm:111", "dm:333"])

    // When viewer itself is "alpha", neither hash DMs, legacy dm:<other>:alpha IDs, nor localized "알파 · 지나" falsely pin
    assert.equal(extractDmPeerId({ id: "dm:444", name: "알파 · 지나" }, "alpha", roles), "jina")
    const selfViewerPartitioned = partitionSidebarDms(
      [
        { id: "dm:444", name: "alpha · jina", kind: "dm" as const, unread: 0 },
        { id: "dm:jina:alpha", name: "알파 · 지나", kind: "dm" as const, unread: 0 },
      ],
      "alpha",
      "alpha",
      roles,
    )
    assert.equal(selfViewerPartitioned.pinnedDm, null)
    assert.deepEqual(selfViewerPartitioned.otherDms.map((d) => d.id), ["dm:444", "dm:jina:alpha"])
  })
})

describe("createCoalescedRefetch & MessengerView refetch coalescing (P0 429 guard)", () => {
  it("coalesces 50 consecutive trigger() calls into 1 execution", async () => {
    const mod = (await import("./messenger.ts")) as Record<string, unknown>
    assert.equal(typeof mod.createCoalescedRefetch, "function", "createCoalescedRefetch must be exported")
    const createCoalescedRefetch = mod.createCoalescedRefetch as <T>(
      fn: () => Promise<T>,
      opts?: { debounceMs?: number; minIntervalMs?: number },
    ) => { trigger: (immediate?: boolean) => Promise<T | undefined>; cancel: () => void }

    let calls = 0
    const refetch = createCoalescedRefetch(
      async () => {
        calls++
        return calls
      },
      { debounceMs: 30, minIntervalMs: 60 },
    )

    const promises: Array<Promise<number | undefined>> = []
    for (let i = 0; i < 50; i++) {
      promises.push(refetch.trigger())
    }
    await Promise.all(promises)
    await new Promise((r) => setTimeout(r, 100))
    refetch.cancel()

    assert.ok(calls >= 1 && calls <= 2, `expected 1..2 coalesced calls for 50 triggers, got ${calls}`)
    assert.equal(calls, 1)
  })

  it("enforces maxConcurrent = 1 during in-flight requests and runs at most 1 trailing refresh", async () => {
    const mod = (await import("./messenger.ts")) as Record<string, unknown>
    assert.equal(typeof mod.createCoalescedRefetch, "function", "createCoalescedRefetch must be exported")
    const createCoalescedRefetch = mod.createCoalescedRefetch as <T>(
      fn: () => Promise<T>,
      opts?: { debounceMs?: number; minIntervalMs?: number },
    ) => { trigger: (immediate?: boolean) => Promise<T | undefined>; cancel: () => void }

    let active = 0
    let maxConcurrent = 0
    let calls = 0
    const refetch = createCoalescedRefetch(
      async () => {
        calls++
        active++
        maxConcurrent = Math.max(maxConcurrent, active)
        await new Promise((r) => setTimeout(r, 35))
        active--
        return calls
      },
      { debounceMs: 20, minIntervalMs: 40 },
    )

    const first = refetch.trigger(true)
    // Fire 10 overlapping triggers while first is in-flight
    for (let i = 0; i < 10; i++) {
      void refetch.trigger()
    }
    // Immediate trigger while in-flight must also share the same in-flight promise
    const shared = refetch.trigger(true)
    const [r1, r2] = await Promise.all([first, shared])
    assert.equal(r1, 1)
    assert.equal(r2, 1)

    // Wait for trailing execution after minIntervalMs
    await new Promise((r) => setTimeout(r, 120))
    refetch.cancel()

    assert.equal(maxConcurrent, 1, `expected maxConcurrent=1, got ${maxConcurrent}`)
    assert.equal(calls, 2, `expected 1 immediate + 1 trailing call, got ${calls}`)
  })

  it("cancel() prevents pending debounced timer from executing", async () => {
    const mod = (await import("./messenger.ts")) as Record<string, unknown>
    assert.equal(typeof mod.createCoalescedRefetch, "function", "createCoalescedRefetch must be exported")
    const createCoalescedRefetch = mod.createCoalescedRefetch as <T>(
      fn: () => Promise<T>,
      opts?: { debounceMs?: number; minIntervalMs?: number },
    ) => { trigger: (immediate?: boolean) => Promise<T | undefined>; cancel: () => void }

    let calls = 0
    const refetch = createCoalescedRefetch(
      async () => {
        calls++
        return calls
      },
      { debounceMs: 40, minIntervalMs: 80 },
    )

    const p = refetch.trigger()
    refetch.cancel()
    const result = await p
    await new Promise((r) => setTimeout(r, 80))

    assert.equal(result, undefined)
    assert.equal(calls, 0, `expected 0 calls after cancel(), got ${calls}`)
  })

  it("MessengerView.tsx wraps refreshChannels and refreshThreads with createCoalescedRefetch and cancels on unmount", async () => {
    const { readFileSync } = await import("node:fs")
    const { fileURLToPath } = await import("node:url")
    const { dirname, join } = await import("node:path")
    const viewPath = join(dirname(fileURLToPath(import.meta.url)), "MessengerView.tsx")
    const src = readFileSync(viewPath, "utf8")

    assert.match(src, /createCoalescedRefetch/, "MessengerView.tsx must use createCoalescedRefetch")
    assert.match(src, /debounceMs:\s*600/, "MessengerView.tsx must configure debounceMs: 600")
    assert.match(src, /minIntervalMs:\s*1500/, "MessengerView.tsx must configure minIntervalMs: 1500")
    assert.match(src, /refreshChannels\(true\)/, "initial mount must call refreshChannels(true)")
    assert.match(src, /refreshThreads\(true\)/, "initial mount must call refreshThreads(true)")
    assert.match(src, /\.cancel\(\)/, "MessengerView.tsx must cancel coalesced refetchers on unmount")
  })
})

describe("P0 묶음 A — PWA sw.js/manifest/icons & 다중 하이픈 승인 코드", () => {
  it("extractApprovalCodesFromBody는 다중 하이픈 승인 코드와 DEV 프리픽스를 추출한다", async () => {
    const { extractApprovalCodesFromBody } = await import("./messenger.ts")
    const body =
      "승인 요청:\nMAIL-AIEAS-1206\nDEV-AIEAS-1206\nPROD-AX-20261206\n`STEP-MULTI-99`\n`SCR-04`"
    const codes = extractApprovalCodesFromBody(body)
    assert.deepEqual(codes, [
      "MAIL-AIEAS-1206",
      "DEV-AIEAS-1206",
      "PROD-AX-20261206",
      "STEP-MULTI-99",
    ])
  })

  it("sw.js는 navigate 요청을 event.respondWith로 가로채지 않고 push·notificationclick 리스너를 보존한다", async () => {
    const { readFileSync } = await import("node:fs")
    const { runInNewContext } = await import("node:vm")
    const swSrc = readFileSync(new URL("../../public/sw.js", import.meta.url), "utf8")
    const listeners = new Map<string, (event: unknown) => void>()
    const sandbox = {
      self: {
        addEventListener: (type: string, fn: (event: unknown) => void) => listeners.set(type, fn),
        skipWaiting: () => {},
        clients: { claim: () => Promise.resolve(), matchAll: () => Promise.resolve([]), openWindow: () => Promise.resolve() },
        registration: { showNotification: () => Promise.resolve() },
      },
      URL,
      fetch: () => Promise.resolve({ ok: true }),
    }
    runInNewContext(swSrc, sandbox)
    assert.ok(listeners.has("fetch"), "fetch listener must exist")
    assert.ok(listeners.has("push"), "push listener must be preserved")
    assert.ok(listeners.has("notificationclick"), "notificationclick listener must be preserved")

    let responded = false
    listeners.get("fetch")!({
      request: { url: "https://example.com/messages", mode: "navigate" },
      respondWith: () => {
        responded = true
      },
    })
    assert.equal(responded, false, "navigate request must NOT be intercepted with event.respondWith")
  })

  it("manifest.ts는 id/scope/색상과 maskable·any 분리 아이콘을 등록하고 icon-any 파일이 존재한다", async () => {
    const { existsSync } = await import("node:fs")
    const { default: manifest } = await import("../manifest.ts")
    const m = manifest()
    assert.equal(m.id, "/messages")
    assert.equal(m.scope, "/")
    assert.equal(m.background_color, "#0b1220")
    assert.equal(m.theme_color, "#0b1220")
    const icons = m.icons ?? []
    const findIcon = (src: string) => icons.find((i) => i.src === src)
    assert.equal(findIcon("/icons/icon-192.png")?.purpose, "maskable")
    assert.equal(findIcon("/icons/icon-512.png")?.purpose, "maskable")
    assert.equal(findIcon("/icons/icon-any-192.png")?.purpose, "any")
    assert.equal(findIcon("/icons/icon-any-512.png")?.purpose, "any")
    assert.ok(existsSync(new URL("../../public/icons/icon-any-192.png", import.meta.url)), "icon-any-192.png must exist")
    assert.ok(existsSync(new URL("../../public/icons/icon-any-512.png", import.meta.url)), "icon-any-512.png must exist")
  })
})

describe("P0 묶음 B: unread jump helpers & mobile viewport back action", () => {
  it("collectUnreadSidebarTargets collects unread channels and threads in order", async () => {
    const mod = (await import("./messenger.ts")) as Record<string, unknown>
    assert.equal(typeof mod.collectUnreadSidebarTargets, "function", "collectUnreadSidebarTargets must be exported")
    const collect = mod.collectUnreadSidebarTargets as (
      channels: Array<{ id: string; name: string; unread?: number }>,
      threads: Array<{ id: string; channel_id: string; unread?: number }>,
      unreadByChannel: Record<string, number>,
      threadUnreadByRoot: Record<string, number>,
    ) => Array<{ kind: "channel" | "thread"; id: string; channelId: string; unread: number }>

    const targets = collect(
      [
        { id: "ch1", name: "general", unread: 0 },
        { id: "ch2", name: "dev", unread: 3 },
        { id: "dm1", name: "dm-a", unread: 0 },
      ],
      [
        { id: "th1", channel_id: "ch1", unread: 0 },
        { id: "th2", channel_id: "ch2", unread: 2 },
      ],
      { dm1: 1 },
      { th1: 4 },
    )
    assert.deepEqual(
      targets.map((t) => `${t.kind}:${t.id}:${t.unread}`),
      ["thread:th1:4", "channel:ch2:3", "thread:th2:2", "channel:dm1:1"],
    )
  })

  it("stepUnreadIndex wraps around for next and prev directions", async () => {
    const mod = (await import("./messenger.ts")) as Record<string, unknown>
    assert.equal(typeof mod.stepUnreadIndex, "function", "stepUnreadIndex must be exported")
    const step = mod.stepUnreadIndex as (currentIdx: number, total: number, direction: "prev" | "next") => number

    assert.equal(step(0, 0, "next"), -1)
    assert.equal(step(-1, 3, "next"), 0)
    assert.equal(step(-1, 3, "prev"), 2)
    assert.equal(step(0, 3, "next"), 1)
    assert.equal(step(2, 3, "next"), 0)
    assert.equal(step(0, 3, "prev"), 2)
    assert.equal(step(2, 3, "prev"), 1)
  })

  it("resolveMobileBackAction returns show-channel-list directly from thread on mobile viewport (<640px)", () => {
    assert.equal(
      resolveMobileBackAction({
        hasOpenPanel: false,
        hasActiveThread: true,
        isMobileChatView: true,
        isMobileViewport: true,
        nowMs: 10_000,
        lastExitPromptMs: 0,
      } as Parameters<typeof resolveMobileBackAction>[0]),
      "show-channel-list",
    )
    // Desktop viewport still returns close-thread
    assert.equal(
      resolveMobileBackAction({
        hasOpenPanel: false,
        hasActiveThread: true,
        isMobileChatView: false,
        isMobileViewport: false,
        nowMs: 10_000,
        lastExitPromptMs: 0,
      } as Parameters<typeof resolveMobileBackAction>[0]),
      "close-thread",
    )
  })
})

describe("WorkspaceDrawer milestone, spanning dates, and schedule classification helpers", () => {
  it("expandScheduleSpanDates expands multi-day events, clamps to month bounds, and handles single-day events", async () => {
    const mod = (await import("./WorkspaceDrawer.tsx")) as Record<string, unknown>
    assert.equal(typeof mod.expandScheduleSpanDates, "function", "expandScheduleSpanDates must be exported")
    const expandScheduleSpanDates = mod.expandScheduleSpanDates as (
      item: Record<string, unknown>,
      fromYmd?: string,
      toYmd?: string,
    ) => string[]

    assert.deepEqual(
      expandScheduleSpanDates(
        { id: "span-1", title: "워크숍", startDate: "2026-12-03", endDate: "2026-12-06" },
        "2026-12-01",
        "2026-12-31",
      ),
      ["2026-12-03", "2026-12-04", "2026-12-05", "2026-12-06"],
    )
    assert.deepEqual(
      expandScheduleSpanDates(
        { id: "span-2", title: "출장", start: "2026-11-29T09:00:00Z", end: "2026-12-03T18:00:00Z" },
        "2026-12-01",
        "2026-12-31",
      ),
      ["2026-12-01", "2026-12-02", "2026-12-03"],
    )
    assert.deepEqual(
      expandScheduleSpanDates({ id: "single-1", title: "회의", date: "2026-12-10" }, "2026-12-01", "2026-12-31"),
      ["2026-12-10"],
    )
    assert.deepEqual(
      expandScheduleSpanDates(
        { id: "out-1", title: "이전달", startDate: "2026-11-01", endDate: "2026-11-05" },
        "2026-12-01",
        "2026-12-31",
      ),
      [],
    )
  })

  it("classifyWorkspaceScheduleKind distinguishes personal, milestone, and company schedules without M4 false positives", async () => {
    const mod = (await import("./WorkspaceDrawer.tsx")) as Record<string, unknown>
    assert.equal(typeof mod.classifyWorkspaceScheduleKind, "function", "classifyWorkspaceScheduleKind must be exported")
    const classify = mod.classifyWorkspaceScheduleKind as (
      item: Record<string, unknown>,
    ) => "personal" | "milestone" | "company"

    assert.equal(classify({ id: "p1", title: "치과 예약", layer: "personal" }), "personal")
    assert.equal(classify({ id: "p2", title: "휴가", source: "personal" }), "personal")
    assert.equal(classify({ id: "m1", title: "v2.0 출시", kind: "milestone" }), "milestone")
    assert.equal(classify({ id: "m2", title: "베타 오픈", category: "milestone" }), "milestone")
    assert.equal(classify({ id: "m3", title: "[마일스톤] 알파 완료" }), "milestone")
    assert.equal(classify({ id: "m4", title: "M1: 런칭" }), "milestone")
    assert.equal(classify({ id: "c1", title: "주간 회의", category: "meeting" }), "company")
    // False-positive guard: hardware/product names starting with M<digit> + space
    assert.equal(classify({ id: "fp1", title: "M4 맥북 구매" }), "company")
    assert.equal(classify({ id: "fp2", title: "M3 칩셋 검토" }), "company")
  })

  it("groupScheduleByDate expands multi-day events across cells and sorts personal -> milestone -> company", async () => {
    const mod = (await import("./WorkspaceDrawer.tsx")) as Record<string, unknown>
    const groupScheduleByDate = mod.groupScheduleByDate as (
      items: Array<Record<string, unknown>>,
      fromYmd?: string,
      toYmd?: string,
    ) => Record<string, Array<{ id: string; title: string }>>

    const grouped = groupScheduleByDate(
      [
        { id: "c1", title: "회사 행사", startDate: "2026-12-06", endDate: "2026-12-08" },
        { id: "m1", title: "출시 마일스톤", startDate: "2026-12-07", kind: "milestone" },
        { id: "p1", title: "개인 일정", startDate: "2026-12-07", layer: "personal" },
      ],
      "2026-12-01",
      "2026-12-31",
    )

    assert.equal(grouped["2026-12-06"]?.length, 1)
    assert.equal(grouped["2026-12-07"]?.length, 3)
    assert.equal(grouped["2026-12-08"]?.length, 1)
    assert.deepEqual(
      grouped["2026-12-07"]?.map((e) => e.id),
      ["p1", "m1", "c1"],
    )
  })
})

describe("voice STT & TTS pure helpers (Phase 1)", () => {
  it("speechLangForLocale maps en -> en-US and others -> ko-KR", async () => {
    const mod = (await import("./Composer.tsx")) as Record<string, unknown>
    const speechLangForLocale = mod.speechLangForLocale as (locale: string) => string
    assert.equal(typeof speechLangForLocale, "function")
    assert.equal(speechLangForLocale("en"), "en-US")
    assert.equal(speechLangForLocale("ko"), "ko-KR")
  })

  it("getSpeechRecognitionCtor safely resolves standard, webkit, or null in SSR", async () => {
    const mod = (await import("./Composer.tsx")) as Record<string, unknown>
    const getSpeechRecognitionCtor = mod.getSpeechRecognitionCtor as (win?: unknown) => unknown
    assert.equal(typeof getSpeechRecognitionCtor, "function")
    assert.equal(getSpeechRecognitionCtor(), null)
    assert.equal(getSpeechRecognitionCtor(null), null)
    assert.equal(getSpeechRecognitionCtor({}), null)
    class FakeSR {}
    class FakeWebkitSR {}
    assert.equal(getSpeechRecognitionCtor({ SpeechRecognition: FakeSR, webkitSpeechRecognition: FakeWebkitSR }), FakeSR)
    assert.equal(getSpeechRecognitionCtor({ webkitSpeechRecognition: FakeWebkitSR }), FakeWebkitSR)
  })

  it("mergeTranscript appends cleanly without double spaces and handles empty/newline", async () => {
    const mod = (await import("./Composer.tsx")) as Record<string, unknown>
    const mergeTranscript = mod.mergeTranscript as (existing: string, incoming: string) => string
    assert.equal(typeof mergeTranscript, "function")
    assert.equal(mergeTranscript("기존 텍스트", "   "), "기존 텍스트")
    assert.equal(mergeTranscript("", "  안녕하세요  "), "안녕하세요")
    assert.equal(mergeTranscript("   ", "안녕하세요"), "안녕하세요")
    assert.equal(mergeTranscript("안녕하세요", "반갑습니다"), "안녕하세요 반갑습니다")
    assert.equal(mergeTranscript("안녕하세요 ", "반갑습니다"), "안녕하세요 반갑습니다")
    assert.equal(mergeTranscript("안녕하세요  ", "반갑습니다"), "안녕하세요 반갑습니다")
    assert.equal(mergeTranscript("첫째 줄\n", "둘째 줄"), "첫째 줄\n둘째 줄")
  })

  it("stripMarkdownForSpeech removes code blocks, formatting, links/images and collapses whitespace", async () => {
    const mod = (await import("./MessageItem.tsx")) as Record<string, unknown>
    const stripMarkdownForSpeech = mod.stripMarkdownForSpeech as (body: string) => string
    assert.equal(typeof stripMarkdownForSpeech, "function")
    const md = [
      "# 제목입니다",
      "> 인용문 **강조** *기울임* ~~취소~~ __밑줄__",
      "코드 `inline()` 그리고 [링크 텍스트](https://example.com) ![이미지 설명](https://example.com/a.png)",
      "```ts",
      "const hidden = 42",
      "```",
      "끝입니다.",
    ].join("\n")
    const plain = stripMarkdownForSpeech(md)
    assert.ok(!plain.includes("```"), "fenced code block delimiter should be removed")
    assert.ok(!plain.includes("const hidden = 42"), "fenced code block body should be removed")
    assert.ok(!plain.includes("`"), "inline code backticks should be removed")
    assert.ok(!plain.includes("https://example.com"), "link/image URLs should be removed")
    assert.ok(plain.includes("제목입니다"))
    assert.ok(plain.includes("강조"))
    assert.ok(plain.includes("inline()"))
    assert.ok(plain.includes("링크 텍스트"))
    assert.ok(plain.includes("이미지 설명"))
    assert.ok(plain.includes("끝입니다."))
    assert.ok(!/\s{2,}/.test(plain), "multiple spaces must be collapsed")
    assert.equal(stripMarkdownForSpeech("```js\nonlyCode()\n```"), "")
  })
})

describe("P0 mobile UX hotfix: unreadTargetSelector", () => {
  it("unreadTargetSelector matches actual sidebar channel and thread DOM attributes", async () => {
    const mod = (await import("./MessengerView.tsx")) as Record<string, unknown>
    const unreadTargetSelector = mod.unreadTargetSelector as (target: {
      kind: "channel" | "thread"
      id: string
      channelId: string
      unread: number
    }) => string
    assert.equal(typeof unreadTargetSelector, "function", "unreadTargetSelector must be exported from MessengerView.tsx")
    assert.equal(
      unreadTargetSelector({ kind: "channel", id: "ch-work", channelId: "ch-work", unread: 2 }),
      '[data-testid="channel-item"][data-channel-id="ch-work"]',
    )
    assert.equal(
      unreadTargetSelector({ kind: "thread", id: "th-99", channelId: "ch-work", unread: 1 }),
      '[data-testid="sidebar-thread-item-th-99"]',
    )
  })
})

describe("WorkspaceDrawer layoutWeekSpanBars", () => {
  it("lays out 3-day span, week-boundary clamping, overlapping lanes, and excludes single-day events", async () => {
    const mod = (await import("./WorkspaceDrawer.tsx")) as Record<string, unknown>
    assert.equal(typeof mod.layoutWeekSpanBars, "function", "layoutWeekSpanBars must be exported from WorkspaceDrawer.tsx")
    assert.equal(typeof mod.buildCalendarMonthGrid, "function", "buildCalendarMonthGrid must be exported")
    const buildCalendarMonthGrid = mod.buildCalendarMonthGrid as (y: number, m0: number) => Array<{
      dateStr: string
      day: number
      inCurrentMonth: boolean
    }>
    const layoutWeekSpanBars = mod.layoutWeekSpanBars as (
      weekCells: Array<{ dateStr: string; day: number; inCurrentMonth: boolean }>,
      events: Array<Record<string, unknown>>,
      maxLanes?: number,
    ) => {
      bars: Array<{
        event: { id: string }
        startCol: number
        span: number
        lane: number
        continuesLeft: boolean
        continuesRight: boolean
        clampedStart: string
        clampedEnd: string
      }>
      hiddenByCol: number[]
    }

    // December 2026: week 0 is 2026-11-29 (Sun) .. 2026-12-05 (Sat)
    // week 1 is 2026-12-06 (Sun) .. 2026-12-12 (Sat)
    const grid = buildCalendarMonthGrid(2026, 11)
    const week1 = grid.slice(7, 14)
    assert.equal(week1[0].dateStr, "2026-12-06")
    assert.equal(week1[6].dateStr, "2026-12-12")

    const events = [
      // 3-day event fully inside week1: Mon 2026-12-07 .. Wed 2026-12-09 (cols 2..4, span 3)
      { id: "ev-3day", title: "전사 워크숍", startDate: "2026-12-07", endDate: "2026-12-09", category: "company" },
      // Overlapping 2-day event on Tue..Wed (cols 3..4) -> must go to lane 1
      { id: "ev-overlap", title: "디자인 리뷰", startDate: "2026-12-08", endDate: "2026-12-09", category: "company" },
      // Cross-week event starting before week1 and ending after week1 -> clamped cols 1..7, continuesLeft & continuesRight
      { id: "ev-cross", title: "장기 출장", startDate: "2026-12-04", endDate: "2026-12-14", layer: "personal" },
      // Single-day event -> must be excluded from span bars
      { id: "ev-single", title: "치과 검진", startDate: "2026-12-07", endDate: "2026-12-07", layer: "personal" },
    ]

    const { bars, hiddenByCol } = layoutWeekSpanBars(week1, events, 3)
    assert.equal(bars.length, 3, "single-day event must be excluded")
    assert.deepEqual(hiddenByCol, [0, 0, 0, 0, 0, 0, 0])

    const crossBar = bars.find((b) => b.event.id === "ev-cross")
    assert.ok(crossBar, "cross-week event must be present")
    assert.equal(crossBar.startCol, 1)
    assert.equal(crossBar.span, 7)
    assert.equal(crossBar.continuesLeft, true)
    assert.equal(crossBar.continuesRight, true)
    assert.equal(crossBar.clampedStart, "2026-12-06")
    assert.equal(crossBar.clampedEnd, "2026-12-12")
    assert.equal(crossBar.lane, 0, "personal event sorts first into lane 0")

    const threeDayBar = bars.find((b) => b.event.id === "ev-3day")
    assert.ok(threeDayBar, "3-day event must be present")
    assert.equal(threeDayBar.startCol, 2)
    assert.equal(threeDayBar.span, 3)
    assert.equal(threeDayBar.continuesLeft, false)
    assert.equal(threeDayBar.continuesRight, false)
    assert.equal(threeDayBar.lane, 1)

    const overlapBar = bars.find((b) => b.event.id === "ev-overlap")
    assert.ok(overlapBar, "overlapping event must be present")
    assert.equal(overlapBar.startCol, 3)
    assert.equal(overlapBar.span, 2)
    assert.equal(overlapBar.lane, 2, "overlapping event must be placed on a distinct lane")

    // Verify maxLanes=2 hides the 3rd overlapping bar and records hiddenByCol on cols 3..4 (0-based indices 2..3)
    const capped = layoutWeekSpanBars(week1, events, 2)
    assert.equal(capped.bars.length, 2)
    assert.deepEqual(capped.hiddenByCol, [0, 0, 1, 1, 0, 0, 0])
  })
})

describe("Composer draft clear & error recovery helpers", () => {
  it("shouldClearDraftAfterSend clears on matching textRevision or IME-delayed identical body, but preserves new user input", async () => {
    const mod = (await import("./Composer.tsx")) as Record<string, unknown>
    assert.equal(
      typeof mod.shouldClearDraftAfterSend,
      "function",
      "shouldClearDraftAfterSend must be exported from Composer.tsx",
    )
    const shouldClearDraftAfterSend = mod.shouldClearDraftAfterSend as (
      currentDraft: { text: string; textRevision: number },
      sentTextRevision: number,
      sentBody: string,
      userEditedSinceSend?: boolean,
    ) => boolean

    // Same textRevision -> clear
    assert.equal(shouldClearDraftAfterSend({ text: "안녕하세요", textRevision: 3 }, 3, "안녕하세요"), true)
    // IME compositionend / delayed onChange incremented textRevision, but text matches sentBody -> must still clear
    assert.equal(shouldClearDraftAfterSend({ text: "안녕하세요", textRevision: 4 }, 3, "안녕하세요"), true)
    assert.equal(shouldClearDraftAfterSend({ text: "  안녕하세요  ", textRevision: 5 }, 3, "안녕하세요"), true)
    // Empty draft after optimistic clear -> clear
    assert.equal(shouldClearDraftAfterSend({ text: "", textRevision: 4 }, 3, "안녕하세요"), true)
    // User typed a completely different new message during send -> preserve
    assert.equal(shouldClearDraftAfterSend({ text: "다음 메시지입니다", textRevision: 4 }, 3, "안녕하세요"), false)
    // FE-19: user explicitly re-typed the exact same sentence while send was in flight -> preserve
    assert.equal(shouldClearDraftAfterSend({ text: "같은 문장", textRevision: 4 }, 3, "같은 문장", true), false)
    // Even with userEditedSinceSend=true, an empty draft is still cleared
    assert.equal(shouldClearDraftAfterSend({ text: "", textRevision: 4 }, 3, "같은 문장", true), true)
  })

  it("restoreDraftOnSendError restores failed body/files/txnId when empty, and preserves new text when user kept typing", async () => {
    const mod = (await import("./Composer.tsx")) as Record<string, unknown>
    assert.equal(
      typeof mod.restoreDraftOnSendError,
      "function",
      "restoreDraftOnSendError must be exported from Composer.tsx",
    )
    const createComposerDraft = mod.createComposerDraft as (initialText?: string) => {
      text: string
      textRevision: number
      caret: number
      files: Array<{ id: string; name: string; size: number; mime: string }>
      error: string | null
      queuedNotice?: boolean
      pendingTxnId?: string | null
      sending: boolean
      uploading: number
      pick: number
      mentionClosed: boolean
    }
    const restoreDraftOnSendError = mod.restoreDraftOnSendError as (
      currentDraft: ReturnType<typeof createComposerDraft>,
      failedBody: string,
      failedFiles: readonly { id: string; name: string; size: number; mime: string }[],
      failedTxnId: string,
      errorMessage: string,
    ) => ReturnType<typeof createComposerDraft>

    const sampleFiles = [{ id: "att-1", name: "spec.pdf", size: 1024, mime: "application/pdf" }]

    // Empty draft -> restore failedBody, failedFiles, failedTxnId, and set error
    const emptyDraft = { ...createComposerDraft(""), sending: true, pendingTxnId: "txn-1" }
    const restored = restoreDraftOnSendError(emptyDraft, "전송 실패 메시지", sampleFiles, "txn-1", "네트워크 오류")
    assert.equal(restored.text, "전송 실패 메시지")
    assert.equal(restored.caret, "전송 실패 메시지".length)
    assert.deepEqual(restored.files, sampleFiles)
    assert.equal(restored.pendingTxnId, "txn-1")
    assert.equal(restored.error, "네트워크 오류")
    assert.equal(restored.sending, false)

    // User already typed a new message -> preserve new text, only set error
    const typingDraft = { ...createComposerDraft("새로 작성 중인 글"), sending: true, pendingTxnId: null }
    const preserved = restoreDraftOnSendError(typingDraft, "전송 실패 메시지", sampleFiles, "txn-1", "네트워크 오류")
    assert.equal(preserved.text, "새로 작성 중인 글")
    assert.equal(preserved.error, "네트워크 오류")
    assert.equal(preserved.sending, false)
  })

  it("isImeEchoDuringSend distinguishes IME composition echo from explicit user re-edit during send (FE-19)", async () => {
    const mod = (await import("./Composer.tsx")) as Record<string, unknown>
    assert.equal(
      typeof mod.isImeEchoDuringSend,
      "function",
      "isImeEchoDuringSend must be exported from Composer.tsx",
    )
    const isImeEchoDuringSend = mod.isImeEchoDuringSend as (params: {
      composing: boolean
      inputType?: string
      sendTickCleared: boolean
      nextText: string
      sentBody: string
    }) => boolean

    // Active IME composition -> IME echo
    assert.equal(
      isImeEchoDuringSend({
        composing: true,
        inputType: "insertText",
        sendTickCleared: true,
        nextText: "안녕하세요",
        sentBody: "안녕하세요",
      }),
      true,
    )
    // insertCompositionText inputType -> IME echo
    assert.equal(
      isImeEchoDuringSend({
        composing: false,
        inputType: "insertCompositionText",
        sendTickCleared: true,
        nextText: "안녕하세요",
        sentBody: "안녕하세요",
      }),
      true,
    )
    // Same-tick echo of identical sentBody before sendTickCleared -> IME echo
    assert.equal(
      isImeEchoDuringSend({
        composing: false,
        inputType: "insertText",
        sendTickCleared: false,
        nextText: "  안녕하세요  ",
        sentBody: "안녕하세요",
      }),
      true,
    )
    // FE-19: user explicitly re-typed the exact same sentence after send tick cleared -> NOT IME echo
    assert.equal(
      isImeEchoDuringSend({
        composing: false,
        inputType: "insertText",
        sendTickCleared: true,
        nextText: "같은 문장",
        sentBody: "같은 문장",
      }),
      false,
    )
    // User typed a different message even before send tick cleared -> NOT IME echo
    assert.equal(
      isImeEchoDuringSend({
        composing: false,
        inputType: "insertText",
        sendTickCleared: false,
        nextText: "새 메시지",
        sentBody: "안녕하세요",
      }),
      false,
    )
  })
})

describe("Approval code no-accumulate (section-scoped + negation-safe)", () => {
  const CEO_RESUBMIT_BODY = [
    "1. 제목: [메일 발송] 고객 안내문 재상정",
    "2. 요약: 앞 코드 `MAIL-727484`, `MAIL-618290`는 쓰지 않습니다. 문구 수정본으로 재상정합니다.",
    "3. 문서: https://docs.example.test/d/mail-v3",
    "4. 승인 코드:",
    "이 채널에 아래 한 줄만 적어 주세요.",
    "MAIL-839102",
  ].join("\n")

  it("extractApprovalSectionLines detects section 4 and exposes only its lines", async () => {
    const mod = (await import("./messenger.ts")) as Record<string, unknown>
    assert.equal(typeof mod.extractApprovalSectionLines, "function", "extractApprovalSectionLines must be exported")
    const section = mod.extractApprovalSectionLines as (body: string) => { hasSection: boolean; lines: string[] }
    const found = section(CEO_RESUBMIT_BODY)
    assert.equal(found.hasSection, true)
    assert.deepEqual(found.lines, ["이 채널에 아래 한 줄만 적어 주세요.", "MAIL-839102"])
    assert.equal(section("그냥 MAIL-111111 확인 부탁").hasSection, false)
  })

  it("CEO re-submission fixture: old codes in 2.요약 never leak, only section-4 code returned", async () => {
    const { extractApprovalCodesFromBody } = await import("./messenger.ts")
    assert.deepEqual(extractApprovalCodesFromBody(CEO_RESUBMIT_BODY), ["MAIL-839102"])
  })

  it("same-line negation pivots keep only the replacement code (fallback, no section)", async () => {
    const { extractApprovalCodesFromBody } = await import("./messenger.ts")
    for (const body of [
      "앞 코드 MAIL-111111 대신 MAIL-222222 사용",
      "이전 코드 MAIL-111111은 쓰지 마시고 MAIL-222222로 승인해 주세요",
      "MAIL-111111은 폐기되고 MAIL-222222로 대체되었습니다",
      "MAIL-111111 replaced by MAIL-222222",
      "Use MAIL-222222 instead of MAIL-111111",
      "~~MAIL-111111~~ MAIL-222222",
    ]) {
      assert.deepEqual(extractApprovalCodesFromBody(body), ["MAIL-222222"], body)
    }
  })

  it("parenthetical and comma-list guards drop superseded codes without leaking", async () => {
    const { extractApprovalCodesFromBody } = await import("./messenger.ts")
    assert.deepEqual(extractApprovalCodesFromBody("4. 승인 코드: MAIL-333333 (이전 코드 MAIL-111111 대체)"), ["MAIL-333333"])
    assert.deepEqual(extractApprovalCodesFromBody("MAIL-111111 (폐기) MAIL-333333"), ["MAIL-333333"])
    assert.deepEqual(extractApprovalCodesFromBody("MAIL-111111, MAIL-222222는 쓰지 않습니다"), [])
    assert.deepEqual(extractApprovalCodesFromBody("이전 코드: MAIL-111111, MAIL-222222"), [])
  })

  it("section ends at next numbered section / markdown heading / hr", async () => {
    const { extractApprovalCodesFromBody } = await import("./messenger.ts")
    assert.deepEqual(extractApprovalCodesFromBody("2. 요약: MAIL-000000 언급\n4. 승인 코드: MAIL-333333\n5. 참고: 이전 MAIL-000000"), ["MAIL-333333"])
    assert.deepEqual(extractApprovalCodesFromBody("2. 요약: MAIL-000000 언급\n4. 승인 코드: MAIL-333333\n## 참고\nMAIL-000000"), ["MAIL-333333"])
    assert.deepEqual(extractApprovalCodesFromBody("2. 요약: MAIL-000000 언급\n4. 승인 코드: MAIL-333333\n---\nMAIL-000000"), ["MAIL-333333"])
  })

  it("multi-code active section 4 keeps PLAN + STEP codes", async () => {
    const { extractApprovalCodesFromBody } = await import("./messenger.ts")
    assert.deepEqual(extractApprovalCodesFromBody("4. 승인 코드: PLAN-AB12CD STEP-EF34GH"), ["PLAN-AB12CD", "STEP-EF34GH"])
    assert.deepEqual(extractApprovalCodesFromBody("4. 승인 코드 PLAN-AB12CD STEP-EF34GH"), ["PLAN-AB12CD", "STEP-EF34GH"])
    assert.deepEqual(extractApprovalCodesFromBody("4. 승인 코드 (신규):\nPLAN-AB12CD\nSTEP-EF34GH"), ["PLAN-AB12CD", "STEP-EF34GH"])
    assert.deepEqual(extractApprovalCodesFromBody("Approval code: MAIL-333333"), ["MAIL-333333"])
    assert.deepEqual(extractApprovalCodesFromBody("**4. 승인 코드:** `MAIL-333333`"), ["MAIL-333333"])
  })

  it("quoted recap and earlier explicit header never accumulate (last section wins)", async () => {
    const { extractApprovalCodesFromBody } = await import("./messenger.ts")
    assert.deepEqual(
      extractApprovalCodesFromBody("> 4. 승인 코드: MAIL-111111\n4. 승인 코드: MAIL-333333"),
      ["MAIL-333333"],
    )
    assert.deepEqual(
      extractApprovalCodesFromBody("승인 코드: MAIL-111111\n4. 승인 코드: MAIL-333333"),
      ["MAIL-333333"],
    )
  })

  it("empty or placeholder-only section 4 fails closed (no fallback to 2.요약)", async () => {
    const { extractApprovalCodesFromBody } = await import("./messenger.ts")
    assert.deepEqual(extractApprovalCodesFromBody("2. 요약: 앞 코드 MAIL-111111은 폐기\n4. 승인 코드:"), [])
    assert.deepEqual(extractApprovalCodesFromBody("2. 요약: 앞 코드 MAIL-111111은 폐기\n4. 승인 코드: MAIL-XXXXXX"), [])
  })

  it("parseApprovalForm prefers section-scoped body code", async () => {
    assert.equal(parseApprovalForm(CEO_RESUBMIT_BODY).code, "MAIL-839102")
    assert.equal(
      parseApprovalForm("1. 제목: t\n2. 요약: s\n3. 문서: https://docs.example.test/d/x\n4. 승인 코드: PLAN-AB12CD STEP-EF34GH").code,
      "PLAN-AB12CD STEP-EF34GH",
    )
  })

  it("parseApprovalForm honors single-code structured approval over body codes (rv #1)", async () => {
    const emptySection4 = "1. 제목: t\n2. 요약: s\n3. 문서: https://docs.example.test/d/x\n4. 승인 코드:"
    assert.equal(
      parseApprovalForm(emptySection4, { plan_code: "MAIL-839102", step_code: "", status: "pending" }).code,
      "MAIL-839102",
    )
    const differingBody = "1. 제목: t\n2. 요약: s\n3. 문서: https://docs.example.test/d/x\n4. 승인 코드: MAIL-123456"
    assert.equal(
      parseApprovalForm(differingBody, { plan_code: "MAIL-839102", step_code: "", status: "pending" }).code,
      "MAIL-839102",
    )
    assert.equal(
      parseApprovalForm(differingBody, { plan_code: "", step_code: "MAIL-839102", status: "pending" }).code,
      "MAIL-839102",
    )
  })
})

describe("Reaction picker viewport clamping (computeReactionPickerPosition)", () => {
  it("clamps trigger near right edge on 390px mobile viewport", async () => {
    const { computeReactionPickerPosition } = await import("./messenger.ts")
    const pos = computeReactionPickerPosition({
      triggerRect: { left: 340, right: 360, top: 500, bottom: 520 },
      pickerWidth: 256,
      pickerHeight: 280,
      viewportWidth: 390,
      viewportHeight: 844,
    })
    assert.ok(pos.left + 256 <= 390 - 8, `right edge inside viewport: left=${pos.left}`)
    assert.ok(pos.left >= 8, `left edge inside viewport: left=${pos.left}`)
    assert.equal(pos.placement, "above")
  })

  it("clamps trigger near left edge to margin", async () => {
    const { computeReactionPickerPosition } = await import("./messenger.ts")
    const pos = computeReactionPickerPosition({
      triggerRect: { left: 4, right: 24, top: 500, bottom: 520 },
      pickerWidth: 256,
      pickerHeight: 280,
      viewportWidth: 390,
      viewportHeight: 844,
    })
    assert.equal(pos.left, 8)
  })

  it("flips below when trigger is near the top edge", async () => {
    const { computeReactionPickerPosition } = await import("./messenger.ts")
    const pos = computeReactionPickerPosition({
      triggerRect: { left: 40, right: 60, top: 40, bottom: 60 },
      pickerWidth: 256,
      pickerHeight: 280,
      viewportWidth: 390,
      viewportHeight: 844,
    })
    assert.equal(pos.placement, "below")
    assert.ok(pos.top >= 8, `top inside viewport: top=${pos.top}`)
    assert.ok(pos.top + 280 <= 844 - 8, `bottom inside viewport: top=${pos.top}`)
  })

  it("clamps oversized picker (3xl) within narrow viewport", async () => {
    const { computeReactionPickerPosition } = await import("./messenger.ts")
    const pos = computeReactionPickerPosition({
      triggerRect: { left: 300, right: 320, top: 400, bottom: 420 },
      pickerWidth: 384,
      pickerHeight: 420,
      viewportWidth: 360,
      viewportHeight: 740,
    })
    assert.ok(pos.left >= 8, `left edge inside viewport: left=${pos.left}`)
    assert.ok(pos.left + Math.min(384, 360 - 16) <= 360 - 8, `right edge inside viewport: left=${pos.left}`)
    assert.ok(pos.top >= 8 && pos.top <= 740 - 8, `top inside viewport: top=${pos.top}`)
  })
})

describe("7-pack item 6: duplicate assistant-peer DMs dedupe to one pinned entry", () => {
  it("canonical dm:<viewer>:<peer> wins and duplicates leave otherDms", async () => {
    const mod = (await import("./messenger.ts")) as Record<string, unknown>
    const partitionSidebarDms = mod.partitionSidebarDms as (
      dmChannels: Array<{ id: string; name: string; kind: "dm"; unread: number }>,
      pinnedAssistantId: string | null | undefined,
      viewerId?: string | null,
      roles?: Array<{ id: string; label: string }>,
    ) => { pinnedDm: { id: string } | null; otherDms: Array<{ id: string }> }
    const roles = [
      { id: "alpha", label: "알파" },
      { id: "jina", label: "지나" },
    ]
    const dms = [
      { id: "dm:90bfef", name: "luke · alpha", kind: "dm" as const, unread: 5 },
      { id: "dm:luke:alpha", name: "luke · alpha", kind: "dm" as const, unread: 0 },
      { id: "dm:777", name: "luke · jina", kind: "dm" as const, unread: 1 },
    ]
    const partitioned = partitionSidebarDms(dms, "alpha", "luke", roles)
    assert.equal(partitioned.pinnedDm?.id, "dm:luke:alpha")
    assert.deepEqual(
      partitioned.otherDms.map((d) => d.id),
      ["dm:777"],
    )
  })

  it("without a canonical id the higher-unread duplicate pins first", async () => {
    const mod = (await import("./messenger.ts")) as Record<string, unknown>
    const partitionSidebarDms = mod.partitionSidebarDms as (
      dmChannels: Array<{ id: string; name: string; kind: "dm"; unread: number }>,
      pinnedAssistantId: string | null | undefined,
      viewerId?: string | null,
      roles?: Array<{ id: string; label: string }>,
    ) => { pinnedDm: { id: string } | null; otherDms: Array<{ id: string }> }
    const roles = [{ id: "alpha", label: "알파" }]
    const dms = [
      { id: "dm:aaa", name: "luke · alpha", kind: "dm" as const, unread: 0 },
      { id: "dm:bbb", name: "luke · alpha", kind: "dm" as const, unread: 3 },
    ]
    const partitioned = partitionSidebarDms(dms, "alpha", "luke", roles)
    assert.equal(partitioned.pinnedDm?.id, "dm:bbb")
    assert.deepEqual(partitioned.otherDms.map((d) => d.id), [])
  })
})
