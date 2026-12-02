import assert from 'node:assert/strict'
import test from 'node:test'

import { createFarmClient } from '../lib/farm.js'
import { createTools } from '../lib/tools.js'
import { fakeFarm } from './helpers.mjs'

function seededTools() {
  const farm = fakeFarm({
    tasks: [
      { id: 't1', name: 'demo', status: 'running', phase: 'running', started_at: new Date(Date.now() - 120_000).toISOString() },
      { id: 't2', name: 'queued', status: 'pending', phase: 'pending' },
    ],
    recent: [],
    progress: {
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
        last_lines: ['one', 'two'],
      },
      t2: { id: 't2', status: 'pending', rank: 2 },
    },
    logs: { t1: ['a', 'b', 'c', 'd'] },
  })
  const client = createFarmClient({ apiBase: 'http://farm.test', token: 'x', fetchImpl: farm.fetchImpl })
  const tools = new Map(createTools(client).map(tool => [tool.name, tool]))
  return { farm, tools }
}

test('submit tool returns the id and queue rank', async () => {
  const { tools, farm } = seededTools()
  const tool = tools.get('build_farm_submit')
  const value = await tool.execute({ command: 'docker build -t demo .\nsecond line' }, {})
  assert.equal(value.id, 't-new')
  assert.equal(value.rank, 2)
  assert.match(value.text, /已提交任务 t-new/)
  assert.ok(farm.calls.some(call => call.method === 'POST' && call.route === '/api/tasks'))

  const rendered = tool.output.render({}, value)
  assert.equal(rendered[0].type, 'text')
  assert.equal(rendered[0].text, value.text)
})

test('status tool renders script progress, step and log growth', async () => {
  const { tools } = seededTools()
  const value = await tools.get('build_farm_status').execute({ id: 't1' }, {})
  assert.equal(value.id, 't1')
  assert.equal(value.status, 'running')
  assert.equal(value.final, false)
  assert.match(value.text, /脚本进度：3\/5（60%），admin/)
  assert.match(value.text, /当前步骤：\[build 4\/6\] RUN npm ci/)
  assert.match(value.text, /日志：40 行/)
  assert.match(value.text, /one/)
})

test('logs tool advances the cursor and marks the next read', async () => {
  const { tools } = seededTools()
  const value = await tools.get('build_farm_logs').execute({ id: 't1', since: 0, limit: 3 }, {})
  assert.deepEqual(value.lines, ['a', 'b', 'c'])
  assert.equal(value.next, 3)
  assert.equal(value.total, 4)
  assert.match(value.text, /下次 since=3/)
})

test('logs tool with tail returns the newest lines', async () => {
  const { tools } = seededTools()
  const value = await tools.get('build_farm_logs').execute({ id: 't1', since: 0, limit: 2, tail: true }, {})
  assert.deepEqual(value.lines, ['c', 'd'])
  assert.equal(value.next, 4)
})

test('cancel maps a started task to a readable rejection', async () => {
  const { tools } = seededTools()
  await assert.rejects(
    () => tools.get('build_farm_cancel').execute({ id: 't1' }, {}),
    /任务已经开始，不能取消/,
  )
  const pending = await tools.get('build_farm_cancel').execute({ id: 't2' }, {})
  assert.match(pending.text, /已取消任务 t2/)
})

test('list reports running and queued tasks', async () => {
  const { tools } = seededTools()
  const value = await tools.get('build_farm_list').execute({}, {})
  assert.equal(value.count, 2)
  assert.match(value.text, /t1/)
  assert.match(value.text, /t2/)
})

test('tools reject an unsafe task id before calling the farm', async () => {
  const { tools, farm } = seededTools()
  const before = farm.calls.length
  await assert.rejects(() => tools.get('build_farm_status').execute({ id: '../etc/passwd' }, {}), /id 必须是/)
  assert.equal(farm.calls.length, before)
})
