import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { MessengerStore } from '../src/messenger-store.js'
import { MessengerWatch, type MessengerWatchOptions } from '../src/messenger-watch.js'

// Paused-duty regression suite (DESIGN-v3 §2.1#5 H4): a role with
// `status === "paused"` must never be woken through any of the 6 dispatch
// paths, never be rerouted (DM), and never lose its watch_state row on tick.
process.env.NAIA_MESSENGER_ROLES = 'minho:민호,jina:지나,naia:나이아,alpha:알파'

const cleanups: (() => void)[] = []
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup() })

function setup(options?: MessengerWatchOptions) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'messenger-watch-paused-'))
  let time = Date.UTC(2026, 10, 8)
  const now = () => time
  const store = new MessengerStore(path.join(root, 'messenger.db'), now)
  cleanups.push(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }) })
  const spool = path.join(root, 'spool')
  const watch = new MessengerWatch(store, spool, now, 'http://localhost:3242', options)
  const post = (body = '@alpha 확인 부탁', author = { id: 'owner', kind: 'human' as 'human' | 'agent' }, reply?: string, channel = '업무-요청') => {
    const message = store.createMessage(channel, author, body, reply)
    watch.onMessage(message)
    return message
  }
  const roleNames = (id: string) => {
    try {
      return fs.readdirSync(spool)
        .filter(name => name.includes(`-${id}-`))
        .map(name => name.replace(/^.*-route-/, '').replace(/\.json$/, ''))
        .sort()
    } catch { return [] as string[] }
  }
  const watchTargets = (id: string) =>
    (store.db.prepare('SELECT target_id FROM watch_state WHERE message_id=? ORDER BY target_id').all(id) as Array<{ target_id: string }>)
      .map(row => row.target_id)
  return { root, spool, store, watch, post, roleNames, watchTargets, advance: (ms: number) => { time += ms }, now }
}

const human = { id: 'owner', kind: 'human' as const }

describe('paused role wake-producer block (H4)', () => {
  it('(a) partner woken -> channel owner NOT double-woken', () => {
    const s = setup()
    ;(s.store as any).createChannel({ id: 'req', name: '업무-요청', visibility: 'public', owner_agent_id: 'minho' }, human)
    s.post('메일 보낼까요?', { id: 'alpha', kind: 'agent' }, undefined, 'req')
    const m = s.post('아까 승인 눌렀는데', human, undefined, 'req')
    expect(s.roleNames(m.id)).toEqual(['alpha'])
    expect(s.watchTargets(m.id)).toEqual(['alpha'])
  })

  it('(b) paused owner skipped -> live fallback owner woken', () => {
    const s = setup({ roleStatus: { naia: 'paused' }, channelFallbackOwners: { 'own-b': ['jina'] } })
    ;(s.store as any).createChannel({ id: 'own-b', name: '나이야채널', visibility: 'public', owner_agent_id: 'naia' }, human)
    const m = s.post('오늘 일정 확인 부탁합니다', human, undefined, 'own-b')
    expect(s.roleNames(m.id)).toEqual(['jina'])
    expect(s.watchTargets(m.id)).toEqual(['jina'])
  })

  it('(c) paused recent agent skipped -> earlier live partner woken', () => {
    const s = setup({ roleStatus: { naia: 'paused' } })
    ;(s.store as any).createChannel({ id: 'conv', name: '대화', visibility: 'public' }, human)
    s.post('먼저 온 글', { id: 'alpha', kind: 'agent' }, undefined, 'conv')
    s.post('나중에 온 글', { id: 'naia', kind: 'agent' }, undefined, 'conv')
    const m = s.post('이어서 확인 부탁', human, undefined, 'conv')
    expect(s.roleNames(m.id)).toEqual(['alpha'])
    expect(s.watchTargets(m.id)).toEqual(['alpha'])
  })

  it('(d) paused explicit mention -> 1h-cooldown system notice + 0 wake', () => {
    const s = setup({ roleStatus: { naia: 'paused' }, rolePausedReason: { naia: '정기 점검' } })
    const m1 = s.post('@naia 확인 부탁합니다', human)
    expect(s.roleNames(m1.id)).toEqual([])
    expect(s.watchTargets(m1.id)).toEqual([])
    expect(s.watch.pausedNotices).toHaveLength(1)
    expect(s.watch.pausedNotices[0]).toEqual(expect.objectContaining({ targetRoleId: 'naia' }))
    expect(s.watch.pausedNotices[0].body).toContain('멈춤 상태')
    expect(s.watch.pausedNotices[0].body).toContain('정기 점검')

    // Same mention inside the cooldown posts no second notice and still wakes nothing.
    const m2 = s.post('@naia 다시 확인 부탁합니다', human)
    expect(s.roleNames(m2.id)).toEqual([])
    expect(s.watch.pausedNotices).toHaveLength(1)

    // After the cooldown the notice fires again, still with 0 wake.
    s.advance(61 * 60_000)
    const m3 = s.post('@naia 세 번째 확인 부탁합니다', human)
    expect(s.roleNames(m3.id)).toEqual([])
    expect(s.watch.pausedNotices).toHaveLength(2)
  })

  it('(d2) paused mention in a private channel without membership posts no notice', () => {
    const s = setup({ roleStatus: { naia: 'paused' } })
    ;(s.store as any).createChannel({ id: 'priv-p', name: '비공개', visibility: 'private' }, human)
    const m = s.post('@naia 확인 부탁합니다', human, undefined, 'priv-p')
    expect(s.roleNames(m.id)).toEqual([])
    expect(s.watchTargets(m.id)).toEqual([])
    expect(s.watch.pausedNotices).toEqual([])
  })

  it('(c2) paused human mention is skipped and the scan continues to an earlier live partner', () => {
    const s = setup({ roleStatus: { naia: 'paused' } })
    ;(s.store as any).createChannel({ id: 'conv2', name: '대화2', visibility: 'public', owner_agent_id: 'minho' }, human)
    s.post('@alpha 먼저 확인', human, undefined, 'conv2')
    s.post('@naia 이어서 확인', human, undefined, 'conv2')
    const m = s.post('마지막으로 부탁', human, undefined, 'conv2')
    expect(s.roleNames(m.id)).toEqual(['alpha'])
    expect(s.watchTargets(m.id)).toEqual(['alpha'])
  })

  it('(e) paused DM held, NOT rerouted to minho/default fallback', () => {
    const previous = process.env.NAIA_MESSENGER_ROLES
    process.env.NAIA_MESSENGER_ROLES = 'minho:민호,jina:지나'
    try {
      const s = setup({ roleStatus: { jina: 'paused' }, defaultFallbackRole: 'minho' })
      s.store.channels(human)
      const dm = 'dm:owner:jina'
      const m1 = s.post('안녕하세요 확인 부탁합니다', human, undefined, dm)
      expect(s.roleNames(m1.id)).toEqual([])
      expect(s.watchTargets(m1.id)).toEqual([])
      const m2 = s.post('@지나 안녕하세요', human, undefined, dm)
      expect(s.roleNames(m2.id)).toEqual([])
      expect(s.watchTargets(m2.id)).toEqual([])
      // Held with a notice, but minho (the default fallback) is never woken for a DM.
      expect(s.watch.pausedNotices.filter(notice => notice.targetRoleId === 'jina')).toHaveLength(1)
    } finally { process.env.NAIA_MESSENGER_ROLES = previous }
  })

  it('(f) tick() on paused watch_state -> 0 rewoke10/alert30 and row retained', () => {
    const s = setup()
    ;(s.store as any).createChannel({ id: 'req', name: '업무-요청', visibility: 'public', owner_agent_id: 'minho' }, human)
    const message = s.post('@minho 확인 부탁합니다', human, undefined, 'req')
    expect(s.roleNames(message.id)).toEqual(['minho'])
    expect(s.watchTargets(message.id)).toEqual(['minho'])

    // minho pauses after the watch row exists: the same store, a paused-duty watcher.
    const paused = new MessengerWatch(s.store, s.spool, s.now, 'http://localhost:3242', { roleStatus: { minho: 'paused' } })
    s.advance(600_000)
    paused.tick()
    expect(s.roleNames(message.id)).toEqual(['minho'])
    expect(s.store.db.prepare('SELECT stage FROM watch_state WHERE message_id=? AND target_id=?').get(message.id, 'minho'))
      .toEqual({ stage: 'none' })
    s.advance(1_200_000)
    paused.tick()
    expect(s.store.eventsAfter(0)).toEqual([])
    expect(s.store.db.prepare('SELECT stage FROM watch_state WHERE message_id=? AND target_id=?').get(message.id, 'minho'))
      .toEqual({ stage: 'none' })
  })

  it('(g) all owners paused -> default fallback gets the channel post (DMs excluded)', () => {
    const s = setup({ roleStatus: { naia: 'paused' }, defaultFallbackRole: 'minho' })
    ;(s.store as any).createChannel({ id: 'own-c', name: '나이야채널', visibility: 'public', owner_agent_id: 'naia' }, human)
    const m = s.post('오늘 일정 확인 부탁합니다', human, undefined, 'own-c')
    expect(s.roleNames(m.id)).toEqual(['minho'])
    expect(s.watchTargets(m.id)).toEqual(['minho'])
  })

  it('(g2) default fallback is batched per channel: burst posts wake once per window', () => {
    const s = setup({ roleStatus: { naia: 'paused' }, defaultFallbackRole: 'minho', fallbackCooldownMs: 5 * 60_000 })
    ;(s.store as any).createChannel({ id: 'own-d', name: '나이야채널', visibility: 'public', owner_agent_id: 'naia' }, human)
    const m1 = s.post('첫 번째 글', human, undefined, 'own-d')
    expect(s.roleNames(m1.id)).toEqual(['minho'])
    expect(s.watchTargets(m1.id)).toEqual(['minho'])
    // A burst post inside the window wakes nothing and writes no watch_state.
    const m2 = s.post('두 번째 글', human, undefined, 'own-d')
    expect(s.roleNames(m2.id)).toEqual([])
    expect(s.watchTargets(m2.id)).toEqual([])
    // Past the window the fallback wakes again.
    s.advance(6 * 60_000)
    const m3 = s.post('세 번째 글', human, undefined, 'own-d')
    expect(s.roleNames(m3.id)).toEqual(['minho'])
    expect(s.watchTargets(m3.id)).toEqual(['minho'])
  })

  it('(h) approval decision for a paused author is held, never woken or rerouted', () => {
    const s = setup({ roleStatus: { alpha: 'paused' } })
    // Approval forms live only in the approval channel (APPROVAL_CHANNEL).
    const posted = s.store.createMessage('업무-요청', { id: 'alpha', kind: 'agent' },
      '1. 제목: [메일] 발송\n2. 요약: 확인\n3. 문서: https://dashboard.example.com/d/key\n4. 승인 코드\nPLAN-ABC123 STEP-DEF456')
    const decided = (s.store as any).decideApproval(posted.id, human, 'approve')
    s.watch.onApprovalDecided(decided.message as any)
    expect(s.roleNames(posted.id)).toEqual([])
    expect(s.store.db.prepare('SELECT * FROM watch_state WHERE message_id=?').all(posted.id)).toEqual([])
    expect(s.store.eventsAfter(0)).toEqual([
      expect.objectContaining({ type: 'paused_hold', data: expect.objectContaining({ target_id: 'alpha', status: 'approved' }) }),
    ])
  })

  it('(i) public @everyone wakes only live roles with 0 paused notices', () => {
    const s = setup({ roleStatus: { naia: 'paused' }, rolePausedReason: { naia: '정기 점검' } })
    ;(s.store as any).createChannel({ id: 'pub-bc', name: '공개공지', visibility: 'public' }, human)
    const m = s.post('@everyone 전체 공지입니다', human, undefined, 'pub-bc')
    expect(s.roleNames(m.id).sort()).toEqual(['alpha', 'jina', 'minho'])
    expect(s.watchTargets(m.id).sort()).toEqual(['alpha', 'jina', 'minho'])
    // Broadcast targets that are paused are skipped silently: no notice, no wake, no watch_state.
    expect(s.watch.pausedNotices).toEqual([])
    expect(s.store.db.prepare('SELECT * FROM watch_state WHERE message_id=? AND target_id=?').get(m.id, 'naia')).toBe(undefined)
  })

  it('isEligibleRole rejects paused, unknown, and non-member roles before any wake', () => {
    const s = setup({ roleStatus: { naia: 'paused' } })
    ;(s.store as any).createChannel({ id: 'req', name: '업무-요청', visibility: 'public', owner_agent_id: 'minho' }, human)
    expect(s.watch.isEligibleRole('naia', 'req', null)).toBe(false)
    expect(s.watch.isEligibleRole('ghost', 'req', null)).toBe(false)
    expect(s.watch.isEligibleRole('alpha', 'req', null)).toBe(true)
  })
})
