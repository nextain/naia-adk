import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest"
import fs from "node:fs"
import path from "node:path"
import os from "node:os"
import crypto from "node:crypto"
import { createServer } from "../src/server.js"
import {
  getNotesDir,
  saveNote,
  readNote,
  listNotes,
  generateNoteId,
  type DocNote,
} from "../src/notes.js"

describe("NAIA_DOC_NOTES_DIR env override (R3-C2 ReadOnlyPaths fix)", () => {
  let tempRoot: string
  let stateNotesDir: string
  let app: Awaited<ReturnType<typeof createServer>>

  const TEST_SECRET = "deadbeef00000000deadbeef00000000deadbeef00000000deadbeef00000000"
  const TRUSTED_HEADERS = {
    host: "localhost:3149",
    "x-naia-proxy-secret": TEST_SECRET,
    "x-naia-peer": "127.0.0.1",
    "x-naia-local": "127.0.0.1",
    "x-naia-origin-ok": "1",
  }

  const ENV_KEY = "NAIA_DOC_NOTES_DIR"
  let savedEnv: string | undefined

  beforeAll(async () => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "adk-notesenv-root-"))
    fs.mkdirSync(path.join(tempRoot, "docs"), { recursive: true })
    fs.writeFileSync(path.join(tempRoot, "docs", "hello.md"), "# hello\n", "utf-8")

    stateNotesDir = fs.mkdtempSync(path.join(os.tmpdir(), "adk-notesenv-state-"))
    savedEnv = process.env[ENV_KEY]

    app = await createServer({
      root: tempRoot,
      port: 3149,
      host: "127.0.0.1",
    })
    ;(app as any).proxySecret = TEST_SECRET
  })

  afterAll(async () => {
    if (savedEnv === undefined) delete process.env[ENV_KEY]
    else process.env[ENV_KEY] = savedEnv
    try {
      fs.chmodSync(tempRoot, 0o755)
    } catch {}
    await app.close()
    fs.rmSync(tempRoot, { recursive: true, force: true })
    fs.rmSync(stateNotesDir, { recursive: true, force: true })
  })

  afterEach(() => {
    if (savedEnv === undefined) delete process.env[ENV_KEY]
    else process.env[ENV_KEY] = savedEnv
    try {
      fs.chmodSync(tempRoot, 0o755)
    } catch {}
  })

  it("uses default <adkRoot>/.agents/work/doc-notes when NAIA_DOC_NOTES_DIR is unset or blank", () => {
    expect(getNotesDir(tempRoot, {})).toBe(path.join(tempRoot, ".agents", "work", "doc-notes"))
    expect(getNotesDir(tempRoot, { NAIA_DOC_NOTES_DIR: "   " })).toBe(
      path.join(tempRoot, ".agents", "work", "doc-notes"),
    )
  })

  it("resolves absolute and relative NAIA_DOC_NOTES_DIR paths", () => {
    expect(getNotesDir(tempRoot, { NAIA_DOC_NOTES_DIR: stateNotesDir })).toBe(path.resolve(stateNotesDir))
    expect(getNotesDir(tempRoot, { NAIA_DOC_NOTES_DIR: "custom/notes" })).toBe(
      path.resolve(tempRoot, "custom/notes"),
    )
  })

  it("saves, reads, and lists notes in NAIA_DOC_NOTES_DIR even when adkRoot is read-only", () => {
    const customDir = path.join(stateNotesDir, "unit-notes")
    process.env[ENV_KEY] = customDir
    fs.chmodSync(tempRoot, 0o500)

    const id = generateNoteId()
    const now = new Date().toISOString()
    const note: DocNote = {
      schemaVersion: 1,
      id,
      source: "adk",
      path: "hello.md",
      quote: null,
      body: "Note stored outside read-only root",
      status: "open",
      createdAt: now,
      updatedAt: now,
      reply: null,
      resolvedAt: null,
      awaiting: "agent",
    }

    saveNote(tempRoot, note)
    expect(fs.existsSync(path.join(customDir, `${id}.json`))).toBe(true)
    expect(fs.existsSync(path.join(tempRoot, ".agents", "work", "doc-notes"))).toBe(false)

    const loaded = readNote(tempRoot, id)
    expect(loaded?.body).toBe("Note stored outside read-only root")
    expect(listNotes(tempRoot).some((n) => n.id === id)).toBe(true)
  })

  it("POST/GET /api/portal/notes succeeds with read-only adkRoot when NAIA_DOC_NOTES_DIR is set", async () => {
    const httpNotesDir = path.join(stateNotesDir, "http-notes")
    process.env[ENV_KEY] = httpNotesDir
    fs.chmodSync(tempRoot, 0o500)

    const createRes = await app.inject({
      method: "POST",
      url: "/api/portal/notes",
      headers: {
        ...TRUSTED_HEADERS,
        "content-type": "application/json",
      },
      payload: {
        source: "adk",
        path: "hello.md",
        body: "HTTP note under ReadOnlyPaths",
      },
    })
    expect(createRes.statusCode).toBe(201)
    const created = createRes.json()
    expect(created.note?.id).toBeTruthy()
    expect(fs.existsSync(path.join(httpNotesDir, `${created.note.id}.json`))).toBe(true)

    const listRes = await app.inject({
      method: "GET",
      url: "/api/portal/notes?source=adk&path=hello.md",
      headers: TRUSTED_HEADERS,
    })
    expect(listRes.statusCode).toBe(200)
    const listed = listRes.json()
    expect(listed.notes?.some((n: any) => n.id === created.note.id)).toBe(true)
  })

  it("PATCH /api/portal/notes/:id allows X-AX-Agent-Token for reply-only updates and blocks status/body/quote edits", async () => {
    const httpNotesDir = path.join(stateNotesDir, "agent-reply-notes")
    process.env[ENV_KEY] = httpNotesDir
    const rawAgentToken = "test-agent-token-for-note-reply"
    const tokenHash = crypto.createHash("sha256").update(rawAgentToken).digest("hex")
    const tokensFile = path.join(stateNotesDir, "agent-tokens.json")
    fs.writeFileSync(tokensFile, JSON.stringify({ [tokenHash]: "alpha" }), "utf-8")
    const prevTokensFile = process.env.NAIA_MESSENGER_AGENT_TOKENS_FILE
    process.env.NAIA_MESSENGER_AGENT_TOKENS_FILE = tokensFile

    try {
      const createRes = await app.inject({
        method: "POST",
        url: "/api/portal/notes",
        headers: {
          ...TRUSTED_HEADERS,
          "content-type": "application/json",
        },
        payload: {
          source: "adk",
          path: "hello.md",
          body: "Please update section 1",
          awaiting: "agent",
        },
      })
      expect(createRes.statusCode).toBe(201)
      const noteId = createRes.json().note.id as string

      // 1. Invalid agent token -> 401
      const badTokenRes = await app.inject({
        method: "PATCH",
        url: `/api/portal/notes/${noteId}`,
        headers: {
          host: "localhost:3149",
          "x-ax-agent-token": "wrong-token",
          "content-type": "application/json",
        },
        payload: { reply: "nope" },
      })
      expect(badTokenRes.statusCode).toBe(401)

      // 2. Agent attempting status=resolved -> 403
      const resolveRes = await app.inject({
        method: "PATCH",
        url: `/api/portal/notes/${noteId}`,
        headers: {
          host: "localhost:3149",
          "x-ax-agent-token": rawAgentToken,
          "content-type": "application/json",
        },
        payload: { reply: "done", status: "resolved" },
      })
      expect(resolveRes.statusCode).toBe(403)

      // 3. Agent attempting body edit -> 403
      const bodyEditRes = await app.inject({
        method: "PATCH",
        url: `/api/portal/notes/${noteId}`,
        headers: {
          host: "localhost:3149",
          "x-ax-agent-token": rawAgentToken,
          "content-type": "application/json",
        },
        payload: { body: "tampered", reply: "done" },
      })
      expect(bodyEditRes.statusCode).toBe(403)

      // 4. Valid agent reply-only patch -> 200, awaiting flips to human, status stays open
      const okRes = await app.inject({
        method: "PATCH",
        url: `/api/portal/notes/${noteId}`,
        headers: {
          host: "localhost:3149",
          "x-ax-agent-token": rawAgentToken,
          "content-type": "application/json",
        },
        payload: { reply: "문서 1절 수정 반영 완료했습니다." },
      })
      expect(okRes.statusCode).toBe(200)
      const updated = okRes.json().note
      expect(updated.reply).toBe("문서 1절 수정 반영 완료했습니다.")
      expect(updated.status).toBe("open")
      expect(updated.awaiting).toBe("human")
    } finally {
      if (prevTokensFile === undefined) delete process.env.NAIA_MESSENGER_AGENT_TOKENS_FILE
      else process.env.NAIA_MESSENGER_AGENT_TOKENS_FILE = prevTokensFile
    }
  })
})
