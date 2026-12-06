import assert from 'node:assert/strict'
import { test } from 'node:test'
import { observeAxMessengerStatus } from '../app/components/ax-messenger-status.mjs'

const tick = () => new Promise(resolve => setImmediate(resolve))
test('설정 변경을 주기적으로 반영하고 늦은 응답과 종료 뒤 응답을 무시한다', async () => {
  const pending = [], states = []
  let poll, cleared = false
  const timers = { setInterval(fn) { poll = fn; return 1 }, clearInterval(id) { assert.equal(id, 1); cleared = true } }
  const stop = observeAxMessengerStatus(() => new Promise(resolve => pending.push(resolve)), value => states.push(value), timers)
  pending.shift()({ ok: true, json: async () => ({ enabled: false }) }); await tick()
  poll(); pending.shift()({ ok: true, json: async () => ({ enabled: true }) }); await tick()
  poll(); const old = pending.shift(); poll(); const latest = pending.shift()
  latest({ ok: true, json: async () => ({ enabled: false }) }); await tick()
  old({ ok: true, json: async () => ({ enabled: true }) }); await tick()
  poll(); const afterStop = pending.shift(); stop()
  afterStop({ ok: true, json: async () => ({ enabled: true }) }); await tick()
  assert.deepEqual(states, [false, true, false])
  assert.equal(cleared, true)
})

test('404 응답을 받으면 주기 폴링을 즉시 중단한다', async () => {
  const states = []
  let cleared = false
  let fetchCount = 0
  const timers = {
    setInterval() { return 42 },
    clearInterval(id) { assert.equal(id, 42); cleared = true },
  }
  const stop = observeAxMessengerStatus(
    async () => {
      fetchCount++
      return { ok: false, status: 404, json: async () => ({}) }
    },
    (value) => states.push(value),
    timers,
  )
  await tick()
  assert.equal(fetchCount, 1)
  assert.deepEqual(states, [false])
  assert.equal(cleared, true, '404 응답 시 clearInterval로 주기 폴링을 즉시 중단해야 한다')
  stop()
})
