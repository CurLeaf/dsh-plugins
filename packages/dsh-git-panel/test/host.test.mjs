/**
 * Behaviour tests for the host half of `dsh-git-panel`.
 *
 * Everything the panel claims lives behind `perform(action, signal)`, so the
 * suite drives that seam against real temporary repositories and asserts the
 * payloads the browser renders. The parsers are also exercised on the exact
 * separator shapes git produces, because the NUL framing of `status -z` and
 * `numstat -z` is where a Git panel usually breaks.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { __internals, apply, perform } from '../lib/index.js'

const { containedPath, parseDecorations, parseGraph, parseNumstat, parseRefList, parseStatus, parseWorktreeList } = __internals

const SIGNAL = new AbortController().signal
/** The checkout these tests run from; the Host resolves the same root. */
const REPO_ROOT = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..'))

/**
 * Create one throwaway repository with an initial commit.
 * @returns {Promise<string>} its absolute path.
 */
async function repository() {
	const dir = await mkdtemp(join(tmpdir(), 'dsh-git-panel-'))
	const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' })
	git('init', '-q', '-b', 'main')
	git('config', 'user.email', 'tester@example.com')
	git('config', 'user.name', 'Tester')
	git('config', 'commit.gpgsign', 'false')
	await writeFile(join(dir, 'tracked.txt'), 'one\n')
	git('add', '.')
	git('commit', '-qm', 'feat: initial')
	return dir
}

/**
 * Create a repository plus one linked worktree on its own branch.
 * @returns {Promise<{ parent: string, dir: string, linked: string }>} paths.
 */
async function worktreeRepository() {
	const parent = await mkdtemp(join(tmpdir(), 'dsh-git-panel-wt-'))
	const dir = join(parent, 'repo')
	await mkdir(dir)
	const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' })
	git('init', '-q', '-b', 'main')
	git('config', 'user.email', 'tester@example.com')
	git('config', 'user.name', 'Tester')
	git('config', 'commit.gpgsign', 'false')
	await writeFile(join(dir, 'tracked.txt'), 'one\n')
	git('add', '.')
	git('commit', '-qm', 'feat: initial')
	const linked = join(parent, 'linked')
	git('worktree', 'add', '-q', '-b', 'feat/linked', linked)
	return { parent, dir, linked }
}

test('parseStatus reads the branch header and the four entry lists', () => {
	const raw = [
		'# branch.oid 1111111111111111111111111111111111111111',
		'# branch.head main',
		'# branch.upstream origin/main',
		'# branch.ab +3 -2',
		'1 .M N... 100644 100644 100644 aaa bbb src/a.js',
		'1 A. N... 000000 100644 100644 aaa bbb new file.txt',
		'2 R. N... 100644 100644 100644 aaa bbb R100 renamed.txt',
		'old-name.txt',
		'u UU N... 100644 100644 100644 100644 aaa bbb ccc conflicted.txt',
		'? untracked.txt',
		'! ignored.txt',
		'',
	].join('\0')

	const parsed = parseStatus(raw)
	assert.equal(parsed.branch.head, 'main')
	assert.equal(parsed.branch.upstream, 'origin/main')
	assert.equal(parsed.branch.ahead, 3)
	assert.equal(parsed.branch.behind, 2)
	assert.deepEqual(parsed.changes.map((entry) => entry.path), ['src/a.js'])
	assert.deepEqual(parsed.staged.map((entry) => entry.path), ['new file.txt', 'renamed.txt'])
	assert.equal(parsed.staged[1].originalPath, 'old-name.txt')
	assert.equal(parsed.staged[1].letter, 'R')
	assert.deepEqual(parsed.conflicts.map((entry) => entry.path), ['conflicted.txt'])
	assert.deepEqual(parsed.untracked.map((entry) => entry.path), ['untracked.txt'])
})

test('parseStatus keeps spaces in names and reports a detached HEAD honestly', () => {
	const raw = ['# branch.oid abc', '# branch.head (detached)', '1 .M N... 100644 100644 100644 aaa bbb a file with spaces.txt', ''].join('\0')
	const parsed = parseStatus(raw)
	assert.equal(parsed.branch.head, null)
	assert.equal(parsed.changes[0].path, 'a file with spaces.txt')
})

test('parseNumstat handles plain, binary and rename records', () => {
	const plain = parseNumstat(['3\t1\tsrc/a.js', ''].join(''))
	assert.equal(plain.get('src/a.js').additions, 3)
	assert.equal(plain.get('src/a.js').deletions, 1)

	const binary = parseNumstat(['-\t-\timage.png', ''].join(''))
	assert.equal(binary.get('image.png').binary, true)

	const renamed = parseNumstat(['2\t0\t', 'old.js', 'new.js', ''].join('\u0000'))
	assert.equal(renamed.get('new.js').additions, 2)
})

test('parseGraph reads commits, parents and decorations', () => {
	const first = ['aaaaaaa1111111111111111111111111111111111', 'bbbbbbb2222222222222222222222222222222222 ccccccc3333333333333333333333333333333333', 'Ann', 'a@b.c', '1700000000', 'HEAD -> main, tag: v1', 'feat: one', 'body line'].join('\x1f')
	const second = ['ddddddd4444444444444444444444444444444444', '', 'Bob', 'b@b.c', '1690000000', '', 'fix: two', ''].join('\x1f')
	const raw = `\x1e${first}\n\x1e${second}\n`
	const commits = parseGraph(raw)
	assert.equal(commits.length, 2)
	assert.equal(commits[0].short, 'aaaaaaa')
	assert.deepEqual(commits[0].parents, ['bbbbbbb2222222222222222222222222222222222', 'ccccccc3333333333333333333333333333333333'])
	assert.equal(commits[0].body, 'body line')
	assert.equal(commits[1].parents.length, 0)

	const refs = parseDecorations('HEAD -> main, origin/main, tag: v1.0.0, feature/x, HEAD')
	assert.deepEqual(refs, [
		{ kind: 'head', name: 'main' },
		{ kind: 'remote', name: 'origin/main' },
		{ kind: 'tag', name: 'v1.0.0' },
		{ kind: 'branch', name: 'feature/x' },
		{ kind: 'head', name: 'HEAD' },
	])
	assert.deepEqual(parseDecorations(''), [])
})

test('parseRefList keeps the detail fields of a branch listing', () => {
	const rows = parseRefList(
		'main\x1fabc1234\x1forigin/main\x1f*\x1f2026-11-01 10:00:00 +0800\x1f/repo\nnext\x1fdef5678\x1f\x1f \x1f2026-10-01 10:00:00 +0800\x1f',
		true,
	)
	assert.equal(rows.length, 2)
	assert.equal(rows[0].current, true)
	assert.equal(rows[0].upstream, 'origin/main')
	assert.equal(rows[0].worktree, '/repo')
	assert.equal(rows[1].current, false)
	assert.equal(rows[1].worktree, '')
})

test('parseWorktreeList reads primary, linked and missing registrations from NUL fields', () => {
	const raw = [
		'worktree /tmp/repo',
		'HEAD 1111111111111111111111111111111111111111',
		'branch refs/heads/main',
		'',
		'worktree /tmp/wt with space',
		'HEAD 2222222222222222222222222222222222222222',
		'detached',
		'',
		'worktree /tmp/old',
		'HEAD 3333333333333333333333333333333333333333',
		'branch refs/heads/old',
		'locked maintenance',
		'prunable gitdir file points to non-existent location',
		'',
	].join('\0')
	const rows = parseWorktreeList(raw, '/tmp/wt with space')
	assert.equal(rows.length, 3)
	assert.equal(rows[0].primary, true)
	assert.equal(rows[0].current, false)
	assert.equal(rows[0].branch, 'main')
	assert.equal(rows[0].name, 'repo')
	assert.equal(rows[1].detached, true)
	assert.equal(rows[1].branch, null)
	assert.equal(rows[1].current, true)
	assert.equal(rows[1].name, 'wt with space')
	assert.equal(rows[2].primary, false)
	assert.equal(rows[2].locked, true)
	assert.equal(rows[2].lockReason, 'maintenance')
	assert.equal(rows[2].prunable, true)
	assert.match(rows[2].pruneReason, /non-existent/u)
})

test('containedPath refuses anything outside the work tree', () => {
	const root = '/tmp/example-root'
	assert.equal(containedPath(root, 'src/a.js'), 'src/a.js')
	assert.equal(containedPath(root, 'src/a.js'), 'src/a.js')
	assert.throws(() => containedPath(root, '../escape.js'), /escapes the repository/)
	assert.throws(() => containedPath(root, '/etc/passwd'), /absolute paths are refused/)
	assert.throws(() => containedPath(root, ''), /non-empty string/)
})

test('status of a real repository lists the three groups with counts', async () => {
	const dir = await repository()
	try {
		await writeFile(join(dir, 'tracked.txt'), 'one\ntwo\n')
		await writeFile(join(dir, 'fresh.txt'), 'new\n')
		await mkdir(join(dir, 'nested'))
		await writeFile(join(dir, 'nested', 'inner.txt'), 'x\n')

		const status = await perform({ action: 'status', cwd: dir }, SIGNAL)
		assert.equal(status.repo, true)
		assert.equal(status.branch, 'main')
		assert.equal(status.detached, false)
		assert.equal(status.counts.changes, 1)
		assert.equal(status.counts.untracked, 2)
		assert.equal(status.counts.staged, 0)
		const modified = status.changes.find((entry) => entry.path === 'tracked.txt')
		assert.equal(modified.letter, 'M')
		assert.equal(modified.additions, 1)
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test('stage, unstage and discard move one file between the groups', async () => {
	const dir = await repository()
	try {
		await writeFile(join(dir, 'tracked.txt'), 'one\ntwo\n')

		await perform({ action: 'stage', cwd: dir, paths: ['tracked.txt'] }, SIGNAL)
		let status = await perform({ action: 'status', cwd: dir, force: true }, SIGNAL)
		assert.deepEqual(status.staged.map((entry) => entry.path), ['tracked.txt'])
		assert.deepEqual(status.changes, [])

		await perform({ action: 'unstage', cwd: dir, paths: ['tracked.txt'] }, SIGNAL)
		status = await perform({ action: 'status', cwd: dir, force: true }, SIGNAL)
		assert.deepEqual(status.staged, [])
		assert.deepEqual(status.changes.map((entry) => entry.path), ['tracked.txt'])

		await perform({ action: 'discard', cwd: dir, paths: ['tracked.txt'], untracked: [] }, SIGNAL)
		status = await perform({ action: 'status', cwd: dir, force: true }, SIGNAL)
		assert.equal(status.counts.changes, 0)
		assert.equal(await readFile(join(dir, 'tracked.txt'), 'utf8'), 'one\n')
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test('discard removes an untracked file but never a path outside the repo', async () => {
	const dir = await repository()
	try {
		await writeFile(join(dir, 'junk.txt'), 'temporary\n')
		await perform({ action: 'discard', cwd: dir, paths: [], untracked: ['junk.txt'] }, SIGNAL)
		await assert.rejects(() => readFile(join(dir, 'junk.txt')), /ENOENT/)

		await assert.rejects(
			() => perform({ action: 'discard', cwd: dir, paths: [], untracked: ['../outside.txt'] }, SIGNAL),
			/escapes the repository/,
		)
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test('discard reports a filesystem permission refusal with a stable code', async (t) => {
	// Root bypasses directory permissions, and Windows does not use POSIX bits.
	if (process.platform === 'win32' || (typeof process.getuid === 'function' && process.getuid() === 0)) {
		t.skip('needs non-root POSIX directory permissions')
		return
	}
	const dir = await repository()
	try {
		await writeFile(join(dir, 'tracked.txt'), 'one\ntwo\n')
		await chmod(join(dir, '.git'), 0o555)
		await assert.rejects(
			() => perform({ action: 'discard', cwd: dir, paths: ['tracked.txt'], untracked: [] }, SIGNAL),
			(error) => {
				assert.equal(error.code, 'permission-denied')
				assert.equal(error.details.path, 'tracked.txt')
				assert.match(error.details.reason, /permission denied/i)
				return true
			},
		)
		// The refused write leaves the user's content exactly where it was.
		assert.equal(await readFile(join(dir, 'tracked.txt'), 'utf8'), 'one\ntwo\n')
	} finally {
		await chmod(join(dir, '.git'), 0o755).catch(() => {})
		await rm(dir, { recursive: true, force: true })
	}
})

test('a commit carries the message, stages everything when asked, and shows up in the graph', async () => {
	const dir = await repository()
	try {
		await writeFile(join(dir, 'tracked.txt'), 'one\ntwo\n')
		await writeFile(join(dir, 'extra.txt'), 'extra\n')

		const committed = await perform(
			{ action: 'commit', cwd: dir, message: 'feat: second\n\nbody paragraph', stageAll: true },
			SIGNAL,
		)
		assert.equal(committed.ok, true)
		assert.match(committed.hash, /^[0-9a-f]{7,}$/)
		assert.equal(committed.branch, 'main')

		const status = await perform({ action: 'status', cwd: dir, force: true }, SIGNAL)
		assert.equal(status.counts.staged + status.counts.changes + status.counts.untracked, 0)

		const graph = await perform({ action: 'graph', cwd: dir, limit: 10 }, SIGNAL)
		assert.equal(graph.commits.length, 2)
		assert.equal(graph.commits[0].subject, 'feat: second')
		assert.equal(graph.commits[0].body, 'body paragraph')
		assert.deepEqual(graph.commits[0].refs, [{ kind: 'head', name: 'main' }])
		assert.equal(graph.upstream, undefined, 'a local-only branch has no upstream to label')

		const detail = await perform({ action: 'commitDetail', cwd: dir, hash: graph.commits[0].hash }, SIGNAL)
		assert.equal(detail.commit.files.length, 2)
		const extra = detail.commit.files.find((file) => file.path === 'extra.txt')
		assert.equal(extra.status, 'A')
		assert.equal(extra.additions, 1)
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test('the graph reports the upstream the checkout tracks, and none when detached', async () => {
	const dir = await repository()
	const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' })
	try {
		git('remote', 'add', 'origin', 'https://example.invalid/repo.git')
		git('update-ref', 'refs/remotes/origin/main', 'HEAD')
		git('config', 'branch.main.remote', 'origin')
		git('config', 'branch.main.merge', 'refs/heads/main')

		const graph = await perform({ action: 'graph', cwd: dir, limit: 10 }, SIGNAL)
		assert.equal(graph.upstream, 'origin/main')
		assert.ok(
			graph.commits[0].refs.some((ref) => ref.kind === 'remote' && ref.name === 'origin/main'),
			'the upstream ref is one of the commit decorations',
		)

		git('checkout', '--detach', '-q')
		const detached = await perform({ action: 'graph', cwd: dir, limit: 10 }, SIGNAL)
		assert.equal(detached.commits.length, 1)
		assert.equal(detached.upstream, undefined)
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test('the graph reads further pages with skip instead of stopping at one window', async () => {
	const dir = await repository()
	try {
		for (let index = 0; index < 4; index += 1) {
			await writeFile(join(dir, 'tracked.txt'), `line ${index}\n`)
			await perform(
				{ action: 'commit', cwd: dir, message: `feat: page commit ${index}`, stageAll: true },
				SIGNAL,
			)
		}

		const first = await perform({ action: 'graph', cwd: dir, limit: 2 }, SIGNAL)
		const second = await perform({ action: 'graph', cwd: dir, limit: 2, skip: 2 }, SIGNAL)
		const last = await perform({ action: 'graph', cwd: dir, limit: 2, skip: 4 }, SIGNAL)
		const beyond = await perform({ action: 'graph', cwd: dir, limit: 2, skip: 5 }, SIGNAL)

		assert.equal(first.commits.length, 2)
		assert.equal(first.skip, 0)
		assert.equal(first.hasMore, true)
		assert.equal(second.commits.length, 2)
		assert.equal(second.skip, 2)
		assert.equal(second.hasMore, true)
		assert.equal(last.commits.length, 1)
		assert.equal(last.skip, 4)
		assert.equal(last.hasMore, false)
		assert.equal(beyond.commits.length, 0)
		assert.equal(beyond.hasMore, false)

		const hashes = [...first.commits, ...second.commits, ...last.commits].map((commit) => commit.hash)
		assert.equal(new Set(hashes).size, 5, 'pages walk the history without repeating commits')
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test('an empty message is refused before git runs', async () => {
	const dir = await repository()
	try {
		await assert.rejects(() => perform({ action: 'commit', cwd: dir, message: '   ' }, SIGNAL), /提交信息不能为空/)
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test('a diff renders one file, one commit and every change', async () => {
	const dir = await repository()
	try {
		await writeFile(join(dir, 'tracked.txt'), 'one\ntwo\n')
		await writeFile(join(dir, 'brand-new.txt'), 'hello\n')

		const single = await perform({ action: 'diff', cwd: dir, path: 'tracked.txt' }, SIGNAL)
		assert.match(single.patch, /\+two/u)
		assert.equal(single.path, 'tracked.txt')

		const untracked = await perform({ action: 'diff', cwd: dir, path: 'brand-new.txt', untracked: true }, SIGNAL)
		assert.match(untracked.patch, /\+hello/u)
		assert.equal(untracked.binary, false)

		const all = await perform({ action: 'diff', cwd: dir, all: true }, SIGNAL)
		assert.match(all.patch, /\+two/u)
		assert.match(all.patch, /\+hello/u)
		assert.equal(all.files, 2)

		const graph = await perform({ action: 'graph', cwd: dir, limit: 5 }, SIGNAL)
		const commit = await perform({ action: 'diff', cwd: dir, hash: graph.commits[0].hash }, SIGNAL)
		assert.match(commit.patch, /feat: initial/u)
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test('branches lists the current branch and checkout switches', async () => {
	const dir = await repository()
	try {
		await execFileSync('git', ['-C', dir, 'branch', 'next'], { encoding: 'utf8' })
		const branches = await perform({ action: 'branches', cwd: dir }, SIGNAL)
		assert.equal(branches.local.length, 2)
		assert.equal(branches.local.find((branch) => branch.current === true).name, 'main')

		const checkedOut = await perform({ action: 'checkout', cwd: dir, name: 'next' }, SIGNAL)
		assert.equal(checkedOut.name, 'next')
		const status = await perform({ action: 'status', cwd: dir, force: true }, SIGNAL)
		assert.equal(status.branch, 'next')
		await assert.rejects(() => perform({ action: 'checkout', cwd: dir, name: '-x' }, SIGNAL), /分支名不合法/)
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test('linked worktrees share one repository but keep their own status and index', async () => {
	const { parent, dir, linked } = await worktreeRepository()
	try {
		const mainStatus = await perform({ action: 'status', cwd: dir }, SIGNAL)
		const linkedStatus = await perform({ action: 'status', cwd: linked }, SIGNAL)
		assert.equal(linkedStatus.repo, true)
		assert.equal(linkedStatus.branch, 'feat/linked')
		assert.equal(realpathSync(linkedStatus.root), realpathSync(linked))
		assert.equal(realpathSync(linkedStatus.commonDir), realpathSync(join(dir, '.git')))
		assert.equal(realpathSync(mainStatus.commonDir), realpathSync(join(dir, '.git')))

		// A file changed in the linked worktree belongs to that checkout only.
		await writeFile(join(linked, 'tracked.txt'), 'one\ntwo\n')
		await writeFile(join(linked, 'only-linked.txt'), 'new\n')
		const linkedChanges = await perform({ action: 'status', cwd: linked, force: true }, SIGNAL)
		assert.deepEqual(linkedChanges.changes.map((entry) => entry.path), ['tracked.txt'])
		assert.deepEqual(linkedChanges.untracked.map((entry) => entry.path), ['only-linked.txt'])
		const mainChanges = await perform({ action: 'status', cwd: dir, force: true }, SIGNAL)
		assert.equal(mainChanges.counts.changes, 0)
		assert.equal(mainChanges.counts.untracked, 0)

		// Staging writes that checkout's index and leaves the main index alone.
		await perform({ action: 'stage', cwd: linked, paths: ['tracked.txt'] }, SIGNAL)
		const linkedStaged = await perform({ action: 'status', cwd: linked, force: true }, SIGNAL)
		assert.deepEqual(linkedStaged.staged.map((entry) => entry.path), ['tracked.txt'])
		const mainAfterStage = await perform({ action: 'status', cwd: dir, force: true }, SIGNAL)
		assert.equal(mainAfterStage.counts.staged, 0)

		// The list names both worktrees, marks the asked-about one current and
		// reports the main worktree first.
		const listed = await perform({ action: 'worktrees', cwd: linked }, SIGNAL)
		assert.equal(listed.repo, true)
		assert.equal(realpathSync(listed.root), realpathSync(linked))
		assert.equal(listed.worktrees.length, 2)
		assert.equal(listed.worktrees[0].primary, true)
		const current = listed.worktrees.find((entry) => entry.current === true)
		assert.equal(realpathSync(current.path), realpathSync(linked))
		assert.equal(current.branch, 'feat/linked')
		assert.equal(current.exists, true)
		const mainRow = listed.worktrees.find((entry) => entry.primary === true)
		assert.equal(realpathSync(mainRow.path), realpathSync(dir))
		assert.equal(mainRow.current, false)
	} finally {
		await rm(parent, { recursive: true, force: true })
	}
})

test('bindWorktree moves a live Session into a registered worktree of its repository', async () => {
	const { parent, dir, linked } = await worktreeRepository()
	try {
		const session = { id: 'session-1' }
		const agent = { session }
		let sessionCwd = dir
		const moves = []
		const services = {
			agents: { get: (id) => (id === 'session-1' ? agent : undefined) },
			workingDirectory: {
				get: (target) => {
					assert.equal(target, session)
					return sessionCwd
				},
				set: async (target, path) => {
					assert.equal(target, agent)
					moves.push(path)
					sessionCwd = realpathSync(path)
					return sessionCwd
				},
			},
		}
		const serviceOf = (name) => services[name]
		const bound = await perform(
			{ action: 'bindWorktree', cwd: linked, sessionId: 'session-1', path: linked },
			SIGNAL,
			serviceOf,
		)
		assert.equal(bound.changed, true)
		assert.equal(realpathSync(bound.path), realpathSync(linked))
		assert.equal(realpathSync(bound.cwd), realpathSync(linked))
		assert.equal(bound.branch, 'feat/linked')
		assert.equal(bound.detached, false)
		assert.deepEqual(moves.map((path) => realpathSync(path)), [realpathSync(linked)])

		// Binding the Session where it already works is a no-op.
		const again = await perform(
			{ action: 'bindWorktree', cwd: linked, sessionId: 'session-1', path: linked },
			SIGNAL,
			serviceOf,
		)
		assert.equal(again.changed, false)
		assert.equal(again.cwd, sessionCwd)
		assert.equal(moves.length, 1)

		// The binding action does not create or delete worktrees.
		const listed = await perform({ action: 'worktrees', cwd: linked }, SIGNAL)
		assert.equal(listed.worktrees.length, 2)
	} finally {
		await rm(parent, { recursive: true, force: true })
	}
})

test('bindWorktree refuses unregistered paths, cross-repository targets and missing Session services', async () => {
	const { parent, dir, linked } = await worktreeRepository()
	const other = await repository()
	try {
		const agent = { session: { id: 'session-1' } }
		let sessionCwd = dir
		const services = {
			agents: { get: () => agent },
			workingDirectory: {
				get: () => sessionCwd,
				set: async (_target, path) => {
					sessionCwd = path
					return path
				},
			},
		}
		const serviceOf = (name) => services[name]

		// A subdirectory of a checkout is not a worktree registration.
		await mkdir(join(dir, 'sub'))
		await assert.rejects(
			() => perform({ action: 'bindWorktree', cwd: dir, sessionId: 'session-1', path: join(dir, 'sub') }, SIGNAL, serviceOf),
			(error) => error.code === 'worktree-unavailable',
		)

		// A different repository's main worktree cannot be bound from this panel.
		await assert.rejects(
			() => perform({ action: 'bindWorktree', cwd: other, sessionId: 'session-1', path: other }, SIGNAL, serviceOf),
			(error) => error.code === 'different-repo',
		)

		// A registered worktree whose directory disappeared is refused.
		await rm(linked, { recursive: true, force: true })
		await assert.rejects(
			() => perform({ action: 'bindWorktree', cwd: dir, sessionId: 'session-1', path: linked }, SIGNAL, serviceOf),
			(error) => error.code === 'worktree-unavailable',
		)

		// The route stays registered without Session services; the action says so.
		await assert.rejects(
			() => perform({ action: 'bindWorktree', cwd: dir, sessionId: 'session-1', path: dir }, SIGNAL),
			(error) => error.code === 'bind-unavailable',
		)
		await assert.rejects(
			() => perform(
				{ action: 'bindWorktree', cwd: dir, sessionId: 'session-1', path: dir },
				SIGNAL,
				(name) => (name === 'agents' ? { get: () => undefined } : services[name]),
			),
			(error) => error.code === 'session-unavailable',
		)
		await assert.rejects(
			() => perform({ action: 'bindWorktree', cwd: dir, sessionId: '', path: dir }, SIGNAL, serviceOf),
			(error) => error.code === 'bad-session',
		)
	} finally {
		await rm(parent, { recursive: true, force: true })
		await rm(other, { recursive: true, force: true })
	}
})

test('bindWorktree resolves a cold Session through the Session controller', async () => {
	const { parent, dir, linked } = await worktreeRepository()
	try {
		const session = { id: 'cold-session' }
		const agent = { session }
		let sessionCwd = dir
		let asked = ''
		const services = {
			workingDirectory: {
				get: (target) => {
					assert.equal(target, session)
					return sessionCwd
				},
				set: async (_target, path) => {
					sessionCwd = path
					return path
				},
			},
			sessionController: {
				resolveAgent: async (id) => {
					asked = id
					return { agent }
				},
			},
		}
		const bound = await perform(
			{ action: 'bindWorktree', cwd: linked, sessionId: 'cold-session', path: linked },
			SIGNAL,
			(name) => services[name],
		)
		assert.equal(asked, 'cold-session')
		assert.equal(bound.changed, true)
		assert.equal(realpathSync(sessionCwd), realpathSync(linked))
	} finally {
		await rm(parent, { recursive: true, force: true })
	}
})

test('bindWorktree fails closed when the Session repository cannot be determined', async () => {
	const { parent, dir, linked } = await worktreeRepository()
	const outside = await mkdtemp(join(tmpdir(), 'dsh-git-panel-outside-'))
	const broken = await mkdtemp(join(tmpdir(), 'dsh-git-panel-broken-'))
	try {
		let sessionCwd = outside
		const agent = { session: { id: 'session-1' } }
		const services = {
			agents: { get: () => agent },
			workingDirectory: {
				get: () => sessionCwd,
				set: async (_target, path) => {
					sessionCwd = path
					return path
				},
			},
		}
		const serviceOf = (name) => services[name]

		// A plain directory outside any repository is not a place to bind from.
		await assert.rejects(
			() => perform({ action: 'bindWorktree', cwd: linked, sessionId: 'session-1', path: linked }, SIGNAL, serviceOf),
			(error) => error.code === 'session-not-in-repo',
		)

		// A Git probe that fails for a reason other than "not a repository"
		// must not be mistaken for a Session outside a repository.
		await writeFile(join(broken, '.git'), 'not a gitdir file\n')
		sessionCwd = broken
		await assert.rejects(
			() => perform({ action: 'bindWorktree', cwd: linked, sessionId: 'session-1', path: linked }, SIGNAL, serviceOf),
			(error) => error.code === 'session-unavailable',
		)

		// The directory being gone is likewise not a green light to move it.
		await rm(outside, { recursive: true, force: true })
		sessionCwd = outside
		await assert.rejects(
			() => perform({ action: 'bindWorktree', cwd: linked, sessionId: 'session-1', path: linked }, SIGNAL, serviceOf),
			(error) => error.code === 'session-not-in-repo',
		)
	} finally {
		await rm(parent, { recursive: true, force: true })
		await rm(outside, { recursive: true, force: true })
		await rm(broken, { recursive: true, force: true })
	}
})

test('branches report the worktree holding a checkout and checkout maps branch-in-use', async () => {
	const { parent, dir, linked } = await worktreeRepository()
	try {
		const branches = await perform({ action: 'branches', cwd: dir }, SIGNAL)
		const linkedBranch = branches.local.find((branch) => branch.name === 'feat/linked')
		assert.ok(linkedBranch !== undefined, 'the linked worktree branch is listed')
		assert.equal(linkedBranch.current, false)
		assert.equal(realpathSync(linkedBranch.worktree), realpathSync(linked))
		const mainBranch = branches.local.find((branch) => branch.name === 'main')
		assert.equal(mainBranch.current, true)
		assert.equal(realpathSync(mainBranch.worktree), realpathSync(dir))

		// checkout refuses a branch held elsewhere; the refusal names that worktree
		// so the browser can offer to switch the panel instead of showing raw Git.
		await assert.rejects(
			() => perform({ action: 'checkout', cwd: dir, name: 'feat/linked' }, SIGNAL),
			(error) => {
				assert.equal(error.code, 'branch-in-use')
				assert.equal(error.details.branch, 'feat/linked')
				assert.equal(realpathSync(error.details.worktree), realpathSync(linked))
				return true
			},
		)

		// A free branch can still be checked out from the linked worktree.
		execFileSync('git', ['-C', dir, 'branch', 'free'], { encoding: 'utf8' })
		const switched = await perform({ action: 'checkout', cwd: linked, name: 'free' }, SIGNAL)
		assert.equal(switched.status.branch, 'free')
	} finally {
		await rm(parent, { recursive: true, force: true })
	}
})

test('a checkout answers with the status it produced', async () => {
	const dir = await repository()
	try {
		await execFileSync('git', ['-C', dir, 'branch', 'next'], { encoding: 'utf8' })
		const checkedOut = await perform({ action: 'checkout', cwd: dir, name: 'next' }, SIGNAL)
		// The panel paints the chip from this payload: no second round trip, and
		// no frame where the old branch is still on screen.
		assert.equal(checkedOut.status.branch, 'next')
		assert.equal(checkedOut.status.detached, false)
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test('a write answers with the status it produced', async () => {
	const dir = await repository()
	try {
		await writeFile(join(dir, 'tracked.txt'), 'one\ntwo\n')
		const staged = await perform({ action: 'stage', cwd: dir, paths: ['tracked.txt'] }, SIGNAL)
		assert.equal(staged.status.counts.staged, 1)
		assert.equal(staged.status.counts.changes, 0)
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test('status reads an unborn HEAD as no commit yet', async () => {
	const dir = await mkdtemp(join(tmpdir(), 'dsh-git-panel-empty-'))
	try {
		execFileSync('git', ['-C', dir, 'init', '-q', '-b', 'main'], { encoding: 'utf8' })
		const status = await perform({ action: 'status', cwd: dir }, SIGNAL)
		assert.equal(status.repo, true)
		assert.equal(status.branch, 'main')
		assert.equal(status.unborn, true)
		assert.equal(status.oid, null)
		assert.equal(status.detached, false)
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test('status reads a detached HEAD as its short commit', async () => {
	const dir = await repository()
	try {
		const head = execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
		execFileSync('git', ['-C', dir, 'checkout', '-q', '--detach', head], { encoding: 'utf8' })
		const status = await perform({ action: 'status', cwd: dir }, SIGNAL)
		assert.equal(status.detached, true)
		assert.equal(status.branch, null)
		assert.equal(status.oid, head.slice(0, 7))
		assert.equal(status.unborn, false)
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test('undoCommit keeps the content staged', async () => {
	const dir = await repository()
	try {
		await writeFile(join(dir, 'tracked.txt'), 'one\ntwo\n')
		await perform({ action: 'commit', cwd: dir, message: 'feat: second', stageAll: true }, SIGNAL)
		await perform({ action: 'undoCommit', cwd: dir }, SIGNAL)
		const status = await perform({ action: 'status', cwd: dir, force: true }, SIGNAL)
		assert.equal(status.counts.staged, 1)
		assert.equal(status.counts.changes, 0)
		const graph = await perform({ action: 'graph', cwd: dir, limit: 10 }, SIGNAL)
		assert.equal(graph.commits.length, 1)
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test('a stash round trip returns the work tree to HEAD and back', async () => {
	const dir = await repository()
	try {
		await writeFile(join(dir, 'stashed.txt'), 'later\n')
		const pushed = await perform({ action: 'stash', cwd: dir, mode: 'push', message: 'wip' }, SIGNAL)
		assert.equal(pushed.ok, true)
		let status = await perform({ action: 'status', cwd: dir, force: true }, SIGNAL)
		assert.equal(status.counts.untracked, 0)

		await perform({ action: 'stash', cwd: dir, mode: 'pop' }, SIGNAL)
		status = await perform({ action: 'status', cwd: dir, force: true }, SIGNAL)
		assert.equal(status.counts.untracked, 1)
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test('a directory outside any repository answers repo: false instead of failing', async () => {
	const dir = await mkdtemp(join(tmpdir(), 'dsh-git-panel-plain-'))
	try {
		const status = await perform({ action: 'status', cwd: dir }, SIGNAL)
		assert.equal(status.repo, false)
		const graph = await perform({ action: 'graph', cwd: dir }, SIGNAL)
		assert.equal(graph.repo, false)
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test('meta names the checkout this package itself lives in', async () => {
	const value = await perform({ action: 'meta' }, SIGNAL)
	assert.equal(value.fallback, REPO_ROOT)
	assert.ok(isAbsolute(value.fallback))
	assert.ok(existsSync(join(value.fallback, '.git')), 'the fallback root is a work tree')
})

test('the route refuses what it does not know', async () => {
	await assert.rejects(() => perform({ action: 'rm -rf', cwd: '/tmp' }, SIGNAL), /unknown action/)
	await assert.rejects(() => perform({ action: 'status', cwd: 'relative/path' }, SIGNAL), /absolute directory/)
	await assert.rejects(() => perform(null, SIGNAL), /JSON object/)
})

test('apply registers exactly one authenticated POST route', async () => {
	const registered = []
	const ctx = {
		inject: (names, callback) => {
			assert.deepEqual(JSON.parse(JSON.stringify(names)), ['connection'])
			callback({
				get: () => ({
					fetch: {
						register: (options) => {
							registered.push(options)
							return () => {}
						},
					},
				}),
				effect: (factory) => factory(),
			})
		},
	}
	apply(ctx)
	assert.equal(registered.length, 1)
	assert.equal(registered[0].path, '/api/git-panel')
	assert.deepEqual(JSON.parse(JSON.stringify(registered[0].methods)), ['POST'])
	assert.equal(registered[0].requestBody, 'buffered')

	const dir = await repository()
	try {
		const response = await registered[0].fetch({
			json: async () => ({ action: 'status', cwd: dir }),
			signal: SIGNAL,
		})
		const body = await response.json()
		assert.equal(body.ok, true)
		assert.equal(body.value.repo, true)

		const refused = await registered[0].fetch({
			json: async () => ({ action: 'nonsense', cwd: dir }),
			signal: SIGNAL,
		})
		const refusedBody = await refused.json()
		assert.equal(refusedBody.ok, false)
		assert.equal(refusedBody.error.code, 'bad-action')

		const broken = await registered[0].fetch({
			json: async () => {
				throw new Error('not json')
			},
			signal: SIGNAL,
		})
		assert.equal((await broken.json()).error.code, 'bad-request')
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test('the route forwards Session services to bindWorktree', async () => {
	const { parent, dir, linked } = await worktreeRepository()
	try {
		const registered = []
		const session = { id: 'session-1' }
		const agent = { session }
		let sessionCwd = dir
		const services = {
			agents: { get: (id) => (id === 'session-1' ? agent : undefined) },
			workingDirectory: {
				get: (target) => {
					assert.equal(target, session)
					return sessionCwd
				},
				set: async (target, path) => {
					assert.equal(target, agent)
					sessionCwd = path
					return path
				},
			},
		}
		const ctx = {
			get: (name) => services[name],
			inject: (names, callback) => {
				assert.deepEqual(JSON.parse(JSON.stringify(names)), ['connection'])
				callback({
					get: () => ({
						fetch: {
							register: (options) => {
								registered.push(options)
								return () => {}
							},
						},
					}),
					effect: (factory) => factory(),
				})
			},
		}
		apply(ctx)
		const response = await registered[0].fetch({
			json: async () => ({ action: 'bindWorktree', cwd: linked, sessionId: 'session-1', path: linked }),
			signal: SIGNAL,
		})
		const body = await response.json()
		assert.equal(body.ok, true)
		assert.equal(body.value.changed, true)
		assert.equal(realpathSync(body.value.cwd), realpathSync(linked))
		assert.equal(realpathSync(sessionCwd), realpathSync(linked))
	} finally {
		await rm(parent, { recursive: true, force: true })
	}
})

test('discard deletes a staged-new file, which has no HEAD version to restore', async () => {
	const dir = await repository()
	try {
		await writeFile(join(dir, 'fresh.txt'), 'brand new\n')
		await perform({ action: 'stage', cwd: dir, paths: ['fresh.txt'] }, SIGNAL)
		let status = await perform({ action: 'status', cwd: dir, force: true }, SIGNAL)
		assert.deepEqual(status.staged.map((entry) => entry.path), ['fresh.txt'])
		assert.equal(status.staged[0].letter, 'A')

		// `git restore --source=HEAD` removes a path HEAD never had, index and
		// worktree alike; nothing is left behind as an untracked file.
		const discarded = await perform({ action: 'discard', cwd: dir, paths: ['fresh.txt'], untracked: [] }, SIGNAL)
		assert.deepEqual(discarded.paths, ['fresh.txt'])
		await assert.rejects(() => readFile(join(dir, 'fresh.txt')), /ENOENT/)

		status = await perform({ action: 'status', cwd: dir, force: true }, SIGNAL)
		assert.equal(status.counts.staged + status.counts.changes + status.counts.untracked, 0)
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test('discard of a mixed batch restores what HEAD knows and deletes what it does not', async () => {
	const dir = await repository()
	try {
		await writeFile(join(dir, 'tracked.txt'), 'one\ntwo\n')
		await writeFile(join(dir, 'fresh.txt'), 'brand new\n')
		await perform({ action: 'stage', cwd: dir, paths: ['fresh.txt'] }, SIGNAL)

		const discarded = await perform({ action: 'discard', cwd: dir, paths: ['tracked.txt', 'fresh.txt'], untracked: [] }, SIGNAL)
		assert.deepEqual(discarded.paths, ['tracked.txt', 'fresh.txt'])
		assert.equal(await readFile(join(dir, 'tracked.txt'), 'utf8'), 'one\n')
		await assert.rejects(() => readFile(join(dir, 'fresh.txt')), /ENOENT/)

		const status = await perform({ action: 'status', cwd: dir, force: true }, SIGNAL)
		assert.equal(status.counts.changes + status.counts.staged + status.counts.untracked, 0)
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test('a write invalidates the cached status the panel polls', async () => {
	const dir = await repository()
	try {
		await writeFile(join(dir, 'tracked.txt'), 'one\ntwo\n')
		// Prime the cache the way the panel's poll does.
		let status = await perform({ action: 'status', cwd: dir }, SIGNAL)
		assert.equal(status.counts.changes, 1)

		// No `force` here: the next status must not answer from the stale cache.
		await perform({ action: 'stage', cwd: dir, paths: ['tracked.txt'] }, SIGNAL)
		status = await perform({ action: 'status', cwd: dir }, SIGNAL)
		assert.equal(status.counts.staged, 1)
		assert.equal(status.counts.changes, 0)

		await perform({ action: 'discard', cwd: dir, paths: ['tracked.txt'], untracked: [] }, SIGNAL)
		status = await perform({ action: 'status', cwd: dir }, SIGNAL)
		assert.equal(status.counts.staged, 0)
		assert.equal(status.counts.changes, 0)
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test('an untracked new file previews as an all-additions patch', async () => {
	const dir = await repository()
	try {
		await writeFile(join(dir, 'fresh.txt'), 'first line\nsecond line\n')
		const preview = await perform({ action: 'diff', cwd: dir, path: 'fresh.txt', untracked: true }, SIGNAL)
		assert.equal(preview.binary, false)
		assert.match(preview.patch, /^\+\+\+ b\/fresh\.txt$/mu)
		const added = preview.patch.split('\n').filter((line) => line.startsWith('+') && !line.startsWith('+++'))
		assert.deepEqual(added, ['+first line', '+second line'])
		assert.equal(preview.patch.includes('-first line'), false)
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})
