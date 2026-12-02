import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { DEFAULT_API_BASE, DEFAULT_POLL_MS, DEFAULT_TIMEOUT_MS, normalizeConfig, readAgentConfig } from '../lib/config.js'

function tempConfigFile(contents) {
  const dir = mkdtempSync(path.join(tmpdir(), 'build-farm-config-'))
  const file = path.join(dir, 'config.json')
  writeFileSync(file, JSON.stringify(contents))
  return file
}

test('defaults when neither row config nor agent file exists', () => {
  const config = normalizeConfig({}, { configPath: '/nonexistent/build-farm/config.json' })
  assert.equal(config.apiBase, DEFAULT_API_BASE)
  assert.equal(config.token, '')
  assert.equal(config.pollMs, DEFAULT_POLL_MS)
  assert.equal(config.timeoutMs, DEFAULT_TIMEOUT_MS)
})

test('agent-pack file supplies address and token', () => {
  const file = tempConfigFile({
    api_base: 'http://10.0.0.9:8090/',
    token: 'bfagt_file',
    username: 'alice',
  })
  assert.deepEqual(readAgentConfig(file), { apiBase: 'http://10.0.0.9:8090/', token: 'bfagt_file' })
  const config = normalizeConfig({}, { configPath: file })
  assert.equal(config.apiBase, 'http://10.0.0.9:8090')
  assert.equal(config.token, 'bfagt_file')
})

test('row config overrides the file and clamps intervals', () => {
  const file = tempConfigFile({ api_base: 'http://10.0.0.9:8090', token: 'bfagt_file' })
  const config = normalizeConfig(
    { apiBase: 'http://192.168.1.19:8090', token: 'bfagt_row', pollMs: 50, timeoutMs: 999_999 },
    { configPath: file },
  )
  assert.equal(config.apiBase, 'http://192.168.1.19:8090')
  assert.equal(config.token, 'bfagt_row')
  assert.equal(config.pollMs, 1000)
  assert.equal(config.timeoutMs, 30_000)
})

test('malformed agent file is ignored instead of throwing', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'build-farm-config-'))
  const file = path.join(dir, 'config.json')
  writeFileSync(file, '{ not json')
  assert.equal(readAgentConfig(file), null)
  assert.equal(normalizeConfig({}, { configPath: file }).token, '')
})

test('agent-pack api_base ending in /api becomes the console root', () => {
  const file = tempConfigFile({ api_base: 'http://192.168.1.19:8090/api', token: 'bfagt_file' })
  const config = normalizeConfig({}, { configPath: file })
  assert.equal(config.apiBase, 'http://192.168.1.19:8090')
})
