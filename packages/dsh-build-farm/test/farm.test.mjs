import assert from 'node:assert/strict'
import test from 'node:test'

import {
  FarmError,
  cancelTask,
  createFarmClient,
  fetchLogs,
  loadSnapshot,
  submitTask,
} from '../lib/farm.js'
import { fakeFarm, unauthorizedFarm } from './helpers.mjs'

const NOW = Date.parse('2026-11-30T08:00:00Z')

function iso(offsetMs) {
  return new Date(NOW + offsetMs).toISOString()
}

function seededFarm() {
  const tasks = [
    {
      id: 't1',
      name: 'demo',
      kind: 'build',
      status: 'running',
      phase: 'running',
      priority: 0,
      started_at: iso(-120_000),
    },
    {
      id: 't2',
      name: 'queued',
      kind: 'script',
      status: 'pending',
      phase: 'pending',
      priority: 0,
      submitted_at: iso(0),
    },
  ]
  const recent = [
    {
      id: 't0',
      name: 'old',
      kind: 'build',
      status: 'success',
      phase: 'success',
      started_at: iso(-600_000),
      finished_at: iso(-540_000),
    },
  ]
  const progress = {
    t1: {
      id: 't1',
      status: 'running',
      phase: 'running',
      percent: 60,
      done: 3,
      total: 5,
      label: 'admin',
      current_step: '[build 4/6] RUN npm ci',
      elapsed_seconds: 121,
      log_lines: 40,
      log_idle_seconds: 7,
      max_parallel: 4,
      last_lines: ['one', 'two'],
    },
    t2: {
      id: 't2',
      status: 'pending',
      rank: 2,
      elapsed_seconds: 0,
      max_parallel: 4,
    },
  }
  const logs = { t1: Array.from({ length: 300 }, (_, index) => `line ${index}`) }
  return fakeFarm({ tasks, recent, progress, logs })
}

test('snapshot merges progress, queue rank and recent finishes', async () => {
  const farm = seededFarm()
  const client = createFarmClient({
    apiBase: 'http://farm.test/',
    token: 'bfagt_test',
    fetchImpl: farm.fetchImpl,
  })

  const snapshot = await loadSnapshot(client, { now: NOW })
  assert.equal(snapshot.apiBase, 'http://farm.test')
  assert.equal(snapshot.maxParallel, 4)
  assert.equal(snapshot.active.length, 1)
  assert.equal(snapshot.active[0].percent, 60)
  assert.equal(snapshot.active[0].current_step, '[build 4/6] RUN npm ci')
  assert.equal(snapshot.active[0].log_lines, 40)
  assert.equal(snapshot.pending[0].rank, 2)
  assert.equal(snapshot.recent[0].status, 'success')
  assert.equal(snapshot.recent[0].elapsed_seconds, 60)
  assert.ok(farm.calls.every(call => call.authorization === 'Bearer bfagt_test'))
})

test('fetchLogs tail keeps the newest lines and advances the farm cursor', async () => {
  const farm = seededFarm()
  const client = createFarmClient({ apiBase: 'http://farm.test', token: 'x', fetchImpl: farm.fetchImpl })

  const tail = await fetchLogs(client, 't1', { since: 0, limit: 50, tail: true })
  assert.equal(tail.lines.length, 50)
  assert.equal(tail.lines[0], 'line 250')
  assert.equal(tail.next, 300)
  assert.equal(tail.total, 300)

  const page = await fetchLogs(client, 't1', { since: 100, limit: 50 })
  assert.equal(page.lines[0], 'line 100')
  assert.equal(page.lines.length, 50)
  assert.equal(page.next, 150)
})

test('submit builds a source-less spec and cancel reports the farm status', async () => {
  const farm = seededFarm()
  const client = createFarmClient({ apiBase: 'http://farm.test', token: 'x', fetchImpl: farm.fetchImpl })

  const submitted = await submitTask(client, { command: 'docker build -t demo .', name: 'demo', priority: 3 })
  assert.equal(submitted.id, 't-new')
  assert.equal(submitted.rank, 2)
  const post = farm.calls.find(call => call.method === 'POST' && call.route === '/api/tasks')
  assert.deepEqual(post.body.source, { mode: 'none' })
  assert.equal(post.body.command, 'docker build -t demo .')
  assert.equal(post.body.priority, 3)

  const cancelled = await cancelTask(client, 't2')
  assert.equal(cancelled.id, 't2')
  assert.equal(cancelled.reason, 'cancelled')
})

test('401 becomes farm/unauthorized', async () => {
  const farm = unauthorizedFarm()
  const client = createFarmClient({ apiBase: 'http://farm.test', token: 'bad', fetchImpl: farm.fetchImpl })
  await assert.rejects(
    () => client.get('/api/tasks'),
    (error) => error instanceof FarmError && error.code === 'farm/unauthorized' && error.status === 401,
  )
})

test('network failures become farm/unreachable with the base address', async () => {
  const client = createFarmClient({
    apiBase: 'http://farm.test',
    token: 'x',
    fetchImpl: async () => {
      throw new Error('connect ECONNREFUSED')
    },
  })
  await assert.rejects(
    () => client.get('/api/tasks'),
    (error) => error instanceof FarmError
      && error.code === 'farm/unreachable'
      && error.message.includes('http://farm.test'),
  )
})
