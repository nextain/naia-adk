import assert from "node:assert/strict"
import { describe, it } from "node:test"
import {
  DEFAULT_DOC_OWNER_PATH_RULES,
  DEFAULT_DOC_OWNER_ROLE_LABELS,
  getDefaultDocOwnerPathRules,
  getDefaultDocOwnerRoleLabels,
  resolveDocOwner,
} from "./doc-owner.ts"

describe("resolveDocOwner (문서 담당 에이전트 해석)", () => {
  it("기본값은 중립(naia)만 포함하며 NAIA_MESSENGER_ROLES에서 동적으로 로스터를 로드한다", () => {
    assert.deepEqual(DEFAULT_DOC_OWNER_PATH_RULES, { naia: "naia" })
    assert.deepEqual(DEFAULT_DOC_OWNER_ROLE_LABELS, { naia: { ko: "나이아", en: "Naia" } })

    const dynamicRules = getDefaultDocOwnerPathRules({ NAIA_MESSENGER_ROLES: "planner:플래너,coder:코더" })
    const dynamicLabels = getDefaultDocOwnerRoleLabels({ NAIA_MESSENGER_ROLES: "planner:플래너,coder:코더" })
    assert.deepEqual(dynamicRules, { planner: "planner", coder: "coder" })
    assert.deepEqual(dynamicLabels, {
      planner: { ko: "플래너", en: "Planner" },
      coder: { ko: "코더", en: "Coder" },
    })
  })

  it("YAML frontmatter의 owner > agent > author 순서로 경로 규칙보다 우선한다", () => {
    const roleLabels = {
      planner: { ko: "플래너", en: "Planner" },
      lead: { ko: "리드", en: "Lead" },
      builder: { ko: "빌더", en: "Builder" },
    }
    const mdOwner = `---\ntitle: 테스트\nowner: planner\nagent: lead\nauthor: builder\n---\n\n# 본문`
    const resOwner = resolveDocOwner({
      path: "common/naia/post.md",
      markdown: mdOwner,
      roleLabels,
      locale: "ko",
    })
    assert.deepEqual(resOwner, { id: "planner", label: "플래너", source: "frontmatter" })

    const mdAgent = `---\nagent: lead\nauthor: builder\n---\n\n# 본문`
    const resAgent = resolveDocOwner({
      path: "common/builder/plan.md",
      markdown: mdAgent,
      roleLabels,
      locale: "en",
    })
    assert.deepEqual(resAgent, { id: "lead", label: "Lead", source: "frontmatter" })

    const mdAuthor = `---\nauthor: "@builder"\n---\n\n# 본문`
    const resAuthor = resolveDocOwner({
      path: "common/naia/note.md",
      markdown: mdAuthor,
      roleLabels,
      locale: "ko",
    })
    assert.deepEqual(resAuthor, { id: "builder", label: "빌더", source: "frontmatter" })
  })

  it("frontmatter가 없으면 NAIA_MESSENGER_ROLES 또는 주입된 pathRules로 담당 에이전트를 결정한다", () => {
    const prev = process.env.NAIA_MESSENGER_ROLES
    process.env.NAIA_MESSENGER_ROLES = "naia:나이아,builder:빌더,reviewer:리뷰어"
    try {
      const naiaRes = resolveDocOwner({
        path: "common/naia/radio-post.md",
        markdown: "# 초안",
        locale: "ko",
      })
      assert.deepEqual(naiaRes, { id: "naia", label: "나이아", source: "path" })

      const builderRes = resolveDocOwner({
        path: "common/builder/plan.md",
        markdown: "# 계획",
        locale: "ko",
      })
      assert.deepEqual(builderRes, { id: "builder", label: "빌더", source: "path" })

      const reviewerRes = resolveDocOwner({
        path: "reviewer/weekly.md",
        markdown: "# 주간 보고",
        locale: "en",
      })
      assert.deepEqual(reviewerRes, { id: "reviewer", label: "Reviewer", source: "path" })
    } finally {
      if (prev === undefined) delete process.env.NAIA_MESSENGER_ROLES
      else process.env.NAIA_MESSENGER_ROLES = prev
    }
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
