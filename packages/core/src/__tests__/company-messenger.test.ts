import { describe, it, expect } from "vitest"
import { COMPANY_CONFIG_SCHEMA, validateCompanyConfig } from "../index.js"

describe("CompanyConfig messenger.assistantRoleId validation", () => {
  const base = {
    schemaVersion: 1,
    title: "Tenant Corp",
  }

  it("exposes messenger.assistantRoleId in COMPANY_CONFIG_SCHEMA", () => {
    const props = COMPANY_CONFIG_SCHEMA.properties as Record<string, any>
    expect(props.messenger).toBeDefined()
    expect(props.messenger.type).toBe("object")
    expect(props.messenger.properties.assistantRoleId).toMatchObject({ type: "string" })
  })

  it("accepts valid messenger.assistantRoleId and normalizes surrounding whitespace", () => {
    const res1 = validateCompanyConfig({
      ...base,
      messenger: { assistantRoleId: "chief_assistant-1" },
    })
    expect(res1.valid).toBe(true)
    if (res1.valid) {
      expect(res1.data.messenger).toEqual({ assistantRoleId: "chief_assistant-1" })
    }

    const res2 = validateCompanyConfig({
      ...base,
      messenger: { assistantRoleId: "  helper  " },
    })
    expect(res2.valid).toBe(true)
    if (res2.valid) {
      expect(res2.data.messenger).toEqual({ assistantRoleId: "helper" })
    }
  })

  it("accepts empty messenger object without assistantRoleId", () => {
    const res = validateCompanyConfig({ ...base, messenger: {} })
    expect(res.valid).toBe(true)
    if (res.valid) {
      expect(res.data.messenger).toEqual({})
    }
  })

  it("rejects non-object messenger field", () => {
    for (const bad of [null, [], "assistant", 123, true]) {
      const res = validateCompanyConfig({ ...base, messenger: bad })
      expect(res.valid).toBe(false)
      if (!res.valid) {
        expect(res.error).toBe("adk-company.json: messenger must be an object")
      }
    }
  })

  it("rejects invalid messenger.assistantRoleId values", () => {
    const badValues: unknown[] = ["", "   ", "Upper", "1start", "has space", "bad.dot", "a" + "b".repeat(64), 42, null, ["a"]]
    for (const bad of badValues) {
      const res = validateCompanyConfig({ ...base, messenger: { assistantRoleId: bad } })
      expect(res.valid).toBe(false)
      if (!res.valid) {
        expect(res.error).toMatch(/assistantRoleId/)
      }
    }
  })

  it("accepts 64-char max-length assistantRoleId and omits messenger when undefined", () => {
    const maxId = "a" + "b".repeat(63)
    const resMax = validateCompanyConfig({ ...base, messenger: { assistantRoleId: maxId } })
    expect(resMax.valid).toBe(true)
    if (resMax.valid) {
      expect(resMax.data.messenger).toEqual({ assistantRoleId: maxId })
    }

    const resOmitted = validateCompanyConfig({ ...base })
    expect(resOmitted.valid).toBe(true)
    if (resOmitted.valid) {
      expect(resOmitted.data.messenger).toBeUndefined()
    }
  })
})
