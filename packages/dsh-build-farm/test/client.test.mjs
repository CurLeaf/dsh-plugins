import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

function loadClientModule() {
  const code = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  const previousWindow = globalThis.window
  const previousDocument = globalThis.document
  const loaded = []
  const appended = []
  const fakeDocument = {
    createElement: () => ({ id: '', textContent: '', remove() {} }),
    head: { appendChild: (tag) => appended.push(tag) },
  }
  globalThis.window = { __ModuleLoader__: { load: (definition) => loaded.push(definition) } }
  globalThis.document = fakeDocument
  try {
    new Function('window', 'document', code)(globalThis.window, fakeDocument)
  } finally {
    globalThis.window = previousWindow
    globalThis.document = previousDocument
  }
  return { loaded, appended }
}

const ReactStub = {
  Fragment: Symbol('Fragment'),
  createElement: () => null,
  useState: () => [undefined, () => {}],
  useEffect: () => {},
  useRef: () => ({ current: null }),
}

test('client module registers a build tab into the task-board floating panel', () => {
  const { loaded, appended } = loadClientModule()
  const [definition] = loaded
  assert.equal(definition.id, '@qzsy/dsh-build-farm')

  const tabs = []
  const factory = definition.factory((name) => {
    assert.equal(name, 'react')
    return ReactStub
  })
  assert.deepEqual(factory.inject, ['kanbanFloatTabs'])

  const disposers = []
  factory.apply({
    effect(fn, label) {
      assert.equal(typeof label, 'string')
      disposers.push(fn())
      return () => {}
    },
    kanbanFloatTabs: {
      register(tab) {
        tabs.push(tab)
        return () => {}
      },
    },
  })

  assert.equal(tabs.length, 1)
  assert.equal(tabs[0].id, 'build')
  assert.equal(tabs[0].label(), '构建')
  assert.equal(typeof tabs[0].component, 'function')
  assert.equal(typeof tabs[0].order, 'number')
  assert.equal(appended.length, 1)
  assert.match(appended[0].textContent, /\.bfp-root\{/)
  assert.equal(typeof disposers[0], 'function')
})
