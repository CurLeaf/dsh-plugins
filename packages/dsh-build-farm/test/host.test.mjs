import assert from 'node:assert/strict'
import test from 'node:test'

import { LOGS_ROUTE, STATE_ROUTE, apply } from '../lib/index.js'

function fakeContext() {
  const tools = new Map()
  const routes = []
  const scoped = {
    get(name) {
      if (name !== 'connection') return undefined
      return {
        fetch: {
          register(route) {
            routes.push(route)
            return () => {}
          },
        },
      }
    },
    effect(fn) {
      fn()
      return () => {}
    },
  }
  return {
    tools,
    routes,
    ctx: {
      logger: { info() {}, warn() {} },
      effect(fn) {
        fn()
        return () => {}
      },
      tools: {
        register(tool) {
          tools.set(tool.name, tool)
          return () => {}
        },
      },
      inject(names, callback) {
        assert.deepEqual(names, ['connection'])
        callback(scoped)
      },
    },
  }
}

test('apply registers the five tools and both browser routes', () => {
  const env = fakeContext()
  process.env.BUILD_FARM_CONFIG = '/nonexistent/build-farm/config.json'
  try {
    apply(env.ctx, { apiBase: 'http://farm.test', token: 'bfagt_test' })
  } finally {
    delete process.env.BUILD_FARM_CONFIG
  }

  assert.deepEqual([...env.tools.keys()].sort(), [
    'build_farm_cancel',
    'build_farm_list',
    'build_farm_logs',
    'build_farm_status',
    'build_farm_submit',
  ])
  assert.equal(env.routes.length, 2)
  assert.equal(env.routes[0].path, STATE_ROUTE)
  assert.equal(env.routes[1].path, LOGS_ROUTE)
  for (const tool of env.tools.values()) {
    assert.equal(typeof tool.execute, 'function')
    assert.equal(tool.output.schema.type, 'object')
    assert.equal(typeof tool.output.render, 'function')
    assert.equal(tool.parameters.type, 'object')
  }
})

test('log route rejects an unsafe task id without touching the farm', async () => {
  const env = fakeContext()
  apply(env.ctx, { apiBase: 'http://farm.test', token: 'bfagt_test' })
  const route = env.routes.find(item => item.path === LOGS_ROUTE)
  const response = await route.fetch(new Request('http://127.0.0.1/api/build-farm/logs?id=../x'))
  assert.equal(response.status, 400)
  const body = await response.json()
  assert.equal(body.error.code, 'farm/bad-request')
})
