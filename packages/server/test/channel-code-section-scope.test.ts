import { describe, it, expect } from "vitest"
import { parseChannelCodeApprovals } from "../src/decisions-service.js"

const T0 = 1_700_000_000_000
const agent = (id: string, body: string, created_at: number = T0) => ({
  id,
  author_id: "alpha",
  author_kind: "agent",
  body,
  created_at,
})

const CEO_RESUBMIT = [
  "1. 제목: [메일 발송] 고객 안내문 재상정",
  "2. 요약: 앞 코드 `MAIL-727484`, `MAIL-618290`는 쓰지 않습니다. 문구 수정본으로 재상정합니다.",
  "3. 문서: https://docs.example.test/d/mail-v3",
  "4. 승인 코드:",
  "이 채널에 아래 한 줄만 적어 주세요.",
  "MAIL-839102",
].join("\n")

describe("Channel approval section-scoped extraction (no-accumulate)", () => {
  it("multi-line section 4 surfaces the new code, never superseded 2.요약 codes", () => {
    const parsed = parseChannelCodeApprovals([agent("m1", CEO_RESUBMIT)])
    expect(parsed.pending).toHaveLength(1)
    expect(parsed.pending[0].decisionId).toBe("MAIL-839102")
    expect(parsed.pending[0].id).toBe("channel-approval:MAIL-839102")
  })

  it("single-line section 4 keeps working while 2.요약 cites old codes", () => {
    const parsed = parseChannelCodeApprovals([
      agent(
        "m1",
        [
          "1. 제목: [메일 발송] 고객 안내문",
          "2. 요약: 앞 코드 MAIL-111111은 폐기",
          "3. 문서: https://docs.example.test/d/mail01",
          "4. 승인 코드: MAIL-333333",
        ].join("\n"),
      ),
    ])
    expect(parsed.pending).toHaveLength(1)
    expect(parsed.pending[0].decisionId).toBe("MAIL-333333")
  })

  it("empty section 4 fails closed: no title leak, 2-message form still binds", () => {
    const emptyFirst = parseChannelCodeApprovals([
      agent("m1", "1. 제목: t\n2. 요약: 앞 코드 MAIL-111111은 폐기\n4. 승인 코드:"),
    ])
    expect(emptyFirst.pending).toHaveLength(0)
    expect(emptyFirst.history).toHaveLength(0)

    const twoMessage = parseChannelCodeApprovals([
      agent("m1", "1. 제목: t\n2. 요약: 앞 코드 MAIL-111111은 폐기\n4. 승인 코드:", T0),
      agent("m2", "MAIL-333333", T0 + 1000),
    ])
    expect(twoMessage.pending).toHaveLength(1)
    expect(twoMessage.pending[0].decisionId).toBe("MAIL-333333")
  })

  it("title-less multi-line section 4 never uses the header as the title", () => {
    const parsed = parseChannelCodeApprovals([agent("m1", "승인 코드:\nMAIL-333333\n추가 안내")])
    expect(parsed.pending).toHaveLength(1)
    expect(parsed.pending[0].decisionId).toBe("MAIL-333333")
    expect(parsed.pending[0].title).not.toBe("승인 코드:")
  })

  it("single-line placeholder header fails closed, never INLINE fallback (rv #2)", () => {
    const parsed = parseChannelCodeApprovals([agent("m1", "4. 승인 코드: MAIL-XXXXXX")])
    expect(parsed.pending).toHaveLength(0)
    expect(parsed.history).toHaveLength(0)
  })

  it("fenced-only approval-looking line never leaks via INLINE fallback", () => {
    const fencedOnly = parseChannelCodeApprovals([
      agent("m1", "예시입니다:\n```\n4. 승인 코드: MAIL-111111\n```"),
    ])
    expect(fencedOnly.pending).toHaveLength(0)
    expect(fencedOnly.history).toHaveLength(0)

    const tildeOnly = parseChannelCodeApprovals([
      agent("m1", "예시입니다:\n~~~\n4. 승인 코드: MAIL-111111\n~~~"),
    ])
    expect(tildeOnly.pending).toHaveLength(0)
    expect(tildeOnly.history).toHaveLength(0)
  })

  it("fenced header never leaks and last explicit section wins (rv #2)", () => {
    const fenced = parseChannelCodeApprovals([
      agent("m1", "```\n4. 승인 코드: MAIL-111111\n```\n4. 승인 코드: MAIL-333333"),
    ])
    expect(fenced.pending).toHaveLength(1)
    expect(fenced.pending[0].decisionId).toBe("MAIL-333333")

    const repeated = parseChannelCodeApprovals([
      agent("m1", "4. 승인 코드: MAIL-111111\n4. 승인 코드: MAIL-333333"),
    ])
    expect(repeated.pending).toHaveLength(1)
    expect(repeated.pending[0].decisionId).toBe("MAIL-333333")
  })
})
