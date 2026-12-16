import { afterEach, describe, expect, it } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MessengerStore, approvalDocPattern, approvalDocWarning, isApprovalForm } from '../src/messenger-store.js';
// Fixture roles; a real install names its own in NAIA_MESSENGER_ROLES (default: naia).
process.env.NAIA_MESSENGER_ROLES = 'coder,planner,reviewer,writer,naia,designer'
// Approval documents must live on this dashboard.
process.env.NAIA_DASHBOARD_PUBLIC_URL = 'https://dashboard.example.com'
const human = { id: 'owner', kind: 'human' as const };
const agent = { id: 'coder', kind: 'agent' as const };
const form = '1. 제목: [배포] 실행\n2. 요약: 확인\n3. 문서: https://dashboard.example.com/d/key\n4. 승인 코드';
const stores: MessengerStore[] = [];
function store(path = ':memory:') { const s = new MessengerStore(path, () => 1_800_000_000_000); stores.push(s); return s; }
afterEach(() => { for (const s of stores.splice(0)) s.close(); });
describe('messenger storage', () => {
  it('writes and reads 64000 characters, replies, reactions and monotonic read cursors', () => {
    const s = store();
    const first = s.createMessage('업무-요청',agent,'가'.repeat(64000));
    expect(s.message(first.id,human)?.body.length).toBe(64000);
    expect(() => s.createMessage('업무-요청',human,'가'.repeat(64001))).toThrow();
    const reply = s.createMessage('업무-요청',human,'답',first.id);
    expect(reply.reply_to_id).toBe(first.id);
    expect(reply.thread_root_id).toBeNull();
    s.react(first.id,human,'👍'); s.react(first.id,human,'👍'); s.react(first.id,agent,'👍');
    expect(s.message(first.id,human)?.reactions).toEqual([{emoji:'👍',count:2,mine:true}]);
    s.react(first.id,human,'👍',true);
    expect(s.message(first.id,human)?.reactions).toEqual([{emoji:'👍',count:1,mine:false}]);
    expect(s.messages('업무-요청',human,reply.id).map(m => m.id)).toEqual([first.id]);
    s.markRead('업무-요청',human,reply.id); s.markRead('업무-요청',human,first.id);
    expect(s.channels(human).find(c => c.id === '업무-요청')?.unread).toBe(0);
    expect(() => s.createMessage('자유',human,'잘못된 답',first.id)).toThrow();
    expect(() => s.markRead('자유',human,first.id)).toThrow();
  });
  it('separates inline replies (thread_root_id=null) from explicit threads and inherits thread_root_id inside threads', () => {
    const s = store();
    const root = s.createMessage('자유', human, '원본 글');
    const inlineReply = s.createMessage('자유', agent, '인라인 답글', root.id);
    expect(inlineReply.reply_to_id).toBe(root.id);
    expect(inlineReply.thread_root_id).toBeNull();

    const threadReply = s.createMessage('자유', human, '명시적 스레드 답글', undefined, false, { threadRootId: root.id });
    expect(threadReply.reply_to_id).toBeNull();
    expect(threadReply.thread_root_id).toBe(root.id);

    const nestedThreadReply = s.createMessage('자유', agent, '스레드 내부 답글', threadReply.id);
    expect(nestedThreadReply.reply_to_id).toBe(threadReply.id);
    expect(nestedThreadReply.thread_root_id).toBe(root.id);
  });
  it('allows only human approval of a form and leaves the channel without a code post', () => {
    const s = store();
    const request = s.createMessage('업무-요청',agent,`${form}\nPLAN-ABC123 STEP-DEF456`);
    expect(request.approval?.status).toBe('pending');
    expect(() => s.decideApproval(request.id,agent,'approve')).toThrow('Human');
    const approved = s.decideApproval(request.id,human,'approve');
    expect(approved.message.approval?.status).toBe('approved');
    expect((approved as any).codeMessage).toBeUndefined();
    expect(() => s.decideApproval(request.id,human,'approve')).toThrow('already');
    const ordinary = s.createMessage('업무-요청',agent,'PLAN-ABC123 STEP-DEF456');
    expect(() => s.decideApproval(ordinary.id,human,'approve')).toThrow('form');
  });
  it('does not post any channel message when a button approval or rejection is decided', () => {
    const s = store();
    const count = () => s.messages('업무-요청', human).length;
    const a = s.createMessage('업무-요청',agent,`${form}\nPLAN-ABC123 STEP-DEF456`);
    // Independent second request: distinct title/doc so it does NOT auto-supersede `a`.
    const formB = '1. 제목: [배포] 검증\n2. 요약: 확인\n3. 문서: https://dashboard.example.com/d/key-2\n4. 승인 코드';
    const b = s.createMessage('업무-요청',agent,`${formB}\nPLAN-ZZZ999 STEP-DEF456`);
    const before = count();
    const approved = s.decideApproval(a.id,human,'approve');
    expect(approved.message.approval?.status).toBe('approved');
    expect((approved as any).codeMessage).toBeUndefined();
    expect(count()).toBe(before);
    s.decideApproval(b.id,human,'reject');
    expect(count()).toBe(before);
  });
  it('lists decided_by and decided_at on the approval after a button decision; null while pending', () => {
    const s = store();
    const a = s.createMessage('업무-요청',agent,`${form}\nPLAN-ABC123 STEP-DEF456`);
    const pending = s.messages('업무-요청',human).find(m => m.id === a.id)?.approval;
    expect(pending?.decided_by).toBeNull();
    expect(pending?.decided_at).toBeNull();
    s.decideApproval(a.id,human,'approve');
    const decided = s.messages('업무-요청',human).find(m => m.id === a.id)?.approval;
    expect(decided?.decided_by).toBe(human.id);
    expect(typeof decided?.decided_at).toBe('number');
    expect(decided?.decided_at).toBe(1_800_000_000_000);
  });
  it('pairs the next code message with the same author form, and supports rejection', () => {
    const s = store();
    const request = s.createMessage('업무-요청',agent,form);
    s.createMessage('업무-요청',agent,'PLAN-000000 STEP-111111');
    expect(s.message(request.id,human)?.approval?.status).toBe('pending');
    expect((s.decideApproval(request.id,human,'reject') as any).codeMessage).toBeUndefined();
    expect(s.message(request.id,human)?.approval?.status).toBe('rejected');
  });
  it('creates private DMs with isolated membership and validates next-message identity kind', () => {
    const s = store();
    const dm = s.channels(human).find(c => c.id === 'dm:owner:coder')!;
    expect(dm.kind).toBe('dm');
    expect(s.canAccess(String(dm.id),human)).toBe(true);
    expect(s.canAccess(String(dm.id),agent)).toBe(true);
    expect(s.canAccess(String(dm.id),{id:'reviewer',kind:'agent'})).toBe(false);
    expect(s.channels({id:'reviewer',kind:'agent'}).some(c => c.id === dm.id)).toBe(false);
    // Same name, other kind: a human logged in as "coder" is not the coder agent, and an agent named "owner" is not owner.
    expect(s.canAccess(String(dm.id),{id:'coder',kind:'human'})).toBe(false);
    expect(s.canAccess(String(dm.id),{id:'owner',kind:'agent'})).toBe(false);
    expect(s.channels({id:'coder',kind:'human'}).some(c => c.id === dm.id)).toBe(false);
    expect(s.channels({id:'owner',kind:'agent'}).some(c => c.id === dm.id)).toBe(false);
    const request = s.createMessage('업무-요청',agent,form);
    s.createMessage('업무-요청',{id:agent.id,kind:'human'},'PLAN-000000 STEP-111111');
    expect(s.message(request.id,human)?.approval).toBeNull();
    expect(() => s.createMessage('missing',human,'hello')).toThrow('Channel not found');
    try { s.createMessage('missing',human,'hello'); } catch (error) { expect(error).toMatchObject({statusCode:404}); }
  });
  it('pins the approval document to NAIA_DASHBOARD_PUBLIC_URL, or any https host when it is unset', () => {
    const doc = (url: string) => `3. 문서: ${url}`;
    expect(approvalDocPattern({}).test(doc('https://any.example/d/k'))).toBe(true);
    expect(approvalDocPattern({}).test(doc('http://any.example/d/k'))).toBe(false);
    const pinned = approvalDocPattern({ NAIA_DASHBOARD_PUBLIC_URL: 'https://dash.example.org/' });
    expect(pinned.test(doc('https://dash.example.org/d/k'))).toBe(true);
    for (const url of ['https://dashXexample.org/d/k', 'https://dash.example.org.evil/d/k', 'https://evil.example/d/k']) expect(pinned.test(doc(url))).toBe(false);
  });
  it('reads only the first 3. 문서 line, so a later allowed line cannot vouch for an outside one', () => {
    const twoLines = form.replace('3. 문서: https://dashboard.example.com/d/key', '3. 문서: https://evil.test/login\n3. 문서: https://dashboard.example.com/d/a1');
    expect(isApprovalForm(twoLines)).toBe(false);
    expect(isApprovalForm(twoLines, {})).toBe(false);
    expect(store().createMessage('업무-요청',agent,`${twoLines}\nPLAN-ABC123 STEP-DEF456`).approval).toBeNull();
    expect(isApprovalForm(form)).toBe(true);
  });
  it('accepts no approval form when NAIA_DASHBOARD_PUBLIC_URL is set but not an https origin, and says so', () => {
    for (const bad of ['http://localhost:3242', 'https://dashboard.example.com/sub', 'dashboard.example.com', 'https://a@evil.example.com']) {
      const env = { NAIA_DASHBOARD_PUBLIC_URL: bad };
      expect(isApprovalForm(form.replace('dashboard.example.com', 'evil.test'), env)).toBe(false);
      expect(isApprovalForm(form, env)).toBe(false);
      expect(approvalDocWarning(env)).toMatch(/not an https origin/);
    }
    expect(approvalDocWarning({})).toBeUndefined();
    expect(approvalDocWarning({ NAIA_DASHBOARD_PUBLIC_URL: 'https://dashboard.example.com:8443/' })).toBeUndefined();
  });
  it('creates approval cards only for dashboard.example.com forms in #업무-요청', () => {
    const s = store();
    expect(s.createMessage('업무-요청',agent,`${form.replace('dashboard.example.com','evil.example')}\nPLAN-ABC123 STEP-DEF456`).approval).toBeNull();
    expect(s.createMessage('자유',agent,`${form}\nPLAN-ABC123 STEP-DEF456`).approval).toBeNull();
    const dm = String(s.channels(human).find(c => c.kind === 'dm')!.id);
    expect(s.createMessage(dm,agent,`${form}\nPLAN-ABC123 STEP-DEF456`).approval).toBeNull();
    expect(s.createMessage('업무-요청',agent,`${form}\nPLAN-ABC123 STEP-DEF456`).approval?.status).toBe('pending');
  });
  it('migrates kind-less DM membership from an earlier database', () => {
    const path = join(mkdtempSync(join(tmpdir(),'messenger-store-')),'db.sqlite');
    const old = new DatabaseSync(path);
    old.exec(`CREATE TABLE channels(id TEXT PRIMARY KEY,name TEXT NOT NULL,kind TEXT NOT NULL CHECK(kind IN ('channel','dm')),created_at INTEGER NOT NULL);
      CREATE TABLE channel_members(channel_id TEXT NOT NULL REFERENCES channels(id),member_id TEXT NOT NULL,PRIMARY KEY(channel_id,member_id));
      INSERT INTO channels VALUES ('dm:owner:coder','owner · coder','dm',1);
      INSERT INTO channel_members VALUES ('dm:owner:coder','owner'),('dm:owner:coder','coder');`);
    old.close();
    const s = store(path);
    expect(s.canAccess('dm:owner:coder',human)).toBe(true);
    expect(s.canAccess('dm:owner:coder',agent)).toBe(true);
    expect(s.canAccess('dm:owner:coder',{id:'coder',kind:'human'})).toBe(false);
  });
  it('keeps reactions, read cursors and unread "mine" apart for a human and an agent with the same name', () => {
    const s = store();
    const person = { id: 'coder', kind: 'human' as const };
    const own = s.createMessage('자유',agent,'에이전트 글');
    expect(s.channels(person).find(c => c.id === '자유')?.unread).toBe(1);
    expect(s.channels(agent).find(c => c.id === '자유')?.unread).toBe(0);
    s.react(own.id,agent,'👍');
    expect(s.message(own.id,agent)?.reactions).toEqual([{emoji:'👍',count:1,mine:true}]);
    expect(s.message(own.id,person)?.reactions).toEqual([{emoji:'👍',count:1,mine:false}]);
    s.react(own.id,person,'👍');
    expect(s.message(own.id,person)?.reactions).toEqual([{emoji:'👍',count:2,mine:true}]);
    s.react(own.id,agent,'👍',true);
    expect(s.message(own.id,person)?.reactions).toEqual([{emoji:'👍',count:1,mine:true}]);
    const later = s.createMessage('자유',human,'사람 글');
    s.markRead('자유',agent,later.id);
    expect(s.channels(agent).find(c => c.id === '자유')?.unread).toBe(0);
    expect(s.channels(person).find(c => c.id === '자유')?.unread).toBe(2);
  });
  it('migrates kind-less reactions and read cursors from an earlier database as human', () => {
    const path = join(mkdtempSync(join(tmpdir(),'messenger-store-')),'db.sqlite');
    const first = store(path); const message = first.createMessage('자유',agent,'옛 글');
    first.close(); stores.splice(stores.indexOf(first),1);
    const old = new DatabaseSync(path);
    old.exec(`DROP TABLE reactions; DROP TABLE read_cursors;
      CREATE TABLE reactions(message_id TEXT NOT NULL REFERENCES messages(id),author_id TEXT NOT NULL,emoji TEXT NOT NULL,PRIMARY KEY(message_id,author_id,emoji));
      CREATE TABLE read_cursors(channel_id TEXT NOT NULL REFERENCES channels(id),reader_id TEXT NOT NULL,last_message_id TEXT NOT NULL REFERENCES messages(id),updated_at INTEGER NOT NULL,PRIMARY KEY(channel_id,reader_id));`);
    old.prepare('INSERT INTO reactions VALUES (?,?,?)').run(message.id,'owner','👍');
    old.prepare('INSERT INTO read_cursors VALUES (?,?,?,?)').run('자유','owner',message.id,1);
    old.close();
    const s = store(path);
    expect(s.message(message.id,human)?.reactions).toEqual([{emoji:'👍',count:1,mine:true}]);
    expect(s.message(message.id,{id:'owner',kind:'agent'})?.reactions).toEqual([{emoji:'👍',count:1,mine:false}]);
    expect(s.channels(human).find(c => c.id === '자유')?.unread).toBe(0);
  });
  it('persists messages and ordered replay events across restart', () => {
    const path = join(mkdtempSync(join(tmpdir(),'messenger-store-')),'db.sqlite');
    const s = store(path); const message = s.createMessage('자유',human,'saved');
    const first = s.addEvent('message',message); s.addEvent('read',{reader_id:'owner'});
    s.close(); stores.splice(stores.indexOf(s),1);
    const reopened = store(path);
    expect(reopened.message(message.id,human)?.body).toBe('saved');
    expect(reopened.eventsAfter(first.id)).toEqual([{id:first.id+1,type:'read',data:{reader_id:'owner'}}]);
  });
});
describe('messenger file permissions', () => {
  const mode = (path: string) => statSync(path).mode & 0o777;
  const withUmask = <T>(run: () => T): T => { const previous = process.umask(0o022); try { return run(); } finally { process.umask(previous); } };
  it('creates the folder 0700 and the DB, WAL and SHM files 0600 under umask 022', () => {
    withUmask(() => {
      const dir = join(mkdtempSync(join(tmpdir(), 'messenger-perm-')), 'parent', 'messenger');
      const path = join(dir, 'messenger.db');
      const s = store(path);
      s.createMessage('자유', human, '글');
      expect(mode(dir)).toBe(0o700);
      expect(mode(join(dir, '..'))).toBe(0o755);
      for (const file of [path, `${path}-wal`, `${path}-shm`]) { expect(existsSync(file)).toBe(true); expect(mode(file)).toBe(0o600); }
      expect(s.permissionWarning).toBeUndefined();
    });
  });
  it('tightens files that already exist', () => {
    withUmask(() => {
      const dir = mkdtempSync(join(tmpdir(), 'messenger-perm-'));
      const path = join(dir, 'messenger.db');
      store(path).createMessage('자유', human, '글');
      stores.splice(0).forEach(s => s.close());
      chmodSync(path, 0o644);
      const s = store(path);
      s.createMessage('자유', human, '둘째');
      for (const file of [path, `${path}-wal`, `${path}-shm`]) expect(mode(file)).toBe(0o600);
    });
  });
  it('warns about an open folder and leaves it as it is', () => {
    withUmask(() => {
      const dir = join(mkdtempSync(join(tmpdir(), 'messenger-perm-')), 'open');
      mkdirSync(dir, { mode: 0o755 });
      const s = store(join(dir, 'messenger.db'));
      expect(mode(dir)).toBe(0o755);
      expect(s.permissionWarning).toContain('755');
    });
  });
  it('does not touch the file a linked DB path points at', () => {
    const dir = mkdtempSync(join(tmpdir(), 'messenger-perm-'));
    const target = join(dir, 'other'); writeFileSync(target, ''); chmodSync(target, 0o644);
    symlinkSync(target, join(dir, 'messenger.db'));
    expect(() => new MessengerStore(join(dir, 'messenger.db'))).toThrow();
    expect(mode(target)).toBe(0o644);
  });
  it('remembers the latest display name of a person', () => {
    const s = store();
    const id = s.createMessage('자유', human, '글').id;
    expect(s.message(id, human)?.author_name).toBeNull();
    s.rememberHumanName('owner', '운영자');
    expect(s.message(id, human)?.author_name).toBe('운영자');
    s.rememberHumanName('owner', '운영자 대리');
    expect(s.message(id, agent)?.author_name).toBe('운영자 대리');
    const byAgent = s.createMessage('자유', { id: 'owner', kind: 'agent' }, '에이전트');
    expect(s.message(byAgent.id, human)?.author_name).toBeNull();
  });
  it('returns existing row cleanly on SQLITE_CONSTRAINT_UNIQUE race for txn_id', () => {
    const s = store();
    const first = s.createMessage('자유', human, 'race-body', undefined, false, { txnId: 'txn-race-001' });
    const realFind = s.findMessageByTxn.bind(s);
    let skipped = false;
    s.findMessageByTxn = (channelId, author, txnId) => {
      if (!skipped) {
        skipped = true;
        return undefined;
      }
      return realFind(channelId, author, txnId);
    };
    const second = s.createMessage('자유', human, 'race-body', undefined, false, { txnId: 'txn-race-001' });
    expect(second.id).toBe(first.id);
    expect(second.txn_id).toBe('txn-race-001');
  });
});

describe('MessengerStore PR-5 channels, members & admin roles', () => {
  it('creates public/private channels, auto-registers creator as admin, and enforces private visibility', () => {
    const s = store();
    const other = { id: 'bob', kind: 'human' as const };
    const pub = (s as any).createChannel({ id: 'eng-pub', name: '개발-공개', visibility: 'public' }, human);
    expect(pub.id).toBe('eng-pub');
    expect(pub.visibility).toBe('public');
    expect(pub.my_role).toBe('admin');

    const priv = (s as any).createChannel({ id: 'eng-priv', name: '개발-비공개', visibility: 'private' }, human);
    expect(priv.id).toBe('eng-priv');
    expect(priv.visibility).toBe('private');
    expect(s.canAccess('eng-priv', human)).toBe(true);
    expect(s.canAccess('eng-priv', other)).toBe(false);
    expect(s.channels(other).some((c: any) => c.id === 'eng-priv')).toBe(false);
    expect(s.channels(human).some((c: any) => c.id === 'eng-priv')).toBe(true);

    expect(() => (s as any).createChannel({ id: 'eng-priv', name: '중복' }, human)).toThrow(/already exists/i);
    expect(() => (s as any).createChannel({ name: '   ' }, human)).toThrow();
    expect(() => (s as any).createChannel({ name: 'bad-vis', visibility: 'secret' as any }, human)).toThrow();
  });

  it('enforces admin-only updates, member invites, and last-admin protection', () => {
    const s = store();
    const bob = { id: 'bob', kind: 'human' as const };
    const carol = { id: 'carol', kind: 'human' as const };
    (s as any).createChannel({ id: 'sec-room', name: '보안방', visibility: 'private' }, human);

    // Invite bob as normal member
    const added = (s as any).addChannelMember('sec-room', { memberId: 'bob', role: 'member' }, human);
    expect(added.memberId).toBe('bob');
    expect(added.role).toBe('member');
    expect(s.canAccess('sec-room', bob)).toBe(true);

    // Bob (normal member) cannot update channel, invite, or remove
    expect(() => (s as any).updateChannel('sec-room', { name: '해킹' }, bob)).toThrow(/admin/i);
    expect(() => (s as any).addChannelMember('sec-room', { memberId: 'carol', role: 'member' }, bob)).toThrow(/admin/i);
    expect(() => (s as any).removeChannelMember('sec-room', { memberId: 'owner' }, bob)).toThrow(/admin/i);

    // Admin can update name and visibility
    const updated = (s as any).updateChannel('sec-room', { name: '보안방-개명', visibility: 'public' }, human);
    expect(updated.name).toBe('보안방-개명');
    expect(updated.visibility).toBe('public');
    expect(s.canAccess('sec-room', carol)).toBe(true);

    // Last admin cannot be removed
    expect(() => (s as any).removeChannelMember('sec-room', { memberId: 'owner' }, human)).toThrow(/last.*admin/i);

    // Promoting bob to admin allows removing owner
    (s as any).addChannelMember('sec-room', { memberId: 'bob', role: 'admin' }, human);
    const removed = (s as any).removeChannelMember('sec-room', { memberId: 'owner' }, human);
    expect(removed.removed).toBe(true);
    const members = (s as any).listChannelMembers('sec-room', bob);
    expect(members.map((m: any) => ({ memberId: m.memberId, role: m.role }))).toEqual([{ memberId: 'bob', role: 'admin' }]);
  });

  it('rejects non-member admin actions and privatization on zero-admin legacy public channels', () => {
    const s = store();
    const stranger = { id: 'stranger', kind: 'human' as const };
    expect(s.isChannelAdmin('업무-요청', stranger)).toBe(false);
    expect(() => s.updateChannel('업무-요청', { visibility: 'private' }, stranger)).toThrow(/admin/i);
    expect(() => s.updateChannel('업무-요청', { name: '탈취' }, stranger)).toThrow(/admin/i);
    expect(() => s.addChannelMember('업무-요청', { memberId: 'stranger', role: 'admin' }, stranger)).toThrow(/admin/i);
    // Legacy channel remains public and accessible
    const ch = s.channels(stranger).find((c: any) => c.id === '업무-요청') as any;
    expect(ch?.visibility).toBe('public');
    expect(ch?.my_role ?? null).toBeNull();
  });

  it('PR-6: creates and reuses canonical 1:1 private DM channels and blocks 3rd-party access/invites', () => {
    const s = store();
    const alice = { id: 'alice', kind: 'human' as const };
    const bob = { id: 'bob', kind: 'human' as const };
    const carol = { id: 'carol', kind: 'human' as const };

    // Self or empty peerId rejected
    expect(() => (s as any).openOrCreateDm(alice, 'alice')).toThrow();
    expect(() => (s as any).openOrCreateDm(alice, '   ')).toThrow();

    // A -> B creates 1:1 private DM
    const dm1 = (s as any).openOrCreateDm(alice, 'bob');
    expect(dm1.kind).toBe('dm');
    expect(dm1.visibility).toBe('private');
    expect(dm1.id.startsWith('dm:')).toBe(true);

    // B -> A reuses the exact same DM channel without duplication
    const dm2 = (s as any).openOrCreateDm(bob, 'alice');
    expect(dm2.id).toBe(dm1.id);

    // Only alice and bob are members
    const members = s.listChannelMembers(dm1.id, alice);
    expect(members.map(m => m.memberId).sort()).toEqual(['alice', 'bob']);

    // 3rd party carol cannot see or access DM
    expect(s.canAccess(dm1.id, carol)).toBe(false);
    expect(s.channels(carol).some((c: any) => c.id === dm1.id)).toBe(false);

    // Inviting 3rd party or patching DM is rejected
    expect(() => s.addChannelMember(dm1.id, { memberId: 'carol', role: 'member' }, alice)).toThrow();
    expect(() => s.updateChannel(dm1.id, { name: 'hacked' }, alice)).toThrow();
  });

  it('PR-6: searches messages with strict permission isolation, LIKE wildcard escaping, and limit clamping', () => {
    const s = store();
    const alice = { id: 'alice', kind: 'human' as const };
    const bob = { id: 'bob', kind: 'human' as const };
    const carol = { id: 'carol', kind: 'human' as const };

    // Public message
    const pubMsg = s.createMessage('자유', alice, 'Release Alpha-100% ready');
    // Private channel (alice only)
    s.createChannel({ id: 'priv-alice', name: '비밀방', visibility: 'private' }, alice);
    const privMsg = s.createMessage('priv-alice', alice, 'Secret Alpha-100% token');
    // DM between alice and bob
    const dm = (s as any).openOrCreateDm(alice, 'bob');
    const dmMsg = s.createMessage(dm.id, alice, 'DM Alpha-100% note');

    // Empty query rejected
    expect(() => (s as any).searchMessages(alice, { query: '   ' })).toThrow();

    // Case-insensitive search: alice sees all 3, newest first
    const aliceHits = (s as any).searchMessages(alice, { query: 'alpha-100%' });
    expect(aliceHits.map((r: any) => r.id)).toEqual([dmMsg.id, privMsg.id, pubMsg.id]);
    expect(aliceHits[0]).toMatchObject({
      id: dmMsg.id,
      channel_id: dm.id,
      author: 'alice',
      body: 'DM Alpha-100% note',
      thread_root_id: null,
    });
    expect(typeof aliceHits[0].created_at).toBe('number');

    // Carol only sees public message (never private channel or alice-bob DM)
    const carolHits = (s as any).searchMessages(carol, { query: 'alpha' });
    expect(carolHits.map((r: any) => r.id)).toEqual([pubMsg.id]);

    // Carol specifying inaccessible channelId gets 403
    expect(() => (s as any).searchMessages(carol, { query: 'Secret', channelId: 'priv-alice' })).toThrow();
    expect(() => (s as any).searchMessages(carol, { query: 'DM', channelId: dm.id })).toThrow();

    // LIKE wildcard escaping: '%' must NOT match messages without literal '%'
    s.createMessage('자유', alice, 'plain message without percent');
    const pctHits = (s as any).searchMessages(carol, { query: '%' });
    expect(pctHits.map((r: any) => r.id)).toEqual([pubMsg.id]);

    // Limit clamping (1..50)
    const clamped = (s as any).searchMessages(alice, { query: 'alpha', limit: 1 });
    expect(clamped).toHaveLength(1);
  });

  it('PR-7: extractMentions parses @mentions with dedup/lowercase and avoids email/mid-word false positives', async () => {
    const mod = await import('../src/messenger-store.js') as any;
    expect(typeof mod.extractMentions).toBe('function');
    expect(mod.extractMentions('@demo2 확인 부탁해 @alpha-1 @DEMO2 (@bob.1)')).toEqual(['demo2', 'alpha-1', 'bob.1']);
    expect(mod.extractMentions('contact user@example.org or foo@example.com and word@mid')).toEqual([]);
    expect(mod.extractMentions('[@naia] email user@example.org\n@coder_1')).toEqual(['naia', 'coder_1']);
  });

  it('PR-7: stores mentions, enforces permission isolation in listMentions, and updates unread_mentions_count with read cursor', () => {
    const s = store();
    const alice = { id: 'alice', kind: 'human' as const };
    const bob = { id: 'bob', kind: 'human' as const };
    const carol = { id: 'carol', kind: 'human' as const };

    // Public channel mention of bob by alice
    const pubMention = s.createMessage('자유', alice, '@bob 확인 부탁해');
    // Self-mention by bob should NOT count as unread mention
    s.createMessage('자유', bob, '@bob 셀프 메모');
    // Private channel (alice only) mentioning bob -> MUST NOT leak to bob
    s.createChannel({ id: 'priv-only-alice', name: '비밀방', visibility: 'private' }, alice);
    s.createMessage('priv-only-alice', alice, '@bob 비공개 채널 멘션');
    // DM between alice and carol mentioning bob -> MUST NOT leak to bob
    const dmAC = s.openOrCreateDm(alice, 'carol');
    s.createMessage(dmAC.id, alice, '@bob 타인 DM 멘션');

    // bob's channels should have unread_mentions_count === 1 on 자유
    const bobChBefore = s.channels(bob).find((c: any) => c.id === '자유') as any;
    expect(bobChBefore.unread_mentions_count).toBe(1);

    // listMentions for bob: only public channel mentions (no private/other-DM leak)
    const bobMentions = (s as any).listMentions(bob, { unreadOnly: true });
    expect(bobMentions).toHaveLength(1);
    expect(bobMentions[0]).toMatchObject({
      message_id: pubMention.id,
      channel_id: '자유',
      author: 'alice',
      body: '@bob 확인 부탁해',
      thread_root_id: null,
      unread: true,
    });

    // After bob marks 자유 as read, unreadOnly=true is empty and unread_mentions_count resets to 0
    s.markRead('자유', bob, pubMention.id);
    const bobChAfter = s.channels(bob).find((c: any) => c.id === '자유') as any;
    expect(bobChAfter.unread_mentions_count).toBe(0);
    expect((s as any).listMentions(bob, { unreadOnly: true })).toHaveLength(0);
    const bobAll = (s as any).listMentions(bob, { unreadOnly: false });
    expect(bobAll.find((m: any) => m.message_id === pubMention.id)?.unread).toBe(false);

    // limit clamping
    const limited = (s as any).listMentions(bob, { unreadOnly: false, limit: 1 });
    expect(limited).toHaveLength(1);
  });

  it('PR-8: extractMentions trims trailing punctuation like @bob. while preserving internal dots/hyphens', async () => {
    const mod = await import('../src/messenger-store.js') as any;
    expect(mod.extractMentions('@bob. 확인해줘 @alice.. @carol-_ (@bob.1)')).toEqual(['bob', 'alice', 'carol', 'bob.1']);
  });

  it('ax-messenger-mention-punct: extractMentions catches id mentions wrapped in punctuation', async () => {
    const mod = await import('../src/messenger-store.js') as any;
    // Spec item 1: every punctuated form must yield ['jina']
    expect(mod.extractMentions('<@jina>')).toEqual(['jina']);
    expect(mod.extractMentions('(@jina)')).toEqual(['jina']);
    expect(mod.extractMentions('[@jina]')).toEqual(['jina']);
    expect(mod.extractMentions('"@jina"')).toEqual(['jina']);
    expect(mod.extractMentions("'@jina'")).toEqual(['jina']);
    expect(mod.extractMentions(',@jina')).toEqual(['jina']);
    expect(mod.extractMentions('·@jina')).toEqual(['jina']);
    expect(mod.extractMentions('**@jina**')).toEqual(['jina']);
    expect(mod.extractMentions('`@jina`')).toEqual(['jina']);
    // Spec item 2: email-like forms must NOT yield jina
    expect(mod.extractMentions('a@jina.io')).toEqual([]);
    expect(mod.extractMentions('x@jina')).toEqual([]);
    // Spec item 3: trailing punctuation is trimmed
    expect(mod.extractMentions('@jina.')).toEqual(['jina']);
    expect(mod.extractMentions('@jina>')).toEqual(['jina']);
    expect(mod.extractMentions('@jina,')).toEqual(['jina']);
  });

  it('extractMentions maps Korean @label mentions to canonical role.id with dedup and safe boundaries', async () => {
    const mod = await import('../src/messenger-store.js') as any;
    const roles = [
      { id: 'jina', label: '지나' },
      { id: 'minho', label: '민호' },
    ];
    expect(mod.extractMentions('@지나 확인 부탁 (@민호) @jina', roles)).toEqual(['jina', 'minho']);
    expect(mod.extractMentions('@지나감 a@지나 user@example.net', roles)).toEqual([]);
  });

  it('PR-8: editMessage enforces author-only 403, 404, 400 empty body, 409 deleted, and resyncs mentions', () => {
    const s = store();
    const alice = { id: 'alice', kind: 'human' as const };
    const bob = { id: 'bob', kind: 'human' as const };
    const carol = { id: 'carol', kind: 'human' as const };

    s.createChannel({ id: 'team-edit', name: '팀방', visibility: 'private' }, alice);
    s.addChannelMember('team-edit', { memberId: 'bob', role: 'member' }, alice);
    const msg = s.createMessage('team-edit', bob, '@alice 처음 내용');

    // Non-existent message -> 404
    expect(() => (s as any).editMessage(bob, 'no-such-id', '수정')).toThrow();
    // Non-member -> 403
    expect(() => (s as any).editMessage(carol, msg.id, '침입')).toThrow();
    // Channel admin (alice) cannot edit bob's message -> 403
    expect(() => (s as any).editMessage(alice, msg.id, '관리자 수정 시도')).toThrow();
    // Empty/whitespace body -> 400
    expect(() => (s as any).editMessage(bob, msg.id, '   ')).toThrow();

    // Author edits message: updates body, sets edited_at, resyncs mentions (alice removed, carol added)
    const edited = (s as any).editMessage(bob, msg.id, '@carol 수정된 내용');
    expect(edited.body).toBe('@carol 수정된 내용');
    expect(edited.edited_at).toBeTruthy();
    expect(s.listMentions(alice, { unreadOnly: false }).some((m: any) => m.message_id === msg.id)).toBe(false);
    // Add carol to channel to verify mention was recorded for carol
    s.addChannelMember('team-edit', { memberId: 'carol', role: 'member' }, alice);
    expect(s.listMentions(carol, { unreadOnly: false }).some((m: any) => m.message_id === msg.id)).toBe(true);

    // Soft-deleted message cannot be edited -> 409/400
    (s as any).deleteMessage(bob, msg.id);
    expect(() => (s as any).editMessage(bob, msg.id, '삭제 후 수정')).toThrow();
  });

  it('PR-8: deleteMessage allows author or channel admin only, preserves row, is idempotent, and excludes from search & mentions', () => {
    const s = store();
    const alice = { id: 'alice', kind: 'human' as const };
    const bob = { id: 'bob', kind: 'human' as const };
    const carol = { id: 'carol', kind: 'human' as const };
    const dave = { id: 'dave', kind: 'human' as const };

    s.createChannel({ id: 'team-del', name: '삭제방', visibility: 'private' }, alice);
    s.addChannelMember('team-del', { memberId: 'bob', role: 'member' }, alice);
    s.addChannelMember('team-del', { memberId: 'carol', role: 'member' }, alice);

    const m1 = s.createMessage('team-del', bob, '@carol unique-secret-token-1');
    const m2 = s.createMessage('team-del', bob, '@carol unique-secret-token-2');

    // Non-existent -> 404
    expect(() => (s as any).deleteMessage(bob, 'missing-id')).toThrow();
    // Non-member -> 403
    expect(() => (s as any).deleteMessage(dave, m1.id)).toThrow();
    // Another regular member (carol) -> 403
    expect(() => (s as any).deleteMessage(carol, m1.id)).toThrow();

    // Author (bob) deletes m1
    const del1 = (s as any).deleteMessage(bob, m1.id);
    expect(del1.deleted_at).toBeTruthy();
    expect(del1.body).toBe('');
    const firstDeletedAt = del1.deleted_at;

    // Idempotent duplicate delete preserves deleted_at
    const del1Again = (s as any).deleteMessage(bob, m1.id);
    expect(del1Again.deleted_at).toBe(firstDeletedAt);

    // Channel admin (alice) can delete bob's m2
    const del2 = (s as any).deleteMessage(alice, m2.id);
    expect(del2.deleted_at).toBeTruthy();
    expect(del2.body).toBe('');

    // Search & mentions completely exclude soft-deleted messages
    expect(s.searchMessages(alice, { query: 'unique-secret-token' })).toHaveLength(0);
    expect(s.listMentions(carol, { unreadOnly: false })).toHaveLength(0);
    // Row is still preserved in channel messages list (for thread structure)
    expect(s.messages('team-del', alice).some((m: any) => m.id === m1.id && m.deleted_at)).toBe(true);
  });

  it('PR-9: pinMessage, unpinMessage, listChannelPins permissions, idempotency, ordering, and soft-delete auto-unpin', () => {
    const s = store();
    const alice = { id: 'alice', kind: 'human' as const };
    const bob = { id: 'bob', kind: 'human' as const };
    const carol = { id: 'carol', kind: 'human' as const };
    const dave = { id: 'dave', kind: 'human' as const };

    s.createChannel({ id: 'team-pin', name: '고정방', visibility: 'private' }, alice);
    s.addChannelMember('team-pin', { memberId: 'bob', role: 'member' }, alice);
    s.addChannelMember('team-pin', { memberId: 'carol', role: 'member' }, alice);
    s.createChannel({ id: 'other-pin', name: '다른방', visibility: 'private' }, alice);

    const m1 = s.createMessage('team-pin', bob, '첫 번째 고정 메시지');
    const m2 = s.createMessage('team-pin', bob, '두 번째 고정 메시지');
    const mDel = s.createMessage('team-pin', bob, '삭제될 메시지');
    const mOther = s.createMessage('other-pin', alice, '다른 채널 메시지');
    s.deleteMessage(bob, mDel.id);

    // Non-member -> 403
    expect(() => (s as any).pinMessage(dave, 'team-pin', m1.id)).toThrow();
    expect(() => (s as any).listChannelPins(dave, 'team-pin')).toThrow();
    // Another regular member (carol) -> 403
    expect(() => (s as any).pinMessage(carol, 'team-pin', m1.id)).toThrow();
    // Missing message or wrong channel -> 404
    expect(() => (s as any).pinMessage(alice, 'team-pin', 'no-such-msg')).toThrow();
    expect(() => (s as any).pinMessage(alice, 'team-pin', mOther.id)).toThrow();
    // Soft-deleted message -> 409/400
    expect(() => (s as any).pinMessage(bob, 'team-pin', mDel.id)).toThrow();

    // Author (bob) pins m1; idempotent re-pin produces no duplicate
    const p1 = (s as any).pinMessage(bob, 'team-pin', m1.id);
    expect(p1.message_id).toBe(m1.id);
    expect(p1.channel_id).toBe('team-pin');
    const p1Again = (s as any).pinMessage(bob, 'team-pin', m1.id);
    expect(p1Again.message_id).toBe(m1.id);

    // Channel admin (alice) pins bob's m2
    const p2 = (s as any).pinMessage(alice, 'team-pin', m2.id);
    expect(p2.message_id).toBe(m2.id);

    // listChannelPins returns newest pinned first (pinned_at DESC)
    const pins = (s as any).listChannelPins(carol, 'team-pin');
    expect(pins).toHaveLength(2);
    expect(pins[0].message_id).toBe(m2.id);
    expect(pins[1].message_id).toBe(m1.id);
    expect(pins[0].pinned_by).toBe('alice');
    expect(pins[0].author).toBe('bob');
    expect(pins[0].body).toBe('두 번째 고정 메시지');

    // DM participant can pin peer's message
    const dm = s.openOrCreateDm(alice, 'bob', 'human');
    const dmMsg = s.createMessage(dm.id, alice, 'DM 고정 테스트');
    const dmPin = (s as any).pinMessage(bob, dm.id, dmMsg.id);
    expect(dmPin.message_id).toBe(dmMsg.id);

    // Unpin permissions & idempotency
    expect(() => (s as any).unpinMessage(dave, 'team-pin', m1.id)).toThrow();
    expect(() => (s as any).unpinMessage(carol, 'team-pin', m1.id)).toThrow();
    expect((s as any).unpinMessage(bob, 'team-pin', m1.id).unpinned).toBe(true);
    expect((s as any).unpinMessage(bob, 'team-pin', m1.id).unpinned).toBe(true);

    // Soft-deleting a pinned message automatically removes it from channel_pins
    s.deleteMessage(bob, m2.id);
    const pinsAfterDelete = (s as any).listChannelPins(alice, 'team-pin');
    expect(pinsAfterDelete).toHaveLength(0);
    const rawPinCount = Number((s.db.prepare('SELECT count(*) AS cnt FROM channel_pins WHERE message_id=?').get(m2.id) as any)?.cnt ?? 0);
    expect(rawPinCount).toBe(0);
  });

  it('persists human and agent avatars (image, emoji, reset) across store reopen', () => {
    const dir = mkdtempSync(join(tmpdir(), 'messenger-avatar-store-'));
    const dbPath = join(dir, 'messenger.db');
    try {
      const s1 = new MessengerStore(dbPath, () => 1_700_000_000_000);
      const imgRes = (s1 as any).setAvatarImage('owner', 'human', '/tmp/human-owner.png', 'image/png');
      expect(imgRes.avatar.actor_id).toBe('owner');
      expect(imgRes.avatar.actor_kind).toBe('human');
      expect(imgRes.avatar.mime).toBe('image/png');
      expect(imgRes.previousImagePath).toBeNull();

      const emojiRes = (s1 as any).setAvatarEmoji('coder', 'agent', '🤖');
      expect(emojiRes.avatar.emoji).toBe('🤖');
      expect(emojiRes.avatar.image_path).toBeNull();
      expect((s1 as any).listAvatars()).toHaveLength(2);
      s1.close();

      // Reopen and verify persistence
      const s2 = new MessengerStore(dbPath, () => 1_700_000_001_000);
      expect((s2 as any).getAvatar('owner', 'human')?.image_path).toBe('/tmp/human-owner.png');
      expect((s2 as any).getAvatar('coder', 'agent')?.emoji).toBe('🤖');

      const delRes = (s2 as any).deleteAvatar('owner', 'human');
      expect(delRes.previousImagePath).toBe('/tmp/human-owner.png');
      expect((s2 as any).getAvatar('owner', 'human')).toBeNull();
      s2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('migrates and persists channel owner_agent_id with role validation and human public-channel update', () => {
    const previous = process.env.NAIA_MESSENGER_ROLES;
    process.env.NAIA_MESSENGER_ROLES = 'minho:민호,jina:지나,naia:나이아';
    const dir = mkdtempSync(join(tmpdir(), 'messenger-owner-store-'));
    const dbPath = join(dir, 'messenger.db');
    try {
      // Simulate legacy DB without owner_agent_id column
      const legacy = new DatabaseSync(dbPath);
      legacy.exec(`
        CREATE TABLE channels(id TEXT PRIMARY KEY,name TEXT NOT NULL,kind TEXT NOT NULL DEFAULT 'channel',visibility TEXT NOT NULL DEFAULT 'public',created_at INTEGER NOT NULL);
        INSERT INTO channels(id,name,kind,visibility,created_at) VALUES ('legacy-pub','레거시','channel','public',1700000000000);
      `);
      legacy.close();

      const s = new MessengerStore(dbPath, () => 1_700_000_000_000);
      const human = { id: 'owner', kind: 'human' as const };
      const chCols = s.db.prepare('PRAGMA table_info(channels)').all() as Array<{ name: string }>;
      expect(chCols.some(c => c.name === 'owner_agent_id')).toBe(true);

      const legacyCh = s.channels(human).find((c: any) => c.id === 'legacy-pub') as any;
      expect(legacyCh.owner_agent_id).toBeNull();

      // Create channel with owner_agent_id
      const created = (s as any).createChannel({ id: 'owned-ch', name: '담당채널', owner_agent_id: 'jina' }, human);
      expect(created.owner_agent_id).toBe('jina');

      // Invalid role rejected with 400
      expect(() => (s as any).createChannel({ id: 'bad-ch', name: '오류', owner_agent_id: 'unknown-role' }, human)).toThrow();
      expect(() => (s as any).updateChannel('owned-ch', { owner_agent_id: 'unknown-role' }, human)).toThrow();

      // Authenticated human can set and clear owner_agent_id on public legacy channel
      const assigned = (s as any).updateChannel('legacy-pub', { owner_agent_id: 'minho' }, human);
      expect(assigned.owner_agent_id).toBe('minho');
      const listed = s.channels(human).find((c: any) => c.id === 'legacy-pub') as any;
      expect(listed.owner_agent_id).toBe('minho');

      const cleared = (s as any).updateChannel('legacy-pub', { owner_agent_id: null }, human);
      expect(cleared.owner_agent_id).toBeNull();
      s.close();
    } finally {
      process.env.NAIA_MESSENGER_ROLES = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('supports mentionable groups CRUD, handle validation, duplicate handle 409, and member management', () => {
    const dir = mkdtempSync(join(tmpdir(), 'messenger-groups-store-'));
    const dbPath = join(dir, 'messenger.db');
    try {
      const s = new MessengerStore(dbPath, () => 1_700_000_000_000) as any;
      const human = { id: 'owner', kind: 'human' as const };
      const agent = { id: 'minho', kind: 'agent' as const };

      // Create group with initial members
      const created = s.createGroup(
        {
          handle: 'devteam',
          name: '개발팀',
          members: [{ member_id: 'minho', member_kind: 'agent' }],
        },
        human,
      );
      expect(created.handle).toBe('devteam');
      expect(created.name).toBe('개발팀');
      expect(created.members).toEqual([{ member_id: 'minho', member_kind: 'agent' }]);

      // Duplicate handle -> 409
      try {
        s.createGroup({ handle: 'devteam', name: '중복' }, human);
        expect.unreachable('Expected duplicate handle to throw 409');
      } catch (err: any) {
        expect(err.statusCode).toBe(409);
      }

      // Invalid handles rejected (everyone, 전체, spaces)
      for (const bad of ['everyone', '전체', 'bad handle', '']) {
        expect(() => s.createGroup({ handle: bad, name: '잘못된' }, human)).toThrow();
      }

      // Agent cannot mutate groups
      expect(() => s.createGroup({ handle: 'ops', name: '운영' }, agent)).toThrow();

      // Add & remove members
      s.addGroupMember(created.id, { member_id: 'jina', member_kind: 'agent' }, human);
      s.addGroupMember(created.id, { member_id: 'alice', member_kind: 'human' }, human);
      let listed = s.listGroups();
      expect(listed).toHaveLength(1);
      expect(listed[0].members).toHaveLength(3);

      // Update handle & name
      const updated = s.updateGroup(created.id, { handle: 'eng', name: '엔지니어링' }, human);
      expect(updated.handle).toBe('eng');
      expect(updated.name).toBe('엔지니어링');

      // Remove member
      s.removeGroupMember(created.id, 'alice', human);
      listed = s.listGroups();
      expect(listed[0].members.map((m: any) => m.member_id).sort()).toEqual(['jina', 'minho']);

      // Delete group removes group and its members
      s.deleteGroup(created.id, human);
      expect(s.listGroups()).toEqual([]);
      expect(s.db.prepare('SELECT * FROM messenger_group_members WHERE group_id = ?').all(created.id)).toEqual([]);
      s.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('migrates legacy messenger_groups schema and supports has_docs_box, visibility, and master_agent_id', () => {
    const dir = mkdtempSync(join(tmpdir(), 'messenger-groups-stage4-'));
    const dbPath = join(dir, 'messenger.db');
    try {
      // Simulate pre-Stage4 DB with legacy messenger_groups columns only
      const legacy = new DatabaseSync(dbPath);
      legacy.exec(`
        CREATE TABLE messenger_groups(
          id TEXT PRIMARY KEY,
          handle TEXT NOT NULL UNIQUE,
          name TEXT NOT NULL,
          created_by TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );
        INSERT INTO messenger_groups(id, handle, name, created_by, created_at)
        VALUES ('legacy-1', 'legacy', '레거시 그룹', 'owner', 1000);
      `);
      legacy.close();

      const s = new MessengerStore(dbPath);
      const human = { id: 'owner', kind: 'human' as const };
      const prevAdmins = process.env.NAIA_ADMIN_ACCOUNTS;
      process.env.NAIA_ADMIN_ACCOUNTS = 'owner';
      try {

      // Legacy row preserved with safe defaults
      const migrated = s.getGroup('legacy-1');
      expect(migrated).not.toBeNull();
      expect(migrated?.has_docs_box).toBe(false);
      expect(migrated?.visibility).toBe('open');
      expect(migrated?.master_agent_id).toBeNull();

      // Create with explicit Stage 4 fields
      const created = s.createGroup(
        {
          handle: 'admin',
          name: '행정',
          has_docs_box: true,
          visibility: 'restricted',
          master_agent_id: '  jina  ',
        } as any,
        human,
      );
      expect(created.has_docs_box).toBe(true);
      expect(created.visibility).toBe('restricted');
      expect(created.master_agent_id).toBe('jina');

      // listGroups also returns the fields
      const listed = s.listGroups();
      const adminRow = listed.find((g) => g.id === created.id);
      expect(adminRow?.has_docs_box).toBe(true);
      expect(adminRow?.visibility).toBe('restricted');
      expect(adminRow?.master_agent_id).toBe('jina');

      // Omitting fields on update preserves existing values
      const renamedOnly = s.updateGroup(created.id, { name: '행정-세무' }, human);
      expect(renamedOnly.has_docs_box).toBe(true);
      expect(renamedOnly.visibility).toBe('restricted');
      expect(renamedOnly.master_agent_id).toBe('jina');

      // Updating fields & clearing master_agent_id with empty string / null
      const cleared = s.updateGroup(
        created.id,
        { has_docs_box: false, visibility: 'open', master_agent_id: '   ' } as any,
        human,
      );
      expect(cleared.has_docs_box).toBe(false);
      expect(cleared.visibility).toBe('open');
      expect(cleared.master_agent_id).toBeNull();

      const reAssigned = s.updateGroup(created.id, { master_agent_id: 'alpha' } as any, human);
      expect(reAssigned.master_agent_id).toBe('alpha');
      const nulled = s.updateGroup(created.id, { master_agent_id: null } as any, human);
      expect(nulled.master_agent_id).toBeNull();

      // Invalid visibility rejected with 400
      expect(() =>
        s.createGroup({ handle: 'badvis', name: '잘못된가시성', visibility: 'secret' } as any, human),
      ).toThrow();
      expect(() =>
        s.updateGroup(created.id, { visibility: 'private' } as any, human),
      ).toThrow();

      s.close();
      } finally {
        if (prevAdmins === undefined) delete process.env.NAIA_ADMIN_ACCOUNTS;
        else process.env.NAIA_ADMIN_ACCOUNTS = prevAdmins;
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('deleteMessage immediately clears watch_state rows for the deleted message', () => {
    const dir = mkdtempSync(join(tmpdir(), 'messenger-del-watch-'));
    try {
      const s = new MessengerStore(join(dir, 'messenger.db'));
      const human = { id: 'owner', kind: 'human' as const };
      const msg = s.createMessage('업무-요청', human, '@jina 확인 부탁');
      s.db.prepare("INSERT INTO watch_state (message_id, target_id, stage, updated_at) VALUES (?, ?, 'alert30', ?)").run(msg.id, 'jina', s.now());
      expect(s.db.prepare('SELECT * FROM watch_state WHERE message_id = ?').all(msg.id)).toHaveLength(1);
      s.deleteMessage(human, msg.id);
      expect(s.db.prepare('SELECT * FROM watch_state WHERE message_id = ?').all(msg.id)).toHaveLength(0);
      s.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('creates manual channel threads, lists only explicitly titled threads (excluding legacy replies), and validates DM/title', () => {
    const dir = mkdtempSync(join(tmpdir(), 'messenger-ch-threads-'));
    try {
      const s = new MessengerStore(join(dir, 'messenger.db'));
      const human = { id: 'owner', kind: 'human' as const };
      const { message: manualRoot, thread } = s.createChannelThread('자유', human, {
        title: '배포 체크리스트',
        body: '오늘 배포 항목 정리',
      });
      expect(manualRoot.thread_title).toBe('배포 체크리스트');
      expect(manualRoot.thread_root_id).toBeNull();
      expect(thread.title).toBe('배포 체크리스트');
      expect(thread.reply_count).toBe(0);

      // Reply inside the explicit manual thread updates reply_count and last_activity_at
      const manualReply = s.createMessage('자유', human, '체크리스트 1번 완료', undefined, false, { threadRootId: manualRoot.id });

      // Legacy/migrated reply chain (thread_root_id set on reply, but root has thread_title = NULL)
      const regularMsg = s.createMessage('자유', human, '일반 글에서 시작된 레거시 답글');
      s.createMessage('자유', human, '첫 번째 레거시 답글', undefined, false, { threadRootId: regularMsg.id });

      const listed = s.listChannelThreads(human, '자유');
      expect(listed.map((t) => t.id)).toEqual([manualRoot.id]);
      const manualEntry = listed[0]!;
      expect(manualEntry.title).toBe('배포 체크리스트');
      expect(manualEntry.reply_count).toBe(1);
      expect(manualEntry.last_activity_at).toBe(manualReply.created_at);

      const allAccessible = s.listAccessibleThreads(human);
      expect(allAccessible.map((t) => t.id)).toEqual([manualRoot.id]);

      // Reject empty and >120 char titles
      expect(() => s.createChannelThread('자유', human, { title: '   ' })).toThrow();
      expect(() => s.createChannelThread('자유', human, { title: 'a'.repeat(121) })).toThrow();

      // Reject DM channel
      const dm = s.openOrCreateDm(human, 'jina', 'agent');
      expect(() => s.createChannelThread(dm.id, human, { title: 'DM 스레드' })).toThrow();

      s.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('supports channel category migration, CRUD, trim/null normalization, and 40-char validation', () => {
    const dir = mkdtempSync(join(tmpdir(), 'messenger-cat-store-'));
    const dbPath = join(dir, 'messenger.db');
    try {
      const store = new MessengerStore(dbPath);
      const human = { id: 'owner', kind: 'human' as const };
      const chCols = store.db.prepare('PRAGMA table_info(channels)').all() as Array<{ name: string }>;
      expect(chCols.some((c) => c.name === 'category')).toBe(true);

      const created = (store as any).createChannel({ id: 'cat-ch', name: '개발채널', category: '  프로젝트  ' }, human);
      expect(created.category).toBe('프로젝트');

      const listed = store.channels(human) as any[];
      expect(listed.find((c) => c.id === 'cat-ch')?.category).toBe('프로젝트');

      const updated = (store as any).updateChannel('cat-ch', { category: '   ' }, human);
      expect(updated.category).toBeNull();

      expect(() => (store as any).createChannel({ id: 'cat-too-long', name: '긴카테고리', category: 'a'.repeat(41) }, human)).toThrow();
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('supports per-thread owner_agent_id migration, creation, update, and listing', () => {
    const previous = process.env.NAIA_MESSENGER_ROLES;
    process.env.NAIA_MESSENGER_ROLES = 'minho:민호,jina:지나';
    const dir = mkdtempSync(join(tmpdir(), 'messenger-thread-owner-'));
    const dbPath = join(dir, 'messenger.db');
    try {
      const store = new MessengerStore(dbPath);
      const human = { id: 'owner', kind: 'human' as const };
      const msgCols = store.db.prepare('PRAGMA table_info(messages)').all() as Array<{ name: string }>;
      expect(msgCols.some((c) => c.name === 'thread_owner_agent_id')).toBe(true);

      const { thread } = (store as any).createChannelThread('자유', human, {
        title: '디자인 리뷰',
        body: '시안 확인 부탁합니다',
        owner_agent_id: 'jina',
      });
      expect(thread.owner_agent_id).toBe('jina');

      const chThreads = store.listChannelThreads(human, '자유') as any[];
      expect(chThreads.find((t) => t.id === thread.id)?.owner_agent_id).toBe('jina');

      const updated = (store as any).updateChannelThread('자유', thread.id, { owner_agent_id: 'minho' }, human);
      expect(updated.owner_agent_id).toBe('minho');

      const cleared = (store as any).updateChannelThread('자유', thread.id, { owner_agent_id: '' }, human);
      expect(cleared.owner_agent_id).toBeNull();

      expect(() => (store as any).createChannelThread('자유', human, { title: '잘못된담당', owner_agent_id: 'invalid-role' })).toThrow();
      store.close();
    } finally {
      process.env.NAIA_MESSENGER_ROLES = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('migrates sort_order, orders channels by sort_order ASC, and validates reorderChannels', () => {
    const dir = mkdtempSync(join(tmpdir(), 'messenger-sort-order-'));
    const dbPath = join(dir, 'messenger.db');
    try {
      const store = new MessengerStore(dbPath);
      const human = { id: 'owner', kind: 'human' as const };
      const agent = { id: 'naia', kind: 'agent' as const };

      const chCols = store.db.prepare('PRAGMA table_info(channels)').all() as Array<{ name: string }>;
      expect(chCols.some((c) => c.name === 'sort_order')).toBe(true);

      const initial = store.channels(human).filter((c: any) => c.kind !== 'dm');
      expect(initial.length).toBeGreaterThanOrEqual(3);
      expect(typeof (initial[0] as any).sort_order).toBe('number');

      const created = store.createChannel({ name: '새채널' }, human);
      const afterCreate = store.channels(human).filter((c: any) => c.kind !== 'dm');
      expect(afterCreate[afterCreate.length - 1].id).toBe(created.id);

      const reversedIds = [...afterCreate.map((c: any) => c.id)].reverse();
      const reordered = (store as any).reorderChannels(human, reversedIds);
      const reorderedNonDm = reordered.filter((c: any) => c.kind !== 'dm');
      expect(reorderedNonDm.map((c: any) => c.id)).toEqual(reversedIds);
      expect(reorderedNonDm.map((c: any) => c.sort_order)).toEqual(reversedIds.map((_, i) => i));

      // Non-human actor rejected (403)
      expect(() => (store as any).reorderChannels(agent, reversedIds)).toThrow();
      // Empty / non-array / duplicate / unknown / DM rejected (400)
      expect(() => (store as any).reorderChannels(human, [])).toThrow();
      expect(() => (store as any).reorderChannels(human, 'bad')).toThrow();
      expect(() => (store as any).reorderChannels(human, [reversedIds[0], reversedIds[0]])).toThrow();
      expect(() => (store as any).reorderChannels(human, ['non-existent-ch'])).toThrow();
      const dm = store.channels(human).find((c: any) => c.kind === 'dm');
      expect(dm).toBeTruthy();
      expect(() => (store as any).reorderChannels(human, [dm.id])).toThrow();

      store.close();

      // Reopen DB to verify persistence
      const reopened = new MessengerStore(dbPath);
      const persisted = reopened.channels(human).filter((c: any) => c.kind !== 'dm');
      expect(persisted.map((c: any) => c.id)).toEqual(reversedIds);
      reopened.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('deletes channels safely with FK cleanup and rejects DM/non-admin', () => {
    const dir = mkdtempSync(join(tmpdir(), 'msg-del-ch-'));
    const dbPath = join(dir, 'messenger.db');
    try {
      const store = new MessengerStore(dbPath);
      const admin = { id: 'owner', kind: 'human' as const };
      const other = { id: 'bob', kind: 'human' as const };
      const agent = { id: 'naia', kind: 'agent' as const };

      const ch = store.createChannel({ id: 'temp-room', name: '임시방', visibility: 'public' }, admin);
      const root = store.createMessage(ch.id, admin, '루트 메시지 @naia');
      const reply = store.createMessage(ch.id, admin, '답글 메시지', root.id, false, { threadRootId: root.id });
      store.db.prepare('INSERT INTO reactions(message_id, author_id, author_kind, emoji) VALUES (?,?,?,?)').run(root.id, admin.id, admin.kind, '👍');
      store.pinMessage(admin, ch.id, root.id);
      store.markRead(ch.id, admin, reply.id);
      store.db.prepare('INSERT INTO watch_state(message_id, target_id, stage, updated_at) VALUES (?,?,?,?)').run(root.id, 'naia', 'reminded', Date.now());

      // Non-admin / agent rejected (403)
      expect(() => (store as any).deleteChannel(other, ch.id)).toThrow(/admin/i);
      expect(() => (store as any).deleteChannel(agent, ch.id)).toThrow(/admin/i);

      // DM channel rejected (400)
      const dm = store.channels(admin).find((c: any) => c.kind === 'dm');
      expect(dm).toBeTruthy();
      expect(() => (store as any).deleteChannel(admin, dm.id)).toThrow(/DM/i);

      // Admin soft-deletes channel cleanly without FK errors, preserving rows for audit
      const res = (store as any).deleteChannel(admin, ch.id);
      expect(res).toEqual({ id: ch.id });
      expect(store.channels(admin).some((c: any) => c.id === ch.id)).toBe(false);
      expect(store.canAccess(ch.id, admin)).toBe(false);
      const chRow = store.db.prepare('SELECT deleted_at, deleted_by FROM channels WHERE id=?').get(ch.id) as any;
      expect(chRow?.deleted_at).toBeTruthy();
      expect(chRow?.deleted_by).toBe(admin.id);
      expect(store.db.prepare('SELECT count(*) AS n FROM messages WHERE channel_id=? AND deleted_at IS NOT NULL').get(ch.id)).toEqual({ n: 2 });
      expect(store.db.prepare('SELECT count(*) AS n FROM watch_state WHERE message_id=?').get(root.id)).toEqual({ n: 0 });
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('renames and soft-deletes channel threads with watch_state cleanup', () => {
    const dir = mkdtempSync(join(tmpdir(), 'msg-del-th-'));
    const dbPath = join(dir, 'messenger.db');
    try {
      const store = new MessengerStore(dbPath);
      const human = { id: 'owner', kind: 'human' as const };
      const agent = { id: 'naia', kind: 'agent' as const };

      const ch = store.createChannel({ id: 'th-room', name: '스레드방', visibility: 'public' }, human);
      const { thread, message: root } = store.createChannelThread(ch.id, human, { title: '초기 제목', body: '본문' });
      const reply = store.createMessage(ch.id, human, '스레드 답글', root.id, false, { threadRootId: root.id });
      store.db.prepare('INSERT INTO watch_state(message_id, target_id, stage, updated_at) VALUES (?,?,?,?)').run(root.id, 'naia', 'reminded', Date.now());
      store.db.prepare('INSERT INTO watch_state(message_id, target_id, stage, updated_at) VALUES (?,?,?,?)').run(reply.id, 'naia', 'reminded', Date.now());

      // Rename thread
      const renamed = store.updateChannelThread(ch.id, thread.id, { title: '  변경된 제목  ' }, human);
      expect(renamed.title).toBe('변경된 제목');
      expect(() => store.updateChannelThread(ch.id, thread.id, { title: '   ' }, human)).toThrow();
      expect(() => store.updateChannelThread(ch.id, thread.id, { title: 'a'.repeat(121) }, human)).toThrow();

      // Agent cannot delete thread (403)
      expect(() => (store as any).deleteChannelThread(agent, ch.id, thread.id)).toThrow();

      // Human deletes thread
      const deleted = (store as any).deleteChannelThread(human, ch.id, thread.id);
      expect(deleted).toEqual({ id: thread.id, channel_id: ch.id });
      expect(store.listChannelThreads(human, ch.id).some((t: any) => t.id === thread.id)).toBe(false);
      const rootRow = store.db.prepare('SELECT deleted_at FROM messages WHERE id=?').get(root.id) as any;
      const replyRow = store.db.prepare('SELECT deleted_at FROM messages WHERE id=?').get(reply.id) as any;
      expect(rootRow?.deleted_at).toBeTruthy();
      expect(replyRow?.deleted_at).toBeTruthy();
      expect(store.db.prepare('SELECT count(*) AS n FROM watch_state WHERE message_id IN (?,?)').get(root.id, reply.id)).toEqual({ n: 0 });
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('threadMessages returns root and replies even when root is outside latest 50 channel messages, and enforces 403/404', () => {
    const dir = mkdtempSync(join(tmpdir(), 'msg-th-msgs-'));
    const dbPath = join(dir, 'messenger.db');
    try {
      const store = new MessengerStore(dbPath);
      const human = { id: 'owner', kind: 'human' as const };
      const outsider = { id: 'outsider', kind: 'human' as const };
      const pub = store.createChannel({ id: 'busy-ch', name: '바쁜채널', visibility: 'public' }, human);
      const priv = store.createChannel({ id: 'priv-ch', name: '비공개채널', visibility: 'private' }, human);

      const { message: root } = store.createChannelThread(pub.id, human, { title: '오래된 스레드', body: '루트 글' });
      const r1 = store.createMessage(pub.id, human, '첫 답글', root.id, false, { threadRootId: root.id });
      const r2 = store.createMessage(pub.id, human, '둘째 답글', root.id, false, { threadRootId: root.id });
      const rDeleted = store.createMessage(pub.id, human, '삭제될 답글', root.id, false, { threadRootId: root.id });
      store.deleteMessage(human, rDeleted.id);

      // Push root outside the latest 50 messages
      for (let i = 0; i < 60; i++) {
        store.createMessage(pub.id, human, `채널 메시지 ${i}`);
      }
      const recent50 = store.messages(pub.id, human, undefined, 50);
      expect(recent50.some((m) => m.id === root.id)).toBe(false);

      const res = (store as any).threadMessages(pub.id, root.id, human);
      expect(res.root.id).toBe(root.id);
      expect(res.root.thread_title).toBe('오래된 스레드');
      expect(res.messages.map((m: any) => m.id)).toEqual([r1.id, r2.id]);

      // Private channel access check -> 403
      const { message: privRoot } = store.createChannelThread(priv.id, human, { title: '비밀 스레드', body: '비밀' });
      let err403: any;
      try {
        (store as any).threadMessages(priv.id, privRoot.id, outsider);
      } catch (e) {
        err403 = e;
      }
      expect(err403?.statusCode).toBe(403);

      // Missing root -> 404
      let err404Missing: any;
      try {
        (store as any).threadMessages(pub.id, 'nonexistent-root-id', human);
      } catch (e) {
        err404Missing = e;
      }
      expect(err404Missing?.statusCode).toBe(404);

      // Deleted root -> 404
      store.deleteChannelThread(human, pub.id, root.id);
      let err404Deleted: any;
      try {
        (store as any).threadMessages(pub.id, root.id, human);
      } catch (e) {
        err404Deleted = e;
      }
      expect(err404Deleted?.statusCode).toBe(404);

      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('separates channel unread from thread unread and persists markThreadRead across reopen', () => {
    const dir = mkdtempSync(join(tmpdir(), 'msg-th-unread-'));
    const dbPath = join(dir, 'messenger.db');
    try {
      const store = new MessengerStore(dbPath);
      const human = { id: 'owner', kind: 'human' as const };
      const agent = { id: 'naia', kind: 'agent' as const };
      const ch = store.createChannel({ id: 'th-unread-ch', name: '스레드미읽음', visibility: 'public' }, human);

      // Human creates a titled thread and marks the channel read up to the root message
      const { message: root } = store.createChannelThread(ch.id, human, { title: '긴급 이슈', body: '루트' });
      store.markRead(ch.id, human, root.id);

      // Agent posts a reply inside the thread
      const reply1 = store.createMessage(ch.id, agent, '스레드 답글 1', root.id, false, { threadRootId: root.id });

      // Parent channel unread MUST stay 0 (thread replies must not inflate channel unread)
      const chRow = store.channels(human).find((c: any) => c.id === ch.id) as any;
      expect(chRow?.unread).toBe(0);

      // Thread listing MUST report unread === 1 for the thread
      const chThreads = store.listChannelThreads(human, ch.id) as any[];
      expect(chThreads.find((t) => t.id === root.id)?.unread).toBe(1);
      const allThreads = store.listAccessibleThreads(human) as any[];
      expect(allThreads.find((t) => t.id === root.id)?.unread).toBe(1);

      // markThreadRead persists unread === 0 even after reopening the DB
      (store as any).markThreadRead(ch.id, root.id, human, reply1.id);
      expect((store.listChannelThreads(human, ch.id) as any[]).find((t) => t.id === root.id)?.unread).toBe(0);
      store.close();

      const reopened = new MessengerStore(dbPath);
      expect((reopened.listChannelThreads(human, ch.id) as any[]).find((t) => t.id === root.id)?.unread).toBe(0);
      expect((reopened.listAccessibleThreads(human) as any[]).find((t) => t.id === root.id)?.unread).toBe(0);
      reopened.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('listMentions respects thread_read_cursors so thread mentions become read after markThreadRead even when channel read_cursors stays behind', () => {
    const dir = mkdtempSync(join(tmpdir(), 'msg-th-mention-'));
    const dbPath = join(dir, 'messenger.db');
    try {
      const store = new MessengerStore(dbPath);
      const human = { id: 'owner', kind: 'human' as const };
      const agent = { id: 'naia', kind: 'agent' as const };
      const ch = store.createChannel({ id: 'th-mention-ch', name: '스레드멘션', visibility: 'public' }, human);

      // Human creates a thread and marks the channel read up to root
      const { message: root } = store.createChannelThread(ch.id, human, { title: '멘션 스레드', body: '루트' });
      store.markRead(ch.id, human, root.id);

      // Agent mentions human inside the thread
      const reply1 = store.createMessage(ch.id, agent, '@owner 스레드 확인 부탁드립니다', root.id, false, { threadRootId: root.id });

      // Before markThreadRead: mention is unread and included in unreadOnly: true
      const unreadBefore = store.listMentions(human, { unreadOnly: true });
      expect(unreadBefore).toHaveLength(1);
      expect(unreadBefore[0].message_id).toBe(reply1.id);
      expect(unreadBefore[0].unread).toBe(true);
      const allBefore = store.listMentions(human, { unreadOnly: false });
      expect(allBefore.find((m) => m.message_id === reply1.id)?.unread).toBe(true);

      // After markThreadRead (channel read_cursors remains at root.id): mention is read
      store.markThreadRead(ch.id, root.id, human, reply1.id);
      expect(store.listMentions(human, { unreadOnly: true })).toHaveLength(0);
      const allAfter = store.listMentions(human, { unreadOnly: false });
      expect(allAfter.find((m) => m.message_id === reply1.id)?.unread).toBe(false);
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('immutable soft-delete audit preservation', () => {
    it('deleteMessage preserves original body in SQLite with deleted_at/deleted_by while masking general reads and excluding search', () => {
      const s = store();
      const admin = { id: 'admin-1', kind: 'human' as const };
      const member = { id: 'member-1', kind: 'human' as const };
      const ch = s.createChannel({ id: 'audit-msg-ch', name: '감사방', visibility: 'public' }, admin);
      const originalBody = '결정 근거 원문: 예산 1,000만원 승인 요청';
      const msg = s.createMessage(ch.id, member, originalBody);

      const deleted = s.deleteMessage(admin, msg.id);
      expect(deleted.deleted_at).toBeTruthy();
      expect(deleted.body).toBe('');

      // General message() and messages() mask body as ''
      expect(s.message(msg.id, admin)?.body).toBe('');
      expect(s.messages(ch.id, admin).find((m) => m.id === msg.id)?.body).toBe('');
      // Search excludes soft-deleted message
      expect(s.searchMessages(admin, { query: '1,000만원' })).toHaveLength(0);

      // Raw SQLite row preserves original body + deleted_at + deleted_by
      const raw = s.db.prepare('SELECT body, deleted_at, deleted_by FROM messages WHERE id=?').get(msg.id) as any;
      expect(raw.body).toBe(originalBody);
      expect(raw.deleted_at).toBeTruthy();
      expect(raw.deleted_by).toBe(admin.id);

      // Audit helper returns original body + deletion metadata
      const audit = (s as any).getMessageAuditRecord(msg.id);
      expect(audit).toMatchObject({
        id: msg.id,
        channel_id: ch.id,
        body: originalBody,
        deleted_by: admin.id,
      });
      expect(audit.deleted_at).toBeTruthy();

      const deletedList = (s as any).listDeletedMessagesForAudit({ channelId: ch.id });
      expect(deletedList.some((r: any) => r.id === msg.id && r.body === originalBody && r.deleted_by === admin.id)).toBe(true);
    });

    it('deleteChannelThread preserves original root and reply bodies in SQLite with deleted_by', () => {
      const s = store();
      const human = { id: 'owner-1', kind: 'human' as const };
      const ch = s.createChannel({ id: 'audit-th-ch', name: '스레드감사방', visibility: 'public' }, human);
      const { message: root } = s.createChannelThread(ch.id, human, { title: '계약 검토', body: '루트 원본 내용' });
      const reply = s.createMessage(ch.id, human, '답글 원본 내용', root.id, false, { threadRootId: root.id });

      s.deleteChannelThread(human, ch.id, root.id);

      const rawRoot = s.db.prepare('SELECT body, deleted_at, deleted_by FROM messages WHERE id=?').get(root.id) as any;
      const rawReply = s.db.prepare('SELECT body, deleted_at, deleted_by FROM messages WHERE id=?').get(reply.id) as any;
      expect(rawRoot.body).toBe('루트 원본 내용');
      expect(rawRoot.deleted_at).toBeTruthy();
      expect(rawRoot.deleted_by).toBe(human.id);
      expect(rawReply.body).toBe('답글 원본 내용');
      expect(rawReply.deleted_at).toBeTruthy();
      expect(rawReply.deleted_by).toBe(human.id);

      // General reads mask body and hide thread
      expect(s.message(root.id, human)?.body).toBe('');
      expect(s.message(reply.id, human)?.body).toBe('');
      expect(s.listChannelThreads(human, ch.id)).toHaveLength(0);
      expect(s.searchMessages(human, { query: '원본 내용' })).toHaveLength(0);
    });

    it('invalidates linked approvals when deleting a channel thread or channel', () => {
      const s = store();
      const human = { id: 'owner-approval-delete', kind: 'human' as const };
      const ch = s.createChannel({ id: 'approval-delete-thread', name: '승인 삭제', visibility: 'public' }, human);
      const { message: form } = s.createChannelThread(ch.id, human, { title: 'P0 승인 요청', body: 'P0 card approval' });
      s.db.prepare('INSERT INTO approvals(message_id,plan_code,step_code,status,decided_by,decided_at) VALUES (?,?,?,?,?,?)').run(form.id, 'PLAN-DELETE', 'STEP-DELETE', 'approved', human.id, Date.now());
      s.deleteChannelThread(human, ch.id, form.id);
      expect((s.db.prepare('SELECT status FROM approvals WHERE message_id=?').get(form.id) as any)?.status).toBe('invalidated_by_delete');

      const ch2 = s.createChannel({ id: 'approval-delete-channel', name: '승인 채널 삭제', visibility: 'public' }, human);
      const msg2 = s.createMessage(ch2.id, human, 'P0 form');
      s.db.prepare('INSERT INTO approvals(message_id,plan_code,step_code,status,decided_by,decided_at) VALUES (?,?,?,?,?,?)').run(msg2.id, 'PLAN-DELETE2', 'STEP-DELETE2', 'approved', human.id, Date.now());
      s.deleteChannel(human, ch2.id);
      expect((s.db.prepare('SELECT status FROM approvals WHERE message_id=?').get(msg2.id) as any)?.status).toBe('invalidated_by_delete');
      stores.splice(stores.indexOf(s), 1);
      s.close();
    });

    it('deleteChannel soft-hides channel and preserves channel/message rows and original body for audit', () => {
      const s = store();
      const admin = { id: 'admin-ch', kind: 'human' as const };
      const ch = s.createChannel({ id: 'audit-del-ch', name: '폐쇄채널', visibility: 'public' }, admin);
      const { message: root } = s.createChannelThread(ch.id, admin, { title: '중요 안건', body: '채널 삭제 전 중요 기록' });
      const reply = s.createMessage(ch.id, admin, '채널 삭제 전 답글 기록', root.id, false, { threadRootId: root.id });

      s.deleteChannel(admin, ch.id);

      // Hidden from normal channel/thread/search queries
      expect(s.channels(admin).some((c: any) => c.id === ch.id)).toBe(false);
      expect((s as any).listChannels(admin).some((c: any) => c.id === ch.id)).toBe(false);
      expect((s as any).getChannel(ch.id)).toBeNull();
      expect(s.canAccess(ch.id, admin)).toBe(false);
      expect(s.searchMessages(admin, { query: '채널 삭제 전' })).toHaveLength(0);
      expect(s.listAccessibleThreads(admin).some((t) => t.channel_id === ch.id)).toBe(false);

      // Preserved in SQLite with deleted_at/deleted_by and original bodies
      const chRow = s.db.prepare('SELECT id, deleted_at, deleted_by FROM channels WHERE id=?').get(ch.id) as any;
      expect(chRow?.deleted_at).toBeTruthy();
      expect(chRow?.deleted_by).toBe(admin.id);

      const rawRoot = s.db.prepare('SELECT body, deleted_at, deleted_by FROM messages WHERE id=?').get(root.id) as any;
      const rawReply = s.db.prepare('SELECT body, deleted_at, deleted_by FROM messages WHERE id=?').get(reply.id) as any;
      expect(rawRoot.body).toBe('채널 삭제 전 중요 기록');
      expect(rawRoot.deleted_at).toBeTruthy();
      expect(rawRoot.deleted_by).toBe(admin.id);
      expect(rawReply.body).toBe('채널 삭제 전 답글 기록');
      expect(rawReply.deleted_at).toBeTruthy();
      expect(rawReply.deleted_by).toBe(admin.id);

      // Audit helper sees both message and channel deletion metadata
      const audit = (s as any).getMessageAuditRecord(root.id);
      expect(audit.body).toBe('채널 삭제 전 중요 기록');
      expect(audit.channel_deleted_at).toBeTruthy();
      expect(audit.channel_deleted_by).toBe(admin.id);
    });

    it('migrates legacy SQLite DB without messages.deleted_by or channels.deleted_at/deleted_by without data loss', () => {
      const dir = mkdtempSync(join(tmpdir(), 'msg-mig-softdel-'));
      const dbPath = join(dir, 'messenger.db');
      try {
        const legacy = new DatabaseSync(dbPath);
        legacy.exec(`
          CREATE TABLE channels(id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, visibility TEXT NOT NULL DEFAULT 'public', owner_agent_id TEXT, created_at INTEGER NOT NULL);
          CREATE TABLE channel_members(channel_id TEXT NOT NULL REFERENCES channels(id), member_id TEXT NOT NULL, member_kind TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'member', added_at INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(channel_id,member_id,member_kind));
          CREATE TABLE messages(id TEXT PRIMARY KEY, channel_id TEXT NOT NULL REFERENCES channels(id), author_id TEXT NOT NULL, author_kind TEXT NOT NULL, body TEXT NOT NULL, reply_to_id TEXT, thread_root_id TEXT, created_at INTEGER NOT NULL, edited_at INTEGER, deleted_at INTEGER);
        `);
        legacy.prepare("INSERT INTO channels(id,name,kind,visibility,created_at) VALUES ('legacy-ch','레거시','channel','public',1000)").run();
        legacy.prepare("INSERT INTO messages(id,channel_id,author_id,author_kind,body,created_at) VALUES ('m-legacy','legacy-ch','u1','human','레거시 원문',1000)").run();
        legacy.close();

        const upgraded = new MessengerStore(dbPath);
        const msgCols = upgraded.db.prepare('PRAGMA table_info(messages)').all().map((c: any) => c.name);
        const chCols = upgraded.db.prepare('PRAGMA table_info(channels)').all().map((c: any) => c.name);
        expect(msgCols).toContain('deleted_by');
        expect(chCols).toContain('deleted_at');
        expect(chCols).toContain('deleted_by');
        expect(upgraded.message('m-legacy', { id: 'u1', kind: 'human' })?.body).toBe('레거시 원문');
        upgraded.close();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});
