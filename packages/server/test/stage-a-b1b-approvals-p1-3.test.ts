import { describe, it, expect, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { createServer } from '../src/server.js'
import {
  MessengerStore,
  sha256HexBody,
  isNegatedApprovalText,
  classifyApprovalDecision,
} from '../src/messenger-store.js'
import {
  collectDecisions,
  readAuditLog,
  resolveDecisionItem,
} from '../src/decisions-service.js'
import {
  APPROVAL_STALE_OR_INVALIDATED,
  isExactPositiveP0Reply,
  hasExplicitP0Scope,
  matchesUniqueTargetCard,
  verifyLiveP0Approval,
  p0ReceiptKey,
  p0ReceiptFileName,
  p0ReceiptRelativePath,
  isValidP0ReceiptKey,
  type P0ReadMessage,
} from '../src/p0-approval-verify.js'

process.env.NAIA_MESSENGER_ROLES = 'coder,planner,reviewer,writer,naia,designer'
process.env.NAIA_DASHBOARD_PUBLIC_URL = 'https://dashboard.example.com'

const HUMAN = { id: 'tester', kind: 'human' } as const
const AGENT = { id: 'coder', kind: 'agent' } as const

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup() })

const formBody = (code: string, title = '[TEST] approval request') =>
  [
    `1. 제목: ${title}`,
    '2. 요약: test approval flow',
    '3. 문서: https://dashboard.example.com/d/test-01',
    `4. 승인 코드: ${code}`,
  ].join('\n')

function pendingForm(store: MessengerStore, code: string) {
  const form = store.createMessage('업무-요청', { ...AGENT }, formBody(code))
  const row = store.db.prepare('SELECT status FROM approvals WHERE message_id=?').get(form.id) as any
  expect(String(row.status)).toBe('pending')
  return form
}

describe('P1-3 SQLite migration', () => {
  it('creates new columns with defaults on a fresh database', () => {
    const store = new MessengerStore(':memory:')
    try {
      const msgCols = store.db.prepare('PRAGMA table_info(messages)').all() as Array<{ name: string }>
      const names = new Set(msgCols.map((c) => c.name))
      expect(names.has('edit_version')).toBe(true)
      expect(names.has('reply_parent_body_sha256')).toBe(true)
      expect(names.has('reply_parent_edit_version')).toBe(true)
      const apCols = store.db.prepare('PRAGMA table_info(approvals)').all() as Array<{ name: string }>
      const apNames = new Set(apCols.map((c) => c.name))
      expect(apNames.has('approved_body_sha256')).toBe(true)
      expect(apNames.has('decision_method')).toBe(true)
      expect(apNames.has('decision_message_id')).toBe(true)
      const sql = String((store.db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='approvals'").get() as any)?.sql ?? '')
      expect(sql).toContain('invalidated_by_edit')
      expect(sql).toContain('invalidated_by_delete')
      // The widened CHECK accepts the new terminal states at the SQL level.
      const m = store.createMessage('업무-요청', { ...AGENT }, formBody('MIG-000001'))
      store.db.prepare("UPDATE approvals SET status='invalidated_by_edit' WHERE message_id=?").run(m.id)
      store.db.prepare("UPDATE approvals SET status='invalidated_by_delete' WHERE message_id=?").run(m.id)
      expect((store.db.prepare('SELECT status FROM approvals WHERE message_id=?').get(m.id) as any).status).toBe('invalidated_by_delete')
    } finally { store.close() }
  })

  it('migrates a legacy database: adds columns, widens CHECK, preserves rows', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'b1b-migrate-'))
    cleanups.push(async () => { fs.rmSync(dir, { recursive: true, force: true }) })
    const dbPath = path.join(dir, 'messenger.db')
    // Seed with the current engine, then downgrade the schema to pre-P1-3.
    {
      const seed = new MessengerStore(dbPath)
      try {
        seed.createMessage('업무-요청', { ...AGENT }, formBody('LEGACY-AA01'))
      } finally { seed.close() }
    }
    {
      const raw = new DatabaseSync(dbPath)
      try {
        raw.exec('ALTER TABLE messages DROP COLUMN edit_version')
        raw.exec('ALTER TABLE messages DROP COLUMN reply_parent_body_sha256')
        raw.exec('ALTER TABLE messages DROP COLUMN reply_parent_edit_version')
        raw.exec(`CREATE TABLE approvals_legacy(message_id TEXT PRIMARY KEY,plan_code TEXT NOT NULL,step_code TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),decided_by TEXT,decided_at INTEGER)`)
        raw.exec('INSERT INTO approvals_legacy(message_id,plan_code,step_code,status,decided_by,decided_at) SELECT message_id,plan_code,step_code,status,decided_by,decided_at FROM approvals')
        raw.exec('DROP TABLE approvals')
        raw.exec('ALTER TABLE approvals_legacy RENAME TO approvals')
      } finally { raw.close() }
    }
    const store = new MessengerStore(dbPath)
    try {
      const msgCols = new Set((store.db.prepare('PRAGMA table_info(messages)').all() as Array<{ name: string }>).map((c) => c.name))
      expect(msgCols.has('edit_version')).toBe(true)
      expect(msgCols.has('reply_parent_body_sha256')).toBe(true)
      expect(msgCols.has('reply_parent_edit_version')).toBe(true)
      // Historical row preserved with pristine defaults.
      const form = store.db.prepare("SELECT m.id, m.edit_version, a.status FROM messages m JOIN approvals a ON a.message_id=m.id WHERE a.plan_code='LEGACY-AA01'").get() as any
      expect(form).toBeTruthy()
      expect(Number(form.edit_version)).toBe(0)
      expect(String(form.status)).toBe('pending')
      const sql = String((store.db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='approvals'").get() as any)?.sql ?? '')
      expect(sql).toContain('invalidated_by_edit')
      // The migrated pending form still invalidates on edit end-to-end.
      const asHuman = store.message(String(form.id), { ...HUMAN })!
      store.editMessage({ ...AGENT }, String(form.id), `${formBody('LEGACY-AA01')}\nedited`)
      expect(store.message(String(form.id), { ...HUMAN })!.approval?.status).toBe('invalidated_by_edit')
      expect(asHuman.approval?.status).toBe('pending')
    } finally { store.close() }
  })
})

describe('P1-3 edit_version + reply parent binding', () => {
  it('bumps edit_version on every edit in the same UPDATE', () => {
    const store = new MessengerStore(':memory:')
    try {
      const m = store.createMessage('자유', { ...HUMAN }, 'v0')
      expect(store.message(m.id, { ...HUMAN })!.edit_version).toBe(0)
      store.editMessage({ ...HUMAN }, m.id, 'v1')
      expect(store.message(m.id, { ...HUMAN })!.edit_version).toBe(1)
      store.editMessage({ ...HUMAN }, m.id, 'v2')
      expect(store.message(m.id, { ...HUMAN })!.edit_version).toBe(2)
      // A->B->A round trip keeps a raised version (detectable).
      store.editMessage({ ...HUMAN }, m.id, 'v0')
      expect(store.message(m.id, { ...HUMAN })!.edit_version).toBe(3)
    } finally { store.close() }
  })

  it('freezes the parent sha + version on replies', () => {
    const store = new MessengerStore(':memory:')
    try {
      const parent = store.createMessage('자유', { ...AGENT }, 'parent body')
      const reply = store.createMessage('자유', { ...HUMAN }, 'child', parent.id)
      const got = store.message(reply.id, { ...HUMAN })!
      expect(got.reply_parent_body_sha256).toBe(sha256HexBody('parent body'))
      expect(got.reply_parent_edit_version).toBe(0)
      store.editMessage({ ...AGENT }, parent.id, 'parent body edited')
      const stale = store.message(reply.id, { ...HUMAN })!
      // Frozen at reply time: still the old sha/version.
      expect(stale.reply_parent_body_sha256).toBe(sha256HexBody('parent body'))
      expect(stale.reply_parent_edit_version).toBe(0)
      // Non-replies carry no fingerprint.
      expect(store.message(parent.id, { ...HUMAN })!.reply_parent_body_sha256).toBeNull()
    } finally { store.close() }
  })
})

describe('P1-3 decision provenance (approved_body_sha256/decision_method/decision_message_id)', () => {
  it('records button provenance with NULL decision message', () => {
    const store = new MessengerStore(':memory:')
    try {
      const form = pendingForm(store, 'BTN-000001')
      const body = formBody('BTN-000001')
      const { message } = store.decideApproval(form.id, { ...HUMAN }, 'approve')
      expect(message.approval?.status).toBe('approved')
      expect(message.approval?.decision_method).toBe('button')
      expect(message.approval?.decision_message_id).toBeNull()
      expect(message.approval?.approved_body_sha256).toBe(sha256HexBody(body))
    } finally { store.close() }
  })

  it('records code provenance with the code message id', () => {
    const store = new MessengerStore(':memory:')
    try {
      const form = pendingForm(store, 'CODE-000001')
      const codeMsg = store.createMessage('업무-요청', { ...HUMAN }, 'CODE-000001')
      const got = store.message(form.id, { ...HUMAN })!
      expect(got.approval?.status).toBe('approved')
      expect(got.approval?.decision_method).toBe('code')
      expect(got.approval?.decision_message_id).toBe(codeMsg.id)
      expect(got.approval?.approved_body_sha256).toBe(sha256HexBody(formBody('CODE-000001')))
    } finally { store.close() }
  })

  it('records reply_allowlist provenance for direct form replies', () => {
    const store = new MessengerStore(':memory:')
    try {
      const form = pendingForm(store, 'REPLY-000001')
      const reply = store.createMessage('업무-요청', { ...HUMAN }, '승인', form.id)
      const got = store.message(form.id, { ...HUMAN })!
      expect(got.approval?.status).toBe('approved')
      expect(got.approval?.decision_method).toBe('reply_allowlist')
      expect(got.approval?.decision_message_id).toBe(reply.id)
    } finally { store.close() }
  })

  it('records matching approval code provenance even when the code reply targets the form', () => {
    const store = new MessengerStore(':memory:')
    try {
      const form = pendingForm(store, 'CODE-000001')
      const codeReply = store.createMessage('업무-요청', { ...HUMAN }, 'CODE-000001', form.id)
      const got = store.message(form.id, { ...HUMAN })!
      expect(got.approval?.status).toBe('approved')
      expect(got.approval?.decision_method).toBe('code')
      expect(got.approval?.decision_message_id).toBe(codeReply.id)
    } finally { store.close() }
  })

  it('does not approve a direct reply containing casual approval prose', () => {
    const store = new MessengerStore(':memory:')
    try {
      const form = pendingForm(store, 'PROSE-000001')
      store.createMessage('업무-요청', { ...HUMAN }, '승인 요청 확인해 볼게요', form.id)
      expect(store.message(form.id, { ...HUMAN })!.approval?.status).toBe('pending')
    } finally { store.close() }
  })
})

describe('P1-3 edit/delete invalidation (both ends)', () => {
  it('invalidates a pending form when the form itself is edited', () => {
    const store = new MessengerStore(':memory:')
    try {
      const form = pendingForm(store, 'EDIT-000001')
      store.editMessage({ ...AGENT }, form.id, `${formBody('EDIT-000001')}\n5. 추가: 오타 수정`)
      const got = store.message(form.id, { ...HUMAN })!
      expect(got.edit_version).toBe(1)
      expect(got.approval?.status).toBe('invalidated_by_edit')
      expect(() => store.decideApproval(form.id, { ...HUMAN }, 'approve')).toThrowError(
        expect.objectContaining({ statusCode: 409 }),
      )
    } finally { store.close() }
  })

  it('invalidates an approved form when the form is edited afterwards', () => {
    const store = new MessengerStore(':memory:')
    try {
      const form = pendingForm(store, 'EDIT-000002')
      store.decideApproval(form.id, { ...HUMAN }, 'approve')
      expect(store.message(form.id, { ...HUMAN })!.approval?.status).toBe('approved')
      store.editMessage({ ...AGENT }, form.id, `${formBody('EDIT-000002')}\n5. 추가: 조건 변경`)
      expect(store.message(form.id, { ...HUMAN })!.approval?.status).toBe('invalidated_by_edit')
    } finally { store.close() }
  })

  it('invalidates an approval when its decision reply is edited or deleted', () => {
    const store = new MessengerStore(':memory:')
    try {
      const form = pendingForm(store, 'EDIT-000003')
      const reply = store.createMessage('업무-요청', { ...HUMAN }, '승인', form.id)
      expect(store.message(form.id, { ...HUMAN })!.approval?.status).toBe('approved')
      store.editMessage({ ...HUMAN }, reply.id, '승인 (오타 수정)')
      expect(store.message(form.id, { ...HUMAN })!.approval?.status).toBe('invalidated_by_edit')
    } finally { store.close() }
    {
      const store = new MessengerStore(':memory:')
      try {
        const form = pendingForm(store, 'DEL-000001')
        const codeMsg = store.createMessage('업무-요청', { ...HUMAN }, 'DEL-000001')
        expect(store.message(form.id, { ...HUMAN })!.approval?.decision_message_id).toBe(codeMsg.id)
        store.deleteMessage({ ...HUMAN }, codeMsg.id)
        expect(store.message(form.id, { ...HUMAN })!.approval?.status).toBe('invalidated_by_delete')
      } finally { store.close() }
    }
  })

  it('invalidates pending and approved forms on delete (rejected stays terminal)', () => {
    const store = new MessengerStore(':memory:')
    try {
      const pending = pendingForm(store, 'DEL-000002')
      store.deleteMessage({ ...AGENT }, pending.id)
      expect(store.message(pending.id, { ...HUMAN })!.approval?.status).toBe('invalidated_by_delete')
      const form = pendingForm(store, 'DEL-000003')
      store.decideApproval(form.id, { ...HUMAN }, 'approve')
      store.deleteMessage({ ...AGENT }, form.id)
      expect(store.message(form.id, { ...HUMAN })!.approval?.status).toBe('invalidated_by_delete')
      // Already-rejected forms are terminal: delete does not rewrite the verdict.
      const rej = pendingForm(store, 'DEL-000004')
      store.decideApproval(rej.id, { ...HUMAN }, 'reject')
      store.deleteMessage({ ...AGENT }, rej.id)
      expect(store.message(rej.id, { ...HUMAN })!.approval?.status).toBe('rejected')
    } finally { store.close() }
  })

  it('refuses live text decisions on edited forms (fresh form required)', () => {
    const store = new MessengerStore(':memory:')
    try {
      const form = pendingForm(store, 'EDIT-000004')
      store.editMessage({ ...AGENT }, form.id, `${formBody('EDIT-000004')}\n5. 추가: 수정됨`)
      const before = store.db.prepare('SELECT status, decided_by FROM approvals WHERE message_id=?').get(form.id) as any
      // Editing the form already moved it out of pending; a later code reply
      // for the same code must not decide anyone.
      expect(String(before.status)).toBe('invalidated_by_edit')
      store.createMessage('업무-요청', { ...HUMAN }, 'EDIT-000004')
      const after = store.db.prepare('SELECT status, decided_by FROM approvals WHERE message_id=?').get(form.id) as any
      expect(String(after.status)).toBe('invalidated_by_edit')
      expect(after.decided_by).toBeNull()
      // Direct replies to an edited form do not approve either.
      const form2 = pendingForm(store, 'EDIT-000005')
      store.editMessage({ ...AGENT }, form2.id, `${formBody('EDIT-000005')}\n5. 추가: 수정됨`)
      store.createMessage('업무-요청', { ...HUMAN }, '승인', form2.id)
      expect(store.message(form2.id, { ...HUMAN })!.approval?.status).toBe('invalidated_by_edit')
    } finally { store.close() }
  })
})

describe('P1-3 backfill refuses edited history (zero backfill)', () => {
  it('does not backfill approvals for edited forms or edited decision replies', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'b1b-backfill-'))
    cleanups.push(async () => { fs.rmSync(dir, { recursive: true, force: true }) })
    const dbPath = path.join(dir, 'messenger.db')
    {
      // Build history with raw SQL so no live-write path interferes.
      const raw = new DatabaseSync(dbPath)
      try {
        raw.exec(`CREATE TABLE channels(id TEXT PRIMARY KEY,name TEXT NOT NULL,kind TEXT NOT NULL,visibility TEXT NOT NULL DEFAULT 'public',owner_agent_id TEXT,created_at INTEGER NOT NULL,deleted_at INTEGER DEFAULT NULL,deleted_by TEXT DEFAULT NULL);
          CREATE TABLE messages(id TEXT PRIMARY KEY,channel_id TEXT NOT NULL,author_id TEXT NOT NULL,author_kind TEXT NOT NULL,body TEXT NOT NULL,reply_to_id TEXT,thread_root_id TEXT,created_at INTEGER NOT NULL,edited_at INTEGER,deleted_at INTEGER,deleted_by TEXT DEFAULT NULL,edit_version INTEGER NOT NULL DEFAULT 0,reply_parent_body_sha256 TEXT DEFAULT NULL,reply_parent_edit_version INTEGER DEFAULT NULL);
          CREATE TABLE approvals(message_id TEXT PRIMARY KEY,plan_code TEXT NOT NULL,step_code TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected','invalidated_by_edit','invalidated_by_delete')),decided_by TEXT,decided_at INTEGER,approved_body_sha256 TEXT DEFAULT NULL,decision_method TEXT DEFAULT NULL,decision_message_id TEXT DEFAULT NULL);
          CREATE TABLE channel_members(channel_id TEXT NOT NULL,member_id TEXT NOT NULL,member_kind TEXT NOT NULL,role TEXT NOT NULL DEFAULT 'member',added_at INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(channel_id,member_id,member_kind));
          CREATE TABLE reactions(message_id TEXT NOT NULL,author_id TEXT NOT NULL,author_kind TEXT NOT NULL,emoji TEXT NOT NULL,PRIMARY KEY(message_id,author_id,author_kind,emoji));
          CREATE TABLE read_cursors(channel_id TEXT NOT NULL,reader_id TEXT NOT NULL,reader_kind TEXT NOT NULL,last_message_id TEXT NOT NULL,updated_at INTEGER NOT NULL,PRIMARY KEY(channel_id,reader_id,reader_kind));
          CREATE TABLE thread_read_cursors(thread_root_id TEXT NOT NULL,reader_id TEXT NOT NULL,reader_kind TEXT NOT NULL,last_message_id TEXT NOT NULL,updated_at INTEGER NOT NULL,PRIMARY KEY(thread_root_id,reader_id,reader_kind));
          CREATE TABLE attachments(id TEXT PRIMARY KEY,message_id TEXT,name TEXT NOT NULL,mime TEXT NOT NULL,size INTEGER NOT NULL,sha256 TEXT NOT NULL,path TEXT NOT NULL);
          CREATE TABLE watch_state(message_id TEXT NOT NULL,target_id TEXT NOT NULL,stage TEXT NOT NULL DEFAULT 'none',updated_at INTEGER NOT NULL,PRIMARY KEY(message_id,target_id));
          CREATE TABLE human_names(id TEXT PRIMARY KEY,name TEXT NOT NULL,updated_at INTEGER NOT NULL);
          CREATE TABLE messenger_events(id INTEGER PRIMARY KEY AUTOINCREMENT,type TEXT NOT NULL,data TEXT NOT NULL,created_at INTEGER NOT NULL);
          CREATE TABLE message_mentions(message_id TEXT NOT NULL,channel_id TEXT NOT NULL,mentioned_id TEXT NOT NULL,PRIMARY KEY(message_id,mentioned_id));
          CREATE TABLE channel_pins(channel_id TEXT NOT NULL,message_id TEXT NOT NULL,pinned_by TEXT NOT NULL,pinned_at TEXT NOT NULL,PRIMARY KEY(channel_id,message_id));
          CREATE TABLE push_subscriptions(id TEXT PRIMARY KEY,actor TEXT NOT NULL,endpoint TEXT NOT NULL,p256dh TEXT NOT NULL,auth TEXT NOT NULL,device_label TEXT,created_at TEXT NOT NULL,UNIQUE(actor,endpoint));
          CREATE TABLE messenger_avatars(actor_id TEXT NOT NULL,actor_kind TEXT NOT NULL,image_path TEXT,mime TEXT,emoji TEXT,updated_at INTEGER NOT NULL,PRIMARY KEY(actor_id,actor_kind));
          CREATE TABLE messenger_groups(id TEXT PRIMARY KEY,handle TEXT NOT NULL,name TEXT NOT NULL,created_by TEXT NOT NULL,created_at INTEGER NOT NULL,has_docs_box INTEGER NOT NULL DEFAULT 0,visibility TEXT NOT NULL DEFAULT 'open',master_agent_id TEXT DEFAULT NULL,team_slug TEXT DEFAULT NULL);
          CREATE TABLE messenger_group_members(group_id TEXT NOT NULL,member_id TEXT NOT NULL,member_kind TEXT NOT NULL,PRIMARY KEY(group_id,member_kind,member_id));`)
        raw.exec(`CREATE TABLE messenger_external_roles(role_id TEXT PRIMARY KEY,label TEXT NOT NULL,aliases_json TEXT NOT NULL DEFAULT '[]',preset TEXT NOT NULL DEFAULT 'custom',allowed_channels_json TEXT NOT NULL DEFAULT '[]',min_created_at INTEGER NOT NULL,rate_limit_per_min INTEGER NOT NULL DEFAULT 60,transport TEXT NOT NULL DEFAULT 'https',token_hash TEXT NOT NULL,approved_by TEXT NOT NULL,approved_at INTEGER NOT NULL,last_claim_ip TEXT,revoked_at INTEGER DEFAULT NULL,revoked_by TEXT DEFAULT NULL)`)
        raw.exec(`CREATE TABLE messenger_ext_invites(id TEXT PRIMARY KEY,invite_secret_hash TEXT NOT NULL UNIQUE,claim_secret_hash TEXT DEFAULT NULL,status TEXT NOT NULL DEFAULT 'open',preset TEXT NOT NULL,role_id TEXT NOT NULL,label TEXT NOT NULL,aliases_json TEXT NOT NULL DEFAULT '[]',allowed_channels_json TEXT NOT NULL,rate_limit_per_min INTEGER NOT NULL DEFAULT 60,transport TEXT NOT NULL,created_by TEXT NOT NULL,created_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,claimed_at INTEGER DEFAULT NULL,claimed_name TEXT DEFAULT NULL,claim_client_version TEXT DEFAULT NULL,claim_ip TEXT DEFAULT NULL,claim_user_agent TEXT DEFAULT NULL,claim_referer TEXT DEFAULT NULL,approved_by TEXT DEFAULT NULL,approved_at INTEGER DEFAULT NULL,rejected_by TEXT DEFAULT NULL,rejected_at INTEGER DEFAULT NULL,reject_reason TEXT DEFAULT NULL,token_expires_at INTEGER DEFAULT NULL,redeemed_at INTEGER DEFAULT NULL)`)
        const t = Date.now()
        const editedForm = formBody('HIST-EDITED')
        const cleanForm = formBody('HIST-CLEAN')
        raw.prepare('INSERT INTO channels(id,name,kind,visibility,created_at) VALUES (?,?,?,?,?)').run('업무-요청', '업무-요청', 'channel', 'public', t)
        const put = raw.prepare('INSERT INTO messages(id,channel_id,author_id,author_kind,body,reply_to_id,thread_root_id,created_at,edited_at,edit_version,deleted_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
        // Edited historical form + pristine approval reply.
        put.run('m-edited-form', '업무-요청', 'coder', 'agent', editedForm, null, null, t, t + 1, 1, null)
        put.run('m-edited-reply', '업무-요청', 'tester', 'human', 'HIST-EDITED', null, null, t + 2, null, 0, null)
        // Pristine form + edited historical decision reply.
        put.run('m-clean-form', '업무-요청', 'coder', 'agent', cleanForm, null, null, t + 3, null, 0, null)
        put.run('m-clean-reply', '업무-요청', 'tester', 'human', 'HIST-CLEAN', null, null, t + 4, t + 5, 1, null)
        // Pristine form + pristine reply (backfills approved).
        put.run('m-ok-form', '업무-요청', 'coder', 'agent', formBody('HIST-OK'), null, null, t + 6, null, 0, null)
        put.run('m-ok-reply', '업무-요청', 'tester', 'human', '승인 HIST-OK', null, null, t + 7, null, 0, null)
      } finally { raw.close() }
    }
    const store = new MessengerStore(dbPath)
    try {
      const rows = store.db.prepare('SELECT message_id, status, approved_body_sha256, decision_method, decision_message_id FROM approvals ORDER BY message_id').all() as any[]
      const byId = new Map(rows.map((r) => [String(r.message_id), r]))
      // Edited form: no approval row at all.
      expect(byId.has('m-edited-form')).toBe(false)
      // Edited decision reply: form stays pending, never approved from history.
      expect(String(byId.get('m-clean-form')?.status)).toBe('pending')
      // Pristine pair backfills approved with provenance.
      const ok = byId.get('m-ok-form')
      expect(String(ok?.status)).toBe('approved')
      expect(String(ok?.approved_body_sha256)).toBe(sha256HexBody(formBody('HIST-OK')))
      expect(String(ok?.decision_method)).toBe('code')
      expect(String(ok?.decision_message_id)).toBe('m-ok-reply')
    } finally { store.close() }
  })
})

describe('P1-3 negation guard on reply-based decisions', () => {
  it.each([
    '승인 안 함',
    '승인 안함',
    '승인하지 않습니다',
    '승인은 못 함',
    '승인 보류',
    'not approved',
    'do not approve',
    "don't approve",
    'approval not granted',
  ])('blocks %p from deciding (live write)', (text) => {
    const store = new MessengerStore(':memory:')
    try {
      pendingForm(store, 'NEG-SHARED')
      store.createMessage('업무-요청', { ...HUMAN }, `NEG-SHARED ${text}`)
      const forms = store.db.prepare("SELECT message_id, status FROM approvals WHERE plan_code='NEG-SHARED'").all() as any[]
      expect(forms).toHaveLength(1)
      expect(String(forms[0].status)).toBe('pending')
    } finally { store.close() }
  })

  it('still approves exact positives and rejects explicit rejects', () => {
    expect(classifyApprovalDecision('승인', false)).toBe('approve')
    expect(classifyApprovalDecision('MAIL-9 approved', true)).toBe('approve')
    expect(classifyApprovalDecision('반려합니다', true)).toBe('reject')
    expect(isNegatedApprovalText('승인 안 함')).toBe(true)
    expect(isNegatedApprovalText('승인합니다')).toBe(false)
    expect(isNegatedApprovalText('not approved')).toBe(true)
    expect(isNegatedApprovalText('approved')).toBe(false)
  })
})

describe('P1-3 isExactPositiveP0Reply + hasExplicitP0Scope', () => {
  it.each(['승인', '승인합니다', '승인함', '진행', '진행해', '진행하세요', 'ok', 'OK', 'okay', 'lgtm', 'LGTM', 'approved', 'Approve', 'yes', 'YES', '승인!', 'approved.', '  yes  ', '승인 https://example.test/d/1'])(
    'accepts %p', (text) => { expect(isExactPositiveP0Reply(text)).toBe(true) },
  )
  it.each([
    '승인 안 함',
    '승인 보류',
    'not approved',
    '승인?',
    '승인합니다. 추가 조건이 있습니다',
    'yes, but later',
    '> 승인',
    '',
  ])('rejects %p', (text) => { expect(isExactPositiveP0Reply(text)).toBe(false) },
  )
  it('requires an explicit P0 scope marker', () => {
    expect(hasExplicitP0Scope('P0 분할 승인 요청')).toBe(true)
    expect(hasExplicitP0Scope('scope: p0')).toBe(true)
    expect(hasExplicitP0Scope('일반 승인 요청입니다')).toBe(false)
    expect(hasExplicitP0Scope('')).toBe(false)
  })
})

describe('P1-3 matchesUniqueTargetCard (all 3 conditions AND)', () => {
  const ledgers = [
    { role: 'coder', id: 'CARD-001', origin_msg_id: 'coder/CARD-001' },
    { role: 'planner', id: 'CARD-001', origin_msg_id: 'planner/CARD-001' },
  ]
  const target = { role: 'coder', id: 'CARD-001' }
  const p0 = (rest: string) => `P0 분할 승인 요청입니다.\n${rest}`

  it('passes a single matching pair', () => {
    expect(matchesUniqueTargetCard(p0('role: coder\ncard_id: CARD-001'), 'coder', target, ledgers)).toBe(true)
  })
  it('passes a uniquely resolving origin_msg_id', () => {
    expect(matchesUniqueTargetCard(p0('origin_msg_id: coder/CARD-001'), 'coder', target, ledgers)).toBe(true)
  })
  it('fails without an explicit P0 scope on every branch', () => {
    expect(matchesUniqueTargetCard('role: coder\ncard_id: CARD-001', 'coder', target, ledgers)).toBe(false)
  })
  it('fails a role-less bare card_id', () => {
    expect(matchesUniqueTargetCard(p0('card_id: CARD-001'), 'coder', target, ledgers)).toBe(false)
  })
  it('fails when no identifier is listed', () => {
    expect(matchesUniqueTargetCard(p0('아무 식별자도 없습니다'), 'coder', target, ledgers)).toBe(false)
  })
  it('fails a pair naming the other card', () => {
    expect(matchesUniqueTargetCard(p0('role: planner\ncard_id: CARD-001'), 'coder', target, ledgers)).toBe(false)
  })
  it('fails conflicting origin ids on BOTH cards', () => {
    const body = p0('origin_msg_id: coder/CARD-001\norigin_msg_id: planner/CARD-001')
    expect(matchesUniqueTargetCard(body, 'coder', target, ledgers)).toBe(false)
    expect(matchesUniqueTargetCard(body, 'planner', { role: 'planner', id: 'CARD-001' }, ledgers)).toBe(false)
  })
  it('fails an origin id that resolves ambiguously', () => {
    const dup = [
      ...ledgers,
      { role: 'coder', id: 'CARD-009', origin_msg_id: 'coder/CARD-001' },
    ]
    expect(matchesUniqueTargetCard(p0('origin_msg_id: coder/CARD-001'), 'coder', target, dup)).toBe(false)
  })
})

describe('P1-3 verifyLiveP0Approval against a live MessengerStore', () => {
  function p0Setup() {
    const store = new MessengerStore(':memory:')
    const targetBody = [
      'P0 분할 승인 요청입니다.',
      'role: coder',
      'card_id: CARD-001',
      '1. 제목: [P0] 분할 작업',
      '2. 요약: P0 범위 분할',
      '3. 문서: https://dashboard.example.com/d/p0-01',
      '4. 승인 코드: P0-000001',
    ].join('\n')
    const form = store.createMessage('업무-요청', { ...AGENT }, targetBody)
    const ledgers = [{ role: 'coder', id: 'CARD-001', origin_msg_id: 'coder/CARD-001' }]
    const read: P0ReadMessage = (id) => {
      const m = store.message(id, { ...HUMAN })
      if (!m) return null
      return {
        id: m.id,
        body: m.body,
        author_id: m.author_id,
        author_kind: m.author_kind,
        edited_at: m.edited_at,
        edit_version: m.edit_version,
        deleted_at: m.deleted_at ?? null,
        reply_to_id: m.reply_to_id,
        reply_parent_body_sha256: m.reply_parent_body_sha256,
        reply_parent_edit_version: m.reply_parent_edit_version,
        approval: m.approval
          ? {
              status: m.approval.status,
              plan_code: m.approval.plan_code,
              step_code: m.approval.step_code,
              approved_body_sha256: m.approval.approved_body_sha256,
              decision_method: m.approval.decision_method,
              decision_message_id: m.approval.decision_message_id,
              decided_by: m.approval.decided_by,
            }
          : null,
      }
    }
    return { store, form, targetBody, ledgers, read }
  }

  it('path A: button approval verifies without a decision message', () => {
    const { store, form, ledgers, read } = p0Setup()
    try {
      store.decideApproval(form.id, { ...HUMAN }, 'approve')
      // decided_by must be an approver: re-point the test actor via env below.
      const res = verifyLiveP0Approval(read, { formMessageId: form.id }, 'coder', { role: 'coder', id: 'CARD-001' }, ledgers, {
        env: { NAIA_APPROVER_IDS: 'tester' },
      })
      expect(res).toEqual({ ok: true, path: 'A' })
    } finally { store.close() }
  })

  it('path A: code/reply decisions require a live decision message', () => {
    const { store, form, ledgers, read } = p0Setup()
    try {
      const reply = store.createMessage('업무-요청', { ...HUMAN }, '승인', form.id)
      void reply
      const env = { NAIA_APPROVER_IDS: 'tester' }
      expect(verifyLiveP0Approval(read, { formMessageId: form.id }, 'coder', { role: 'coder', id: 'CARD-001' }, ledgers, { env }).path).toBe('A')
      // Editing the decision reply invalidates path A.
      const msg = store.message(form.id, { ...HUMAN })!
      store.editMessage({ ...HUMAN }, String(msg.approval!.decision_message_id), 'P0-000001 (수정)')
      expect(() => verifyLiveP0Approval(read, { formMessageId: form.id }, 'coder', { role: 'coder', id: 'CARD-001' }, ledgers, { env })).toThrowError(
        expect.objectContaining({ statusCode: 409 }),
      )
      try {
        verifyLiveP0Approval(read, { formMessageId: form.id }, 'coder', { role: 'coder', id: 'CARD-001' }, ledgers, { env })
        throw new Error('verifyLiveP0Approval should have thrown 409')
      } catch (err: any) {
        expect(String(err?.message)).toBe(APPROVAL_STALE_OR_INVALIDATED)
      }
    } finally { store.close() }
  })

  it('path A: rejects ambiguous prose recorded by the legacy reply allowlist classifier', () => {
    const env = { NAIA_APPROVER_IDS: 'tester' }
    for (const prose of ['아직 승인 못했습니다', '승인 전 확인 필요', '승인할지 고민 중']) {
      const { store, form, ledgers, read } = p0Setup()
      try {
        const decision = store.createMessage('업무-요청', { ...HUMAN }, prose, form.id)
        expect(store.message(form.id, { ...HUMAN })!.approval).toMatchObject({ status: 'pending' })
        expect(store.message(form.id, { ...HUMAN })!.approval?.decision_message_id).toBeNull()
        expect(() => verifyLiveP0Approval(
          read, { formMessageId: form.id }, 'coder', { role: 'coder', id: 'CARD-001' }, ledgers, { env },
        )).toThrowError(expect.objectContaining({ statusCode: 409, message: APPROVAL_STALE_OR_INVALIDATED }))
      } finally { store.close() }
    }
  })

  it('path A rejects form edits, deletes, body drift, wrong approver, and scope gaps', () => {
    const env = { NAIA_APPROVER_IDS: 'tester' }
    // Edited form.
    {
      const { store, form, ledgers, read } = p0Setup()
      try {
        store.decideApproval(form.id, { ...HUMAN }, 'approve')
        store.editMessage({ ...AGENT }, form.id, `${store.message(form.id, { ...HUMAN })!.body}\n5. 추가: 변경`)
        expect(() => verifyLiveP0Approval(read, { formMessageId: form.id }, 'coder', { role: 'coder', id: 'CARD-001' }, ledgers, { env })).toThrowError(
          expect.objectContaining({ statusCode: 409 }),
        )
      } finally { store.close() }
    }
    // Deleted form.
    {
      const { store, form, ledgers, read } = p0Setup()
      try {
        store.decideApproval(form.id, { ...HUMAN }, 'approve')
        store.deleteMessage({ ...AGENT }, form.id)
        expect(() => verifyLiveP0Approval(read, { formMessageId: form.id }, 'coder', { role: 'coder', id: 'CARD-001' }, ledgers, { env })).toThrowError(
          expect.objectContaining({ statusCode: 409 }),
        )
      } finally { store.close() }
    }
    // Body drift vs the recorded hash.
    {
      const { store, form, ledgers, read } = p0Setup()
      try {
        store.decideApproval(form.id, { ...HUMAN }, 'approve')
        store.db.prepare('UPDATE approvals SET approved_body_sha256=? WHERE message_id=?').run('0'.repeat(64), form.id)
        expect(() => verifyLiveP0Approval(read, { formMessageId: form.id }, 'coder', { role: 'coder', id: 'CARD-001' }, ledgers, { env })).toThrowError(
          expect.objectContaining({ statusCode: 409 }),
        )
      } finally { store.close() }
    }
    // Non-approver decider.
    {
      const { store, form, ledgers, read } = p0Setup()
      try {
        store.decideApproval(form.id, { ...HUMAN }, 'approve')
        expect(() => verifyLiveP0Approval(
          read, { formMessageId: form.id }, 'coder', { role: 'coder', id: 'CARD-001' }, ledgers, { env: { NAIA_APPROVER_IDS: 'someone-else' } },
        )).toThrowError(expect.objectContaining({ statusCode: 409 }))
      } finally { store.close() }
    }
    // Receipt-bound close rejects a drifted body hash.
    {
      const { store, form, ledgers, read } = p0Setup()
      try {
        store.decideApproval(form.id, { ...HUMAN }, 'approve')
        const live = store.message(form.id, { ...HUMAN })!
        expect(() => verifyLiveP0Approval(read, { formMessageId: form.id }, 'coder', { role: 'coder', id: 'CARD-001' }, ledgers, {
          env,
          close: { receiptBodySha256: 'f'.repeat(64) },
        })).toThrowError(expect.objectContaining({ statusCode: 409 }))
        expect(verifyLiveP0Approval(read, { formMessageId: form.id }, 'coder', { role: 'coder', id: 'CARD-001' }, ledgers, {
          env,
          close: { receiptBodySha256: live.approval!.approved_body_sha256! },
        })).toEqual({ ok: true, path: 'A' })
      } finally { store.close() }
    }
  })

  it('path B: exact human reply verifies; parent edits (even A->B->A) fail', () => {
    const env = { NAIA_APPROVER_IDS: 'tester' }
    const ledgers = [{ role: 'coder', id: 'CARD-001', origin_msg_id: 'coder/CARD-001' }]
    const parentBody = 'P0 분할 작업 요청\nrole: coder\ncard_id: CARD-001'
    // Happy path.
    {
      const store = new MessengerStore(':memory:')
      try {
        const parent = store.createMessage('자유', { ...AGENT }, parentBody)
        const reply = store.createMessage('자유', { ...HUMAN }, '승인합니다!', parent.id)
        const read: P0ReadMessage = (id) => {
          const m = store.message(id, { ...HUMAN })
          if (!m) return null
          return {
            id: m.id, body: m.body, author_id: m.author_id, author_kind: m.author_kind,
            edited_at: m.edited_at, edit_version: m.edit_version, deleted_at: m.deleted_at ?? null, reply_to_id: m.reply_to_id,
            reply_parent_body_sha256: m.reply_parent_body_sha256, reply_parent_edit_version: m.reply_parent_edit_version,
          }
        }
        expect(verifyLiveP0Approval(read, { replyMessageId: reply.id, parentMessageId: parent.id }, 'coder', { role: 'coder', id: 'CARD-001' }, ledgers, { env }))
          .toEqual({ ok: true, path: 'B' })
      } finally { store.close() }
    }
    // Parent edited then reverted (A->B->A): fingerprint mismatch still fails.
    {
      const store = new MessengerStore(':memory:')
      try {
        const parent = store.createMessage('자유', { ...AGENT }, parentBody)
        const reply = store.createMessage('자유', { ...HUMAN }, 'ok', parent.id)
        store.editMessage({ ...AGENT }, parent.id, 'tampered body')
        store.editMessage({ ...AGENT }, parent.id, parentBody)
        const read: P0ReadMessage = (id) => {
          const m = store.message(id, { ...HUMAN })
          if (!m) return null
          return {
            id: m.id, body: m.body, author_id: m.author_id, author_kind: m.author_kind,
            edited_at: m.edited_at, edit_version: m.edit_version, deleted_at: m.deleted_at ?? null, reply_to_id: m.reply_to_id,
            reply_parent_body_sha256: m.reply_parent_body_sha256, reply_parent_edit_version: m.reply_parent_edit_version,
          }
        }
        expect(store.message(parent.id, { ...HUMAN })!.body).toBe(parentBody)
        expect(() => verifyLiveP0Approval(read, { replyMessageId: reply.id, parentMessageId: parent.id }, 'coder', { role: 'coder', id: 'CARD-001' }, ledgers, { env }))
          .toThrowError(expect.objectContaining({ statusCode: 409 }))
      } finally { store.close() }
    }
    // Edited reply, deleted parent, non-approver, and non-exact bodies fail.
    {
      const store = new MessengerStore(':memory:')
      try {
        const parent = store.createMessage('자유', { ...AGENT }, parentBody)
        const reply = store.createMessage('자유', { ...HUMAN }, '승인', parent.id)
        const read: P0ReadMessage = (id) => {
          const m = store.message(id, { ...HUMAN })
          if (!m) return null
          return {
            id: m.id, body: m.body, author_id: m.author_id, author_kind: m.author_kind,
            edited_at: m.edited_at, edit_version: m.edit_version, deleted_at: m.deleted_at ?? null, reply_to_id: m.reply_to_id,
            reply_parent_body_sha256: m.reply_parent_body_sha256, reply_parent_edit_version: m.reply_parent_edit_version,
          }
        }
        const ref = { replyMessageId: reply.id, parentMessageId: parent.id }
        store.editMessage({ ...HUMAN }, reply.id, '승인 (수정)')
        expect(() => verifyLiveP0Approval(read, ref, 'coder', { role: 'coder', id: 'CARD-001' }, ledgers, { env }))
          .toThrowError(expect.objectContaining({ statusCode: 409 }))
      } finally { store.close() }
    }
    {
      const store = new MessengerStore(':memory:')
      try {
        const parent = store.createMessage('자유', { ...AGENT }, parentBody)
        const reply = store.createMessage('자유', { ...HUMAN }, 'lgtm', parent.id)
        store.deleteMessage({ ...AGENT }, parent.id)
        const read: P0ReadMessage = (id) => {
          const m = store.message(id, { ...HUMAN })
          if (!m) return null
          return {
            id: m.id, body: m.body, author_id: m.author_id, author_kind: m.author_kind,
            edited_at: m.edited_at, edit_version: m.edit_version, deleted_at: m.deleted_at ?? null, reply_to_id: m.reply_to_id,
            reply_parent_body_sha256: m.reply_parent_body_sha256, reply_parent_edit_version: m.reply_parent_edit_version,
          }
        }
        expect(() => verifyLiveP0Approval(read, { replyMessageId: reply.id, parentMessageId: parent.id }, 'coder', { role: 'coder', id: 'CARD-001' }, ledgers, { env }))
          .toThrowError(expect.objectContaining({ statusCode: 409 }))
      } finally { store.close() }
    }
  })

  it('path B: rejects a reply to a different identical-body parent', () => {
    const env = { NAIA_APPROVER_IDS: 'tester' }
    const ledgers = [{ role: 'coder', id: 'CARD-001', origin_msg_id: 'coder/CARD-001' }]
    const parentBody = 'P0 분할 작업 요청\nrole: coder\ncard_id: CARD-001'
    const store = new MessengerStore(':memory:')
    try {
      const actualParent = store.createMessage('자유', { ...AGENT }, parentBody)
      const repliedParent = store.createMessage('자유', { ...AGENT }, parentBody)
      const reply = store.createMessage('자유', { ...HUMAN }, '승인', repliedParent.id)
      const read: P0ReadMessage = (id) => {
        const m = store.message(id, { ...HUMAN })
        if (!m) return null
        return {
          id: m.id, body: m.body, author_id: m.author_id, author_kind: m.author_kind,
          edited_at: m.edited_at, edit_version: m.edit_version, deleted_at: m.deleted_at ?? null,
          reply_to_id: m.reply_to_id, reply_parent_body_sha256: m.reply_parent_body_sha256,
          reply_parent_edit_version: m.reply_parent_edit_version,
        }
      }
      expect(actualParent.id).not.toBe(repliedParent.id)
      expect(() => verifyLiveP0Approval(
        read, { replyMessageId: reply.id, parentMessageId: actualParent.id }, 'coder',
        { role: 'coder', id: 'CARD-001' }, ledgers, { env },
      )).toThrowError(expect.objectContaining({ statusCode: 409, message: APPROVAL_STALE_OR_INVALIDATED }))
    } finally { store.close() }
  })
})

describe('P1-3 decisions-service 3-path invalidation', () => {
  function serviceRoot() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'b1b-svc-'))
    cleanups.push(async () => { fs.rmSync(root, { recursive: true, force: true }) })
    const dbPath = path.join(root, 'data-company', 'messenger', 'messenger.db')
    fs.mkdirSync(path.dirname(dbPath), { recursive: true })
    return { root, dbPath }
  }

  it('inbox: invalidated approvals leave pending and surface as invalidated history', async () => {
    const { root, dbPath } = serviceRoot()
    const store = new MessengerStore(dbPath)
    let editedId: string
    try {
      const form = store.createMessage('업무-요청', { ...AGENT }, formBody('SVC-000001'))
      editedId = form.id
      const codeForm = store.createMessage('업무-요청', { ...AGENT }, formBody('SVC-000002'))
      store.createMessage('업무-요청', { ...HUMAN }, 'SVC-000002')
      expect(store.message(codeForm.id, { ...HUMAN })!.approval?.status).toBe('approved')
      store.editMessage({ ...AGENT }, form.id, `${formBody('SVC-000001')}\n5. 추가: 변경`)
    } finally { store.close() }
    const snap = await collectDecisions(root, { dbPath })
    const pendingIds = snap.pending.map((i) => i.id)
    expect(pendingIds).not.toContain(`approval:${editedId}`)
    expect(snap.pending.find((i) => i.decisionId === 'SVC-000001')).toBeUndefined()
    const invalidated = snap.history.filter((i) => i.status === 'invalidated')
    expect(invalidated.length).toBeGreaterThanOrEqual(1)
    // The approved-then-invalidated? No: pending edit -> invalidated history.
    const edited = snap.history.find((i) => i.decisionId === 'SVC-000001')
    expect(edited?.status).toBe('invalidated')
    const decided = snap.history.find((i) => i.decisionId === 'SVC-000002')
    expect(decided?.status).toBe('approved')
  })

  it.each([
    ['edited', Date.now() + 1, null],
    ['deleted', null, Date.now() + 2],
  ] as const)('legacy approved row with a pre-migration %s marker is invalidated in inbox and resolution', async (_label, editedAt, deletedAt) => {
    const { root, dbPath } = serviceRoot()
    const raw = new DatabaseSync(dbPath)
    const at = Date.now()
    try {
      raw.exec(`CREATE TABLE channels(id TEXT PRIMARY KEY,name TEXT NOT NULL,kind TEXT NOT NULL,visibility TEXT NOT NULL DEFAULT 'public',owner_agent_id TEXT,created_at INTEGER NOT NULL,deleted_at INTEGER DEFAULT NULL,deleted_by TEXT DEFAULT NULL);
        CREATE TABLE messages(id TEXT PRIMARY KEY,channel_id TEXT NOT NULL,author_id TEXT NOT NULL,author_kind TEXT NOT NULL,body TEXT NOT NULL,reply_to_id TEXT,thread_root_id TEXT,created_at INTEGER NOT NULL,edited_at INTEGER,deleted_at INTEGER,deleted_by TEXT DEFAULT NULL,edit_version INTEGER NOT NULL DEFAULT 0,reply_parent_body_sha256 TEXT DEFAULT NULL,reply_parent_edit_version INTEGER DEFAULT NULL);
        CREATE TABLE approvals(message_id TEXT PRIMARY KEY,plan_code TEXT NOT NULL,step_code TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'pending',decided_by TEXT,decided_at INTEGER);
        CREATE TABLE channel_members(channel_id TEXT NOT NULL,member_id TEXT NOT NULL,member_kind TEXT NOT NULL,role TEXT NOT NULL DEFAULT 'member',added_at INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(channel_id,member_id,member_kind));
        CREATE TABLE attachments(id TEXT PRIMARY KEY,message_id TEXT,name TEXT NOT NULL,mime TEXT NOT NULL,size INTEGER NOT NULL,sha256 TEXT NOT NULL,path TEXT NOT NULL);` )
      raw.prepare('INSERT INTO channels(id,name,kind,visibility,created_at) VALUES (?,?,?,?,?)')
        .run('업무-요청', '업무-요청', 'channel', 'public', at)
      raw.prepare('INSERT INTO messages(id,channel_id,author_id,author_kind,body,created_at,edited_at,deleted_at) VALUES (?,?,?,?,?,?,?,?)')
        .run('legacy-approved', '업무-요청', 'coder', 'agent', formBody('LEGACY-APPROVED'), at, editedAt, deletedAt)
      raw.prepare('INSERT INTO approvals(message_id,plan_code,step_code,status,decided_by,decided_at) VALUES (?,?,?,?,?,?)')
        .run('legacy-approved', 'LEGACY-APPROVED', '', 'approved', 'tester', at)
    } finally { raw.close() }

    const snap = await collectDecisions(root, { dbPath })
    expect(snap.pending.some((item) => item.decisionId === 'LEGACY-APPROVED')).toBe(false)
    expect(snap.history.find((item) => item.decisionId === 'LEGACY-APPROVED')?.status).toBe('invalidated')
    await expect(resolveDecisionItem(root, 'channel-approval:LEGACY-APPROVED', {
      action: 'acknowledge', actor: 'tester', actorKind: 'human', dbPath,
    })).rejects.toMatchObject({ statusCode: 409, message: 'APPROVAL_INVALIDATED' })
    expect(readAuditLog(root, {}, null).filter((entry) => entry.decisionId === 'LEGACY-APPROVED')).toHaveLength(1)
  })

  it('unmigrated approval schema returns an empty snapshot without attempting missing columns', async () => {
    const { root, dbPath } = serviceRoot()
    const raw = new DatabaseSync(dbPath)
    try {
      raw.exec(`CREATE TABLE channels(id TEXT PRIMARY KEY,name TEXT NOT NULL,kind TEXT NOT NULL,visibility TEXT NOT NULL DEFAULT 'public',owner_agent_id TEXT,created_at INTEGER NOT NULL);
        CREATE TABLE messages(id TEXT PRIMARY KEY,channel_id TEXT NOT NULL,author_id TEXT NOT NULL,author_kind TEXT NOT NULL,body TEXT NOT NULL,created_at INTEGER NOT NULL,edited_at INTEGER,deleted_at INTEGER);
        CREATE TABLE approvals(message_id TEXT PRIMARY KEY,plan_code TEXT NOT NULL,step_code TEXT NOT NULL,status TEXT NOT NULL);
        CREATE TABLE attachments(id TEXT PRIMARY KEY,message_id TEXT,name TEXT NOT NULL,mime TEXT NOT NULL,size INTEGER NOT NULL,sha256 TEXT NOT NULL,path TEXT NOT NULL);` )
    } finally { raw.close() }
    const snap = await collectDecisions(root, { dbPath })
    expect(snap.pending.filter((item) => item.kind === 'approval')).toEqual([])
    expect(snap.history.filter((item) => item.kind === 'approval')).toEqual([])
  })

  it('decision endpoint: resolveDecisionItem 409s before any audit write', async () => {
    const { root, dbPath } = serviceRoot()
    const store = new MessengerStore(dbPath)
    let formId: string
    try {
      const form = store.createMessage('업무-요청', { ...AGENT }, formBody('SVC-000003'))
      formId = form.id
      store.editMessage({ ...AGENT }, form.id, `${formBody('SVC-000003')}\n5. 추가: 변경`)
    } finally { store.close() }
    await expect(resolveDecisionItem(root, `approval:${formId}`, {
      action: 'approve', actor: 'tester', actorKind: 'human', code: 'SVC-000003', dbPath,
    })).rejects.toMatchObject({ statusCode: 409 })
    const audit = readAuditLog(root, {}, null)
    expect(audit.filter((e) => e.id === `approval:${formId}`)).toHaveLength(0)
    // A pristine pending form still resolves and writes exactly one audit entry.
    const store2 = new MessengerStore(dbPath)
    let okId: string
    try {
      okId = store2.createMessage('업무-요청', { ...AGENT }, formBody('SVC-000004')).id
    } finally { store2.close() }
    const item = await resolveDecisionItem(root, `approval:${okId}`, {
      action: 'approve', actor: 'tester', actorKind: 'human', code: 'SVC-000004', dbPath,
    })
    expect(item.status).toBe('approved')
    expect(readAuditLog(root, {}, null).filter((e) => e.id === `approval:${okId}`)).toHaveLength(1)
  })

  it('audit merge: terminal invalidated state wins over a past approved audit', async () => {
    const { root, dbPath } = serviceRoot()
    const store = new MessengerStore(dbPath)
    let formId: string
    try {
      const form = store.createMessage('업무-요청', { ...AGENT }, formBody('SVC-000005'))
      formId = form.id
      store.decideApproval(form.id, { ...HUMAN }, 'approve')
    } finally { store.close() }
    // The approval is decided: the audit mirror records it.
    const decided = await resolveDecisionItem(root, `approval:${formId}`, {
      action: 'acknowledge', actor: 'tester', actorKind: 'human', dbPath,
    })
    expect(decided.status).toBe('acknowledged')
    // Now the form is edited after the fact: the DB terminal state flips.
    const store2 = new MessengerStore(dbPath)
    try {
      store2.editMessage({ ...AGENT }, formId, `${formBody('SVC-000005')}\n5. 추가: 사후 변경`)
    } finally { store2.close() }
    const snap = await collectDecisions(root, { dbPath })
    expect(snap.pending.map((i) => i.id)).not.toContain(`approval:${formId}`)
    const rows = snap.history.filter((i) => i.id === `approval:${formId}`)
    // Exactly one terminal row for the form, and it is invalidated, never approved.
    expect(rows).toHaveLength(1)
    expect(rows[0].status).toBe('invalidated')
  })

  it('channel path: edited decision replies invalidate and 409 the channel decision', async () => {
    const { root, dbPath } = serviceRoot()
    const store = new MessengerStore(dbPath)
    try {
      // Standalone code message with a preceding same-author title message.
      store.createMessage('업무-요청', { ...AGENT }, '제목: 배포 작업')
      store.createMessage('업무-요청', { ...AGENT }, 'CH-100001')
      const reply = store.createMessage('업무-요청', { ...HUMAN }, 'CH-100001 승인합니다')
      const before = await collectDecisions(root, { dbPath })
      expect(before.history.find((i) => i.decisionId === 'CH-100001')?.status).toBe('approved')
      store.editMessage({ ...HUMAN }, reply.id, 'CH-100001 승인합니다 (수정)')
    } finally { store.close() }
    const after = await collectDecisions(root, { dbPath })
    expect(after.history.find((i) => i.decisionId === 'CH-100001')?.status).toBe('invalidated')
    await expect(resolveDecisionItem(root, 'channel-approval:CH-100001', {
      action: 'approve', actor: 'tester', actorKind: 'human', code: 'CH-100001', dbPath,
    })).rejects.toMatchObject({ statusCode: 409 })
    expect(readAuditLog(root, {}, null).filter((e) => e.decisionId === 'CH-100001')).toHaveLength(0)
  })
})

describe('P1-3 HTTP decision endpoint returns 409 on invalidated approvals', () => {
  const hash = (token: string) => crypto.createHash('sha256').update(token).digest('hex')
  it('POST /approvals/:id 409s for an edited form and writes no audit', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'b1b-route-'))
    cleanups.push(async () => { fs.rmSync(root, { recursive: true, force: true }) })
    const tokensFile = path.join(root, 'tokens.json')
    fs.writeFileSync(tokensFile, JSON.stringify({ [hash('t')]: 'reviewer' }))
    const app = await createServer({ root, port: 3241, host: '127.0.0.1', messenger: { tokensFile } })
    ;(app as any).proxySecret = 'fixture-secret'
    let closed = false
    app.addHook('onClose', async () => { closed = true })
    await app.ready()
    cleanups.push(async () => { if (!closed) await app.close() })
    const headers = {
      host: 'localhost:3241',
      'x-naia-proxy-secret': 'fixture-secret',
      'x-naia-peer': '127.0.0.1',
      'x-naia-local': '1',
      'x-naia-origin-ok': '1',
      'x-naia-gate-verified': '1',
      'x-ax-account-key': 'tester',
    }
    const url = '/api/portal/messenger'
    const postForm = (code: string) => app.inject({
      method: 'POST', url: `${url}/channels/${encodeURIComponent('업무-요청')}/messages`, headers, payload: { body: formBody(code) },
    })
    const created = await postForm('HTTP-000001')
    expect(created.statusCode).toBe(200)
    const form = JSON.parse(created.body)
    expect(form.approval.status).toBe('pending')
    const edited = await app.inject({ method: 'PATCH', url: `${url}/messages/${form.id}`, headers, payload: { body: `${formBody('HTTP-000001')}\n5. 추가: 변경` } })
    expect(edited.statusCode).toBe(200)
    expect(JSON.parse(edited.body).approval.status).toBe('invalidated_by_edit')
    const decided = await app.inject({ method: 'POST', url: `${url}/approvals/${form.id}`, headers, payload: { decision: 'approve', code: 'HTTP-000001' } })
    expect(decided.statusCode).toBe(409)
    expect(readAuditLog(root, {}, null).filter((e) => e.id === `approval:${form.id}`)).toHaveLength(0)
    // A pristine form still approves over the same endpoint.
    const created2 = await postForm('HTTP-000002')
    const form2 = JSON.parse(created2.body)
    const ok = await app.inject({ method: 'POST', url: `${url}/approvals/${form2.id}`, headers, payload: { decision: 'approve', code: 'HTTP-000002' } })
    expect(ok.statusCode).toBe(200)
    expect(JSON.parse(ok.body).approval.decision_method).toBe('button')
  })
})

describe('P1-3 fixed-length receipt keys (receipts/<role>/rcpt-<sha24>.json)', () => {
  it('is deterministic, 34B file names, role/attempt-scoped', () => {
    const a = p0ReceiptKey('coder', 'CARD-001', 'attempt-1')
    expect(a).toBe(p0ReceiptKey('coder', 'CARD-001', 'attempt-1'))
    expect(a).toMatch(/^rcpt-[0-9a-f]{24}$/)
    expect(isValidP0ReceiptKey(a)).toBe(true)
    expect(`${a}.json`).toHaveLength(34)
    expect(p0ReceiptFileName('coder', 'CARD-001', 'attempt-1')).toBe(`${a}.json`)
    expect(p0ReceiptRelativePath('coder', 'CARD-001', 'attempt-1')).toBe(`receipts/coder/${a}.json`)
    expect(p0ReceiptKey('coder', 'CARD-001', 'attempt-2')).not.toBe(a)
    expect(p0ReceiptKey('planner', 'CARD-001', 'attempt-1')).not.toBe(a)
    // 224+ char card ids still fit: the file name length never changes.
    const long = p0ReceiptFileName('coder', `CARD-${'9'.repeat(240)}`, 'attempt-1')
    expect(long).toHaveLength(34)
    expect(isValidP0ReceiptKey('rcpt-tooshort')).toBe(false)
  })
})
