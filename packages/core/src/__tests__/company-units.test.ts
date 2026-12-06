import { describe, it, expect } from "vitest"
import {
  validateCompanyConfig,
  resolveUnitSkillsAndPolicy,
  type CompanyUnitConfig,
} from "../index.js"

describe("CompanyConfig units[] validation", () => {
  const validUnits: CompanyUnitConfig[] = [
    {
      id: "base",
      label: { ko: "기본", en: "Base" },
      kind: "base",
      roles: ["*"],
      docs: [
        { source: "company", path: "" },
        { source: "adk", path: "common" },
      ],
      skills: ["mail-approval", "daily-report"],
      approvalPolicy: {
        externalSend: "require_approval",
        prodDeploy: "inherit",
        customGates: ["pii-check"],
      },
      visibility: "open",
      defaultChannels: ["general"],
    },
    {
      id: "dev",
      label: { ko: "개발", en: "Engineering" },
      kind: "department",
      roles: ["minho", "dev-*"],
      docs: [
        { source: "adk", path: "developer" },
        { source: "my-repo", path: "docs" },
      ],
      skills: ["daily-report", "tdd-review"],
      approvalPolicy: {
        externalSend: "inherit",
        prodDeploy: "require_approval",
        customGates: ["pii-check", "ci-green"],
      },
    },
    {
      id: "adk",
      label: "ADK",
      kind: "platform",
      docs: [{ source: "company:acme", path: "ops" }],
    },
  ]

  it("accepts valid company config with template and units", () => {
    const res = validateCompanyConfig({
      schemaVersion: 1,
      title: "Acme Corp",
      template: "startup",
      repos: [{ id: "my-repo", path: "projects/my-repo", remote: "https://example.com/repo.git" }],
      units: validUnits,
    })
    expect(res.valid).toBe(true)
  })

  it("rejects invalid unit id format", () => {
    for (const badId of ["", "Dev", "-dev", "has space", "a".repeat(33)]) {
      const res = validateCompanyConfig({
        schemaVersion: 1,
        title: "Acme",
        units: [{ id: badId, label: "Bad", kind: "department" }],
      })
      expect(res.valid, `expected id '${badId}' to be rejected`).toBe(false)
    }
  })

  it("rejects duplicate unit ids", () => {
    const res = validateCompanyConfig({
      schemaVersion: 1,
      title: "Acme",
      units: [
        { id: "dev", label: "Dev 1", kind: "department" },
        { id: "dev", label: "Dev 2", kind: "department" },
      ],
    })
    expect(res.valid).toBe(false)
  })

  it("rejects docs[].path with '..', leading '/', or '\\'", () => {
    for (const badPath of ["../secret", "a/../b", "/etc/passwd", "foo\\bar"]) {
      const res = validateCompanyConfig({
        schemaVersion: 1,
        title: "Acme",
        units: [
          {
            id: "dev",
            label: "Dev",
            kind: "department",
            docs: [{ source: "adk", path: badPath }],
          },
        ],
      })
      expect(res.valid, `expected path '${badPath}' to be rejected`).toBe(false)
    }
  })

  it("rejects unregistered docs[].source", () => {
    const res = validateCompanyConfig({
      schemaVersion: 1,
      title: "Acme",
      repos: [{ id: "known-repo", path: "projects/known", remote: "https://example.com/k.git" }],
      units: [
        {
          id: "dev",
          label: "Dev",
          kind: "department",
          docs: [{ source: "unknown-repo", path: "docs" }],
        },
      ],
    })
    expect(res.valid).toBe(false)
  })

  it("resolves unit skills and approvalPolicy with deny-overrides", () => {
    const resolved = resolveUnitSkillsAndPolicy(validUnits, "dev")
    expect(resolved.skills).toEqual(["mail-approval", "daily-report", "tdd-review"])
    // base locked externalSend as require_approval; dev's "inherit" must NOT relax it
    expect(resolved.approvalPolicy.externalSend).toBe("require_approval")
    // dev locked prodDeploy as require_approval
    expect(resolved.approvalPolicy.prodDeploy).toBe("require_approval")
    // customGates is deduplicated union
    expect(resolved.approvalPolicy.customGates).toEqual(["pii-check", "ci-green"])
  })

  it("rejects invalid template, kind, visibility, label, and approvalPolicy values", () => {
    expect(
      validateCompanyConfig({
        schemaVersion: 1,
        title: "Acme",
        template: "enterprise",
      }).valid,
    ).toBe(false)

    expect(
      validateCompanyConfig({
        schemaVersion: 1,
        title: "Acme",
        units: [{ id: "dev", label: "Dev", kind: "team" }],
      }).valid,
    ).toBe(false)

    expect(
      validateCompanyConfig({
        schemaVersion: 1,
        title: "Acme",
        units: [{ id: "dev", label: "Dev", kind: "department", visibility: "private" }],
      }).valid,
    ).toBe(false)

    expect(
      validateCompanyConfig({
        schemaVersion: 1,
        title: "Acme",
        units: [{ id: "dev", label: { ko: "개발", en: "" }, kind: "department" }],
      }).valid,
    ).toBe(false)

    expect(
      validateCompanyConfig({
        schemaVersion: 1,
        title: "Acme",
        units: [
          {
            id: "dev",
            label: "Dev",
            kind: "department",
            approvalPolicy: { externalSend: "allow" },
          },
        ],
      }).valid,
    ).toBe(false)
  })

  it("enforces deny-overrides on prodDeploy and handles base/unknown unitIds", () => {
    const unitsWithLockedDeploy: CompanyUnitConfig[] = [
      {
        id: "base",
        label: "Base",
        kind: "base",
        skills: ["s1", "s2"],
        approvalPolicy: {
          externalSend: "require_approval",
          prodDeploy: "require_approval",
          customGates: ["g1"],
        },
      },
      {
        id: "ops",
        label: "Ops",
        kind: "department",
        skills: ["s2", "s3"],
        approvalPolicy: {
          externalSend: "inherit",
          prodDeploy: "inherit",
          customGates: ["g1", "g2"],
        },
      },
    ]

    const ops = resolveUnitSkillsAndPolicy(unitsWithLockedDeploy, "ops")
    expect(ops.skills).toEqual(["s1", "s2", "s3"])
    expect(ops.approvalPolicy).toEqual({
      externalSend: "require_approval",
      prodDeploy: "require_approval",
      customGates: ["g1", "g2"],
    })

    const baseOnly = resolveUnitSkillsAndPolicy(unitsWithLockedDeploy, "base")
    expect(baseOnly.skills).toEqual(["s1", "s2"])
    expect(baseOnly.approvalPolicy.customGates).toEqual(["g1"])

    const unknown = resolveUnitSkillsAndPolicy(unitsWithLockedDeploy, "nonexistent")
    expect(unknown.skills).toEqual(["s1", "s2"])
    expect(unknown.approvalPolicy.externalSend).toBe("require_approval")
    expect(unknown.approvalPolicy.prodDeploy).toBe("require_approval")
  })
})
