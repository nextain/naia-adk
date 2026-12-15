import { afterEach, describe, expect, it } from "vitest"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { hashIcsToken, issuePersonalScheduleIcsToken, resolvePersonalScheduleIcsToken, revokePersonalScheduleIcsToken, serializePersonalScheduleIcs } from "../personal-schedule-ics.js"
import type { PersonalScheduleDocument } from "../personal-schedule.js"

const dirs: string[] = []
function tempDir() { const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ics-test-")); dirs.push(dir); return dir }
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }) })

describe("personal schedule iCalendar", () => {
  it("serializes dates, timezone, alarms, escaped text, UTF-8 folding, and CRLF", () => {
    const longTitle = ["comma, semicolon; slash\\", "line one", "line two", "긴 문장🙂".repeat(20)].join("\n")
    const doc: PersonalScheduleDocument = { user: "reader", updatedAt: null, warnings: [], items: [
      { id: "whole-day", title: "Day", start: "2026-12-15", end: "2026-12-16", allDay: true, memo: "memo" },
      { id: "single-day", title: "Single", start: "2026-12-20", end: "", allDay: true, memo: "" },
      { id: "timed", title: longTitle, start: "2026-12-15 09:30", end: "", allDay: false, memo: "line1\r\nline2", beforeMinutes: 15 },
    ] }
    const ics = serializePersonalScheduleIcs(doc, { now: new Date("2026-12-15T01:02:03Z") })
    expect(ics).toContain("DTSTART;VALUE=DATE:20261215\r\nDTEND;VALUE=DATE:20261217")
    expect(ics).toContain("DTSTART;VALUE=DATE:20261220\r\nDTEND;VALUE=DATE:20261221")
    expect(ics).toContain("DTSTART;TZID=Asia/Seoul:20261215T093000")
    expect(ics).toContain("DTEND;TZID=Asia/Seoul:20261215T103000")
    expect(ics).toContain("BEGIN:VTIMEZONE\r\nTZID:Asia/Seoul")
    expect(ics).toContain("ACTION:DISPLAY\r\nDESCRIPTION:")
    expect(ics).toContain("TRIGGER:-PT15M")
    expect(ics).toContain("\\,")
    expect(ics).toContain("\\;")
    expect(ics).toContain("\\\\")
    expect(ics).toContain("\\n")
    expect(ics).toContain("\r\n ")
    expect(ics.endsWith("\r\n")).toBe(true)
    for (const line of ics.split("\r\n").filter(Boolean)) expect(Buffer.byteLength(line, "utf8")).toBeLessThanOrEqual(75)
  })

  it("stores only token hashes, rotates and revokes, and rejects unsafe or malformed tokens", () => {
    const dir = tempDir()
    const first = issuePersonalScheduleIcsToken(dir, "reader")
    expect(first.token).toMatch(/^[a-f0-9]{64}$/)
    expect(resolvePersonalScheduleIcsToken(dir, first.token)).toBe("reader")
    const file = path.join(dir, ".ics-tokens.json")
    expect(fs.statSync(file).mode & 0o777).toBe(0o600)
    expect(fs.readFileSync(file, "utf8")).not.toContain(first.token)
    expect(fs.readFileSync(file, "utf8")).toContain(hashIcsToken(first.token))
    const second = issuePersonalScheduleIcsToken(dir, "reader")
    expect(resolvePersonalScheduleIcsToken(dir, first.token)).toBeNull()
    expect(resolvePersonalScheduleIcsToken(dir, second.token)).toBe("reader")
    expect(resolvePersonalScheduleIcsToken(dir, "bad")).toBeNull()
    expect(resolvePersonalScheduleIcsToken(dir, "f".repeat(64))).toBeNull()
    expect(revokePersonalScheduleIcsToken(dir, "reader")).toEqual({ revoked: true })
    expect(resolvePersonalScheduleIcsToken(dir, second.token)).toBeNull()
    expect(revokePersonalScheduleIcsToken(dir, "reader")).toEqual({ revoked: false })
    fs.unlinkSync(file)
    fs.symlinkSync(path.join(dir, "missing-target"), file)
    expect(resolvePersonalScheduleIcsToken(dir, second.token)).toBeNull()
    expect(() => issuePersonalScheduleIcsToken(dir, "reader")).toThrow()
  })
})
