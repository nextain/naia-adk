import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import {
  backupSqliteEncrypted,
  decryptBackupFile,
  restoreAndVerifyBackup,
  pruneBackups,
} from './lib/sqlite-backup.mjs'

const CLI_PATH = path.resolve(import.meta.dirname, 'adk-sqlite-backup.mjs')

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function createActiveWalDb(dbPath) {
  const db = new DatabaseSync(dbPath)
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA wal_autocheckpoint = 0;
    CREATE TABLE messages (
      id TEXT PRIMARY KEY,
      body TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
  `)
  const insert = db.prepare('INSERT INTO messages(id, body, created_at) VALUES (?, ?, ?)')
  for (let i = 1; i <= 25; i++) {
    insert.run(`msg-${i}`, `wal-payload-secret-record-${i}`, 1700000000 + i)
  }
  // Keep connection open so WAL stays active and uncheckpointed
  return db
}

test('WAL-active SQLite backup -> AES-256-GCM encryption -> decryptBackupFile -> integrity & record parity', () => {
  const dir = makeTempDir('adk-wal-bk-')
  const dbPath = path.join(dir, 'messenger.db')
  const outDir = path.join(dir, 'backups')
  const key = crypto.randomBytes(32)
  const writerDb = createActiveWalDb(dbPath)

  try {
    // Confirm WAL file is actively populated before backup
    const walPath = `${dbPath}-wal`
    assert.equal(fs.existsSync(walPath), true, 'WAL file must exist')
    assert.ok(fs.statSync(walPath).size > 0, 'WAL file must contain uncheckpointed frames')

    const result = backupSqliteEncrypted({ dbPath, outDir, key })
    assert.ok(result.backupPath.endsWith('.enc'), 'backup file must be encrypted .enc, never plaintext .tar.gz')
    assert.equal(fs.existsSync(result.backupPath), true)
    assert.equal(result.alg, 'aes-256-gcm')

    // Ciphertext on disk must NOT contain plaintext SQLite magic or message payloads
    const rawEnc = fs.readFileSync(result.backupPath)
    assert.equal(rawEnc.includes(Buffer.from('SQLite format 3')), false, 'backup must not contain plaintext SQLite header')
    assert.equal(rawEnc.includes(Buffer.from('wal-payload-secret-record-25')), false, 'backup must not contain plaintext records')

    // Decrypt and verify integrity + exact record parity (including uncheckpointed WAL rows)
    const decrypted = decryptBackupFile(result.backupPath, { key })
    assert.equal(decrypted.metadata.alg, 'aes-256-gcm')
    assert.equal(decrypted.metadata.version, 1)
    assert.ok(decrypted.plaintext.subarray(0, 15).toString('ascii') === 'SQLite format 3')

    const restoredPath = path.join(dir, 'restored.db')
    fs.writeFileSync(restoredPath, decrypted.plaintext)
    const verifyDb = new DatabaseSync(restoredPath, { readOnly: true })
    try {
      const qc = verifyDb.prepare('PRAGMA quick_check').get()
      assert.equal(qc.quick_check, 'ok')
      const rows = verifyDb.prepare('SELECT id, body FROM messages ORDER BY created_at ASC').all()
      assert.equal(rows.length, 25)
      assert.equal(rows[0].body, 'wal-payload-secret-record-1')
      assert.equal(rows[24].body, 'wal-payload-secret-record-25')
    } finally {
      verifyDb.close()
    }

    // restoreAndVerifyBackup helper
    const verifyRes = restoreAndVerifyBackup({ backupPath: result.backupPath, key })
    assert.equal(verifyRes.ok, true)
    assert.equal(verifyRes.quickCheck, 'ok')
  } finally {
    writerDb.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('AES-256-GCM rejects tampered ciphertext, tampered authTag, tampered metadata, and wrong key', () => {
  const dir = makeTempDir('adk-wal-tamper-')
  const dbPath = path.join(dir, 'overlay.sqlite')
  const outDir = path.join(dir, 'backups')
  const key = crypto.randomBytes(32)
  const wrongKey = crypto.randomBytes(32)
  const writerDb = createActiveWalDb(dbPath)

  try {
    const { backupPath } = backupSqliteEncrypted({ dbPath, outDir, key })
    const orig = fs.readFileSync(backupPath)

    // 1. Wrong key
    assert.throws(() => decryptBackupFile(backupPath, { key: wrongKey }), /auth|decrypt|unable/i)

    // 2. Tamper ciphertext (last byte)
    const badCipher = Buffer.from(orig)
    badCipher[badCipher.length - 1] ^= 0xff
    const badCipherPath = path.join(dir, 'bad-cipher.enc')
    fs.writeFileSync(badCipherPath, badCipher)
    assert.throws(() => decryptBackupFile(badCipherPath, { key }), /auth|decrypt|unable/i)

    // 3. Tamper authTag (right after magic(8) + metaLen(4) + meta + iv(12))
    const metaLen = orig.readUInt32BE(8)
    const tagOffset = 12 + metaLen + 12
    const badTag = Buffer.from(orig)
    badTag[tagOffset] ^= 0x01
    const badTagPath = path.join(dir, 'bad-tag.enc')
    fs.writeFileSync(badTagPath, badTag)
    assert.throws(() => decryptBackupFile(badTagPath, { key }), /auth|decrypt|unable/i)

    // 4. Tamper AAD metadata header (flip a byte inside metadata JSON)
    const badMeta = Buffer.from(orig)
    const metaStr = badMeta.subarray(12, 12 + metaLen).toString('utf8')
    const idx = metaStr.indexOf('overlay.sqlite')
    assert.ok(idx >= 0)
    badMeta[12 + idx] = 'X'.charCodeAt(0)
    const badMetaPath = path.join(dir, 'bad-meta.enc')
    fs.writeFileSync(badMetaPath, badMeta)
    assert.throws(() => decryptBackupFile(badMetaPath, { key }), /auth|decrypt|unable/i)
  } finally {
    writerDb.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('CLI supports --backup, --restore-verify, --keep <N>, and key-file without leaking key', () => {
  const dir = makeTempDir('adk-wal-cli-')
  const dbPath = path.join(dir, 'messenger.db')
  const outDir = path.join(dir, 'backups')
  const keyFile = path.join(dir, 'backup.key')
  const keyHex = crypto.randomBytes(32).toString('hex')
  fs.writeFileSync(keyFile, `${keyHex}\n`, { mode: 0o600 })

  const writerDb = createActiveWalDb(dbPath)
  try {
    // Run 3 backups with --keep 2
    let lastBackupPath = ''
    for (let i = 0; i < 3; i++) {
      const stdout = execFileSync(
        process.execPath,
        [CLI_PATH, '--backup', '--db', dbPath, '--out-dir', outDir, '--keep', '2', '--key-file', keyFile],
        { encoding: 'utf8' },
      )
      assert.equal(stdout.includes(keyHex), false, 'CLI must never print secret key')
      const parsed = JSON.parse(stdout)
      assert.equal(parsed.ok, true)
      lastBackupPath = parsed.backupPath
    }

    const encFiles = fs.readdirSync(outDir).filter((f) => f.endsWith('.enc'))
    assert.equal(encFiles.length, 2, '--keep 2 must retain at most 2 backup files')

    // Run --restore-verify on the latest backup
    const verifyOut = execFileSync(
      process.execPath,
      [CLI_PATH, '--restore-verify', lastBackupPath, '--key-file', keyFile],
      { encoding: 'utf8' },
    )
    const verifyJson = JSON.parse(verifyOut)
    assert.equal(verifyJson.ok, true)
    assert.equal(verifyJson.quickCheck, 'ok')

    // Verify pruneBackups directly also respects keep
    const pruned = pruneBackups(outDir, 'messenger.db', 1)
    assert.equal(pruned.kept.length, 1)
    assert.equal(pruned.removed.length, 1)
  } finally {
    writerDb.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
