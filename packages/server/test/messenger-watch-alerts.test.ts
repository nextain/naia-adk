import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { MessengerStore } from '../src/messenger-store.js'
import { MessengerWatch } from '../src/messenger-watch.js'

process.env.NAIA_MESSENGER_ROLES = 'coder,planner,reviewer,writer,naia,designer'
process.env.NAIA_MESSENGER_ROOT_WAKE_ROLE = 'coder'

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'messenger-watch-alerts-'))
  let time = Date.UTC(2026, 10, 8)
  const now = () => time
  const store = new MessengerStore(path.join(root, 'messenger.db'), now)
  cleanups.push(() => {
    store.close()
    fs.rmSync(root, { recursive: true, force: true })
  })
  const spool = path.join(root, 'spool')
  const watch = new MessengerWatch(store, spool, now, 'http://localhost:3242')
  const post = (
    body: string,
    author: { id: string; kind: 'human' | 'agent' } = { id: 'owner', kind: 'human' },
    reply?: string,
    channel = '업무-요청',
  ) => {
    const message = store.createMessage(channel, author, body, reply)
    watch.onMessage(message)
    return message
  }
  return {
    root,
    spool,
    store,
    watch,
    post,
    advance: (ms: number) => {
      time += ms
    },
  }
}

describe('messenger watch stale alert cancellation', () => {
  it('clears both consecutive 1:1 DM messages when the agent replies to the first one (preventing stale alert30)', () => {
    const s = setup()
    const human = { id: 'owner', kind: 'human' as const }
    s.store.channels(human)
    const dm = 'dm:owner:coder'

    const msgA = s.post('첫 번째 DM 질문', human, undefined, dm)
    s.advance(15_000)
    const msgB = s.post('추가 설명입니다', human, undefined, dm)
    expect(s.store.db.prepare('SELECT message_id FROM watch_state').all()).toHaveLength(2)

    // Agent replies explicitly to msgA -> clears BOTH msgA and msgB in 1:1 DM
    s.advance(30_000)
    s.post('두 가지 모두 확인했습니다.', { id: 'coder', kind: 'agent' }, msgA.id, dm)
    expect(s.store.db.prepare('SELECT * FROM watch_state').all()).toHaveLength(0)

    // After 30m tick, 0 alerts should be emitted
    s.advance(1_800_000)
    s.watch.tick()
    expect(s.store.eventsAfter(0)).toHaveLength(0)
  })

  it('emits cleared alert events for both DM messages if they already reached alert30', () => {
    const s = setup()
    const human = { id: 'owner', kind: 'human' as const }
    s.store.channels(human)
    const dm = 'dm:owner:coder'

    const msgA = s.post('질문 A', human, undefined, dm)
    s.advance(10_000)
    const msgB = s.post('질문 B', human, undefined, dm)

    // Advance past 30m so both reach alert30
    s.advance(1_800_000)
    s.watch.tick()
    const stages = s.store.db.prepare('SELECT message_id, stage FROM watch_state ORDER BY message_id').all() as Array<{ message_id: string; stage: string }>
    expect(stages.every(r => r.stage === 'alert30')).toBe(true)
    expect(stages).toHaveLength(2)

    // Agent replies to msgA -> clears both and emits cleared events for both
    s.advance(5_000)
    s.post('늦어서 죄송합니다, 모두 확인했습니다.', { id: 'coder', kind: 'agent' }, msgA.id, dm)
    expect(s.store.db.prepare('SELECT * FROM watch_state').all()).toHaveLength(0)

    const clearedEvents = s.store
      .eventsAfter(0)
      .filter((e: any) => e.type === 'alert' && e.data?.cleared === true)
    expect(clearedEvents).toHaveLength(2)
    expect(clearedEvents.map((e: any) => e.data.message_id).sort()).toEqual([msgA.id, msgB.id].sort())
  })

  it('clears same-author rapid burst within 5m in a public channel without clearing another human message', () => {
    const s = setup()
    const human1 = { id: 'alice', kind: 'human' as const }
    const human2 = { id: 'bob', kind: 'human' as const }

    const msgA = s.post('@coder 첫 번째 메시지', human1)
    s.advance(120_000) // 2m later (within 5m burst window)
    const msgB = s.post('@coder 이어서 보낸 메시지', human1)
    s.advance(10_000)
    const msgC = s.post('@coder 다른 사람 요청', human2)

    expect(s.store.db.prepare('SELECT message_id FROM watch_state').all()).toHaveLength(3)

    // Agent replies to msgA -> clears msgA and msgB (same human within 5m), leaves msgC
    s.advance(30_000)
    s.post('alice님 요청 두 건 모두 처리했습니다.', { id: 'coder', kind: 'agent' }, msgA.id)

    const remaining = s.store.db.prepare('SELECT message_id FROM watch_state').all() as Array<{ message_id: string }>
    expect(remaining).toEqual([{ message_id: msgC.id }])
  })

  it('does not clear a same-author channel message sent more than 5 minutes apart', () => {
    const s = setup()
    const human1 = { id: 'alice', kind: 'human' as const }

    const msgA = s.post('@coder 오전 요청', human1)
    s.advance(300_001) // > 5m later
    const msgB = s.post('@coder 별도 요청', human1)

    s.advance(10_000)
    s.post('첫 번째 건 완료', { id: 'coder', kind: 'agent' }, msgA.id)

    const remaining = s.store.db.prepare('SELECT message_id FROM watch_state').all() as Array<{ message_id: string }>
    expect(remaining).toEqual([{ message_id: msgB.id }])
  })
})
