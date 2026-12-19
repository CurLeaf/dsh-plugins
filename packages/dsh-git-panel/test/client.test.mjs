/**
 * Contract tests for the browser half of `dsh-git-panel`.
 *
 * The client file is a loader script: it calls `window.__ModuleLoader__.load`
 * at module scope and hands everything else to the factory. These tests drive
 * that same entry point with a stub loader and a stub React, then assert the
 * two things a client plugin can get wrong without any UI running:
 *
 *   - the diff page type registration
 *   - the pure helpers the bodies depend on (patch rows, graph lanes, file
 *     addresses, placeholders)
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import vm from 'node:vm'

const here = dirname(fileURLToPath(import.meta.url))
const CLIENT_PATH = join(here, '..', 'lib', 'client.js')
/**
 * The bundle's registered identity must equal the package name: the web loader
 * fetches a plugin's script by that name and refuses a script that registers
 * anything else ("loaded without registering ..."), which stalls the whole boot.
 * Reading it here keeps a rename from drifting out of the client again.
 */
const MANIFEST = JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf8'))

/** Minimal React stand-in: the module only builds elements, never renders them. */
function stubReact() {
	const createElement = (type, props, ...children) => ({ type, props: props ?? {}, children })
	/** Enough of React.Component for the tab error boundary to load. */
	class Component {
		constructor(props) {
			this.props = props
			this.state = {}
		}

		setState(next) {
			this.state = { ...this.state, ...(typeof next === 'function' ? next(this.state) : next) }
		}
	}
	return {
		createElement,
		Component,
		Fragment: Symbol('Fragment'),
		useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
		useEffect: () => {},
		useLayoutEffect: () => {},
		useMemo: (factory) => factory(),
		useCallback: (fn) => fn,
		useRef: (initial) => ({ current: initial }),
	}
}

/**
 * Load the client bundle through a stub module loader.
 * @returns {object} the plugin export, the tab-type definitions it registered,
 *   the Chat aside panel it registered, and the stubs it read them from.
 */
function createSessionFace(initial = {}) {
	const state = {
		pinned: initial.pinned === true,
		overlay: initial.overlay ?? null,
		dockable: new Map(initial.dockable ?? []),
	}
	const listeners = new Set()
	const notify = () => {
		for (const listener of listeners) listener()
	}
	const subscribe = (listener) => {
		listeners.add(listener)
		return () => {
			listeners.delete(listener)
		}
	}
	const face = {
		visibility: { getSnapshot: () => ({ pinned: state.pinned, overlay: state.overlay }), subscribe },
		dockable: { getSnapshot: () => state.dockable, subscribe },
		hideCalls: 0,
		hide() {
			face.hideCalls += 1
			state.pinned = false
			state.overlay = null
			notify()
		},
		/** Test helper: set the host's visibility state and tell its subscribers. */
		set(next) {
			if (next.pinned !== undefined) state.pinned = next.pinned
			if (next.overlay !== undefined) state.overlay = next.overlay
			if (next.dockable !== undefined) state.dockable = new Map(next.dockable)
			notify()
		},
	}
	return face
}

/**
 * Load the client bundle through a stub module loader.
 * @returns {object} the plugin export, the tab-type definitions it registered,
 *   the Chat aside panel it registered, the Session panel face and the stubs it
 *   read them from.
 */
function loadClient(options = {}) {
	/** The Session panel face the host offers; null models a host without it. */
	const face = options.sessionPanel === false ? null : createSessionFace(options.sessionPanel ?? {})
	const registered = []
	/** Chat aside entries, recorded by the stub slot runtime. */
	const sections = []
	/** Header utilities, recorded by the stub slot runtime. */
	const utilities = []
	/** Right-Sidebar tab bodies and titles, recorded by the stub slot runtime. */
	const tabBodies = []
	/** The browser preference store the panel switch writes to. */
	const storage = new Map()
	/** Sidebar navigations the panel's tab adapter forwards. */
	const sidebarCalls = []
	const effects = []
	/** Menu contributions the plugin registers with the shared context menu. */
	const menus = []
	/** Portals the dialog opens into the document body. */
	const portals = []
	let plugin
	const window = {
		__ModuleLoader__: {
			load: (entry) => {
				assert.equal(entry.id, MANIFEST.name, 'the client module id must equal the package name')
				plugin = entry.factory((name) => {
					if (name === 'react') return stubReact()
					if (name === 'react-dom') {
						return {
							createPortal: (node, container) => {
								portals.push({ node, container })
								return node
							},
						}
					}
					throw new Error(`unexpected require: ${name}`)
				})
			},
		},
		localStorage: {
			getItem: (key) => (storage.has(key) ? storage.get(key) : null),
			setItem: (key, value) => {
				storage.set(key, String(value))
			},
			removeItem: (key) => {
				storage.delete(key)
			},
		},
		addEventListener: () => {},
		removeEventListener: () => {},
	}
	const context = {
		window,
		document: {
			baseURI: 'http://127.0.0.1:8710/',
			visibilityState: 'visible',
			body: { nodeType: 1 },
			querySelector: () => null,
			createElement: () => ({ dataset: {}, textContent: '', remove: () => {} }),
			head: { appendChild: () => {} },
			addEventListener: () => {},
			removeEventListener: () => {},
		},
		navigator: { platform: 'Linux', userAgent: 'node' },
		console,
		setTimeout,
		clearTimeout,
		setInterval: () => 0,
		clearInterval: () => {},
		URL,
		fetch: async () => {
			throw new Error('no host in this test')
		},
	}

	const source = readFileSync(CLIENT_PATH, 'utf8')
	vm.runInNewContext(source, context, { filename: CLIENT_PATH })

	assert.ok(plugin !== undefined, 'the client bundle did not hand back a plugin')

	const slots = {
		inject: (_name, factory) => {
			factory()
			return () => {}
		},
		register: (options, component) => {
			if (options.name === 'conversation.chat.aside') sections.push({ ...options, component })
			if (options.name === 'conversation.session.header.utilities') utilities.push({ ...options, component })
			if (options.name === 'sidebar.right.pane.tab' || options.name === 'sidebar.right.pane.tab.title') {
				tabBodies.push({ ...options, component })
			}
			return () => {}
		},
	}
	const ctx = {
		locale: {
			bind: () => (key, values) => (values === undefined ? key : key),
			register: () => {},
		},
		effect: (factory) => {
			effects.push(factory())
		},
		inject: (names, callback) => {
			if (names.includes('sessionPanelFace') && face !== null) {
				callback({
					slots,
					sessionPanelFace: face,
					effect: (factory) => {
						effects.push(factory())
					},
					get: (name) => (name === 'sessionPanelFace' ? face : ctx.get(name)),
				})
			}
			return () => {}
		},
		sidebarRightTabs: {
			register: (definition) => {
				registered.push(definition)
				return () => {}
			},
		},
		slots,
		get: (name) => {
			if (name === 'contextMenus') return { register: (input) => { menus.push(input); return () => {} } }
			if (name === 'sidebarRight') {
				return {
					openTab: (kind, options) => sidebarCalls.push(['openTab', kind, options]),
					openResource: (address, options) => sidebarCalls.push(['openResource', address, options]),
				}
			}
			return undefined
		},
	}
	plugin.apply(ctx)
	return { plugin, registered, effects, menus, sections, utilities, tabBodies, storage, sidebarCalls, portals, face, ctx }
}

test('the client half injects the services it uses', () => {
	const { plugin } = loadClient()
	assert.equal(plugin.name, 'git-panel')
	for (const service of ['slots', 'locale', 'sidebarRightTabs', 'sidebarRight']) {
		assert.ok(plugin.inject.includes(service), `missing inject: ${service}`)
	}
})

test('it registers the diff page type and only a self-closing retired Git page', () => {
	const { plugin, registered, tabBodies } = loadClient()
	const kinds = registered.map((definition) => definition.kind).sort()
	// The full panel lives in the Chat aside; the Sidebar only hosts previews
	// and the self-closing page that retires tabs saved by the 0.5 line.
	assert.deepEqual(JSON.parse(JSON.stringify(kinds)), ['git-diff', 'git-panel'])

	const diff = registered.find((definition) => definition.kind === 'git-diff')
	assert.equal(diff.multiple, true, 'each diff needs its own tab')
	assert.equal(diff.handle, undefined)

	const legacy = registered.find((definition) => definition.kind === 'git-panel')
	assert.equal(legacy.id, plugin.__test.LEGACY_PANEL_ID)
	assert.equal(legacy.priority, 'extension')
	assert.equal(legacy.guide, undefined, 'the retired page has no discoverable entry')
	const bodies = tabBodies.filter((item) => item.name === 'sidebar.right.pane.tab')
	assert.equal(bodies.length, 2, 'diff and retired Git bodies')
	assert.equal(bodies.find((item) => item.key === legacy.id)?.component, plugin.__test.LegacyGitPanelTab)
})

test('apply is idempotent per effect and returns no throwing registration', () => {
	const { effects } = loadClient()
	assert.ok(effects.length >= 4)
	for (const value of effects) assert.ok(value === undefined || typeof value === 'function')
})

test('the panel also registers beside the session panel in the Chat aside', () => {
	const { plugin, sections } = loadClient()
	assert.equal(sections.length, 1, 'one section, however many panels mount')
	const [entry] = sections
	assert.equal(entry.name, 'conversation.chat.aside')
	assert.equal(entry.id, 'git-panel')
	// Order 50 places the panel after the session panel (order -10) in the
	// host's list; both stand in the same end gutter.
	assert.equal(entry.order, 50)
	assert.equal(entry.locale, 'gitPanel')
	assert.equal(typeof entry.component, 'function')
	assert.equal(plugin.__test.messages.zh['panel.toggle'], '显示 Git 面板')
	assert.equal(plugin.__test.messages.en['panel.toggle'], 'Show Git panel')
})

test('the header carries its own switch for the Git panel', () => {
	const { plugin, utilities, face } = loadClient()
	assert.equal(utilities.length, 1, 'one utility, however many panels mount')
	const [entry] = utilities
	assert.equal(entry.name, 'conversation.session.header.utilities')
	assert.equal(entry.id, 'git-panel')
	// Right of the Session panel's own switch, which registers at order -10.
	assert.equal(entry.order, -9)
	assert.equal(entry.locale, 'gitPanel')
	assert.equal(typeof entry.component, 'function')

	const { GitPanelToggle, asideEnabled, setAsideEnabled } = plugin.__test
	setAsideEnabled(true)
	face.set({ pinned: false, overlay: null, dockable: [['session-1', true]] })
	const open = GitPanelToggle({ t: (key) => key, sessionId: 'session-1' })
	assert.equal(open.type, 'button')
	assert.equal(open.props['data-git-panel-toggle'], '')
	assert.equal(open.props['aria-pressed'], true)
	open.props.onClick()
	assert.equal(asideEnabled(), false, 'the switch hides the Git panel')

	// Opening the Git panel closes the Session panel through the host face.
	face.set({ pinned: true })
	const closed = GitPanelToggle({ t: (key) => key, sessionId: 'session-1' })
	assert.equal(closed.props['aria-pressed'], false, 'the Session panel owns the aside while shown')
	const hides = face.hideCalls
	closed.props.onClick()
	assert.equal(face.hideCalls, hides + 1, 'the Git switch closes the Session panel')
	assert.equal(asideEnabled(), true)
})

test('a host without the session panel face gets no panel and no switch', () => {
	const { plugin, sections, utilities } = loadClient({ sessionPanel: false })
	assert.equal(plugin.name, 'git-panel', 'the plugin still applies')
	assert.equal(sections.length, 0, 'no aside occupant without the host face')
	assert.equal(utilities.length, 0, 'no switch without a panel to show')
})

test('the two aside panels are mutually exclusive', () => {
	const { plugin, face } = loadClient({ sessionPanel: { pinned: true, dockable: [['session-1', true]] } })
	const { GitPanelAside, GitPanelToggle, openAside, setAsideEnabled, asideEnabled, sessionPanelShown } = plugin.__test

	assert.equal(sessionPanelShown('session-1'), true, 'the docked Session panel is shown while pinned')
	assert.equal(sessionPanelShown('session-2'), false, 'another Session has no docked panel')
	assert.equal(GitPanelToggle({ t: (key) => key, sessionId: 'session-1' }).props['aria-pressed'], false)
	assert.equal(GitPanelAside({ t: (key) => key, sessionId: 'session-1' }), null, 'the Git panel stays out while the Session panel shows')

	// Opening the Git panel hides the Session panel and turns the Git panel on.
	openAside()
	assert.equal(face.hideCalls, 1)
	assert.equal(asideEnabled(), true)
	assert.equal(sessionPanelShown('session-1'), false)
	assert.equal(GitPanelAside({ t: (key) => key, sessionId: 'session-1' }).type, 'div')

	// The Session panel opening again takes the aside back.
	setAsideEnabled(true)
	face.set({ pinned: true })
	assert.equal(sessionPanelShown('session-1'), true)
	assert.equal(GitPanelAside({ t: (key) => key, sessionId: 'session-1' }), null)

	// Without room to dock, the Session panel shows only as the Session's overlay.
	face.set({ pinned: false, dockable: [['session-1', false]], overlay: 'session-1' })
	assert.equal(sessionPanelShown('session-1'), true, 'the overlay counts as shown')
	face.set({ pinned: false, dockable: [['session-1', false]], overlay: null })
	assert.equal(sessionPanelShown('session-1'), false)
})

test('the aside panel forwards file and diff navigation to the right Sidebar', () => {
	const { plugin, sidebarCalls, ctx, face } = loadClient()
	const { GitPanelAside, setAsideEnabled } = plugin.__test
	setAsideEnabled(true)
	face.set({ pinned: false, overlay: null, dockable: [['session-1', true]] })
	const panel = GitPanelAside({ t: (key) => key, sessionId: 'session-1' })
	assert.ok(panel !== null, 'the panel renders while the Session panel is closed')
	assert.equal(panel.type, 'div')
	assert.equal(panel.props['data-git-panel-aside'], '')
	const useTabInfo = panel.children[0].props.useTabInfo
	assert.equal(typeof useTabInfo, 'function', 'the panel reads its tab through the adapter')

	const tabInfo = useTabInfo()
	tabInfo.tab.actions.openTab('git-diff', { params: { path: 'a.js' } })
	tabInfo.tab.actions.openResource('dsh-resource://file/session/session-1/a.js', {})
	assert.deepEqual(plain(sidebarCalls), [
		['openTab', 'git-diff', { params: { path: 'a.js' } }],
		['openResource', 'dsh-resource://file/session/session-1/a.js', {}],
	])

	// A build without the Sidebar service still renders the panel; it just has
	// no tab to open into.
	ctx.get = undefined
	assert.deepEqual(plain(useTabInfo()), { tab: {} })
})

test('the Git panel switch is a browser preference, off by default', () => {
	const { plugin, storage } = loadClient()
	const { asideEnabled, setAsideEnabled, GitPanelAside } = plugin.__test
	assert.equal(asideEnabled(), false, 'the Session panel owns the aside at first')
	assert.equal(GitPanelAside({ t: (key) => key, sessionId: 'session-1' }), null, 'a closed panel renders nothing')

	setAsideEnabled(true)
	assert.equal(asideEnabled(), true)
	assert.equal(storage.get('dsh-git-panel:aside'), 'on')
	assert.equal(GitPanelAside({ t: (key) => key, sessionId: 'session-1' }).type, 'div', 'the aside renders the panel')

	setAsideEnabled(false)
	assert.equal(asideEnabled(), false)
	assert.equal(storage.get('dsh-git-panel:aside'), 'off')
	assert.equal(GitPanelAside({ t: (key) => key, sessionId: 'session-1' }), null, 'a hidden panel renders nothing')
})

test('two mounts of one Session resolve their own context menu actions', () => {
	const { plugin } = loadClient()
	const { attachPanelRuntime, changeMenuActions } = plugin.__test
	const calls = []
	const runtime = (tag) => ({
		t: (key) => key,
		run: () => {},
		openDiff: (entry, group) => calls.push([tag, 'diff', entry.path, group]),
		openFile: () => {},
		quoteConflict: () => {},
		confirmDiscard: () => {},
		copyPath: () => {},
	})
	const first = { current: runtime('tab') }
	const second = { current: runtime('section') }
	const releaseFirst = attachPanelRuntime('session-1', 11, first)
	const releaseSecond = attachPanelRuntime('session-1', 22, second)
	/** The open-changes action a target naming one mount resolves. */
	const changes = (value) => changeMenuActions(value).find((action) => action.id === 'changes')

	changes({ sessionId: 'session-1', panel: 11, path: 'a.js', code: 'M', group: 'worktree' }).run()
	changes({ sessionId: 'session-1', panel: 22, path: 'b.js', code: 'M', group: 'worktree' }).run()
	assert.deepEqual(plain(calls), [['tab', 'diff', 'a.js', 'worktree'], ['section', 'diff', 'b.js', 'worktree']])

	// Releasing one mount leaves the other's menu working; a target naming the
	// released mount has no actions, and one that names no mount falls back to
	// the newest live mount.
	releaseSecond()
	assert.ok(changes({ sessionId: 'session-1', panel: 11, path: 'a.js', code: 'M', group: 'worktree' }) !== undefined)
	assert.deepEqual(plain(changeMenuActions({ sessionId: 'session-1', panel: 22, path: 'a.js', code: 'M', group: 'worktree' })), [])
	changes({ sessionId: 'session-1', path: 'a.js', code: 'M', group: 'worktree' }).run()
	assert.deepEqual(plain(calls), [
		['tab', 'diff', 'a.js', 'worktree'],
		['section', 'diff', 'b.js', 'worktree'],
		['tab', 'diff', 'a.js', 'worktree'],
	])

	releaseFirst()
	assert.deepEqual(plain(changeMenuActions({ sessionId: 'session-1', panel: 11, path: 'a.js', code: 'M', group: 'worktree' })), [])
})

test('the change rows register one contribution in their own target family', () => {
	const { menus, plugin } = loadClient()
	assert.equal(menus.length, 1, 'one contribution, however many panels mount')
	const [menu] = menus
	assert.equal(menu.id, 'git-panel.change')
	assert.equal(menu.target, plugin.__test.CHANGE_TARGET)
	assert.equal(menu.target, 'gitChange')
	assert.equal(menu.order, 200)
	assert.equal(typeof menu.resolve, 'function')
})

test('the inline row actions follow Cursor: open file, discard, stage', () => {
	const { plugin } = loadClient()
	const { rowActionPlan } = plugin.__test
	assert.deepEqual(plain(rowActionPlan('worktree', false)), ['file', 'discard', 'stage'])
	assert.deepEqual(plain(rowActionPlan('untracked', false)), ['file', 'discard', 'stage'])
	assert.deepEqual(plain(rowActionPlan('staged', false)), ['file', 'unstage'])
	// Staging a conflict is how it is resolved; the quote action is ours.
	assert.deepEqual(plain(rowActionPlan('conflicts', false)), ['file', 'stage', 'quote'])
	// An image row has no readable patch, so it previews instead of opening changes.
	assert.deepEqual(plain(rowActionPlan('worktree', true)), ['image', 'discard', 'stage'])
})

test('the context menu keeps Cursor groups: navigation, modification, path', () => {
	const { plugin } = loadClient()
	const { changeMenuPlan } = plugin.__test
	assert.deepEqual(plain(changeMenuPlan('worktree', false)), ['changes', 'file', 'stage', 'discard', 'copyPath'])
	assert.deepEqual(plain(changeMenuPlan('untracked', false)), ['changes', 'file', 'stage', 'discard', 'copyPath'])
	assert.deepEqual(plain(changeMenuPlan('staged', false)), ['changes', 'file', 'compare', 'unstage', 'copyPath'])
	assert.deepEqual(plain(changeMenuPlan('conflicts', false)), ['changes', 'file', 'stage', 'copyPath', 'quote'])
	assert.deepEqual(plain(changeMenuPlan('worktree', true)), ['image', 'file', 'stage', 'discard', 'copyPath'])
})

test('a section header carries the verbs of the list below it, in Cursor order', () => {
	const { plugin } = loadClient()
	const { sectionActionPlan } = plugin.__test
	// Preview is Cursor's "Open Changes" group action: it leads the group.
	assert.deepEqual(plain(sectionActionPlan('worktree')), ['previewAll', 'discardAll', 'stageAll'])
	assert.deepEqual(plain(sectionActionPlan('staged')), ['unstageAll'])
	// A conflict is resolved by staging it; there is nothing to discard.
	assert.deepEqual(plain(sectionActionPlan('conflicts')), ['stageMerge'])
	assert.deepEqual(plain(sectionActionPlan('unknown')), [])
})

test('menu actions call the panel that is on screen', () => {
	const { plugin } = loadClient()
	const { attachPanelRuntime, changeMenuActions } = plugin.__test
	const calls = []
	const panel = {
		t: (key) => key,
		run: (action, payload) => calls.push(['run', action, payload]),
		openDiff: (entry, group) => calls.push(['openDiff', entry.path, group]),
		openFile: (entry) => calls.push(['openFile', entry.path]),
		quoteConflict: (entry) => calls.push(['quote', entry.path]),
		confirmDiscard: (entry, group) => calls.push(['confirmDiscard', entry.path, group]),
		copyPath: (path) => calls.push(['copyPath', path]),
	}
	const release = attachPanelRuntime('session-1', 31, { current: panel })
	try {
		const actions = changeMenuActions({ sessionId: 'session-1', path: 'src/app.ts', code: ' M', group: 'worktree' })
		assert.deepEqual(plain(actions.map((action) => action.id)), ['changes', 'file', 'stage', 'discard', 'copyPath'])
		assert.equal(actions[0].label, 'menu.changes')
		// The modification verbs and the path copy open new groups.
		assert.deepEqual(plain(actions.map((action) => action.separatorBefore === true)), [false, false, true, false, true])
		assert.equal(actions[3].danger, true, 'discarding is the destructive one')
		actions[2].run()
		actions[3].run()
		assert.deepEqual(plain(calls), [
			['run', 'stage', { paths: ['src/app.ts'] }],
			['confirmDiscard', 'src/app.ts', 'worktree'],
		])

		// A row whose panel unmounted yields no actions, not a dead menu.
		release()
		assert.deepEqual(plain(changeMenuActions({ sessionId: 'session-1', path: 'src/app.ts', group: 'worktree' })), [])
	} finally {
		release()
	}
})

test('a row composes the context-menu trigger with its own Enter', () => {
	const { plugin } = loadClient()
	const { ChangeRow, CHANGE_TARGET } = plugin.__test
	const opened = []
	const targets = []
	const useContextMenu = () => ({
		getTriggerProps: (target, handlers) => {
			targets.push(target)
			return { ...handlers, tabIndex: 0, onContextMenu: () => opened.push('menu') }
		},
	})
	const row = ChangeRow({
		entry: { path: 'src/app.ts', code: ' M', additions: 1, deletions: 0 },
		group: 'worktree',
		busy: false,
		t: (key) => key,
		sessionId: 'session-1',
		panelId: 42,
		useContextMenu,
		onOpenDiff: (entry, group) => opened.push(`diff:${entry.path}:${group}`),
		onOpenFile: (entry) => opened.push(`file:${entry.path}`),
		onStage: (entry) => opened.push(`stage:${entry.path}`),
		onUnstage: (entry) => opened.push(`unstage:${entry.path}`),
		onDiscard: (entry, group) => opened.push(`discard:${entry.path}:${group}`),
		onQuote: (entry) => opened.push(`quote:${entry.path}`),
	})
	assert.equal(row.props.tabIndex, 0)
	assert.equal(typeof row.props.onContextMenu, 'function')
	assert.deepEqual(JSON.parse(JSON.stringify(targets[0])), {
		kind: CHANGE_TARGET,
		value: { sessionId: 'session-1', panel: 42, path: 'src/app.ts', code: ' M', group: 'worktree' },
	})
	row.props.onClick()
	row.props.onKeyDown({ key: 'Enter', preventDefault: () => {} })
	row.props.onContextMenu()
	assert.deepEqual(opened, ['diff:src/app.ts:worktree', 'diff:src/app.ts:worktree', 'menu'])

	// Hover actions, in Cursor's order, live in the row's last cell.
	const actions = row.children[4]
	assert.equal(actions.props.className, 'gp-row-actions')
	assert.deepEqual(
		elementsOf(actions)
			.filter((button) => button.props?.label !== undefined)
			.map((button) => button.props.label),
		['row.openFile', 'row.discard', 'row.stage'],
	)
})

test('a build without the shared menu still gives the row a keyboard stop', () => {
	const { plugin } = loadClient()
	const { ChangeRow } = plugin.__test
	const opened = []
	const row = ChangeRow({
		entry: { path: 'src/app.ts', code: ' M', additions: 0, deletions: 0 },
		group: 'staged',
		busy: false,
		t: (key) => key,
		sessionId: 'session-1',
		useContextMenu: undefined,
		onOpenDiff: (entry, group) => opened.push(`diff:${entry.path}:${group}`),
		onOpenFile: () => {},
		onStage: () => {},
		onUnstage: () => {},
		onDiscard: () => {},
		onQuote: () => {},
	})
	assert.equal(row.props.tabIndex, 0)
	assert.equal(row.props.onContextMenu, undefined)
	row.props.onKeyDown({ key: 'Enter', preventDefault: () => {} })
	assert.deepEqual(opened, ['diff:src/app.ts:staged'])
})

test('parsePatch tracks both line numbers and counts', () => {
	const { plugin } = loadClient()
	const patch = [
		'diff --git a/a.txt b/a.txt',
		'index 5626abf..814f4a4 100644',
		'--- a/a.txt',
		'+++ b/a.txt',
		'@@ -1 +1,2 @@',
		' one',
		'+two',
		'-three',
		'',
	].join('\n')
	const parsed = plugin.__test.parsePatch(patch)
	assert.equal(parsed.additions, 1)
	assert.equal(parsed.deletions, 1)
	const context = parsed.rows.find((row) => row.kind === 'context' && row.text === 'one')
	assert.equal(context.oldNo, 1)
	assert.equal(context.newNo, 1)
	const added = parsed.rows.find((row) => row.kind === 'add')
	assert.equal(added.newNo, 2)
	const removed = parsed.rows.find((row) => row.kind === 'del')
	assert.equal(removed.oldNo, 2)
	assert.equal(parsed.truncated, false)
})

test('parsePatch caps a very long patch instead of growing without bound', () => {
	const { plugin } = loadClient()
	const patch = ['@@ -1 +1 @@', ...Array.from({ length: 40 }, (_, index) => `+line ${index}`)].join('\n')
	const parsed = plugin.__test.parsePatch(patch, 10)
	assert.equal(parsed.rows.length, 10)
	assert.equal(parsed.truncated, true)
})

test('parsePatch groups rows by file and reads the file status', () => {
	const { plugin } = loadClient()
	const patch = [
		'diff --git a/src/app.js b/src/app.js',
		'index 1111111..2222222 100644',
		'--- a/src/app.js',
		'+++ b/src/app.js',
		'@@ -1,2 +1,2 @@ function boot()',
		'-const a = 1',
		'+const a = 2',
		' same',
		'diff --git a/docs/new.md b/docs/new.md',
		'new file mode 100644',
		'index 0000000..3333333',
		'--- /dev/null',
		'+++ b/docs/new.md',
		'@@ -0,0 +1,2 @@',
		'+# New',
		'+body',
	].join('\n')
	const parsed = plugin.__test.parsePatch(patch)
	assert.equal(parsed.files.length, 2)
	assert.equal(parsed.files.map((file) => file.path).join('|'), 'src/app.js|docs/new.md')
	assert.equal(parsed.files[0].status, 'modified')
	assert.equal(parsed.files[0].additions, 1)
	assert.equal(parsed.files[1].status, 'added')
	assert.equal(parsed.files[1].additions, 2)
	assert.equal(parsed.rows.filter((row) => row.kind === 'add').find((row) => row.text === '# New').file, 1)
	assert.equal(parsed.rows.find((row) => row.kind === 'hunk' && row.section === 'function boot()') !== undefined, true)
	// Header lines collapse into `files`; they must not become noise rows.
	assert.equal(parsed.rows.some((row) => row.text.startsWith('diff --git') || row.text.startsWith('index ')), false)
})

test('parsePatch decodes quoted paths and marks deletions', () => {
	const { plugin } = loadClient()
	const patch = [
		'diff --git "a/my file.txt" "b/my file.txt"',
		'deleted file mode 100644',
		'--- "a/my file.txt"',
		'+++ /dev/null',
		'@@ -1 +0,0 @@',
		'-gone',
	].join('\n')
	const parsed = plugin.__test.parsePatch(patch)
	assert.equal(parsed.files.length, 1)
	assert.equal(parsed.files[0].path, 'my file.txt')
	assert.equal(parsed.files[0].status, 'deleted')
	assert.equal(parsed.files[0].deletions, 1)
})

test('an untracked synthetic patch becomes one added file', () => {
	const { plugin } = loadClient()
	const patch = ['--- /dev/null', '+++ b/notes/new.txt', '@@ -0,0 +1,2 @@', '+one', '+two'].join('\n')
	const parsed = plugin.__test.parsePatch(patch)
	assert.equal(parsed.files.length, 1)
	assert.equal(parsed.files[0].path, 'notes/new.txt')
	assert.equal(parsed.files[0].status, 'added')
	assert.equal(parsed.files[0].additions, 2)
})

test('wordDiff keeps the unchanged prefix and suffix out of the wash', () => {
	const { plugin } = loadClient()
	const changed = plugin.__test.wordDiff('const value = 1', 'const value = 2')
	assert.equal(changed.old.join(','), '14,15')
	assert.equal(changed.new.join(','), '14,15')
	assert.equal(plugin.__test.wordDiff('same line', 'same line'), null)
	// Trailing whitespace is not the change worth marking.
	const trailing = plugin.__test.wordDiff('let a = 1 ', 'let a = 2 ')
	assert.equal(trailing.old.join(','), '8,9')
	assert.equal(trailing.new.join(','), '8,9')
})

test('languageOf maps extensions to the colouring families', () => {
	const { plugin } = loadClient()
	const languageOf = plugin.__test.languageOf
	assert.equal(languageOf('src/client.ts'), 'js')
	assert.equal(languageOf('package.json'), 'json')
	assert.equal(languageOf('styles/site.scss'), 'css')
	assert.equal(languageOf('public/index.html'), 'html')
	assert.equal(languageOf('README.md'), 'md')
	assert.equal(languageOf('scripts/run.sh'), 'sh')
	assert.equal(languageOf('conf/app.yaml'), 'yaml')
	assert.equal(languageOf('assets/logo.bin'), 'plain')
})

test('tokenizeLine keeps the text intact and colours keywords, strings and comments', () => {
	const { plugin } = loadClient()
	const line = 'const answer = "42" // the answer'
	const result = plugin.__test.tokenizeLine(line, 'js')
	assert.equal(result.tokens.map((token) => token.text).join(''), line)
	assert.equal(result.tokens.find((token) => token.text === 'const').cls, 'keyword')
	assert.equal(result.tokens.find((token) => token.text === '"42"').cls, 'string')
	assert.equal(result.tokens.find((token) => token.text === '// the answer').cls, 'comment')
})

test('tokenizeLine colours JSON keys differently from values', () => {
	const { plugin } = loadClient()
	const result = plugin.__test.tokenizeLine('  "name": "value",', 'json')
	assert.equal(result.tokens.find((token) => token.text === '"name"').cls, 'key')
	assert.equal(result.tokens.find((token) => token.text === '"value"').cls, 'string')
})

test('splitCommitPatch lifts the commit message off a git show patch', () => {
	const { plugin } = loadClient()
	const raw = [
		'0123456789abcdef0123456789abcdef01234567',
		'Ann Example <ann@example.com>',
		'2026-01-02 10:00:00 +0800',
		'Fix the thing',
		'',
		'Second paragraph.',
		'',
		'diff --git a/x.txt b/x.txt',
		'index 1111111..2222222 100644',
		'--- a/x.txt',
		'+++ b/x.txt',
		'@@ -1 +1 @@',
		'-old',
		'+new',
	].join('\n')
	const split = plugin.__test.splitCommitPatch(raw)
	assert.equal(split.commit.hash, '0123456789abcdef0123456789abcdef01234567')
	assert.equal(split.commit.author, 'Ann Example')
	assert.equal(split.commit.subject, 'Fix the thing')
	assert.equal(split.commit.body, 'Second paragraph.')
	assert.equal(split.patch.startsWith('diff --git a/x.txt'), true)
	assert.equal(plugin.__test.splitCommitPatch('diff --git a/x b/x\n').commit, null)
})

test('diffStatBlocks turns additions and deletions into five overview blocks', () => {
	const { plugin } = loadClient()
	assert.equal(plugin.__test.diffStatBlocks(12, 0).join(','), 'add,add,add,add,add')
	assert.equal(plugin.__test.diffStatBlocks(0, 12).join(','), 'del,del,del,del,del')
	const mixed = plugin.__test.diffStatBlocks(8, 2)
	assert.equal(mixed.length, 5)
	assert.equal(mixed.includes('add'), true)
	assert.equal(mixed.includes('del'), true)
	assert.equal(plugin.__test.diffStatBlocks(0, 0).length, 0)
})

test('layoutGraph keeps a merge in two lanes and a straight history in one', () => {
	const { plugin } = loadClient()
	const linear = [
		{ hash: 'c3', parents: ['c2'] },
		{ hash: 'c2', parents: ['c1'] },
		{ hash: 'c1', parents: [] },
	]
	const flat = plugin.__test.layoutGraph(linear)
	assert.equal(flat.laneCount, 1)
	assert.deepEqual(JSON.parse(JSON.stringify(flat.rows.map((row) => row.lane))), [0, 0, 0])

	const merge = [
		{ hash: 'm', parents: ['a', 'b'] },
		{ hash: 'a', parents: ['root'] },
		{ hash: 'b', parents: ['root'] },
		{ hash: 'root', parents: [] },
	]
	const drawn = plugin.__test.layoutGraph(merge)
	assert.equal(drawn.laneCount, 2)
	assert.equal(drawn.rows[0].lane, 0)
	assert.equal(drawn.rows[1].lane, 0, 'the first parent takes the merge lane')
	assert.equal(drawn.rows[2].lane, 1, 'the second parent gets its own lane')
	assert.equal(drawn.rows[0].edges.length, 2)
})

test('graphShapes draws straight lanes, curved merges and a ring node', () => {
	const { plugin } = loadClient()
	const { layoutGraph, graphShapes } = plugin.__test

	const flat = layoutGraph([
		{ hash: 'b', parents: ['a'] },
		{ hash: 'a', parents: [] },
	])
	const row = graphShapes(flat.rows[0], flat.laneCount)
	assert.equal(row.width, 16, 'one lane keeps the padding on both sides')
	assert.equal(row.height, 36)
	assert.equal(row.edges.length, 1)
	assert.match(row.edges[0].d, /^M8 18L8 36$/, 'a lane that holds is a straight line')
	assert.equal(row.node.cx, 8)
	assert.equal(row.node.merge, false)
	assert.equal(row.node.radius, 4, 'a plain commit draws a small node')

	const merged = layoutGraph([
		{ hash: 'm', parents: ['a', 'b'] },
		{ hash: 'a', parents: ['root'] },
		{ hash: 'b', parents: ['root'] },
		{ hash: 'root', parents: [] },
	])
	const mergeRow = graphShapes(merged.rows[0], merged.laneCount)
	assert.equal(mergeRow.edges.length, 2)
	const curved = mergeRow.edges.filter((edge) => edge.d.includes('C'))
	assert.equal(curved.length, 1, 'the second parent bends into its own lane')
	assert.match(curved[0].d, /^M8 18C8 [\d.]+ 20 [\d.]+ 20 36$/)
	assert.equal(mergeRow.width, 28, 'two lanes widen the canvas by one lane width (12px)')
	assert.equal(mergeRow.node.merge, true)
	assert.ok(mergeRow.node.radius > row.node.radius, 'a merge draws a larger node')
})

test('the graph badges name the checkout, collapse the rest, and skip remote HEADs', () => {
	const { plugin } = loadClient()
	// `Array.from` keeps the result on this realm: the bundle's arrays belong to the vm.
	const summarize = (badges) => Array.from(badges, (badge) => `${badge.kind}:${badge.names.join('|')}:${badge.named}`)
	const refs = [
		{ kind: 'branch', name: 'feat/store-control' },
		{ kind: 'head', name: 'master' },
		{ kind: 'remote', name: 'origin/master' },
		{ kind: 'remote', name: 'origin/HEAD' },
		{ kind: 'tag', name: 'v1.0.0' },
	]

	// Default: the checkout plus the branch it tracks. Stray local branches,
	// tags and the remote's symbolic HEAD are not badges (Cursor's `filter`).
	assert.deepEqual(summarize(plugin.__test.graphBadges(refs, { upstream: 'origin/master' })), [
		'head:master:true',
		'remote:origin/master:false',
	])

	// "全部引用": every ref of the row is eligible, but still only one is named.
	assert.deepEqual(summarize(plugin.__test.graphBadges(refs, { upstream: 'origin/master', all: true })), [
		'head:master:true',
		'remote:origin/master:false',
		'branch:feat/store-control:false',
		'tag:v1.0.0:false',
	])

	// The named badge comes first; the rest are icon-only compact pills.
	const rendered = plugin.__test.Refs({ refs, upstream: 'origin/master', t: (key) => key })
	assert.equal(rendered.length, 2)
	assert.equal(rendered[0].props.className, 'gp-ref head')
	assert.equal(rendered[0].children[2].children[0], 'master')
	assert.equal(rendered[1].props.className, 'gp-ref remote compact')
	assert.equal(rendered[1].children[0], null, 'one remote needs no count')
	assert.equal(rendered[1].children[2], null, 'compact badges keep the name in the tooltip')

	// A repo without an upstream keeps only the checkout on its row.
	assert.deepEqual(summarize(plugin.__test.graphBadges([{ kind: 'head', name: 'main' }, { kind: 'remote', name: 'origin/main' }])), [
		'head:main:true',
	])
	// A remote branch that is the row's only ref does carry its name, the way
	// Cursor names `upstream/main` on the commit it points at.
	assert.deepEqual(summarize(plugin.__test.graphBadges([{ kind: 'remote', name: 'origin/master' }], { upstream: 'origin/master' })), [
		'remote:origin/master:true',
	])
	assert.equal(plugin.__test.graphBadges(undefined).length, 0)
})

test('a row with three remote refs collapses them into one counted cloud', () => {
	const { plugin } = loadClient()
	const refs = [
		{ kind: 'head', name: 'main' },
		{ kind: 'remote', name: 'origin/main' },
		{ kind: 'remote', name: 'origin/release' },
		{ kind: 'remote', name: 'upstream/main' },
	]
	const badges = plugin.__test.graphBadges(refs, { upstream: 'origin/main', all: true })
	assert.deepEqual(
		Array.from(badges, (badge) => `${badge.kind}:${badge.names.length}:${badge.named}`),
		['head:1:true', 'remote:3:false'],
	)
	const rendered = plugin.__test.Refs({ refs, upstream: 'origin/main', all: true, t: (key) => key })
	assert.equal(rendered[1].props.className, 'gp-ref remote compact')
	assert.equal(rendered[1].children[0].children[0], '3')
})

test('commitStats totals a commit menu’s file, addition and deletion figures', () => {
	const { plugin } = loadClient()
	const stats = plugin.__test.commitStats([
		{ path: 'a.php', additions: 30, deletions: 5 },
		{ path: 'b.php', additions: 25, deletions: 5 },
		{ path: 'logo.png', additions: 0, deletions: 0, binary: true },
		{ path: 'odd.ts', additions: 'nope', deletions: undefined },
	])
	assert.deepEqual(plain(stats), { files: 4, additions: 55, deletions: 10 })
	assert.deepEqual(plain(plugin.__test.commitStats(undefined)), { files: 0, additions: 0, deletions: 0 })
})

test('the commit hover card opens beside a row and clamps inside narrow windows', () => {
	const { plugin } = loadClient()
	const place = plugin.__test.commitTipPosition
	const beside = place(
		{ left: 1000, right: 1280, top: 200, bottom: 236 },
		{ width: 420, height: 300 },
		{ width: 1280, height: 800 },
	)
	assert.deepEqual(plain(beside), { left: 572, top: 200, side: 'left' })

	const below = place(
		{ left: 200, right: 560, top: 100, bottom: 136 },
		{ width: 420, height: 300 },
		{ width: 600, height: 900 },
	)
	assert.deepEqual(plain(below), { left: 140, top: 144, side: 'below' })

	const above = place(
		{ left: 40, right: 460, top: 300, bottom: 340 },
		{ width: 420, height: 300 },
		{ width: 500, height: 600 },
	)
	assert.equal(above.side, 'above')
	assert.equal(above.top, 12, 'the card starts at the window margin, never off-screen')
	assert.equal(above.left, 40)

	const tall = place(
		{ left: 1000, right: 1280, top: 600, bottom: 636 },
		{ width: 420, height: 780 },
		{ width: 1280, height: 800 },
	)
	assert.equal(tall.side, 'left')
	assert.equal(tall.top, 12)
})

test('the commit hover card carries every piece of the reference card, in order', async () => {
	const { plugin } = loadClient()
	const { CommitTip, messages } = plugin.__test
	const t = (key) => messages.zh[key] ?? key
	const now = Date.now()
	const commit = {
		hash: '1b45c32abcdef0123456789abcdef01234567',
		short: '1b45c32',
		author: 'curleaf',
		at: Math.floor(now / 1000),
		subject: 'fix(tenant): 修正卖场公众号网页授权域名并补配置校验',
		body: '多租户下场景域名此前被部署级 WAP_DOMAIN 覆盖。\n同时补齐格式校验。',
		refs: [
			{ kind: 'head', name: 'master' },
			{ kind: 'remote', name: 'origin/master' },
		],
	}
	const files = [
		{ path: 'a.php', additions: 30, deletions: 5 },
		{ path: 'b.php', additions: 25, deletions: 5 },
	]
	const copied = []
	const card = CommitTip({
		t,
		commit,
		load: { hash: commit.hash, status: 'ready', detail: { commit: { hash: commit.hash, files } } },
		anchor: { left: 1000, right: 1280, top: 200, bottom: 236 },
		onCopy: (value) => copied.push(value.hash),
	})
	assert.equal(card.props.className, 'gp-commit-tip')
	assert.equal(card.props.role, 'dialog', 'the card may hold the copy action, so it is a non-modal dialog')
	assert.equal(card.props['aria-label'], commit.subject)
	assert.equal(card.props.tabIndex, -1, 'Tab from the focused row can land on the card and read its label')
	assert.equal(card.props['data-side'], 'left')
	const nodes = elementsOf(card)
	const classes = nodes.map((node) => node.props?.className).filter(Boolean)
	const byClass = (name) => nodes.find((node) => node.props?.className === name)
	assert.deepEqual(
		classes.filter((name) => ['gp-tip-message', 'gp-tip-stats', 'gp-tip-refs', 'gp-tip-footer'].includes(name)),
		['gp-tip-message', 'gp-tip-stats', 'gp-tip-refs', 'gp-tip-footer'],
	)
	assert.equal(byClass('gp-tip-author-name').children[0], 'curleaf')
	assert.ok(elementsOf(byClass('gp-tip-time')).some((node) => node.type === 'time'))
	assert.equal(byClass('gp-tip-subject').children[0], commit.subject)
	assert.equal(byClass('gp-tip-body').children[0], commit.body)
	assert.equal(byClass('gp-tip-files').children[0], '2 个文件已更改')
	assert.equal(byClass('gp-tip-add').children[0], '+55')
	assert.equal(byClass('gp-tip-del').children[0], '-10')
	const refNames = nodes.filter((node) => node.props?.className === 'gp-tip-ref-name').map((node) => node.children[0])
	assert.deepEqual(refNames, ['master', 'origin/master'])
	const refIcons = nodes.filter((node) => node.props?.className === 'gp-tip-ref head' || node.props?.className === 'gp-tip-ref remote')
	assert.equal(refIcons.length, 2, 'every ref of the commit is named in the card, not collapsed')
	assert.equal(byClass('gp-tip-hash').children[0], '1b45c32')
	const copy = nodes.find((node) => node.type === 'button')
	assert.equal(copy.props['aria-label'], '复制完整 hash')
	copy.props.onClick()
	await Promise.resolve()
	await Promise.resolve()
	assert.deepEqual(plain(copied), [commit.hash])
	assert.equal(messages.zh['graph.tip.loading'], '正在读取改动统计…')
	assert.equal(messages.en['graph.tip.loading'], 'Loading change stats…')

	// English keeps singular agreement, and the card degrades cleanly through
	// loading, failure and a commit that touches no files.
	const en = (key) => messages.en[key] ?? key
	const single = CommitTip({
		t: en,
		commit,
		load: {
			hash: commit.hash,
			status: 'ready',
			detail: { commit: { hash: commit.hash, files: [{ path: 'a.php', additions: 1, deletions: 0 }] } },
		},
		anchor: { left: 1000, right: 1280, top: 200, bottom: 236 },
	})
	assert.equal(elementsOf(single).find((node) => node.props?.className === 'gp-tip-files').children[0], '1 file changed')

	const loadingCard = CommitTip({
		t,
		commit,
		load: { hash: commit.hash, status: 'loading' },
		anchor: { left: 1000, right: 1280, top: 200, bottom: 236 },
	})
	const loadingNodes = elementsOf(loadingCard)
	assert.ok(loadingNodes.some((node) => node.props?.className === 'gp-tip-stats is-loading'))
	assert.ok(loadingNodes.some((node) => node.props?.className === 'gp-spinner'))
	assert.equal(
		loadingNodes.find((node) => node.props?.className === 'gp-tip-stats is-loading').children[1].children[0],
		'正在读取改动统计…',
	)

	const errorCard = CommitTip({
		t,
		commit,
		load: { hash: commit.hash, status: 'error' },
		anchor: { left: 1000, right: 1280, top: 200, bottom: 236 },
	})
	assert.equal(
		elementsOf(errorCard).find((node) => node.props?.className === 'gp-tip-stats is-error').children[0],
		'无法读取改动统计',
	)

	const emptyCard = CommitTip({
		t,
		commit,
		load: { hash: commit.hash, status: 'ready', detail: { commit: { hash: commit.hash, files: [] } } },
		anchor: { left: 1000, right: 1280, top: 200, bottom: 236 },
	})
	assert.equal(
		elementsOf(emptyCard).find((node) => node.props?.className === 'gp-tip-stats is-empty').children[0],
		'没有文件改动',
	)
})

test('a failed copy resolves to its own visible state, never a false success', async () => {
	const { plugin } = loadClient()
	const { attemptCopy, messages } = plugin.__test
	const commit = { hash: '1b45c32abcdef0123456789abcdef01234567' }
	assert.equal(await attemptCopy(() => undefined, commit), 'copied')
	assert.equal(await attemptCopy(() => Promise.resolve(), commit), 'copied')
	assert.equal(await attemptCopy(() => Promise.reject(new Error('denied')), commit), 'failed')
	assert.equal(await attemptCopy(() => { throw new Error('clipboard unavailable') }, commit), 'failed')
	assert.equal(await attemptCopy(undefined, commit), 'failed')
	assert.equal(messages.zh['graph.tip.copyFailed'], '复制失败')
	assert.equal(messages.en['graph.tip.copyFailed'], 'Copy failed')
})

test('relative time labels follow the panel locale', () => {
	const { plugin } = loadClient()
	const { relativeTime, messages } = plugin.__test
	const zh = (key) => messages.zh[key] ?? key
	const en = (key) => messages.en[key] ?? key
	const now = Date.now()
	const secondsAgo = (seconds) => now / 1000 - seconds
	assert.equal(relativeTime(secondsAgo(30), now, zh), '刚刚')
	assert.equal(relativeTime(secondsAgo(60), now, en), '1 minute ago')
	assert.equal(relativeTime(secondsAgo(120), now, zh), '2 分钟前')
	assert.equal(relativeTime(secondsAgo(7200), now, en), '2 hours ago')
	assert.equal(relativeTime(secondsAgo(3 * 86400), now, en), '3 days ago')
	assert.equal(relativeTime(secondsAgo(5 * 86400), now, zh), '5 天前')
})

test('a graph page appends lazily and does not repeat commits a moved history returned again', () => {
	const { plugin } = loadClient()
	const current = {
		upstream: 'origin/main',
		commits: [{ hash: 'c' }, { hash: 'b' }],
		skip: 0,
		hasMore: true,
	}
	const page = {
		root: '/repo',
		commits: [{ hash: 'b' }, { hash: 'a' }],
		skip: 2,
		hasMore: false,
	}
	const merged = plugin.__test.mergeGraphPage(current, page)
	assert.deepEqual(Array.from(merged.value.commits, (commit) => commit.hash), ['c', 'b', 'a'])
	assert.equal(merged.added, 2, 'the offset advances by the page length, not by the unique rows')
	assert.equal(merged.value.hasMore, false)
	assert.equal(merged.value.skip, 2)
	assert.equal(merged.value.upstream, 'origin/main')
	assert.equal(merged.value.root, '/repo')

	const { GraphFooter } = plugin.__test
	const more = GraphFooter({ t: (key) => key, loadingMore: false, hasMore: true, count: 60, onLoadMore: () => {} })
	assert.equal(more.type, 'button')
	assert.equal(more.props.className, 'gp-graph-more')
	const loading = GraphFooter({ t: (key) => key, loadingMore: true, hasMore: true, count: 60, onLoadMore: () => {} })
	assert.equal(loading.props.className, 'gp-graph-more is-loading')
	const end = GraphFooter({ t: (key) => key, loadingMore: false, hasMore: false, count: 60, onLoadMore: () => {} })
	assert.equal(end.props.className, 'gp-graph-more is-end')
	const short = GraphFooter({ t: (key) => key, loadingMore: false, hasMore: false, count: 5, onLoadMore: () => {} })
	assert.equal(short, null, 'a single-page history needs no footer at all')
	assert.equal(plugin.__test.messages.zh['graph.loadMore'], '加载更多提交')
	assert.equal(plugin.__test.messages.en['graph.loadMore'], 'Load more commits')
})

test('fileAddress builds a session file address that survives spaces and drive letters', () => {
	const { plugin } = loadClient()
	// An absolute path rides the session scope with its leading separator kept:
	// the file provider resolves it as absolute rather than workspace-relative.
	const address = plugin.__test.fileAddress('s1', '/home/me/repo/', 'src/a b.js')
	assert.equal(address, 'dsh-resource://file/session/s1//home/me/repo/src/a%20b.js')
	const windows = plugin.__test.fileAddress('s1', 'C:\\repo', 'a.js')
	assert.equal(windows, 'dsh-resource://file/session/s1/C:/repo/a.js')
})

test('splitPath keeps whole relative directories', () => {
	const { plugin } = loadClient()
	assert.deepEqual(JSON.parse(JSON.stringify(plugin.__test.splitPath('a.js'))), { dir: '', name: 'a.js' })
	assert.deepEqual(JSON.parse(JSON.stringify(plugin.__test.splitPath('a/b/c.js'))), { dir: 'a/b/', name: 'c.js' })
})

test('fill replaces only known placeholders', () => {
	const { plugin } = loadClient()
	assert.equal(plugin.__test.fill('a {n} b', { n: 2 }), 'a 2 b')
	assert.equal(plugin.__test.fill('a {missing} b', {}), 'a {missing} b')
})

test('a change row carries the right diff request, including untracked files', () => {
	const { plugin } = loadClient()
	const { diffRequestFor } = plugin.__test

	// The worktree group mixes modified and untracked files: the row's code decides.
	assert.deepEqual(
		JSON.parse(JSON.stringify(diffRequestFor({ path: 'a.js', code: '.M', letter: 'M' }, 'worktree', '/repo'))),
		{ path: 'a.js', cwd: '/repo' },
	)
	assert.deepEqual(
		JSON.parse(JSON.stringify(diffRequestFor({ path: 'new.js', code: '??', letter: 'U' }, 'worktree', '/repo'))),
		{ path: 'new.js', untracked: true, cwd: '/repo' },
	)
	assert.deepEqual(
		JSON.parse(JSON.stringify(diffRequestFor({ path: 'new.js', code: 'A.', letter: 'A' }, 'staged', '/repo'))),
		{ path: 'new.js', staged: true, cwd: '/repo' },
	)
})

test('a commit row carries the message its diff tab is titled with', () => {
	const { plugin } = loadClient()
	const { commitDiffRequest, DiffTitleView } = plugin.__test

	const params = commitDiffRequest(
		{ hash: '1b45c32abcdef0123456789', subject: 'fix(tenant): 修正卖场公众号绑定' },
		'/repo',
	)
	assert.deepEqual(JSON.parse(JSON.stringify(params)), {
		hash: '1b45c32abcdef0123456789',
		subject: 'fix(tenant): 修正卖场公众号绑定',
		cwd: '/repo',
	})
	// A subjectless commit and a tab opened without a checkout still work.
	assert.deepEqual(JSON.parse(JSON.stringify(commitDiffRequest({ hash: 'abcdef1' }))), { hash: 'abcdef1' })
	assert.deepEqual(JSON.parse(JSON.stringify(commitDiffRequest({ hash: 'abcdef1', subject: '  ' }, ''))), { hash: 'abcdef1' })

	const messages = plugin.__test.messages.zh
	const t = (key) => messages[key] ?? key
	const title = (navigationParams) =>
		DiffTitleView({ t, useTabInfo: () => ({ tab: { navigation: { params: navigationParams } } }) }).children[0]
	// The chip can name the commit before the patch arrives; older params still
	// fall back to the hash-only label.
	assert.equal(title(params), '1b45c32 - fix(tenant): 修正卖场公众号绑定')
	assert.equal(title({ hash: '1b45c32abcdef0123456789' }), '1b45c32 · 改动')
	assert.equal(title({ hash: '1b45c32', subject: '  ' }), '1b45c32 · 改动')
})

test('a discard request keeps untracked paths out of the tracked list', () => {
	const { plugin } = loadClient()
	const { discardRequestFor } = plugin.__test
	assert.deepEqual(JSON.parse(JSON.stringify(discardRequestFor({ path: 'a.js', code: '.M' }, 'worktree'))), { paths: ['a.js'] })
	assert.deepEqual(JSON.parse(JSON.stringify(discardRequestFor({ path: 'new.js', code: '??' }, 'worktree'))), { paths: [], untracked: ['new.js'] })
	assert.deepEqual(JSON.parse(JSON.stringify(discardRequestFor({ path: 'new.js', code: '??' }, 'untracked'))), { paths: [], untracked: ['new.js'] })
})

test('the change chip separates an untracked file from a conflict', () => {
	const { plugin } = loadClient()
	const { changeKindOf } = plugin.__test
	assert.equal(changeKindOf({ code: '??', letter: 'U' }), 'U')
	assert.equal(changeKindOf({ code: 'UU', letter: 'U' }), 'CONFLICT')
	// An 'AA' conflict would otherwise read as a plain added file.
	assert.equal(changeKindOf({ code: 'AA', letter: 'A' }, 'conflicts'), 'CONFLICT')
	assert.equal(changeKindOf({ code: '.M', letter: 'M' }), 'M')
	assert.equal(changeKindOf({ code: 'A.', letter: 'A' }), 'A')
	assert.equal(changeKindOf({ code: '.D', letter: 'D' }), 'D')
	assert.equal(changeKindOf({ code: 'R.', letter: 'R' }), 'R')
	assert.equal(changeKindOf({ code: '.T', letter: 'T' }), 'T')
	assert.equal(changeKindOf({}), 'M')
})

test('file icons resolve by name, longest suffix, then the generic page', () => {
	const { plugin } = loadClient()
	const { fileIconFor, FileTypeIcon, FILE_ICON_SVGS, FILE_ICON_SVGS_LIGHT, FILE_ICON_BY_EXTENSION, FILE_ICON_BY_NAME } = plugin.__test
	assert.equal(fileIconFor('src/client.js'), 'js')
	assert.equal(fileIconFor('src/client.tsx'), 'reactts')
	assert.equal(fileIconFor('package.json'), 'npm')
	assert.equal(fileIconFor('pnpm-lock.yaml'), 'pnpm')
	assert.equal(fileIconFor('styles/app.scss'), 'scss')
	assert.equal(fileIconFor('README.md'), 'markdown')
	assert.equal(fileIconFor('logo.svg'), 'svg')
	assert.equal(fileIconFor('logo.png'), 'image')
	assert.equal(fileIconFor('clip.mp4'), 'video')
	assert.equal(fileIconFor('font.woff2'), 'font')
	assert.equal(fileIconFor('bundle.zip'), 'zip')
	assert.equal(fileIconFor('run.sh'), 'shell')
	assert.equal(fileIconFor('Makefile'), 'gnu')
	assert.equal(fileIconFor('Dockerfile'), 'docker')
	assert.equal(fileIconFor('.gitignore'), 'git')
	// A deployment path can arrive with backslashes; the basename still decides.
	assert.equal(fileIconFor('src\\app\\main.ts'), 'typescript')
	// No exact name, no suffix: the generic page.
	assert.equal(fileIconFor('unknown.zzz'), 'file')

	// Every table entry must point at an icon the generated block actually carries.
	for (const [key, icon] of Object.entries({ ...FILE_ICON_BY_EXTENSION, ...FILE_ICON_BY_NAME })) {
		assert.ok(FILE_ICON_SVGS[icon], `${key} -> ${icon} is missing from FILE_ICON_SVGS`)
	}
	assert.ok(FILE_ICON_SVGS.file, 'the generic fallback exists')
	for (const [key, icon] of Object.entries(FILE_ICON_SVGS_LIGHT)) {
		assert.ok(FILE_ICON_SVGS[key], `light variant ${key} has no dark base`)
		assert.equal(icon.length, 2, `${key} light SVG is a [viewBox, body] pair`)
	}
	assert.ok(FILE_ICON_SVGS_LIGHT.js, 'VSCode Icons light variants are embedded')
	const rendered = FileTypeIcon({ path: 'src/client.js' })
	assert.deepEqual(
		elementsOf(rendered).filter((node) => node.type === 'svg').map((node) => node.props.className),
		['gp-ftype-dark', 'gp-ftype-light'],
	)
})

/**
 * Walk a stubbed React tree and collect every element node.
 * @param {unknown} node - element, array or text.
 * @param {object[]} [out] - accumulator.
 * @returns {object[]} every element with `type` and `props`.
 */
/**
 * Strip the vm realm's prototypes so `deepStrictEqual` compares plain data:
 * the bundle runs inside `vm.runInNewContext`, whose arrays are not this
 * realm's arrays.
 * @param {unknown} value - anything JSON-shaped.
 * @returns {unknown} the same data in this realm.
 */
function plain(value) {
	return JSON.parse(JSON.stringify(value))
}

function elementsOf(node, out = []) {
	if (node === null || node === undefined) return out
	if (Array.isArray(node)) {
		for (const item of node) elementsOf(item, out)
		return out
	}
	if (typeof node === 'object' && node.type !== undefined) {
		out.push(node)
		elementsOf(node.children, out)
	}
	return out
}

test('an image change previews in place instead of a binary diff', () => {
	const { plugin } = loadClient()
	const { previewsAsImage } = plugin.__test

	assert.equal(previewsAsImage({ path: 'shot.png', code: '.M', letter: 'M' }, 'worktree'), true)
	assert.equal(previewsAsImage({ path: 'logo.SVG', code: 'A.', letter: 'A' }, 'staged'), true)
	assert.equal(previewsAsImage({ path: 'new.webp', code: '??', letter: 'U' }, 'worktree'), true)
	// A deleted image has no work-tree bytes left to draw.
	assert.equal(previewsAsImage({ path: 'shot.png', code: '.D', letter: 'D' }, 'worktree'), false)
	// Conflicts keep the diff: the work-tree file is not a valid image any more.
	assert.equal(previewsAsImage({ path: 'shot.png', code: 'UU', letter: 'U' }, 'conflicts'), false)
	// Image-looking formats the previewer cannot render keep the diff too.
	assert.equal(previewsAsImage({ path: 'art.psd', code: '.M', letter: 'M' }, 'worktree'), false)
	// Everything textual keeps the diff.
	assert.equal(previewsAsImage({ path: 'src/client.js', code: '.M', letter: 'M' }, 'worktree'), false)
})

test('clicking an image row opens the preview, a text row opens the diff', () => {
	const { plugin } = loadClient()
	const { ChangeRow } = plugin.__test
	const t = (key) => key
	const base = {
		busy: false,
		t,
		onStage: () => {},
		onUnstage: () => {},
		onDiscard: () => {},
		onQuote: () => {},
	}

	const calls = []
	const imageRow = ChangeRow({
		...base,
		entry: { path: 'shot.png', code: '.M', letter: 'M' },
		group: 'worktree',
		onOpenDiff: () => calls.push('diff'),
		onOpenFile: () => calls.push('file'),
	})
	imageRow.props.onClick()
	assert.deepEqual(calls, ['file'])
	const imageLabels = elementsOf(imageRow).map((node) => node.props?.label).filter(Boolean)
	assert.ok(imageLabels.includes('row.openImage'), 'the only preview action is the image one')
	assert.equal(imageLabels.includes('row.openDiff'), false)

	calls.length = 0
	const textRow = ChangeRow({
		...base,
		entry: { path: 'src/client.js', code: '.M', letter: 'M' },
		group: 'worktree',
		onOpenDiff: () => calls.push('diff'),
		onOpenFile: () => calls.push('file'),
	})
	textRow.props.onClick()
	assert.deepEqual(calls, ['diff'])
	const textLabels = elementsOf(textRow).map((node) => node.props?.label).filter(Boolean)
	// Cursor's row: the click is the diff, so the inline actions are open file,
	// discard and stage — no separate diff button.
	assert.deepEqual(textLabels, ['row.openFile', 'row.discard', 'row.stage'])
})

test('the loading skeleton gives React style objects, not strings', () => {
	const { plugin } = loadClient()
	// React throws "The `style` prop expects a mapping ..." on a string style,
	// which unmounts the whole app while the first diff frame renders.
	const styled = elementsOf(plugin.__test.DiffSkeleton()).filter((node) => node.props?.style !== undefined)
	assert.ok(styled.length > 0, 'the skeleton still sizes its shimmering rows')
	for (const node of styled) assert.equal(typeof node.props.style, 'object', 'every style prop is an object')
})

test('the change badge renders the Source Control letter and a readable label', () => {
	const { plugin } = loadClient()
	const { ChangeBadge } = plugin.__test
	const t = (key) => key
	const untracked = ChangeBadge({ entry: { code: '??', letter: 'U' }, t })
	assert.equal(untracked.type, 'span')
	assert.equal(untracked.props.className, 'gp-change U')
	assert.equal(untracked.props.title, 'change.U')
	assert.equal(untracked.props['aria-label'], 'change.U')
	assert.deepEqual(untracked.children, ['U'])

	const renamed = ChangeBadge({ entry: { code: 'R.', letter: 'R', originalPath: 'old.js' }, t })
	assert.equal(renamed.props.className, 'gp-change R')
	assert.equal(renamed.props.title, 'change.R · old.js')
	assert.deepEqual(renamed.children, ['R'])

	const conflict = ChangeBadge({ entry: { code: 'UU', letter: 'U' }, t })
	assert.equal(conflict.props.className, 'gp-change CONFLICT')
	assert.equal(conflict.props.title, 'change.conflict')
	// Source Control marks conflicts with the exclamation, not a second glyph.
	assert.deepEqual(conflict.children, ['!'])
})

test('the branch chip folds ahead/behind into one summary', () => {
	const { plugin } = loadClient()
	const { branchSummaryOf } = plugin.__test
	assert.deepEqual(
		JSON.parse(JSON.stringify(branchSummaryOf({ branch: 'main', ahead: 2, behind: 1 }))),
		{ label: 'main', detached: false, ahead: 2, behind: 1 },
	)
	assert.deepEqual(
		JSON.parse(JSON.stringify(branchSummaryOf({ branch: null, detached: true, oid: 'cce8bbb8bc1a' }))),
		{ label: 'cce8bbb', detached: true, ahead: 0, behind: 0 },
	)
	assert.deepEqual(
		JSON.parse(JSON.stringify(branchSummaryOf({ branch: 'feat/x', ahead: 0, behind: 0 }))),
		{ label: 'feat/x', detached: false, ahead: 0, behind: 0 },
	)
})

test('the Session cwd prefers the workingDirectory projection and falls back to the summary', () => {
	const { plugin } = loadClient()
	const { sessionCwdOf } = plugin.__test
	assert.equal(sessionCwdOf('/repo/.agents/worktrees/dsh-7a3e', '/repo'), '/repo/.agents/worktrees/dsh-7a3e')
	assert.equal(sessionCwdOf(null, '/repo'), '/repo')
	assert.equal(sessionCwdOf('', '/repo'), '/repo')
	assert.equal(sessionCwdOf(undefined, undefined), undefined)
})

test('worktree helpers label rows and route occupied branches to their checkout', () => {
	const { plugin } = loadClient()
	const { branchActionOf, sameWorktreePath, worktreeLabelOf, worktreeNameOf } = plugin.__test

	assert.equal(worktreeNameOf('/repo/.agents/worktrees/dsh-7a3e/'), 'dsh-7a3e')
	assert.equal(worktreeNameOf('C:\\repo\\wt'), 'wt')
	assert.equal(worktreeLabelOf({ branch: 'feat/search', path: '/repo/wt' }), 'feat/search')
	assert.equal(worktreeLabelOf({ branch: null, head: '1234567890abcdef', detached: true, path: '/repo/wt' }), '1234567')
	assert.equal(worktreeLabelOf({ path: '/repo/wt' }), 'wt')
	assert.equal(sameWorktreePath('/repo/wt/', '/repo/wt'), true)
	assert.equal(sameWorktreePath('C:\\repo\\wt', 'C:/repo/wt'), true)
	assert.equal(sameWorktreePath('/repo/a', '/repo/b'), false)

	assert.deepEqual(plain(branchActionOf({ name: 'main', current: true, worktree: '/repo' }, '/repo')), { kind: 'current' })
	assert.deepEqual(plain(branchActionOf({ name: 'free', current: false, worktree: '' }, '/repo')), { kind: 'checkout' })
	assert.deepEqual(plain(branchActionOf({ name: 'feat', current: false, worktree: '/repo/wt' }, '/repo')), {
		kind: 'worktree',
		path: '/repo/wt',
	})
	assert.deepEqual(plain(branchActionOf({ name: 'feat', current: false, worktree: '/repo/wt' }, '/repo/wt')), {
		kind: 'current',
	})
})

test('the worktree bar offers read-only switching with a return banner', () => {
	const { plugin } = loadClient()
	const { WorktreeBar } = plugin.__test
	const t = (key) => key
	const props = {
		t,
		rows: [
			{ path: '/repo', name: 'repo', branch: 'main', current: true, primary: true, exists: true },
			{ path: '/repo/wt', name: 'wt', branch: 'feat/search', current: false, primary: false, exists: true },
		],
		sessionRoot: '/repo',
		viewRoot: '/repo',
		viewLabel: 'main',
		viewDir: 'repo',
		loading: false,
		busy: false,
		viewingOther: false,
		sessionLabel: 'main',
		onSelect: () => {},
		onRefresh: () => {},
		onReturn: () => {},
	}

	const current = WorktreeBar(props)
	assert.equal(current.props.className, 'gp-wt')
	assert.ok(elementsOf(current).some((node) => node.props.className === 'gp-wt-chip'))
	assert.ok(elementsOf(current).some((node) => node.props.className === 'gp-wt-badge session'))
	assert.equal(elementsOf(current).some((node) => node.props.className === 'gp-wt-banner'), false)

	let returned = 0
	const other = WorktreeBar({
		...props,
		viewRoot: '/repo/wt',
		viewLabel: 'feat/search',
		viewDir: 'wt',
		viewingOther: true,
		onReturn: () => (returned += 1),
	})
	const banner = elementsOf(other).find((node) => node.props.className === 'gp-wt-banner')
	assert.ok(banner !== undefined, 'another worktree gets the read-only return banner')
	const returnButton = elementsOf(banner).find(
		(node) => typeof node.props.className === 'string' && node.props.className.split(' ').includes('gp-wt-return'),
	)
	returnButton.props.onClick()
	assert.equal(returned, 1)

	assert.match(plugin.__test.messages.zh['worktree.menuHint'], /只切换面板视图/u)
	assert.match(plugin.__test.messages.en['worktree.menuHint'], /only changes the view/iu)
})

test('worktree rows only switch the view and refuse unavailable rows', () => {
	const { plugin } = loadClient()
	const { WorktreeMenuItem } = plugin.__test
	const t = (key) => key
	const entry = { path: '/repo/wt', name: 'wt', branch: 'feat/search', exists: true }
	let selected = ''
	const row = WorktreeMenuItem({
		t,
		entry,
		unavailable: false,
		isSession: false,
		isCurrent: false,
		busy: false,
		onSelect: (path) => (selected = path),
	})
	const buttons = elementsOf(row).filter((node) => node.type === 'button')
	assert.equal(buttons.length, 1)
	buttons[0].props.onClick()
	assert.equal(selected, '/repo/wt')

	// Git's unusable checkouts stay disabled.
	const unavailable = WorktreeMenuItem({
		t,
		entry: { ...entry, prunable: true },
		unavailable: true,
		isSession: false,
		isCurrent: false,
		busy: false,
		onSelect: () => {},
	})
	const unavailableButton = elementsOf(unavailable).find((node) => node.type === 'button')
	assert.equal(unavailableButton.props.disabled, true)
})

test('failures use the localized message and keep unknown Host errors', () => {
	const { plugin } = loadClient()
	const { errorTextOf } = plugin.__test
	const messages = plugin.__test.messages
	const zh = (key) => messages.zh[key] ?? key
	assert.equal(
		errorTextOf({ code: 'branch-in-use', message: 'occupied', details: { worktree: '/repo/wt' } }, zh),
		'该分支已在另一个工作树检出：/repo/wt',
	)
	assert.equal(
		errorTextOf({ code: 'http', message: 'HTTP 401', details: { status: 401 } }, zh),
		messages.zh['error.unauthorized'],
	)
	assert.equal(
		errorTextOf({ code: 'http', message: 'HTTP 403', details: { status: 403 } }, zh),
		messages.zh['error.forbidden'],
	)
	assert.equal(
		errorTextOf(
			{ code: 'permission-denied', message: 'EACCES', details: { path: 'a.txt', reason: 'EACCES: permission denied' } },
			zh,
		),
		`${messages.zh['error.permissionDenied'].replace('{path}', 'a.txt')}：EACCES: permission denied`,
	)
	// A running Host from before the coded refusal still prints raw stderr; the
	// browser gives that the same plain-language explanation after a refresh.
	assert.equal(
		errorTextOf(
			{ code: 'git-failed', message: "fatal: Unable to create '/repo/.git/index.lock': Permission denied", details: { path: 'a.txt' } },
			zh,
		),
		`${messages.zh['error.permissionDenied'].replace('{path}', 'a.txt')}：fatal: Unable to create '/repo/.git/index.lock': Permission denied`,
	)
	assert.equal(
		errorTextOf({ code: 'failed', message: 'EACCES: permission denied, unlink x', details: {} }, zh),
		`${messages.zh['error.permissionDeniedNoPath']}：EACCES: permission denied, unlink x`,
	)
	assert.equal(errorTextOf({ code: 'unknown', message: 'Host said no' }, zh), 'Host said no')
})

test('the confirmation dialog is a window-level Claude-style modal with one destructive decision', () => {
	const { plugin, portals } = loadClient()
	const { ConfirmDialog, discardConfirmationFor, messages, FileTypeIcon } = plugin.__test
	const zh = (key) => messages.zh[key] ?? key
	const discarded = []
	const canceled = []
	const dialog = ConfirmDialog({
		t: zh,
		confirming: discardConfirmationFor({ path: 'src/app.ts', letter: 'M', code: ' M' }, 'worktree'),
		repo: { counts: { staged: 0, changes: 0, untracked: 0 } },
		busy: false,
		onCancel: () => canceled.push(true),
		onConfirm: () => discarded.push(true),
	})
	assert.equal(portals.length, 1, 'the dialog is portaled to the document, not trapped in the sidebar')
	assert.equal(portals[0].node, dialog)
	assert.equal(portals[0].container.nodeType, 1)
	const nodes = elementsOf(dialog)
	assert.equal(dialog.props.className, 'gp-confirm-scrim')
	assert.ok(nodes.some((node) => node.props.className === 'gp-confirm'))
	const card = nodes.find((node) => node.props.className === 'gp-confirm')
	assert.equal(card.props.role, 'alertdialog')
	assert.equal(card.props['aria-modal'], 'true')
	const titleNode = nodes.find((node) => node.props.className === 'gp-confirm-title')
	const textNode = nodes.find((node) => node.props.className === 'gp-confirm-text')
	const pathNode = nodes.find((node) => node.props.className === 'gp-confirm-target-path')
	const targetNode = nodes.find((node) => node.props.className === 'gp-confirm-target')
	assert.equal(card.props['aria-labelledby'], titleNode.props.id)
	assert.equal(card.props['aria-describedby'], `${textNode.props.id} ${targetNode.props.id}`)
	assert.equal(card.props['aria-busy'], undefined)
	assert.equal(titleNode.children[0], messages.zh['confirm.discardOne'])
	assert.equal(textNode.children[0], messages.zh['confirm.discardOneBody'])
	assert.equal(pathNode.children[0], 'src/app.ts', 'the target path has its own quiet row')
	const targetIconNode = nodes.find((node) => node.props.className === 'gp-confirm-target-icon')
	assert.ok(
		elementsOf(targetIconNode).some((node) => node.type === FileTypeIcon),
		'the target row uses the same VSCode file icon component as the change rows',
	)
	assert.equal(nodes.some((node) => node.props.className === 'gp-confirm-head'), false)
	assert.equal(nodes.some((node) => node.props.className === 'gp-confirm-icon'), false)

	const buttons = nodes.filter((node) => node.type === 'button')
	assert.equal(buttons.length, 2, 'cancel and the destructive decision, no stray close button')
	const cancel = buttons.find((node) => node.props.className === 'gp-confirm-cancel')
	const confirm = buttons.find((node) => node.props.className === 'gp-danger')
	assert.equal(cancel.props.autoFocus, true, 'focus starts on the safe choice')
	assert.equal(cancel.children[0], messages.zh['confirm.cancel'])
	assert.equal(confirm.children[1], messages.zh['confirm.discard'])
	cancel.props.onClick()
	confirm.props.onClick()
	assert.equal(canceled.length, 1)
	assert.equal(discarded.length, 1)

	// Clicking the mask dismisses only when the press also started there; a drag
	// that began inside the card must not count as an outside click.
	const outsidePress = { target: 'outside' }
	const insidePress = { target: 'inside' }
	canceled.length = 0
	dialog.props.onMouseDown({ target: insidePress, currentTarget: outsidePress })
	dialog.props.onClick({ target: outsidePress, currentTarget: outsidePress })
	assert.equal(canceled.length, 0, 'a drag from inside the card keeps it open')
	dialog.props.onMouseDown({ target: outsidePress, currentTarget: outsidePress })
	dialog.props.onClick({ target: outsidePress, currentTarget: outsidePress })
	assert.equal(canceled.length, 1)

	// While the Host writes, both decisions disable and the dialog owns busy state.
	const busyDialog = ConfirmDialog({
		t: zh,
		confirming: discardConfirmationFor({ path: 'src/app.ts', letter: 'M', code: ' M' }, 'worktree'),
		repo: { counts: { staged: 0, changes: 0, untracked: 0 } },
		busy: true,
		onCancel: () => {},
		onConfirm: () => {},
	})
	const busyNodes = elementsOf(busyDialog)
	assert.equal(busyNodes.find((node) => node.props.className === 'gp-confirm').props['aria-busy'], true)
	assert.equal(busyNodes.filter((node) => node.type === 'button').every((node) => node.props.disabled === true), true)
	assert.equal(busyNodes.some((node) => node.props.className === 'gp-spinner'), true)

	// A file absent from HEAD can only be deleted; the copy and target state say so.
	const newFile = discardConfirmationFor({ path: 'docs/new.docx', letter: 'U', code: '??' }, 'worktree')
	assert.equal(newFile.newFile, true)
	const newDialog = ConfirmDialog({
		t: zh,
		confirming: newFile,
		repo: undefined,
		busy: false,
		onCancel: () => {},
		onConfirm: () => {},
	})
	const newText = elementsOf(newDialog).find((node) => node.props.className === 'gp-confirm-text').children[0]
	assert.equal(newText, messages.zh['confirm.discardNewBody'])
	assert.ok(newText.includes('删除'))

	// "Discard all" counts every file the Host will touch.
	const all = ConfirmDialog({
		t: zh,
		confirming: { kind: 'discardAll' },
		repo: { counts: { staged: 1, changes: 2, untracked: 3 } },
		busy: false,
		onCancel: () => {},
		onConfirm: () => {},
	})
	const allNodes = elementsOf(all)
	const allText = allNodes.find((node) => node.props.className === 'gp-confirm-text').children[0]
	assert.ok(allText.includes('6'), 'the dialog names the file count')
	assert.equal(allText, messages.zh['confirm.discardAllBody'].replace('{count}', '6'))
	assert.equal(allNodes.some((node) => node.props.className === 'gp-confirm-target'), false)

	// The "all" copy does not claim there are untracked files when there are none,
	// and added files count as deletions rather than restorations.
	const trackedOnly = ConfirmDialog({
		t: zh,
		confirming: { kind: 'discardAll' },
		repo: { counts: { staged: 1, changes: 1, untracked: 0 } },
		busy: false,
		onCancel: () => {},
		onConfirm: () => {},
	})
	assert.equal(
		elementsOf(trackedOnly).find((node) => node.props.className === 'gp-confirm-text').children[0],
		messages.zh['confirm.discardAllTrackedBody'].replace('{count}', '2'),
	)
	const untrackedOnly = ConfirmDialog({
		t: zh,
		confirming: { kind: 'discardAll' },
		repo: { counts: { staged: 0, changes: 0, untracked: 2 } },
		busy: false,
		onCancel: () => {},
		onConfirm: () => {},
	})
	assert.equal(
		elementsOf(untrackedOnly).find((node) => node.props.className === 'gp-confirm-text').children[0],
		messages.zh['confirm.discardAllNewBody'].replace('{count}', '2'),
	)
	const addedOnly = ConfirmDialog({
		t: zh,
		confirming: { kind: 'discardAll' },
		repo: { staged: [{ path: 'new.ts', letter: 'A' }], changes: [], untracked: [] },
		busy: false,
		onCancel: () => {},
		onConfirm: () => {},
	})
	assert.equal(
		elementsOf(addedOnly).find((node) => node.props.className === 'gp-confirm-text').children[0],
		messages.zh['confirm.discardAllNewOneBody'].replace('{count}', '1'),
	)
	const addedAndTracked = ConfirmDialog({
		t: zh,
		confirming: { kind: 'discardAll' },
		repo: { staged: [{ path: 'new.ts', letter: 'A' }], changes: [{ path: 'old.ts', letter: 'M' }], untracked: [] },
		busy: false,
		onCancel: () => {},
		onConfirm: () => {},
	})
	assert.equal(
		elementsOf(addedAndTracked).find((node) => node.props.className === 'gp-confirm-text').children[0],
		messages.zh['confirm.discardAllBody'].replace('{count}', '2'),
	)

	// English keeps singular agreement for a one-file discard.
	const en = (key) => messages.en[key] ?? key
	const singleEnglish = ConfirmDialog({
		t: en,
		confirming: { kind: 'discardAll' },
		repo: { counts: { staged: 0, changes: 1, untracked: 0 } },
		busy: false,
		onCancel: () => {},
		onConfirm: () => {},
	})
	assert.equal(
		elementsOf(singleEnglish).find((node) => node.props.className === 'gp-confirm-text').children[0],
		'1 file will be restored to its last committed state. This cannot be undone.',
	)
	assert.equal(
		messages.en['discard.doneOne'].replace('{count}', '1'),
		'Discarded changes in 1 file',
	)
})

test('the panel reads its checkout from the workingDirectory projection', () => {
	const { plugin } = loadClient()
	const { GitPanelView } = plugin.__test
	const keys = []
	const sessions = { byId: { 'session-1': { cwd: '/repo' } } }
	const element = GitPanelView({
		t: (key) => key,
		sessionId: 'session-1',
		useProjection: (key) => {
			keys.push(key)
			return '/repo/.agents/worktrees/dsh-7a3e'
		},
		useSessions: (selector) => selector(sessions),
		useTabInfo: () => ({ tab: {} }),
		useContextMenu: (target) => target,
	})
	assert.deepEqual(keys, ['workingDirectory'])
	assert.equal(element.type, 'div')
	assert.equal(element.props.className, 'gp-root gp-panel')
})
