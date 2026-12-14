import assert from "node:assert/strict"
import { chmod, chown, mkdtemp, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { atomicJson, withLock } from "../../packages/core/ledger-lock.mjs"

// A second group the current user belongs to, so chown(gid) works without root.
const otherGid = (process.getgroups?.() ?? []).find((g) => g !== process.getgid())
const skip = otherGid === undefined ? "no supplementary group to test gid preservation" : false

async function tmpDir() {
  return mkdtemp(path.join(tmpdir(), "ledger-mode-"))
}

test("atomicJson keeps mode and gid of an existing file", { skip }, async () => {
  const dir = await tmpDir()
  try {
    const file = path.join(dir, "role.json")
    await writeFile(file, "{}\n")
    await chmod(file, 0o660)
    await chown(file, -1, otherGid)
    await atomicJson(file, { a: 1 })
    const st = await stat(file)
    assert.equal(st.mode & 0o777, 0o660)
    assert.equal(st.gid, otherGid)
    await atomicJson(file, { a: 2 })
    assert.equal((await stat(file)).gid, otherGid)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("atomicJson keeps mode when the gid cannot be changed", async () => {
  const dir = await tmpDir()
  try {
    const file = path.join(dir, "role.json")
    await writeFile(file, "{}\n")
    await chmod(file, 0o664)
    await atomicJson(file, { a: 1 })
    assert.equal((await stat(file)).mode & 0o777, 0o664)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("atomicJson creates a new file as 0600", async () => {
  const dir = await tmpDir()
  try {
    const file = path.join(dir, "new.json")
    await atomicJson(file, { a: 1 })
    assert.equal((await stat(file)).mode & 0o777, 0o600)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("atomicJson new file follows a setgid directory group", { skip }, async () => {
  const dir = await tmpDir()
  try {
    await chown(dir, -1, otherGid)
    await chmod(dir, 0o2775)
    const file = path.join(dir, "new.json")
    await atomicJson(file, { a: 1 })
    const st = await stat(file)
    assert.equal(st.gid, otherGid)
    assert.equal(st.mode & 0o777, 0o600)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("withLock leaves mode and gid of an existing lock file alone when mode is unset", { skip }, async () => {
  const dir = await tmpDir()
  try {
    const file = path.join(dir, "role.json")
    const lock = `${file}.lock`
    await writeFile(lock, "")
    await chmod(lock, 0o660)
    await chown(lock, -1, otherGid)
    await withLock(file, async () => {})
    const st = await stat(lock)
    assert.equal(st.mode & 0o777, 0o660)
    assert.equal(st.gid, otherGid)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("withLock applies opted-in mode to a newly created lock file", async () => {
  const dir = await tmpDir()
  try {
    const file = path.join(dir, "role.json")
    await withLock(file, async () => {}, { mode: 0o660 })
    assert.equal((await stat(`${file}.lock`)).mode & 0o777, 0o660)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test("atomicJson accepts an injected environment for shared mode", async () => {
  const dir = await tmpDir()
  try {
    const file = path.join(dir, "shared.json")
    await atomicJson(file, { ok: true }, { env: { NAIA_WORK_LEDGER_FILE_MODE: "0660" } })
    assert.equal((await stat(file)).mode & 0o777, 0o660)
  } finally { await rm(dir, { recursive: true, force: true }) }
})
