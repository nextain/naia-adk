import { describe, it, expect, beforeEach, afterEach } from "vitest"
import fs from "node:fs"
import path from "node:path"
import os from "node:os"
import { createServer } from "../src/server.js"

const SAMPLE_LIGHT_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 24"><text>LIGHT</text></svg>'
const SAMPLE_DARK_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 24"><text>DARK</text></svg>'
const SAMPLE_PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00])

describe("Portal Brand Logo (/api/portal & /api/portal/brand-logo/:variant)", () => {
  let tempRoot: string
  let logoDir: string
  let outsideDir: string
  let prevLogoDir: string | undefined

  beforeEach(() => {
    prevLogoDir = process.env.NAIA_BRAND_LOGO_DIR
    delete process.env.NAIA_BRAND_LOGO_DIR
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "adk-brand-logo-root-"))
    logoDir = fs.mkdtempSync(path.join(os.tmpdir(), "adk-brand-logo-dir-"))
    outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "adk-brand-logo-out-"))
    fs.mkdirSync(path.join(tempRoot, "docs"), { recursive: true })
  })

  afterEach(() => {
    if (prevLogoDir === undefined) {
      delete process.env.NAIA_BRAND_LOGO_DIR
    } else {
      process.env.NAIA_BRAND_LOGO_DIR = prevLogoDir
    }
    fs.rmSync(tempRoot, { recursive: true, force: true })
    fs.rmSync(logoDir, { recursive: true, force: true })
    fs.rmSync(outsideDir, { recursive: true, force: true })
  })

  it("NAIA_BRAND_LOGO_DIR 미설정 시 /api/portal에 brandLogo 미노출 및 /brand-logo/* 404 반환", async () => {
    const app = await createServer({ root: tempRoot, port: 0, host: "127.0.0.1" })
    try {
      const portalRes = await app.inject({
        method: "GET",
        url: "/api/portal",
        headers: { host: "localhost:0" },
      })
      expect(portalRes.statusCode).toBe(200)
      const portalJson = JSON.parse(portalRes.payload)
      expect(portalJson.brandLogo).toBeUndefined()

      const lightRes = await app.inject({
        method: "GET",
        url: "/api/portal/brand-logo/light",
        headers: { host: "localhost:0" },
      })
      expect(lightRes.statusCode).toBe(404)

      const darkRes = await app.inject({
        method: "GET",
        url: "/api/portal/brand-logo/dark",
        headers: { host: "localhost:0" },
      })
      expect(darkRes.statusCode).toBe(404)
    } finally {
      await app.close()
    }
  })

  it("NAIA_BRAND_LOGO_DIR에 SVG 로고가 있으면 /api/portal 노출 및 보안 헤더·CSP와 함께 200 서빙", async () => {
    fs.writeFileSync(path.join(logoDir, "logo-light.svg"), SAMPLE_LIGHT_SVG)
    fs.writeFileSync(path.join(logoDir, "logo-dark.svg"), SAMPLE_DARK_SVG)
    process.env.NAIA_BRAND_LOGO_DIR = logoDir

    const app = await createServer({ root: tempRoot, port: 0, host: "127.0.0.1" })
    try {
      const portalRes = await app.inject({
        method: "GET",
        url: "/api/portal",
        headers: { host: "localhost:0" },
      })
      expect(portalRes.statusCode).toBe(200)
      const portalJson = JSON.parse(portalRes.payload)
      expect(portalJson.brandLogo).toEqual({
        lightUrl: "/api/portal/brand-logo/light",
        darkUrl: "/api/portal/brand-logo/dark",
      })

      for (const [variant, expectedBody] of [
        ["light", SAMPLE_LIGHT_SVG],
        ["dark", SAMPLE_DARK_SVG],
      ] as const) {
        const res = await app.inject({
          method: "GET",
          url: `/api/portal/brand-logo/${variant}`,
          headers: { host: "localhost:0" },
        })
        expect(res.statusCode).toBe(200)
        expect(res.headers["content-type"]).toContain("image/svg+xml")
        expect(res.headers["x-content-type-options"]).toBe("nosniff")
        expect(res.headers["cache-control"]).toBe("public, max-age=300")
        expect(res.headers["content-security-policy"]).toBe("default-src 'none'; style-src 'unsafe-inline'")
        expect(res.payload).toBe(expectedBody)
      }
    } finally {
      await app.close()
    }
  })

  it("존재하는 variant(PNG 포함)만 brandLogo에 포함하고 미존재 variant는 404 반환", async () => {
    fs.writeFileSync(path.join(logoDir, "logo-dark.png"), SAMPLE_PNG)
    process.env.NAIA_BRAND_LOGO_DIR = logoDir

    const app = await createServer({ root: tempRoot, port: 0, host: "127.0.0.1" })
    try {
      const portalRes = await app.inject({
        method: "GET",
        url: "/api/portal",
        headers: { host: "localhost:0" },
      })
      expect(portalRes.statusCode).toBe(200)
      const portalJson = JSON.parse(portalRes.payload)
      expect(portalJson.brandLogo).toEqual({
        darkUrl: "/api/portal/brand-logo/dark",
      })
      expect(portalJson.brandLogo.lightUrl).toBeUndefined()

      const darkRes = await app.inject({
        method: "GET",
        url: "/api/portal/brand-logo/dark",
        headers: { host: "localhost:0" },
      })
      expect(darkRes.statusCode).toBe(200)
      expect(darkRes.headers["content-type"]).toContain("image/png")
      expect(darkRes.headers["x-content-type-options"]).toBe("nosniff")
      expect(darkRes.headers["cache-control"]).toBe("public, max-age=300")
      expect(darkRes.headers["content-security-policy"]).toBeUndefined()
      expect(darkRes.rawPayload).toEqual(SAMPLE_PNG)

      const lightRes = await app.inject({
        method: "GET",
        url: "/api/portal/brand-logo/light",
        headers: { host: "localhost:0" },
      })
      expect(lightRes.statusCode).toBe(404)
    } finally {
      await app.close()
    }
  })

  it("빈 로고 디렉터리면 /api/portal에 brandLogo 미노출", async () => {
    process.env.NAIA_BRAND_LOGO_DIR = logoDir

    const app = await createServer({ root: tempRoot, port: 0, host: "127.0.0.1" })
    try {
      const portalRes = await app.inject({
        method: "GET",
        url: "/api/portal",
        headers: { host: "localhost:0" },
      })
      expect(portalRes.statusCode).toBe(200)
      const portalJson = JSON.parse(portalRes.payload)
      expect(portalJson.brandLogo).toBeUndefined()
    } finally {
      await app.close()
    }
  })

  it("미허용 variant·경로 탈출 시도는 400 또는 404로 차단한다", async () => {
    fs.writeFileSync(path.join(logoDir, "logo-light.svg"), SAMPLE_LIGHT_SVG)
    process.env.NAIA_BRAND_LOGO_DIR = logoDir

    const app = await createServer({ root: tempRoot, port: 0, host: "127.0.0.1" })
    try {
      for (const badVariant of ["foo", "LIGHT", "dark.svg", "..%2Fetc%2Fpasswd", "light%00"]) {
        const res = await app.inject({
          method: "GET",
          url: `/api/portal/brand-logo/${badVariant}`,
          headers: { host: "localhost:0" },
        })
        expect([400, 404]).toContain(res.statusCode)
      }
    } finally {
      await app.close()
    }
  })

  it("심볼릭 링크로 된 로고 파일은 노출·서빙 모두 차단한다", async () => {
    const secretFile = path.join(outsideDir, "secret.svg")
    fs.writeFileSync(secretFile, SAMPLE_LIGHT_SVG)
    fs.symlinkSync(secretFile, path.join(logoDir, "logo-light.svg"))
    process.env.NAIA_BRAND_LOGO_DIR = logoDir

    const app = await createServer({ root: tempRoot, port: 0, host: "127.0.0.1" })
    try {
      const portalRes = await app.inject({
        method: "GET",
        url: "/api/portal",
        headers: { host: "localhost:0" },
      })
      expect(portalRes.statusCode).toBe(200)
      const portalJson = JSON.parse(portalRes.payload)
      expect(portalJson.brandLogo).toBeUndefined()

      const res = await app.inject({
        method: "GET",
        url: "/api/portal/brand-logo/light",
        headers: { host: "localhost:0" },
      })
      expect(res.statusCode).toBe(404)
    } finally {
      await app.close()
    }
  })
})
