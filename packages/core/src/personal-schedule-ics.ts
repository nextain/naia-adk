import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import type { PersonalScheduleDocument, PersonalScheduleItem } from "./personal-schedule.js"
import { assertSafePersonalScheduleDir, safeUserKey } from "./personal-schedule.js"

const TOKEN_FILE = ".ics-tokens.json"
const TOKEN_LOCK = ".ics-tokens.lock"
const TOKEN_RE = /^[a-f0-9]{64}$/i

export interface PersonalScheduleIcsOptions {
  calendarName?: string
  timezone?: string
  prodId?: string
  now?: Date
}

function cleanText(value: string): string {
  return value.replace(/\0|[\x01-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "")
}

function escapeText(value: string): string {
  return cleanText(value).replace(/\\/g, "\\\\").replace(/\r\n|\r|\n/g, "\\n").replace(/;/g, "\\;").replace(/,/g, "\\,")
}

function foldLine(line: string): string {
  const chunks: string[] = []
  let current = ""
  let octets = 0
  for (const codePoint of line) {
    const size = Buffer.byteLength(codePoint, "utf8")
    if (octets + size > 75) {
      chunks.push(current)
      current = " "
      octets = 1
    }
    current += codePoint
    octets += size
  }
  chunks.push(current)
  return chunks.join("\r\n")
}

function formatDate(date: Date): string {
  return `${date.getUTCFullYear().toString().padStart(4, "0")}${String(date.getUTCMonth() + 1).padStart(2, "0")}${String(date.getUTCDate()).padStart(2, "0")}`
}

function dateFromParts(raw: string): Date | null {
  const match = raw.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/)
  if (!match) return null
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])))
  if (date.getUTCFullYear() !== Number(match[1]) || date.getUTCMonth() !== Number(match[2]) - 1 || date.getUTCDate() !== Number(match[3])) return null
  return date
}

function localDateTime(raw: string): Date | null {
  const match = raw.trim().match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?$/)
  if (!match) return null
  const [, year, month, day, hour, minute, second = "0"] = match
  const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second)))
  if (date.getUTCFullYear() !== Number(year) || date.getUTCMonth() !== Number(month) - 1 || date.getUTCDate() !== Number(day) || Number(hour) > 23 || Number(minute) > 59 || Number(second) > 59) return null
  return date
}

function formatLocalDateTime(date: Date): string {
  return `${formatDate(date)}T${String(date.getUTCHours()).padStart(2, "0")}${String(date.getUTCMinutes()).padStart(2, "0")}${String(date.getUTCSeconds()).padStart(2, "0")}`
}

function safeUid(id: string): string {
  const cleaned = cleanText(id).replace(/[^A-Za-z0-9._-]/g, "-").replace(/\.\./g, "-").replace(/^-+|-+$/g, "")
  return cleaned || crypto.createHash("sha256").update(id).digest("hex").slice(0, 16)
}

function alarmMinutes(item: PersonalScheduleItem): number | null {
  if (Number.isSafeInteger(item.beforeMinutes) && (item.beforeMinutes ?? 0) > 0) return item.beforeMinutes!
  if (item.alarm?.enabled && typeof item.alarm.beforeMinutes === "number" && Number.isSafeInteger(item.alarm.beforeMinutes) && item.alarm.beforeMinutes > 0) return item.alarm.beforeMinutes
  return null
}

export function serializePersonalScheduleIcs(doc: PersonalScheduleDocument, options: PersonalScheduleIcsOptions = {}): string {
  const timezone = options.timezone ?? "Asia/Seoul"
  const now = options.now ?? new Date()
  const stamp = `${formatDate(now)}T${String(now.getUTCHours()).padStart(2, "0")}${String(now.getUTCMinutes()).padStart(2, "0")}${String(now.getUTCSeconds()).padStart(2, "0")}Z`
  const lines = [
    "BEGIN:VCALENDAR", "VERSION:2.0", `PRODID:${cleanText(options.prodId ?? "-//Naia ADK//Personal Schedule//EN")}`,
    "CALSCALE:GREGORIAN", "METHOD:PUBLISH", `X-WR-CALNAME:${escapeText(options.calendarName ?? "Personal Schedule")}`,
    `X-WR-TIMEZONE:${cleanText(timezone)}`,
  ]
  if (timezone === "Asia/Seoul") lines.push(
    "BEGIN:VTIMEZONE", "TZID:Asia/Seoul", "X-LIC-LOCATION:Asia/Seoul",
    "BEGIN:STANDARD", "TZOFFSETFROM:+0900", "TZOFFSETTO:+0900", "TZNAME:KST",
    "DTSTART:19700101T000000", "END:STANDARD", "END:VTIMEZONE",
  )
  for (const item of doc.items) {
    const dateStart = dateFromParts(item.start)
    const dateEnd = item.end ? dateFromParts(item.end) : null
    const allDay = item.allDay === true || dateStart !== null
    lines.push("BEGIN:VEVENT", `UID:${safeUid(item.id)}@naia-adk.local`, `DTSTAMP:${stamp}`, `SUMMARY:${escapeText(item.title)}`)
    if (item.memo) lines.push(`DESCRIPTION:${escapeText(item.memo)}`)
    if (allDay && dateStart) {
      const end = new Date((dateEnd && dateEnd.getTime() >= dateStart.getTime() ? dateEnd : dateStart).getTime())
      end.setUTCDate(end.getUTCDate() + 1)
      lines.push(`DTSTART;VALUE=DATE:${formatDate(dateStart)}`, `DTEND;VALUE=DATE:${formatDate(end)}`)
    } else {
      const start = localDateTime(item.start) ?? new Date(0)
      const parsedEnd = item.end ? localDateTime(item.end) : null
      const end = parsedEnd && parsedEnd.getTime() > start.getTime() ? parsedEnd : new Date(start.getTime() + 60 * 60 * 1000)
      lines.push(`DTSTART;TZID=${cleanText(timezone)}:${formatLocalDateTime(start)}`, `DTEND;TZID=${cleanText(timezone)}:${formatLocalDateTime(end)}`)
    }
    const minutes = alarmMinutes(item)
    if (minutes !== null) lines.push("BEGIN:VALARM", "ACTION:DISPLAY", `DESCRIPTION:${escapeText(item.title)}`, `TRIGGER:-PT${minutes}M`, "END:VALARM")
    lines.push("END:VEVENT")
  }
  lines.push("END:VCALENDAR")
  return `${lines.map(foldLine).join("\r\n")}\r\n`
}

export function hashIcsToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex")
}

interface TokenEntry { user: string; tokenHash: string; createdAt: string }
interface TokenStore { schemaVersion: 1; tokens: TokenEntry[] }

function tokenPath(dir: string): string { return path.join(assertSafePersonalScheduleDir(dir, { create: true }), TOKEN_FILE) }

function readTokenStore(file: string): TokenStore {
  let stat: fs.Stats
  try { stat = fs.lstatSync(file) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { schemaVersion: 1, tokens: [] }
    throw error
  }
  if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024) throw new Error("unsafe calendar token store")
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0))
  try {
    const opened = fs.fstatSync(fd)
    if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size > 1024 * 1024 || (opened.mode & 0o777) !== 0o600) throw new Error("unsafe calendar token store")
    const raw = fs.readFileSync(fd, "utf8")
    const value: unknown = JSON.parse(raw)
    if (!value || typeof value !== "object" || (value as TokenStore).schemaVersion !== 1 || !Array.isArray((value as TokenStore).tokens)) throw new Error("invalid calendar token store")
    const tokens = (value as TokenStore).tokens
    if (!tokens.every((entry) => entry && typeof entry === "object" && typeof entry.user === "string" && typeof entry.tokenHash === "string" && /^[a-f0-9]{64}$/.test(entry.tokenHash) && typeof entry.createdAt === "string")) throw new Error("invalid calendar token store")
    return { schemaVersion: 1, tokens }
  } finally { fs.closeSync(fd) }
}

function withTokenStore<T>(dir: string, change: (store: TokenStore) => { store: TokenStore; result: T }): T {
  const file = tokenPath(dir)
  const lock = path.join(path.dirname(file), TOKEN_LOCK)
  let lockFd: number
  try { lockFd = fs.openSync(lock, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600) }
  catch { throw new Error("calendar token store is busy or unsafe") }
  try {
    fs.fchmodSync(lockFd, 0o600)
    const current = readTokenStore(file)
    const changed = change(current)
    const temp = path.join(path.dirname(file), `${TOKEN_FILE}.${process.pid}.${crypto.randomBytes(8).toString("hex")}.tmp`)
    let tempFd: number | undefined
    try {
      tempFd = fs.openSync(temp, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600)
      fs.fchmodSync(tempFd, 0o600)
      fs.writeFileSync(tempFd, `${JSON.stringify(changed.store)}\n`)
      fs.fsyncSync(tempFd)
      fs.closeSync(tempFd); tempFd = undefined
      // Recheck immediately before rename so a substituted symlink is never replaced silently.
      let currentStat: fs.Stats | null = null
      try { currentStat = fs.lstatSync(file) }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error }
      if (currentStat && (currentStat.isSymbolicLink() || !currentStat.isFile() || currentStat.nlink !== 1 || (currentStat.mode & 0o777) !== 0o600)) throw new Error("unsafe calendar token store")
      fs.renameSync(temp, file)
      return changed.result
    } finally { if (tempFd !== undefined) fs.closeSync(tempFd); try { fs.unlinkSync(temp) } catch {} }
  } finally { fs.closeSync(lockFd); try { fs.unlinkSync(lock) } catch {} }
}

export function issuePersonalScheduleIcsToken(dir: string, user: string): { token: string; createdAt: string } {
  const safeUser = safeUserKey(user)
  const token = crypto.randomBytes(32).toString("hex")
  const createdAt = new Date().toISOString()
  withTokenStore(dir, (store) => ({ store: { schemaVersion: 1, tokens: [...store.tokens.filter((entry) => entry.user !== safeUser), { user: safeUser, tokenHash: hashIcsToken(token), createdAt }] }, result: undefined }))
  return { token, createdAt }
}

export function revokePersonalScheduleIcsToken(dir: string, user: string): { revoked: boolean } {
  const safeUser = safeUserKey(user)
  return withTokenStore(dir, (store) => {
    const tokens = store.tokens.filter((entry) => entry.user !== safeUser)
    return { store: { schemaVersion: 1, tokens }, result: { revoked: tokens.length !== store.tokens.length } }
  })
}

export function resolvePersonalScheduleIcsToken(dir: string, rawToken: string): string | null {
  if (typeof rawToken !== "string" || !TOKEN_RE.test(rawToken)) return null
  try {
    const file = path.join(assertSafePersonalScheduleDir(dir, { create: false }), TOKEN_FILE)
    const store = readTokenStore(file)
    const candidate = Buffer.from(hashIcsToken(rawToken.toLowerCase()), "hex")
    let matched: string | null = null
    for (const entry of store.tokens) {
      const expected = Buffer.from(entry.tokenHash, "hex")
      const equal = crypto.timingSafeEqual(candidate, expected)
      if (equal) matched = entry.user
    }
    return matched
  } catch { return null }
}
