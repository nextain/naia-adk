import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { DatabaseSync } from 'node:sqlite'

export const BACKUP_MAGIC = Buffer.from('NAIABK01', 'ascii')
export const BACKUP_VERSION = 1
export const BACKUP_ALG = 'aes-256-gcm'
const IV_BYTES = 12
const AUTH_TAG_BYTES = 16
const KEY_BYTES = 32

function decodeKeyString(raw) {
  const trimmed = String(raw ?? '').trim()
  if (!trimmed) {
    throw new Error('Backup encryption key is empty')
  }
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return Buffer.from(trimmed, 'hex')
  }
  const b64 = Buffer.from(trimmed, 'base64')
  if (b64.length === KEY_BYTES) {
    return b64
  }
  throw new Error(`Invalid backup encryption key: expected 32 bytes (64-char hex or base64), got ${b64.length} bytes`)
}

export function resolveBackupKey({ key, keyFile, env = process.env } = {}) {
  if (Buffer.isBuffer(key)) {
    if (key.length !== KEY_BYTES) {
      throw new Error(`Invalid backup key buffer length: expected ${KEY_BYTES}, got ${key.length}`)
    }
    return key
  }
  if (typeof key === 'string' && key.trim()) {
    return decodeKeyString(key)
  }
  const resolvedKeyFile = keyFile || env?.NAIA_BACKUP_KEY_FILE
  if (resolvedKeyFile) {
    const rawBuf = fs.readFileSync(resolvedKeyFile)
    if (rawBuf.length === KEY_BYTES) {
      return rawBuf
    }
    return decodeKeyString(rawBuf.toString('utf8'))
  }
  if (env?.NAIA_BACKUP_KEY) {
    return decodeKeyString(env.NAIA_BACKUP_KEY)
  }
  throw new Error('Missing backup encryption key: set NAIA_BACKUP_KEY, NAIA_BACKUP_KEY_FILE, or pass --key-file')
}

export function createWalSafeSnapshot(dbPath, snapshotPath) {
  if (!fs.existsSync(dbPath)) {
    throw new Error(`SQLite database not found: ${dbPath}`)
  }
  const srcDb = new DatabaseSync(dbPath)
  try {
    srcDb.exec('PRAGMA busy_timeout = 5000;')
    const escaped = snapshotPath.replace(/'/g, "''")
    srcDb.exec(`VACUUM INTO '${escaped}';`)
  } finally {
    try { srcDb.close() } catch {}
  }

  try {
    fs.chmodSync(snapshotPath, 0o600)
  } catch {}

  const checkDb = new DatabaseSync(snapshotPath, { readOnly: true })
  try {
    const row = checkDb.prepare('PRAGMA quick_check;').get()
    const quickCheck = String(row?.quick_check ?? '')
    if (quickCheck !== 'ok') {
      throw new Error(`Snapshot PRAGMA quick_check failed: ${quickCheck}`)
    }
    return {
      quickCheck,
      bytes: fs.statSync(snapshotPath).size,
    }
  } finally {
    try { checkDb.close() } catch {}
  }
}

export function encryptBackupBuffer(plaintext, { key, sourceName, createdAt = new Date().toISOString() }) {
  const keyBuf = resolveBackupKey({ key })
  const plaintextSha256 = crypto.createHash('sha256').update(plaintext).digest('hex')
  const compressed = zlib.gzipSync(plaintext, { level: 6 })
  const metadata = {
    version: BACKUP_VERSION,
    alg: BACKUP_ALG,
    compression: 'gzip',
    createdAt,
    sourceName: String(sourceName || 'database.sqlite'),
    plaintextSha256,
    plaintextBytes: plaintext.length,
  }
  const metaBuf = Buffer.from(JSON.stringify(metadata), 'utf8')
  const metaLenBuf = Buffer.alloc(4)
  metaLenBuf.writeUInt32BE(metaBuf.length, 0)

  const iv = crypto.randomBytes(IV_BYTES)
  const cipher = crypto.createCipheriv(BACKUP_ALG, keyBuf, iv)
  cipher.setAAD(metaBuf)
  const ciphertext = Buffer.concat([cipher.update(compressed), cipher.final()])
  const authTag = cipher.getAuthTag()

  const payload = Buffer.concat([BACKUP_MAGIC, metaLenBuf, metaBuf, iv, authTag, ciphertext])
  return { payload, metadata }
}

export function decryptBackupFile(encryptedPath, { key, keyFile, env = process.env } = {}) {
  const keyBuf = resolveBackupKey({ key, keyFile, env })
  const buf = fs.readFileSync(encryptedPath)
  const minLen = BACKUP_MAGIC.length + 4 + IV_BYTES + AUTH_TAG_BYTES
  if (buf.length < minLen) {
    throw new Error('Invalid encrypted backup file: truncated header')
  }
  if (!buf.subarray(0, BACKUP_MAGIC.length).equals(BACKUP_MAGIC)) {
    throw new Error('Invalid encrypted backup file: magic mismatch')
  }
  const metaLen = buf.readUInt32BE(BACKUP_MAGIC.length)
  const metaStart = BACKUP_MAGIC.length + 4
  const metaEnd = metaStart + metaLen
  const ivStart = metaEnd
  const ivEnd = ivStart + IV_BYTES
  const tagStart = ivEnd
  const tagEnd = tagStart + AUTH_TAG_BYTES
  if (tagEnd > buf.length) {
    throw new Error('Invalid encrypted backup file: metadata length out of bounds')
  }

  const metaBuf = buf.subarray(metaStart, metaEnd)
  let metadata
  try {
    metadata = JSON.parse(metaBuf.toString('utf8'))
  } catch (err) {
    throw new Error(`Invalid encrypted backup metadata JSON: ${err.message}`)
  }

  if (metadata?.version !== BACKUP_VERSION) {
    throw new Error(`Unsupported backup format version: ${metadata?.version}`)
  }
  if (metadata?.alg !== BACKUP_ALG) {
    throw new Error(`Unsupported or downgraded backup algorithm: ${metadata?.alg}`)
  }

  const iv = buf.subarray(ivStart, ivEnd)
  const authTag = buf.subarray(tagStart, tagEnd)
  const ciphertext = buf.subarray(tagEnd)

  const decipher = crypto.createDecipheriv(BACKUP_ALG, keyBuf, iv)
  decipher.setAAD(metaBuf)
  decipher.setAuthTag(authTag)
  const compressed = Buffer.concat([decipher.update(ciphertext), decipher.final()])

  if (metadata.compression !== 'gzip') {
    throw new Error(`Unsupported backup compression: ${metadata.compression}`)
  }
  const plaintext = zlib.gunzipSync(compressed)
  if (plaintext.length !== metadata.plaintextBytes) {
    throw new Error(`Backup byte length mismatch: expected ${metadata.plaintextBytes}, got ${plaintext.length}`)
  }
  const actualSha = crypto.createHash('sha256').update(plaintext).digest('hex')
  if (actualSha !== metadata.plaintextSha256) {
    throw new Error('Backup SHA-256 digest mismatch')
  }

  return { plaintext, metadata }
}

export function pruneBackups(outDir, baseName, keep) {
  if (!Number.isInteger(keep) || keep < 1) {
    throw new Error(`Invalid keep count: ${keep} (must be integer >= 1)`)
  }
  if (!fs.existsSync(outDir)) {
    return { kept: [], removed: [] }
  }
  const prefix = `${baseName}-`
  const candidates = fs
    .readdirSync(outDir)
    .filter((name) => name.startsWith(prefix) && name.endsWith('.enc'))
    .map((name) => {
      const fullPath = path.join(outDir, name)
      const stat = fs.statSync(fullPath)
      return { name, fullPath, mtimeMs: stat.mtimeMs }
    })
    .sort((a, b) => {
      if (b.name !== a.name) return b.name.localeCompare(a.name)
      return b.mtimeMs - a.mtimeMs
    })

  const kept = candidates.slice(0, keep).map((c) => c.fullPath)
  const toRemove = candidates.slice(keep)
  const removed = []
  for (const item of toRemove) {
    fs.unlinkSync(item.fullPath)
    removed.push(item.fullPath)
  }
  return { kept, removed }
}

function formatStamp(date) {
  const pad = (n, w = 2) => String(n).padStart(w, '0')
  return (
    `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}` +
    `T${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}` +
    `${pad(date.getUTCMilliseconds(), 3)}Z`
  )
}

export function backupSqliteEncrypted({
  dbPath,
  outDir,
  key,
  keyFile,
  env = process.env,
  keep,
  now = () => new Date(),
}) {
  const keyBuf = resolveBackupKey({ key, keyFile, env })
  const absDb = path.resolve(dbPath)
  const absOutDir = path.resolve(outDir)
  fs.mkdirSync(absOutDir, { recursive: true, mode: 0o700 })

  const baseName = path.basename(absDb)
  const stamp = formatStamp(now())
  const nonce = crypto.randomBytes(4).toString('hex')
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'naia-sqlite-bk-'))
  const tmpSnap = path.join(tmpDir, `${baseName}.snap`)
  const finalName = `${baseName}-${stamp}-${nonce}.sqlite.enc`
  const finalPath = path.join(absOutDir, finalName)
  const tmpEnc = path.join(absOutDir, `.tmp-${finalName}`)

  try {
    const snap = createWalSafeSnapshot(absDb, tmpSnap)
    const plaintext = fs.readFileSync(tmpSnap)
    const { payload, metadata } = encryptBackupBuffer(plaintext, {
      key: keyBuf,
      sourceName: baseName,
      createdAt: now().toISOString(),
    })
    fs.writeFileSync(tmpEnc, payload, { mode: 0o600 })
    fs.renameSync(tmpEnc, finalPath)

    let pruned = null
    if (keep !== undefined && keep !== null) {
      pruned = pruneBackups(absOutDir, baseName, keep)
    }

    return {
      ok: true,
      backupPath: finalPath,
      alg: metadata.alg,
      version: metadata.version,
      quickCheck: snap.quickCheck,
      plaintextBytes: metadata.plaintextBytes,
      encryptedBytes: payload.length,
      plaintextSha256: metadata.plaintextSha256,
      pruned,
    }
  } catch (err) {
    try { fs.unlinkSync(tmpEnc) } catch {}
    throw err
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch {}
  }
}

export function restoreAndVerifyBackup({
  backupPath,
  outPath,
  key,
  keyFile,
  env = process.env,
}) {
  const { plaintext, metadata } = decryptBackupFile(backupPath, { key, keyFile, env })
  const tempDir = outPath ? null : fs.mkdtempSync(path.join(os.tmpdir(), 'naia-sqlite-verify-'))
  const targetPath = outPath ? path.resolve(outPath) : path.join(tempDir, 'restored.sqlite')

  try {
    if (outPath) {
      fs.mkdirSync(path.dirname(targetPath), { recursive: true, mode: 0o700 })
    }
    fs.writeFileSync(targetPath, plaintext, { mode: 0o600 })
    const db = new DatabaseSync(targetPath, { readOnly: true })
    try {
      const qcRow = db.prepare('PRAGMA quick_check;').get()
      const quickCheck = String(qcRow?.quick_check ?? '')
      if (quickCheck !== 'ok') {
        throw new Error(`Restored DB PRAGMA quick_check failed: ${quickCheck}`)
      }
      const tables = db
        .prepare("SELECT COUNT(*) AS c FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%';")
        .get()
      return {
        ok: true,
        quickCheck,
        tableCount: Number(tables?.c ?? 0),
        metadata,
        restoredPath: outPath ? targetPath : null,
      }
    } finally {
      try { db.close() } catch {}
    }
  } finally {
    if (tempDir) {
      try { fs.rmSync(tempDir, { recursive: true, force: true }) } catch {}
    }
  }
}
