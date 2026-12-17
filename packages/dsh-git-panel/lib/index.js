/**
 * Host half of `dsh-git-panel`.
 *
 * The Browser half draws a Git section (changes, commit box, stage/discard,
 * diff preview, commit graph) inside the right Sidebar, but the browser cannot
 * run git and must never be trusted with one. Everything that touches a
 * repository happens here, behind one authenticated `POST /api/git-panel`
 * route below the same `/api` channel as every other Host feature:
 *
 *   read      status · numstat · graph · diff · commit detail · branches · worktrees
 *   write     stage · unstage · discard · commit · amend · undo commit
 *             fetch · pull · push · sync · checkout · stash · stash pop
 *             bindWorktree (moves a named Session into a registered worktree)
 *
 * The action vocabulary and its payload shape are modelled on the Git module of
 * the local Cursor IDE (its bundled `extensions/git` — 154 contributed
 * commands, the `scm/*` resource groups `merge | index | workingTree |
 * untracked`, and the `git.graph.*` commands that drive the Source Control
 * Graph view). Only the subset a Sidebar panel can honestly drive is here;
 * `lib/README` in the repository package lists what was deliberately left out.
 *
 * Security has one home, here:
 *
 *   - The route is registered only through the `connection` service, so the
 *     Host/Origin fence and the browser login cookie gate the caller before any
 *     repository is read or written.
 *   - `cwd` must be an absolute directory that resolves inside a Git work tree.
 *   - Every path a write action names is resolved against the repository root
 *     and must stay inside it; `..`, absolute paths and symlink escapes are
 *     refused before git runs.
 *   - Commands are spawned with an argument vector (never a shell) and a
 *     scrubbed environment: no terminal prompt, no pager, C locale.
 *
 * @module dsh-git-panel
 */
import { spawn } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { readFile, rm, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Stable Loader identity. */
export const name = 'git-panel'

/** Exact route below `/api`; the browser half requests the same path. */
export const ROUTE = '/api/git-panel'

/** Milliseconds one read command may run before the request gives up. */
const READ_TIMEOUT_MS = 15000
/** Writes and network commands are slower; the UI shows progress for them. */
const WRITE_TIMEOUT_MS = 120000
/** Bytes kept per command; a bigger diff listing is refused rather than truncated silently. */
const MAX_BUFFER = 16 * 1024 * 1024
/** A single file preview beyond this stays a "binary or too large" stub in the diff tab. */
const MAX_PREVIEW_BYTES = 1024 * 1024
/** Longest absolute `cwd` accepted from the browser. */
const MAX_PATH_LENGTH = 4096
/**
 * Commits per graph page, and the ceiling for one page.
 *
 * The browser walks the history lazily: its first request asks for one page,
 * and scrolling to the end asks for the next one with `skip`. There is no
 * ceiling on the total history a panel may read this way — only on how many
 * commits one request may return.
 */
const DEFAULT_GRAPH_PAGE_SIZE = 60
const MAX_GRAPH_PAGE_SIZE = 200

/** Value reads stay fresh for the same caller inside this window (one render pass). */
const STATUS_TTL_MS = 1200

/**
 * The Git work tree this package itself lives in, if any.
 *
 * A Sidebar panel is scoped to the Session's working directory, but a Session
 * parked outside a repository (a workspace root, say) has nothing to show while
 * the user is editing this very plugin. The browser half asks for this root and
 * falls back to it when the Session directory answers `repo: false`. Resolved
 * once at load: a `link:` install walks up to the checkout, an npm install
 * stops somewhere under `node_modules` with no `.git` above it.
 */
const PLUGIN_REPO_ROOT = (() => {
	try {
		let directory = dirname(realpathSync(fileURLToPath(import.meta.url)))
		while (true) {
			if (existsSync(join(directory, '.git'))) return directory
			const parent = dirname(directory)
			if (parent === directory) return undefined
			directory = parent
		}
	} catch {
		return undefined
	}
})()

/** `path -> { at, value }` for `status` only: the panel polls it. */
const statusCache = new Map()

/** A refusal the browser can translate by `code`. */
class PanelError extends Error {
	constructor(code, message, details = undefined) {
		super(message)
		this.name = 'PanelError'
		this.code = code
		this.details = details
	}
}

/* ------------------------------------------------------------------ */
/* Running git                                                         */
/* ------------------------------------------------------------------ */

/**
 * One settled git result. A nonzero exit is a result, not an exception: the
 * panel shows stderr (a rejected push is an answer the user must read).
 */
function settled(exitCode, stdout, stderr, capped) {
	return { exitCode, stdout, stderr, capped }
}

/**
 * Spawn `git -C <cwd> <args>` with a scrubbed environment.
 * @param {string} cwd - repository working directory.
 * @param {string[]} args - git arguments; never shell-interpreted.
 * @param {object} [options] - stdin text, timeout, cancellation, read-only hint.
 * @returns {Promise<object>} settled result.
 */
function runGit(cwd, args, options = {}) {
	const {
		stdin,
		signal,
		timeoutMs = READ_TIMEOUT_MS,
		readOnly = true,
		maxBuffer = MAX_BUFFER,
	} = options

	return new Promise((resolvePromise, rejectPromise) => {
		const env = {
			...process.env,
			GIT_TERMINAL_PROMPT: '0',
			GIT_PAGER: 'cat',
			PAGER: 'cat',
			LC_ALL: 'C',
			LANG: 'C',
		}
		// Optional locks stay off for reads: a panel poll must never touch the
		// index of a repository the user is not looking at. Writes need their own
		// locks, so the hint is dropped there.
		if (readOnly) env.GIT_OPTIONAL_LOCKS = '0'

		let child
		try {
			child = spawn('git', ['-C', cwd, ...args], {
				cwd,
				env,
				stdio: [stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
				windowsHide: true,
			})
		} catch (error) {
			rejectPromise(error instanceof Error ? error : new Error(String(error)))
			return
		}

		let stdout = ''
		let stderr = ''
		let capped = false
		let timer
		const stop = () => {
			if (timer !== undefined) clearTimeout(timer)
			timer = undefined
		}
		const onAbort = () => {
			stop()
			child.kill('SIGKILL')
		}

		if (signal !== undefined) {
			if (signal.aborted === true) {
				onAbort()
				rejectPromise(new PanelError('cancelled', 'the request was cancelled'))
				return
			}
			signal.addEventListener('abort', onAbort, { once: true })
		}

		timer = setTimeout(() => {
			capped = true
			child.kill('SIGKILL')
		}, timeoutMs)

		child.stdout?.setEncoding('utf8')
		child.stderr?.setEncoding('utf8')
		child.stdout?.on('data', (chunk) => {
			if (stdout.length > maxBuffer) return
			stdout += chunk
			if (stdout.length > maxBuffer) {
				capped = true
				child.kill('SIGKILL')
			}
		})
		child.stderr?.on('data', (chunk) => {
			if (stderr.length > 1024 * 1024) return
			stderr += chunk
		})
		child.on('error', (error) => {
			stop()
			signal?.removeEventListener?.('abort', onAbort)
			rejectPromise(new PanelError('spawn-failed', error.message))
		})
		child.on('close', (code) => {
			stop()
			signal?.removeEventListener?.('abort', onAbort)
			if (signal?.aborted === true) {
				rejectPromise(new PanelError('cancelled', 'the request was cancelled'))
				return
			}
			if (capped === true && code !== 0 && stdout === '') {
				rejectPromise(new PanelError('timeout', `git ${args[0] ?? ''} did not finish in ${timeoutMs} ms`))
				return
			}
			resolvePromise(settled(capped ? 124 : code, stdout, stderr, capped))
		})

		if (stdin !== undefined && child.stdin !== undefined) {
			child.stdin.end(stdin)
		}
	})
}

/**
 * Run a command and throw when git fails, attaching stderr to the refusal.
 * @param {string} cwd - working directory.
 * @param {string[]} args - git arguments.
 * @param {object} [options] - see {@link runGit}.
 * @returns {Promise<string>} stdout on success.
 */
async function mustGit(cwd, args, options = {}) {
	const result = await runGit(cwd, args, options)
	if (result.exitCode !== 0) {
		const detail = result.stderr.trim() || result.stdout.trim() || `git ${args.join(' ')} failed`
		throw new PanelError('git-failed', detail, { args, exitCode: result.exitCode })
	}
	return result.stdout
}

/* ------------------------------------------------------------------ */
/* Repository resolution                                               */
/* ------------------------------------------------------------------ */

/**
 * Resolve the repository a working directory belongs to.
 * `repo: false` is a normal answer ("this directory is not a Git work tree"),
 * never a failure.
 * @param {string} cwd - absolute Session working directory.
 * @param {AbortSignal} [signal] - request signal.
 * @returns {Promise<object>} `{ repo: false }` or the repository facts.
 */
async function locateRepository(cwd, signal) {
	// One `rev-parse` answers all questions about the checkout: whether this is
	// a work tree, that work tree's top level, its private Git directory and
	// the common Git directory shared by every linked worktree. Linked worktrees
	// have a `.git/worktrees/<name>` private directory; the common directory is
	// what tells two worktrees apart from two repositories. The panel asks this
	// on every poll, so all questions stay in one spawn; a bare repository
	// prints `false` and then fails on `--show-toplevel`, and the first line
	// decides.
	const probe = await runGit(
		cwd,
		['rev-parse', '--is-inside-work-tree', '--show-toplevel', '--absolute-git-dir', '--git-common-dir'],
		{ signal },
	)
	const [inside, top, gitDir, commonDir] = probe.stdout.split('\n').map((line) => line.trim())
	if (inside !== 'true' || top === undefined || top === '') return { repo: false }

	const root = resolve(top)
	const absoluteGitDir = gitDir === undefined || gitDir === '' ? join(root, '.git') : resolve(gitDir)
	// `--git-common-dir` is relative to `cwd` in the main worktree (and can be
	// `../../.git` from a subdirectory); in a linked worktree Git prints it
	// absolute. Resolving against `cwd` handles both.
	const sharedDir = commonDir === undefined || commonDir === '' ? join(root, '.git') : resolve(cwd, commonDir)
	return {
		repo: true,
		root,
		gitDir: absoluteGitDir,
		commonDir: sharedDir,
		name: basename(root),
	}
}

/**
 * Resolve the repository a Session's current directory belongs to for the
 * binding action.
 *
 * Unlike {@link locateRepository}, an answer that cannot be determined is an
 * error, not `repo: false`: a missing directory, an unreadable Git directory,
 * a spawn failure or a timeout must never skip the same-repository check and
 * let the action move a Session across projects. A plain directory outside
 * every repository is still the normal `repo: false` answer.
 * @param {string} cwd - Session working directory.
 * @param {AbortSignal} [signal] - request signal.
 * @returns {Promise<object>} `{ repo: false }` or the repository facts.
 */
async function sessionRepositoryOf(cwd, signal) {
	let info
	try {
		info = await stat(cwd)
	} catch (error) {
		if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return { repo: false }
		const detail = error instanceof Error ? error.message : String(error)
		throw new PanelError('session-unavailable', 'could not inspect the Session directory', { reason: detail })
	}
	if (info.isDirectory() !== true) return { repo: false }

	let probe
	try {
		probe = await runGit(
			cwd,
			['rev-parse', '--is-inside-work-tree', '--show-toplevel', '--absolute-git-dir', '--git-common-dir'],
			{ signal },
		)
	} catch (error) {
		if (signal?.aborted === true) throw error
		const detail = error instanceof Error ? error.message : String(error)
		throw new PanelError('session-unavailable', 'could not read the Session repository', { reason: detail })
	}
	if (probe.capped === true) {
		throw new PanelError('session-unavailable', 'reading the Session repository timed out', {
			reason: 'git rev-parse did not finish',
		})
	}
	if (probe.exitCode !== 0) {
		const detail = probe.stderr.trim()
		if (/not a git repository/iu.test(detail)) return { repo: false }
		throw new PanelError(
			'session-unavailable',
			detail || `git rev-parse failed with exit code ${probe.exitCode}`,
			{ reason: detail || `git rev-parse exit ${probe.exitCode}` },
		)
	}
	const [inside, top, gitDir, commonDir] = probe.stdout.split('\n').map((line) => line.trim())
	if (inside !== 'true' || top === undefined || top === '') return { repo: false }
	const root = resolve(top)
	const absoluteGitDir = gitDir === undefined || gitDir === '' ? join(root, '.git') : resolve(gitDir)
	const sharedDir = commonDir === undefined || commonDir === '' ? join(root, '.git') : resolve(cwd, commonDir)
	return {
		repo: true,
		root,
		gitDir: absoluteGitDir,
		commonDir: sharedDir,
		name: basename(root),
	}
}

/**
 * Canonical path used only to compare a worktree registration with the
 * checkout a request names. A missing directory (a prunable worktree) falls
 * back to the resolved spelling instead of failing.
 * @param {string} path - path to normalize.
 * @returns {string} comparable path.
 */
function pathKey(path) {
	let value = resolve(path)
	try {
		value = realpathSync(path)
	} catch {}
	return process.platform === 'win32' ? value.toLowerCase() : value
}

/**
 * Parse `git worktree list --porcelain -z`.
 *
 * With `-z` every field is NUL-terminated and blocks are separated by an
 * empty field, so a path may contain spaces or newlines without quoting.
 * @param {string} raw - stdout.
 * @param {string} [currentRoot] - work tree top level the caller asked about.
 * @returns {object[]} one row per registered worktree, main worktree first.
 */
export function parseWorktreeList(raw, currentRoot = undefined) {
	const entries = []
	let block = []
	const flush = () => {
		if (block.length === 0) return
		const entry = {
			path: '',
			name: '',
			head: null,
			branch: null,
			detached: false,
			bare: false,
			primary: entries.length === 0,
			current: false,
			locked: false,
			lockReason: null,
			prunable: false,
			pruneReason: null,
		}
		for (const field of block) {
			if (field.startsWith('worktree ')) {
				entry.path = resolve(field.slice('worktree '.length))
				entry.name = basename(entry.path)
			} else if (field.startsWith('HEAD ')) {
				entry.head = field.slice('HEAD '.length) || null
			} else if (field.startsWith('branch ')) {
				const ref = field.slice('branch '.length)
				entry.branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref
			} else if (field === 'detached') {
				entry.detached = true
			} else if (field === 'bare') {
				entry.bare = true
			} else if (field === 'locked' || field.startsWith('locked ')) {
				entry.locked = true
				const reason = field.slice('locked'.length).trim()
				entry.lockReason = reason === '' ? null : reason
			} else if (field === 'prunable' || field.startsWith('prunable ')) {
				entry.prunable = true
				const reason = field.slice('prunable'.length).trim()
				entry.pruneReason = reason === '' ? null : reason
			}
		}
		if (entry.path !== '') entries.push(entry)
		block = []
	}
	for (const field of raw.split('\0')) {
		if (field === '') flush()
		else block.push(field)
	}
	flush()
	if (currentRoot !== undefined) {
		const current = pathKey(currentRoot)
		for (const entry of entries) {
			if (pathKey(entry.path) === current) entry.current = true
		}
	}
	return entries
}

/**
 * Check that one caller-supplied path stays inside the repository root.
 * Refuses absolute paths, `..` segments and anything that escapes after
 * resolution, so a write can never reach outside the work tree it named.
 * @param {string} root - repository top level.
 * @param {string} path - repository-relative path from the request.
 * @returns {string} the normalized relative path.
 */
function containedPath(root, path) {
	if (typeof path !== 'string' || path === '' || path.length > MAX_PATH_LENGTH) {
		throw new PanelError('bad-path', 'a path must be a non-empty string')
	}
	if (isAbsolute(path)) throw new PanelError('bad-path', 'absolute paths are refused')
	const normalized = path.replace(/\\/g, '/')
	const absolute = resolve(root, normalized)
	const rel = relative(root, absolute)
	if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
		throw new PanelError('bad-path', `${path} escapes the repository`)
	}
	return rel.split(sep).join('/')
}

/**
 * Read and validate the caller's `cwd`.
 * @param {unknown} value - request field.
 * @returns {string} absolute directory path.
 */
function readCwd(value) {
	if (typeof value !== 'string' || value === '' || value.length > MAX_PATH_LENGTH || !isAbsolute(value)) {
		throw new PanelError('bad-cwd', 'cwd must be an absolute directory path')
	}
	return value
}

/* ------------------------------------------------------------------ */
/* Status                                                              */
/* ------------------------------------------------------------------ */

/** Long status letter for one porcelain code point. */
const LETTERS = {
	M: 'M',
	A: 'A',
	D: 'D',
	R: 'R',
	C: 'C',
	U: 'U',
	T: 'T',
}

/**
 * Turn one porcelain XY pair into the two letters the panel shows.
 * @param {string} code - two-character `XY` field.
 * @returns {{ index: string, worktree: string }} letters, empty for unchanged.
 */
function lettersOf(code) {
	const x = code[0] ?? '.'
	const y = code[1] ?? '.'
	return { index: LETTERS[x] ?? '', worktree: LETTERS[y] ?? '' }
}

/**
 * Parse `git status --porcelain=v2 --branch -z --untracked-files=all`.
 *
 * The NUL framing is what keeps unusual file names intact: a record's own path
 * is its last space-separated field (so spaces survive), and a rename's
 * original path is the following NUL-terminated field.
 * @param {string} raw - stdout.
 * @returns {object} branch facts and the four entry lists.
 */
export function parseStatus(raw) {
	const fields = raw.split('\0')
	const branch = { head: null, upstream: null, ahead: 0, behind: 0, oid: null }
	/** @type {object[]} */
	const staged = []
	/** @type {object[]} */
	const changes = []
	/** @type {object[]} */
	const untracked = []
	/** @type {object[]} */
	const conflicts = []

	for (let index = 0; index < fields.length; index += 1) {
		const record = fields[index]
		if (record === '') continue

		if (record.startsWith('# ')) {
			const [key, ...rest] = record.slice(2).split(' ')
			const value = rest.join(' ')
			if (key === 'branch.oid') branch.oid = value
			else if (key === 'branch.head') branch.head = value === '(detached)' ? null : value
			else if (key === 'branch.upstream') branch.upstream = value
			else if (key === 'branch.ab') {
				const [ahead, behind] = value.split(' ')
				branch.ahead = Number.parseInt(String(ahead).replace('+', ''), 10) || 0
				branch.behind = Math.abs(Number.parseInt(String(behind), 10) || 0)
			}
			continue
		}

		const kind = record[0]
		if (kind === '1' || kind === '2') {
			const parts = record.split(' ')
			// 1 XY sub mH mI mW hH hI path
			// 2 XY sub mH mI mW hH hI Xscore path  (+ original path as the next field)
			const pathStart = kind === '2' ? 9 : 8
			const path = parts.slice(pathStart).join(' ')
			const code = parts[1] ?? '..'
			const letters = lettersOf(code)
			const originalPath = kind === '2' ? fields[index + 1] : undefined
			if (kind === '2') index += 1
			const entry = {
				path,
				code,
				index: letters.index,
				worktree: letters.worktree,
				originalPath: originalPath === '' ? undefined : originalPath,
			}
			if (letters.index !== '') staged.push({ ...entry, letter: letters.index })
			if (letters.worktree !== '') changes.push({ ...entry, letter: letters.worktree })
			continue
		}

		if (kind === 'u') {
			const parts = record.split(' ')
			// u XY sub m1 m2 m3 mW h1 h2 h3 path
			const path = parts.slice(10).join(' ')
			const letters = lettersOf(parts[1] ?? '..')
			conflicts.push({
				path,
				code: parts[1] ?? '..',
				letter: letters.worktree || letters.index || 'U',
			})
			continue
		}

		if (kind === '?') {
			untracked.push({ path: record.slice(2), letter: 'U', code: '??' })
		}
	}

	return { branch, staged, changes, untracked, conflicts }
}

/**
 * Parse `git diff --numstat -z` into `path -> { additions, deletions, binary }`.
 * Rename records put the two paths in their own NUL fields, so they are read
 * from the same field stream the status uses.
 * @param {string} raw - stdout.
 * @returns {Map<string, object>} counts by path.
 */
export function parseNumstat(raw) {
	const counts = new Map()
	const fields = raw.split('\0')
	for (let index = 0; index < fields.length; index += 1) {
		const field = fields[index]
		if (field === '') continue
		const parts = field.split('\t')
		if (parts.length < 3) continue
		const [additions, deletions] = parts
		let path = parts.slice(2).join('\t')
		if (path === '') {
			// Rename: the empty path slot is followed by `<old>\0<new>\0`.
			path = fields[index + 2] ?? fields[index + 1] ?? ''
			index += 2
		}
		if (path === '') continue
		const binary = additions === '-' || deletions === '-'
		counts.set(path, {
			additions: binary ? 0 : Number.parseInt(additions, 10) || 0,
			deletions: binary ? 0 : Number.parseInt(deletions, 10) || 0,
			binary,
		})
	}
	return counts
}

/**
 * Build the complete status payload for one working directory.
 * @param {string} cwd - absolute directory.
 * @param {AbortSignal} [signal] - request signal.
 * @param {boolean} [force] - ignore the short read cache.
 * @returns {Promise<object>} the payload the panel renders.
 */
export async function readStatus(cwd, signal, force = false) {
	const cached = statusCache.get(cwd)
	if (force !== true && cached !== undefined && Date.now() - cached.at < STATUS_TTL_MS) return cached.value

	const repository = await locateRepository(cwd, signal)
	if (repository.repo !== true) return rememberStatus(cwd, { repo: false, cwd })

	const [status, stagedCounts, worktreeCounts] = await Promise.all([
		runGit(cwd, ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all'], { signal }),
		runGit(cwd, ['diff', '--cached', '--numstat', '-z'], { signal }),
		runGit(cwd, ['diff', '--numstat', '-z'], { signal }),
	])
	if (status.exitCode !== 0) {
		throw new PanelError('git-failed', status.stderr.trim() || 'git status failed')
	}

	const parsed = parseStatus(status.stdout)
	const staged = mergeCounts(parsed.staged, parseNumstat(stagedCounts.stdout))
	const changes = mergeCounts(parsed.changes, parseNumstat(worktreeCounts.stdout))
	// `--branch` already reports the checked-out object, so `rev-parse HEAD` and
	// the MERGE_HEAD probe are gone: three fewer spawns on a route the panel
	// hits every few seconds. An unborn HEAD is `(initial)` there.
	const fullOid = typeof parsed.branch.oid === 'string' ? parsed.branch.oid : ''
	const unborn = fullOid === '' || fullOid === '(initial)'

	const payload = {
		repo: true,
		cwd,
		root: repository.root,
		commonDir: repository.commonDir,
		name: repository.name,
		branch: parsed.branch.head,
		detached: parsed.branch.head === null,
		oid: unborn ? null : fullOid.slice(0, 7),
		unborn,
		upstream: parsed.branch.upstream,
		ahead: parsed.branch.ahead,
		behind: parsed.branch.behind,
		staged,
		changes,
		untracked: parsed.untracked,
		conflicts: parsed.conflicts,
		merging: existsSync(join(repository.gitDir, 'MERGE_HEAD')),
		counts: {
			staged: staged.length,
			changes: changes.length,
			untracked: parsed.untracked.length,
			conflicts: parsed.conflicts.length,
		},
		generatedAt: Date.now(),
	}
	return rememberStatus(cwd, payload)
}

/**
 * List every worktree registered to the repository behind `cwd`.
 *
 * `git worktree list` prints the main worktree first and then each linked
 * worktree, which is also the order the selector shows. `current` is decided
 * against the work tree top level, not the caller's directory: a Session may
 * sit in a subdirectory of its checkout.
 * @param {string} cwd - absolute directory.
 * @param {object} request - unused; kept for the action signature.
 * @param {AbortSignal} [signal] - request signal.
 * @returns {Promise<object>} worktree rows.
 */
async function worktrees(cwd, request, signal) {
	const repository = await locateRepository(cwd, signal)
	if (repository.repo !== true) return { repo: false, cwd }
	const result = await runGit(cwd, ['worktree', 'list', '--porcelain', '-z'], { signal })
	if (result.exitCode !== 0) {
		throw new PanelError('git-failed', result.stderr.trim() || 'git worktree list failed')
	}
	const rows = parseWorktreeList(result.stdout, repository.root)
	for (const row of rows) row.exists = existsSync(row.path)
	return {
		repo: true,
		cwd,
		root: repository.root,
		commonDir: repository.commonDir,
		worktrees: rows,
	}
}

/**
 * Move one Session's working directory into a registered worktree.
 *
 * The panel follows the Session through the `workingDirectory` projection; by
 * writing the Session's directory, this action makes the binding durable in the
 * Session log. A later Host move or `enter_worktree` is still followed, so the
 * panel reads the Session's current directory rather than pinning its own copy.
 *
 * The target must be a path Git currently registers as a work tree of the
 * repository the panel is showing, not an arbitrary directory. The Session's
 * own checkout must be in that same repository (one common Git directory);
 * a Session whose directory is gone or outside a repository is refused rather
 * than moved across projects. A cold Session is resumed through the Session
 * controller when one is available.
 * @param {string} cwd - repository directory the panel is showing.
 * @param {object} request - `{ sessionId, path }`.
 * @param {AbortSignal} [signal] - request signal.
 * @param {Function} [serviceOf] - optional host Service resolver.
 * @returns {Promise<object>} the committed directory and its worktree facts.
 */
async function bindWorktree(cwd, request, signal, serviceOf) {
	const sessionId = typeof request.sessionId === 'string' ? request.sessionId : ''
	if (sessionId === '' || sessionId.length > 256) {
		throw new PanelError('bad-session', 'sessionId must name one Session')
	}
	if (
		typeof request.path !== 'string'
		|| request.path === ''
		|| request.path.length > MAX_PATH_LENGTH
		|| !isAbsolute(request.path)
	) {
		throw new PanelError('bad-worktree', 'path must be an absolute worktree path')
	}
	const workingDirectory = serviceOf?.('workingDirectory')
	const agents = serviceOf?.('agents')
	const sessionController = serviceOf?.('sessionController')
	const canResolve = typeof agents?.get === 'function' || typeof sessionController?.resolveAgent === 'function'
	if (
		!canResolve
		|| workingDirectory === undefined
		|| workingDirectory === null
		|| typeof workingDirectory.get !== 'function'
		|| typeof workingDirectory.set !== 'function'
	) {
		throw new PanelError('bind-unavailable', 'this Host does not expose the agents and workingDirectory services')
	}

	// The worktree list belongs to the repository the panel is showing. Running
	// it from `cwd` keeps the target on the same list the selector rendered.
	let repository
	try {
		repository = await locateRepository(cwd, signal)
	} catch (error) {
		if (signal?.aborted === true) throw error
		throw new PanelError('worktree-unavailable', error instanceof Error ? error.message : String(error))
	}
	if (repository.repo !== true) {
		throw new PanelError('worktree-unavailable', 'the current view is not a Git work tree')
	}
	const listed = await runGit(cwd, ['worktree', 'list', '--porcelain', '-z'], { signal })
	if (listed.exitCode !== 0) {
		throw new PanelError('git-failed', listed.stderr.trim() || 'git worktree list failed')
	}
	const rows = parseWorktreeList(listed.stdout, repository.root)
	const targetKey = pathKey(request.path)
	const row = rows.find((entry) => pathKey(entry.path) === targetKey)
	if (row === undefined) {
		throw new PanelError('worktree-unavailable', 'the path is not a registered work tree of this repository')
	}
	if (row.bare === true) throw new PanelError('worktree-unavailable', 'a bare repository cannot receive a Session')
	if (row.prunable === true) throw new PanelError('worktree-unavailable', 'a prunable work tree cannot receive a Session')
	if (existsSync(row.path) !== true) {
		throw new PanelError('worktree-unavailable', `the work tree does not exist: ${row.path}`)
	}

	let agent = typeof agents?.get === 'function' ? agents.get(sessionId) : undefined
	if ((agent === undefined || agent === null) && typeof sessionController?.resolveAgent === 'function') {
		const resolved = await sessionController.resolveAgent(sessionId)
		if (resolved?.agent === undefined) {
			throw new PanelError('session-unavailable', resolved?.error?.message ?? 'the Session is not loaded', {
				reason: resolved?.error?.message ?? '',
			})
		}
		agent = resolved.agent
	}
	if (agent === undefined || agent === null) {
		throw new PanelError('session-unavailable', 'the Session is not loaded')
	}

	const sessionCwd = workingDirectory.get(agent.session)
	const target = row.path
	if (pathKey(sessionCwd) === pathKey(target)) {
		return { cwd: sessionCwd, path: target, changed: false, branch: row.branch ?? null, detached: row.detached === true }
	}
	// A repository-scoped panel must not move a Session out of another project.
	const sessionRepository = await sessionRepositoryOf(sessionCwd, signal)
	if (sessionRepository.repo !== true) {
		throw new PanelError('session-not-in-repo', 'the Session working directory is not inside a Git work tree')
	}
	if (pathKey(sessionRepository.commonDir) !== pathKey(repository.commonDir)) {
		throw new PanelError('different-repo', 'the work tree belongs to another repository than the Session')
	}

	let next
	try {
		next = await workingDirectory.set(agent, target, signal)
	} catch (error) {
		if (error instanceof PanelError) throw error
		const code = typeof error?.code === 'string' ? error.code : ''
		if (code === 'WORKING_DIRECTORY_NOT_FOUND') {
			throw new PanelError('worktree-unavailable', error.message, { reason: error.message })
		}
		if (code === 'WORKING_DIRECTORY_UNAVAILABLE') {
			throw new PanelError('session-unavailable', error.message, { reason: error.message })
		}
		throw new PanelError('bind-failed', error instanceof Error ? error.message : String(error))
	}
	return { cwd: next, path: target, changed: true, branch: row.branch ?? null, detached: row.detached === true }
}

/**
 * Attach the status a finished write caused.
 *
 * The panel used to answer every write with `{ ok: true }` and then ask for
 * `status` again: two round trips, and a window where the branch chip and the
 * ahead/behind counts still showed what the write had just replaced. Handing
 * the fresh status back in the same response closes that window and halves the
 * hand-offs on a checkout or a fetch.
 *
 * A status read that fails must not turn a finished write into an error — the
 * write already happened, so the value stands on its own.
 * @param {string} cwd - repository working directory.
 * @param {AbortSignal} [signal] - request signal.
 * @param {object} value - the action's own payload.
 * @returns {Promise<object>} the payload, plus `status` when it could be read.
 */
async function settleStatus(cwd, signal, value) {
	statusCache.delete(cwd)
	try {
		return { ...value, status: await readStatus(cwd, signal, true) }
	} catch {
		return value
	}
}

/**
 * Attach `+/-` counts to the entries whose path has them.
 * @param {object[]} entries - status entries.
 * @param {Map<string, object>} counts - numstat by path.
 * @returns {object[]} entries with `additions`/`deletions`.
 */
function mergeCounts(entries, counts) {
	return entries.map((entry) => {
		const count = counts.get(entry.path) ?? counts.get(entry.originalPath ?? '') ?? undefined
		return {
			...entry,
			additions: count?.additions ?? 0,
			deletions: count?.deletions ?? 0,
			binary: count?.binary ?? false,
		}
	})
}

function rememberStatus(cwd, value) {
	if (statusCache.size > 32) statusCache.clear()
	statusCache.set(cwd, { at: Date.now(), value })
	return value
}

/* ------------------------------------------------------------------ */
/* Commit graph                                                        */
/* ------------------------------------------------------------------ */

/** Record and field separators for `git log --pretty=format:`. */
const RECORD = '\x1e'
const FIELD = '\x1f'

/**
 * Parse one decorated `git log` stream.
 * @param {string} raw - stdout.
 * @returns {object[]} commits in the order git produced them.
 */
export function parseGraph(raw, remotes = ['origin']) {
	const commits = []
	for (const chunk of raw.split(RECORD)) {
		const text = chunk.replace(/^\n/u, '')
		if (text.trim() === '') continue
		const [hash, parents, author, email, at, decorations, subject, ...bodyParts] = text.split(FIELD)
		if (typeof hash !== 'string' || hash.length < 7) continue
		commits.push({
			hash,
			short: hash.slice(0, 7),
			parents: typeof parents === 'string' && parents !== '' ? parents.split(' ').filter(Boolean) : [],
			author: author ?? '',
			email: email ?? '',
			at: Number.parseInt(at ?? '0', 10) || 0,
			refs: parseDecorations(decorations ?? '', remotes),
			subject: subject ?? '',
			body: bodyParts.join(FIELD).trim(),
		})
	}
	return commits
}

/**
 * Parse `%D` decorations into typed refs.
 * `HEAD -> main, origin/main, tag: v1.0.0` becomes typed entries the panel can
 * badge and act on.
 *
 * `%D` does not say whether a slashed name is a remote-tracking ref or a local
 * branch, so the repository's remote names decide: only `origin/main` where
 * `origin` is a configured remote is a remote ref, while `feat/dock` stays a
 * local branch.
 * @param {string} text - decoration field.
 * @param {string[]} [remotes] - configured remote names; defaults to `origin`.
 * @returns {object[]} refs in git's order.
 */
export function parseDecorations(text, remotes = ['origin']) {
	const refs = []
	const remotes$ = new Set(remotes.map((entry) => String(entry)))
	for (const piece of text.split(',')) {
		const token = piece.trim()
		if (token === '') continue
		if (token.startsWith('HEAD -> ')) {
			const name = token.slice(8).trim()
			refs.push({ kind: 'head', name })
			continue
		}
		if (token === 'HEAD') {
			refs.push({ kind: 'head', name: 'HEAD' })
			continue
		}
		if (token.startsWith('tag: ')) {
			refs.push({ kind: 'tag', name: token.slice(5).trim() })
			continue
		}
		const slash = token.indexOf('/')
		if (slash > 0 && remotes$.has(token.slice(0, slash))) {
			refs.push({ kind: 'remote', name: token })
			continue
		}
		refs.push({ kind: 'branch', name: token })
	}
	return refs
}

/**
 * Read the commit graph of one repository.
 * @param {string} cwd - absolute directory.
 * @param {object} options - `limit` (page size), `skip` (already-read
 *   commits), `all` (every ref) and cancellation.
 * @returns {Promise<object>} graph payload.
 */
async function readGraph(cwd, { limit, skip, all, signal }) {
	const repository = await locateRepository(cwd, signal)
	if (repository.repo !== true) return { repo: false }

	const pageSize = Math.min(
		Math.max(Number.parseInt(String(limit ?? DEFAULT_GRAPH_PAGE_SIZE), 10) || DEFAULT_GRAPH_PAGE_SIZE, 1),
		MAX_GRAPH_PAGE_SIZE,
	)
	const offset = Math.max(Number.parseInt(String(skip ?? 0), 10) || 0, 0)
	const args = [
		'log',
		`--skip=${offset}`,
		`--max-count=${pageSize + 1}`,
		'--date-order',
		all === true ? '--all' : 'HEAD',
		`--pretty=format:${RECORD}%H${FIELD}%P${FIELD}%an${FIELD}%ae${FIELD}%at${FIELD}%D${FIELD}%s${FIELD}%b`,
	]

	const [result, remoteList, upstreamResult] = await Promise.all([
		runGit(cwd, args, { signal, maxBuffer: 8 * 1024 * 1024 }),
		runGit(cwd, ['remote'], { signal }),
		// The branch the checkout tracks. The graph labels that remote next to the
		// current branch (the way Cursor/VS Code do), so the browser needs its
		// short name; an unborn or detached HEAD simply has none.
		runGit(cwd, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'], { signal }),
	])
	const remotes = remoteList.exitCode === 0 ? remoteList.stdout.split('\n').map((line) => line.trim()).filter(Boolean) : []
	const upstreamName = upstreamResult.exitCode === 0 ? upstreamResult.stdout.trim() : ''
	const upstream = upstreamName === '' ? undefined : upstreamName
	if (result.exitCode !== 0) {
		// An unborn HEAD has no history yet; that is an empty graph, not an error.
		const message = result.stderr.toLowerCase()
		if (message.includes('does not have any commits') || message.includes('unknown revision') || message.includes('bad revision')) {
			return {
				repo: true,
				root: repository.root,
				name: repository.name,
				branch: null,
				upstream,
				commits: [],
				skip: offset,
				hasMore: false,
				all: all === true,
			}
		}
		throw new PanelError('git-failed', result.stderr.trim() || 'git log failed')
	}

	const commits = parseGraph(result.stdout, remotes)
	const hasMore = commits.length > pageSize
	return {
		repo: true,
		root: repository.root,
		name: repository.name,
		upstream,
		commits: hasMore ? commits.slice(0, pageSize) : commits,
		skip: offset,
		hasMore,
		all: all === true,
	}
}

/* ------------------------------------------------------------------ */
/* Diffs                                                               */
/* ------------------------------------------------------------------ */

/**
 * Render one untracked file as a synthetic "new file" patch, so the diff tab can
 * show what a first-time file actually contains.
 * @param {string} root - repository root.
 * @param {string} path - repository-relative path.
 * @returns {Promise<object>} `{ patch, binary, meta }`.
 */
async function untrackedPatch(root, path) {
	const absolute = resolve(root, path)
	try {
		const info = await stat(absolute)
		if (info.size > MAX_PREVIEW_BYTES) {
			return { patch: '', binary: true, meta: `新文件（${Math.round(info.size / 1024)} KiB，超过预览上限）` }
		}
		const bytes = await readFile(absolute)
		if (bytes.includes(0)) return { patch: '', binary: true, meta: '新文件（二进制）' }
		const text = bytes.toString('utf8')
		const lines = text.split('\n')
		if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
		const body = lines.map((line) => `+${line}`).join('\n')
		return {
			patch: `--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,${lines.length} @@\n${body}\n`,
			binary: false,
			meta: `新文件（${lines.length} 行）`,
		}
	} catch (error) {
		return { patch: '', binary: true, meta: `新文件（无法读取：${error instanceof Error ? error.message : String(error)}）` }
	}
}

/**
 * Produce the unified diff one file needs.
 * @param {string} cwd - absolute directory.
 * @param {object} request - `{ path, staged, untracked, hash }`.
 * @param {AbortSignal} [signal] - request signal.
 * @returns {Promise<object>} patch payload.
 */
async function readDiff(cwd, request, signal) {
	const repository = await locateRepository(cwd, signal)
	if (repository.repo !== true) return { repo: false }

	const hash = typeof request.hash === 'string' && /^[0-9a-f]{4,64}$/iu.test(request.hash) ? request.hash : null
	if (hash !== null) {
		const patch = await mustGit(
			cwd,
			['show', '--no-color', '--format=%H%n%an <%ae>%n%ad%n%s%n%b', '--date=iso', '-U3', hash, '--'],
			{ signal, maxBuffer: 8 * 1024 * 1024 },
		)
		return { repo: true, root: repository.root, patch, binary: false, meta: hash }
	}

	const path = typeof request.path === 'string' && request.path !== '' ? containedPath(repository.root, request.path) : null
	const staged = request.staged === true
	const untracked = request.untracked === true

	if (path === null) {
		if (request.all === true) {
			// The preview page for "every change" shows the staged part, the working
			// tree part and each new file, in that order — the same three groups the
			// panel lists.
			const pieces = []
			const stagedDiff = await runGit(cwd, ['diff', '--cached', '--no-color', '-U3'], { signal, maxBuffer: 8 * 1024 * 1024 })
			if (stagedDiff.stdout.trim() !== '') pieces.push(stagedDiff.stdout)
			const worktreeDiff = await runGit(cwd, ['diff', '--no-color', '-U3'], { signal, maxBuffer: 8 * 1024 * 1024 })
			if (worktreeDiff.stdout.trim() !== '') pieces.push(worktreeDiff.stdout)
			const status = await readStatus(cwd, signal, true)
			for (const entry of status.untracked ?? []) {
				const synthetic = await untrackedPatch(repository.root, entry.path)
				if (synthetic.patch !== '') pieces.push(synthetic.patch)
			}
			return {
				repo: true,
				root: repository.root,
				patch: pieces.join('\n'),
				binary: false,
				meta: 'all',
				files: status.untracked.length + status.staged.length + status.changes.length,
			}
		}
		const args = staged ? ['diff', '--cached', '--no-color', '-U3'] : ['diff', '--no-color', '-U3']
		const patch = await mustGit(cwd, args, { signal, maxBuffer: 8 * 1024 * 1024 })
		return { repo: true, root: repository.root, patch, binary: false, meta: staged ? 'staged' : 'worktree' }
	}

	if (untracked === true) {
		const synthetic = await untrackedPatch(repository.root, path)
		return { repo: true, root: repository.root, path, ...synthetic }
	}

	const args = staged
		? ['diff', '--cached', '--no-color', '-U3', '--', path]
		: ['diff', '--no-color', '-U3', '--', path]
	const patch = await mustGit(cwd, args, { signal, maxBuffer: 8 * 1024 * 1024 })
	return {
		repo: true,
		root: repository.root,
		path,
		patch,
		binary: patch.includes('Binary files'),
		meta: staged ? 'staged' : 'worktree',
	}
}

/**
 * Read one commit's file list with its counts, for the node description panel.
 * @param {string} cwd - absolute directory.
 * @param {string} hash - commit id (validated by the caller).
 * @param {AbortSignal} [signal] - request signal.
 * @returns {Promise<object>} file rows.
 */
async function readCommit(cwd, hash, signal) {
	const repository = await locateRepository(cwd, signal)
	if (repository.repo !== true) return { repo: false }

	const meta = await mustGit(
		cwd,
		['show', '--no-color', '--no-patch', '--date=iso', '--pretty=format:%H%x1f%P%x1f%an%x1f%ae%x1f%aI%x1f%s%x1f%b', hash],
		{ signal },
	)
	const [full, parents, author, email, at, subject, ...body] = meta.split(FIELD)
	const numstat = await runGit(cwd, ['show', '--numstat', '-z', '--format=', hash], { signal })
	const nameStatus = await runGit(cwd, ['show', '--name-status', '-z', '--format=', hash], { signal })

	return {
		repo: true,
		root: repository.root,
		commit: {
			hash: full,
			short: String(full).slice(0, 7),
			parents: typeof parents === 'string' && parents !== '' ? parents.split(' ') : [],
			author: author ?? '',
			email: email ?? '',
			at: at ?? '',
			subject: subject ?? '',
			body: body.join(FIELD).trim(),
			files: commitFiles(numstat.stdout, nameStatus.stdout),
		},
	}
}

/**
 * Merge `--numstat` and `--name-status` into one row per file.
 * @param {string} numstat - stdout.
 * @param {string} nameStatus - stdout.
 * @returns {object[]} rows.
 */
export function commitFiles(numstat, nameStatus) {
	const counts = parseNumstat(numstat)
	const statuses = new Map()
	const fields = nameStatus.split('\0')
	for (let index = 0; index < fields.length; index += 1) {
		const code = fields[index]
		if (code === '') continue
		if (code[0] === 'R' || code[0] === 'C') {
			const from = fields[index + 1] ?? ''
			const to = fields[index + 2] ?? ''
			index += 2
			if (to !== '') statuses.set(to, { status: code[0], from })
			continue
		}
		const path = fields[index + 1] ?? ''
		index += 1
		if (path !== '') statuses.set(path, { status: code[0] ?? 'M', from: undefined })
	}

	const rows = []
	for (const [path, info] of statuses) {
		const count = counts.get(path)
		rows.push({
			path,
			status: info.status,
			from: info.from,
			additions: count?.additions ?? 0,
			deletions: count?.deletions ?? 0,
			binary: count?.binary ?? false,
		})
	}
	return rows
}

/* ------------------------------------------------------------------ */
/* Actions                                                             */
/* ------------------------------------------------------------------ */

/**
 * Resolve the paths one write action names and refuse an empty list.
 * @param {object} repository - located repository.
 * @param {unknown} paths - caller paths.
 * @returns {string[]} contained relative paths.
 */
function containedPaths(repository, paths) {
	if (!Array.isArray(paths) || paths.length === 0) throw new PanelError('bad-path', 'paths must be a non-empty array')
	if (paths.length > 500) throw new PanelError('bad-path', 'at most 500 paths per request')
	return paths.map((path) => containedPath(repository.root, path))
}

/**
 * `resolve`: take one side of a conflicted file, then stage it.
 *
 * `ours` keeps HEAD's version and `theirs` the incoming one — the panel-level
 * equivalent of the merge editor's "Accept Current / Incoming Change". Staging
 * afterwards is exactly what marks the conflict resolved, so the file leaves
 * Merge Changes and the commit button unblocks.
 */
async function resolveConflict(cwd, request, signal) {
	const repository = await locateRepository(cwd, signal)
	if (repository.repo !== true) throw new PanelError('no-repo', 'not a Git work tree')
	const path = containedPath(repository.root, request.path)
	const mode = request.mode === 'theirs' ? 'theirs' : 'ours'
	const checked = await runGit(cwd, ['checkout', `--${mode}`, '--', path], { signal, readOnly: false, timeoutMs: WRITE_TIMEOUT_MS })
	if (checked.exitCode !== 0) {
		throw new PanelError('git-failed', checked.stderr.trim() || `git checkout --${mode} -- ${path} failed`)
	}
	await mustGit(cwd, ['add', '--', path], { signal, readOnly: false, timeoutMs: WRITE_TIMEOUT_MS })
	return settleStatus(cwd, signal, { ok: true, action: 'resolve', mode, path })
}

/**
 * `git stage`: add the named paths (deletions included).
 */
async function stage(cwd, request, signal) {
	const repository = await locateRepository(cwd, signal)
	if (repository.repo !== true) throw new PanelError('no-repo', 'not a Git work tree')
	const paths = containedPaths(repository, request.paths)
	await mustGit(cwd, ['add', '-A', '--', ...paths], { signal, readOnly: false, timeoutMs: WRITE_TIMEOUT_MS })
	return settleStatus(cwd, signal, { ok: true, action: 'stage', paths })
}

/**
 * `git unstage`: drop the named paths from the index, keeping the work tree.
 */
async function unstage(cwd, request, signal) {
	const repository = await locateRepository(cwd, signal)
	if (repository.repo !== true) throw new PanelError('no-repo', 'not a Git work tree')
	const paths = containedPaths(repository, request.paths)
	const reset = await runGit(cwd, ['restore', '--staged', '--', ...paths], { signal, readOnly: false, timeoutMs: WRITE_TIMEOUT_MS })
	if (reset.exitCode !== 0) {
		await mustGit(cwd, ['reset', '-q', 'HEAD', '--', ...paths], { signal, readOnly: false, timeoutMs: WRITE_TIMEOUT_MS })
	}
	return settleStatus(cwd, signal, { ok: true, action: 'unstage', paths })
}

/**
 * Whether a Git or filesystem failure is a permissions refusal rather than a
 * Git-level error. Git prints `Permission denied` (POSIX) or `Access is denied`
 * (Windows); Node's fs errors carry EACCES/EPERM and say the same in English.
 * @param {unknown} failure - error or stderr text.
 * @returns {boolean} true for a filesystem permission refusal.
 */
function permissionFailure(failure) {
	const message = failure instanceof Error ? failure.message : String(failure ?? '')
	if (failure instanceof Error && (failure.code === 'EACCES' || failure.code === 'EPERM')) return true
	return /permission denied|access is denied|operation not permitted/iu.test(message)
}

/** A coded refusal for a write the OS denied, naming the path for the browser. */
function permissionDenied(path, failure) {
	const message = failure instanceof Error ? failure.message : String(failure ?? '')
	return new PanelError('permission-denied', message, { path, reason: message })
}

/**
 * Delete one work-tree path, preserving the difference between a filesystem
 * permission refusal and any other failure. A refusal must not be reported as
 * a generic `failed` error, or the browser cannot tell the user to fix the
 * ownership of the checkout that `dsh web` runs from.
 * @param {string} root - repository top level.
 * @param {string} path - contained repository-relative path.
 * @returns {Promise<void>} resolution after the path is gone.
 */
async function removeWorktreePath(root, path) {
	try {
		await rm(resolve(root, path), { recursive: true, force: true })
	} catch (error) {
		if (permissionFailure(error)) throw permissionDenied(path, error)
		throw error
	}
}

/**
 * `discard`: restore tracked paths from HEAD and delete untracked ones.
 *
 * A path that is staged but has no HEAD version (a brand-new file) makes
 * `git restore --source=HEAD` refuse the whole batch, so the batch falls back to
 * one path at a time: HEAD-known paths are restored, HEAD-unknown ones are
 * unstaged and deleted — the same end state the user means by "discard".
 * The browser asks for confirmation; this path refuses anything outside the
 * work tree, and never deletes a directory the request did not name itself.
 */
async function discard(cwd, request, signal) {
	const repository = await locateRepository(cwd, signal)
	if (repository.repo !== true) throw new PanelError('no-repo', 'not a Git work tree')
	const tracked = Array.isArray(request.paths) ? request.paths : []
	const untracked = Array.isArray(request.untracked) ? request.untracked : []
	if (tracked.length === 0 && untracked.length === 0) throw new PanelError('bad-path', 'nothing to discard')

	const restored = []
	const removed = []
	const paths = tracked.length > 0 ? containedPaths(repository, tracked) : []

	if (paths.length > 0) {
		const writeOptions = { signal, readOnly: false, timeoutMs: WRITE_TIMEOUT_MS }
		const bulk = await runGit(cwd, ['restore', '--source=HEAD', '--staged', '--worktree', '--', ...paths], writeOptions)
		if (bulk.exitCode === 0) {
			restored.push(...paths)
		} else {
			for (const path of paths) {
				if (signal?.aborted === true) break
				const single = await runGit(cwd, ['restore', '--source=HEAD', '--staged', '--worktree', '--', path], writeOptions)
				if (single.exitCode === 0) {
					restored.push(path)
					continue
				}
				const singleMessage = single.stderr.trim() || `git restore -- ${path} failed`
				if (permissionFailure(singleMessage)) throw permissionDenied(path, singleMessage)
				const known = await runGit(cwd, ['cat-file', '-e', `HEAD:${path}`], { signal })
				if (known.exitCode === 0) {
					// HEAD has a version, so a refused restore is a real failure: do not
					// delete content to make the click look like it worked.
					throw new PanelError('git-failed', singleMessage, { path })
				}
				// New in the index and absent from HEAD: unstage, then delete.
				await runGit(cwd, ['rm', '--cached', '-q', '--', path], writeOptions)
				await removeWorktreePath(repository.root, path)
				removed.push(path)
			}
		}
	}

	if (untracked.length > 0) {
		const paths$ = containedPaths(repository, untracked)
		for (const path of paths$) {
			if (signal?.aborted === true) break
			await removeWorktreePath(repository.root, path)
			removed.push(path)
		}
	}

	return settleStatus(cwd, signal, { ok: true, action: 'discard', paths: restored, removed })
}

/**
 * One commit, with the message on stdin so no quoting rule can mangle it.
 * Options mirror the Git module's commit matrix: amend, no-verify, signoff,
 * allow-empty, and "smart commit" (stage everything first).
 */
async function commit(cwd, request, signal) {
	const repository = await locateRepository(cwd, signal)
	if (repository.repo !== true) throw new PanelError('no-repo', 'not a Git work tree')

	const message = typeof request.message === 'string' ? request.message : ''
	const subject = message.split('\n').find((line) => line.trim() !== '') ?? ''
	if (subject.trim() === '' && request.allowEmpty !== true) {
		throw new PanelError('empty-message', '提交信息不能为空')
	}

	if (request.stageAll === true) {
		await mustGit(cwd, ['add', '-A'], { signal, readOnly: false, timeoutMs: WRITE_TIMEOUT_MS })
	}

	const args = ['commit', '-F', '-', '--cleanup=whitespace']
	if (request.amend === true) args.push('--amend')
	if (request.noVerify === true) args.push('--no-verify')
	if (request.signoff === true) args.push('--signoff')
	if (request.allowEmpty === true) args.push('--allow-empty')

	const result = await runGit(cwd, args, {
		signal,
		readOnly: false,
		timeoutMs: WRITE_TIMEOUT_MS,
		stdin: message === '' ? '\n' : message,
	})
	if (result.exitCode !== 0) {
		throw new PanelError('commit-failed', result.stderr.trim() || result.stdout.trim() || 'git commit failed')
	}

	const head = await runGit(cwd, ['rev-parse', '--short', 'HEAD'], { signal })
	const branch = await runGit(cwd, ['rev-parse', '--abbrev-ref', 'HEAD'], { signal })
	return settleStatus(cwd, signal, {
		ok: true,
		action: 'commit',
		hash: head.exitCode === 0 ? head.stdout.trim() : null,
		branch: branch.exitCode === 0 ? branch.stdout.trim() : null,
		summary: result.stdout.trim(),
	})
}

/** Undo the last commit but keep its content staged — the Git module's `undoCommit`. */
async function undoCommit(cwd, request, signal) {
	const repository = await locateRepository(cwd, signal)
	if (repository.repo !== true) throw new PanelError('no-repo', 'not a Git work tree')
	const head = await runGit(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD'], { signal })
	if (head.exitCode !== 0) throw new PanelError('nothing-to-undo', '还没有任何提交')
	const soft = await runGit(cwd, ['reset', '--soft', 'HEAD~1'], { signal, readOnly: false, timeoutMs: WRITE_TIMEOUT_MS })
	if (soft.exitCode !== 0) {
		await mustGit(cwd, ['update-ref', '-d', 'HEAD'], { signal, readOnly: false, timeoutMs: WRITE_TIMEOUT_MS })
	}
	return settleStatus(cwd, signal, { ok: true, action: 'undoCommit' })
}

/** Network verbs. Each is one git command with its own timeout and honest stderr. */
async function network(cwd, request, signal) {
	const repository = await locateRepository(cwd, signal)
	if (repository.repo !== true) throw new PanelError('no-repo', 'not a Git work tree')
	const mode = String(request.mode ?? 'fetch')

	const steps = []
	if (mode === 'fetch' || mode === 'sync') steps.push(['fetch', '--prune', '--all'])
	if (mode === 'pull' || mode === 'sync') steps.push(['pull', '--no-edit'])
	if (mode === 'push' || mode === 'sync') steps.push(['push'])

	const output = []

	/** Push once; a branch with no upstream gets `-u origin <branch>` instead. */
	async function pushWithUpstream() {
		const first = await runGit(cwd, ['push'], { signal, readOnly: false, timeoutMs: WRITE_TIMEOUT_MS })
		output.push({ args: ['push'], exitCode: first.exitCode, stdout: first.stdout.trim(), stderr: first.stderr.trim() })
		if (first.exitCode === 0) return
		const text = `${first.stderr}\n${first.stdout}`
		if (!/no upstream branch|has no upstream|--set-upstream/i.test(text)) {
			throw new PanelError('git-failed', first.stderr.trim() || first.stdout.trim() || 'git push failed', { steps: output })
		}
		const head = await runGit(cwd, ['rev-parse', '--abbrev-ref', 'HEAD'], { signal })
		const branch = head.stdout.trim()
		const args = ['push', '-u', 'origin', branch]
		const second = await runGit(cwd, args, { signal, readOnly: false, timeoutMs: WRITE_TIMEOUT_MS })
		output.push({ args, exitCode: second.exitCode, stdout: second.stdout.trim(), stderr: second.stderr.trim() })
		if (second.exitCode !== 0) {
			throw new PanelError('git-failed', second.stderr.trim() || second.stdout.trim() || 'git push failed', { steps: output })
		}
	}

	for (const args of steps) {
		if (signal?.aborted === true) break
		if (args[0] === 'push') {
			await pushWithUpstream()
			continue
		}
		const result = await runGit(cwd, args, { signal, readOnly: false, timeoutMs: WRITE_TIMEOUT_MS })
		output.push({ args, exitCode: result.exitCode, stdout: result.stdout.trim(), stderr: result.stderr.trim() })
		if (result.exitCode !== 0) {
			throw new PanelError('git-failed', result.stderr.trim() || result.stdout.trim() || `git ${args[0]} failed`, {
				steps: output,
			})
		}
	}

	return settleStatus(cwd, signal, { ok: true, action: 'network', mode, steps: output })
}

/**
 * List local branches and tags with their upstream, for the graph header and the
 * checkout menu.
 */
async function branches(cwd, request, signal) {
	const repository = await locateRepository(cwd, signal)
	if (repository.repo !== true) return { repo: false }
	const format =
		'%(refname:short)%1f%(objectname:short)%1f%(upstream:short)%1f%(HEAD)%1f%(committerdate:iso)%1f%(worktreepath)'
	const legacyFormat = '%(refname:short)%1f%(objectname:short)%1f%(upstream:short)%1f%(HEAD)%1f%(committerdate:iso)'
	let [local, remote, tags] = await Promise.all([
		runGit(cwd, ['for-each-ref', `--format=${format}`, 'refs/heads'], { signal }),
		runGit(cwd, ['for-each-ref', '--format=%(refname:short)', 'refs/remotes'], { signal }),
		runGit(cwd, ['for-each-ref', '--format=%(refname:short)', 'refs/tags'], { signal }),
	])
	// `%(worktreepath)` arrives in Git 2.23; keep an older Git able to list
	// branches instead of returning an empty menu.
	if (local.exitCode !== 0 && signal?.aborted !== true) {
		local = await runGit(cwd, ['for-each-ref', `--format=${legacyFormat}`, 'refs/heads'], { signal })
	}
	return {
		repo: true,
		root: repository.root,
		local: local.exitCode === 0 ? parseRefList(local.stdout, true) : [],
		remote: parseRefList(remote.stdout, false),
		tags: parseRefList(tags.stdout, false),
	}
}

/**
 * Parse one `for-each-ref` dump.
 * @param {string} raw - stdout.
 * @param {boolean} detailed - whether the format carried the extra fields.
 * @returns {object[]} ref rows.
 */
export function parseRefList(raw, detailed) {
	const rows = []
	for (const line of raw.split('\n')) {
		const text = line.trim()
		if (text === '') continue
		if (!detailed) {
			rows.push({ name: text })
			continue
		}
		const [name, oid, upstream, head, date, worktree] = text.split(FIELD)
		if (name === undefined || name === '') continue
		rows.push({
			name,
			oid: oid ?? '',
			upstream: upstream ?? '',
			current: head === '*',
			date: date ?? '',
			// Empty unless the branch is checked out in a worktree; this is what
			// lets the branch menu offer that checkout instead of a dead-end
			// `git checkout` that Git refuses.
			worktree: worktree ?? '',
		})
	}
	return rows
}

/** Switch branches, refusing a dirty work tree the way git itself would. */
async function checkout(cwd, request, signal) {
	const repository = await locateRepository(cwd, signal)
	if (repository.repo !== true) throw new PanelError('no-repo', 'not a Git work tree')
	const target = request.name
	if (typeof target !== 'string' || target === '' || target.length > 512 || target.startsWith('-')) {
		throw new PanelError('bad-ref', '分支名不合法')
	}
	const result = await runGit(cwd, ['checkout', target], { signal, readOnly: false, timeoutMs: WRITE_TIMEOUT_MS })
	if (result.exitCode !== 0) {
		const message = result.stderr.trim() || result.stdout.trim() || 'git checkout failed'
		const occupied = /already (?:used by worktree|checked out) at ['"`]?([^'"`\r\n]+)['"`]?/iu.exec(message)
		if (occupied !== null) {
			throw new PanelError('branch-in-use', message, { branch: target, worktree: occupied[1].trim() })
		}
		throw new PanelError('checkout-failed', message)
	}
	return settleStatus(cwd, signal, { ok: true, action: 'checkout', name: target })
}

/** Stash the work tree (untracked included) or pop the newest entry. */
async function stash(cwd, request, signal) {
	const repository = await locateRepository(cwd, signal)
	if (repository.repo !== true) throw new PanelError('no-repo', 'not a Git work tree')
	const message = typeof request.message === 'string' && request.message.trim() !== '' ? request.message.trim() : ''
	const args = request.mode === 'pop' ? ['stash', 'pop'] : ['stash', 'push', '--include-untracked']
	if (request.mode !== 'pop' && message !== '') args.push('-m', message)
	const result = await runGit(cwd, args, { signal, readOnly: false, timeoutMs: WRITE_TIMEOUT_MS })
	if (result.exitCode !== 0) {
		throw new PanelError('stash-failed', result.stderr.trim() || result.stdout.trim() || 'git stash failed')
	}
	return settleStatus(cwd, signal, { ok: true, action: 'stash', mode: request.mode ?? 'push', summary: result.stdout.trim() })
}

/* ------------------------------------------------------------------ */
/* Route                                                               */
/* ------------------------------------------------------------------ */

/** Every action this route accepts. */
const ACTIONS = new Map([
	['meta', 'read'],
	['status', 'read'],
	['graph', 'read'],
	['diff', 'read'],
	['commitDetail', 'read'],
	['branches', 'read'],
	['worktrees', 'read'],
	['stage', 'write'],
	['unstage', 'write'],
	['discard', 'write'],
	['resolve', 'write'],
	['commit', 'write'],
	['undoCommit', 'write'],
	['network', 'write'],
	['checkout', 'write'],
	['stash', 'write'],
	['bindWorktree', 'write'],
])

/**
 * Dispatch one request.
 * @param {object} request - parsed body.
 * @param {AbortSignal} signal - request signal.
 * @param {Function} [serviceOf] - optional Host Service resolver, needed only
 *   by actions that touch Session state (`bindWorktree`).
 * @returns {Promise<object>} the value to wrap in `{ ok: true, value }`.
 */
export async function perform(request, signal, serviceOf = undefined) {
	if (request === null || typeof request !== 'object' || Array.isArray(request)) {
		throw new PanelError('bad-request', 'body must be a JSON object')
	}
	const action = String(request.action ?? '')
	if (!ACTIONS.has(action)) throw new PanelError('bad-action', `unknown action: ${action}`)
	// `meta` is fixed for the lifetime of the process and takes no `cwd`: the
	// browser asks for it before it knows where to point the panel.
	if (action === 'meta') return { fallback: PLUGIN_REPO_ROOT }
	const cwd = readCwd(request.cwd)

	switch (action) {
		case 'status':
			return readStatus(cwd, signal, request.force === true)
		case 'graph':
			return readGraph(cwd, { limit: request.limit, skip: request.skip, all: request.all === true, signal })
		case 'diff':
			return readDiff(cwd, request, signal)
		case 'commitDetail': {
			if (typeof request.hash !== 'string' || !/^[0-9a-f]{4,64}$/iu.test(request.hash)) {
				throw new PanelError('bad-ref', 'hash 不合法')
			}
			return readCommit(cwd, request.hash, signal)
		}
		case 'branches':
			return branches(cwd, request, signal)
		case 'worktrees':
			return worktrees(cwd, request, signal)
		case 'resolve':
			return resolveConflict(cwd, request, signal)
		case 'stage':
			return stage(cwd, request, signal)
		case 'unstage':
			return unstage(cwd, request, signal)
		case 'discard':
			return discard(cwd, request, signal)
		case 'commit':
			return commit(cwd, request, signal)
		case 'undoCommit':
			return undoCommit(cwd, request, signal)
		case 'network':
			return network(cwd, request, signal)
		case 'checkout':
			return checkout(cwd, request, signal)
		case 'stash':
			return stash(cwd, request, signal)
		case 'bindWorktree':
			return bindWorktree(cwd, request, signal, serviceOf)
		default:
			throw new PanelError('bad-action', `unknown action: ${action}`)
	}
}

/** Success envelope. */
function ok(value) {
	return { ok: true, value }
}

/** Failure envelope; `code` is what the browser translates. */
function fail(error) {
	const known = error instanceof PanelError
	return {
		ok: false,
		error: {
			code: known ? error.code : 'failed',
			message: error instanceof Error ? error.message : String(error),
			details: known ? (error.details ?? {}) : {},
		},
	}
}

/**
 * Mount the route. Everything that touches a repository lives behind this one
 * authenticated POST, so a browser cannot ask for anything else.
 * @param {object} ctx - Host plugin context.
 */
export function apply(ctx) {
	ctx.inject(['connection'], (scoped) => {
		const connection = scoped.get('connection')
		if (connection === undefined || connection === null) return
		const routes = connection.fetch
		if (routes === undefined || routes === null || typeof routes.register !== 'function') return

		scoped.effect(
			() =>
				routes.register({
					path: ROUTE,
					methods: ['POST'],
					requestBody: 'buffered',
					fetch: async (request) => {
						let payload
						try {
							payload = await request.json()
						} catch {
							return Response.json(fail(new PanelError('bad-request', 'body must be JSON')))
						}
						try {
							// Resolve Session services lazily: the route stays
							// registered on a host that does not expose them, and
							// the binding action reports `bind-unavailable` there.
							const services = (name) => (typeof ctx.get === 'function' ? ctx.get(name) : undefined)
							return Response.json(ok(await perform(payload, request.signal, services)))
						} catch (error) {
							return Response.json(fail(error))
						}
					},
				}),
			'git-panel: /api/git-panel route',
		)
	})
}

/** Test seams: the pure decisions, without the HTTP shell. */
export const __internals = {
	PanelError,
	commitFiles,
	containedPath,
	containedPaths,
	lettersOf,
	locateRepository,
	parseDecorations,
	parseGraph,
	parseNumstat,
	parseRefList,
	parseStatus,
	parseWorktreeList,
	permissionFailure,
	perform,
	readCwd,
	runGit,
}
