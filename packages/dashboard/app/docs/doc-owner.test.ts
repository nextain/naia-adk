import assert from "node:assert/strict"
import { describe, it } from "node:test"
import {
  DEFAULT_DOC_OWNER_PATH_RULES,
  DEFAULT_DOC_OWNER_ROLE_LABELS,
  resolveDocOwner,
} from "./doc-owner.ts"

describe("resolveDocOwner (문서 담당 에이전트 해석)", () => {
  it("YAML frontmatter의 owner > agent > author 순서로 경로 규칙보다 우선한다", () => {
    const mdOwner = `---\ntitle: 테스트\nowner: jina\nagent: alpha\nauthor: minho\n---\n\n# 본문`
    const resOwner = resolveDocOwner({
      path: "common/marketing/post.md",
      markdown: mdOwner,
      locale: "ko",
    })
    assert.deepEqual(resOwner, { id: "jina", label: "지나", source: "frontmatter" })

    const mdAgent = `---\nagent: alpha\nauthor: minho\n---\n\n# 본문`
    const resAgent = resolveDocOwner({
      path: "common/minho/plan.md",
      markdown: mdAgent,
      locale: "en",
    })
    assert.deepEqual(resAgent, { id: "alpha", label: "Alpha", source: "frontmatter" })

    const mdAuthor = `---\nauthor: "@minho"\n---\n\n# 본문`
    const resAuthor = resolveDocOwner({
      path: "common/naia/note.md",
      markdown: mdAuthor,
      locale: "ko",
    })
    assert.deepEqual(resAuthor, { id: "minho", label: "민호", source: "frontmatter" })
  })

  it("frontmatter가 없으면 기본 pathRules로 담당 에이전트를 결정한다", () => {
    assert.equal(DEFAULT_DOC_OWNER_PATH_RULES.marketing, "naia")
    assert.equal(DEFAULT_DOC_OWNER_PATH_RULES["brand-marketing"], "naia")

    const marketingRes = resolveDocOwner({
      path: "common/marketing/naia-web-bridge-radio-post-20261204.md",
      markdown: "# 마케팅 초안",
      locale: "ko",
    })
    assert.deepEqual(marketingRes, { id: "naia", label: "나이아", source: "path" })

    const brandMktRes = resolveDocOwner({
      path: "common/brand-marketing/campaign.md",
      markdown: "# 캠페인",
      locale: "en",
    })
    assert.deepEqual(brandMktRes, { id: "naia", label: "Naia", source: "path" })

    const minhoRes = resolveDocOwner({
      path: "common/minho/ax-doc-owner-note-mention-plan-20261204.md",
      markdown: "# 계획",
      locale: "ko",
    })
    assert.deepEqual(minhoRes, { id: "minho", label: "민호", source: "path" })

    const junRes = resolveDocOwner({
      path: "jun/weekly.md",
      markdown: "# 주간 보고",
      locale: "en",
    })
    assert.deepEqual(junRes, { id: "jun", label: "Jun", source: "path" })
  })

  it("멀티테넌트 커스텀 pathRules와 roleLabels 주입을 지원한다", () => {
    const res = resolveDocOwner({
      path: "common/legal/privacy-policy.md",
      markdown: "# Privacy Policy",
      pathRules: { legal: "legal-bot", marketing: "growth-bot" },
      roleLabels: {
        "legal-bot": { ko: "법무봇", en: "Legal Bot" },
        "growth-bot": "Growth Bot",
      },
      locale: "ko",
    })
    assert.deepEqual(res, { id: "legal-bot", label: "법무봇", source: "path" })

    const overrideRes = resolveDocOwner({
      path: "common/marketing/launch.md",
      markdown: "# Launch",
      pathRules: { marketing: "growth-bot" },
      roleLabels: { "growth-bot": "Growth Bot" },
      locale: "en",
    })
    assert.deepEqual(overrideRes, { id: "growth-bot", label: "Growth Bot", source: "path" })
  })

  it("frontmatter에도 없고 경로 규칙에도 매칭되지 않으면 null을 반환한다", () => {
    assert.equal(
      resolveDocOwner({
        path: "developer/guide.md",
        markdown: "# 개발자 가이드",
        locale: "ko",
      }),
      null,
    )
    assert.equal(resolveDocOwner({ path: "", markdown: "" }), null)
    assert.ok(DEFAULT_DOC_OWNER_ROLE_LABELS.naia)
  })
})
