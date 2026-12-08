import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MessengerStore } from '../src/messenger-store.js';

const tmpDirs: string[] = [];
const stores: MessengerStore[] = [];

function createTempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'adk-dm-cleanup-'));
  tmpDirs.push(dir);
  return join(dir, 'messenger.db');
}

function openStore(dbPath: string): MessengerStore {
  const s = new MessengerStore(dbPath, () => 1_800_000_000_000);
  stores.push(s);
  return s;
}

afterEach(() => {
  for (const s of stores.splice(0)) s.close();
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('cleanupLegacyEmptyDuplicateDms startup migration', () => {
  it('deletes legacy empty public DM and its referencing rows when a hashed DM with the same name exists, preserving hashed DM and all messages', () => {
    const dbPath = createTempDbPath();
    const initial = openStore(dbPath);
    const ts = 1_800_000_000_000;
    const legacyId = 'dm:luke:jina';
    const hashedId = 'dm:32364ae58e6f1664c66dfd71';
    const dmName = 'luke · jina';

    // Seed legacy empty public DM with referencing rows
    initial.db.prepare(
      "INSERT INTO channels(id,name,kind,visibility,created_at) VALUES (?,?,?,?,?)",
    ).run(legacyId, dmName, 'dm', 'public', ts - 1000);
    initial.db.prepare(
      "INSERT INTO channel_members(channel_id,member_id,member_kind,role,added_at) VALUES (?,?,?,?,?)",
    ).run(legacyId, 'luke', 'human', 'member', ts - 1000);
    initial.db.prepare(
      "INSERT INTO channel_members(channel_id,member_id,member_kind,role,added_at) VALUES (?,?,?,?,?)",
    ).run(legacyId, 'jina', 'agent', 'member', ts - 1000);
    initial.db.prepare(
      "INSERT INTO channel_pins(channel_id,message_id,pinned_by,pinned_at) VALUES (?,?,?,?)",
    ).run(legacyId, 'orphan-msg-id', 'luke', '2026-12-08T00:00:00Z');

    // Seed newer hashed private DM with 5 messages
    initial.db.prepare(
      "INSERT INTO channels(id,name,kind,visibility,created_at) VALUES (?,?,?,?,?)",
    ).run(hashedId, dmName, 'dm', 'private', ts);
    initial.db.prepare(
      "INSERT INTO channel_members(channel_id,member_id,member_kind,role,added_at) VALUES (?,?,?,?,?)",
    ).run(hashedId, 'luke', 'human', 'member', ts);
    initial.db.prepare(
      "INSERT INTO channel_members(channel_id,member_id,member_kind,role,added_at) VALUES (?,?,?,?,?)",
    ).run(hashedId, 'jina', 'agent', 'member', ts);

    const hashedMsgIds: string[] = [];
    for (let i = 1; i <= 5; i++) {
      const m = initial.createMessage(hashedId, { id: 'luke', kind: 'human' }, `hello ${i}`);
      hashedMsgIds.push(m.id);
    }

    // Add a cross-referencing read_cursor & message_mention on legacyId (pointing to a valid message row)
    // to ensure FK-referencing tables are cleaned before deleting the channel row.
    initial.db.prepare(
      "INSERT INTO read_cursors(channel_id,reader_id,reader_kind,last_message_id,updated_at) VALUES (?,?,?,?,?)",
    ).run(legacyId, 'luke', 'human', hashedMsgIds[0], ts);
    initial.db.prepare(
      "INSERT INTO message_mentions(message_id,channel_id,mentioned_id) VALUES (?,?,?)",
    ).run(hashedMsgIds[0], legacyId, 'jina');

    initial.close();
    stores.pop();

    // Re-open store -> triggers startup migration cleanupLegacyEmptyDuplicateDms()
    const reopened = openStore(dbPath);

    expect(reopened.db.prepare('SELECT id FROM channels WHERE id=?').get(legacyId)).toBeUndefined();
    expect(reopened.db.prepare('SELECT COUNT(*) AS cnt FROM channel_members WHERE channel_id=?').get(legacyId)).toEqual({ cnt: 0 });
    expect(reopened.db.prepare('SELECT COUNT(*) AS cnt FROM read_cursors WHERE channel_id=?').get(legacyId)).toEqual({ cnt: 0 });
    expect(reopened.db.prepare('SELECT COUNT(*) AS cnt FROM message_mentions WHERE channel_id=?').get(legacyId)).toEqual({ cnt: 0 });
    expect(reopened.db.prepare('SELECT COUNT(*) AS cnt FROM channel_pins WHERE channel_id=?').get(legacyId)).toEqual({ cnt: 0 });

    // Hashed DM and all 5 messages + members are intact
    const hashedChannel = reopened.db.prepare('SELECT id,name,kind,visibility FROM channels WHERE id=?').get(hashedId);
    expect(hashedChannel).toEqual({ id: hashedId, name: dmName, kind: 'dm', visibility: 'private' });
    expect(reopened.db.prepare('SELECT COUNT(*) AS cnt FROM messages WHERE channel_id=?').get(hashedId)).toEqual({ cnt: 5 });
    expect(reopened.db.prepare('SELECT COUNT(*) AS cnt FROM channel_members WHERE channel_id=?').get(hashedId)).toEqual({ cnt: 2 });
  });

  it('preserves legacy empty public DM when NO hashed duplicate exists', () => {
    const dbPath = createTempDbPath();
    const initial = openStore(dbPath);
    const ts = 1_800_000_000_000;
    const legacyId = 'dm:luke:minho';

    initial.db.prepare(
      "INSERT INTO channels(id,name,kind,visibility,created_at) VALUES (?,?,?,?,?)",
    ).run(legacyId, 'luke · minho', 'dm', 'public', ts);
    initial.db.prepare(
      "INSERT INTO channel_members(channel_id,member_id,member_kind,role,added_at) VALUES (?,?,?,?,?)",
    ).run(legacyId, 'luke', 'human', 'member', ts);
    initial.close();
    stores.pop();

    const reopened = openStore(dbPath);
    expect(reopened.db.prepare('SELECT id FROM channels WHERE id=?').get(legacyId)).toEqual({ id: legacyId });
    expect(reopened.db.prepare('SELECT COUNT(*) AS cnt FROM channel_members WHERE channel_id=?').get(legacyId)).toEqual({ cnt: 1 });
  });

  it('preserves legacy public DM that has 1 message (active or soft-deleted) even when hashed duplicate exists', () => {
    const dbPath = createTempDbPath();
    const initial = openStore(dbPath);
    const ts = 1_800_000_000_000;

    // Case A: 1 active message
    const legacyActiveId = 'dm:luke:alpha';
    const hashedActiveId = 'dm:aaaaaaaaaaaaaaaaaaaaaaaa';
    initial.db.prepare(
      "INSERT INTO channels(id,name,kind,visibility,created_at) VALUES (?,?,?,?,?)",
    ).run(legacyActiveId, 'luke · alpha', 'dm', 'public', ts - 1000);
    initial.db.prepare(
      "INSERT INTO channel_members(channel_id,member_id,member_kind,role,added_at) VALUES (?,?,?,?,?)",
    ).run(legacyActiveId, 'luke', 'human', 'member', ts - 1000);
    initial.createMessage(legacyActiveId, { id: 'luke', kind: 'human' }, 'active history');
    initial.db.prepare(
      "INSERT INTO channels(id,name,kind,visibility,created_at) VALUES (?,?,?,?,?)",
    ).run(hashedActiveId, 'luke · alpha', 'dm', 'private', ts);

    // Case B: 1 soft-deleted message (deleted_at IS NOT NULL)
    const legacySoftDelId = 'dm:luke:omega';
    const hashedSoftDelId = 'dm:bbbbbbbbbbbbbbbbbbbbbbbb';
    initial.db.prepare(
      "INSERT INTO channels(id,name,kind,visibility,created_at) VALUES (?,?,?,?,?)",
    ).run(legacySoftDelId, 'luke · omega', 'dm', 'public', ts - 1000);
    initial.db.prepare(
      "INSERT INTO channel_members(channel_id,member_id,member_kind,role,added_at) VALUES (?,?,?,?,?)",
    ).run(legacySoftDelId, 'luke', 'human', 'member', ts - 1000);
    const softMsg = initial.createMessage(legacySoftDelId, { id: 'luke', kind: 'human' }, 'soft-deleted history');
    initial.db.prepare('UPDATE messages SET deleted_at=?, deleted_by=? WHERE id=?').run(ts, 'luke', softMsg.id);
    initial.db.prepare(
      "INSERT INTO channels(id,name,kind,visibility,created_at) VALUES (?,?,?,?,?)",
    ).run(hashedSoftDelId, 'luke · omega', 'dm', 'private', ts);

    initial.close();
    stores.pop();

    const reopened = openStore(dbPath);
    expect(reopened.db.prepare('SELECT id FROM channels WHERE id=?').get(legacyActiveId)).toEqual({ id: legacyActiveId });
    expect(reopened.db.prepare('SELECT COUNT(*) AS cnt FROM messages WHERE channel_id=?').get(legacyActiveId)).toEqual({ cnt: 1 });
    expect(reopened.db.prepare('SELECT id FROM channels WHERE id=?').get(legacySoftDelId)).toEqual({ id: legacySoftDelId });
    expect(reopened.db.prepare('SELECT COUNT(*) AS cnt FROM messages WHERE channel_id=?').get(legacySoftDelId)).toEqual({ cnt: 1 });
  });

  it('enforces all strict safety criteria (visibility, kind, hashed ID format, active hashed duplicate)', () => {
    const dbPath = createTempDbPath();
    const initial = openStore(dbPath);
    const ts = 1_800_000_000_000;

    // 1. Legacy DM with visibility='private' -> preserved
    initial.db.prepare("INSERT INTO channels(id,name,kind,visibility,created_at) VALUES (?,?,?,?,?)")
      .run('dm:luke:priv', 'luke · priv', 'dm', 'private', ts);
    initial.db.prepare("INSERT INTO channels(id,name,kind,visibility,created_at) VALUES (?,?,?,?,?)")
      .run('dm:111111111111111111111111', 'luke · priv', 'dm', 'private', ts);

    // 2. Non-DM channel with legacy-looking ID -> preserved
    initial.db.prepare("INSERT INTO channels(id,name,kind,visibility,created_at) VALUES (?,?,?,?,?)")
      .run('dm:luke:chan', 'luke · chan', 'channel', 'public', ts);
    initial.db.prepare("INSERT INTO channels(id,name,kind,visibility,created_at) VALUES (?,?,?,?,?)")
      .run('dm:222222222222222222222222', 'luke · chan', 'dm', 'private', ts);

    // 3. Soft-deleted hashed duplicate -> legacy DM preserved
    initial.db.prepare("INSERT INTO channels(id,name,kind,visibility,created_at) VALUES (?,?,?,?,?)")
      .run('dm:luke:softdup', 'luke · softdup', 'dm', 'public', ts);
    initial.db.prepare("INSERT INTO channels(id,name,kind,visibility,created_at,deleted_at) VALUES (?,?,?,?,?,?)")
      .run('dm:333333333333333333333333', 'luke · softdup', 'dm', 'private', ts, ts + 1);

    // 4. Duplicate is another legacy DM (not 24-hex hashed) -> both preserved
    initial.db.prepare("INSERT INTO channels(id,name,kind,visibility,created_at) VALUES (?,?,?,?,?)")
      .run('dm:luke:twoleg', 'luke · twoleg', 'dm', 'public', ts);
    initial.db.prepare("INSERT INTO channels(id,name,kind,visibility,created_at) VALUES (?,?,?,?,?)")
      .run('dm:twoleg:luke', 'luke · twoleg', 'dm', 'private', ts);

    initial.close();
    stores.pop();

    const reopened = openStore(dbPath);
    for (const keptId of ['dm:luke:priv', 'dm:luke:chan', 'dm:luke:softdup', 'dm:luke:twoleg', 'dm:twoleg:luke']) {
      expect(reopened.db.prepare('SELECT id FROM channels WHERE id=?').get(keptId)).toEqual({ id: keptId });
    }
  });

  it('is idempotent and skips write transaction when 0 candidates exist', () => {
    const dbPath = createTempDbPath();
    const initial = openStore(dbPath);
    const ts = 1_800_000_000_000;

    initial.db.prepare("INSERT INTO channels(id,name,kind,visibility,created_at) VALUES (?,?,?,?,?)")
      .run('dm:luke:jina', 'luke · jina', 'dm', 'public', ts - 1000);
    initial.db.prepare("INSERT INTO channels(id,name,kind,visibility,created_at) VALUES (?,?,?,?,?)")
      .run('dm:32364ae58e6f1664c66dfd71', 'luke · jina', 'dm', 'private', ts);

    expect(initial.cleanupLegacyEmptyDuplicateDms()).toBe(1);
    initial.close();
    stores.pop();

    // Re-opening performs 0 deletes and succeeds cleanly
    const second = openStore(dbPath);
    const execSpy = vi.spyOn(second.db, 'exec');
    expect(second.cleanupLegacyEmptyDuplicateDms()).toBe(0);
    expect(execSpy).not.toHaveBeenCalledWith('BEGIN IMMEDIATE');
    execSpy.mockRestore();

    // Verify DB integrity directly via raw DatabaseSync
    second.close();
    stores.pop();
    const raw = new DatabaseSync(dbPath);
    try {
      expect(raw.prepare('SELECT id FROM channels WHERE id=?').get('dm:luke:jina')).toBeUndefined();
      expect(raw.prepare('SELECT id FROM channels WHERE id=?').get('dm:32364ae58e6f1664c66dfd71')).toEqual({
        id: 'dm:32364ae58e6f1664c66dfd71',
      });
    } finally {
      raw.close();
    }
  });

  it('does not re-create legacy dm:<reader>:<role> in channels() when an active hashed DM exists, while auto-creating for roles without one', () => {
    const dbPath = createTempDbPath();
    const store = openStore(dbPath);
    const ts = 1_800_000_000_000;
    const legacyJinaId = 'dm:luke:jina';
    const hashedJinaId = 'dm:32364ae58e6f1664c66dfd71';

    store.db.prepare(
      'INSERT INTO channels(id,name,kind,visibility,created_at) VALUES (?,?,?,?,?)',
    ).run(legacyJinaId, 'luke · jina', 'dm', 'public', ts - 1000);
    store.db.prepare(
      'INSERT INTO channels(id,name,kind,visibility,created_at) VALUES (?,?,?,?,?)',
    ).run(hashedJinaId, 'luke · jina', 'dm', 'private', ts);
    store.db.prepare(
      'INSERT INTO channel_members(channel_id,member_id,member_kind,role,added_at) VALUES (?,?,?,?,?)',
    ).run(hashedJinaId, 'luke', 'human', 'member', ts);
    store.db.prepare(
      'INSERT INTO channel_members(channel_id,member_id,member_kind,role,added_at) VALUES (?,?,?,?,?)',
    ).run(hashedJinaId, 'jina', 'agent', 'member', ts);

    expect(store.cleanupLegacyEmptyDuplicateDms()).toBe(1);
    expect(store.db.prepare('SELECT id FROM channels WHERE id=?').get(legacyJinaId)).toBeUndefined();

    const prevRoles = process.env.NAIA_MESSENGER_ROLES;
    process.env.NAIA_MESSENGER_ROLES = 'jina,minho';
    try {
      const list = store.channels({ id: 'luke', kind: 'human' }) as Array<{ id: string; name: string }>;
      const ids = list.map((c) => c.id);

      expect(ids).toContain(hashedJinaId);
      expect(ids).not.toContain(legacyJinaId);
      expect(ids).toContain('dm:luke:minho');
      expect(store.db.prepare('SELECT id FROM channels WHERE id=?').get(legacyJinaId)).toBeUndefined();
      expect(store.db.prepare('SELECT id FROM channels WHERE id=?').get('dm:luke:minho')).toEqual({
        id: 'dm:luke:minho',
      });
    } finally {
      if (prevRoles === undefined) delete process.env.NAIA_MESSENGER_ROLES;
      else process.env.NAIA_MESSENGER_ROLES = prevRoles;
    }
  });
});
