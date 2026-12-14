import { describe, it, expect, beforeAll, afterAll, vi } from "vitest"
import fs from "node:fs"
import path from "node:path"
import os from "node:os"
import crypto from "node:crypto"
import { createServer } from "../src/server.js"

describe("W1d-2 문서·즐겨찾기 보안 회귀 시험", () => {
  let tempRoot: string
  let docsDir: string
  let workDir: string
  let app: Awaited<ReturnType<typeof createServer>>

  const TEST_SECRET = "deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef"
  const TRUSTED_HEADERS = {
    host: "localhost:3141",
    "x-naia-proxy-secret": TEST_SECRET,
    "x-naia-peer": "127.0.0.1",
    "x-naia-local": "127.0.0.1",
    "x-naia-origin-ok": "1",
  }

  beforeAll(async () => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "adk-w1d2-root-"))
    docsDir = path.join(tempRoot, "docs")
    fs.mkdirSync(docsDir, { recursive: true })

    workDir = path.join(tempRoot, ".agents", "work")

    // 기본 md 문서 생성
    fs.writeFileSync(path.join(docsDir, "sample.md"), "# 샘플 문서\n내용입니다.\n", "utf-8")

    app = await createServer({
      root: tempRoot,
      port: 3141,
      host: "127.0.0.1",
    })
    ;(app as any).proxySecret = TEST_SECRET
  })

  afterAll(async () => {
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true })
    } catch {}
    await app.close()
  })

  // 1번: 검색 keepFdOpen 재오픈 방지 및 fd 누수 검사
  describe("1. 검색 keepFdOpen 및 모든 분기 fd 닫기", () => {
    it("알려진 문자열이 검색에 걸리고, 1MB 초과 파일은 걸리지 않으며, fd 누수가 없고 중복 오픈이 0번이다", async () => {
      const searchDoc = path.join(docsDir, "search-target.md")
      fs.writeFileSync(searchDoc, "# 검색 대상\n알려진문자열검색키워드123\n", "utf-8")

      const largeSearchDoc = path.join(docsDir, "search-large.md")
      // 1MB + 100바이트 크기의 문서
      const largeContent = "# 대형 검색 문서\n알려진문자열검색키워드123\n" + "A".repeat(1024 * 1024 + 100)
      fs.writeFileSync(largeSearchDoc, largeContent, "utf-8")

      // 1) 웜업 1회
      const warmupRes = await app.inject({
        method: "GET",
        url: "/api/portal/search?q=알려진문자열검색키워드123",
        headers: TRUSTED_HEADERS,
      })
      expect(warmupRes.statusCode).toBe(200)
      const warmupBody = JSON.parse(warmupRes.payload)
      // 정상 파일은 걸림
      expect(warmupBody.results.some((r: any) => r.path === "search-target.md")).toBe(true)
      // 1MB 초과 파일은 걸리지 않음
      expect(warmupBody.results.some((r: any) => r.path === "search-large.md")).toBe(false)

      // 2) 검색 50번 뒤 프로세스 열린 fd 수 (/proc/self/fd 개수) 확인
      const initialFdCount = fs.readdirSync("/proc/self/fd").length
      for (let i = 0; i < 50; i++) {
        const res = await app.inject({
          method: "GET",
          url: "/api/portal/search?q=알려진문자열검색키워드123",
          headers: TRUSTED_HEADERS,
        })
        expect(res.statusCode).toBe(200)
      }
      const finalFdCount = fs.readdirSync("/proc/self/fd").length
      expect(finalFdCount).toBeLessThanOrEqual(initialFdCount)

      // 3) fs.openSync · fs.readFileSync · fs.readFile 감시:
      // 검색 요청 동안 같은 문서 경로를 두 번 이상 열거나 경로로 읽는 호출이 0번
      const openedPaths = new Map<string, number>()
      const readFileSyncPaths: string[] = []
      const readFilePaths: string[] = []

      const origOpenSync = fs.openSync
      const origReadFileSync = fs.readFileSync
      const origReadFile = fs.readFile

      const openSpy = vi.spyOn(fs, "openSync").mockImplementation((filePath, flags, mode) => {
        if (typeof filePath === "string" && (filePath.includes("search-target.md") || filePath.includes("search-large.md"))) {
          openedPaths.set(filePath, (openedPaths.get(filePath) || 0) + 1)
        }
        return origOpenSync(filePath, flags, mode)
      })

      const readFileSyncSpy = vi.spyOn(fs, "readFileSync").mockImplementation((filePath, options) => {
        if (typeof filePath === "string" && (filePath.includes("search-target.md") || filePath.includes("search-large.md"))) {
          readFileSyncPaths.push(filePath)
        }
        return origReadFileSync(filePath, options as any)
      })

      const readFileSpy = vi.spyOn(fs, "readFile").mockImplementation((...args: any[]) => {
        const filePath = args[0]
        if (typeof filePath === "string" && (filePath.includes("search-target.md") || filePath.includes("search-large.md"))) {
          readFilePaths.push(filePath)
        }
        return (origReadFile as any)(...args)
      })

      try {
        const testRes = await app.inject({
          method: "GET",
          url: "/api/portal/search?q=알려진문자열검색키워드123",
          headers: TRUSTED_HEADERS,
        })
        expect(testRes.statusCode).toBe(200)

        // 같은 문서 경로를 2번 이상 연 호출이 없어야 함 (각 파일당 최대 1번)
        for (const [p, count] of openedPaths.entries()) {
          expect(count).toBeLessThanOrEqual(1)
        }
        // 경로로 읽은 readFileSync, readFile 호출은 0번이어야 함 (fd로만 직접 읽음)
        expect(readFileSyncPaths.length).toBe(0)
        expect(readFilePaths.length).toBe(0)
      } finally {
        openSpy.mockRestore()
        readFileSyncSpy.mockRestore()
        readFileSpy.mockRestore()
      }
    })
  })

  // 2번: PUT /doc 프로세스 잠금, O_NOFOLLOW fd 유지, rename 직전 검증 및 시험 훅
  describe("2. PUT /doc 해시·rename 사이 틈 방지 및 시험 훅", () => {
    it("같은 길이로 내용을 바꾼 파일에 옛 해시로 PUT -> 409, 바뀐 바이트 유지", async () => {
      const docPath = path.join(docsDir, "put-hash-tamper.md")
      const originalStr = "abcdefghij\n" // 11 bytes
      fs.writeFileSync(docPath, originalStr, "utf-8")
      const oldHash = crypto.createHash("sha256").update(Buffer.from(originalStr, "utf-8")).digest("hex")

      // 외부에서 같은 길이로 내용 변경
      const tamperedStr = "0123456789\n" // 11 bytes
      fs.writeFileSync(docPath, tamperedStr, "utf-8")

      const res = await app.inject({
        method: "PUT",
        url: "/api/portal/doc?source=adk&path=put-hash-tamper.md",
        headers: {
          ...TRUSTED_HEADERS,
          "content-type": "application/json",
        },
        payload: {
          content: "new content\n",
          baseHash: oldHash,
        },
      })
      expect(res.statusCode).toBe(409)
      expect(JSON.parse(res.payload)).toEqual({ error: "changed" })
      expect(fs.readFileSync(docPath, "utf-8")).toBe(tamperedStr)
    })

    it("시험 훅으로 해시 확인 뒤·rename 전에 같은 길이의 다른 바이트를 써 넣으면 409이고 그 바이트 유지", async () => {
      const docPath = path.join(docsDir, "put-hook-tamper.md")
      const initialStr = "1234567890\n"
      fs.writeFileSync(docPath, initialStr, "utf-8")
      const baseHash = crypto.createHash("sha256").update(Buffer.from(initialStr, "utf-8")).digest("hex")

      const tamperedStr = "abcdefghij\n"

      // 시험 훅을 주입한 새 앱 인스턴스 생성
      const hookApp = await createServer({
        root: tempRoot,
        port: 3177,
        host: "127.0.0.1",
        beforeRenameHook: async () => {
          // rename 직전 단계 전에 같은 길이의 다른 바이트를 파일에 덮어씀
          fs.writeFileSync(docPath, tamperedStr, "utf-8")
        },
      })
      ;(hookApp as any).proxySecret = TEST_SECRET

      try {
        const res = await hookApp.inject({
          method: "PUT",
          url: "/api/portal/doc?source=adk&path=put-hook-tamper.md",
          headers: {
            ...TRUSTED_HEADERS,
            host: "localhost:3177",
            "content-type": "application/json",
          },
          payload: {
            content: "updated by put\n",
            baseHash,
          },
        })
        expect(res.statusCode).toBe(409)
        expect(JSON.parse(res.payload)).toEqual({ error: "changed" })
        expect(fs.readFileSync(docPath, "utf-8")).toBe(tamperedStr)
      } finally {
        await hookApp.close()
      }
    })

    it("시험 훅으로 같은 자리에서 경로를 다른 파일로 바꾸면 409이고 바꾼 파일 유지", async () => {
      const docPath = path.join(docsDir, "put-hook-swap.md")
      const otherFile = path.join(docsDir, "put-other-file.md")
      const initialStr = "initial doc\n"
      const otherStr = "swapped replacement\n"
      fs.writeFileSync(docPath, initialStr, "utf-8")
      fs.writeFileSync(otherFile, otherStr, "utf-8")
      const baseHash = crypto.createHash("sha256").update(Buffer.from(initialStr, "utf-8")).digest("hex")

      // 시험 훅으로 rename 직전에 docPath를 otherFile(다른 inode)로 교체
      const swapApp = await createServer({
        root: tempRoot,
        port: 3178,
        host: "127.0.0.1",
        beforeRenameHook: async () => {
          fs.unlinkSync(docPath)
          fs.copyFileSync(otherFile, docPath)
        },
      })
      ;(swapApp as any).proxySecret = TEST_SECRET

      try {
        const res = await swapApp.inject({
          method: "PUT",
          url: "/api/portal/doc?source=adk&path=put-hook-swap.md",
          headers: {
            ...TRUSTED_HEADERS,
            host: "localhost:3178",
            "content-type": "application/json",
          },
          payload: {
            content: "new put content\n",
            baseHash,
          },
        })
        expect(res.statusCode).toBe(409)
        expect(JSON.parse(res.payload)).toEqual({ error: "changed" })
        expect(fs.readFileSync(docPath, "utf-8")).toBe(otherStr)
      } finally {
        await swapApp.close()
      }
    })

    it("시험 훅으로 원본을 다른 이름으로 rename하고 그 자리에 다른 파일을 두면 409이고 바이트 유지", async () => {
      const docPath = path.join(docsDir, "put-hook-rename-swap.md")
      const movedDocPath = path.join(docsDir, "put-hook-original-moved.md")
      const replacementFile = path.join(docsDir, "put-hook-replacement.md")
      const initialStr = "initial doc before rename\n"
      const replacementStr = "replacement doc in place\n"
      fs.writeFileSync(docPath, initialStr, "utf-8")
      fs.writeFileSync(replacementFile, replacementStr, "utf-8")
      const baseHash = crypto.createHash("sha256").update(Buffer.from(initialStr, "utf-8")).digest("hex")

      // 시험 훅으로 rename 직전에 docPath를 movedDocPath로 이동(nlink 1 유지)하고,
      // 그 자리에 replacementFile을 복사하여 배치(새로운 inode)
      const renameSwapApp = await createServer({
        root: tempRoot,
        port: 3179,
        host: "127.0.0.1",
        beforeRenameHook: async () => {
          fs.renameSync(docPath, movedDocPath)
          fs.copyFileSync(replacementFile, docPath)
        },
      })
      ;(renameSwapApp as any).proxySecret = TEST_SECRET

      try {
        const res = await renameSwapApp.inject({
          method: "PUT",
          url: "/api/portal/doc?source=adk&path=put-hook-rename-swap.md",
          headers: {
            ...TRUSTED_HEADERS,
            host: "localhost:3179",
            "content-type": "application/json",
          },
          payload: {
            content: "new put content\n",
            baseHash,
          },
        })
        expect(res.statusCode).toBe(409)
        expect(JSON.parse(res.payload)).toEqual({ error: "changed" })
        expect(fs.readFileSync(docPath, "utf-8")).toBe(replacementStr)
        expect(fs.readFileSync(movedDocPath, "utf-8")).toBe(initialStr)
      } finally {
        await renameSwapApp.close()
      }
    })

    it("beforeRenameHook 예외 시 원문 inode·바이트 유지하고 임시 파일 없이 500 반환", async () => {
      const docPath = path.join(docsDir, "put-hook-exception.md")
      const initialStr = "initial text before hook exception\n"
      fs.writeFileSync(docPath, initialStr, "utf-8")
      const initialStat = fs.statSync(docPath)
      const baseHash = crypto.createHash("sha256").update(Buffer.from(initialStr, "utf-8")).digest("hex")

      const failHookApp = await createServer({
        root: tempRoot,
        port: 3180,
        host: "127.0.0.1",
        beforeRenameHook: async () => {
          throw new Error("Simulated hook failure before rename")
        },
      })
      ;(failHookApp as any).proxySecret = TEST_SECRET

      try {
        const res = await failHookApp.inject({
          method: "PUT",
          url: "/api/portal/doc?source=adk&path=put-hook-exception.md",
          headers: {
            ...TRUSTED_HEADERS,
            host: "localhost:3180",
            "content-type": "application/json",
          },
          payload: {
            content: "attempted update content\n",
            baseHash,
          },
        })
        expect(res.statusCode).toBe(500)

        // 원문 inode·바이트 유지 단언
        const currentStat = fs.statSync(docPath)
        expect(currentStat.ino).toBe(initialStat.ino)
        expect(fs.readFileSync(docPath, "utf-8")).toBe(initialStr)

        // .tmp-* 없음 단언
        const dirFiles = fs.readdirSync(docsDir)
        expect(dirFiles.some((f) => f.startsWith(".tmp-"))).toBe(false)
      } finally {
        await failHookApp.close()
      }
    })

    it("같은 파일에 PUT 두 개 동시 -> 하나 200·하나 409, 파일은 200 쪽 내용", async () => {
      const docPath = path.join(docsDir, "put-concurrent.md")
      const initialStr = "concurrent base content\n"
      fs.writeFileSync(docPath, initialStr, "utf-8")
      const baseHash = crypto.createHash("sha256").update(Buffer.from(initialStr, "utf-8")).digest("hex")

      const p1 = app.inject({
        method: "PUT",
        url: "/api/portal/doc?source=adk&path=put-concurrent.md",
        headers: {
          ...TRUSTED_HEADERS,
          "content-type": "application/json",
        },
        payload: {
          content: "first write wins\n",
          baseHash,
        },
      })

      const p2 = app.inject({
        method: "PUT",
        url: "/api/portal/doc?source=adk&path=put-concurrent.md",
        headers: {
          ...TRUSTED_HEADERS,
          "content-type": "application/json",
        },
        payload: {
          content: "second write fails\n",
          baseHash,
        },
      })

      const [r1, r2] = await Promise.all([p1, p2])
      const codes = [r1.statusCode, r2.statusCode].sort()
      expect(codes).toEqual([200, 409])

      const finalDisk = fs.readFileSync(docPath, "utf-8")
      const winnerPayload = r1.statusCode === 200 ? "first write wins\n" : "second write fails\n"
      expect(finalDisk).toBe(winnerPayload)
    })

    it("원본 2MB 초과 파일 PUT -> 거절(400), 원본 바이트 유지", async () => {
      const docPath = path.join(docsDir, "put-orig-large.md")
      // 원본 크기 2MB + 100바이트
      const largeContent = "# 큰 원본\n" + "B".repeat(2 * 1024 * 1024 + 100)
      fs.writeFileSync(docPath, largeContent, "utf-8")
      const baseHash = crypto.createHash("sha256").update(Buffer.from(largeContent, "utf-8")).digest("hex")

      const res = await app.inject({
        method: "PUT",
        url: "/api/portal/doc?source=adk&path=put-orig-large.md",
        headers: {
          ...TRUSTED_HEADERS,
          "content-type": "application/json",
        },
        payload: {
          content: "# 수정 시도\n짧은 내용\n",
          baseHash,
        },
      })
      expect(res.statusCode).toBe(400)
      expect(JSON.parse(res.payload)).toEqual({ error: "Content exceeds 2MB limit" })
      expect(fs.readFileSync(docPath, "utf-8")).toBe(largeContent)
    })
  })

  // 4번: CRLF 복원 뒤 2MB 초과 판정
  describe("4. CRLF 변환 뒤 2MB 초과 거절", () => {
    it("CRLF 원본에 LF만 든 본문(변환 뒤 2MB 초과, 변환 전 2MB 이하) -> 거절(400), 원본 바이트 그대로", async () => {
      const docPath = path.join(docsDir, "crlf-overflow.md")
      const crlfInitial = "# CRLF 원본\r\n줄바꿈\r\n"
      fs.writeFileSync(docPath, crlfInitial, "utf-8")
      const baseHash = crypto.createHash("sha256").update(Buffer.from(crlfInitial, "utf-8")).digest("hex")

      // LF만 1,500,000개: 문자열 길이 약 1.5MB (<= 2MB)
      // CRLF로 변환되면 \r이 붙어 3,000,000바이트 (~3MB, > 2MB)가 됨
      const lfBody = "\n".repeat(1500000)
      expect(Buffer.byteLength(lfBody, "utf-8")).toBeLessThanOrEqual(2 * 1024 * 1024)

      const res = await app.inject({
        method: "PUT",
        url: "/api/portal/doc?source=adk&path=crlf-overflow.md",
        headers: {
          ...TRUSTED_HEADERS,
          "content-type": "application/json",
        },
        payload: {
          content: lfBody,
          baseHash,
        },
      })
      expect(res.statusCode).toBe(400)
      expect(JSON.parse(res.payload)).toEqual({ error: "Content exceeds 2MB limit" })
      expect(fs.readFileSync(docPath, "utf-8")).toBe(crlfInitial)
    })
  })

  describe("Favorites concurrency and size limits", () => {
    it("즐겨찾기 199개에서 POST 5개 동시 -> 파일에 200개, 1개 200·4개 400", async () => {
      const favFile = path.join(workDir, "doc-favorites.json")
      const initialItems = Array.from({ length: 199 }, (_, i) => ({
        source: "adk",
        path: `dummy-${i}.md`,
        type: "file" as const,
        addedAt: new Date().toISOString(),
      }))
      fs.writeFileSync(favFile, JSON.stringify({ schemaVersion: 1, items: initialItems }, null, 2), "utf-8")

      // dummy 5개 파일 생성
      for (let i = 0; i < 5; i++) {
        fs.writeFileSync(path.join(docsDir, `fav-candidate-${i}.md`), `# 후보 ${i}\n`, "utf-8")
      }

      const postReqs = Array.from({ length: 5 }, (_, i) =>
        app.inject({
          method: "POST",
          url: "/api/portal/favorites",
          headers: {
            ...TRUSTED_HEADERS,
            "content-type": "application/json",
          },
          payload: {
            source: "adk",
            path: `fav-candidate-${i}.md`,
          },
        }),
      )

      const responses = await Promise.all(postReqs)
      const status200 = responses.filter((r) => r.statusCode === 200)
      const status400 = responses.filter((r) => r.statusCode === 400)

      expect(status200.length).toBe(1)
      expect(status400.length).toBe(4)

      const finalData = JSON.parse(fs.readFileSync(favFile, "utf-8"))
      expect(finalData.items.length).toBe(200)
    })

    it("256KB 넘는 즐겨찾기 파일에서 GET·POST·DELETE -> 409 거절, 파일 바이트 유지", async () => {
      const favFile = path.join(workDir, "doc-favorites.json")
      // 256KB + 100바이트 크기의 즐겨찾기 파일
      const bigItems = Array.from({ length: 1500 }, (_, i) => ({
        source: "adk",
        path: `big-item-with-long-path-padding-${i}-${"x".repeat(150)}.md`,
        type: "file" as const,
        addedAt: new Date().toISOString(),
      }))
      const bigContent = JSON.stringify({ schemaVersion: 1, items: bigItems }, null, 2)
      expect(Buffer.byteLength(bigContent, "utf-8")).toBeGreaterThan(256 * 1024)
      fs.writeFileSync(favFile, bigContent, "utf-8")

      // GET 거절 (409)
      const getRes = await app.inject({
        method: "GET",
        url: "/api/portal/favorites",
        headers: TRUSTED_HEADERS,
      })
      expect(getRes.statusCode).toBe(409)
      expect(JSON.parse(getRes.payload)).toEqual({ error: "favorites_file_invalid" })

      // POST 거절 (409)
      const postRes = await app.inject({
        method: "POST",
        url: "/api/portal/favorites",
        headers: {
          ...TRUSTED_HEADERS,
          "content-type": "application/json",
        },
        payload: {
          source: "adk",
          path: "sample.md",
        },
      })
      expect(postRes.statusCode).toBe(409)
      expect(JSON.parse(postRes.payload)).toEqual({ error: "favorites_file_invalid" })

      // DELETE 거절 (409)
      const delRes = await app.inject({
        method: "DELETE",
        url: "/api/portal/favorites",
        headers: {
          ...TRUSTED_HEADERS,
          "content-type": "application/json",
        },
        payload: {
          source: "adk",
          path: "sample.md",
        },
      })
      expect(delRes.statusCode).toBe(409)
      expect(JSON.parse(delRes.payload)).toEqual({ error: "favorites_file_invalid" })

      expect(fs.readFileSync(favFile, "utf-8")).toBe(bigContent)
    })

  })

})
