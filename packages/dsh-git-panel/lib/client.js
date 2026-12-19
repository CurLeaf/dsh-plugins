/**
 * Browser half of `dsh-git-panel`.
 *
 * The Git panel is an occupant of the Chat View's aside list, modelled on the
 * Source Control panel of the local Cursor IDE: branch actions, changes groups,
 * commit box and the Source Control Graph in one card. `git-diff` is the second
 * registration here: a preview page opened in a new right-Sidebar tab for one
 * file, all working tree changes, or one commit.
 *
 * Everything that runs git lives in the Host half behind `POST /api/git-panel`;
 * this half only renders and calls it. Opening a file is the Sidebar's own
 * `openResource` (`dsh-resource://file/...`), so a changed file lands in the
 * same previewer any other file link uses.
 *
 * A change row follows Cursor's Source Control row, not a generic list row:
 * click opens the file's changes; hover swaps the badge and counts for the
 * three inline actions Cursor shows (open file, discard, stage — unstage for a
 * staged row); right-click opens the shared context menu with the navigation,
 * modification and path groups in that order. New tabs keep opening in the
 * right Sidebar, which is this product's editor area.
 *
 * A commit graph row does the same thing as its "see what changed" action:
 * selecting it opens that commit's diff tab in the right Sidebar, expanding
 * the Sidebar when it is collapsed. The graph keeps no inline detail panel;
 * hovering a row previews the commit in a Claude-style card with its message,
 * lazily read diff stat, all refs and a copyable short hash.
 */
window.__ModuleLoader__.load({
	id: '@qzsy/dsh-git-panel',
	factory(require) {
		const React = require('react')
		const { createPortal } = require('react-dom')
		const h = React.createElement
		const { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } = React

		/** Plugin context, kept so the panel can reach the conversation input. */
		let pluginCtx

		/** Copy namespace. */
		const NS = 'gitPanel'
		/** The diff page type; its own id so each preview can own a tab. */
		const DIFF_ID = 'dsh-git-panel/diff'
		/** Page kind of the diff preview. */
		const DIFF_KIND = 'git-diff'
		/** The retired right-Sidebar Git page; saved layouts may still carry it. */
		const LEGACY_PANEL_ID = '@qzsy/dsh-git-panel/panel'
		/** Page kind of that retired Git page. */
		const LEGACY_PANEL_KIND = 'git-panel'
		/**
		 * Context-menu target family of one change row.
		 *
		 * A family of its own, not the shared `file` family: the file family's
		 * contributions (rename, delete, reveal) act on the work tree, and a
		 * staged row is not that. The value stays JSON-shaped so the menu can
		 * capture it.
		 */
		const CHANGE_TARGET = 'gitChange'
		/** Keys this package publishes into the shared `contextMenu.icon` seat. */
		const MENU_ICON_KEYS = {
			changes: 'git-panel.changes',
			image: 'git-panel.image',
			file: 'git-panel.file',
			compare: 'git-panel.compare',
			stage: 'git-panel.stage',
			unstage: 'git-panel.unstage',
			discard: 'git-panel.discard',
			copyPath: 'git-panel.copy-path',
			quote: 'git-panel.quote',
		}
		/**
		 * Menu actions that start a new group.
		 *
		 * Cursor's resource menu reads navigation → modification → view; the
		 * separator above the first modification verb and above the path copy is
		 * what makes those three groups legible.
		 */
		const MENU_GROUP_BREAK = new Set(['stage', 'unstage', 'copyPath'])
		/** Host route, relative so a forwarded deployment keeps working. */
		const ROUTE = 'api/git-panel'
		/** One `<style>` element per page. */
		const STYLE_ID = 'dsh-git-panel/styles'

		/** Short poll while the panel is visible: the work tree changes under it. */
		/** The status poll: fast enough that a branch switched in a terminal lands. */
		const POLL_MS = 4000
		/**
		 * Commits per graph page.
		 *
		 * This is a page, not a ceiling: the list asks the Host for the next
		 * page when the reader scrolls near its end, so a history longer than
		 * one page keeps loading without a fixed upper bound.
		 */
		const GRAPH_PAGE_SIZE = 60
		/**
		 * Hover card geometry and clocks, in CSS pixels and milliseconds.
		 *
		 * The card is wider than the 300–360px Git column on purpose, so the
		 * commit message reads like the reference card; its placement clamps to
		 * the window and the card is portalled, so it is never clipped by the
		 * graph list. The show delay keeps the card from flashing while the
		 * pointer crosses rows; the hide grace lets the pointer travel across
		 * the gap into the card's copy button without closing it.
		 */
		const COMMIT_TIP_WIDTH = 420
		const COMMIT_TIP_HEIGHT_ESTIMATE = 300
		const COMMIT_TIP_MARGIN = 12
		const COMMIT_TIP_GAP = 8
		const COMMIT_TIP_SHOW_MS = 220
		const COMMIT_TIP_HIDE_MS = 160
		const COMMIT_TIP_COPY_MS = 1600
		/** How many commit descriptions the hover card keeps for instant re-hover. */
		const COMMIT_DETAIL_CACHE_LIMIT = 64
		/** Default share of the panel height; a dragged height is stored as pixels. */
		const DEFAULT_GRAPH_HEIGHT_RATIO = 0.37
		const DEFAULT_GRAPH_HEIGHT = `clamp(140px, ${Math.round(DEFAULT_GRAPH_HEIGHT_RATIO * 100)}%, 900px)`
		/** Locale key per network verb, for the progress line under the graph header. */
		const NETWORK_LABELS = {
			fetch: 'status.fetching',
			pull: 'status.pulling',
			push: 'status.pushing',
			sync: 'status.syncing',
		}
		/**
		 * Lane geometry of the graph, in CSS pixels. The pitch and row height are
		 * VS Code's Source Control Graph numbers (11px between lane centres, 22px
		 * rows) loosened just enough that our two-line rows — subject plus
		 * hash/author/date — still breathe.
		 */
		const LANE_WIDTH = 12
		const ROW_HEIGHT = 36
		const NODE_RADIUS = 4
		/** Left/right breathing room inside the lane canvas. */
		const GRAPH_PAD = 8
		/** Curve tension as a fraction of the segment: Git Graph uses 0.8 for its rounded style. */
		const CURVE_TENSION = 0.8
		/**
		 * Horizontal budget of one lane canvas, in CSS pixels. Without it the
		 * canvas is `16px + 12px × lanes` wide, which overflows a sidebar long
		 * before a busy history's lane count is reached (59 lanes = 568px).
		 */
		const GRAPH_MAX_WIDTH = 260
		/**
		 * Lanes never get thinner than this. Squeezing 59 lanes into the 260px budget
		 * put the pitch at 4.1px, and a 0.2px pitch on a 1161-lane history is not a
		 * readable graph — below this floor the canvas grows and the pane scrolls.
		 */
		const LANE_MIN_WIDTH = 5
		/**
		 * Branch-line palette: the Okabe-Ito colours VS Code draws its Source
		 * Control Graph with, so lanes read the same way as the local Cursor. The
		 * values live in CSS variables because the light theme needs darker
		 * strokes; `var()` works in SVG presentation attributes.
		 * Order matters: adjacent lanes differ most at the front of the list.
		 */
		const LANE_COLORS = [
			'var(--gp-lane-1)', 'var(--gp-lane-2)', 'var(--gp-lane-3)', 'var(--gp-lane-4)',
			'var(--gp-lane-5)', 'var(--gp-lane-6)', 'var(--gp-lane-7)', 'var(--gp-lane-8)',
		]

		/** True on a Mac, where the commit chord is ⌘ instead of Ctrl. */
		const IS_MAC = (() => {
			try {
				return /mac|iphone|ipad/i.test(String(navigator.platform || navigator.userAgent))
			} catch {
				return false
			}
		})()
		/** The visible chord label. */
		const MOD_LABEL = IS_MAC ? '⌘' : 'Ctrl'

		/* ------------------------------------------------------------------ */
		/* Chat aside panel preference                                        */
		/* ------------------------------------------------------------------ */

		/**
		 * Whether the Git panel is the open panel of the Chat View's aside.
		 *
		 * The Git panel and the host's Session panel share one aside layer and
		 * are mutually exclusive: opening either closes the other. The Git panel
		 * starts closed, so a fresh page shows the Session panel, and its own
		 * preference remembers the reader's last choice.
		 */
		const ASIDE_PREF_KEY = 'dsh-git-panel:aside'
		/** Mounted panels waiting for the preference to change. */
		const asideListeners = new Set()
		/**
		 * The host's Session panel face, provided by the local host patch beside
		 * the list-shaped aside. Absent on a host without it, where the panel and
		 * its switch are not registered.
		 */
		let sessionPanelFace

		/** @returns {boolean} whether the Git panel is on. */
		function asideEnabled() {
			try {
				return window.localStorage?.getItem(ASIDE_PREF_KEY) === 'on'
			} catch {
				// A storage that refuses reads (private mode) keeps the panel closed.
				return false
			}
		}

		/**
		 * Turn the Git panel on or off and tell every mounted panel.
		 * @param {boolean} on - the new preference.
		 */
		function setAsideEnabled(on) {
			try {
				window.localStorage?.setItem(ASIDE_PREF_KEY, on === true ? 'on' : 'off')
			} catch {
				// The live panel still flips; only the next reload forgets it.
			}
			for (const listener of asideListeners) listener()
		}

		/**
		 * Re-render when the preference changes.
		 *
		 * `useSyncExternalStore` is the shorter spelling, but the panel's own
		 * tests render through a stub React without that hook; `useState` plus a
		 * subscription keeps that harness working.
		 * @returns {boolean} whether the Git panel is on.
		 */
		function useAsideEnabled() {
			const [enabled, setEnabled] = useState(asideEnabled)
			useEffect(() => {
				const listener = () => setEnabled(asideEnabled())
				asideListeners.add(listener)
				return () => {
					asideListeners.delete(listener)
				}
			}, [])
			return enabled
		}

		/**
		 * Whether the host's Session panel is showing for one Session.
		 *
		 * The host states its visibility as the docking preference and one
		 * overlay; with room in the gutter the panel docks while pinned, without
		 * it the panel shows only as the Session's overlay. Reading that state
		 * from the host's face keeps the plugin out of the host's DOM.
		 * @param {string} sessionId - Session the aside belongs to.
		 * @returns {boolean} whether the Session panel shows.
		 */
		function sessionPanelShown(sessionId) {
			if (sessionPanelFace === undefined) return false
			const visibility = sessionPanelFace.visibility.getSnapshot()
			const dockable = sessionPanelFace.dockable.getSnapshot().get(sessionId)
			return dockable === true ? visibility.pinned === true : visibility.overlay === sessionId
		}

		/**
		 * Subscribe to the Session panel's visibility for one Session.
		 * @param {string} sessionId - Session the aside belongs to.
		 * @returns {boolean} whether the Session panel shows.
		 */
		function useSessionPanelShown(sessionId) {
			const [shown, setShown] = useState(() => sessionPanelShown(sessionId))
			useEffect(() => {
				if (sessionPanelFace === undefined) return undefined
				const sync = () => setShown(sessionPanelShown(sessionId))
				sync()
				const stopVisibility = sessionPanelFace.visibility.subscribe(sync)
				const stopDockable = sessionPanelFace.dockable.subscribe(sync)
				return () => {
					stopVisibility()
					stopDockable()
				}
			}, [sessionId])
			return shown
		}

		/** Open the Git panel, closing the Session panel first so the two never show together. */
		function openAside() {
			sessionPanelFace?.hide()
			setAsideEnabled(true)
		}

		/* ------------------------------------------------------------------ */
		/* Copy                                                               */
		/* ------------------------------------------------------------------ */

		const zh = {
			'panel.title': 'Git',
			'panel.toggle': '显示 Git 面板',
			'diff.type.label': '改动预览',
			'diff.title': '改动',
			'diff.title.path': '{path} · 改动',
			'diff.title.commit': '{hash} - {subject}',
			'diff.commitLabel': '提交改动',
			'diff.mode.staged': '已暂存',
			'diff.mode.worktree': '未暂存',
			'diff.mode.untracked': '新文件',
			'diff.mode.commit': '提交',
			'diff.openFile': '打开文件',
			'diff.refresh': '刷新',
			'diff.empty': '这个范围没有可显示的改动',
			'diff.binary': '二进制文件，无法预览',
			'diff.crash': '这个改动页渲染失败：{message}',
			'diff.lines': '{count} 行',
			'diff.all': '全部改动',
			'diff.files': '{count} 个文件',
			'diff.commit': '提交 {hash}',
			'diff.collapseFile': '收起这个文件的改动',
			'diff.expandFile': '展开这个文件的改动',
			'error.title': '操作没有完成',
			'error.dismiss': '知道了',
			'error.unauthorized': '浏览器登录状态已失效（HTTP 401），请重新打开 dsh web 打印的地址再试',
			'error.forbidden': '当前连接没有执行 Git 写操作的权限（HTTP 403），请用本机 dsh web 打印的地址打开面板；共享或远程连接可能受限',
			'error.permissionDenied': '运行 dsh 的用户没有修改这个仓库的系统权限（涉及 {path}）',
			'error.permissionDeniedNoPath': '运行 dsh 的用户没有修改这个仓库的系统权限',
			'empty.noSession': '这个面板需要一个打开的会话',
			'empty.noRepo': '当前会话的工作目录不在 Git 仓库里',
			'empty.cleanTitle': '工作区干净',
			'empty.cleanHint': '没有待提交的改动',
			'empty.loading': '正在读取仓库…',
			'branch.detached': '游离 HEAD',
			'branch.ahead': '领先 {count}',
			'branch.behind': '落后 {count}',
			'branch.switch': '切换分支',
			'branch.current': '当前分支',
			'branch.local': '本地分支',
			'branch.inWorktree': '已检出于 {name}',
			'branch.openWorktree': '点击切换到该工作树：{name}',
			'branch.inUseError': '该分支已在另一个工作树检出：{path}',
			'worktree.label': '工作树',
			'worktree.current': '当前会话',
			'worktree.primary': '主工作树',
			'worktree.locked': '已锁定',
			'worktree.prunable': '可清理',
			'worktree.missing': '目录不存在',
			'worktree.bare': '裸仓库',
			'worktree.select': '切换工作树：{name}',
			'worktree.viewing': '正在查看 {name}',
			'worktree.sessionAt': '会话仍在 {name}',
			'worktree.return': '回到会话',
			'worktree.returnTitle': '回到会话所在的工作树',
			'worktree.menuHint': '点一行只切换面板视图',
			'worktree.missingTitle': '此工作树已不存在',
			'worktree.missingHint': '{path} 无法访问',
			'worktree.retry': '重试',
			'worktree.empty': '没有读到工作树',
			'worktree.loading': '正在读取工作树…',
			'status.refresh': '刷新',
			'status.fetch': '抓取',
			'status.pull': '拉取',
			'status.push': '推送',
			'status.sync': '同步',
			'status.busy': '执行中…',
			'status.fetching': '正在抓取…',
			'status.pulling': '正在拉取…',
			'status.pushing': '正在推送…',
			'status.syncing': '正在同步…',
			'status.switching': '正在切换到 {name}…',
			'changes.title': '改动',
			'changes.staged': '暂存的改动',
			'changes.worktree': '改动',
			'changes.untracked': '未跟踪',
			'changes.conflicts': '合并改动',
			'changes.stageAll': '全部暂存',
			'changes.stageAllMerge': '全部暂存（标记已解决）',
			'changes.unstageAll': '全部取消暂存',
			'changes.discardAll': '全部丢弃',
			'changes.previewAll': '预览全部改动',
			'changes.collapse': '折叠',
			'changes.expand': '展开',
			'row.stage': '暂存这个文件',
			'row.unstage': '取消暂存',
			'row.discard': '丢弃改动',
			'row.openDiff': '在新标签里查看改动',
			'row.openImage': '在侧边栏预览图片',
			'row.openFile': '在新标签里打开文件',
			'row.delete': '删除这个未跟踪文件',
			'menu.changes': '查看改动',
			'menu.image': '预览图片',
			'menu.file': '打开文件',
			'menu.compare': '与工作区比较',
			'menu.stage': '暂存改动',
			'menu.unstage': '取消暂存',
			'menu.discard': '丢弃改动…',
			'menu.copyPath': '复制路径',
			'menu.quote': '引用到对话',
			'menu.copiedPath': '已复制路径',
			'menu.failed.stage': '暂存这个文件没有成功',
			'menu.failed.unstage': '取消暂存没有成功',
			'menu.failed.discard': '丢弃改动没有成功',
			'menu.failed.copy': '复制路径没有成功',
			'change.M': '已修改',
			'change.A': '新增文件（已暂存）',
			'change.U': '新增文件（未跟踪）',
			'change.D': '已删除',
			'change.R': '重命名',
			'change.C': '复制',
			'change.T': '类型变更',
			'change.conflict': '冲突（双方都改过）',
			'confirm.discardOne': '丢弃这个文件的改动？',
			'confirm.discardOneBody': '文件会恢复到上一次提交时的状态。此操作无法撤销。',
			'confirm.discardNewBody': '这个文件尚未提交，丢弃后会被删除。此操作无法撤销。',
			'confirm.discardAll': '丢弃全部改动？',
			'confirm.discardAllBody': '将丢弃 {count} 个文件的改动：已跟踪的文件恢复到上一次提交时的状态，未跟踪或尚未提交的文件会被删除。此操作无法撤销。',
			'confirm.discardAllTrackedBody': '{count} 个文件将恢复到上一次提交时的状态。此操作无法撤销。',
			'confirm.discardAllTrackedOneBody': '{count} 个文件将恢复到上一次提交时的状态。此操作无法撤销。',
			'confirm.discardAllNewBody': '{count} 个未跟踪或尚未提交的文件会被删除。此操作无法撤销。',
			'confirm.discardAllNewOneBody': '{count} 个未跟踪或尚未提交的文件会被删除。此操作无法撤销。',
			'confirm.discard': '丢弃',
			'confirm.cancel': '取消',
			'discard.done': '已丢弃 {count} 个文件的改动',
			'discard.doneOne': '已丢弃 {count} 个文件的改动',
			'commit.placeholder': '提交信息（{mod}+↵ 提交）',
			'commit.draft': '按当前改动生成提交信息草稿',
			'commit.draft.one': '更新 {name}',
			'commit.draft.many': '更新 {name} 等 {count} 个文件',
			'commit.button': '提交',
			'commit.sync': '提交并推送到远端',
			'commit.continue': '继续',
			'commit.conflictsLeft': '还有 {count} 个冲突没解决',
			'conflict.badge': '冲突 · 双方都修改',
			'conflict.quote': '引用到对话',
			'conflict.quoteHeader': 'Git 冲突：{path}（当前分支 {branch}）\n下面是一处冲突，请给出合并后的完整内容，并说明保留哪一边更合理。',
			'conflict.quoted': '已把冲突引用到对话输入框',
			'conflict.copied': '输入框不可用，冲突片段已复制到剪贴板',
			'commit.staged': '提交（已暂存）',
			'commit.all': '提交全部改动',
			'commit.amend': '修订上一次提交',
			'commit.noVerify': '跳过校验钩子提交',
			'commit.push': '提交后推送',
			'commit.hint': '没有暂存的改动，将提交全部改动',
			'commit.clean': '工作区没有改动',
			'commit.subjectTooLong': '标题 {count} 字符，建议不超过 50',
			'commit.empty': '提交信息不能为空',
			'commit.done': '已提交 {hash}',
			'commit.donePushed': '已提交并推送 {hash}',
			'graph.title': '分支图',
			'graph.resize': '拖动调整分支图高度',
			'graph.all': '全部引用',
			'graph.head': '当前分支',
			'graph.empty': '还没有提交',
			'graph.loading': '正在读取提交历史…',
			'graph.loadMore': '加载更多提交',
			'graph.loadingMore': '正在加载更早的提交…',
			'graph.end': '已显示全部 {count} 条提交',
			'graph.loadFailed': '提交历史没有加载出来：{message}',
			'graph.retry': '重试',
			'graph.tag': '标签',
			'graph.remote': '远端',
			'graph.copy': '复制完整 hash',
			'graph.copied': '已复制',
			'graph.noSubject': '（无提交说明）',
			'graph.changedFile': '{count} 个文件已更改',
			'graph.changedFiles': '{count} 个文件已更改',
			'graph.tip.loading': '正在读取改动统计…',
			'graph.tip.error': '无法读取改动统计',
			'graph.tip.noFiles': '没有文件改动',
			'graph.tip.copyFailed': '复制失败',
			'time.justNow': '刚刚',
			'time.minuteAgo': '{count} 分钟前',
			'time.minutesAgo': '{count} 分钟前',
			'time.hourAgo': '{count} 小时前',
			'time.hoursAgo': '{count} 小时前',
			'time.dayAgo': '{count} 天前',
			'time.daysAgo': '{count} 天前',
			'time.monthAgo': '{count} 个月前',
			'time.monthsAgo': '{count} 个月前',
			'time.yearAgo': '{count} 年前',
			'time.yearsAgo': '{count} 年前',
		}

		const en = {
			'panel.title': 'Git',
			'panel.toggle': 'Show Git panel',
			'diff.type.label': 'Change preview',
			'diff.title': 'Changes',
			'diff.title.path': '{path} · changes',
			'diff.title.commit': '{hash} - {subject}',
			'diff.commitLabel': 'Commit changes',
			'diff.mode.staged': 'staged',
			'diff.mode.worktree': 'unstaged',
			'diff.mode.untracked': 'new file',
			'diff.mode.commit': 'commit',
			'diff.openFile': 'Open file',
			'diff.refresh': 'Refresh',
			'diff.empty': 'Nothing to show in this range',
			'diff.binary': 'Binary file, no preview',
			'diff.crash': 'This diff failed to render: {message}',
			'diff.lines': '{count} lines',
			'diff.all': 'All changes',
			'diff.files': '{count} files',
			'diff.commit': 'Commit {hash}',
			'diff.collapseFile': 'Collapse this file’s changes',
			'diff.expandFile': 'Expand this file’s changes',
			'error.title': 'The action did not finish',
			'error.dismiss': 'Dismiss',
			'error.unauthorized': 'Your browser sign-in has expired (HTTP 401). Reopen the URL printed by dsh web and try again.',
			'error.forbidden': 'This connection cannot run Git write actions (HTTP 403). Open the panel from the URL printed by dsh web on this machine; shared or remote connections may be restricted.',
			'error.permissionDenied': 'The user running dsh cannot modify this repository (path: {path})',
			'error.permissionDeniedNoPath': 'The user running dsh cannot modify this repository',
			'empty.noSession': 'This panel needs an open session',
			'empty.noRepo': 'The session working directory is not a Git work tree',
			'empty.cleanTitle': 'The work tree is clean',
			'empty.cleanHint': 'Nothing to commit',
			'empty.loading': 'Reading the repository…',
			'branch.detached': 'detached HEAD',
			'branch.ahead': '{count} ahead',
			'branch.behind': '{count} behind',
			'branch.switch': 'Switch branch',
			'branch.current': 'Current branch',
			'branch.local': 'Local branches',
			'branch.inWorktree': 'checked out at {name}',
			'branch.openWorktree': 'Click to switch to that worktree: {name}',
			'branch.inUseError': 'That branch is already checked out in another worktree: {path}',
			'worktree.label': 'Worktrees',
			'worktree.current': 'Session',
			'worktree.primary': 'Main',
			'worktree.locked': 'Locked',
			'worktree.prunable': 'Prunable',
			'worktree.missing': 'Missing',
			'worktree.bare': 'Bare',
			'worktree.select': 'Switch worktree: {name}',
			'worktree.viewing': 'Viewing {name}',
			'worktree.sessionAt': 'session is at {name}',
			'worktree.return': 'Back to session',
			'worktree.returnTitle': 'Back to the session worktree',
			'worktree.menuHint': 'A row only changes the view',
			'worktree.missingTitle': 'This worktree no longer exists',
			'worktree.missingHint': '{path} is unavailable',
			'worktree.retry': 'Retry',
			'worktree.empty': 'No worktrees found',
			'worktree.loading': 'Reading worktrees…',
			'status.refresh': 'Refresh',
			'status.fetch': 'Fetch',
			'status.pull': 'Pull',
			'status.push': 'Push',
			'status.sync': 'Sync',
			'status.busy': 'Working…',
			'status.fetching': 'Fetching…',
			'status.pulling': 'Pulling…',
			'status.pushing': 'Pushing…',
			'status.syncing': 'Syncing…',
			'status.switching': 'Switching to {name}…',
			'changes.title': 'Changes',
			'changes.staged': 'Staged Changes',
			'changes.worktree': 'Changes',
			'changes.untracked': 'Untracked',
			'changes.conflicts': 'Merge changes',
			'changes.stageAll': 'Stage all',
			'changes.stageAllMerge': 'Stage all (mark resolved)',
			'changes.unstageAll': 'Unstage all',
			'changes.discardAll': 'Discard all',
			'changes.previewAll': 'Preview all changes',
			'changes.collapse': 'Collapse',
			'changes.expand': 'Expand',
			'row.stage': 'Stage this file',
			'row.unstage': 'Unstage',
			'row.discard': 'Discard changes',
			'row.openDiff': 'Open the diff in a new tab',
			'row.openImage': 'Preview the image in the sidebar',
			'row.openFile': 'Open the file in a new tab',
			'row.delete': 'Delete this untracked file',
			'menu.changes': 'Open Changes',
			'menu.image': 'Preview Image',
			'menu.file': 'Open File',
			'menu.compare': 'Open Changes with Working File',
			'menu.stage': 'Stage Changes',
			'menu.unstage': 'Unstage Changes',
			'menu.discard': 'Discard Changes…',
			'menu.copyPath': 'Copy Path',
			'menu.quote': 'Quote in Chat',
			'menu.copiedPath': 'Path copied',
			'menu.failed.stage': 'Could not stage the file',
			'menu.failed.unstage': 'Could not unstage the file',
			'menu.failed.discard': 'Could not discard the changes',
			'menu.failed.copy': 'Could not copy the path',
			'change.M': 'Modified',
			'change.A': 'Added file (staged)',
			'change.U': 'New file (untracked)',
			'change.D': 'Deleted',
			'change.R': 'Renamed',
			'change.C': 'Copied',
			'change.T': 'Type changed',
			'change.conflict': 'Conflict',
			'confirm.discardOne': 'Discard the changes in this file?',
			'confirm.discardOneBody': 'The file will be restored to its last committed state. This cannot be undone.',
			'confirm.discardNewBody': 'This file has not been committed yet. Discarding it will remove it from the working tree. This cannot be undone.',
			'confirm.discardAll': 'Discard all changes?',
			'confirm.discardAllBody': 'This will discard changes in {count} files: tracked files return to their last committed state, and untracked or never-committed files are deleted. This cannot be undone.',
			'confirm.discardAllTrackedBody': '{count} files will be restored to their last committed state. This cannot be undone.',
			'confirm.discardAllTrackedOneBody': '{count} file will be restored to its last committed state. This cannot be undone.',
			'confirm.discardAllNewBody': '{count} untracked or never-committed files will be deleted. This cannot be undone.',
			'confirm.discardAllNewOneBody': 'This file has not been committed yet, so discarding it will delete it. This cannot be undone.',
			'confirm.discard': 'Discard',
			'confirm.cancel': 'Cancel',
			'discard.done': 'Discarded changes in {count} files',
			'discard.doneOne': 'Discarded changes in {count} file',
			'commit.placeholder': 'Message ({mod}+↵ to commit)',
			'commit.draft': 'Draft a commit message from the changes',
			'commit.draft.one': 'Update {name}',
			'commit.draft.many': 'Update {name} and {count} more files',
			'commit.button': 'Commit',
			'commit.sync': 'Commit and push to the remote',
			'commit.continue': 'Continue',
			'commit.conflictsLeft': '{count} conflicts left to resolve',
			'conflict.badge': 'Conflict · both modified',
			'conflict.quote': 'Quote in chat',
			'conflict.quoteHeader': 'Git conflict in {path} (branch {branch}).\nBelow is one conflicted hunk; return the fully merged content and say which side to keep.',
			'conflict.quoted': 'Quoted into the chat input',
			'conflict.copied': 'Chat input unavailable — the hunk is on your clipboard',
			'commit.staged': 'Commit staged',
			'commit.all': 'Commit all changes',
			'commit.amend': 'Amend the last commit',
			'commit.noVerify': 'Commit without hooks',
			'commit.push': 'Commit, then push',
			'commit.hint': 'Nothing staged — this commits every change',
			'commit.clean': 'No changes in the working tree',
			'commit.subjectTooLong': 'Subject is {count} characters, 50 is the usual limit',
			'commit.empty': 'A commit message is required',
			'commit.done': 'Committed {hash}',
			'commit.donePushed': 'Committed and pushed {hash}',
			'graph.title': 'Graph',
			'graph.resize': 'Drag to resize the graph',
			'graph.all': 'All refs',
			'graph.head': 'Current branch',
			'graph.empty': 'No commits yet',
			'graph.loading': 'Reading history…',
			'graph.loadMore': 'Load more commits',
			'graph.loadingMore': 'Loading older commits…',
			'graph.end': 'All {count} commits shown',
			'graph.loadFailed': 'Could not read history: {message}',
			'graph.retry': 'Retry',
			'graph.tag': 'tag',
			'graph.remote': 'remote',
			'graph.copy': 'Copy full hash',
			'graph.copied': 'Copied',
			'graph.noSubject': '(no commit message)',
			'graph.changedFile': '{count} file changed',
			'graph.changedFiles': '{count} files changed',
			'graph.tip.loading': 'Loading change stats…',
			'graph.tip.error': 'Change stats unavailable',
			'graph.tip.noFiles': 'No file changes',
			'graph.tip.copyFailed': 'Copy failed',
			'time.justNow': 'just now',
			'time.minuteAgo': '{count} minute ago',
			'time.minutesAgo': '{count} minutes ago',
			'time.hourAgo': '{count} hour ago',
			'time.hoursAgo': '{count} hours ago',
			'time.dayAgo': '{count} day ago',
			'time.daysAgo': '{count} days ago',
			'time.monthAgo': '{count} month ago',
			'time.monthsAgo': '{count} months ago',
			'time.yearAgo': '{count} year ago',
			'time.yearsAgo': '{count} years ago',
		}

		/* ------------------------------------------------------------------ */
		/* Styles                                                             */
		/* ------------------------------------------------------------------ */

		const CSS = `
/* ---------------------------------------------------------------------------
   A Git pane in the Apple surface language, laid out like the Source Control
   Graph: one header row per pane, a compact list, lane artwork on the left.

   Colour comes from the host app's semantic tokens, so the panel follows the
   app's light and dark themes; the value after each comma is the dark-theme
   fallback used when the panel renders outside the app shell.
   --------------------------------------------------------------------------- */
.gp-root{
  --gp-font:var(--dsw-font-family,-apple-system,BlinkMacSystemFont,"SF Pro Text","Helvetica Neue","PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif);
  --gp-serif:var(--dsh-claude-font-serif,"Iowan Old Style","Palatino Linotype",Palatino,"Songti SC",Georgia,serif);
  --gp-mono:var(--ds-font-family-code,ui-monospace,"SF Mono",SFMono-Regular,Menlo,monospace);

  --gp-bg:var(--dsw-alias-bg-base,#151517);
  --gp-surface:var(--dsw-alias-bg-layer-1,#1b1b1d);
  --gp-surface-2:var(--dsw-alias-bg-layer-2,#202023);
  --gp-surface-3:var(--dsw-alias-bg-layer-3,#26262a);
  --gp-label:var(--dsw-alias-label-primary,#f5f5f7);
  --gp-label-2:var(--dsw-alias-label-secondary,#c7c7cc);
  --gp-label-3:var(--dsw-alias-label-tertiary,#8e8e93);
  --gp-label-4:var(--dsw-alias-label-caption,#5f5f66);
  --gp-separator:var(--dsw-alias-border-l2,rgba(255,255,255,.12));
  --gp-hairline:var(--dsw-alias-border-l1,rgba(255,255,255,.07));
  --gp-hover:var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.07));
  --gp-press:var(--dsw-alias-interactive-bg-active,rgba(255,255,255,.12));

  --gp-green:var(--dsw-alias-state-success-primary,#30d158);
  --gp-red:var(--dsw-alias-state-error-primary,#ff453a);
  --gp-orange:#b26a00;
  --gp-purple:#8b3fd1;
  --gp-blue:#1f6feb;
  /* Source Control letter colours: VS Code's decoration palette, dark first
     and swapped for the light theme right below, because the host marks the
     dark theme on <body> while the light one is the unmarked default. */
  --gp-scm-modified:#e2c08d;
  --gp-scm-added:#81b88b;
  --gp-scm-untracked:#73c991;
  --gp-scm-deleted:#c74e39;
  --gp-scm-conflict:#e4676b;
  --gp-diff-add-ink:var(--dsw-alias-file-diff-added-marker,var(--gp-green));
  --gp-diff-del-ink:var(--dsw-alias-file-diff-deleted-marker,var(--gp-red));
  /* Claude's diff vocabulary: a quiet line wash with the colour concentrated
     on the characters that actually moved, rather than a tinted code block. */
  --gp-diff-add-line:color-mix(in srgb,var(--gp-diff-add-ink) 7%,transparent);
  --gp-diff-add-word:color-mix(in srgb,var(--gp-diff-add-ink) 20%,transparent);
  --gp-diff-del-line:color-mix(in srgb,var(--gp-diff-del-ink) 7%,transparent);
  --gp-diff-del-word:color-mix(in srgb,var(--gp-diff-del-ink) 20%,transparent);

  /* The host's own code palette, so a diff reads like every other code block
     on the page; the fallbacks are the host Shiki defaults. */
  --gp-tok-comment:var(--shiki-token-comment,#868e96);
  --gp-tok-string:var(--shiki-token-string,#2f9e44);
  --gp-tok-keyword:var(--shiki-token-keyword,#d6336c);
  --gp-tok-number:var(--shiki-token-constant,#1c7ed6);
  --gp-tok-func:var(--shiki-token-function,#6741d9);
  --gp-tok-type:var(--shiki-token-string-expression,#2b8a3e);
  --gp-tok-key:var(--shiki-token-parameter,#e8590c);
  --gp-tok-tag:var(--shiki-token-keyword,#d6336c);
  --gp-tok-attr:var(--shiki-token-parameter,#e8590c);
  --gp-tok-heading:var(--shiki-token-keyword,#d6336c);
  --gp-tok-code:var(--shiki-token-string,#2f9e44);

  --gp-file-code:#a87c1f;
  --gp-file-data:#7a5cc4;
  --gp-file-style:#1c7fa8;
  --gp-file-doc:#3f74a8;
  --gp-file-image:#9a55b8;
  --gp-file-media:#b8457d;
  --gp-file-font:#8a7420;
  --gp-file-archive:#6b7079;
  --gp-file-lock:#6b6c73;
  --gp-file-shell:#2f7d4a;

  --gp-accent:var(--dsw-alias-brand-primary,var(--dsw-alias-state-business-primary,#d97757));
  --gp-accent-hover:var(--dsw-alias-button-primary-hover,var(--gp-accent));
  --gp-accent-ink:var(--dsw-alias-brand-text,#ffffff);
  --gp-accent-soft:color-mix(in srgb,var(--gp-accent) 11%,transparent);
  --gp-ring:0 0 0 2px var(--dsw-focus-ring-color,color-mix(in srgb,var(--gp-accent) 38%,transparent));
  /* Graph lane colours and ref badges: VS Code's Source Control Graph palette.
     Light-theme strokes are the darker Okabe-Ito variants; ref badges are solid
     pastel chips with ink, the way Cursor paints branch labels. */
  --gp-lane-1:#b26a00;
  --gp-lane-2:#b10c63;
  --gp-lane-3:#00827a;
  --gp-lane-4:#7a3e00;
  --gp-lane-5:#7a3fd1;
  --gp-lane-6:#2d6fd6;
  --gp-lane-7:#00734f;
  --gp-lane-8:#b34400;
  --gp-ref-branch:var(--dsw-alias-brand-primary,#d97757);
  --gp-ref-remote:var(--dsw-alias-link,#652d90);
  --gp-ref-tag:var(--dsw-alias-state-warn-primary,#b26a00);
  --gp-ref-head:var(--dsw-alias-brand-primary,#d97757);
  --gp-ref-default:#c4c4c4;
  --gp-ref-ink:#ffffff;
  --gp-ref-default-ink:#333333;

  --gp-radius-s:6px;
  --gp-radius-m:9px;
  --gp-radius-l:var(--dsw-radius-lg,12px);
  --gp-ease:cubic-bezier(.32,.72,0,1);

  display:flex;flex-direction:column;height:100%;min-height:0;position:relative;
  container-type:inline-size;
  font-family:var(--gp-font);font-size:13px;line-height:1.45;letter-spacing:0;
  color:var(--gp-label);background:transparent;
  -webkit-font-smoothing:antialiased;text-rendering:optimizeLegibility;
}
body[data-ds-dark-theme] .gp-root{
  --gp-orange:#ffb340;
  --gp-purple:#c08cff;
  --gp-blue:#66a9ff;
  --gp-file-code:#e0c07a;
  --gp-file-data:#b9a3e3;
  --gp-file-style:#6fc7e8;
  --gp-file-doc:#7fa6cf;
  --gp-file-image:#c08ed6;
  --gp-file-media:#e08ab0;
  --gp-file-font:#d8c98a;
  --gp-file-archive:#9aa3ad;
  --gp-file-lock:#a9a9b3;
  --gp-file-shell:#8fd39a;
  --gp-lane-1:#ffb000;
  --gp-lane-2:#dc267f;
  --gp-lane-3:#40b0a6;
  --gp-lane-4:#994f00;
  --gp-lane-5:#b66dff;
  --gp-lane-6:#648fff;
  --gp-lane-7:#009e73;
  --gp-lane-8:#d55e00;
  --gp-ref-default:#4d4d4d;
  --gp-ref-ink:#0d1319;
  --gp-ref-default-ink:#f5f5f7;

  --gp-diff-add-line:color-mix(in srgb,var(--gp-diff-add-ink) 9%,transparent);
  --gp-diff-add-word:color-mix(in srgb,var(--gp-diff-add-ink) 24%,transparent);
  --gp-diff-del-line:color-mix(in srgb,var(--gp-diff-del-ink) 9%,transparent);
  --gp-diff-del-word:color-mix(in srgb,var(--gp-diff-del-ink) 24%,transparent);

  --gp-tok-comment:var(--shiki-token-comment,#adb5bd);
  --gp-tok-string:var(--shiki-token-string,#69db7c);
  --gp-tok-keyword:var(--shiki-token-keyword,#faa2c1);
  --gp-tok-number:var(--shiki-token-constant,#4dabf7);
  --gp-tok-func:var(--shiki-token-function,#b197fc);
  --gp-tok-type:var(--shiki-token-string-expression,#8ce99a);
  --gp-tok-key:var(--shiki-token-parameter,#ffa94d);
  --gp-tok-tag:var(--shiki-token-keyword,#faa2c1);
  --gp-tok-attr:var(--shiki-token-parameter,#ffa94d);
  --gp-tok-heading:var(--shiki-token-keyword,#faa2c1);
  --gp-tok-code:var(--shiki-token-string,#69db7c);
}
body:not([data-ds-dark-theme]) .gp-root{
  --gp-scm-modified:#895503;
  --gp-scm-added:#587c0c;
  --gp-scm-untracked:#007100;
  --gp-scm-deleted:#ad0707;
  --gp-scm-conflict:#ad0707;
}
.gp-root ::-webkit-scrollbar{width:9px;height:9px}
.gp-root ::-webkit-scrollbar-track{background:transparent}
.gp-root ::-webkit-scrollbar-thumb{background:var(--dsw-alias-scrollbar-bg-l2,#3b3b40);border-radius:999px;border:2px solid transparent;background-clip:content-box}
.gp-root ::-webkit-scrollbar-thumb:hover{background:var(--dsw-alias-scrollbar-hover-l2,#4a4a50);background-clip:content-box}

.gp-changes,.gp-graph-list,.gp-diff-body{overflow:auto;overscroll-behavior:contain;scrollbar-gutter:stable;scrollbar-width:thin;scrollbar-color:var(--dsw-alias-scrollbar-bg-l2,#3b3b40) transparent}

/* --- changes -------------------------------------------------------------- */
.gp-changes{flex:1;min-height:90px;padding:2px 0 8px;display:flex;flex-direction:column}
.gp-section{flex:none}
.gp-section-empty{flex:1;display:flex;flex-direction:column;min-height:0}
/* Clean work tree: the state follows the section head, without a blank band. */
.gp-empty{flex:1;display:flex;flex-direction:column;align-items:center;justify-content:flex-start;gap:8px;padding:0 16px 12px;text-align:center;animation:gp-fade .16s var(--gp-ease)}
.gp-empty-icon{display:inline-flex;align-items:center;justify-content:center;width:32px;height:32px;color:var(--gp-label-3)}
.gp-empty-icon svg{width:28px;height:28px;stroke-width:1.5}
.gp-empty-title{font-size:13px;font-weight:500;letter-spacing:0;color:var(--gp-label-2)}
.gp-empty-hint{font-size:12px;line-height:1.5;color:var(--gp-label-3)}
.gp-section-head{display:flex;align-items:center;gap:2px;padding:0 6px;height:30px}
/* Group titles stay at the top of the change list while its rows scroll
   underneath, on the panel's own opaque surface. */
.gp-changes .gp-section-head{position:sticky;top:0;z-index:3;background:var(--gp-surface)}
.gp-section + .gp-section > .gp-section-head{border-top:.5px solid var(--gp-hairline)}
.gp-section-head-graph{height:34px;padding:0 6px 0 4px;border-top:0;border-bottom:.5px solid var(--gp-hairline);gap:2px}
.gp-section-toggle{display:flex;align-items:center;gap:6px;min-width:0;height:24px;padding:0 6px;border-radius:var(--gp-radius-s);cursor:pointer;user-select:none;color:inherit;background:transparent;transition:background .12s var(--gp-ease)}
.gp-section-toggle:hover{background:var(--gp-hover)}
.gp-section-toggle:focus-visible{outline:none;box-shadow:var(--gp-ring)}
.gp-section-title{font-size:12px;font-weight:500;letter-spacing:0;color:var(--gp-label-2);white-space:nowrap}
.gp-section-count{min-width:16px;height:16px;padding:0 5px;border-radius:999px;background:var(--gp-hover);color:var(--gp-label-3);font-size:11px;font-weight:500;line-height:16px;text-align:center;font-variant-numeric:tabular-nums}
.gp-chevron{width:13px;height:13px;flex:none;color:var(--gp-label-3);transition:transform .2s var(--gp-ease)}
.gp-chevron.open{transform:rotate(90deg)}
.gp-section-actions{position:relative;margin-left:auto;display:flex;align-items:center;gap:3px;flex:none}
/* The branch popover belongs to the header's action cluster, not to the chip:
   anchored to the chip it would hang off the panel's left edge. */
.gp-section-actions .gp-menu-wrap{position:static}
/* A narrow pane gives the branch chip the room fetch would otherwise take;
   sync already covers fetch + pull + push. */
@container (max-width: 300px){
  .gp-section-head-graph .gp-btn-fetch{display:none}
}

/* The progress line sits under the graph header, where the verb that is running
   lives; the elapsed clock is a leaf component, so it ticks without repainting
   the 60-row graph above it. */
.gp-progress{flex:none;display:flex;align-items:center;gap:6px;height:22px;padding:0 10px 0 8px;font-size:10.5px;color:var(--gp-accent);background:var(--gp-accent-soft);border-bottom:.5px solid var(--gp-hairline);animation:gp-fade .12s var(--gp-ease)}
.gp-progress-text{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.gp-progress-time{margin-left:auto;flex:none;font-family:var(--gp-mono);font-size:10px;font-variant-numeric:tabular-nums;color:var(--gp-label-3)}

.gp-row{display:flex;align-items:center;gap:6px;height:30px;margin:0 4px;padding:0 6px 0 8px;border-radius:7px;cursor:pointer;position:relative;transition:background .12s var(--gp-ease)}
.gp-row:hover{background:var(--gp-hover)}
.gp-row:active{background:var(--gp-press)}
.gp-row:focus-visible{outline:none;box-shadow:var(--gp-ring)}
.gp-row .gp-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px;letter-spacing:0}
.gp-row .gp-name .gp-dir{color:var(--gp-label-3)}
.gp-row-conflict .gp-name{color:var(--gp-red)}
/* A deleted path reads struck through, as in the Source Control view. */
.gp-row-deleted .gp-name{text-decoration:line-through;text-decoration-thickness:1px;text-decoration-color:color-mix(in srgb,var(--gp-label-3) 78%,transparent)}
.gp-counts{display:flex;gap:5px;flex:none;font-size:10.5px;font-variant-numeric:tabular-nums;color:var(--gp-label-3);font-family:var(--gp-mono)}
.gp-add{color:var(--gp-green)}
.gp-del{color:var(--gp-red)}
.gp-row-actions{display:none;align-items:center;gap:1px;flex:none}
.gp-row:hover .gp-row-actions{display:flex}
.gp-row:hover .gp-counts{display:none}
.gp-row:hover .gp-change{display:none}

/* --- change badges -------------------------------------------------------- */
/* One coloured letter, right-aligned, no pill: the Source Control vocabulary.
   Hover swaps it for the row actions, so it never competes with them. */
.gp-change{flex:none;display:inline-flex;align-items:center;justify-content:center;width:12px;height:16px;font:600 10.5px/1 var(--gp-font);font-variant-numeric:tabular-nums;user-select:none;color:var(--gp-label-3)}
.gp-change.M,.gp-change.T{color:var(--gp-scm-modified)}
.gp-change.A,.gp-change.C{color:var(--gp-scm-added)}
.gp-change.U,.gp-change.R{color:var(--gp-scm-untracked)}
.gp-change.D{color:var(--gp-scm-deleted)}
.gp-change.CONFLICT{color:var(--gp-scm-conflict);font-weight:700}

/* --- file type icons ------------------------------------------------------ */
.gp-ftype{flex:none;display:inline-flex;align-items:center;justify-content:center;width:15px;color:var(--gp-label-4)}
.gp-ftype svg{width:15px;height:15px;flex:none;display:block}

/* --- buttons -------------------------------------------------------------- */
.gp-btn{display:inline-flex;align-items:center;justify-content:center;gap:4px;height:24px;min-width:24px;padding:0 5px;border-radius:5px;border:none;background:transparent;color:var(--gp-label-3);font:inherit;font-size:11px;cursor:pointer;transition:background .12s var(--gp-ease),color .12s var(--gp-ease)}
.gp-btn:hover:not(:disabled){background:var(--gp-hover);color:var(--gp-label)}
.gp-btn:active:not(:disabled){background:var(--gp-press)}
.gp-btn:focus-visible{outline:none;box-shadow:var(--gp-ring)}
.gp-btn:disabled{opacity:.36;cursor:default}
.gp-btn svg{width:15px;height:15px;flex:none}
.gp-btn.active{background:var(--gp-accent-soft);color:var(--gp-accent)}
.gp-btn-danger:hover:not(:disabled){background:color-mix(in srgb,var(--gp-red) 16%,transparent);color:var(--gp-red)}
/* A running verb keeps its place in the header: the glyph becomes a spinner and
   the button stays at full strength, because disabled-on-purpose is not a lie. */
.gp-btn-busy,.gp-btn-busy:disabled{color:var(--gp-accent);opacity:1;cursor:progress}
.gp-btn-busy:hover:not(:disabled){background:transparent}

.gp-primary{height:30px;padding:0 12px;border-radius:7px;border:none;background:var(--gp-accent);color:var(--gp-accent-ink);font:inherit;font-size:12px;font-weight:560;letter-spacing:-.01em;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;gap:6px;transition:background .12s var(--gp-ease),transform .08s var(--gp-ease)}
.gp-primary:hover:not(:disabled){background:var(--gp-accent-hover)}
.gp-primary:active:not(:disabled){transform:scale(.99)}
.gp-primary:focus-visible{outline:none;box-shadow:var(--gp-ring),0 0 0 1px var(--gp-bg)}
.gp-primary:disabled{background:color-mix(in srgb,var(--gp-label) 5%,transparent);color:var(--gp-label-4);cursor:default}
.gp-primary svg{width:14px;height:14px;flex:none}

/* --- commit box ----------------------------------------------------------- */
.gp-compose{flex:none;display:flex;flex-direction:column;gap:7px;padding:10px 10px 9px;border-bottom:.5px solid var(--gp-hairline);background:color-mix(in srgb,var(--gp-label) 2%,transparent)}
.gp-input{box-sizing:border-box;width:100%;min-height:34px;padding:8px 10px;border-radius:var(--dsw-radius-md,12px);border:.5px solid var(--gp-hairline);background:color-mix(in srgb,var(--gp-label) 4%,transparent);color:var(--gp-label);font:inherit;font-size:13px;line-height:1.45;outline:none;transition:border-color .12s var(--gp-ease),box-shadow .12s var(--gp-ease),background .12s var(--gp-ease)}
.gp-input::placeholder{color:var(--gp-label-4)}
.gp-input:hover{border-color:var(--gp-separator)}
.gp-input:focus{border-color:color-mix(in srgb,var(--gp-accent) 60%,transparent);box-shadow:var(--gp-ring);background:color-mix(in srgb,var(--gp-label) 7%,transparent)}
.gp-input-wrap{position:relative;display:flex}
/* The commit actions live inside the message box: room on the right keeps the
   text clear of the draft and commit glyphs sitting side by side. */
.gp-input-wrap .gp-input{padding:8px 60px 8px 10px}
.gp-input-tools{position:absolute;right:5px;top:50%;transform:translateY(-50%);display:flex;align-items:center;gap:2px;z-index:1}
.gp-input-tool,.gp-input-submit{width:24px;height:24px;display:inline-flex;align-items:center;justify-content:center;padding:0;border:none;border-radius:var(--gp-radius-s);background:transparent;color:var(--gp-label-4);cursor:pointer;transition:background .12s var(--gp-ease),color .12s var(--gp-ease)}
.gp-input-tool:hover:not(:disabled),.gp-input-submit:hover:not(:disabled){background:var(--gp-hover);color:var(--gp-label-2)}
.gp-input-tool:focus-visible,.gp-input-submit:focus-visible{outline:none;box-shadow:var(--gp-ring)}
.gp-input-tool:disabled,.gp-input-submit:disabled{opacity:.32;cursor:default}
.gp-input-tool svg,.gp-input-submit svg{width:14px;height:14px;flex:none}
/* The header switch: a plain icon button, matching the header's other utilities. */
.gp-toggle{display:inline-flex;align-items:center;justify-content:center;box-sizing:border-box;width:28px;height:28px;padding:0;border:0;border-radius:8px;background:transparent;color:var(--gp-label-2);cursor:pointer}
.gp-toggle:hover,.gp-toggle[aria-pressed="true"]{background:var(--gp-hover)}

/* --- branch chip + popover menu ------------------------------------------- */
.gp-menu-wrap{position:relative;display:inline-flex;min-width:0}
.gp-branch{display:inline-flex;align-items:center;gap:5px;min-width:0;max-width:140px;height:24px;padding:0 9px;border-radius:999px;background:transparent;border:none;color:var(--gp-label-2);font-family:var(--gp-font);font-size:12px;font-weight:500;letter-spacing:0;cursor:pointer;transition:background .12s var(--gp-ease),color .12s var(--gp-ease)}
.gp-branch:hover{background:var(--gp-press)}
.gp-branch:focus-visible{outline:none;box-shadow:var(--gp-ring)}
.gp-branch svg{width:13px;height:13px;flex:none;color:var(--gp-label-3)}
.gp-branch-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.gp-branch-meta{display:flex;gap:3px;flex:none;font-size:10px;color:var(--gp-label-3);font-variant-numeric:tabular-nums}
.gp-branch-meta .up{color:var(--gp-green)}
.gp-branch-meta .down{color:var(--gp-orange)}
.gp-branch-waiting{cursor:default;color:var(--gp-label-3)}
.gp-branch-pending{cursor:progress;max-width:150px;color:var(--gp-accent);background:var(--gp-accent-soft)}
.gp-branch-pending .gp-spinner{color:var(--gp-accent)}
.gp-menu{position:absolute;z-index:50;top:calc(100% + 6px);right:0;min-width:216px;max-height:min(60vh,340px);overflow:auto;padding:5px;border-radius:11px;background:color-mix(in srgb,var(--gp-surface-3) 90%,transparent);backdrop-filter:saturate(180%) blur(30px);-webkit-backdrop-filter:saturate(180%) blur(30px);border:.5px solid var(--gp-hairline);box-shadow:0 18px 44px rgba(0,0,0,.42),0 0 0 .5px rgba(0,0,0,.18);animation:gp-pop .14s var(--gp-ease);display:flex;flex-direction:column;gap:1px}
.gp-menu.up{top:auto;bottom:calc(100% + 6px);animation-name:gp-pop-up}
.gp-menu-title{display:flex;align-items:center;gap:6px;padding:4px 8px 3px;font-size:9.5px;font-weight:650;letter-spacing:.05em;text-transform:uppercase;color:var(--gp-label-4)}
.gp-menu button{display:flex;width:100%;align-items:center;gap:8px;height:28px;padding:0 8px;border:none;border-radius:var(--gp-radius-s);background:transparent;color:var(--gp-label);font:inherit;font-size:12px;text-align:left;cursor:pointer;transition:background .1s var(--gp-ease),color .1s var(--gp-ease)}
.gp-menu button:hover:not(:disabled){background:var(--gp-accent);color:var(--gp-accent-ink)}
.gp-menu button:hover:not(:disabled) svg{color:currentColor}
.gp-menu button:disabled{color:var(--gp-label-3);cursor:default}
.gp-menu button svg{width:12px;height:12px;flex:none;color:var(--gp-label-3)}
.gp-menu button span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.gp-menu-check{margin-left:auto;display:inline-flex;color:var(--gp-accent)}
.gp-menu-check svg{color:currentColor}

/* --- worktrees ------------------------------------------------------------ */
/* The switcher exists only when the repository has more than one worktree (or
   when the reader switched to another one). It reuses the branch chip's quiet
   register and the branch menu's popover, so it does not introduce a second
   visual system into the pane. */
.gp-wt{flex:none;display:flex;flex-direction:column;gap:5px;padding:2px 0 5px;min-width:0}
.gp-wt-bar{display:flex;align-items:center;gap:4px;min-width:0}
.gp-wt-wrap{position:relative;display:flex;min-width:0;flex:1}
.gp-wt-chip{display:flex;align-items:center;gap:5px;min-width:0;width:100%;height:26px;padding:0 6px;border:none;border-radius:6px;background:transparent;color:var(--gp-label-2);font:inherit;font-size:12px;cursor:pointer;text-align:left;transition:background .12s var(--gp-ease)}
.gp-wt-chip:hover{background:var(--gp-hover)}
.gp-wt-chip:focus-visible{outline:none;box-shadow:var(--gp-ring)}
.gp-wt-chip > svg:first-child{width:13px;height:13px;flex:none;color:var(--gp-label-3)}
.gp-wt-chip .gp-wt-caret{width:12px;height:12px;flex:none;margin-left:auto;color:var(--gp-label-3)}
.gp-wt-name{font-weight:500;color:var(--gp-label);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.gp-wt-dir{font-size:11px;color:var(--gp-label-3);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.gp-wt-badge{display:inline-flex;align-items:center;height:16px;padding:0 5px;border-radius:999px;background:var(--gp-hover);color:var(--gp-label-3);font-size:9.5px;font-weight:550;line-height:16px;white-space:nowrap;flex:none}
.gp-wt-badge.session{background:var(--gp-accent-soft);color:var(--gp-accent)}
.gp-wt-badge.warn{background:color-mix(in srgb,var(--gp-orange) 14%,transparent);color:var(--gp-orange)}
.gp-wt-menu{left:0;right:auto;top:calc(100% + 4px);min-width:250px;max-width:min(320px,calc(100vw - 24px))}
.gp-wt-menu button.gp-wt-item{height:auto;min-height:36px;padding:6px 7px;gap:7px;border-radius:7px;align-items:center}
.gp-wt-menu-hint{padding:0 8px 4px;font-size:10px;line-height:1.4;color:var(--gp-label-3)}
.gp-wt-menu button .gp-wt-item-icon{width:14px;height:14px;color:var(--gp-label-3)}
.gp-wt-item-main{display:flex;flex-direction:column;gap:1px;flex:1;min-width:0;overflow:hidden}
.gp-wt-item-name{display:block;font-size:12px;font-weight:550;color:var(--gp-label);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.gp-wt-item-sub{display:block;font-size:10.5px;color:var(--gp-label-3);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.gp-wt-item-badges{display:flex;align-items:center;justify-content:flex-end;flex-wrap:wrap;gap:3px;flex:none;max-width:88px}
.gp-wt-menu button.gp-wt-item.active{background:var(--gp-accent-soft)}
.gp-wt-menu .gp-menu-check{margin-left:0}
.gp-wt-menu button:hover:not(:disabled) .gp-wt-item-name,
.gp-wt-menu button:hover:not(:disabled) .gp-wt-item-sub,
.gp-wt-menu button:hover:not(:disabled) .gp-wt-item-icon{color:currentColor}
.gp-wt-menu button:hover:not(:disabled) .gp-wt-badge{background:rgba(255,255,255,.18);color:currentColor}
.gp-wt-banner{display:flex;align-items:center;gap:8px;min-width:0;padding:5px 8px;border-radius:7px;background:var(--gp-accent-soft);color:var(--gp-label-2);font-size:11px;line-height:1.4}
.gp-wt-banner-text{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.gp-wt-return{flex:none;height:22px;padding:0 7px;border:none;border-radius:5px;background:var(--gp-accent);color:var(--gp-accent-ink);font:inherit;font-size:11px;font-weight:550;cursor:pointer;transition:background .12s var(--gp-ease)}
.gp-wt-return:hover{background:var(--gp-accent-hover)}
.gp-wt-return:focus-visible{outline:none;box-shadow:var(--gp-ring)}
.gp-wt-missing{display:flex;flex-direction:column;align-items:flex-start;gap:7px;padding:18px 4px 6px;min-width:0}
.gp-wt-missing-icon{display:inline-flex;color:var(--gp-red)}
.gp-wt-missing-icon svg{width:24px;height:24px}
.gp-wt-missing-title{font-size:13px;font-weight:600;color:var(--gp-label)}
.gp-wt-missing-hint{font-size:12px;line-height:1.55;color:var(--gp-label-3);word-break:break-word}
.gp-wt-missing-actions{display:flex;align-items:center;gap:6px;margin-top:4px}
.gp-wt-retry{height:28px;padding:0 10px;border:none;border-radius:7px;background:var(--gp-hover);color:var(--gp-label-2);font:inherit;font-size:11.5px;font-weight:500;cursor:pointer;transition:background .12s var(--gp-ease)}
.gp-wt-retry:hover{background:var(--gp-press)}
.gp-wt-retry:focus-visible{outline:none;box-shadow:var(--gp-ring)}
.gp-branch-wt{display:inline-flex;align-items:center;gap:3px;margin-left:auto;min-width:0;max-width:96px;color:var(--gp-label-3);font-size:10px;font-weight:400;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.gp-branch-wt svg{width:11px;height:11px;flex:none}
.gp-menu button:hover:not(:disabled) .gp-branch-wt{color:currentColor;opacity:.85}
.gp-branch-option-name{flex:0 1 auto;min-width:0}

/* --- graph ---------------------------------------------------------------- */
.gp-resizer{flex:none;position:relative;height:10px;cursor:row-resize;background:transparent;user-select:none;touch-action:none}
.gp-resizer:before{content:"";position:absolute;left:0;right:0;top:50%;height:.5px;background:var(--gp-hairline);pointer-events:none}
.gp-resizer:after{content:"";position:absolute;left:50%;top:50%;width:38px;height:3px;margin:-1.5px 0 0 -19px;border-radius:2px;background:var(--gp-label-4);opacity:0;transition:opacity .15s var(--gp-ease)}
.gp-resizer:hover:after,.gp-resizer:active:after{opacity:1}
.gp-graph-panel{flex:none;display:flex;flex-direction:column;min-height:0;position:relative;overflow:visible}
.gp-graph-panel[data-collapsed] .gp-section-head-graph{border-top:.5px solid var(--gp-hairline)}
.gp-graph-list{flex:1;min-height:0;padding:4px 0 6px}
.gp-graph{position:relative}
.gp-graph-row{display:flex;align-items:center;gap:6px;min-height:36px;margin:0 4px;padding:0 6px;border-radius:8px;cursor:pointer;position:relative;transition:background .12s var(--gp-ease)}
.gp-graph-row:hover{background:var(--gp-hover)}
.gp-graph-row:active{background:var(--gp-press)}
.gp-graph-row:focus-visible{outline:none;box-shadow:var(--gp-ring)}
.gp-graph-row.selected{background:var(--gp-accent-soft);box-shadow:inset 2px 0 0 var(--gp-accent)}
.gp-graph-canvas{flex:none;display:block;overflow:visible;transition:filter .15s var(--gp-ease)}
.gp-graph-main{flex:1;min-width:0;display:flex;flex-direction:column;gap:1px}
.gp-graph-subject{display:flex;align-items:center;gap:5px;min-width:0}
.gp-graph-subject .gp-subject-text{flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px;line-height:19px;letter-spacing:0;color:var(--gp-label-2)}
.gp-graph-row:hover .gp-subject-text,.gp-graph-row.selected .gp-subject-text{color:var(--gp-label)}
/* Ref badges: tinted ink pills rather than solid blocks, so a branch label
   sits in the same quiet register as the rest of the panel. */
.gp-ref{flex:none;display:inline-flex;align-items:center;gap:4px;max-width:118px;height:18px;padding:0 7px 0 6px;border-radius:9px;background:color-mix(in srgb,var(--gp-ref-branch) 16%,transparent);color:var(--gp-ref-branch);font-size:11px;font-weight:500;line-height:18px;letter-spacing:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.gp-ref svg{width:12px;height:12px;flex:none;opacity:.92}
.gp-ref-name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
/* A commit with several refs keeps one named badge and collapses the rest into
   an icon (plus a count), Cursor's compact "3 clouds" form rather than three
   separate name pills. */
.gp-ref.compact{min-width:18px;padding:0 5px;gap:3px;justify-content:center}
.gp-ref-count{font-size:10px;font-weight:600;line-height:1;font-variant-numeric:tabular-nums}
.gp-ref.head{background:color-mix(in srgb,var(--gp-ref-head) 16%,transparent);color:var(--gp-ref-head)}
.gp-ref.tag{background:color-mix(in srgb,var(--gp-ref-tag) 16%,transparent);color:var(--gp-ref-tag)}
.gp-ref.remote{background:color-mix(in srgb,var(--gp-ref-remote) 16%,transparent);color:var(--gp-ref-remote)}
.gp-ref.stash{background:var(--gp-hover);color:var(--gp-label-2)}
.gp-graph-meta{display:flex;align-items:center;gap:5px;min-width:0;overflow:hidden;white-space:nowrap;font-size:11px;line-height:15px;color:var(--gp-label-3);font-variant-numeric:tabular-nums}
.gp-graph-meta > span{flex:none;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.gp-graph-meta > span:not(.gp-hash){flex:0 1 auto}
.gp-graph-meta > span + span:before{content:"·";margin-right:5px;color:var(--gp-label-4);opacity:.7}
.gp-graph-meta .gp-hash{font-family:var(--gp-mono);font-size:10.5px;color:var(--gp-label-3);letter-spacing:0}

/* --- commit hover card ---------------------------------------------------- */
/* The hover card keeps the reference card's pieces and order — byline, message,
   diff stat, refs and short hash — and dresses them in the Claude surface
   language: one quiet card, a serif headline, hairline dividers, the skin's
   ink and motion tokens. It is portalled to <body> so the 300–360px Git column
   never clips it; the fallback values keep it legible without the skin. */
.gp-commit-tip{
  --gp-tip-font:var(--dsw-font-family,-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif);
  --gp-tip-serif:var(--dsh-claude-font-serif,"Iowan Old Style","Palatino Linotype",Palatino,"Songti SC",Georgia,serif);
  --gp-tip-mono:var(--dsh-claude-font-code,var(--ds-font-family-code,ui-monospace,"SF Mono",Menlo,monospace));
  --gp-tip-card:var(--dsh-claude-card,var(--dsw-alias-bg-overlay,#ffffff));
  --gp-tip-border:var(--dsw-alias-border-l1,#e9e9e9);
  --gp-tip-ink:var(--dsw-alias-label-primary,#161616);
  --gp-tip-ink-2:var(--dsw-alias-label-secondary,#70696b);
  --gp-tip-ink-3:var(--dsw-alias-label-tertiary,#91888b);
  --gp-tip-divider:var(--dsh-claude-divider,rgba(20,20,19,.05));
  --gp-tip-hover:var(--dsh-claude-hover-bg,var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.06)));
  --gp-tip-add:var(--dsh-claude-tone-green,var(--dsw-alias-state-success-primary,#46784e));
  --gp-tip-del:var(--dsh-claude-tone-red,var(--dsw-alias-state-error-primary,#af514d));
  --gp-tip-accent:var(--dsw-alias-brand-primary,#d97757);
  --gp-tip-link:var(--dsw-alias-link,#184f95);
  --gp-tip-tag:var(--dsw-alias-state-warn-primary,#b26a00);
  --gp-tip-focus:var(--dsw-focus-ring-color,rgba(20,20,19,.45));
  --gp-tip-shadow:0 10px 32px rgba(20,20,19,.16),0 2px 8px rgba(20,20,19,.08);
  position:fixed;
  z-index:var(--dsh-claude-layer-tooltip,900);
  box-sizing:border-box;
  width:min(420px,calc(100vw - 24px));
  max-height:min(520px,calc(100vh - 24px));
  max-height:min(520px,calc(100dvh - 24px));
  overflow-y:auto;
  overscroll-behavior:contain;
  scrollbar-width:thin;
  scrollbar-color:var(--dsw-alias-scrollbar-bg-l2,#3b3b40) transparent;
  border:1px solid var(--gp-tip-border);
  border-radius:12px;
  background:var(--gp-tip-card);
  color:var(--gp-tip-ink);
  box-shadow:var(--gp-tip-shadow);
  font-family:var(--gp-tip-font);
  font-size:12.5px;
  line-height:1.5;
  letter-spacing:0;
  text-align:left;
  -webkit-font-smoothing:antialiased;
  text-rendering:optimizeLegibility;
  animation:gp-tip-in var(--dsh-claude-duration-surface,150ms) var(--dsh-claude-ease-settle,cubic-bezier(.22,1,.36,1)) both;
}
.gp-commit-tip[data-side="below"]{transform-origin:100% 0}
.gp-commit-tip[data-side="above"]{transform-origin:100% 100%}
.gp-commit-tip[data-side="left"]{transform-origin:100% 0}
.gp-commit-tip[data-side="right"]{transform-origin:0 0}
.gp-commit-tip:focus{outline:none}
body[data-ds-dark-theme] .gp-commit-tip{
  --gp-tip-card:var(--dsh-claude-card,var(--dsw-alias-bg-overlay,#232323));
  --gp-tip-border:var(--dsw-alias-border-l1,rgba(255,255,255,.09));
  --gp-tip-ink:var(--dsw-alias-label-primary,#fdfdfd);
  --gp-tip-ink-2:var(--dsw-alias-label-secondary,#beb6b8);
  --gp-tip-ink-3:var(--dsw-alias-label-tertiary,#9c9395);
  --gp-tip-divider:var(--dsh-claude-divider,rgba(255,255,255,.06));
  --gp-tip-hover:var(--dsh-claude-hover-bg,var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.08)));
  --gp-tip-add:var(--dsh-claude-tone-green,var(--dsw-alias-state-success-primary,#6faf73));
  --gp-tip-del:var(--dsh-claude-tone-red,var(--dsw-alias-state-error-primary,#d5746a));
  --gp-tip-link:var(--dsw-alias-link,#8ab4f8);
  --gp-tip-tag:var(--dsw-alias-state-warn-primary,#ffb340);
  --gp-tip-focus:var(--dsw-focus-ring-color,rgba(250,249,245,.6));
  --gp-tip-shadow:0 8px 28px rgba(0,0,0,.65),0 2px 8px rgba(0,0,0,.45);
}
.gp-tip-message{display:flex;flex-direction:column;gap:3px;min-width:0;padding:9px 12px}
.gp-tip-byline{display:flex;flex-wrap:wrap;align-items:center;gap:2px 8px;min-width:0;font-size:11px;line-height:16px;color:var(--gp-tip-ink-3)}
.gp-tip-author,.gp-tip-time{display:inline-flex;align-items:center;gap:4px;min-width:0}
.gp-tip-author{color:var(--gp-tip-ink);font-weight:500}
.gp-tip-author svg,.gp-tip-time svg{flex:none;width:11px;height:11px;color:var(--gp-tip-ink-3);opacity:.9}
.gp-tip-time{font-variant-numeric:tabular-nums}
.gp-tip-subject{min-width:0;font-family:var(--gp-tip-serif);font-size:13px;font-weight:500;line-height:1.32;letter-spacing:-.005em;color:var(--gp-tip-ink);word-break:break-word;text-wrap:pretty}
.gp-tip-body{max-height:150px;overflow-y:auto;overscroll-behavior:contain;scrollbar-width:thin;scrollbar-color:var(--dsw-alias-scrollbar-bg-l2,#3b3b40) transparent;white-space:pre-wrap;overflow-wrap:anywhere;font-family:var(--gp-tip-font);font-size:12px;line-height:1.5;color:var(--gp-tip-ink-2)}
.gp-tip-stats{display:flex;flex-wrap:wrap;align-items:center;gap:3px 8px;padding:5px 12px;border-top:.5px solid var(--gp-tip-divider);font-size:11.5px;line-height:16px;color:var(--gp-tip-ink-2);font-variant-numeric:tabular-nums}
.gp-tip-stats.is-loading{flex-wrap:nowrap;gap:7px;color:var(--gp-tip-ink-3)}
.gp-tip-stats.is-loading .gp-spinner{width:10px;height:10px;border-width:1.25px}
.gp-tip-stats.is-error,.gp-tip-stats.is-empty{color:var(--gp-tip-ink-3)}
.gp-tip-add{color:var(--gp-tip-add);font-weight:500}
.gp-tip-del{color:var(--gp-tip-del);font-weight:500}
.gp-tip-refs{display:flex;flex-wrap:wrap;align-items:flex-start;gap:4px 5px;padding:5px 12px;border-top:.5px solid var(--gp-tip-divider)}
.gp-tip-ref{display:inline-flex;align-items:center;gap:3px;box-sizing:border-box;max-width:100%;min-height:20px;padding:2px 6px 2px 5px;border-radius:5px;background:color-mix(in srgb,var(--gp-tip-ink) 4%,transparent);color:var(--gp-tip-ink-2);font-size:11px;font-weight:500;line-height:14px;word-break:break-word;overflow-wrap:anywhere}
.gp-tip-ref svg{flex:none;width:10px;height:10px;opacity:.85}
.gp-tip-ref-name{min-width:0;overflow-wrap:anywhere}
.gp-tip-ref.head{background:color-mix(in srgb,var(--gp-tip-accent) 10%,transparent);color:var(--gp-tip-accent)}
.gp-tip-ref.remote{background:color-mix(in srgb,var(--gp-tip-link) 9%,transparent);color:var(--gp-tip-link)}
.gp-tip-ref.tag{background:color-mix(in srgb,var(--gp-tip-tag) 11%,transparent);color:var(--gp-tip-tag)}
.gp-tip-footer{padding:3px 6px;border-top:.5px solid var(--gp-tip-divider)}
.gp-tip-copy{display:flex;align-items:center;box-sizing:border-box;width:100%;height:24px;padding:0 6px;border:0;border-radius:6px;background:transparent;color:var(--gp-tip-ink-3);font:inherit;font-size:11px;line-height:1;text-align:left;cursor:pointer;transition:background-color var(--dsh-claude-duration-feedback,120ms) var(--dsh-claude-ease-standard,ease),color var(--dsh-claude-duration-feedback,120ms) var(--dsh-claude-ease-standard,ease)}
.gp-tip-copy:hover{background:var(--gp-tip-hover);color:var(--gp-tip-ink-2)}
.gp-tip-copy:focus-visible{outline:none;box-shadow:0 0 0 2px var(--gp-tip-focus)}
.gp-tip-copy svg{flex:none;width:11px;height:11px}
.gp-tip-copy:hover .gp-tip-hash{color:var(--gp-tip-ink)}
.gp-tip-hash{font-family:var(--gp-tip-mono);font-size:11px;color:var(--gp-tip-ink-2);letter-spacing:0}
.gp-tip-copy.is-copied svg{color:var(--gp-tip-add)}
.gp-tip-copy.is-failed svg{color:var(--gp-tip-del)}
.gp-tip-copy-state{margin-left:auto;font-size:10.5px;color:var(--gp-tip-ink-3)}
.gp-tip-copy-state.is-failed{color:var(--gp-tip-del)}
.gp-commit-tip::-webkit-scrollbar,.gp-tip-body::-webkit-scrollbar{width:9px;height:9px}
.gp-commit-tip::-webkit-scrollbar-thumb,.gp-tip-body::-webkit-scrollbar-thumb{background:var(--dsw-alias-scrollbar-bg-l2,#3b3b40);border:2px solid transparent;border-radius:999px;background-clip:content-box}
@keyframes gp-tip-in{from{opacity:0;transform:scale(var(--dsh-claude-scale-surface,.98))}to{opacity:1;transform:none}}
@media (max-width: 480px){
  .gp-tip-message{padding:9px 10px}
  .gp-tip-stats,.gp-tip-refs{padding:5px 10px}
  .gp-tip-footer{padding:3px 4px}
}
@media (prefers-reduced-motion: reduce){
  .gp-commit-tip{animation:none}
}
body[data-dsh-claude-motion="reduced"] .gp-commit-tip{animation:none}

/* The lazy-load foot: one quiet row at the end of the graph. It names the
   page still coming, or offers the click when a short pane never scrolls. */
.gp-graph-more{display:flex;align-items:center;justify-content:center;gap:6px;box-sizing:border-box;width:calc(100% - 16px);min-height:32px;margin:4px 8px 2px;padding:6px 10px;border:0;border-radius:7px;background:transparent;color:var(--gp-label-3);font:inherit;font-size:11px;line-height:1.4;text-align:center;cursor:pointer;transition:background .12s var(--gp-ease),color .12s var(--gp-ease)}
button.gp-graph-more:hover{background:var(--gp-hover);color:var(--gp-label-2)}
button.gp-graph-more:focus-visible{outline:none;box-shadow:var(--gp-ring)}
.gp-graph-more.is-loading,.gp-graph-more.is-end,.gp-graph-more.is-error{cursor:default}
.gp-graph-more.is-loading{color:var(--gp-label-3)}
.gp-graph-more.is-end{color:var(--gp-label-4);font-size:10.5px}
.gp-graph-more.is-error,.gp-graph-load-error{flex-wrap:wrap;color:var(--gp-label-2)}
.gp-graph-more-text{min-width:0;overflow-wrap:anywhere;line-height:1.45}
.gp-graph-retry{flex:none;height:24px;padding:0 9px;border:.5px solid var(--gp-separator);border-radius:6px;background:transparent;color:var(--gp-label-2);font:inherit;font-size:11px;cursor:pointer;transition:background .12s var(--gp-ease),color .12s var(--gp-ease),border-color .12s var(--gp-ease)}
.gp-graph-retry:hover{background:var(--gp-hover);border-color:var(--gp-label-4);color:var(--gp-label)}
.gp-graph-retry:focus-visible{outline:none;box-shadow:var(--gp-ring)}
.gp-graph-load-error{display:flex;flex-direction:column;align-items:center;gap:9px}
.gp-chevron-down{transform:rotate(90deg)}
button.gp-graph-more:hover .gp-chevron-down{transform:rotate(90deg) translateX(1px)}

/* --- status note / error / toast ------------------------------------------ */
.gp-note{padding:18px 14px;color:var(--gp-label-3);font-size:12px;text-align:center;line-height:1.5}
.gp-error{margin:8px 12px 0;padding:9px 10px;border-radius:10px;background:color-mix(in srgb,var(--gp-red) 10%,transparent);border:.5px solid color-mix(in srgb,var(--gp-red) 24%,transparent);color:var(--gp-label);font-size:12px;display:flex;gap:8px;align-items:flex-start;animation:gp-fade .16s var(--gp-ease)}
.gp-error-icon{flex:none;display:inline-flex;margin-top:1px;color:var(--gp-red)}
.gp-error-icon svg{width:14px;height:14px}
.gp-error span.gp-error-text{flex:1;min-width:0;word-break:break-word;white-space:pre-wrap}
.gp-toast{margin:8px 12px 0;padding:8px 10px;border-radius:9px;background:var(--gp-hover);color:var(--gp-label-2);font-size:12px;display:flex;gap:7px;align-items:center;animation:gp-fade .16s var(--gp-ease)}
.gp-toast svg{width:14px;height:14px;flex:none;color:var(--gp-green)}

/* --- confirm dialog ------------------------------------------------------- */
/* A discard confirmation belongs to the window, not to the 286px Git column:
   render it into <body> as a centered Claude-style modal, so its title and file
   path can breathe. The card borrows the Claude skin's surface, type and timing
   tokens when present and falls back to the host's semantic tokens otherwise. */
.gp-confirm-scrim{position:fixed;inset:0;z-index:var(--dsh-claude-layer-takeover,1000);display:flex;align-items:center;justify-content:center;box-sizing:border-box;padding:24px;background:rgba(20,20,19,.28);animation:gp-fade var(--dsh-claude-duration-surface,160ms) var(--dsh-claude-ease-standard,ease) both}
body[data-ds-dark-theme] .gp-confirm-scrim{background:rgba(0,0,0,.5)}
.gp-confirm{position:relative;box-sizing:border-box;width:min(440px,100%);max-height:100%;overflow:auto;padding:28px;border:1px solid var(--dsw-alias-border-l1,#e9e9e9);border-radius:16px;background:var(--dsh-claude-card,var(--dsw-alias-bg-overlay,#282828));color:var(--dsw-alias-label-primary,#fdfdfd);font-family:var(--dsw-font-family,-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif);font-size:14px;line-height:1.5;box-shadow:0 24px 64px rgba(20,20,19,.2),0 4px 12px rgba(20,20,19,.1);display:flex;flex-direction:column;gap:24px;animation:gp-confirm-in var(--dsh-claude-duration-open,220ms) var(--dsh-claude-ease-settle,cubic-bezier(.22,1,.36,1)) both}
body[data-ds-dark-theme] .gp-confirm{box-shadow:0 24px 64px rgba(0,0,0,.5),0 4px 12px rgba(0,0,0,.3)}
.gp-confirm:focus{outline:none}
.gp-confirm-body{display:flex;flex-direction:column;gap:8px;min-width:0}
.gp-confirm-title{margin:0;color:inherit;font-family:var(--dsh-claude-font-serif,var(--dsw-font-family,-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif));font-size:20px;font-weight:500;line-height:28px;letter-spacing:-.01em;word-break:keep-all;overflow-wrap:anywhere;text-wrap:pretty}
.gp-confirm-text{margin:0;color:var(--dsw-alias-label-secondary,#beb6b8);font-size:14px;line-height:22px;word-break:keep-all;overflow-wrap:anywhere;text-wrap:pretty}
.gp-confirm-target{display:flex;align-items:flex-start;gap:10px;min-width:0;margin-top:8px;padding:10px 12px;border-radius:8px;background:var(--dsh-claude-table-head,color-mix(in srgb,var(--dsw-alias-label-primary,#fdfdfd) 4%,transparent));color:var(--dsw-alias-label-primary,#fdfdfd)}
.gp-confirm-target-icon{flex:none;display:inline-flex;align-items:center;justify-content:center;width:18px;height:18px;color:var(--dsw-alias-label-tertiary,#9c9395)}
.gp-confirm-target-icon svg{display:block;width:16px;height:16px;flex:none}
.gp-confirm-target-icon .gp-ftype{width:16px;color:inherit}
.gp-confirm-target-icon .gp-ftype svg{width:16px;height:16px}
.gp-confirm-target-path{flex:1;min-width:0;overflow-wrap:anywhere;word-break:break-word;font-family:var(--ds-font-family-code,ui-monospace,"SF Mono",Menlo,monospace);font-size:12.5px;line-height:19px;color:inherit}
.gp-confirm-actions{display:flex;align-items:center;justify-content:flex-end;flex-wrap:wrap;gap:8px}
.gp-confirm-cancel,.gp-confirm .gp-primary,.gp-confirm .gp-danger{box-sizing:border-box;height:30px;padding:0 14px;border:1px solid transparent;border-radius:999px;font:inherit;line-height:1;letter-spacing:0;white-space:nowrap;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;gap:7px;transition:background-color var(--dsh-claude-duration-feedback,120ms) var(--dsh-claude-ease-standard,ease),border-color var(--dsh-claude-duration-feedback,120ms) var(--dsh-claude-ease-standard,ease),color var(--dsh-claude-duration-feedback,120ms) var(--dsh-claude-ease-standard,ease)}
.gp-confirm-cancel{border-color:var(--dsw-alias-border-l2,#dedede);background:transparent;color:var(--dsw-alias-label-secondary,#beb6b8)}
.gp-confirm-cancel:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,color-mix(in srgb,var(--dsw-alias-label-primary,#fdfdfd) 8%,transparent));color:var(--dsw-alias-label-primary,#fdfdfd)}
.gp-confirm-cancel:active:not(:disabled){background:var(--dsw-alias-interactive-bg-active,color-mix(in srgb,var(--dsw-alias-label-primary,#fdfdfd) 14%,transparent))}
.gp-confirm .gp-primary,.gp-confirm .gp-danger{border-color:transparent;background:var(--dsw-alias-button-primary-fill,var(--dsw-alias-brand-primary,#d97757));color:var(--dsw-alias-label-primary-foreground,#fff)}
.gp-confirm .gp-primary:hover:not(:disabled),.gp-confirm .gp-danger:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover,var(--dsw-alias-brand-primary,#d97757))}
.gp-confirm-cancel:focus-visible,.gp-confirm .gp-primary:focus-visible,.gp-confirm .gp-danger:focus-visible{outline:2px solid var(--dsw-focus-ring-color,color-mix(in srgb,var(--dsw-alias-label-primary,#fdfdfd) 45%,transparent));outline-offset:2px}
.gp-confirm-cancel:disabled,.gp-confirm .gp-primary:disabled,.gp-confirm .gp-danger:disabled{opacity:.45;cursor:default}
.gp-confirm .gp-danger svg{width:14px;height:14px;flex:none}
@keyframes gp-confirm-in{from{opacity:0;transform:scale(.96)}to{opacity:1;transform:none}}
@media (max-width: 480px){
  .gp-confirm-scrim{padding:16px}
  .gp-confirm{padding:22px 20px 20px;gap:20px}
  .gp-confirm-title{font-size:18px;line-height:26px}
}
@media (prefers-reduced-motion: reduce){
  .gp-confirm-scrim,.gp-confirm{animation:none}
}
body[data-dsh-claude-motion="reduced"] .gp-confirm-scrim,body[data-dsh-claude-motion="reduced"] .gp-confirm{animation:none}

/* --- diff page ------------------------------------------------------------ */
/* A flat diff page: no card around the commit or around each file. Quiet
   hairlines, sticky file rails and the diff washes carry the structure, so a
   long commit reads as one document instead of a stack of boxes. */
.gp-diff{display:flex;flex-direction:column;height:100%;min-height:0;font-size:12px;background:var(--gp-bg)}
.gp-diff-head{display:flex;align-items:center;gap:8px;padding:0 16px 0 0;height:40px;flex:none;border-bottom:.5px solid var(--gp-hairline);background:var(--gp-bg)}
.gp-diff-head .gp-path{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:var(--gp-mono);font-size:11.5px;color:var(--gp-label-2)}
.gp-diff-head .gp-path.commit{font-family:var(--gp-font);font-size:13px;font-weight:500;letter-spacing:-.01em;color:var(--gp-label)}
.gp-diff-head .gp-ftype{flex:none;color:var(--gp-label-3)}
.gp-diff-head .gp-btn{width:26px;height:26px;border-radius:8px}
.gp-diffstat{flex:none;display:inline-flex;gap:1.5px;height:6px;width:48px;border-radius:999px;overflow:hidden}
.gp-diffstat i{flex:1;background:var(--gp-label-4);opacity:.24}
.gp-diffstat i.add{background:var(--gp-diff-add-ink);opacity:.9}
.gp-diffstat i.del{background:var(--gp-diff-del-ink);opacity:.9}
.gp-diff-body{flex:1;min-height:0;overflow-y:auto;overflow-x:hidden;overscroll-behavior:contain;padding:0 0 24px;font-family:var(--gp-mono);font-size:11.5px;line-height:20px;scrollbar-width:thin;scrollbar-color:var(--dsw-alias-scrollbar-bg-l2,#3b3b40) transparent}
.gp-diff-body ::-webkit-scrollbar{width:9px;height:9px}

/* One file segment inside a patch: flat, sticky header, hairline seam. */
.gp-file{display:block;min-width:0;margin:0;border:0;border-radius:0;background:transparent}
.gp-file + .gp-file{border-top:.5px solid var(--gp-hairline)}
.gp-file-head{position:sticky;top:0;z-index:3;display:flex;align-items:center;gap:6px;height:34px;padding:0 8px 0 0;border-bottom:.5px solid var(--gp-hairline);border-radius:0;background:var(--gp-bg);cursor:pointer;user-select:none;transition:background .12s var(--gp-ease)}
.gp-file-head[aria-expanded="false"]{border-bottom:0}
.gp-file-head:hover{background:color-mix(in srgb,var(--gp-label) 4%,var(--gp-bg))}
.gp-file-head:focus-visible{outline:none;box-shadow:var(--gp-ring)}
.gp-file-head .gp-ftype{flex:none;opacity:.85}
.gp-file-head .gp-chevron{color:var(--gp-label-4);transition:transform .15s var(--gp-ease)}
.gp-file-head .gp-chevron.open{transform:rotate(90deg)}
.gp-file-path{flex:0 1 auto;min-width:0;display:flex;align-items:baseline;font-size:12px;line-height:1;white-space:nowrap}
.gp-file-dir{color:var(--gp-label-3);overflow:hidden;text-overflow:ellipsis}
.gp-file-name{color:var(--gp-label);font-weight:500;overflow:hidden;text-overflow:ellipsis}
.gp-file-old{flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--gp-label-3);font-size:10.5px}
.gp-file-tag{flex:none;display:inline-flex;align-items:center;justify-content:center;min-width:12px;height:auto;padding:0;border-radius:0;background:transparent;font-size:10px;font-weight:600;letter-spacing:.02em;line-height:1}
.gp-file-tag.M{color:var(--gp-orange)}
.gp-file-tag.A{color:var(--gp-diff-add-ink)}
.gp-file-tag.D{color:var(--gp-diff-del-ink)}
.gp-file-tag.R{color:var(--gp-blue)}
.gp-file-stats{margin-left:auto;flex:none;display:flex;align-items:center;gap:7px;padding-left:8px;font-size:11px;font-variant-numeric:tabular-nums}
.gp-file-stats .gp-add{color:var(--gp-diff-add-ink)}
.gp-file-stats .gp-del{color:var(--gp-diff-del-ink)}
.gp-file-body{overflow-x:auto;overflow-y:hidden;border-radius:0;background:transparent}
.gp-file-note{padding:12px 8px 14px 0}

/* Hunk rails: a quiet neutral band carrying the range and git's function context. */
.gp-hunk{position:sticky;left:0;display:flex;align-items:center;gap:7px;box-sizing:border-box;min-height:28px;width:100%;min-width:0;padding:4px 8px 4px 0;border-top:.5px solid var(--gp-hairline);border-bottom:.5px solid var(--gp-hairline);background:color-mix(in srgb,var(--gp-label) 3%,var(--gp-bg));color:var(--gp-label-3);font-size:10.5px;line-height:16px;white-space:nowrap;overflow:hidden}
.gp-file-body > .gp-hunk:first-child{border-top:0}
.gp-hunk-mark{flex:none;color:var(--gp-label-4);font-weight:500;letter-spacing:-.02em}
.gp-hunk-range{flex:none;color:var(--gp-label-3);font-variant-numeric:tabular-nums}
.gp-hunk-section{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;color:var(--gp-label-3);padding-left:2px}
.gp-hunk-section:empty{display:none}

/* One line: old number · new number · sign · code. */
.gp-diff-line{display:flex;box-sizing:border-box;width:max-content;min-width:100%;white-space:pre;position:relative}
.gp-diff-line .gp-ln{flex:none;width:32px;padding-right:8px;text-align:right;color:var(--gp-label-4);user-select:none;font-variant-numeric:tabular-nums;font-size:10.5px;opacity:.8}
.gp-diff-line .gp-sign{flex:none;width:16px;text-align:center;color:var(--gp-label-4);user-select:none;font-weight:500}
.gp-diff-line .gp-code{flex:1;padding-right:18px;white-space:pre;min-height:20px;line-height:20px}
.gp-diff-line .gp-code-text{white-space:pre}
.gp-diff-line.add{background:var(--gp-diff-add-line);box-shadow:inset 2px 0 0 color-mix(in srgb,var(--gp-diff-add-ink) 58%,transparent)}
.gp-diff-line.add .gp-ln{color:color-mix(in srgb,var(--gp-diff-add-ink) 40%,var(--gp-label-3));opacity:1}
.gp-diff-line.add .gp-sign{color:var(--gp-diff-add-ink)}
.gp-diff-line.del{background:var(--gp-diff-del-line);box-shadow:inset 2px 0 0 color-mix(in srgb,var(--gp-diff-del-ink) 58%,transparent)}
.gp-diff-line.del .gp-ln{color:color-mix(in srgb,var(--gp-diff-del-ink) 40%,var(--gp-label-3));opacity:1}
.gp-diff-line.del .gp-sign{color:var(--gp-diff-del-ink)}
.gp-diff-line.add .gp-word{background:var(--gp-diff-add-word);border-radius:3px}
.gp-diff-line.del .gp-word{background:var(--gp-diff-del-word);border-radius:3px}

/* Syntax colours; a missing token class falls through to the line colour. */
.gp-tok-comment{color:var(--gp-tok-comment);font-style:italic}
.gp-tok-string{color:var(--gp-tok-string)}
.gp-tok-keyword{color:var(--gp-tok-keyword)}
.gp-tok-number{color:var(--gp-tok-number)}
.gp-tok-func{color:var(--gp-tok-func)}
.gp-tok-type{color:var(--gp-tok-type)}
.gp-tok-key{color:var(--gp-tok-key)}
.gp-tok-tag{color:var(--gp-tok-tag)}
.gp-tok-attr{color:var(--gp-tok-attr)}
.gp-tok-heading{color:var(--gp-tok-heading);font-weight:600}
.gp-tok-code{color:var(--gp-tok-code)}

/* A commit's message is the document's flat header, not a card above its patch. */
.gp-commit{display:flex;flex-direction:column;gap:5px;margin:0;padding:0 8px 14px 0;border:0;border-bottom:.5px solid var(--gp-hairline);border-radius:0;background:transparent}
.gp-commit-subject{font-family:var(--gp-serif);font-size:18px;font-weight:500;letter-spacing:-.01em;line-height:1.35;word-break:break-word;color:var(--gp-label);text-wrap:pretty}
.gp-commit-meta{display:flex;align-items:center;flex-wrap:wrap;gap:5px;font-family:var(--gp-font);font-size:11.5px;line-height:1.5;color:var(--gp-label-3)}
.gp-commit-meta > span + span:before{content:"·";margin-right:5px;color:var(--gp-label-4)}
.gp-commit-hash{font-family:var(--gp-mono);font-size:10.5px;color:var(--gp-accent);background:transparent;border-radius:0;padding:0;line-height:18px}
.gp-commit-author{color:var(--gp-label-2)}
.gp-commit-body{margin-top:3px;padding-top:0;border-top:0;max-height:160px;overflow:auto;white-space:pre-wrap;word-break:break-word;font-family:var(--gp-font);font-size:12.5px;line-height:1.65;color:var(--gp-label-2)}

/* First paint: a few skeleton rows instead of a jump-cut. */
.gp-skeleton{padding:4px 0}
.gp-skeleton i{display:block;height:11px;margin:7px 2px;border-radius:4px;background:var(--gp-hover);animation:gp-pulse 1.2s ease-in-out infinite}
@keyframes gp-pulse{0%,100%{opacity:.45}50%{opacity:.9}}

/* The side pane runs narrow: drop the secondary chips before the path is
   squeezed to an ellipsis, and keep the counts that carry real information. */
@container (max-width: 380px){
  .gp-diff-head{padding:0 12px 0 0}
  .gp-diff-body{padding:0 0 20px}
  .gp-commit{padding:0 8px 12px 0}
  .gp-commit-subject{font-size:16px}
}
@container (max-width: 360px){
  .gp-diff-head .gp-tag-files{display:none}
  .gp-diffstat{display:none}
}

/* --- misc ----------------------------------------------------------------- */
.gp-tag{display:inline-flex;align-items:center;height:18px;padding:0;border:0;border-radius:0;background:transparent;color:var(--gp-label-3);font-size:10.5px;font-weight:500;letter-spacing:.01em}
.gp-spinner{display:inline-block;width:11px;height:11px;border:1.5px solid currentColor;border-right-color:transparent;border-radius:50%;animation:gp-spin .7s linear infinite}
@keyframes gp-spin{to{transform:rotate(360deg)}}
@keyframes gp-pop{from{opacity:0;transform:scale(.97) translateY(-3px)}to{opacity:1;transform:none}}
@keyframes gp-pop-up{from{opacity:0;transform:scale(.97) translateY(3px)}to{opacity:1;transform:none}}
@keyframes gp-rise{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}
@keyframes gp-fade{from{opacity:0}to{opacity:1}}

/* --- The panel frame: a quiet right column with a responsive two-track body -- */
/* The panel keeps the side-column geometry of the host's Session panel even
   when the active theme knows nothing about this plugin's aside occupant. It
   owns the whole column height; the composer stays in the conversation column
   and never shortens the panel. A theme with a more specific rule still decides
   the final card, width and look. */
[data-git-panel-aside]{
  position:absolute;
  top:12px;
  right:var(--panel-edge,8px);
  box-sizing:border-box;
  display:flex;
  flex-direction:column;
  /* The panel owns the whole end column, so it reserves no composer band. */
  --dsh-composer-height:0px;
  width:clamp(
    var(--panel-min-width,300px),
    calc(var(--dsh-chat-aside-gutter,0px) - var(--panel-clear,40px) - var(--panel-edge,8px)),
    360px
  );
  height:calc(var(--dsh-conversation-viewport-height,100dvh) - 24px);
  padding:0 6px 8px;
  overflow:hidden;
  border:.5px solid var(--dsw-alias-border-l2,transparent);
  border-radius:var(--dsw-radius-lg,12px);
  background:var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base));
  box-shadow:var(--dsw-elevation-panel,none);
  pointer-events:auto;
  overscroll-behavior:contain;
}
/* The Claude skin pads the Git card on all four sides; the top edge belongs to
   the commit field now, so the field meets the card border without a gap. */
html body[data-dsh-claude-style] [data-chat-aside] [data-git-panel-aside]{
  padding-top:0;
}
.gp-root.gp-panel{
  box-sizing:border-box;
  flex:1 1 auto;
  min-height:0;
  padding:0 12px 10px;
}
[data-git-panel-aside] .gp-panel{
  padding:0 4px 6px;
}
.gp-panel .gp-layout{
  flex:1 1 auto;
  min-height:0;
  display:flex;
  flex-direction:column;
}
.gp-panel .gp-main{
  flex:1 1 auto;
  min-height:0;
  display:flex;
  flex-direction:column;
}
.gp-panel .gp-graph-panel{
  height:var(--gp-graph-height,clamp(140px,37%,900px));
}
.gp-panel .gp-graph-panel[data-collapsed]{
  height:auto;
}

/* The commit field sits on the surface instead of inside another filled card. */
.gp-panel .gp-compose{
  gap:6px;
  padding:0;
  border-bottom:.5px solid var(--gp-hairline);
  background:transparent;
}
.gp-panel .gp-changes{
  padding-top:0;
}
.gp-panel .gp-input{
  min-height:32px;
  padding:6px 60px 6px 10px;
  border:.5px solid var(--gp-hairline);
  border-radius:8px;
  background:transparent;
  box-shadow:none;
}
.gp-panel .gp-input:hover{
  border-color:var(--gp-separator);
}
.gp-panel .gp-input:focus{
  border-color:var(--dsw-focus-ring-color,var(--gp-separator));
  background:var(--gp-hover);
  box-shadow:none;
}
.gp-panel .gp-input-tools{
  right:4px;
}

/* Section headings follow the session panel's quiet hierarchy. */
.gp-panel .gp-section-head{
  height:32px;
  padding:0 2px;
  gap:2px;
}
.gp-panel .gp-section-head-graph{
  height:32px;
  padding:0 2px;
}
.gp-panel .gp-section-toggle{
  height:26px;
  padding:0 4px;
  gap:4px;
}
.gp-panel .gp-section-title{
  font-size:12.5px;
  font-weight:500;
  color:var(--gp-label-2);
}
.gp-panel .gp-section-count{
  min-width:0;
  height:auto;
  padding:0;
  border-radius:0;
  background:transparent;
  color:var(--gp-label-4);
  font-size:11.5px;
  font-weight:400;
  line-height:18px;
}
.gp-panel .gp-chevron{
  width:12px;
  height:12px;
  opacity:.72;
}
.gp-panel .gp-btn{
  height:26px;
  min-width:26px;
  padding:0 4px;
  border-radius:6px;
}

/* Rows keep the information and drop the VS Code chrome. */
.gp-panel .gp-row{
  height:32px;
  margin:0;
  padding:0 4px;
  gap:7px;
  border-radius:6px;
}
/* VSCode Icons ships light-theme variants for some file types. */
.gp-ftype .gp-ftype-light{
  display:none;
}
body:not([data-ds-dark-theme]) .gp-ftype .gp-ftype-dark{
  display:none;
}
body:not([data-ds-dark-theme]) .gp-ftype .gp-ftype-light{
  display:block;
}
.gp-panel .gp-change{
  width:14px;
}
/* The filename ink sits just below the line-box centre; match it optically. */
.gp-panel .gp-row .gp-ftype{
  transform:translateY(1px);
}
.gp-panel .gp-branch{
  height:26px;
  max-width:170px;
  padding:0 6px;
  gap:4px;
  border-radius:6px;
}

/* Graph labels become quiet ink instead of tinted pills. */
.gp-panel .gp-graph-row{
  min-height:36px;
  margin:0;
  padding:0 4px;
  gap:7px;
  border-radius:6px;
}
.gp-panel .gp-graph-row.selected{
  background:var(--gp-accent-soft);
  box-shadow:none;
}
.gp-panel .gp-graph-meta{
  font-size:11.5px;
}
.gp-panel .gp-ref{
  height:18px;
  min-width:0;
  padding:0 2px;
  gap:3px;
  border-radius:0;
  background:transparent;
  color:var(--gp-label-3);
  font-size:11px;
  font-weight:500;
}
.gp-panel .gp-ref.head{
  background:transparent;
  color:var(--gp-accent);
}
.gp-panel .gp-ref.tag{
  background:transparent;
  color:var(--gp-ref-tag);
}
.gp-panel .gp-ref.remote{
  background:transparent;
  color:var(--gp-ref-remote);
}
.gp-panel .gp-ref.compact{
  justify-content:flex-start;
  padding:0 1px;
  gap:2px;
}
.gp-panel .gp-ref svg{
  opacity:.8;
}
/* Menus and confirmation share the host's quiet overlay surface. */
.gp-panel .gp-menu{
  border:.5px solid var(--gp-hairline);
  border-radius:10px;
  background:var(--dsw-specific-menu,var(--gp-surface-3));
  box-shadow:var(--dsw-elevation-panel,0 18px 44px rgba(0,0,0,.42),0 0 0 .5px rgba(0,0,0,.18));
  backdrop-filter:none;
  -webkit-backdrop-filter:none;
}
.gp-panel .gp-menu button{
  height:30px;
  border-radius:6px;
}
.gp-panel .gp-menu button:hover:not(:disabled){
  background:var(--gp-hover);
  color:var(--gp-label);
}
.gp-panel .gp-menu button:hover:not(:disabled) svg{
  color:currentColor;
}
.gp-panel .gp-error,
.gp-panel .gp-toast{
  margin:6px 0 0;
}

/* A wide panel uses the extra width for a second track. */
@container (min-width: 720px){
  .gp-panel .gp-layout{
    display:grid;
    grid-template-columns:minmax(0,.9fr) minmax(0,1.1fr);
    grid-template-rows:minmax(0,1fr);
    align-items:stretch;
  }
  .gp-panel .gp-main{
    grid-column:1;
    min-height:0;
    padding-right:16px;
    border-right:.5px solid var(--gp-hairline);
  }
  .gp-panel .gp-resizer{
    display:none;
  }
  .gp-panel .gp-graph-panel{
    grid-column:2;
    box-sizing:border-box;
    height:auto;
    min-height:0;
    padding-left:16px;
  }
  .gp-panel .gp-changes{
    min-height:0;
  }
}
`

		/* ------------------------------------------------------------------ */
		/* Small utilities                                                    */
		/* ------------------------------------------------------------------ */

		/** Install the stylesheet once per page; the effect removes it on dispose. */
		function installStyles() {
			if (typeof document === 'undefined') return undefined
			const existing = document.querySelector(`style[data-plugin-css=${JSON.stringify(STYLE_ID)}]`)
			if (existing !== null) return undefined
			const tag = document.createElement('style')
			tag.dataset.plugin = 'dsh-git-panel'
			tag.dataset.pluginCss = STYLE_ID
			tag.textContent = CSS
			document.head.appendChild(tag)
			return () => {
				tag.remove()
			}
		}

		/** Resolve the route below the page base so forwarded deployments keep working. */
		function endpointUrl() {
			if (typeof document === 'undefined') return ROUTE
			try {
				return new URL(ROUTE, document.baseURI).href
			} catch {
				return ROUTE
			}
		}

		/** One failure from the Host route, carrying its stable code. */
		class PanelFailure extends Error {
			constructor(code, message, details) {
				super(message)
				this.name = 'PanelFailure'
				this.code = code
				this.details = details
			}
		}

		/**
		 * Call one Host action.
		 * @param {string} action - route action name.
		 * @param {object} payload - action fields (cwd plus action-specific ones).
		 * @param {AbortSignal} [signal] - request signal.
		 * @returns {Promise<object>} the route's value.
		 */
		async function call(action, payload, signal) {
			const response = await fetch(endpointUrl(), {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				credentials: 'same-origin',
				signal,
				body: JSON.stringify({ action, ...payload }),
			})
			if (!response.ok) throw new PanelFailure('http', `HTTP ${response.status}`, { status: response.status })
			const envelope = await response.json()
			if (envelope === null || typeof envelope !== 'object') throw new PanelFailure('bad-payload', '响应格式不正确')
			if (envelope.ok === true) return envelope.value
			const error = envelope.error ?? {}
			throw new PanelFailure(String(error.code ?? 'failed'), String(error.message ?? 'Git 操作失败'), error.details)
		}

		/** Fill `{name}` placeholders; unknown names stay literal. */
		function fill(text, values) {
			return String(text).replace(/\{(\w+)\}/gu, (whole, name) => {
				const value = values === undefined ? undefined : values[name]
				return value === undefined ? whole : String(value)
			})
		}

		/** Split a path into its directory and its node name. */
		function splitPath(path) {
			const index = String(path).lastIndexOf('/')
			if (index === -1) return { dir: '', name: String(path) }
			return { dir: String(path).slice(0, index + 1), name: String(path).slice(index + 1) }
		}

		/**
		 * Navigation params for one row's diff tab.
		 *
		 * The worktree group mixes modified and untracked files, so the row's own
		 * porcelain code decides whether the Host should diff the index or
		 * synthesize an all-additions patch for a file git has never seen.
		 * @param {object} entry - status row.
		 * @param {string} group - section id (`staged | worktree | untracked | conflicts`).
		 * @param {string} [cwd] - repository working directory.
		 * @returns {object} params for the `git-diff` tab.
		 */
		function diffRequestFor(entry, group, cwd) {
			const path = String(entry?.path ?? '')
			const base = typeof cwd === 'string' && cwd !== '' ? { cwd } : {}
			if (group === 'staged') return { path, staged: true, ...base }
			if (group === 'untracked' || entry?.code === '??') return { path, untracked: true, ...base }
			return { path, ...base }
		}

		/**
		 * Navigation params for one commit's diff tab.
		 *
		 * The subject rides along with the hash so the tab chip and the page
		 * header can name the commit immediately, before `git show` answers.
		 * @param {object} commit - graph row commit.
		 * @param {string} [cwd] - repository working directory.
		 * @returns {object} params for the `git-diff` tab.
		 */
		function commitDiffRequest(commit, cwd) {
			const hash = String(commit?.hash ?? '')
			const subject = String(commit?.subject ?? '').trim()
			const base = typeof cwd === 'string' && cwd !== '' ? { cwd } : {}
			return {
				hash,
				...(subject === '' ? {} : { subject }),
				...base,
			}
		}

		/**
		 * The `discard` payload for one row: untracked files are removed, tracked
		 * ones are restored. A staged-new file is handled by the Host, which sees
		 * it as tracked-without-HEAD.
		 * @param {object} entry - status row.
		 * @param {string} group - section id.
		 * @returns {object} request fields.
		 */
		function discardRequestFor(entry, group) {
			const path = String(entry?.path ?? '')
			const untracked = group === 'untracked' || entry?.code === '??'
			return untracked ? { paths: [], untracked: [path] } : { paths: [path] }
		}

		/**
		 * The pending state behind one row's discard confirmation.
		 *
		 * `newFile` names the rows Git can only delete: an untracked file or an
		 * added file that is still absent from HEAD. Copy reads differently for
		 * those rows, because "restore" would be a lie.
		 * @param {object} entry - status row.
		 * @param {string} group - section id.
		 * @returns {object} confirmation state for `ConfirmDialog`.
		 */
		function discardConfirmationFor(entry, group) {
			const request = discardRequestFor(entry, group)
			const newFile = (request.untracked?.length ?? 0) > 0 || entry?.letter === 'A' || entry?.letter === 'U'
			return { kind: 'discardOne', path: String(entry?.path ?? ''), group, newFile, request }
		}

		/** Milliseconds for a unix-seconds, unix-milliseconds or ISO timestamp. */
		function timestampMs(value) {
			if (typeof value === 'number') return value > 1e12 ? value : value * 1000
			return Date.parse(String(value))
		}

		/**
		 * A short, human relative time for a unix-seconds or ISO timestamp.
		 * The third argument is the panel's translator; without one the original
		 * Chinese strings still answer, so the helper stays usable on its own.
		 */
		function relativeTime(value, now = Date.now(), t = undefined) {
			const ms = timestampMs(value)
			if (!Number.isFinite(ms)) return ''
			const seconds = Math.max(0, Math.round((now - ms) / 1000))
			const say = (key, count, fallback) => (typeof t === 'function' ? fill(t(key), { count }) : fallback)
			if (seconds < 60) return say('time.justNow', 0, '刚刚')
			const minutes = Math.max(1, Math.round(seconds / 60))
			if (minutes < 60) {
				return say(minutes === 1 ? 'time.minuteAgo' : 'time.minutesAgo', minutes, `${minutes} 分钟前`)
			}
			const hours = Math.max(1, Math.round(minutes / 60))
			if (hours < 24) {
				return say(hours === 1 ? 'time.hourAgo' : 'time.hoursAgo', hours, `${hours} 小时前`)
			}
			const days = Math.max(1, Math.round(hours / 24))
			if (days < 30) {
				return say(days === 1 ? 'time.dayAgo' : 'time.daysAgo', days, `${days} 天前`)
			}
			const months = Math.max(1, Math.round(days / 30))
			if (months < 12) {
				return say(months === 1 ? 'time.monthAgo' : 'time.monthsAgo', months, `${months} 个月前`)
			}
			const years = Math.max(1, Math.round(months / 12))
			return say(years === 1 ? 'time.yearAgo' : 'time.yearsAgo', years, `${years} 年前`)
		}

		/** Absolute local time for a commit: the long date and minute, no seconds. */
		function absoluteTime(value) {
			const ms = timestampMs(value)
			if (!Number.isFinite(ms)) return String(value ?? '')
			const date = new Date(ms)
			try {
				return date.toLocaleString(undefined, {
					year: 'numeric',
					month: 'long',
					day: 'numeric',
					hour: 'numeric',
					minute: '2-digit',
				})
			} catch {
				return date.toLocaleString()
			}
		}

		/** Machine-readable ISO value for a commit's `<time>` element. */
		function isoTime(value) {
			const ms = timestampMs(value)
			if (!Number.isFinite(ms)) return undefined
			try {
				return new Date(ms).toISOString()
			} catch {
				return undefined
			}
		}

		/** Collapse one commit's file rows into the three figures the hover card shows. */
		function commitStats(files) {
			const list = Array.isArray(files) ? files : []
			let additions = 0
			let deletions = 0
			for (const file of list) {
				const add = Number(file?.additions)
				const del = Number(file?.deletions)
				if (Number.isFinite(add)) additions += add
				if (Number.isFinite(del)) deletions += del
			}
			return { files: list.length, additions, deletions }
		}

		/**
		 * Resolve one copy attempt to the state the hover card shows: any rejection
		 * (an insecure page, a denied clipboard) becomes `failed` rather than
		 * pretending the full hash was copied.
		 */
		function attemptCopy(onCopy, commit) {
			if (typeof onCopy !== 'function') return Promise.resolve('failed')
			return Promise.resolve()
				.then(() => onCopy(commit))
				.then(
					() => 'copied',
					() => 'failed',
				)
		}

		/**
		 * Whether keyboard focus is holding a hover card open: on its row or inside
		 * the card. A mouse click focuses the copy button without `:focus-visible`,
		 * so that case still closes when the pointer leaves.
		 */
		function focusHoldsTip(row) {
			if (typeof document === 'undefined') return false
			const active = document.activeElement
			if (active === null || active === undefined) return false
			const inCard = typeof active.closest === 'function' && active.closest('.gp-commit-tip') !== null
			if (!inCard && active !== row) return false
			try {
				return typeof active.matches === 'function' && active.matches(':focus-visible')
			} catch {
				return false
			}
		}

		/** Browser viewport; the fallback keeps the pure placement helper deterministic. */
		function viewportSize() {
			const width = typeof window === 'undefined' ? 1280 : Number(window.innerWidth) || 1280
			const height = typeof window === 'undefined' ? 800 : Number(window.innerHeight) || 800
			return { width, height }
		}

		/**
		 * Place the hover card beside one graph row.
		 *
		 * The card opens on the roomy side of the row first — left toward the
		 * editor for the end-side panel, then right — with its top on the row's
		 * top. A window too narrow for that falls back to below / above, using the
		 * measured card height to pick the roomier side; the result always clamps
		 * inside the window margin, so a long message still lands on-screen.
		 */
		function commitTipPosition(anchor, size, viewport) {
			const margin = COMMIT_TIP_MARGIN
			const gap = COMMIT_TIP_GAP
			const viewportWidth = Math.max(Number(viewport?.width) || 0, 1)
			const viewportHeight = Math.max(Number(viewport?.height) || 0, 1)
			const anchorLeft = Number.isFinite(anchor?.left) ? anchor.left : 0
			const anchorRight = Number.isFinite(anchor?.right) ? anchor.right : anchorLeft
			const anchorTop = Number.isFinite(anchor?.top) ? anchor.top : 0
			const anchorBottom = Number.isFinite(anchor?.bottom) ? anchor.bottom : anchorTop
			const width = Math.max(
				1,
				Math.min(Number(size?.width) > 0 ? Number(size.width) : COMMIT_TIP_WIDTH, viewportWidth - margin * 2),
			)
			const height = Math.max(1, Number(size?.height) > 0 ? Number(size.height) : COMMIT_TIP_HEIGHT_ESTIMATE)
			/*
			 * The full-width card opens beside the row first, toward the editor and
			 * away from the end-side Git panel, so it does not cover the neighbouring
			 * commits. Only a window too narrow for that falls back to below / above
			 * the row, with its right edge still riding the row's right edge.
			 */
			const leftRoom = anchorLeft - gap - margin
			const rightRoom = viewportWidth - margin - anchorRight - gap
			const belowTop = anchorBottom + gap
			const aboveBottom = anchorTop - gap
			const belowRoom = viewportHeight - margin - belowTop
			const aboveRoom = aboveBottom - margin
			let side
			if (width <= leftRoom) side = 'left'
			else if (width <= rightRoom) side = 'right'
			else if (height <= belowRoom) side = 'below'
			else if (height <= aboveRoom) side = 'above'
			else side = belowRoom >= aboveRoom ? 'below' : 'above'
			let left
			let top
			if (side === 'left') {
				left = anchorLeft - gap - width
				top = anchorTop
			} else if (side === 'right') {
				left = anchorRight + gap
				top = anchorTop
			} else {
				left = anchorRight - width
				top = side === 'below' ? belowTop : aboveBottom - height
			}
			left = Math.max(margin, Math.min(left, viewportWidth - margin - width))
			top = Math.max(margin, Math.min(top, viewportHeight - margin - height))
			return { left: Math.round(left), top: Math.round(top), side }
		}

		/**
		 * Build the `dsh-resource://file/...` address of one repository file.
		 * An absolute path keeps working when the repository root differs from the
		 * Session's workspace root.
		 * @param {string} sessionId - Session opening the file.
		 * @param {string} root - repository top level.
		 * @param {string} path - repository-relative path.
		 * @returns {string} the address.
		 */
		/**
		 * Pull the conflict block out of a patch; a patch without markers falls
		 * back to its first lines so the quote is never empty.
		 * @param {string} patch - unified diff text.
		 * @returns {string} the quoted lines.
		 */
		/**
		 * Put one quote into the conversation input of a session, appending to what
		 * the user already typed. Falls back to the clipboard when the input cannot
		 * be reached from here.
		 * @param {string} sessionId - session on screen.
		 * @param {string} text - the quote.
		 * @returns {boolean} true when the input took it.
		 */
		function insertIntoComposer(sessionId, text) {
			try {
				const conversation = pluginCtx?.get?.('conversation')
				const sessions = pluginCtx?.get?.('sessions')
				const binding = sessions?.binding?.(sessionId)
				if (conversation?.input !== undefined && binding !== undefined) {
					const shell = conversation.input.shellFor?.(binding)
					const current = typeof shell?.snapshot?.draft === 'string' ? shell.snapshot.draft : ''
					const prompt = current.trim() === '' ? text : `${current.trimEnd()}\n\n${text}`
					if (conversation.input.requestDraftInitialization(binding, { prompt, whenDraftExists: 'replace' }) !== 'blocked') return true
				}
			} catch (failure) {
				// the clipboard below is the fallback
			}
			try {
				navigator.clipboard?.writeText?.(text)
			} catch (failure) {
				// nothing else to do
			}
			return false
		}

		function conflictSnippet(patch) {
			const lines = String(patch ?? '').split('\n')
			const start = lines.findIndex((line) => line.startsWith('<<<<<<<'))
			let end = -1
			for (let index = lines.length - 1; index >= 0; index -= 1) {
				if (lines[index].startsWith('>>>>>>>')) { end = index; break }
			}
			if (start === -1 || end === -1 || end < start) return lines.slice(0, 40).join('\n')
			return lines.slice(start, end + 1).join('\n')
		}

		function fileAddress(sessionId, root, path) {
			const absolute = `${String(root).replace(/[\\/]+$/u, '')}/${path}`.replace(/\\/gu, '/')
			const encodeSegment = (segment) => encodeURIComponent(segment).replace(/%3A/giu, ':')
			const encoded = absolute.split('/').map(encodeSegment).join('/')
			return `dsh-resource://file/session/${encodeSegment(String(sessionId))}/${encoded}`
		}

		/* ------------------------------------------------------------------ */
		/* Patch parsing                                                      */
		/* ------------------------------------------------------------------ */

		/**
		 * Decode a path git quoted. Git escapes unprintable bytes as octal, so a
		 * run of octal escapes is decoded as UTF-8 instead of one byte at a time.
		 * @param {string} raw - the path as git printed it, quotes included.
		 * @returns {string} the plain path.
		 */
		function unquoteGitPath(raw) {
			const text = String(raw ?? '')
			if (text.length < 2 || !text.startsWith('"') || !text.endsWith('"')) return text
			const body = text.slice(1, -1)
			const parts = []
			const bytes = []
			const decoder = typeof TextDecoder === 'function' ? new TextDecoder() : null
			const flush = () => {
				if (bytes.length === 0) return
				parts.push(decoder !== null ? decoder.decode(new Uint8Array(bytes)) : String.fromCharCode(...bytes))
				bytes.length = 0
			}
			for (let index = 0; index < body.length; index += 1) {
				const char = body[index]
				if (char !== '\\') {
					flush()
					parts.push(char)
					continue
				}
				const octal = /^[0-7]{1,3}/u.exec(body.slice(index + 1))
				if (octal !== null) {
					bytes.push(Number.parseInt(octal[0], 8))
					index += octal[0].length
					continue
				}
				const escape = body[index + 1]
				if (escape === undefined) break
				flush()
				parts.push(
					escape === 'n' ? '\n' : escape === 't' ? '\t' : escape === 'r' ? '\r' : escape === 'b' ? '\b' : escape === 'f' ? '\f' : escape,
				)
				index += 1
			}
			flush()
			return parts.join('')
		}

		/**
		 * Split the two paths out of a `diff --git` header.
		 * @param {string} rest - everything after `diff --git `.
		 * @returns {{oldPath: string, newPath: string}} repository-relative paths.
		 */
		function parseGitHeaderPaths(rest) {
			const text = String(rest ?? '').trim()
			const strip = (path) => unquoteGitPath(path).replace(/^[ab]\//u, '')
			const quoted = /^("(?:[^"\\]|\\.)*")\s+("(?:[^"\\]|\\.)*")$/u.exec(text)
			if (quoted !== null) return { oldPath: strip(quoted[1]), newPath: strip(quoted[2]) }
			const split = text.lastIndexOf(' b/')
			if (split > 0) return { oldPath: strip(text.slice(0, split)), newPath: strip(text.slice(split + 1)) }
			return { oldPath: '', newPath: '' }
		}

		/**
		 * Separate the commit message preamble `git show` prints from its patch.
		 * @param {string} patch - output of `git show --format=...`.
		 * @returns {{commit: object|null, patch: string}} the message and the patch.
		 */
		function splitCommitPatch(patch) {
			const text = String(patch ?? '')
			const lines = text.split('\n')
			const start = lines.findIndex((line) => line.startsWith('diff --git '))
			if (start <= 0) return { commit: null, patch: text }
			const head = lines.slice(0, start)
			while (head.length > 0 && head[head.length - 1] === '') head.pop()
			if (head.length < 4 || !/^[0-9a-f]{7,64}$/iu.test(head[0])) return { commit: null, patch: text }
			const author = /^(.*?)\s*<([^>]*)>$/u.exec(head[1] ?? '')
			return {
				commit: {
					hash: head[0],
					author: author === null ? String(head[1] ?? '').trim() : author[1].trim(),
					email: author === null ? '' : author[2],
					date: head[2] ?? '',
					subject: head[3] ?? '',
					body: head.slice(4).join('\n').trim(),
				},
				patch: lines.slice(start).join('\n'),
			}
		}

		/**
		 * Turn one unified diff into renderable rows, tracking both line numbers
		 * and the file each row belongs to. File headers (`diff --git`, `index`,
		 * `---`, `+++`) collapse into one `files` entry instead of becoming noise
		 * rows, which is what lets the page print a sticky header per file.
		 * @param {string} patch - unified diff text.
		 * @param {number} [limit] - row cap; the tail is dropped.
		 * @returns {{rows: object[], files: object[], truncated: boolean, additions: number, deletions: number}} rows, files and totals.
		 */
		function parsePatch(patch, limit = 6000) {
			const rows = []
			const files = []
			let current = null
			let index = -1
			let oldNo = 0
			let newNo = 0
			let truncated = false
			let additions = 0
			let deletions = 0

			const startFile = (fields) => {
				current = { path: '', oldPath: '', status: 'modified', additions: 0, deletions: 0, binary: false, ...fields }
				files.push(current)
				index = files.length - 1
				return current
			}
			const fileForRow = () => (current === null ? startFile({}) : current)

			for (const line of String(patch ?? '').split('\n')) {
				if (rows.length >= limit) {
					truncated = true
					break
				}
				if (line.startsWith('diff --git ')) {
					startFile(parseGitHeaderPaths(line.slice('diff --git '.length)))
					continue
				}
				if (line.startsWith('--- ')) {
					const path = unquoteGitPath(line.slice(4).trim()).replace(/^a\//u, '')
					if (current === null) startFile({ oldPath: path === '/dev/null' ? '' : path })
					if (path === '/dev/null') current.status = 'added'
					else current.oldPath = path
					continue
				}
				if (line.startsWith('+++ ')) {
					const path = unquoteGitPath(line.slice(4).trim()).replace(/^b\//u, '')
					if (current === null) startFile({})
					if (path === '/dev/null') {
						current.status = 'deleted'
						if (current.path === '') current.path = current.oldPath
					} else {
						current.path = path
					}
					continue
				}
				if (line.startsWith('new file mode')) {
					fileForRow().status = 'added'
					continue
				}
				if (line.startsWith('deleted file mode')) {
					fileForRow().status = 'deleted'
					continue
				}
				if (line.startsWith('rename from ')) {
					fileForRow().oldPath = unquoteGitPath(line.slice('rename from '.length).trim())
					current.status = 'renamed'
					continue
				}
				if (line.startsWith('rename to ')) {
					const target = unquoteGitPath(line.slice('rename to '.length).trim())
					fileForRow()
					if (target !== '') current.path = target
					current.status = 'renamed'
					continue
				}
				if (
					line.startsWith('index ') ||
					line.startsWith('similarity index') ||
					line.startsWith('dissimilarity index') ||
					line.startsWith('old mode') ||
					line.startsWith('new mode') ||
					line.startsWith('copy from ') ||
					line.startsWith('copy to ')
				) {
					continue
				}
				if (line.startsWith('Binary files') || line.startsWith('GIT binary patch') || line.startsWith('literal ')) {
					fileForRow().binary = true
					continue
				}
				if (line.startsWith('\\')) continue
				if (line.startsWith('@@')) {
					fileForRow()
					const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@\s?(.*)$/u.exec(line)
					if (match !== null) {
						oldNo = Number.parseInt(match[1], 10)
						newNo = Number.parseInt(match[3], 10)
					}
					rows.push({
						kind: 'hunk',
						text: line,
						section: match === null ? '' : match[5],
						range:
							match === null
								? null
								: {
										oldStart: Number.parseInt(match[1], 10),
										oldCount: match[2] === undefined ? 1 : Number.parseInt(match[2], 10),
										newStart: Number.parseInt(match[3], 10),
										newCount: match[4] === undefined ? 1 : Number.parseInt(match[4], 10),
									},
						oldNo: '',
						newNo: '',
						file: index,
					})
					continue
				}
				if (line.startsWith('+')) {
					additions += 1
					fileForRow().additions += 1
					rows.push({ kind: 'add', text: line.slice(1), oldNo: '', newNo, file: index })
					newNo += 1
					continue
				}
				if (line.startsWith('-')) {
					deletions += 1
					fileForRow().deletions += 1
					rows.push({ kind: 'del', text: line.slice(1), oldNo, newNo: '', file: index })
					oldNo += 1
					continue
				}
				if (line.startsWith(' ')) {
					fileForRow()
					rows.push({ kind: 'context', text: line.slice(1), oldNo, newNo, file: index })
					oldNo += 1
					newNo += 1
					continue
				}
				if (line === '') continue
				fileForRow()
				rows.push({ kind: 'context', text: line, oldNo: '', newNo: '', file: index })
			}
			return { rows, files, truncated, additions, deletions }
		}

		/**
		 * The character range that differs between a deleted line and the added
		 * line it was edited into. Equal prefixes and suffixes are left alone; only
		 * what actually moved gets the stronger wash.
		 * @param {string} oldText - the deleted line.
		 * @param {string} newText - the added line.
		 * @returns {{old: number[], new: number[]}|null} half-open ranges, or null.
		 */
		function wordDiff(oldText, newText) {
			const before = String(oldText ?? '')
			const after = String(newText ?? '')
			if (before === after || before.length > 4000 || after.length > 4000) return null
			let start = 0
			const shortest = Math.min(before.length, after.length)
			while (start < shortest && before[start] === after[start]) start += 1
			let beforeEnd = before.length
			let afterEnd = after.length
			while (beforeEnd > start && afterEnd > start && before[beforeEnd - 1] === after[afterEnd - 1]) {
				beforeEnd -= 1
				afterEnd -= 1
			}
			// Only whitespace in common is not an anchor: two unrelated lines that
			// happen to share indentation must not get a full-line wash.
			const anchored =
				/[^\s]/u.test(before.slice(0, start)) ||
				/[^\s]/u.test(before.slice(beforeEnd)) ||
				/[^\s]/u.test(after.slice(afterEnd))
			if (!anchored) return null
			while (start < beforeEnd && start < afterEnd && /\s/u.test(before[start]) && /\s/u.test(after[start])) {
				start += 1
			}
			while (beforeEnd > start && afterEnd > start && /\s/u.test(before[beforeEnd - 1]) && /\s/u.test(after[afterEnd - 1])) {
				beforeEnd -= 1
				afterEnd -= 1
			}
			if (start >= beforeEnd && start >= afterEnd) return null
			return { old: [start, beforeEnd], new: [start, afterEnd] }
		}

		/** Extensions grouped by the colouring family below; first match wins. */
		const LANGUAGE_EXTENSIONS = {
			js: ['js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'mts', 'cts'],
			json: ['json', 'jsonc', 'json5', 'webmanifest'],
			css: ['css', 'scss', 'sass', 'less', 'styl'],
			html: ['html', 'htm', 'xhtml', 'xml', 'svg', 'vue', 'svelte'],
			md: ['md', 'markdown', 'mdx'],
			py: ['py', 'pyi', 'pyw'],
			sh: ['sh', 'bash', 'zsh', 'fish', 'ksh'],
			yaml: ['yml', 'yaml'],
			sql: ['sql'],
			go: ['go'],
			rust: ['rs'],
			java: ['java', 'kt', 'kts', 'scala'],
			c: ['c', 'h', 'cc', 'cpp', 'cxx', 'hpp', 'hh', 'hxx', 'm', 'mm'],
		}

		/**
		 * The colouring family of a file.
		 * @param {string} path - repository-relative path.
		 * @returns {string} a key of `LANGUAGE_EXTENSIONS`, or `plain`.
		 */
		function languageOf(path) {
			const clean = String(path ?? '').replace(/\\/gu, '/')
			const base = clean.slice(clean.lastIndexOf('/') + 1).toLowerCase()
			const dot = base.lastIndexOf('.')
			if (dot < 0) return 'plain'
			const extension = base.slice(dot + 1)
			for (const [language, extensions] of Object.entries(LANGUAGE_EXTENSIONS)) {
				if (extensions.includes(extension)) return language
			}
			return 'plain'
		}

		/** Keywords per colouring family. */
		const KEYWORDS = {
			js: new Set('as async await break case catch class const continue debugger default delete do else export extends finally for from function get if import in instanceof let new of return set static super switch this throw try typeof var void while with yield'.split(' ')),
			py: new Set('False None True and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield self'.split(' ')),
			sh: new Set('case do done elif else esac fi for function if in local readonly return select then time until while export declare unset shift source set trap'.split(' ')),
			yaml: new Set('true false null yes no on off'.split(' ')),
			sql: new Set('select from where join left right inner outer full on group by order having limit offset insert into values update set delete create table alter drop index view as and or not null is in like between union all distinct case when then else end with returning'.split(' ')),
			go: new Set('package import func return if else for range switch case default break continue var const type struct interface map chan go defer select fallthrough goto'.split(' ')),
			rust: new Set('fn let mut const static struct enum impl trait for while loop match if else return use mod pub crate self super as move ref where async await unsafe extern type dyn'.split(' ')),
			java: new Set('public private protected class interface extends implements new return if else for while do switch case break continue static final void int long double float boolean char import package try catch finally throw throws this super null true false'.split(' ')),
			c: new Set('include define ifdef ifndef endif int char void long short float double struct union enum typedef static const return if else for while do switch case break continue goto sizeof unsigned signed extern volatile register'.split(' ')),
		}

		/**
		 * Colour one line. State carries block comments, HTML comments and code
		 * fences across lines, so a multi-line construct keeps its colour.
		 * @param {string} text - one line, without its diff prefix.
		 * @param {string} language - family from `languageOf`.
		 * @param {object} [state] - carry-over state from the previous line.
		 * @returns {{tokens: object[], state: object}} coloured segments and the next state.
		 */
		function tokenizeLine(text, language = 'plain', state = undefined) {
			const source = String(text ?? '')
			if (source === '') return { tokens: [], state: { ...(state ?? {}) } }
			if (language === 'json') return tokenizeJson(source)
			if (language === 'css') return tokenizeCss(source, state)
			if (language === 'html') return tokenizeHtml(source, state)
			if (language === 'md') return tokenizeMarkdown(source, state)
			if (language === 'yaml') return tokenizeYaml(source, state)
			return scanCode(source, language, state)
		}

		/** Generic C-like scanner: comments, strings, keywords, calls and numbers. */
		function scanCode(text, language, state) {
			const source = String(text)
			const keywords = KEYWORDS[language] ?? KEYWORDS.js
			const hashComments = language === 'py' || language === 'sh' || language === 'yaml'
			const slashComments = language === 'js' || language === 'c' || language === 'go' || language === 'rust' || language === 'java'
			const blockComments = language !== 'py' && language !== 'sh' && language !== 'yaml'
			const dollarVars = language === 'sh'
			const tokens = []
			let block = state?.block === true
			let index = 0
			let plain = 0
			const flush = (upTo) => {
				if (upTo > plain) tokens.push({ text: source.slice(plain, upTo), cls: '' })
			}
			if (block) {
				const end = source.indexOf('*/')
				if (end === -1) return { tokens: [{ text: source, cls: 'comment' }], state: { block: true } }
				tokens.push({ text: source.slice(0, end + 2), cls: 'comment' })
				index = end + 2
				plain = index
				block = false
			}
			while (index < source.length) {
				const char = source[index]
				const next = source[index + 1]
				if (blockComments && char === '/' && next === '*') {
					flush(index)
					const end = source.indexOf('*/', index + 2)
					if (end === -1) {
						tokens.push({ text: source.slice(index), cls: 'comment' })
						return { tokens, state: { block: true } }
					}
					tokens.push({ text: source.slice(index, end + 2), cls: 'comment' })
					index = end + 2
					plain = index
					continue
				}
				if (slashComments && char === '/' && next === '/') {
					flush(index)
					tokens.push({ text: source.slice(index), cls: 'comment' })
					return { tokens, state: { block: false } }
				}
				if (language === 'sql' && char === '-' && next === '-') {
					flush(index)
					tokens.push({ text: source.slice(index), cls: 'comment' })
					return { tokens, state: { block: false } }
				}
				if (hashComments && char === '#') {
					flush(index)
					tokens.push({ text: source.slice(index), cls: 'comment' })
					return { tokens, state: { block: false } }
				}
				if (dollarVars && char === '$' && next !== undefined && /[A-Za-z_{]/u.test(next)) {
					const variable = /^\$\{[^}]*\}|^\$[A-Za-z_][\w]*/u.exec(source.slice(index))
					if (variable !== null) {
						flush(index)
						tokens.push({ text: variable[0], cls: 'type' })
						index += variable[0].length
						plain = index
						continue
					}
				}
				if (char === '"' || char === "'" || (char === '`' && language === 'js')) {
					flush(index)
					let cursor = index + 1
					while (cursor < source.length) {
						if (source[cursor] === '\\') {
							cursor += 2
							continue
						}
						if (source[cursor] === char) {
							cursor += 1
							break
						}
						cursor += 1
					}
					const end = Math.min(cursor, source.length)
					tokens.push({ text: source.slice(index, end), cls: 'string' })
					index = end
					plain = index
					continue
				}
				if (/[A-Za-z_$]/u.test(char) && !/[\w$]/u.test(source[index - 1] ?? '')) {
					const word = /^[A-Za-z_$][\w$]*/u.exec(source.slice(index))[0]
					const remainder = source.slice(index + word.length)
					const isCall = /^\s*\(/u.test(remainder)
					const isType = language === 'js' && /^[A-Z][A-Za-z0-9_$]*$/u.test(word)
					const cls = keywords.has(word) ? 'keyword' : isCall ? 'func' : isType ? 'type' : ''
					if (cls !== '') {
						flush(index)
						tokens.push({ text: word, cls })
						plain = index + word.length
					}
					index += word.length
					continue
				}
				if (/[0-9]/u.test(char) && !/[\w$]/u.test(source[index - 1] ?? '')) {
					const number = /^(?:0[xX][\da-fA-F]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/u.exec(source.slice(index))
					if (number !== null) {
						flush(index)
						tokens.push({ text: number[0], cls: 'number' })
						index += number[0].length
						plain = index
						continue
					}
				}
				index += 1
			}
			flush(source.length)
			return { tokens, state: { block: false } }
		}

		/** JSON: keys, strings, numbers and the three literals. */
		function tokenizeJson(text) {
			const source = String(text)
			const tokens = []
			let index = 0
			let plain = 0
			const flush = (upTo) => {
				if (upTo > plain) tokens.push({ text: source.slice(plain, upTo), cls: '' })
			}
			while (index < source.length) {
				const char = source[index]
				if (char === '"') {
					let cursor = index + 1
					while (cursor < source.length) {
						if (source[cursor] === '\\') cursor += 2
						else if (source[cursor] === '"') {
							cursor += 1
							break
						} else cursor += 1
					}
					const end = Math.min(cursor, source.length)
					flush(index)
					tokens.push({ text: source.slice(index, end), cls: /^\s*:/u.test(source.slice(end)) ? 'key' : 'string' })
					index = end
					plain = index
					continue
				}
				if (/[0-9-]/u.test(char) && (index === 0 || /[\s:,[{]/u.test(source[index - 1]))) {
					const number = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/u.exec(source.slice(index))
					if (number !== null) {
						flush(index)
						tokens.push({ text: number[0], cls: 'number' })
						index += number[0].length
						plain = index
						continue
					}
				}
				if (/[A-Za-z]/u.test(char)) {
					const word = /^[A-Za-z]+/u.exec(source.slice(index))[0]
					if (word === 'true' || word === 'false' || word === 'null') {
						flush(index)
						tokens.push({ text: word, cls: 'keyword' })
						index += word.length
						plain = index
						continue
					}
				}
				index += 1
			}
			flush(source.length)
			return { tokens, state: {} }
		}

		/** CSS: selectors stay plain; properties, values and at-rules get colour. */
		function tokenizeCss(text, state) {
			const source = String(text)
			const tokens = []
			let index = 0
			let plain = 0
			let blocked = state?.block === true
			const flush = (upTo) => {
				if (upTo > plain) tokens.push({ text: source.slice(plain, upTo), cls: '' })
			}
			if (blocked) {
				const end = source.indexOf('*/')
				if (end === -1) return { tokens: [{ text: source, cls: 'comment' }], state: { block: true } }
				tokens.push({ text: source.slice(0, end + 2), cls: 'comment' })
				index = end + 2
				plain = index
				blocked = false
			}
			// Only a line that starts fresh can open with a declaration; a line that
			// began inside a block comment above must not repeat its own prefix.
			const property = index === 0 ? /^(\s*)(--?[A-Za-z_][\w-]*|[A-Za-z_][\w-]*)(\s*:)/u.exec(source) : null
			if (property !== null) {
				tokens.push({ text: property[1], cls: '' })
				tokens.push({ text: property[2], cls: 'key' })
				tokens.push({ text: property[3], cls: '' })
				index = property[0].length
				plain = index
			}
			while (index < source.length) {
				const char = source[index]
				const next = source[index + 1]
				if (char === '/' && next === '*') {
					flush(index)
					const end = source.indexOf('*/', index + 2)
					if (end === -1) {
						tokens.push({ text: source.slice(index), cls: 'comment' })
						return { tokens, state: { block: true } }
					}
					tokens.push({ text: source.slice(index, end + 2), cls: 'comment' })
					index = end + 2
					plain = index
					continue
				}
				if (char === '"' || char === "'") {
					flush(index)
					let cursor = index + 1
					while (cursor < source.length) {
						if (source[cursor] === '\\') cursor += 2
						else if (source[cursor] === char) {
							cursor += 1
							break
						} else cursor += 1
					}
					const end = Math.min(cursor, source.length)
					tokens.push({ text: source.slice(index, end), cls: 'string' })
					index = end
					plain = index
					continue
				}
				if (char === '@') {
					const at = /^@[A-Za-z-]+/u.exec(source.slice(index))
					if (at !== null) {
						flush(index)
						tokens.push({ text: at[0], cls: 'keyword' })
						index += at[0].length
						plain = index
						continue
					}
				}
				if (char === '!' && source.startsWith('!important', index)) {
					flush(index)
					tokens.push({ text: '!important', cls: 'keyword' })
					index += '!important'.length
					plain = index
					continue
				}
				if (char === '#') {
					const hex = /^#[\da-fA-F]{3,8}/u.exec(source.slice(index))
					if (hex !== null) {
						flush(index)
						tokens.push({ text: hex[0], cls: 'number' })
						index += hex[0].length
						plain = index
						continue
					}
				}
				if (/[0-9]/u.test(char) && !/[\w$]/u.test(source[index - 1] ?? '')) {
					const number = /^\d*\.?\d+(?:[a-zA-Z%]+)?/u.exec(source.slice(index))
					if (number !== null) {
						flush(index)
						tokens.push({ text: number[0], cls: 'number' })
						index += number[0].length
						plain = index
						continue
					}
				}
				index += 1
			}
			flush(source.length)
			return { tokens, state: { block: false } }
		}

		/** HTML/XML: tags, attribute names and their values. */
		function tokenizeHtml(text, state) {
			const source = String(text)
			const tokens = []
			let index = 0
			let plain = 0
			let inComment = state?.comment === true
			const flush = (upTo) => {
				if (upTo > plain) tokens.push({ text: source.slice(plain, upTo), cls: '' })
			}
			if (inComment) {
				const end = source.indexOf('-->')
				if (end === -1) return { tokens: [{ text: source, cls: 'comment' }], state: { comment: true } }
				tokens.push({ text: source.slice(0, end + 3), cls: 'comment' })
				index = end + 3
				plain = index
				inComment = false
			}
			while (index < source.length) {
				if (source.startsWith('<!--', index)) {
					flush(index)
					const end = source.indexOf('-->', index + 4)
					if (end === -1) {
						tokens.push({ text: source.slice(index), cls: 'comment' })
						return { tokens, state: { comment: true } }
					}
					tokens.push({ text: source.slice(index, end + 3), cls: 'comment' })
					index = end + 3
					plain = index
					continue
				}
				if (source[index] === '<' && /[A-Za-z/!]/u.test(source[index + 1] ?? '')) {
					flush(index)
					let cursor = index + (source[index + 1] === '/' ? 2 : 1)
					const name = /^[A-Za-z][\w:-]*/u.exec(source.slice(cursor))
					tokens.push({ text: source.slice(index, cursor), cls: '' })
					if (name !== null) {
						tokens.push({ text: name[0], cls: 'tag' })
						cursor += name[0].length
					}
					while (cursor < source.length && source[cursor] !== '>') {
						const attribute = /^\s+[A-Za-z_:][\w:.-]*/u.exec(source.slice(cursor))
						if (attribute !== null) {
							const gap = /^(\s+)([A-Za-z_:][\w:.-]*)/u.exec(attribute[0])
							if (gap !== null) {
								tokens.push({ text: gap[1], cls: '' })
								tokens.push({ text: gap[2], cls: 'attr' })
							}
							cursor += attribute[0].length
							continue
						}
						const quote = source[cursor]
						if (quote === '"' || quote === "'") {
							let endQuote = cursor + 1
							while (endQuote < source.length && source[endQuote] !== quote) endQuote += 1
							endQuote = Math.min(endQuote + 1, source.length)
							tokens.push({ text: source.slice(cursor, endQuote), cls: 'string' })
							cursor = endQuote
							continue
						}
						tokens.push({ text: source[cursor], cls: '' })
						cursor += 1
					}
					if (cursor < source.length) {
						tokens.push({ text: '>', cls: '' })
						cursor += 1
					}
					index = cursor
					plain = index
					continue
				}
				index += 1
			}
			flush(source.length)
			return { tokens, state: { comment: false } }
		}

		/** Markdown: headings, fenced blocks and inline code. */
		function tokenizeMarkdown(text, state) {
			const source = String(text)
			if (state?.fence === true) {
				if (/^\s*```/u.test(source)) return { tokens: [{ text: source, cls: 'comment' }], state: { fence: false } }
				return { tokens: [{ text: source, cls: 'code' }], state: { fence: true } }
			}
			if (/^\s*```/u.test(source)) return { tokens: [{ text: source, cls: 'comment' }], state: { fence: true } }
			if (/^#{1,6}\s/u.test(source)) return { tokens: [{ text: source, cls: 'heading' }], state: { fence: false } }
			const tokens = []
			let index = 0
			const regex = /`[^`]*`/gu
			let match
			while ((match = regex.exec(source)) !== null) {
				if (match.index > index) tokens.push({ text: source.slice(index, match.index), cls: '' })
				tokens.push({ text: match[0], cls: 'code' })
				index = match.index + match[0].length
			}
			if (index < source.length) tokens.push({ text: source.slice(index), cls: '' })
			return { tokens, state: { fence: false } }
		}

		/** YAML: the key before the colon, then the generic scanner for the value. */
		function tokenizeYaml(text, state) {
			const source = String(text)
			const key = /^(\s*(?:-\s+)?)([A-Za-z_$][\w.$-]*)(\s*:)(.*)$/u.exec(source)
			if (key === null) return scanCode(source, 'yaml', state)
			const rest = scanCode(key[4], 'yaml', state)
			return {
				tokens: [{ text: key[1], cls: '' }, { text: key[2], cls: 'key' }, { text: key[3], cls: '' }, ...rest.tokens],
				state: rest.state,
			}
		}

		/**
		 * Five overview blocks, the GitHub way of showing the add/delete mix.
		 * @param {number} additions - added line count.
		 * @param {number} deletions - deleted line count.
		 * @param {number} [count] - number of blocks.
		 * @returns {string[]} `add` / `del` per block.
		 */
		function diffStatBlocks(additions, deletions, count = 5) {
			const adds = Math.max(0, Number(additions) || 0)
			const dels = Math.max(0, Number(deletions) || 0)
			if (adds + dels === 0) return []
			let addBlocks = Math.round((adds / (adds + dels)) * count)
			if (adds > 0 && addBlocks === 0) addBlocks = 1
			if (dels > 0 && addBlocks === count) addBlocks = count - 1
			return Array.from({ length: count }, (_, index) => (index < addBlocks ? 'add' : 'del'))
		}


		/* ------------------------------------------------------------------ */
		/* Graph lanes                                                        */
		/* ------------------------------------------------------------------ */

		/** Colour of one lane, cycling the palette. */
		const laneColor = (index) => LANE_COLORS[((index % LANE_COLORS.length) + LANE_COLORS.length) % LANE_COLORS.length]

		/**
		 * Assign lanes to commits, gitk-style.
		 *
		 * A lane holds the hash it expects next. A commit takes the lane already
		 * waiting for it (or opens one), leaves its first parent there, and puts any
		 * further parent into a free lane. The result is what the SVG needs: the
		 * lane of every row, and the edges crossing it.
		 * @param {object[]} commits - commits in git's order.
		 * @returns {{rows: object[], laneCount: number}} laid-out rows.
		 */
		function layoutGraph(commits) {
			const rows = []
			let lanes = []
			/**
			 * Palette colour of each lane's *lineage*, parallel to `lanes`.
			 *
			 * Colour used to be `laneColor(index)`, i.e. a function of the lane
			 * number. Since lanes compact when a branch ends, one branch changed
			 * colour mid-line (measured: 0.44–1.36% of edges), and two branches that
			 * reached the same index shared a colour. Keeping the colour with the
			 * lane slot instead makes it follow the branch and survive compaction.
			 */
			let colors = []
			let colorSeq = 0
			let laneCount = 0
			const takeColor = () => LANE_COLORS[colorSeq++ % LANE_COLORS.length]

			for (const commit of commits) {
				let index = lanes.indexOf(commit.hash)
				// A commit that a lane already waits for is drawn with an incoming
				// segment from the top of the row; one that opens a new lane is not,
				// or every graph would start with a line running into nowhere.
				const arrived = index !== -1
				if (index === -1) {
					index = lanes.length
					lanes = lanes.concat([commit.hash])
					colors = colors.concat([takeColor()])
				}
				const before = lanes
				const beforeColors = colors
				const next = before.slice()
				const nextColors = beforeColors.slice()
				const firstParent = commit.parents.length > 0 ? commit.parents[0] : null
				// A first parent that another lane already waits for must not open a
				// second lane for the same hash: duplicates gave one commit two lines
				// in two colours, and `after.indexOf` then resolved to the wrong one.
				next[index] = firstParent !== null && next.some((hash, lane) => lane !== index && hash === firstParent) ? null : firstParent
				for (const parent of commit.parents.slice(1)) {
					if (next.includes(parent)) continue
					const free = next.indexOf(null)
					if (free === -1) {
						next.push(parent)
						nextColors.push(takeColor())
					} else {
						next[free] = parent
						nextColors[free] = takeColor()
					}
				}
				// Nulls compact, and the colours compact with them.
				const after = []
				const afterColors = []
				for (let lane = 0; lane < next.length; lane += 1) {
					if (next[lane] === null) continue
					after.push(next[lane])
					afterColors.push(nextColors[lane])
				}

				const edges = []
				// Lanes that merely pass through this row keep their line; when a
				// previous row reordered them, the target is where they now sit.
				for (let lane = 0; lane < before.length; lane += 1) {
					if (lane === index) continue
					const target = after.indexOf(before[lane])
					if (target === -1) continue
					edges.push({ from: lane, to: target, color: beforeColors[lane], commitEdge: false, hash: before[lane] })
				}
				for (const parent of commit.parents) {
					const target = after.indexOf(parent)
					if (target === -1) continue
					// Take the colour of the lane the parent lands in, not the merge's
					// own: a fan-out then splits into branch colours on this row instead
					// of staying one colour until the next row.
					edges.push({ from: index, to: target, color: afterColors[target] ?? beforeColors[index], commitEdge: true, hash: parent })
				}

				laneCount = Math.max(laneCount, before.length, after.length)
				const current = Array.isArray(commit.refs) && commit.refs.some((ref) => ref.kind === 'head')
				rows.push({ commit, lane: index, color: beforeColors[index], current, arrived, edges })
				lanes = after
				colors = afterColors
			}
			return { rows, laneCount }
		}

		/* ------------------------------------------------------------------ */
		/* Icons                                                              */
		/* ------------------------------------------------------------------ */

		/**
		 * Lucide-style glyphs: one 24px canvas, 2px round stroke, so every icon in
		 * the panel has the same optical weight at whatever size the CSS gives it.
		 */
		const lucideProps = {
			viewBox: '0 0 24 24',
			fill: 'none',
			stroke: 'currentColor',
			strokeWidth: 2,
			strokeLinecap: 'round',
			strokeLinejoin: 'round',
			'aria-hidden': 'true',
			focusable: 'false',
		}
		/** One icon on the shared 24px canvas. */
		const lucide = (size, ...children) => h('svg', { ...lucideProps, width: size, height: size }, ...children)

		const BranchIcon = (props) =>
			lucide(
				props?.size ?? 14,
				h('line', { x1: 6, x2: 6, y1: 3, y2: 15 }),
				h('circle', { cx: 18, cy: 6, r: 3 }),
				h('circle', { cx: 6, cy: 18, r: 3 }),
				h('path', { d: 'M18 9a9 9 0 0 1-9 9' }),
			)
		/** Linked checkouts of one repository: a stack of two worktrees. */
		const WorktreeIcon = (props) =>
			lucide(
				props?.size ?? 14,
				h('rect', { x: 3, y: 6, width: 11, height: 14, rx: 2 }),
				h('rect', { x: 10, y: 3, width: 11, height: 14, rx: 2 }),
				h('path', { d: 'M6 11h5M6 15h5' }),
			)
		const ChevronIcon = (props) => h('svg', { ...lucideProps, width: 12, height: 12, className: props?.className }, h('path', { d: 'm9 18 6-6-6-6' }))
		const RefreshIcon = () =>
			lucide(
				16,
				h('path', { d: 'M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8' }),
				h('path', { d: 'M21 3v5h-5' }),
				h('path', { d: 'M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16' }),
				h('path', { d: 'M8 16H3v5' }),
			)
		/** Two arrows in a loop: fetch + pull + push, one verb (Lucide repeat). */
		const SyncIcon = () =>
			lucide(
				16,
				h('path', { d: 'm17 2 4 4-4 4' }),
				h('path', { d: 'M3 11v-1a4 4 0 0 1 4-4h14' }),
				h('path', { d: 'm7 22-4-4 4-4' }),
				h('path', { d: 'M21 13v1a4 4 0 0 1-4 4H3' }),
			)
		/** The graph's refs filter: a lane that forks. */
		const GraphRefsIcon = () =>
			lucide(
				16,
				h('circle', { cx: 12, cy: 18, r: 3 }),
				h('circle', { cx: 6, cy: 6, r: 3 }),
				h('circle', { cx: 18, cy: 6, r: 3 }),
				h('path', { d: 'M18 9v2c0 .6-.4 1-1 1H7c-.6 0-1-.4-1-1V9' }),
				h('path', { d: 'M12 12v3' }),
			)
		const PlusIcon = () => lucide(16, h('path', { d: 'M5 12h14' }), h('path', { d: 'M12 5v14' }))
		const MinusIcon = () => lucide(16, h('path', { d: 'M5 12h14' }))
		const UndoIcon = () => lucide(16, h('path', { d: 'M9 14 4 9l5-5' }), h('path', { d: 'M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5v0a5.5 5.5 0 0 1-5.5 5.5H11' }))
		const DiffIcon = () => lucide(16, h('path', { d: 'M12 3v14' }), h('path', { d: 'M5 10h14' }), h('path', { d: 'M5 21h14' }))
		const FileIcon = () =>
			lucide(
				16,
				h('path', { d: 'M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z' }),
				h('path', { d: 'M14 2v4a2 2 0 0 0 2 2h4' }),
			)
		const TrashIcon = () =>
			lucide(
				16,
				h('path', { d: 'M3 6h18' }),
				h('path', { d: 'M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6' }),
				h('path', { d: 'M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2' }),
				h('line', { x1: 10, x2: 10, y1: 11, y2: 17 }),
				h('line', { x1: 14, x2: 14, y1: 11, y2: 17 }),
			)
		const CloudIcon = () => lucide(16, h('path', { d: 'M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z' }))
		/** The checked-out ref: a target, the glyph Cursor puts on HEAD's label. */
		const TargetIcon = () => lucide(16, h('circle', { cx: 12, cy: 12, r: 10 }), h('circle', { cx: 12, cy: 12, r: 1 }))
		const TagIcon = () =>
			lucide(
				16,
				h('path', { d: 'M12.586 2.586A2 2 0 0 0 11.172 2H4a2 2 0 0 0-2 2v7.172a2 2 0 0 0 .586 1.414l8.704 8.704a2.426 2.426 0 0 0 3.42 0l6.58-6.58a2.426 2.426 0 0 0 0-3.42z' }),
				h('circle', { cx: 7.5, cy: 7.5, r: 0.5, fill: 'currentColor' }),
			)
		const CaretIcon = () => lucide(12, h('path', { d: 'M20 6 9 17l-5-5' }))
		const CopyIcon = () =>
			lucide(
				16,
				h('rect', { width: 14, height: 14, x: 8, y: 8, rx: 2, ry: 2 }),
				h('path', { d: 'M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2' }),
			)
		const CheckIcon = () => lucide(16, h('path', { d: 'M20 6 9 17l-5-5' }))
		/** The author mark of a commit: Lucide's round user, as the reference card uses. */
		const UserIcon = (props) =>
			lucide(
				props?.size ?? 12,
				h('path', { d: 'M18 20a6 6 0 0 0-12 0' }),
				h('circle', { cx: 12, cy: 10, r: 4 }),
				h('circle', { cx: 12, cy: 12, r: 10 }),
			)
		/** The commit clock, beside its relative and absolute time. */
		const ClockIcon = (props) =>
			lucide(
				props?.size ?? 12,
				h('circle', { cx: 12, cy: 12, r: 10 }),
				h('path', { d: 'M12 6v6l4 2' }),
			)
		/** A ringed check: the clean work tree state, not a transient toast. */
		const SuccessIcon = () => lucide(28, h('circle', { cx: 12, cy: 12, r: 10 }), h('path', { d: 'm9 12 2 2 4-4' }))
		const ImageIcon = () =>
			lucide(
				16,
				h('rect', { width: 18, height: 18, x: 3, y: 3, rx: 2, ry: 2 }),
				h('circle', { cx: 9, cy: 9, r: 2 }),
				h('path', { d: 'm21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21' }),
			)
		/** Route-error marker; a Lucide warning triangle. */
		const ChangeConflictIcon = () =>
			lucide(
				16,
				h('path', { d: 'm21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z' }),
				h('path', { d: 'M12 9v4' }),
				h('path', { d: 'M12 17h.01' }),
			)
		const ChatIcon = () => lucide(16, h('path', { d: 'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z' }))
		const SparkleIcon = () =>
			lucide(
				16,
				h('path', { d: 'M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z' }),
				h('path', { d: 'M20 3v4' }),
				h('path', { d: 'M22 5h-4' }),
				h('path', { d: 'M4 17v2' }),
				h('path', { d: 'M5 18H3' }),
			)

		/**
		 * Which icon a path gets.
		 *
		 * The tables are generated from VSCode Icons (vscode-icons): an exact
		 * filename wins (`package.json` gets the npm icon, not the JSON one),
		 * then the longest dotted suffix (`foo.d.ts` tries `d.ts` before `ts`),
		 * then the generic page.
		 * @param {string} path - repository-relative path.
		 * @returns {string} icon name known to `FILE_ICON_SVGS`.
		 */
		function fileIconFor(path) {
			const clean = String(path ?? '').replace(/\\/gu, '/')
			const base = clean.slice(clean.lastIndexOf('/') + 1).toLowerCase()
			if (base === '') return 'file'
			const byName = FILE_ICON_BY_NAME[base]
			if (byName !== undefined) return byName
			let dot = base.indexOf('.', 1)
			while (dot !== -1) {
				const byExtension = FILE_ICON_BY_EXTENSION[base.slice(dot + 1)]
				if (byExtension !== undefined) return byExtension
				dot = base.indexOf('.', dot + 1)
			}
			return 'file'
		}

		/** The file-type icon; the change chip sits on the right. */
		function FileTypeIcon({ path }) {
			const name = fileIconFor(path)
			const dark = FILE_ICON_SVGS[name] ?? FILE_ICON_SVGS.file
			const light = FILE_ICON_SVGS_LIGHT[name] ?? dark
			return h(
				'span',
				{ className: 'gp-ftype' },
				h('svg', {
					className: 'gp-ftype-dark',
					viewBox: dark[0],
					width: 16,
					height: 16,
					'aria-hidden': 'true',
					focusable: 'false',
					dangerouslySetInnerHTML: { __html: dark[1] },
				}),
				h('svg', {
					className: 'gp-ftype-light',
					viewBox: light[0],
					width: 16,
					height: 16,
					'aria-hidden': 'true',
					focusable: 'false',
					dangerouslySetInnerHTML: { __html: light[1] },
				}),
			)
		}

		/**
		 * One change kind per status entry.
		 *
		 * Porcelain v2 says "untracked" with `??` and "conflict" with an `u`
		 * record inside the two-letter code; both carry the letter `U`, so the
		 * code decides between them instead of the letter.
		 * @param {object} entry - status row.
		 * @param {string} [group] - section id; the conflicts list forces the alert.
		 * @returns {string} `M A U D R C T CONFLICT`.
		 */
		function changeKindOf(entry, group) {
			if (group === 'conflicts') return 'CONFLICT'
			const code = String(entry?.code ?? '')
			if (code === '??') return 'U'
			const letter = String(entry?.letter ?? '').toUpperCase()
			if (letter === 'U') return 'CONFLICT'
			if (letter === 'A' || letter === 'M' || letter === 'D' || letter === 'R' || letter === 'C' || letter === 'T') return letter
			// Anything else (a mode change on a file already listed as M, or a row
			// built from a commit's name-status) reads as a modification.
			return 'M'
		}

		/**
		 * Image formats the Sidebar's document preview renders in place.
		 *
		 * Wider than "this gets a picture icon": `.psd`, `.tiff`, `.heic` and
		 * friends keep the image icon but would only reach an unsupported page
		 * in the previewer, so their rows keep the diff instead.
		 */
		const PREVIEWABLE_IMAGE = /\.(?:png|jpe?g|gif|webp|bmp|ico|svg)$/iu

		/**
		 * Whether a change row opens the file itself instead of a diff.
		 *
		 * An image has no readable patch — git answers "binary" and the diff tab
		 * only says so. Clicking such a row opens the Sidebar's document preview,
		 * which draws the image in place. A deleted image keeps the diff: the
		 * work-tree file is gone, so there is nothing to draw.
		 * @param {object} entry - status row.
		 * @param {string} [group] - section id.
		 * @returns {boolean} true when the row opens the previewer.
		 */
		function previewsAsImage(entry, group) {
			if (group === 'conflicts') return false
			const path = typeof entry?.path === 'string' ? entry.path : ''
			if (path === '' || PREVIEWABLE_IMAGE.test(path) !== true) return false
			return changeKindOf(entry, group) !== 'D'
		}

		/**
		 * The one-letter badge the Source Control view uses to say *how* a file
		 * changed: `M` modified, `A` added, `U` untracked, `D` deleted, `R`
		 * renamed, `C` copied, `T` type changed, `!` conflicted. Colour carries
		 * the state, not a pill behind it.
		 * @param {object} props - `entry`, the translator, and the section id.
		 * @returns {object} the badge.
		 */
		function ChangeBadge({ entry, t, group }) {
			const kind = changeKindOf(entry, group)
			const key = kind === 'CONFLICT' ? 'change.conflict' : `change.${kind}`
			const renamedFrom = kind === 'R' && typeof entry?.originalPath === 'string' && entry.originalPath !== '' ? entry.originalPath : ''
			const label = renamedFrom === '' ? t(key) : `${t(key)} · ${renamedFrom}`
			const letter = kind === 'CONFLICT' ? '!' : kind
			return h('span', { className: `gp-change ${kind}`, title: label, role: 'img', 'aria-label': label }, letter)
		}

		/* ------------------------------------------------------------------ */
		/* Hooks                                                              */
		/* ------------------------------------------------------------------ */

		/**
		 * The directory a Session is working in now.
		 *
		 * The Session header's `cwd` is the directory the Session was created
		 * in; moving a Session into a linked worktree records a
		 * `workspace-root/change`, which the Host folds into the
		 * `workingDirectory` projection. The summary's `cwd` is only the
		 * fallback for a build/slot that does not supply projections.
		 * @param {string | null | undefined} projected - workingDirectory projection.
		 * @param {string | undefined} fallback - Session summary cwd.
		 * @returns {string | undefined} absolute cwd.
		 */
		function sessionCwdOf(projected, fallback) {
			if (typeof projected === 'string' && projected !== '') return projected
			if (typeof fallback === 'string' && fallback !== '') return fallback
			return undefined
		}

		/**
		 * Read the Session's current working directory.
		 *
		 * Both hooks are called every render when the slot supplies them: the
		 * projection is the current checkout, the summary is the fallback.
		 * @param {Function | undefined} useProjection - session projection hook.
		 * @param {Function} useSessions - session list selector hook from the slot.
		 * @param {string} sessionId - Session on screen.
		 * @returns {string | undefined} absolute cwd.
		 */
		function useSessionCwd(useProjection, useSessions, sessionId) {
			const projected = typeof useProjection === 'function' ? useProjection('workingDirectory') : undefined
			const select = useSessions((sessions) => {
				const entry = sessions?.byId?.[sessionId]
				return entry?.cwd
			})
			return sessionCwdOf(projected, select)
		}

		/**
		 * Poll one Host action while the panel is visible.
		 * @param {string | undefined} cwd - repository directory.
		 * @param {string} action - route action.
		 * @param {object} params - extra fields.
		 * @param {object} options - `enabled`, `poll`, `version`.
		 * @returns {{value: object|undefined, error: Error|undefined, loading: boolean, refresh: Function}} state.
		 */
		function useRoute(cwd, action, params, options = {}) {
			const { enabled = true, poll = 0, version = 0 } = options
			const [value, setValue] = useState(undefined)
			const [error, setError] = useState(undefined)
			const [loading, setLoading] = useState(false)
			/** The directory the newest request names; older answers are dropped. */
			const cwdRef = useRef(cwd)
			cwdRef.current = cwd
			const signature = JSON.stringify(params ?? {})
			const signatureRef = useRef(signature)
			signatureRef.current = signature
			/**
			 * Request tickets.
			 *
			 * A poll that started before a write resolved must not paint its older
			 * answer over the status that write already returned, so a response only
			 * lands when its ticket is the newest one issued.
			 */
			const startedRef = useRef(0)
			const appliedRef = useRef(0)

			const load = useCallback(
				async (signal, silent, force) => {
					if (cwd === undefined || cwd === '' || enabled !== true) return undefined
					const ticket = (startedRef.current += 1)
					if (silent !== true) setLoading(true)
					try {
						const body = { cwd, ...(params ?? {}) }
						// An explicit refresh must not be answered from the Host's short
						// read cache: a click that changes nothing reads as a broken button.
						if (force === true) body.force = true
						const next = await call(action, body, signal)
						if (cwdRef.current !== cwd) return undefined
						if (ticket >= appliedRef.current) {
							appliedRef.current = ticket
							setValue(next)
							setError(undefined)
						}
						return next
					} catch (failure) {
						if (signal?.aborted === true) return undefined
						if (cwdRef.current !== cwd) return undefined
						if (silent !== true) setError(failure)
						return undefined
					} finally {
						if (signal?.aborted !== true && silent !== true && cwdRef.current === cwd) setLoading(false)
					}
				},
				// The signature is the stable identity of `params`.
				// eslint-disable-next-line react-hooks/exhaustive-deps
				[cwd, action, enabled, signature, version],
			)

			// A new directory is a different repository view: nothing from the
			// previous one may stay on screen while its request is in flight.
			useEffect(() => {
				setValue(undefined)
				setError(undefined)
				setLoading(false)
				appliedRef.current = startedRef.current
			}, [cwd])

			useEffect(() => {
				const controller = new AbortController()
				load(controller.signal, false)
				return () => controller.abort()
			}, [load])

			useEffect(() => {
				if (poll <= 0 || enabled !== true) return undefined
				const tick = () => {
					if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
					const controller = new AbortController()
					load(controller.signal, true)
				}
				const timer = setInterval(tick, poll)
				const onFocus = () => tick()
				// A tab that comes back must not wait for the next tick to be current.
				const onVisible = () => {
					if (typeof document !== 'undefined' && document.visibilityState === 'visible') tick()
				}
				window.addEventListener('focus', onFocus)
				document.addEventListener('visibilitychange', onVisible)
				return () => {
					clearInterval(timer)
					window.removeEventListener('focus', onFocus)
					document.removeEventListener('visibilitychange', onVisible)
				}
			}, [load, poll, enabled])

			/** Install a value the Host already produced, beating any in-flight poll. */
			const replace = useCallback((next) => {
				appliedRef.current = (startedRef.current += 1)
				setValue(next)
				setError(undefined)
			}, [])

			const refresh = useCallback(
				(silent, refreshOptions) => {
					const controller = new AbortController()
					return load(controller.signal, silent === true, refreshOptions?.force === true)
				},
				[load],
			)

			return { value, error, loading, refresh, replace }
		}

		/**
		 * Fold one graph page into the rows already on screen.
		 *
		 * A page is identified by the Host's `skip`; the commits themselves are
		 * appended and de-duplicated by hash, because a ref may move between two
		 * page reads and `skip` would otherwise repeat one commit. The merged
		 * payload keeps the Host's newest `skip`/`all` metadata and the list's
		 * `hasMore` flag.
		 * @param {object | undefined} current - payload rendered so far.
		 * @param {object} page - one Host graph answer.
		 * @returns {{value: object, added: number}} merged payload and page length.
		 */
		function mergeGraphPage(current, page) {
			const currentCommits = Array.isArray(current?.commits) ? current.commits : []
			const nextCommits = Array.isArray(page?.commits) ? page.commits : []
			const seen = new Set()
			for (const commit of currentCommits) {
				if (typeof commit?.hash === 'string' && commit.hash !== '') seen.add(commit.hash)
			}
			const commits = [...currentCommits]
			for (const commit of nextCommits) {
				const hash = typeof commit?.hash === 'string' ? commit.hash : ''
				if (hash !== '') {
					if (seen.has(hash)) continue
					seen.add(hash)
				}
				commits.push(commit)
			}
			const hasMore = page?.hasMore === true
			return {
				value: {
					...(current ?? {}),
					...(page ?? {}),
					commits,
					hasMore,
				},
				added: nextCommits.length,
			}
		}

		/**
		 * Read a commit graph lazily, one page at a time.
		 *
		 * The first page is requested when the panel (or its filter) changes.
		 * `loadMore` asks for the next slice with `skip` and appends it; the rows
		 * already on screen stay visible while that request runs. A filter switch,
		 * a new Session repository, or a write that moved a ref starts a new
		 * generation — the old rows are cleared and any in-flight page is aborted
		 * or ignored, so an older answer can never land on the new history.
		 * @param {string | undefined} cwd - repository directory.
		 * @param {object} [options] - `all`, `enabled` and `version`.
		 * @returns {{value: object|undefined, error: Error|undefined, loading: boolean, loadingMore: boolean, hasMore: boolean, loadMore: Function}} state and loader.
		 */
		function useGraphFeed(cwd, options = {}) {
			const { all = false, enabled = true, version = 0 } = options
			const [value, setValue] = useState(undefined)
			const [error, setError] = useState(undefined)
			const [loading, setLoading] = useState(false)
			const [loadingMore, setLoadingMore] = useState(false)
			const valueRef = useRef(undefined)
			const feedRef = useRef({ generation: 0, loaded: 0, hasMore: false, busy: false })
			const controllersRef = useRef(new Set())

			/** Abort every request this hook started. */
			const abortRequests = useCallback(() => {
				for (const controller of controllersRef.current) controller.abort()
				controllersRef.current.clear()
			}, [])

			useEffect(
				() => () => {
					feedRef.current = {
						...feedRef.current,
						generation: feedRef.current.generation + 1,
						hasMore: false,
						busy: false,
					}
					abortRequests()
				},
				[abortRequests],
			)

			useEffect(() => {
				abortRequests()
				const generation = feedRef.current.generation + 1
				const feed = { generation, loaded: 0, hasMore: false, busy: false }
				feedRef.current = feed
				valueRef.current = undefined
				setValue(undefined)
				setError(undefined)
				setLoadingMore(false)
				if (enabled !== true || cwd === undefined || cwd === '') {
					setLoading(false)
					return undefined
				}
				const controller = new AbortController()
				controllersRef.current.add(controller)
				feed.busy = true
				setLoading(true)
				call('graph', { cwd, all: all === true, limit: GRAPH_PAGE_SIZE, skip: 0 }, controller.signal)
					.then((page) => {
						if (feedRef.current !== feed) return
						const commits = Array.isArray(page?.commits) ? page.commits : []
						const hasMore = page?.hasMore === true
						const next = { ...(page ?? {}), commits, hasMore }
						feed.loaded = commits.length
						feed.hasMore = hasMore
						feed.busy = false
						valueRef.current = next
						setValue(next)
						setError(undefined)
					})
					.catch((failure) => {
						if (controller.signal.aborted || feedRef.current !== feed) return
						feed.busy = false
						setError(failure)
					})
					.finally(() => {
						controllersRef.current.delete(controller)
						if (feedRef.current !== feed) return
						setLoading(false)
					})
				return () => {
					controller.abort()
					controllersRef.current.delete(controller)
					if (feedRef.current === feed) {
						feedRef.current = { ...feed, generation: feed.generation + 1, hasMore: false, busy: false }
					}
				}
			}, [abortRequests, all, cwd, enabled, version])

			const loadMore = useCallback(async () => {
				const feed = feedRef.current
				if (enabled !== true || cwd === undefined || cwd === '' || feed.hasMore !== true || feed.busy === true) return
				const controller = new AbortController()
				controllersRef.current.add(controller)
				feed.busy = true
				setError(undefined)
				setLoadingMore(true)
				try {
					const page = await call(
						'graph',
						{ cwd, all: all === true, limit: GRAPH_PAGE_SIZE, skip: feed.loaded },
						controller.signal,
					)
					if (feedRef.current !== feed) return
					const merged = mergeGraphPage(valueRef.current, page)
					const hasMore = page?.hasMore === true
					const next = { ...merged.value, hasMore }
					feed.loaded += merged.added
					feed.hasMore = hasMore
					feed.busy = false
					valueRef.current = next
					setValue(next)
					setError(undefined)
				} catch (failure) {
					if (controller.signal.aborted || feedRef.current !== feed) return
					feed.busy = false
					setError(failure)
				} finally {
					controllersRef.current.delete(controller)
					if (feedRef.current === feed) setLoadingMore(false)
				}
			}, [all, cwd, enabled])

			return {
				value,
				error,
				loading,
				loadingMore,
				hasMore: value?.hasMore === true,
				loadMore,
			}
		}

		/* ------------------------------------------------------------------ */
		/* Shared little components                                            */
		/* ------------------------------------------------------------------ */

		/**
		 * A ghost icon button with an accessible label.
		 *
		 * `busy` swaps the glyph for a spinner in place: the button that was clicked
		 * is where the answer has to appear, not a spinner somewhere else on the
		 * pane. The width is reserved by the CSS so the header does not jump.
		 */
		function IconButton({ label, onClick, disabled, danger, active, busy, className, children }) {
			return h(
				'button',
				{
					type: 'button',
					className: `gp-btn${danger === true ? ' gp-btn-danger' : ''}${active === true ? ' active' : ''}${busy === true ? ' gp-btn-busy' : ''}${typeof className === 'string' ? ` ${className}` : ''}`,
					title: label,
					'aria-label': label,
					'aria-busy': busy === true ? true : undefined,
					'aria-pressed': active === undefined ? undefined : active === true,
					disabled: disabled === true || busy === true,
					onClick: (event) => {
						event.stopPropagation()
						onClick?.(event)
					},
				},
				busy === true ? h('span', { className: 'gp-spinner' }) : children,
			)
		}

		/**
		 * The thin line under the graph header that says a repository verb is
		 * running and for how long.
		 *
		 * `git fetch`/`pull` take seconds and the Host answers in one JSON body, so
		 * there is no percentage to show. A count of elapsed seconds is the honest
		 * substitute: it proves the click registered without inventing progress. The
		 * clock lives in this leaf component, so ticking it re-renders the line and
		 * nothing else.
		 */
		function ProgressStrip({ label, since }) {
			const [now, setNow] = useState(() => Date.now())
			useEffect(() => {
				const timer = setInterval(() => setNow(Date.now()), 200)
				return () => clearInterval(timer)
			}, [])
			const seconds = Math.max(0, (now - since) / 1000)
			return h(
				'div',
				{ className: 'gp-progress', role: 'status', 'aria-live': 'polite' },
				h('span', { className: 'gp-spinner' }),
				h('span', { className: 'gp-progress-text' }, label),
				h('span', { className: 'gp-progress-time' }, `${seconds.toFixed(1)}s`),
			)
		}

		/**
		 * One collapsible section header.
		 *
		 * The collapse hit area is the label cluster only (chevron, title, count),
		 * not the whole row: the right side now hosts real controls — the branch
		 * menu and the repo verbs on the graph header — and a full-row toggle
		 * would fire when the user aimed at them.
		 */
		function SectionHeader({ title, count, expanded, onToggle, actions, t, variant }) {
			const label = expanded === true ? t('changes.collapse') : t('changes.expand')
			return h(
				'div',
				{ className: `gp-section-head${variant === 'graph' ? ' gp-section-head-graph' : ''}` },
				h(
					'div',
					{
						className: 'gp-section-toggle',
						role: 'button',
						tabIndex: 0,
						'aria-expanded': expanded === true,
						title: label,
						onClick: onToggle,
						onKeyDown: (event) => {
							if (event.key === 'Enter' || event.key === ' ') {
								event.preventDefault()
								onToggle?.()
							}
						},
					},
					h(ChevronIcon, { className: `gp-chevron${expanded ? ' open' : ''}` }),
					h('span', { className: 'gp-section-title' }, title),
					count === undefined || count === 0 ? null : h('span', { className: 'gp-section-count' }, String(count)),
				),
				h('div', { className: 'gp-section-actions' }, actions),
			)
		}

		/**
		 * A menu anchored to its own trigger button.
		 * @param {object} props - `label` (trigger content), `items`, `disabled`,
		 *   `triggerClass`, `title` and `t`.
		 * @returns {object} the trigger and, while open, its menu.
		 */
		/* ------------------------------------------------------------------ */
		/* Change row interactions                                             */
		/* ------------------------------------------------------------------ */

		/**
		 * Inline actions one change row shows on hover, left to right.
		 *
		 * Cursor's Source Control row: an "open file" glyph, then the modification
		 * verbs — discard and stage for a working-tree row, unstage for a staged
		 * one, stage alone for a conflict (staging is how it is resolved). The
		 * row's own click already opens the changes, so there is no separate diff
		 * button; "quote in chat" is this product's addition and stays last.
		 * @param {string} group - section id (`staged | worktree | untracked | conflicts`).
		 * @param {boolean} image - whether the row opens the image previewer.
		 * @returns {string[]} action ids.
		 */
		function rowActionPlan(group, image) {
			const plan = [image === true ? 'image' : 'file']
			if (group === 'staged') {
				plan.push('unstage')
			} else {
				if (group !== 'conflicts') plan.push('discard')
				plan.push('stage')
			}
			if (group === 'conflicts') plan.push('quote')
			return plan
		}

		/**
		 * Actions of one row's context menu, in Cursor's group order: navigation
		 * (changes or image preview, open file), modification (stage / unstage,
		 * discard), then the path copy. A staged row adds the working-file
		 * comparison — that is the one view only a staged row can offer — and a
		 * conflict keeps the quote action.
		 * @param {string} group - section id.
		 * @param {boolean} image - whether the row opens the image previewer.
		 * @returns {string[]} action ids.
		 */
		function changeMenuPlan(group, image) {
			const plan = [image === true ? 'image' : 'changes', 'file']
			if (group === 'staged') {
				plan.push('compare', 'unstage')
			} else {
				plan.push('stage')
				if (group !== 'conflicts') plan.push('discard')
			}
			plan.push('copyPath')
			if (group === 'conflicts') plan.push('quote')
			return plan
		}

		/**
		 * Buttons one section header shows on its right, left to right.
		 *
		 * Cursor's Source Control group carries the verbs of the list below it:
		 * "Open Changes" first (its bulk-diff page), then discard, then stage
		 * (untracked files are mixed into the working-tree group by default, so
		 * one "stage all" covers both). The staged group only unstages, and the
		 * merge group only stages — staging a conflict is how it is marked
		 * resolved, so there is no discard there.
		 * @param {string} group - section id (`staged | worktree | conflicts`).
		 * @returns {string[]} action ids.
		 */
		function sectionActionPlan(group) {
			if (group === 'conflicts') return ['stageMerge']
			if (group === 'staged') return ['unstageAll']
			if (group === 'worktree') return ['previewAll', 'discardAll', 'stageAll']
			return []
		}

		/**
		 * The mounted panels that own one Session's actions.
		 *
		 * The context menu is contributed once, at plugin scope, but its actions
		 * are each panel's own closures (`run`, `openDiff`, …). A Session can show
		 * the panel twice at once — the right Sidebar tab and the Session panel
		 * section — so every mount publishes under its own id and a menu target
		 * names the mount whose row was pressed. The last live mount answers a
		 * target that names none.
		 * @type {Map<string, { id: number, ref: { current: object | undefined } }[]>}
		 */
		const panelRuntimes = new Map()

		/** Monotonic id of one mounted panel, taken once per mount. */
		let panelInstanceSeq = 0

		/**
		 * Publish one mounted panel's action set under its own id.
		 * @param {string} sessionId - Session the panel shows.
		 * @param {number} id - the mount's id.
		 * @param {{ current: object | undefined }} ref - the mount's live action set.
		 * @returns {Function} the release that removes only this mount.
		 */
		function attachPanelRuntime(sessionId, id, ref) {
			let entries = panelRuntimes.get(sessionId)
			if (entries === undefined) {
				entries = []
				panelRuntimes.set(sessionId, entries)
			}
			const entry = { id, ref }
			entries.push(entry)
			return () => {
				const index = entries.indexOf(entry)
				if (index !== -1) entries.splice(index, 1)
				if (entries.length === 0) panelRuntimes.delete(sessionId)
			}
		}

		/**
		 * One group of rows (staged / unstaged / untracked / conflicts).
		 *
		 * The row is the trigger of the change context menu (right-click and
		 * Shift+F10); its click opens the changes, and the menu offers the same
		 * verbs plus the ones that do not fit inline.
		 * @param {object} props - row data, the panel's actions and the menu trigger.
		 * @returns {object} the row.
		 */
		function ChangeRow({ entry, group, busy, t, sessionId, panelId, useContextMenu, onOpenDiff, onOpenFile, onStage, onUnstage, onDiscard, onQuote }) {
			const { dir, name } = splitPath(entry.path)
			const image = previewsAsImage(entry, group)
			const select = () => (image ? onOpenFile(entry) : onOpenDiff(entry, group))
			const showCounts = entry.additions > 0 || entry.deletions > 0
			const conflicted = group === 'conflicts'
			const kind = changeKindOf(entry, group)
			const onKeyDown = (event) => {
				if (event.key === 'Enter') {
					event.preventDefault()
					select()
				}
			}
			// The shared menu composes its own handlers over these, so Enter keeps
			// opening the row while Shift+F10 (and the ContextMenu key) open the
			// menu. A build without the menu plugin still gets a focusable row.
			const bindings = typeof useContextMenu === 'function' ? useContextMenu() : undefined
			const trigger =
				bindings === undefined || typeof bindings.getTriggerProps !== 'function'
					? { tabIndex: 0, onKeyDown }
					: bindings.getTriggerProps({ kind: CHANGE_TARGET, value: { sessionId, panel: panelId, path: entry.path, code: entry.code, group } }, { onKeyDown })
			/**
			 * One inline action, in the order the plan puts it.
			 * @param {string} action - action id from `rowActionPlan`.
			 * @returns {object | null} the button.
			 */
			const actionButton = (action) => {
				switch (action) {
					case 'file':
						return h(IconButton, { key: action, label: t('row.openFile'), onClick: () => onOpenFile(entry) }, h(FileIcon, null))
					case 'image':
						return h(IconButton, { key: action, label: t('row.openImage'), onClick: () => onOpenFile(entry) }, h(ImageIcon, null))
					case 'discard':
						return h(IconButton, { key: action, label: t('row.discard'), danger: true, disabled: busy, onClick: () => onDiscard(entry, group) }, h(UndoIcon, null))
					case 'stage':
						return h(IconButton, { key: action, label: t('row.stage'), disabled: busy, onClick: () => onStage(entry) }, h(PlusIcon, null))
					case 'unstage':
						return h(IconButton, { key: action, label: t('row.unstage'), disabled: busy, onClick: () => onUnstage(entry) }, h(MinusIcon, null))
					case 'quote':
						return h(IconButton, { key: action, label: t('conflict.quote'), disabled: busy, onClick: () => onQuote(entry) }, h(ChatIcon, null))
					default:
						return null
				}
			}
			return h(
				'div',
				{
					className: `gp-row${conflicted ? ' gp-row-conflict' : ''}${kind === 'D' ? ' gp-row-deleted' : ''}`,
					title: conflicted ? `${entry.path} · ${t('conflict.badge')}` : entry.path,
					role: 'button',
					...trigger,
					onClick: select,
				},
				h(FileTypeIcon, { path: entry.path }),
				h('span', { className: 'gp-name' }, dir === '' ? null : h('span', { className: 'gp-dir' }, dir), name),
				showCounts
					? h(
							'span',
							{ className: 'gp-counts' },
							entry.additions > 0 ? h('span', { className: 'gp-add' }, `+${entry.additions}`) : null,
							entry.deletions > 0 ? h('span', { className: 'gp-del' }, `-${entry.deletions}`) : null,
						)
					: null,
				h(ChangeBadge, { entry, t, group }),
				h('span', { className: 'gp-row-actions' }, rowActionPlan(group, image).map(actionButton)),
			)
		}

		/**
		 * One row's context menu, resolved against the mount whose row was pressed.
		 *
		 * The plan decides which actions exist and in what order; the runtime
		 * supplies the callbacks. A target that names a mount which unmounted
		 * between the gesture and the resolution yields no actions rather than a
		 * menu that cannot act.
		 * @param {object} value - captured target: `{ sessionId, panel, path, code, group }`.
		 * @returns {object[]} menu actions.
		 */
		function changeMenuActions(value) {
			const entries = typeof value?.sessionId === 'string' ? panelRuntimes.get(value.sessionId) : undefined
			const target = entries === undefined
				? undefined
				: typeof value.panel === 'number'
					? entries.find((item) => item.id === value.panel)
					: entries[entries.length - 1]
			const panel = target?.ref.current
			if (panel === undefined || panel === null) return []
			const group = typeof value.group === 'string' && value.group !== '' ? value.group : 'worktree'
			const path = typeof value.path === 'string' ? value.path : ''
			if (path === '') return []
			const entry = { path, code: typeof value.code === 'string' ? value.code : undefined }
			const image = previewsAsImage(entry, group)
			const t = panel.t
			const actions = []
			for (const id of changeMenuPlan(group, image)) {
				const action = { id, separatorBefore: MENU_GROUP_BREAK.has(id) }
				switch (id) {
					case 'changes':
						actions.push({ ...action, label: t('menu.changes'), icon: { key: MENU_ICON_KEYS.changes }, run: () => panel.openDiff(entry, group) })
						break
					case 'image':
						actions.push({ ...action, label: t('menu.image'), icon: { key: MENU_ICON_KEYS.image }, run: () => panel.openFile(entry) })
						break
					case 'file':
						actions.push({ ...action, label: t('menu.file'), icon: { key: MENU_ICON_KEYS.file }, run: () => panel.openFile(entry) })
						break
					case 'compare':
						// The work-tree side of a staged file: `git diff -- path` reads
						// index against the working file, which is exactly this view.
						actions.push({ ...action, label: t('menu.compare'), icon: { key: MENU_ICON_KEYS.compare }, run: () => panel.openDiff(entry, 'worktree') })
						break
					case 'stage':
						actions.push({
							...action,
							label: t('menu.stage'),
							icon: { key: MENU_ICON_KEYS.stage },
							failureLabel: t('menu.failed.stage'),
							run: () => panel.run('stage', { paths: [path] }),
						})
						break
					case 'unstage':
						actions.push({
							...action,
							label: t('menu.unstage'),
							icon: { key: MENU_ICON_KEYS.unstage },
							failureLabel: t('menu.failed.unstage'),
							run: () => panel.run('unstage', { paths: [path] }),
						})
						break
					case 'discard':
						actions.push({
							...action,
							label: t('menu.discard'),
							icon: { key: MENU_ICON_KEYS.discard },
							danger: true,
							failureLabel: t('menu.failed.discard'),
							// Discarding asks first; the panel owns the confirmation dialog.
							run: () => panel.confirmDiscard(entry, group),
						})
						break
					case 'copyPath':
						actions.push({
							...action,
							label: t('menu.copyPath'),
							icon: { key: MENU_ICON_KEYS.copyPath },
							failureLabel: t('menu.failed.copy'),
							run: () => panel.copyPath(path),
						})
						break
					case 'quote':
						actions.push({ ...action, label: t('menu.quote'), icon: { key: MENU_ICON_KEYS.quote }, run: () => panel.quoteConflict(entry) })
						break
					default:
						break
				}
			}
			return actions
		}

		/**
		 * Look one service up without assuming the build has it.
		 * @param {object} ctx - client root context.
		 * @param {string} name - service name.
		 * @returns {object | undefined} the service.
		 */
		function serviceOf(ctx, name) {
			try {
				return typeof ctx.get === 'function' ? ctx.get(name) : undefined
			} catch {
				return undefined
			}
		}

		/**
		 * Register this package's glyphs in the shared menu's icon seat.
		 *
		 * The seat is the context-menu plugin's; a build without it throws from
		 * `slots.inject`, and a menu without glyphs is still a working menu, so
		 * the failure is swallowed per icon.
		 * @param {object} slots - the slot runtime.
		 * @returns {Function} disposer for every registration.
		 */
		function registerMenuIcons(slots) {
			const icons = {
				[MENU_ICON_KEYS.changes]: DiffIcon,
				[MENU_ICON_KEYS.image]: ImageIcon,
				[MENU_ICON_KEYS.file]: FileIcon,
				[MENU_ICON_KEYS.compare]: DiffIcon,
				[MENU_ICON_KEYS.stage]: PlusIcon,
				[MENU_ICON_KEYS.unstage]: MinusIcon,
				[MENU_ICON_KEYS.discard]: UndoIcon,
				[MENU_ICON_KEYS.copyPath]: CopyIcon,
				[MENU_ICON_KEYS.quote]: ChatIcon,
			}
			const disposers = []
			for (const [key, Icon] of Object.entries(icons)) {
				try {
					disposers.push(slots.inject('contextMenu.icon', () => slots.register({ name: 'contextMenu.icon', key }, Icon)))
				} catch {}
			}
			return () => {
				for (const dispose of disposers) {
					try {
						dispose()
					} catch {}
				}
			}
		}

		/* ------------------------------------------------------------------ */
		/* Changes                                                             */
		/* ------------------------------------------------------------------ */

		/**
		 * The commit box: message field, the draft button and the Commit button.
		 *
		 * The placeholder names the branch the commit will land on, and the button
		 * keeps its disabled look while there is nothing to commit. Both controls
		 * are plain Lucide icon buttons, the same weight as the rest of the panel.
		 * @param {object} props - slot props.
		 * @returns {object} the box.
		 */
		function CommitBox({ t, status, busy, onCommit }) {
			const [message, setMessage] = useState('')
			const counts = status?.counts ?? {}
			const staged = counts.staged ?? 0
			const changed = staged + (counts.changes ?? 0) + (counts.untracked ?? 0) + (counts.conflicts ?? 0)
			const hasStaged = staged > 0
			/** No change in the work tree: the primary action stays disabled. */
			const idle = changed === 0
			const conflicts = (status?.conflicts ?? []).length
			const merging = status?.merging === true
			/** Unresolved conflicts block the commit, exactly like a merge editor. */
			const blocked = conflicts > 0
			const branch = status?.detached === true ? String(status?.oid ?? '').slice(0, 7) || 'HEAD' : status?.branch || 'HEAD'
			const submit = (overrides) => {
				const text = message
				if (text.trim() === '' || idle || blocked) return
				onCommit({ message: text, stageAll: hasStaged !== true, ...(overrides ?? {}) })
					.then((done) => {
						if (done === true) setMessage('')
					})
					.catch(() => {})
			}

			/** Fill the field with a draft derived from the changed paths. */
			const draft = () => {
				const paths = [...(status?.staged ?? []), ...(status?.changes ?? []), ...(status?.untracked ?? [])].map((entry) => entry.path)
				if (paths.length === 0) return
				const name = String(paths[0]).split('/').pop() ?? paths[0]
				setMessage(paths.length === 1 ? fill(t('commit.draft.one'), { name }) : fill(t('commit.draft.many'), { name, count: paths.length - 1 }))
			}

			const placeholder = fill(t('commit.placeholder'), { mod: MOD_LABEL, branch })

			return h(
				'div',
				{ className: 'gp-compose' },
				h(
					'div',
					{ className: 'gp-input-wrap' },
					h('input', {
						type: 'text',
						className: 'gp-input',
						value: message,
						placeholder: placeholder,
						'aria-label': placeholder,
						onChange: (event) => setMessage(event.target.value),
						onKeyDown: (event) => {
							if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
								event.preventDefault()
								submit()
							}
						},
					}),
					h(
						'div',
						{ className: 'gp-input-tools' },
						h(
							'button',
							{
								type: 'button',
								className: 'gp-input-tool',
								title: t('commit.draft'),
								'aria-label': t('commit.draft'),
								disabled: busy || idle,
								onClick: draft,
							},
							h(SparkleIcon, null),
						),
						h(
							'button',
							{
								type: 'button',
								className: 'gp-input-submit',
								title: merging ? t('commit.continue') : t('commit.sync'),
								'aria-label': merging ? t('commit.continue') : t('commit.sync'),
								disabled: busy || idle || blocked,
								onClick: () => submit(),
							},
							busy ? h('span', { className: 'gp-spinner' }) : h(CheckIcon, null),
						),
					),
				),
			)
		}

		/**
		 * The foot of the commit graph: the lazy-load seam.
		 *
		 * Scrolling reaches the end and starts the next page; this row tells the
		 * reader what is happening and stays clickable as a fallback when the
		 * pointer or a very short pane never reaches it. When there is no more
		 * history a quiet end mark closes a list that spans several pages.
		 * @param {object} props - feed state, page size and retry handlers.
		 * @returns {object | null} the footer, or null when the history is short.
		 */
		function GraphFooter({ t, error, loadingMore, hasMore, count, onLoadMore }) {
			if (loadingMore === true) {
				return h(
					'div',
					{ className: 'gp-graph-more is-loading', role: 'status' },
					h('span', { className: 'gp-spinner' }),
					h('span', null, t('graph.loadingMore')),
				)
			}
			if (error !== undefined) {
				return h(
					'div',
					{ className: 'gp-graph-more is-error', role: 'alert' },
					h('span', { className: 'gp-graph-more-text' }, fill(t('graph.loadFailed'), { message: error.message })),
					h('button', { type: 'button', className: 'gp-graph-retry', onClick: onLoadMore }, t('graph.retry')),
				)
			}
			if (hasMore === true) {
				return h(
					'button',
					{ type: 'button', className: 'gp-graph-more', onClick: onLoadMore },
					h(ChevronIcon, { className: 'gp-chevron gp-chevron-down' }),
					h('span', null, t('graph.loadMore')),
				)
			}
			if (count >= GRAPH_PAGE_SIZE) {
				return h('div', { className: 'gp-graph-more is-end' }, fill(t('graph.end'), { count }))
			}
			return null
		}

		/* ------------------------------------------------------------------ */
		/* Graph section                                                       */
		/* ------------------------------------------------------------------ */

		/**
		 * Geometry of one graph row, as plain data.
		 *
		 * Everything the row's SVG needs, in the coordinate space the canvas uses:
		 * one path per edge (straight when the lane holds, an S-curve with vertical
		 * tangents when it moves — the shape the Cursor graph uses) and the commit's
		 * own node. Kept separate from rendering so it can be tested and measured.
		 * @param {object} row - one laid-out row from `layoutGraph`.
		 * @param {number} laneCount - widest lane count of the whole graph.
		 * @returns {{width: number, height: number, edges: object[], node: object}} geometry.
		 */
		function graphShapes(row, laneCount, maxWidth = GRAPH_MAX_WIDTH) {
			const lanes = Math.max(laneCount, 1)
			// Compress the pitch down to a legibility floor, then let the pane scroll.
			// The pitch is global so lanes stay in one vertical grid; the *width*
			// is per row: the text starts right after the lanes this commit draws
			// (`tree  subject`), not after the widest row of the history.
			const laneWidth = lanes <= 1
				? LANE_WIDTH
				: Math.max(LANE_MIN_WIDTH, Math.min(LANE_WIDTH, (maxWidth - GRAPH_PAD * 2) / (lanes - 1)))
			const extent = Math.max(row.lane, ...row.edges.map((edge) => Math.max(edge.from, edge.to))) + 1
			const width = GRAPH_PAD * 2 + (extent - 1) * laneWidth
			const x = (lane) => GRAPH_PAD + lane * laneWidth
			const center = ROW_HEIGHT / 2
			const edges = []
			for (const edge of row.edges) {
				// The commit's own edge leaves below its node; a lane that merely
				// passes through enters at the top of the row.
				const y0 = edge.from === row.lane ? center : 0
				const y1 = ROW_HEIGHT
				const x0 = x(edge.from)
				const x1 = x(edge.to)
				const bend = (y1 - y0) * CURVE_TENSION
				const d =
					x0 === x1
						? `M${x0} ${y0}L${x0} ${y1}`
						: `M${x0} ${y0}C${x0} ${y0 + bend} ${x1} ${y1 - bend} ${x1} ${y1}`
				edges.push({ d, color: edge.color, width: 1.5, opacity: 1 })
			}
			if (row.arrived === true) {
				// The half-row above the node: without it a commit whose lane it owns
				// shows a 19px hole between rows (linear history was all holes).
				const cx = x(row.lane)
				edges.push({
					d: `M${cx} 0L${cx} ${center}`,
					color: row.color ?? laneColor(row.lane),
					width: 1.5,
					opacity: 1,
				})
			}
			const merge = row.commit.parents.length > 1
			// Compressed lanes must not keep full-size dots: at a 4px pitch a 4.8px
			// radius overlaps the neighbouring lane, so the dot scales with the pitch.
			const dot = Math.min(NODE_RADIUS, laneWidth * 0.4)
			return {
				width,
				height: ROW_HEIGHT,
				edges,
				node: {
					cx: x(row.lane),
					cy: center,
					radius: merge ? Math.min(dot + 1.2, laneWidth * 0.5) : dot,
					color: row.color ?? laneColor(row.lane),
					merge,
					current: row.current === true,
				},
			}
		}

		/**
		 * Fold one row's edges into drawable groups.
		 *
		 * A straight lane is one subpath either way, so grouping by
		 * (colour, width, opacity) turns N pass-through lanes into at most one
		 * `<path>` per palette colour. Movement within a group is identical.
		 * @param {object[]} edges - `graphShapes` edges.
		 * @returns {object[]} groups with a joined `d`.
		 */
		function groupEdges(edges) {
			const groups = new Map()
			for (const edge of edges) {
				const key = `${edge.color}|${edge.width}|${edge.opacity}`
				const group = groups.get(key)
				if (group === undefined) groups.set(key, { color: edge.color, width: edge.width, opacity: edge.opacity, d: [edge.d] })
				else group.d.push(edge.d)
			}
			return [...groups.values()].map((group) => ({ ...group, d: group.d.join(' ') }))
		}

		/** One row's lane artwork. */
		function GraphCanvas({ row, laneCount, maxWidth }) {
			const shapes = graphShapes(row, laneCount, maxWidth)
			const { node } = shapes
			// Lines are drawn once, at full opacity: an interrupter in the background
			// colour (Git Graph draws one) reads as a broken line at our row height.
			const groups = groupEdges(shapes.edges)
			const children = []
			for (let index = 0; index < groups.length; index += 1) {
				const group = groups[index]
				children.push(h('path', {
					key: `e${index}`,
					d: group.d,
					stroke: group.color,
					strokeWidth: group.width,
					strokeLinecap: 'round',
					fill: 'none',
					opacity: group.opacity,
				}))
			}
			// The checked-out commit is a hollow ring, matching Git Graph's `.current`.
			children.push(
				node.current === true
					? h('circle', {
							key: 'node',
							cx: node.cx,
							cy: node.cy,
							r: node.radius,
							fill: 'var(--dsw-alias-bg-base,#1b1b1d)',
							stroke: node.color,
							strokeWidth: 1.5,
						})
					: h('circle', {
							key: 'node',
							cx: node.cx,
							cy: node.cy,
							r: node.radius,
							fill: node.color,
							stroke: 'var(--dsw-alias-bg-base,#1b1b1d)',
							strokeWidth: 1,
							strokeOpacity: 0.55,
						}),
			)
			if (node.merge === true) children.push(h('circle', { key: 'node-merge', cx: node.cx, cy: node.cy, r: 1.7, fill: 'var(--dsw-alias-bg-base,#1b1b1d)' }))
			return h(
				'svg',
				{
					className: 'gp-graph-canvas',
					width: shapes.width,
					height: shapes.height,
					viewBox: `0 0 ${shapes.width} ${shapes.height}`,
					'aria-hidden': 'true',
				},
				children,
			)
		}

		/** Icons per ref kind, matching the codicons Cursor puts on graph badges. */
		const REF_ICONS = { head: TargetIcon, branch: BranchIcon, remote: CloudIcon, tag: TagIcon }

		/** `<remote>/HEAD` is a symbolic duplicate of one of the remote's branches. */
		function isRemoteHead(ref) {
			return ref.kind === 'remote' && ref.name.endsWith('/HEAD')
		}

		/**
		 * The refs one row badges, in Cursor's order.
		 *
		 * Cursor's graph (VS Code's SCM graph underneath) does not name every ref
		 * that lands on a commit. Its default filter keeps the checked-out branch
		 * and its upstream remote, hides everything else (`scm.graph.badges =
		 * "filter"`), and never badges a remote's symbolic `HEAD`. Each row then
		 * names only the first of those refs and renders the rest as the compact
		 * icon badges `graphBadges` groups, so HEAD reads `master` + `[cloud]`
		 * instead of a row of five long pills. With `all` (the "全部引用" toggle)
		 * every ref is eligible, still with a single named badge per row.
		 * @param {object[]|undefined} refs - a commit's refs, from the Host.
		 * @param {object} [options] - `upstream` short remote name (e.g.
		 *   `origin/master`) and `all`, whether the graph shows every ref.
		 * @returns {object[]} refs to badge, first one gets its name.
		 */
		function graphRefs(refs, { upstream, all } = {}) {
			if (!Array.isArray(refs)) return []
			const shown = refs.filter((ref) => {
				if (isRemoteHead(ref)) return false
				if (all === true) return true
				return ref.kind === 'head' || (upstream !== undefined && ref.kind === 'remote' && ref.name === upstream)
			})
			// Cursor ranks the checkout above its upstream, then local branches,
			// remote branches and tags; ties keep git's order.
			const rank = (ref) => {
				if (ref.kind === 'head') return 0
				if (ref.kind === 'remote' && upstream !== undefined && ref.name === upstream) return 1
				if (ref.kind === 'branch') return 2
				if (ref.kind === 'remote') return 3
				return 4
			}
			return shown.sort((left, right) => rank(left) - rank(right))
		}

		/**
		 * The badge model of one row: one named badge, then one compact badge per
		 * ref kind. Compact badges show the icon alone (plus a count when the kind
		 * holds more than one ref), which is exactly how Cursor draws a commit with
		 * several refs on it.
		 * @param {object[]|undefined} refs - a commit's refs.
		 * @param {object} [options] - `upstream` and `all`, see `graphRefs`.
		 * @returns {{kind: string, names: string[], named: boolean}[]} badges.
		 */
		function graphBadges(refs, { upstream, all } = {}) {
			const refs$ = graphRefs(refs, { upstream, all })
			if (refs$.length === 0) return []
			const badges = [{ kind: refs$[0].kind, names: [refs$[0].name], named: true }]
			const groups = new Map()
			for (const ref of refs$.slice(1)) {
				const group = groups.get(ref.kind)
				if (group === undefined) {
					const entry = { kind: ref.kind, names: [ref.name], named: false }
					groups.set(ref.kind, entry)
					badges.push(entry)
				} else {
					group.names.push(ref.name)
				}
			}
			return badges
		}

		/** The refs of one commit, as the small badges the graph shows. */
		function Refs({ refs, upstream, all }) {
			const badges = graphBadges(refs, { upstream, all })
			if (badges.length === 0) return null
			return badges.map((badge) => {
				const Icon = REF_ICONS[badge.kind] ?? BranchIcon
				const names = badge.names
				return h(
					'span',
					{
						key: badge.named ? `${badge.kind}:${names[0]}` : `group:${badge.kind}`,
						className: `gp-ref ${badge.kind}${badge.named ? '' : ' compact'}`,
					},
					badge.named ? null : names.length > 1 ? h('span', { className: 'gp-ref-count' }, String(names.length)) : null,
					h(Icon, { size: 11 }),
					badge.named ? h('span', { className: 'gp-ref-name' }, names[0]) : null,
				)
			})
		}

		/**
		 * The commit hover card.
		 *
		 * Keeps the reference card's pieces in the same order — author and time,
		 * subject and body, diff stat, refs, short hash — and lets the Claude
		 * surface tokens do the painting. The card is portalled by the panel so
		 * it can be wider than the 300–360px Git column without being clipped; this
		 * component only owns its own measured placement, type and copy feedback.
		 * @param {object} props - `t`, the row `commit`, the checkout `upstream`,
		 *   its `load` state, the row `anchor` rect, `onCopy`, `copyRef`, and the
		 *   pointer and focus handlers that keep it open.
		 * @returns {object} the hover card.
		 */
		function CommitTip({
			t,
			commit,
			upstream,
			load,
			anchor,
			onCopy,
			copyRef,
			onPointerEnter,
			onPointerLeave,
			onFocus,
			onBlur,
		}) {
			const [position, setPosition] = useState(() =>
				commitTipPosition(
					anchor,
					{ width: COMMIT_TIP_WIDTH, height: COMMIT_TIP_HEIGHT_ESTIMATE },
					viewportSize(),
				),
			)
			const [copyState, setCopyState] = useState('idle')
			const cardRef = useRef(null)
			const copyTimerRef = useRef(undefined)

			// The estimate gets the card into the right half of the window before
			// paint; this read of the real card settles the final side and offset.
			useLayoutEffect(() => {
				const element = cardRef.current
				if (element === null) return
				const bounds = element.getBoundingClientRect?.()
				if (bounds === undefined || bounds.width === 0 || bounds.height === 0) return
				const next = commitTipPosition(anchor, { width: bounds.width, height: bounds.height }, viewportSize())
				setPosition((current) =>
					current.left === next.left && current.top === next.top && current.side === next.side ? current : next,
				)
			}, [anchor, commit.hash, load, copyState])

			useEffect(
				() => () => {
					if (copyTimerRef.current !== undefined) clearTimeout(copyTimerRef.current)
				},
				[],
			)

			const currentLoad = load?.hash === commit.hash ? load : undefined
			const full =
				currentLoad?.status === 'ready' && currentLoad.detail?.commit?.hash === commit.hash
					? currentLoad.detail.commit
					: undefined
			const loading = currentLoad === undefined || currentLoad.status === 'loading'
			const failed = currentLoad?.status === 'error'
			const files = full !== undefined && Array.isArray(full.files) ? full.files : undefined
			const stats = files === undefined ? undefined : commitStats(files)
			const refs = graphRefs(commit.refs, { upstream, all: true })
			const author = typeof commit.author === 'string' && commit.author.trim() !== '' ? commit.author : '—'
			const subject = typeof commit.subject === 'string' && commit.subject.trim() !== '' ? commit.subject : t('graph.noSubject')
			const body = typeof commit.body === 'string' ? commit.body.trim() : ''
			const short = typeof commit.short === 'string' && commit.short !== '' ? commit.short : String(commit.hash ?? '').slice(0, 7)
			const copied = copyState === 'copied'
			const label = copied ? t('graph.copied') : t('graph.copy')

			const copy = () => {
				attemptCopy(onCopy, commit).then((result) => {
					if (result === 'copied') {
						setCopyState('copied')
						if (copyTimerRef.current !== undefined) clearTimeout(copyTimerRef.current)
						copyTimerRef.current = setTimeout(() => {
							copyTimerRef.current = undefined
							setCopyState('idle')
						}, COMMIT_TIP_COPY_MS)
						return
					}
					if (copyTimerRef.current !== undefined) clearTimeout(copyTimerRef.current)
					copyTimerRef.current = undefined
					setCopyState('failed')
				})
			}

			let statsRow = null
			if (loading) {
				statsRow = h(
					'div',
					{ className: 'gp-tip-stats is-loading', role: 'status' },
					h('span', { className: 'gp-spinner', 'aria-hidden': 'true' }),
					h('span', null, t('graph.tip.loading')),
				)
			} else if (failed) {
				statsRow = h('div', { className: 'gp-tip-stats is-error' }, t('graph.tip.error'))
			} else if (stats !== undefined && stats.files > 0) {
				statsRow = h(
					'div',
					{ className: 'gp-tip-stats' },
					h(
						'span',
						{ className: 'gp-tip-files' },
						fill(t(stats.files === 1 ? 'graph.changedFile' : 'graph.changedFiles'), { count: stats.files }),
					),
					stats.additions > 0 ? h('span', { className: 'gp-tip-add' }, `+${stats.additions}`) : null,
					stats.deletions > 0 ? h('span', { className: 'gp-tip-del' }, `-${stats.deletions}`) : null,
				)
			} else if (stats !== undefined) {
				statsRow = h('div', { className: 'gp-tip-stats is-empty' }, t('graph.tip.noFiles'))
			}

			return h(
				'div',
				{
					ref: cardRef,
					className: 'gp-commit-tip',
					role: 'dialog',
					'aria-label': subject,
					tabIndex: -1,
					'data-side': position.side,
					style: { left: `${position.left}px`, top: `${position.top}px` },
					onPointerEnter,
					onPointerLeave,
					onFocus,
					onBlur,
				},
				h(
					'div',
					{ className: 'gp-tip-message' },
					h(
						'div',
						{ className: 'gp-tip-byline' },
						h(
							'span',
							{ className: 'gp-tip-author' },
							h(UserIcon, { size: 12 }),
							h('span', { className: 'gp-tip-author-name' }, author),
						),
						h(
							'time',
							{ className: 'gp-tip-time', dateTime: isoTime(commit.at) },
							h(ClockIcon, { size: 12 }),
							h('span', null, relativeTime(commit.at, Date.now(), t)),
							h('span', { className: 'gp-tip-date' }, `(${absoluteTime(commit.at)})`),
						),
					),
					h('div', { className: 'gp-tip-subject' }, subject),
					body === '' ? null : h('div', { className: 'gp-tip-body' }, body),
				),
				statsRow,
				refs.length === 0
					? null
					: h(
							'div',
							{ className: 'gp-tip-refs' },
							refs.map((ref) => {
								const Icon = REF_ICONS[ref.kind] ?? BranchIcon
								return h(
									'span',
									{ key: `${ref.kind}:${ref.name}`, className: `gp-tip-ref ${ref.kind}` },
									h(Icon, { size: 11 }),
									h('span', { className: 'gp-tip-ref-name' }, ref.name),
								)
							}),
						),
				h(
					'div',
					{ className: 'gp-tip-footer' },
					h(
						'button',
						{
							type: 'button',
							className: `gp-tip-copy${copyState === 'copied' ? ' is-copied' : copyState === 'failed' ? ' is-failed' : ''}`,
							title: label,
							'aria-label': label,
							onClick: copy,
							ref: copyRef,
						},
						copied ? h(CheckIcon, null) : h(CopyIcon, null),
						h('span', { className: 'gp-tip-hash' }, short),
						copied
							? h('span', { className: 'gp-tip-copy-state', role: 'status' }, t('graph.copied'))
							: copyState === 'failed'
								? h('span', { className: 'gp-tip-copy-state is-failed', role: 'status' }, t('graph.tip.copyFailed'))
								: null,
					),
				),
			)
		}

		/**
		 * A per-checkout cache of `commitDetail` answers.
		 *
		 * Hovering a row warms the description once and selecting the same commit
		 * from the diff tab reuses it. The key includes the checkout so two
		 * worktrees never trade answers, and the cache is bounded so a long-lived
		 * panel does not collect every commit ever hovered.
		 * @param {string|undefined} cwd - repository checkout.
		 * @returns {{cached: Function, load: Function}} sync cache lookup and loader.
		 */
		function useCommitDetails(cwd) {
			const cacheRef = useRef(new Map())
			const pendingRef = useRef(new Map())
			const cached = useCallback(
				(hash) => cacheRef.current.get(`${cwd ?? ''}\0${hash}`)?.value,
				[cwd],
			)
			const load = useCallback(
				(hash) => {
					const key = `${cwd ?? ''}\0${hash}`
					const hit = cacheRef.current.get(key)
					if (hit !== undefined) return Promise.resolve(hit.value)
					const pending = pendingRef.current.get(key)
					if (pending !== undefined) return pending
					const request = Promise.resolve()
						.then(() => call('commitDetail', { cwd, hash }))
						.then((answer) => {
							if (answer?.commit !== undefined) {
								cacheRef.current.set(key, { value: answer })
								while (cacheRef.current.size > COMMIT_DETAIL_CACHE_LIMIT) {
									cacheRef.current.delete(cacheRef.current.keys().next().value)
								}
							}
							return answer
						})
						.finally(() => {
							if (pendingRef.current.get(key) === request) pendingRef.current.delete(key)
						})
					pendingRef.current.set(key, request)
					return request
				},
				[cwd],
			)
			return useMemo(() => ({ cached, load }), [cached, load])
		}

		/**
		 * Hover-card state for the graph rows: one show timer, one leave grace and
		 * one detail state at a time. It opens from pointer hover or keyboard focus;
		 * the grace lets the pointer cross into the card, and visible focus on the
		 * row or inside the card keeps the non-modal dialog open. Escape, a resize,
		 * a graph-list scroll or a checkout change closes it.
		 * @param {{cached: Function, load: Function}} commitDetails - detail cache.
		 * @returns {object} card state and the row/card event handlers.
		 */
		function useCommitTip(commitDetails) {
			const [tip, setTip] = useState(undefined)
			const [tipLoad, setTipLoad] = useState(undefined)
			const showTimerRef = useRef(undefined)
			const hideTimerRef = useRef(undefined)
			const showHashRef = useRef(undefined)
			const pointerInCardRef = useRef(false)
			const tokenRef = useRef(0)
			/** The open card, readable synchronously by the leave handler and timers. */
			const tipRef = useRef(undefined)
			tipRef.current = tip

			const clearShow = useCallback(() => {
				if (showTimerRef.current !== undefined) {
					clearTimeout(showTimerRef.current)
					showTimerRef.current = undefined
				}
				showHashRef.current = undefined
			}, [])
			const clearHide = useCallback(() => {
				if (hideTimerRef.current !== undefined) {
					clearTimeout(hideTimerRef.current)
					hideTimerRef.current = undefined
				}
			}, [])
			const close = useCallback(() => {
				clearShow()
				clearHide()
				pointerInCardRef.current = false
				tokenRef.current += 1
				tipRef.current = undefined
				setTip(undefined)
				setTipLoad(undefined)
			}, [clearShow, clearHide])
			const scheduleHide = useCallback(() => {
				clearHide()
				const expected = tipRef.current
				hideTimerRef.current = setTimeout(() => {
					hideTimerRef.current = undefined
					if (tipRef.current === undefined || tipRef.current !== expected) return
					if (pointerInCardRef.current || focusHoldsTip(tipRef.current.row)) return
					pointerInCardRef.current = false
					setTip(undefined)
					setTipLoad(undefined)
				}, COMMIT_TIP_HIDE_MS)
			}, [clearHide])
			const scheduleShow = useCallback(
				(commit, element) => {
					if (commit?.hash === undefined || element === null || element === undefined) return
					clearShow()
					if (tipRef.current?.commit?.hash === commit.hash) {
						clearHide()
						return
					}
					const token = ++tokenRef.current
					showHashRef.current = commit.hash
					showTimerRef.current = setTimeout(() => {
						showTimerRef.current = undefined
						showHashRef.current = undefined
						if (tokenRef.current !== token) return
						if (element.isConnected === false) return
						const bounds = element.getBoundingClientRect?.()
						if (bounds === undefined || (bounds.width === 0 && bounds.height === 0)) return
						const cached = commitDetails.cached(commit.hash)
						pointerInCardRef.current = false
						setTipLoad(
							cached !== undefined
								? { hash: commit.hash, status: 'ready', detail: cached }
								: { hash: commit.hash, status: 'loading' },
						)
						setTip({
							commit,
							anchor: { left: bounds.left, right: bounds.right, top: bounds.top, bottom: bounds.bottom },
							row: element,
						})
					}, COMMIT_TIP_SHOW_MS)
				},
				[clearHide, clearShow, commitDetails],
			)
			const leaveRow = useCallback(
				(hash) => {
					if (showHashRef.current === hash) clearShow()
					if (tipRef.current?.commit?.hash === hash) scheduleHide()
				},
				[clearShow, scheduleHide],
			)
			const focusTip = useCallback(() => {
				clearShow()
				clearHide()
			}, [clearShow, clearHide])
			const enterTip = useCallback(() => {
				pointerInCardRef.current = true
				clearShow()
				clearHide()
			}, [clearShow, clearHide])
			const leaveTip = useCallback(() => {
				pointerInCardRef.current = false
				scheduleHide()
			}, [scheduleHide])

			useEffect(() => {
				if (tip === undefined) return undefined
				const onKeyDown = (event) => {
					if (event.key !== 'Escape') return
					event.preventDefault()
					event.stopPropagation()
					close()
				}
				const onResize = () => {
					close()
				}
				window.addEventListener('keydown', onKeyDown)
				window.addEventListener('resize', onResize)
				return () => {
					window.removeEventListener('keydown', onKeyDown)
					window.removeEventListener('resize', onResize)
				}
			}, [tip, close])

			useEffect(
				() => {
					if (tip === undefined) return undefined
					const hash = tip.commit.hash
					const cached = commitDetails.cached(hash)
					if (cached !== undefined) {
						setTipLoad({ hash, status: 'ready', detail: cached })
						return undefined
					}
					let live = true
					setTipLoad({ hash, status: 'loading' })
					commitDetails.load(hash).then(
						(answer) => {
							if (!live) return
							if (answer?.commit?.hash === hash) setTipLoad({ hash, status: 'ready', detail: answer })
							else setTipLoad({ hash, status: 'error' })
						},
						() => {
							if (live) setTipLoad({ hash, status: 'error' })
						},
					)
					return () => {
						live = false
					}
				},
				[tip, commitDetails],
			)

			useEffect(
				() => () => {
					clearShow()
					clearHide()
					pointerInCardRef.current = false
					tokenRef.current += 1
				},
				[clearShow, clearHide],
			)

			return {
				tip,
				tipLoad,
				showTip: scheduleShow,
				leaveRow,
				stayTip: enterTip,
				leaveTip,
				focusTip,
				blurTip: scheduleHide,
				dismissTip: close,
				resetTip: close,
			}
		}

		/* ------------------------------------------------------------------ */
		/* The panel                                                           */
		/* ------------------------------------------------------------------ */

		/**
		 * Gives the panel a tab face in the Chat View's aside list.
		 *
		 * An aside occupant is not a tab, so there is no tab record to read the
		 * actions from: opening a diff or a file forwards to the right Sidebar
		 * service, which is where this product keeps tabs. A build without that
		 * service answers with a tab that has no actions, and the panel keeps its
		 * rows clickable but stops opening anything.
		 * @returns {Function} the panel's `useTabInfo` prop.
		 */
		function useAsideTabInfo() {
			return useCallback(() => {
				const sidebar = pluginCtx?.get?.('sidebarRight')
				if (sidebar === undefined) return { tab: {} }
				return {
					tab: {
						actions: {
							openTab: (kind, options) => sidebar.openTab(kind, options),
							openResource: (address, options) => sidebar.openResource(address, options),
						},
					},
				}
			}, [])
		}

		/**
		 * The Git panel as an occupant of the Chat View's aside list.
		 *
		 * The Git panel and the Session panel are mutually exclusive: when the
		 * Session panel opens, the Git panel yields its preference and stops
		 * showing; opening the Git panel closes the Session panel through the
		 * host's face. The registration stays in place either way.
		 * @param {object} props - session-scoped aside props.
		 * @returns {object | null} the panel, or null while it is off.
		 */
		function GitPanelAside(props) {
			const enabled = useAsideEnabled()
			const sessionShown = useSessionPanelShown(props.sessionId)
			const useTabInfo = useAsideTabInfo()
			useEffect(() => {
				if (sessionShown && asideEnabled()) setAsideEnabled(false)
			}, [sessionShown])
			if (!enabled || sessionShown) return null
			return h('div', { 'data-git-panel-aside': '' }, h(GitPanelView, { ...props, useTabInfo }))
		}

		/**
		 * Close a Git panel tab left over from the retired right-Sidebar page.
		 * A saved right-Sidebar layout can still carry the old page type; closing
		 * it on restore keeps the panel in the Chat aside from then on.
		 * @param {object} props - session-scoped tab props.
		 * @returns {null} the tab closes itself.
		 */
		function LegacyGitPanelTab(props) {
			const tab = typeof props.useTabInfo === 'function' ? props.useTabInfo().tab : undefined
			const close = tab?.actions?.close
			useEffect(() => {
				if (typeof close === 'function') close()
			}, [])
			return null
		}

		/**
		 * The header switch of the Git panel: one plate beside the Session
		 * panel's own switch, pressed while the Git panel shows.
		 * @param {object} props - session-scoped utility props.
		 * @returns {object} the button.
		 */
		function GitPanelToggle(props) {
			const enabled = useAsideEnabled()
			const sessionShown = useSessionPanelShown(props.sessionId)
			const open = enabled && !sessionShown
			const t = props.t ?? ((key) => key)
			return h(
				'button',
				{
					type: 'button',
					className: 'gp-toggle',
					'data-git-panel-toggle': '',
					'aria-pressed': open,
					'aria-label': t('panel.toggle'),
					title: t('panel.toggle'),
					onClick: () => {
						if (open) setAsideEnabled(false)
						else openAside()
					},
				},
				h(BranchIcon, { size: 16 }),
			)
		}

		/**
		 * The directory name of a worktree path, for the compact switcher. Paths
		 * from Git are platform-shaped, so both separators are recognized.
		 * @param {string | undefined} path - absolute worktree path.
		 * @returns {string} last path segment, or the original text.
		 */
		function worktreeNameOf(path) {
			const text = String(path ?? '').replace(/[\\/]+$/u, '')
			const slash = Math.max(text.lastIndexOf('/'), text.lastIndexOf('\\'))
			return slash === -1 ? text : text.slice(slash + 1)
		}

		/**
		 * Compare two worktree paths the way the browser side can: Git prints
		 * the same spelling on POSIX, while Windows paths may mix separators.
		 * @param {string | undefined} left - first path.
		 * @param {string | undefined} right - second path.
		 * @returns {boolean} whether both name the same directory.
		 */
		function sameWorktreePath(left, right) {
			if (typeof left !== 'string' || typeof right !== 'string' || left === '' || right === '') return false
			const normalize = (value) => value.replace(/\\/gu, '/').replace(/\/+$/u, '')
			return normalize(left) === normalize(right)
		}

		/**
		 * The short label of one worktree row (or a status payload): its branch,
		 * else its detached commit, else its directory name.
		 * @param {object | undefined} entry - worktree row or status payload.
		 * @returns {string} label.
		 */
		function worktreeLabelOf(entry) {
			if (entry === null || entry === undefined) return ''
			if (typeof entry.branch === 'string' && entry.branch !== '') return entry.branch
			if (typeof entry.head === 'string' && entry.head !== '') return entry.head.slice(0, 7)
			if (typeof entry.oid === 'string' && entry.oid !== '') return entry.oid.slice(0, 7)
			return worktreeNameOf(entry.path)
		}

		/** Error codes that have a phrase of their own in the panel's dictionary. */
		const ERROR_KEYS = {
			'permission-denied': 'error.permissionDenied',
		}
		/** Git and Node spell the same filesystem refusal in a few ways. */
		const PERMISSION_FAILURE = /permission denied|access is denied|operation not permitted|eacces|eperm/iu

		/**
		 * The line the panel shows for a failed Host action.
		 *
		 * A branch-in-use refusal names the worktree that holds the branch;
		 * everything else falls back to the Host's own message instead of
		 * hiding it.
		 * @param {Error | undefined} failure - rejection from `call`.
		 * @param {Function} t - translator.
		 * @returns {string} the message.
		 */
		function errorTextOf(failure, t) {
			if (failure === undefined || failure === null) return ''
			if (failure.code === 'branch-in-use' && typeof failure.details?.worktree === 'string') {
				return fill(t('branch.inUseError'), { path: failure.details.worktree })
			}
			// The route's own two refusals: a stale browser sign-in (401) and a
			// connection that is not this host's owner (403, e.g. a shared view).
			// Naming them beats the bare "HTTP 403" the old panel used to show.
			if (failure.code === 'http') {
				const status = Number(failure.details?.status)
				if (status === 401) return t('error.unauthorized')
				if (status === 403) return t('error.forbidden')
			}
			const rawMessage = String(failure.message ?? '')
			const path = typeof failure.details?.path === 'string' ? failure.details.path : ''
			// An older Host (or another action) can still answer with raw git/Node
			// stderr. Translate those refusals in the browser too, so the message is
			// useful without waiting for the Host half to reload.
			if (failure.code !== 'permission-denied' && PERMISSION_FAILURE.test(rawMessage)) {
				const base = path === '' ? t('error.permissionDeniedNoPath') : fill(t('error.permissionDenied'), { path })
				return rawMessage.trim() === '' ? base : `${base}：${rawMessage.trim()}`
			}
			const key = ERROR_KEYS[String(failure.code ?? '')]
			if (key === undefined) return rawMessage
			const reason = typeof failure.details?.reason === 'string' ? failure.details.reason.trim() : ''
			const base =
				key === 'error.permissionDenied' && path === ''
					? t('error.permissionDeniedNoPath')
					: fill(t(key), { path })
			return reason === '' ? base : `${base}：${reason}`
		}

		/**
		 * What clicking a local branch in the branch menu should do.
		 *
		 * A branch checked out in another worktree cannot be checked out again;
		 * Git refuses it. That row becomes a navigation to the worktree that
		 * holds it instead of a dead-end command.
		 * @param {object} branch - branch row from `branches`.
		 * @param {string | undefined} currentRoot - top level of this checkout.
		 * @returns {{kind: 'current' | 'checkout' | 'worktree', path?: string}} decision.
		 */
		function branchActionOf(branch, currentRoot) {
			if (branch?.current === true) return { kind: 'current' }
			const path = typeof branch?.worktree === 'string' ? branch.worktree : ''
			if (path === '') return { kind: 'checkout' }
			if (sameWorktreePath(path, currentRoot)) return { kind: 'current' }
			return { kind: 'worktree', path }
		}

		/**
		 * One row of the worktree selector.
		 *
		 * Clicking a row only switches what the panel reads; the Session's working
		 * directory is never touched by this panel.
		 * @param {object} props - `t`, `entry`, row flags, and the handler.
		 * @returns {object} the row.
		 */
		function WorktreeMenuItem({ t, entry, unavailable, isSession, isCurrent, busy, onSelect }) {
			const label = worktreeLabelOf(entry)
			return h(
				'button',
				{
					type: 'button',
					role: 'menuitem',
					className: `gp-wt-item${isCurrent ? ' active' : ''}`,
					disabled: busy === true || unavailable === true,
					title: entry.path,
					onClick: () => onSelect(entry.path),
				},
				h(WorktreeIcon, { size: 14, className: 'gp-wt-item-icon' }),
				h(
					'span',
					{ className: 'gp-wt-item-main' },
					h('span', { className: 'gp-wt-item-name' }, label),
					h('span', { className: 'gp-wt-item-sub' }, entry.name || worktreeNameOf(entry.path)),
				),
				h(
					'span',
					{ className: 'gp-wt-item-badges' },
					isSession === true ? h('span', { className: 'gp-wt-badge session' }, t('worktree.current')) : null,
					entry.primary === true ? h('span', { className: 'gp-wt-badge' }, t('worktree.primary')) : null,
					entry.bare === true ? h('span', { className: 'gp-wt-badge warn' }, t('worktree.bare')) : null,
					entry.locked === true
						? h('span', { className: 'gp-wt-badge warn', title: entry.lockReason ?? '' }, t('worktree.locked'))
						: null,
					unavailable === true && entry.bare !== true
						? h(
								'span',
								{ className: 'gp-wt-badge warn', title: entry.pruneReason ?? '' },
								entry.prunable === true ? t('worktree.prunable') : t('worktree.missing'),
							)
						: null,
				),
				isCurrent === true ? h('span', { className: 'gp-menu-check' }, h(CheckIcon, null)) : null,
			)
		}

		/**
		 * The worktree bar: the compact current-worktree chip, its selector popover
		 * and the "viewing another worktree" banner.
		 *
		 * It is rendered only while the repository has more than one worktree (or
		 * the reader explicitly switched). Switching the selector changes only
		 * what this panel reads; the Session's working directory is untouched.
		 * @param {object} props - rows, current labels, and callbacks.
		 * @returns {object} the bar.
		 */
		function WorktreeBar({
			t,
			rows,
			sessionRoot,
			viewRoot,
			viewLabel,
			viewDir,
			loading,
			busy,
			viewingOther,
			sessionLabel,
			onSelect,
			onRefresh,
			onReturn,
		}) {
			const [open, setOpen] = useState(false)
			const ref = useRef(null)
			/** Keep the refresh callback current without restarting the open effect. */
			const refreshRef = useRef(onRefresh)
			refreshRef.current = onRefresh

			useEffect(() => {
				if (!open) return undefined
				refreshRef.current?.()
				return undefined
			}, [open])

			useEffect(() => {
				if (!open) return undefined
				const onDown = (event) => {
					if (ref.current !== null && !ref.current.contains(event.target)) setOpen(false)
				}
				const onKey = (event) => {
					if (event.key === 'Escape') setOpen(false)
				}
				document.addEventListener('mousedown', onDown)
				document.addEventListener('keydown', onKey)
				return () => {
					document.removeEventListener('mousedown', onDown)
					document.removeEventListener('keydown', onKey)
				}
			}, [open])

			const choose = (path) => {
				setOpen(false)
				onSelect(path)
			}

			return h(
				'div',
				{ className: 'gp-wt' },
				h(
					'div',
					{ className: 'gp-wt-bar' },
					h(
						'div',
						{ className: 'gp-wt-wrap', ref },
						h(
							'button',
							{
								type: 'button',
								className: 'gp-wt-chip',
								title: fill(t('worktree.select'), { name: viewLabel }),
								'aria-haspopup': 'menu',
								'aria-expanded': open === true,
								onClick: () => setOpen((value) => !value),
							},
							h(WorktreeIcon, { size: 14 }),
							h('span', { className: 'gp-wt-name' }, viewLabel),
							viewDir === '' ? null : h('span', { className: 'gp-wt-dir' }, viewDir),
							viewingOther ? null : h('span', { className: 'gp-wt-badge session' }, t('worktree.current')),
							h(ChevronIcon, { className: 'gp-wt-caret' }),
						),
						open
							? h(
									'div',
									{ className: 'gp-menu gp-wt-menu', role: 'menu' },
									h(
										'div',
										{ className: 'gp-menu-title' },
										t('worktree.label'),
										loading === true || busy === true ? h('span', { className: 'gp-spinner' }) : null,
									),
									h(
										'div',
										{ className: 'gp-wt-menu-hint' },
										t('worktree.menuHint'),
									),
									rows.length === 0
										? h('div', { className: 'gp-note' }, loading === true ? t('worktree.loading') : t('worktree.empty'))
										: rows.map((entry) => {
												const unavailable = entry.bare === true || entry.prunable === true || entry.exists === false
												const isSession = entry.current === true || sameWorktreePath(entry.path, sessionRoot)
												const isCurrent =
													viewingOther === true
														? sameWorktreePath(entry.path, viewRoot)
														: entry.current === true || sameWorktreePath(entry.path, viewRoot)
												return h(WorktreeMenuItem, {
													key: entry.path,
													t,
													entry,
													unavailable,
													isSession,
													isCurrent,
													busy,
													onSelect: choose,
												})
											}),
								)
							: null,
					),
				),
				viewingOther === true
					? h(
							'div',
							{ className: 'gp-wt-banner', role: 'status' },
							h(
								'span',
								{ className: 'gp-wt-banner-text' },
								fill(t('worktree.viewing'), { name: viewLabel }),
								' · ',
								fill(t('worktree.sessionAt'), { name: sessionLabel }),
							),
							h(
								'button',
								{ type: 'button', className: 'gp-wt-return', title: t('worktree.returnTitle'), onClick: onReturn },
								t('worktree.return'),
							),
						)
					: null,
			)
		}

		/**
		 * The panel proper: every hook runs on every render of this component.
		 * @param {object} props - slot props.
		 * @returns {object} the panel content.
		 */
		function GitPanelView(props) {
			const t = props.t ?? ((key) => key)
			const sessionId = props.sessionId
			const useSessions = props.useSessions
			const tabInfo = props.useTabInfo()
			const tabActions = tabInfo?.tab?.actions

			const sessionCwd = useSessionCwd(props.useProjection, useSessions, sessionId)
			const sessionRepoCwd = typeof sessionCwd === 'string' && sessionCwd !== '' ? sessionCwd : undefined
			/**
			 * The Host's own checkout, named by `meta` without needing a `cwd`.
			 *
			 * A Session parked outside a repository (a workspace root, say) still
			 * has a repository worth showing while the user edits this plugin, so
			 * the panel falls back to it instead of rendering an empty page.
			 */
			const [pluginRepo, setPluginRepo] = useState(undefined)
			const [usingFallback, setUsingFallback] = useState(false)
			/**
			 * Panel-local worktree choice: `{ base, path }`, where `base` is the
			 * Session base directory it was chosen against. A Session move makes
			 * the choice stale in the same render, before any effect runs.
			 */
			const [worktreeChoice, setWorktreeChoice] = useState(undefined)
			const baseCwd = (usingFallback ? pluginRepo : undefined) ?? sessionRepoCwd
			const selectedWorktree =
				worktreeChoice !== undefined && worktreeChoice.base === baseCwd ? worktreeChoice.path : undefined
			const cwd = selectedWorktree ?? baseCwd

			const [statusVersion, setStatusVersion] = useState(0)
			const [graphVersion, setGraphVersion] = useState(0)
			/**
			 * Every Host action currently in flight, keyed by what it acts on.
			 *
			 * One shared boolean used to stand for all of them, so a fetch that takes
			 * ten seconds greyed out the whole pane and reported itself through a
			 * spinner on the commit button. An entry per action lets the clicked
			 * control spin in place and lets a read-only fetch leave the rest usable.
			 */
			const [pending, setPending] = useState({})
			const [error, setError] = useState(undefined)
			const [notice, setNotice] = useState(undefined)
			const [confirming, setConfirming] = useState(undefined)
			const [expanded, setExpanded] = useState({ changes: true, graph: true })
			const [graphAll, setGraphAll] = useState(false)
			/** Height of the graph pane, dragged by the separator below the changes. */
			const [graphHeight, setGraphHeight] = useState(() => {
				try {
					const raw = window.localStorage?.getItem('dsh-git-panel:graphHeight')
					const parsed = Number.parseInt(raw ?? '', 10)
					if (Number.isFinite(parsed) && parsed >= 140 && parsed <= 900) return parsed
				} catch {}
				return undefined
			})
			const graphHeightRef = useRef(graphHeight)
			graphHeightRef.current = graphHeight
			const graphPanelRef = useRef(null)
			const startGraphResize = useCallback((event) => {
				event.preventDefault()
				const startY = event.clientY
				// The default is a percentage, so read the rendered pane for the drag's
				// starting point instead of assuming a pixel value.
				const startHeight =
					graphPanelRef.current?.getBoundingClientRect().height ?? graphHeightRef.current ?? 280
				graphHeightRef.current = startHeight
				const move = (moveEvent) => {
					// Dragging all the way down must collapse, not stop at a useless 140px.
					const next = Math.min(900, Math.max(0, startHeight + (startY - moveEvent.clientY)))
					graphHeightRef.current = next
					setGraphHeight(next)
				}
				const up = () => {
					window.removeEventListener('pointermove', move)
					window.removeEventListener('pointerup', up)
					window.removeEventListener('pointercancel', up)
					const settled = graphHeightRef.current
					if (settled < 120) {
						// Snapped shut: reopening uses the percentage default again.
						setExpanded((current) => ({ ...current, graph: false }))
						graphHeightRef.current = undefined
						setGraphHeight(undefined)
						try {
							window.localStorage?.removeItem('dsh-git-panel:graphHeight')
						} catch {}
						return
					}
					const height = settled < 140 ? 140 : settled
					graphHeightRef.current = height
					setGraphHeight(height)
					try {
						window.localStorage?.setItem('dsh-git-panel:graphHeight', String(height))
					} catch {}
				}
				window.addEventListener('pointermove', move)
				window.addEventListener('pointerup', up)
				window.addEventListener('pointercancel', up)
			}, [])
			const [selected, setSelected] = useState(undefined)

			const status = useRoute(cwd, 'status', {}, { enabled: true, poll: POLL_MS, version: statusVersion })
			const rawStatusValue = status.value
			/** A status that names another directory is the previous view's answer. */
			const value = rawStatusValue !== undefined && rawStatusValue.cwd === cwd ? rawStatusValue : undefined
			/**
			 * The repository-level worktree list is read against the Session base
			 * directory, not the panel's selected worktree: switching the panel must
			 * not change which list it is choosing from. It is read on mount, on a
			 * Session move and when the selector opens; it is not part of the poll.
			 */
			const worktreesFeed = useRoute(baseCwd, 'worktrees', {}, { enabled: baseCwd !== undefined })
			const worktreesValue =
				worktreesFeed.value !== undefined && worktreesFeed.value.cwd === baseCwd ? worktreesFeed.value : undefined
			const refreshWorktrees = worktreesFeed.refresh
			/** The newest target for in-flight write/read answers; old answers land nowhere. */
			const cwdRef = useRef(cwd)
			cwdRef.current = cwd
			/** Stable `useState` setter: lets `run` install a status without re-creating itself. */
			const replaceStatus = status.replace

			/** Ask the Host once for the checkout the plugin itself lives in. */
			useEffect(() => {
				let live = true
				call('meta')
					.then((result) => {
						const fallback = typeof result?.fallback === 'string' ? result.fallback : ''
						if (live && fallback !== '') setPluginRepo(fallback)
					})
					.catch(() => {})
				return () => {
					live = false
				}
			}, [])

			/** A new Session directory gets its own chance to be a repository first. */
			useEffect(() => {
				setUsingFallback(false)
			}, [sessionRepoCwd])

			/** A moved Session starts on its own checkout, not on the old selection. */
			useEffect(() => {
				setWorktreeChoice(undefined)
			}, [sessionId, sessionRepoCwd])

			/**
			 * Everything that names a repository path resets with the effective cwd:
			 * a draft commit in worktree A must never be sitting under worktree B's
			 * Commit button. Pure layout preferences (expanded sections, graph height,
			 * refs filter) stay.
			 */
			useEffect(() => {
				setPending({})
				setError(undefined)
				setNotice(undefined)
				setConfirming(undefined)
				setSelected(undefined)
			}, [cwd])

			// No repository here (or no Session directory yet) but the plugin's own
			// checkout exists: show that instead of an empty page. The status must
			// name the Session directory, otherwise it is the previous one's answer,
			// still on screen while the new request runs.
			useEffect(() => {
				if (usingFallback || pluginRepo === undefined) return
				if (sessionRepoCwd === undefined) {
					setUsingFallback(true)
					return
				}
				if (value !== undefined && value.cwd === sessionRepoCwd && value.repo !== true) setUsingFallback(true)
			}, [usingFallback, pluginRepo, sessionRepoCwd, value])
			const repo = value?.repo === true ? value : undefined
			const worktreeRows =
				worktreesValue?.repo === true && Array.isArray(worktreesValue.worktrees) ? worktreesValue.worktrees : []
			const sessionRoot = worktreesValue?.repo === true ? worktreesValue.root : undefined
			const sessionEntry =
				worktreeRows.find((entry) => entry.current === true) ??
				(sessionRoot === undefined ? undefined : worktreeRows.find((entry) => sameWorktreePath(entry.path, sessionRoot)))
			/** Picking the Session's own checkout is "follow the Session", not a pin. */
			useEffect(() => {
				if (selectedWorktree !== undefined && sessionRoot !== undefined && sameWorktreePath(selectedWorktree, sessionRoot)) {
					setWorktreeChoice(undefined)
				}
			}, [selectedWorktree, sessionRoot])
			const viewRoot = repo?.root ?? selectedWorktree ?? sessionRoot ?? baseCwd
			const viewEntry =
				viewRoot === undefined ? undefined : worktreeRows.find((entry) => sameWorktreePath(entry.path, viewRoot))
			const viewLabel =
				worktreeLabelOf(viewEntry) ||
				(repo !== undefined ? branchSummaryOf(repo).label : '') ||
				worktreeNameOf(viewRoot ?? cwd ?? '')
			const viewDir = viewEntry?.name ?? worktreeNameOf(viewRoot ?? cwd ?? '')
			const sessionLabel =
				worktreeLabelOf(sessionEntry) || worktreeNameOf(sessionRoot ?? baseCwd ?? '') || t('worktree.current')
			const showWorktreeBar =
				usingFallback !== true && (worktreeRows.length > 1 || selectedWorktree !== undefined)

			const graph = useGraphFeed(cwd, {
				all: graphAll,
				enabled: repo !== undefined,
				version: graphVersion,
			})
			const graphRows = useMemo(() => layoutGraph(Array.isArray(graph.value?.commits) ? graph.value.commits : []), [graph.value])
			/**
			 * Hover preview state lives beside the feed it explains; a new page of
			 * history or another checkout invalidates any card pointing at the old
			 * row positions.
			 */
			const commitDetails = useCommitDetails(cwd)
			const { tip, tipLoad, showTip, leaveRow, stayTip, leaveTip, focusTip, blurTip, dismissTip, resetTip } =
				useCommitTip(commitDetails)
			/** The copy control inside the card; Tab from a focused row lands here. */
			const tipCopyRef = useRef(null)
			useEffect(() => {
				resetTip()
			}, [cwd, expanded.graph, graph.value, resetTip])
			/** Start the next page as soon as the list is within a screen of its end. */
			const onGraphScroll = useCallback(
				(event) => {
					resetTip()
					const element = event.currentTarget
					if (element.scrollHeight - element.scrollTop - element.clientHeight <= 180) graph.loadMore()
				},
				[graph.loadMore, resetTip],
			)

			/**
			 * Run one Host action.
			 *
			 * Two rules keep the pane feeling live:
			 *
			 *   - the action's own entry is pending, so the control that was clicked
			 *     shows the spinner and says how long it has been running;
			 *   - the answer carries the status the action produced (`settleStatus` in
			 *     the Host half), so the branch chip and the counts flip in the same
			 *     render instead of one round trip after the work finished.
			 *
			 * Only actions that touch the work tree lock the rows; a fetch does not.
			 * `graph` asks for a history reload, and only the actions that can move a
			 * ref send it — staging a file no longer re-reads the whole log.
			 */
			const run = useCallback(
				async (action, payload, options = {}) => {
					if (cwd === undefined) return { ok: false, value: undefined }
					const key = typeof options.key === 'string' ? options.key : action
					const startedAt = Date.now()
					const isCurrent = () => cwdRef.current === cwd
					if (isCurrent()) {
						setPending((current) => ({
							...current,
							[key]: { action, mode: payload?.mode, name: payload?.name, since: startedAt },
						}))
						setError(undefined)
					}
					try {
						const result = await call(action, { cwd, ...(payload ?? {}) })
						// The reader switched worktrees while this was in flight: the
						// action still finished for the old checkout, but none of its UI
						// state may land on the new one.
						if (!isCurrent()) return { ok: true, value: result }
						if (typeof options.notice === 'string' && options.notice !== '') setNotice(options.notice)
						if (result !== null && typeof result === 'object' && result.status !== null && typeof result.status === 'object') {
							replaceStatus(result.status)
						} else {
							setStatusVersion((value2) => value2 + 1)
						}
						if (options.graph === true) setGraphVersion((value2) => value2 + 1)
						options.onDone?.(result)
						return { ok: true, value: result }
					} catch (failure) {
						if (isCurrent()) setError(failure)
						return { ok: false, value: undefined }
					} finally {
						if (isCurrent()) {
							setPending((current) => {
								// A slower earlier request must not clear the entry a newer one
								// just put there.
								if (current[key]?.since !== startedAt) return current
								const next = { ...current }
								delete next[key]
								return next
							})
							if (options.clearConfirm !== false) setConfirming(undefined)
						}
					}
				},
				[cwd, replaceStatus],
			)

			/**
			 * What the header should say is running, if anything.
			 *
			 * A checkout reports the branch it is moving to; a network verb reports
			 * which of fetch / pull / push / sync it is running.
			 */
			const networkPending = pending.network
			const checkoutPending = pending.checkout
			const progress =
				networkPending !== undefined
					? {
							label: t(NETWORK_LABELS[String(networkPending.mode ?? 'fetch')] ?? 'status.busy'),
							since: networkPending.since,
						}
					: checkoutPending === undefined
						? undefined
						: {
								label: fill(t('status.switching'), { name: String(checkoutPending.name ?? '') }),
								since: checkoutPending.since,
							}

			/**
			 * Whether the work tree is being changed right now.
			 *
			 * Rows and the commit box wait for those; a fetch or a push only touches
			 * refs, so it leaves them alone and the pane never freezes on the network.
			 */
			const workTreePending = Object.keys(pending).filter((key) => key !== 'network')
			const busy =
				workTreePending.length > 0 ||
				(networkPending !== undefined && networkPending.mode !== 'fetch' && networkPending.mode !== 'push')

			useEffect(() => {
				if (notice === undefined) return undefined
				const timer = setTimeout(() => setNotice(undefined), 3200)
				return () => clearTimeout(timer)
			}, [notice])

			/**
			 * Open one file's diff in a new tab.
			 *
			 * The worktree group holds both modified and untracked files, so the
			 * row's own porcelain code decides whether git can diff it: an
			 * untracked path has no index entry, and `git diff` on it is empty —
			 * the Host renders those as an all-additions patch instead.
			 */
			const openDiff = useCallback(
				(entry, group) => {
					if (tabActions === undefined) return
					tabActions.openTab(DIFF_KIND, { params: diffRequestFor(entry, group, repo?.cwd) })
				},
				[tabActions, repo],
			)

			/** Open one commit's changes in the right Sidebar, expanding it if needed. */
			const openCommitDiff = useCallback(
				(commit) => {
					if (typeof tabActions?.openTab !== 'function') return
					const params = commitDiffRequest(commit, cwd)
					if (params.hash === '') return
					try {
						tabActions.openTab(DIFF_KIND, { params })
					} catch (failure) {
						setError(failure)
					}
				},
				[cwd, tabActions],
			)

			/** Open one changed file itself — the same previewer a file link uses. */
			const openFile = useCallback(
				(entry) => {
					if (tabActions === undefined || repo === undefined) return
					try {
						tabActions.openResource(fileAddress(sessionId, repo.root, entry.path))
					} catch (failure) {
						setError(failure)
					}
				},
				[tabActions, repo, sessionId],
			)

			/** Open every working-tree change as one preview page. */
			const openAllDiff = useCallback(() => {
				if (tabActions === undefined) return
				tabActions.openTab(DIFF_KIND, { params: { all: true, cwd: repo?.cwd } })
			}, [tabActions, repo])

			/**
			 * Header actions per section: staging lives with the list it acts on.
			 *
			 * The order is the plan's (Cursor's group order); each verb is
			 * disabled from its own precondition rather than from a shared flag.
			 * @param {string} id - section id.
			 * @returns {object[]} the section's buttons.
			 */
			function sectionHeaderActions(id) {
				if (repo === undefined) return []
				const buttons = {
					stageMerge: () =>
						h(
							IconButton,
							{
								key: 'stageMerge',
								label: t('changes.stageAllMerge'),
								disabled: busy,
								onClick: () => run('stage', { paths: (repo.conflicts ?? []).map((entry) => entry.path) }),
							},
							h(PlusIcon, null),
						),
					unstageAll: () =>
						h(
							IconButton,
							{
								key: 'unstage',
								label: t('changes.unstageAll'),
								disabled: busy,
								onClick: () => run('unstage', { paths: (repo.staged ?? []).map((entry) => entry.path) }),
							},
							h(MinusIcon, null),
						),
					previewAll: () => h(IconButton, { key: 'preview', label: t('changes.previewAll'), onClick: openAllDiff }, h(DiffIcon, null)),
					discardAll: () =>
						h(
							IconButton,
							{
								key: 'discard',
								label: t('changes.discardAll'),
								danger: true,
								disabled: busy,
								onClick: () => setConfirming({ kind: 'discardAll' }),
							},
							h(UndoIcon, null),
						),
					stageAll: () =>
						h(
							IconButton,
							{
								key: 'stage',
								label: t('changes.stageAll'),
								disabled: busy || stageAllPaths(repo).length === 0,
								onClick: () => run('stage', { paths: stageAllPaths(repo) }),
							},
							h(PlusIcon, null),
						),
				}
				return sectionActionPlan(id)
					.map((action) => buttons[action]?.())
					.filter((button) => button !== undefined && button !== null)
			}

			/** Send one conflicted file to the conversation input. */
			const quoteConflict = useCallback(
				async (entry) => {
					if (cwd === undefined) return
					const requestCwd = cwd
					const header = fill(t('conflict.quoteHeader'), { path: entry.path, branch: repo?.branch ?? 'HEAD' })
					let snippet = ''
					try {
						const patch = await call('diff', { cwd: requestCwd, path: entry.path }, undefined)
						if (cwdRef.current !== requestCwd) return
						snippet = conflictSnippet(patch?.patch)
					} catch (failure) {
						if (cwdRef.current === requestCwd) setError(failure)
						return
					}
					const text = `${header}\n\n\`\`\`diff\n${snippet}\n\`\`\`\n`
					setNotice(insertIntoComposer(sessionId, text) ? t('conflict.quoted') : t('conflict.copied'))
				},
				[cwd, repo, sessionId, t],
			)

			/**
			 * Publish this panel's action set for the shared context menu.
			 *
			 * The menu contribution is registered once at plugin scope, but its
			 * actions are these closures. A ref keeps them current without
			 * re-registering on every render, and the cleanup removes only this
			 * panel's entry.
			 */
			const [panelId] = useState(() => (panelInstanceSeq += 1))
			const runtimeRef = useRef(undefined)
			runtimeRef.current = {
				t,
				run,
				openDiff,
				openFile,
				quoteConflict,
				confirmDiscard: (entry, group) => setConfirming(discardConfirmationFor(entry, group)),
				copyPath: (path) => {
					try {
						const write = navigator.clipboard?.writeText
						// A page served over plain HTTP has no clipboard; saying "copied"
						// there would be a lie, so that path reports the failure instead.
						if (typeof write !== 'function') throw new Error(t('menu.failed.copy'))
						Promise.resolve(write.call(navigator.clipboard, path)).then(
							() => setNotice(t('menu.copiedPath')),
							() => setError(new Error(t('menu.failed.copy'))),
						)
					} catch {
						setError(new Error(t('menu.failed.copy')))
					}
				},
			}
			useEffect(() => {
				if (typeof sessionId !== 'string' || sessionId === '') return undefined
				return attachPanelRuntime(sessionId, panelId, runtimeRef)
			}, [sessionId, panelId])

			/** Select one commit and open its changes in the right Sidebar. */
			const selectCommit = useCallback(
				(commit) => {
					dismissTip()
					setSelected(commit.hash)
					openCommitDiff(commit)
				},
				[dismissTip, openCommitDiff],
			)

			/** Copy the full hash behind the hover card's short form. */
			const copyCommitHash = useCallback(
				(commit) => {
					const write = navigator.clipboard?.writeText
					if (typeof write !== 'function') return Promise.reject(new Error(t('menu.failed.copy')))
					return Promise.resolve(write.call(navigator.clipboard, commit.hash))
				},
				[t],
			)

			const onCommit = useCallback(
				async (payload) => {
					const requestCwd = cwdRef.current
					const outcome = await run('commit', payload, { graph: true, clearConfirm: false })
					if (outcome.ok !== true) return false
					// 提交即同步：先 commit，再 push（失败会走到下面的 error）。
					// 两个答复都带 status，芯片不必再等一次往返。
					const pushed = await run('network', { mode: 'push' }, { key: 'network', graph: true, clearConfirm: false })
					const hash = outcome.value?.hash
					if (cwdRef.current === requestCwd) {
						setNotice(
							fill(pushed.ok === true ? t('commit.donePushed') : t('commit.done'), {
								hash: typeof hash === 'string' ? hash : '',
							}),
						)
					}
					return true
				},
				[run, t],
			)

			/** One refresh verb for the whole pane: status and history together. */
			const refreshAll = useCallback(() => {
				// The history is reloaded through its version; the status is read here
				// and once, with `force` — a refresh answered from the Host's short read
				// cache looks like a button that does nothing.
				setGraphVersion((value2) => value2 + 1)
				status.refresh?.(true, { force: true })
				refreshWorktrees?.(true)
			}, [status, refreshWorktrees])

			const sectionToggle = (name) => () => setExpanded((current) => ({ ...current, [name]: current[name] !== true }))

			/** Switch branches; the answer already carries the status that follows. */
			const checkoutBranch = useCallback((name) => run('checkout', { name }, { graph: true }), [run])

			/**
			 * Switch the panel's view to a registered worktree. Choosing the
			 * Session's own worktree returns to "follow the Session"; this never
			 * changes what directory the Session works in.
			 */
			const selectWorktree = (path) => {
				if (usingFallback === true) return
				if (typeof path !== 'string' || path === '') return
				const row = worktreeRows.find((entry) => sameWorktreePath(entry.path, path))
				if (row?.current === true || sameWorktreePath(path, sessionRoot)) {
					setWorktreeChoice(undefined)
					return
				}
				if (baseCwd === undefined) return
				setWorktreeChoice({ base: baseCwd, path })
			}

			const returnToSession = () => setWorktreeChoice(undefined)

			const retryWorktree = () => {
				status.refresh?.(true, { force: true })
				refreshWorktrees?.(true)
			}

			if (cwd === undefined) {
				return h('div', { className: 'gp-root' }, h('div', { className: 'gp-note' }, t('empty.noRepo')))
			}

			if (selectedWorktree !== undefined && value !== undefined && value.repo !== true) {
				return h(
					'div',
					{ className: 'gp-root gp-panel' },
					showWorktreeBar
						? h(WorktreeBar, {
								t,
								rows: worktreeRows,
								sessionRoot,
								viewRoot,
								viewLabel,
								viewDir,
								loading: worktreesFeed.loading,
								busy,
								viewingOther: true,
								sessionLabel,
								onSelect: selectWorktree,
								onRefresh: refreshWorktrees,
								onReturn: returnToSession,
							})
						: null,
					h(
						'div',
						{ className: 'gp-wt-missing', role: 'alert' },
						h('span', { className: 'gp-wt-missing-icon' }, h(ChangeConflictIcon, null)),
						h('span', { className: 'gp-wt-missing-title' }, t('worktree.missingTitle')),
						h('span', { className: 'gp-wt-missing-hint' }, fill(t('worktree.missingHint'), { path: selectedWorktree })),
						h(
							'div',
							{ className: 'gp-wt-missing-actions' },
							h('button', { type: 'button', className: 'gp-primary', onClick: returnToSession }, t('worktree.return')),
							h('button', { type: 'button', className: 'gp-wt-retry', onClick: retryWorktree }, t('worktree.retry')),
						),
					),
				)
			}

			if (value !== undefined && value.repo !== true) {
				return h('div', { className: 'gp-root' }, h('div', { className: 'gp-note' }, t('empty.noRepo')))
			}

			/** Cursor/VS Code split: staged on its own, everything else in one list. */
			const worktreeEntries = [...(repo?.changes ?? []), ...(repo?.untracked ?? [])]
			const sections = [
				{ id: 'conflicts', title: t('changes.conflicts'), entries: repo?.conflicts ?? [] },
				{ id: 'staged', title: t('changes.staged'), entries: repo?.staged ?? [] },
				{ id: 'worktree', title: t('changes.worktree'), entries: worktreeEntries },
			].filter((section) => section.id === 'worktree' || section.entries.length > 0)
			/** Any change at all, conflicts included: drives the empty state. */
			const hasChanges =
				(repo?.conflicts?.length ?? 0) + (repo?.staged?.length ?? 0) + (repo?.changes?.length ?? 0) + (repo?.untracked?.length ?? 0) > 0

			return h(
				'div',
				{ className: 'gp-root gp-panel' },
				error === undefined
					? null
					: h(
							'div',
							{ className: 'gp-error', role: 'alert' },
							h('span', { className: 'gp-error-icon' }, h(ChangeConflictIcon, null)),
							h(
								'span',
								{ className: 'gp-error-text' },
								`${t('error.title')}：${errorTextOf(error, t)}`,
							),
							h(IconButton, { label: t('error.dismiss'), onClick: () => setError(undefined) }, h('span', { 'aria-hidden': 'true' }, '✕')),
				),
				notice === undefined ? null : h('div', { className: 'gp-toast', role: 'status' }, h(CheckIcon, null), h('span', null, notice)),
				h(
					'div',
					{ className: 'gp-layout' },
					h(
						'div',
						{ className: 'gp-main' },
						showWorktreeBar
							? h(WorktreeBar, {
								t,
								rows: worktreeRows,
								sessionRoot,
								viewRoot,
								viewLabel,
								viewDir,
								loading: worktreesFeed.loading,
								busy,
								viewingOther: selectedWorktree !== undefined,
								sessionLabel,
								onSelect: selectWorktree,
								onRefresh: refreshWorktrees,
								onReturn: returnToSession,
							})
							: null,
						h(CommitBox, {
							// The draft message belongs to one checkout: remount on switch.
							key: `commit:${cwd ?? ''}`,
							t,
							status: repo,
							busy,
							onCommit,
						}),
						h(
							'div',
							{ className: 'gp-changes' },
							repo === undefined
								? h('div', { className: 'gp-note' }, t('empty.loading'))
								: sections.map((section) =>
								h(
									'div',
									{
										className: `gp-section${section.id === 'worktree' && hasChanges === false ? ' gp-section-empty' : ''}`,
										key: section.id,
									},
									h(SectionHeader, {
										t,
										title: section.title,
										count: section.entries.length,
										expanded: expanded[section.id] !== false,
										onToggle: sectionToggle(section.id),
										actions: sectionHeaderActions(section.id),
									}),
									expanded[section.id] === false
										? null
										: section.entries.length === 0
											? section.id === 'worktree' && hasChanges === false
												? h(
														'div',
														{ className: 'gp-empty' },
														h('span', { className: 'gp-empty-icon' }, h(SuccessIcon, null)),
														h('span', { className: 'gp-empty-title' }, t('empty.cleanTitle')),
														h('span', { className: 'gp-empty-hint' }, t('empty.cleanHint')),
													)
												: null
											: section.entries.map((entry) =>
												h(ChangeRow, {
													key: `${section.id}:${entry.path}`,
													entry,
													group: section.id,
													busy,
													t,
													sessionId,
													panelId,
													useContextMenu: props.useContextMenu,
													onOpenDiff: openDiff,
													onOpenFile: openFile,
													onStage: (target) => run('stage', { paths: [target.path] }),
													onUnstage: (target) => run('unstage', { paths: [target.path] }),
													onDiscard: (target, kind) => setConfirming(discardConfirmationFor(target, kind)),
													onQuote: quoteConflict,
												}),
											),
								),
							),
						),
					),
				expanded.graph === false
					? null
					: h('div', {
							className: 'gp-resizer',
							role: 'separator',
							'aria-orientation': 'horizontal',
							title: t('graph.resize'),
							onPointerDown: startGraphResize,
						}),
				h(
					'div',
					{
						className: 'gp-graph-panel',
						ref: graphPanelRef,
						'data-collapsed': expanded.graph === false ? '' : undefined,
						style: expanded.graph === false
							? null
							: { '--gp-graph-height': graphHeight === undefined ? DEFAULT_GRAPH_HEIGHT : `${graphHeight}px` },
					},
					h(SectionHeader, {
						t,
						variant: 'graph',
						title: t('graph.title'),
						expanded: expanded.graph,
						onToggle: sectionToggle('graph'),
						actions: [
							repo === undefined
								? h('span', { className: 'gp-branch gp-branch-waiting', key: 'branch' }, h('span', { className: 'gp-spinner' }), h('span', { className: 'gp-branch-name' }, t('empty.loading')))
								: h(BranchMenu, {
										key: `branch:${cwd ?? ''}`,
										t,
										repo,
										busy,
										pending: checkoutPending?.name,
										placement: 'up',
										onCheckout: checkoutBranch,
										onViewWorktree: usingFallback === true ? undefined : selectWorktree,
									}),
							h(
								IconButton,
								{
									key: 'refs',
									label: graphAll ? t('graph.head') : t('graph.all'),
									active: graphAll,
									onClick: () => setGraphAll((value2) => !value2),
								},
								h(GraphRefsIcon, null),
							),
							repo === undefined
								? null
								: h(
										IconButton,
										{
											key: 'fetch',
											label: t('status.fetch'),
											className: 'gp-btn-fetch',
											busy: networkPending?.mode === 'fetch',
											// Two network verbs at once would race for the same refs.
											disabled: networkPending !== undefined || checkoutPending !== undefined,
											onClick: () => run('network', { mode: 'fetch' }, { key: 'network', graph: true }),
										},
										h(CloudIcon, null),
									),
							repo === undefined
								? null
								: h(
										IconButton,
										{
											key: 'sync',
											label: t('status.sync'),
											busy: networkPending !== undefined && networkPending.mode !== 'fetch',
											disabled: networkPending !== undefined || checkoutPending !== undefined,
											onClick: () => run('network', { mode: 'sync' }, { key: 'network', graph: true }),
										},
										h(SyncIcon, null),
									),
							h(IconButton, { key: 'refresh', label: t('status.refresh'), disabled: busy, onClick: refreshAll }, h(RefreshIcon, null)),
						],
					}),
					progress === undefined ? null : h(ProgressStrip, { label: progress.label, since: progress.since }),
					expanded.graph !== true
						? null
						: h(
								'div',
								{ className: 'gp-graph-list', onScroll: onGraphScroll },
								graph.loading === true && graphRows.rows.length === 0
									? h('div', { className: 'gp-note' }, t('graph.loading'))
									: graph.error !== undefined && graphRows.rows.length === 0
										? h(
												'div',
												{ className: 'gp-note gp-graph-load-error', role: 'alert' },
												h('span', { className: 'gp-graph-more-text' }, fill(t('graph.loadFailed'), { message: graph.error.message })),
												h(
													'button',
													{
														type: 'button',
														className: 'gp-graph-retry',
														onClick: () => setGraphVersion((value2) => value2 + 1),
													},
													t('graph.retry'),
												),
											)
										: graphRows.rows.length === 0
											? h('div', { className: 'gp-note' }, t('graph.empty'))
											: h(
												'div',
												{ className: 'gp-graph' },
												graphRows.rows.map((row) =>
													h(
														'div',
														{
															key: row.commit.hash,
															className: `gp-graph-row${selected === row.commit.hash ? ' selected' : ''}`,
															onClick: () => selectCommit(row.commit),
															onFocus: (event) => showTip(row.commit, event.currentTarget),
															onBlur: (event) => {
																const next = event.relatedTarget
																if (
																	next !== null
																	&& next !== undefined
																	&& typeof next.closest === 'function'
																	&& next.closest('.gp-commit-tip') !== null
																) {
																	return
																}
																leaveRow(row.commit.hash)
															},
															onPointerEnter: (event) => {
																if (event.pointerType !== 'touch') showTip(row.commit, event.currentTarget)
															},
															onPointerLeave: (event) => {
																if (event.pointerType !== 'touch') leaveRow(row.commit.hash)
															},
															onPointerCancel: () => leaveRow(row.commit.hash),
															onContextMenu: () => dismissTip(),
															role: 'button',
															tabIndex: 0,
															onKeyDown: (event) => {
																let focusVisible = false
																try {
																	focusVisible = event.currentTarget.matches(':focus-visible')
																} catch {}
																if (
																	event.key === 'Tab'
																	&& event.shiftKey !== true
																	&& focusVisible
																	&& tip?.commit.hash === row.commit.hash
																) {
																	const copy = tipCopyRef.current
																	const card = copy?.closest?.('.gp-commit-tip') ?? copy
																	if (card !== null && card !== undefined && typeof card.focus === 'function') {
																		event.preventDefault()
																		card.focus()
																		return
																	}
																}
																if (event.key === 'Enter') selectCommit(row.commit)
															},
														},
														h(GraphCanvas, { row, laneCount: graphRows.laneCount }),
														h(
															'div',
															{ className: 'gp-graph-main' },
															h(
																'div',
																{ className: 'gp-graph-subject' },
																// Subject first, ref badges after: the subject
																// keeps one fixed indent on every row instead
																// of being pushed right by its labels.
																h('span', { className: 'gp-subject-text' }, row.commit.subject === '' ? t('graph.noSubject') : row.commit.subject),
																h(Refs, { refs: row.commit.refs, upstream: graph.value?.upstream, all: graphAll }),
															),
															h(
																'div',
																{ className: 'gp-graph-meta' },
																h('span', { className: 'gp-hash' }, row.commit.short),
																h('span', null, row.commit.author),
																h('span', null, relativeTime(row.commit.at, Date.now(), t)),
															),
														),
													),
												),
												h(GraphFooter, {
													t,
													error: graph.error,
													loadingMore: graph.loadingMore,
													hasMore: graph.hasMore,
													count: graphRows.rows.length,
													onLoadMore: graph.loadMore,
												}),
											),
								),
				),
				),
				confirming === undefined
					? null
					: h(ConfirmDialog, {
							t,
							confirming,
							repo,
							busy,
							onCancel: () => setConfirming(undefined),
							onConfirm: () => {
								/** One request per confirmation, so a stale row cannot widen it. */
								let request
								let count
								if (confirming.kind === 'discardOne') {
									request = confirming.request ?? discardRequestFor({ path: confirming.path, code: confirming.untracked === true ? '??' : '' }, confirming.group)
									count = (request.paths?.length ?? 0) + (request.untracked?.length ?? 0)
								} else {
									const paths = [...(repo?.staged ?? []), ...(repo?.changes ?? [])].map((entry) => entry.path)
									const untracked = (repo?.untracked ?? []).map((entry) => entry.path)
									request = { paths, untracked }
									count = paths.length + untracked.length
								}
								if (count === 0) {
									setConfirming(undefined)
									return
								}
								run('discard', request).then((outcome) => {
									if (outcome.ok !== true) return
									setNotice(fill(t(count === 1 ? 'discard.doneOne' : 'discard.done'), { count }))
								})
							},
						}),
				tip === undefined
					? null
					: createPortal(
							h(CommitTip, {
								key: tip.commit.hash,
								t,
								commit: tip.commit,
								upstream: graph.value?.upstream,
								load: tipLoad,
								anchor: tip.anchor,
								onCopy: copyCommitHash,
								copyRef: tipCopyRef,
								onPointerEnter: stayTip,
								onPointerLeave: leaveTip,
								onFocus: focusTip,
								onBlur: blurTip,
							}),
							document.body,
						),
			)
		}

		/** Every path a "stage all" click should add. */
		function stageAllPaths(repo) {
			const paths = [...(repo?.untracked ?? []), ...(repo?.changes ?? []), ...(repo?.conflicts ?? [])].map((entry) => entry.path)
			return paths
		}

		/** Counter for the dialog's per-mount aria ids. */
		let confirmSequence = 0

		/**
		 * The confirmation dialog: a discard never happens on one click.
		 *
		 * It is a real window-level modal, portaled to <body>, not a card squeezed
		 * into the narrow Git column. The layout follows the local Claude skin:
		 * a serif-leaning title, a quiet explanation, a tinted target row, and
		 * pill actions like the skin's own confirmation dialog -- Cancel is an
		 * outlined pill and the confirm action is the solid brand-accent pill.
		 * The target row reuses FileTypeIcon, so its file icon is the same VSCode
		 * Icons glyph the change row shows.
		 * @param {object} props - `t`, `confirming`, `repo`, `busy` and the handlers.
		 * @returns {object} the dialog.
		 */
		function ConfirmDialog({ t, confirming, repo, busy, onCancel, onConfirm }) {
			const discardingOne = confirming.kind === 'discardOne'
			const counts = repo?.counts ?? {}
			const addedCount = [...(repo?.staged ?? []), ...(repo?.changes ?? [])].filter((entry) => entry?.letter === 'A').length
			const untrackedCount = repo?.untracked?.length ?? counts.untracked ?? 0
			const trackedCount = (repo?.staged?.length ?? counts.staged ?? 0) + (repo?.changes?.length ?? counts.changes ?? 0)
			const totalCount = trackedCount + untrackedCount
			const restoreCount = Math.max(0, trackedCount - addedCount)
			const deleteCount = untrackedCount + addedCount
			const newFile =
				discardingOne
				&& (confirming.newFile === true
					|| confirming.group === 'untracked'
					|| (confirming.request?.untracked?.length ?? 0) > 0)
			const title = discardingOne ? t('confirm.discardOne') : t('confirm.discardAll')
			const text = discardingOne
				? t(newFile ? 'confirm.discardNewBody' : 'confirm.discardOneBody')
				: fill(
						t(
							restoreCount > 0 && deleteCount > 0
								? 'confirm.discardAllBody'
								: restoreCount > 0
									? totalCount === 1
										? 'confirm.discardAllTrackedOneBody'
										: 'confirm.discardAllTrackedBody'
									: totalCount === 1
										? 'confirm.discardAllNewOneBody'
										: 'confirm.discardAllNewBody',
						),
						{ count: totalCount },
					)
			const label = t('confirm.discard')
			const targetPath = discardingOne ? String(confirming.path ?? '') : ''
			const dialogRef = useRef(null)
			// One dialog can be open per mounted panel; a per-mount suffix keeps
			// their aria ids from colliding when two Chat views coexist.
			const [id] = useState(() => `gp-confirm-${(confirmSequence += 1)}`)
			const titleId = `${id}-title`
			const textId = `${id}-text`
			const targetId = `${id}-target`
			const describedBy = targetPath === '' ? textId : `${textId} ${targetId}`
			/**
			 * The element that held focus before the dialog rendered: sampled in
			 * state before autoFocus moves focus to Cancel, so closing can hand the
			 * row its keyboard position back.
			 */
			const [opener] = useState(() => (typeof document !== 'undefined' ? document.activeElement : null))
			/** True only for a press that starts on the scrim; drag-selecting must not dismiss. */
			const scrimPressRef = useRef(false)
			useEffect(() => {
				return () => {
					if (opener === null || opener === undefined) return
					// The row action is hover-only and may have left the layout by now;
					// its row is the persistent focus target in that case.
					const visible = typeof opener.getClientRects === 'function' && opener.getClientRects().length > 0
					const target = visible ? opener : opener.closest?.('.gp-row')
					if (target === null || target === undefined || target.isConnected === false) return
					if (typeof target.focus !== 'function') return
					try {
						target.focus({ preventScroll: true })
					} catch {}
				}
			}, [opener])
			useEffect(() => {
				const onKey = (event) => {
					if (event.key !== 'Escape') return
					event.preventDefault()
					event.stopPropagation()
					if (busy !== true) onCancel()
				}
				window.addEventListener('keydown', onKey, true)
				return () => window.removeEventListener('keydown', onKey, true)
			}, [busy, onCancel])
			/** Both buttons disable while the Host writes; park focus on the dialog. */
			useEffect(() => {
				if (busy === true) dialogRef.current?.focus?.()
			}, [busy])
			/** Keep Tab inside the two decisions: the panel behind stays inert. */
			const trapTab = (event) => {
				if (event.key !== 'Tab') return
				const focusable = dialogRef.current?.querySelectorAll?.('button:not(:disabled)') ?? []
				if (focusable.length === 0) {
					event.preventDefault()
					dialogRef.current?.focus?.()
					return
				}
				const first = focusable[0]
				const last = focusable[focusable.length - 1]
				const active = document.activeElement
				const inside = dialogRef.current?.contains?.(active) === true
				if (event.shiftKey) {
					if (active === first || active === dialogRef.current || inside === false) {
						event.preventDefault()
						last.focus()
					}
				} else if (active === last || active === dialogRef.current || inside === false) {
					event.preventDefault()
					first.focus()
				}
			}
			const scrim = h(
				'div',
				{
					className: 'gp-confirm-scrim',
					onMouseDown: (event) => {
						scrimPressRef.current = event.target === event.currentTarget
					},
					onClick: (event) => {
						const startedOnScrim = scrimPressRef.current
						scrimPressRef.current = false
						if (startedOnScrim && busy !== true && event.target === event.currentTarget) onCancel()
					},
				},
				h(
					'div',
					{
						className: 'gp-confirm',
						role: 'alertdialog',
						'aria-modal': 'true',
						'aria-busy': busy === true ? true : undefined,
						'aria-labelledby': titleId,
						'aria-describedby': describedBy,
						tabIndex: -1,
						ref: dialogRef,
						onKeyDown: trapTab,
					},
					h(
						'div',
						{ className: 'gp-confirm-body' },
						h('h2', { className: 'gp-confirm-title', id: titleId }, title),
						h('p', { className: 'gp-confirm-text', id: textId }, text),
						targetPath === ''
							? null
							: h(
									'div',
									{ className: 'gp-confirm-target', id: targetId },
									h(
										'span',
										{ className: 'gp-confirm-target-icon', 'aria-hidden': 'true' },
										h(FileTypeIcon, { path: targetPath }),
									),
									h('span', { className: 'gp-confirm-target-path', title: targetPath }, targetPath),
								),
					),
					h(
						'div',
						{ className: 'gp-confirm-actions' },
						h(
							'button',
							{
								type: 'button',
								className: 'gp-confirm-cancel',
								disabled: busy === true,
								autoFocus: true,
								onClick: onCancel,
							},
							t('confirm.cancel'),
						),
						h(
							'button',
							{
								type: 'button',
								className: 'gp-danger',
								disabled: busy === true,
								'aria-busy': busy === true ? true : undefined,
								onClick: onConfirm,
							},
							busy === true ? h('span', { className: 'gp-spinner' }) : null,
							label,
						),
					),
				),
			)
			return createPortal(scrim, document.body)
		}

		/**
		 * What the branch chip says: the checked-out name (or the short hash when
		 * detached) plus the divergence the old toolbar used to show as three
		 * separate tags.
		 * @param {object} repo - status payload.
		 * @returns {{label: string, detached: boolean, ahead: number, behind: number}} chip facts.
		 */
		function branchSummaryOf(repo) {
			const detached = repo?.detached === true
			const raw = detached ? String(repo?.oid ?? '') : String(repo?.branch ?? '')
			const label = detached ? raw.slice(0, 7) || 'HEAD' : raw
			return {
				label,
				detached,
				ahead: Number(repo?.ahead) || 0,
				behind: Number(repo?.behind) || 0,
			}
		}

		/**
		 * The branch chip and its checkout menu.
		 *
		 * It lives in the graph header now, which sits at the bottom of the pane,
		 * so the menu opens upward (`placement="up"`); a downward popover would be
		 * clipped by the sidebar.
		 */
		function BranchMenu({ t, repo, busy, pending, onCheckout, onViewWorktree, placement }) {
			const [open, setOpen] = useState(false)
			const [branches, setBranches] = useState(undefined)
			const [loadingRefs, setLoadingRefs] = useState(false)
			const ref = useRef(null)
			const summary = branchSummaryOf(repo)

			/**
			 * Re-read the ref list every time the menu opens.
			 *
			 * It used to be fetched once and kept for the life of the pane, so after a
			 * checkout the menu still marked the branch the user had just left as
			 * current. The previous list stays on screen while the new one loads: the
			 * menu opens instantly and settles a moment later.
			 */
			useEffect(() => {
				if (!open) return undefined
				let live = true
				setLoadingRefs(true)
				call('branches', { cwd: repo.cwd })
					.then((next) => {
						if (live) setBranches(next)
					})
					.catch(() => {
						if (live) setBranches((current) => current ?? { local: [], remote: [], tags: [] })
					})
					.finally(() => {
						if (live) setLoadingRefs(false)
					})
				return () => {
					live = false
				}
			}, [open, repo.cwd, repo.branch, repo.ahead, repo.behind])

			useEffect(() => {
				if (!open) return undefined
				const onDown = (event) => {
					if (ref.current !== null && !ref.current.contains(event.target)) setOpen(false)
				}
				const onKey = (event) => {
					if (event.key === 'Escape') setOpen(false)
				}
				document.addEventListener('mousedown', onDown)
				document.addEventListener('keydown', onKey)
				return () => {
					document.removeEventListener('mousedown', onDown)
					document.removeEventListener('keydown', onKey)
				}
			}, [open])

			const diverged = summary.ahead + summary.behind
			const detail = [
				`${t('branch.current')}: ${summary.label}`,
				summary.detached ? t('branch.detached') : '',
				summary.ahead > 0 ? fill(t('branch.ahead'), { count: summary.ahead }) : '',
				summary.behind > 0 ? fill(t('branch.behind'), { count: summary.behind }) : '',
			].filter((part) => part !== '').join(' · ')

			// A checkout in flight owns the chip: it names the branch being moved to,
			// so the click is answered immediately instead of after `git checkout`.
			if (pending !== undefined) {
				const switching = fill(t('status.switching'), { name: String(pending) })
				return h(
					'div',
					{ className: 'gp-menu-wrap', ref },
					h(
						'button',
						{ type: 'button', className: 'gp-branch gp-branch-pending', title: switching, disabled: true, 'aria-busy': true },
						h('span', { className: 'gp-spinner' }),
						h('span', { className: 'gp-branch-name' }, String(pending)),
					),
				)
			}

			return h(
				'div',
				{ className: 'gp-menu-wrap', ref },
				h(
					'button',
					{
						type: 'button',
						className: 'gp-branch',
						title: detail,
						'aria-haspopup': 'menu',
						'aria-expanded': open === true,
						onClick: () => setOpen((value) => !value),
					},
					h(BranchIcon, { size: 11 }),
					h('span', { className: 'gp-branch-name' }, summary.label),
					summary.detached === true || diverged === 0
						? null
						: h(
								'span',
								{ className: 'gp-branch-meta' },
								summary.ahead > 0 ? h('span', { className: 'up' }, `↑${summary.ahead}`) : null,
								summary.behind > 0 ? h('span', { className: 'down' }, `↓${summary.behind}`) : null,
							),
				),
				open
					? h(
							'div',
							{ className: `gp-menu${placement === 'up' ? ' up' : ''}`, role: 'menu' },
							h(
								'div',
								{ className: 'gp-menu-title' },
								t('branch.local'),
								loadingRefs === true ? h('span', { className: 'gp-spinner' }) : null,
							),
							(branches?.local ?? []).map((branch) => {
								const target = branchActionOf(branch, repo.root)
								const occupiedName = target.kind === 'worktree' ? worktreeNameOf(target.path) : ''
								const canNavigate = target.kind !== 'worktree' || typeof onViewWorktree === 'function'
								return h(
									'button',
									{
										key: branch.name,
										type: 'button',
										role: 'menuitem',
										disabled: busy || target.kind === 'current' || canNavigate !== true,
										title:
											target.kind === 'worktree'
												? fill(t('branch.openWorktree'), { name: target.path })
												: undefined,
										onClick: () => {
											setOpen(false)
											if (target.kind === 'worktree') onViewWorktree?.(target.path)
											else if (target.kind === 'checkout') onCheckout(branch.name)
										},
									},
									h(BranchIcon, { size: 12 }),
									h('span', { className: 'gp-branch-option-name' }, branch.name),
									target.kind === 'worktree'
										? h(
												'span',
												{ className: 'gp-branch-wt', title: fill(t('branch.inWorktree'), { name: target.path }) },
												h(WorktreeIcon, { size: 11 }),
												occupiedName,
											)
										: null,
									target.kind === 'current' ? h('span', { className: 'gp-menu-check' }, h(CheckIcon, null)) : null,
								)
							}),
							(branches?.local ?? []).length === 0 ? h('div', { className: 'gp-note' }, t('empty.loading')) : null,
						)
					: null,
			)
		}

		/* ------------------------------------------------------------------ */
		/* Diff page                                                           */
		/* ------------------------------------------------------------------ */

		/**
		 * The diff preview body: one file, every working-tree change, or one commit.
		 * @param {object} props - slot props plus the tab's navigation params.
		 * @returns {object} the preview.
		 */
		function DiffBody(props) {
			const t = props.t ?? ((key) => key)
			if (typeof props.useSessions !== 'function' || typeof props.useTabInfo !== 'function') {
				return h('div', { className: 'gp-root' }, h('div', { className: 'gp-note' }, t('empty.noSession')))
			}
			return h(TabBoundary, { t }, h(DiffView, props))
		}

		/**
		 * Contains one tab's render error.
		 *
		 * React unmounts the whole root when a tab body throws, which the user sees
		 * as a black window. The panel is a viewer: a broken diff should lose its
		 * own content, not the app around it, and it should say what went wrong.
		 */
		class TabBoundary extends React.Component {
			constructor(props) {
				super(props)
				this.state = { error: undefined }
			}

			static getDerivedStateFromError(error) {
				return { error }
			}

			componentDidCatch(error) {
				try {
					console.error('[git-panel] tab render failed', error)
				} catch {}
			}

			render() {
				if (this.state.error === undefined) return this.props.children
				const t = this.props.t ?? ((key) => key)
				const message = this.state.error?.message ?? String(this.state.error)
				return h(
					'div',
					{ className: 'gp-root' },
					h(
						'div',
						{ className: 'gp-error', role: 'alert' },
						h('span', { className: 'gp-error-text' }, fill(t('diff.crash'), { message })),
					),
				)
			}
		}

		/**
		 * Colour one file's rows, then pair each run of deletions with the run of
		 * additions after it so both sides can carry a word-level wash.
		 * @param {object[]} rows - parsed rows of one file.
		 * @param {string} language - colouring family of the file.
		 * @returns {object[]} rows with `tokens` (and `word` where paired).
		 */
		function colorizeRows(rows, language) {
			let state = {}
			const colored = rows.map((row) => {
				if (row.kind === 'hunk') return row
				const next = tokenizeLine(row.text, language, state)
				state = next.state
				return { ...row, tokens: next.tokens }
			})
			let index = 0
			while (index < colored.length) {
				if (colored[index].kind !== 'del') {
					index += 1
					continue
				}
				let after = index
				while (after < colored.length && colored[after].kind === 'del') after += 1
				let end = after
				while (end < colored.length && colored[end].kind === 'add') end += 1
				const pairs = Math.min(after - index, end - after)
				for (let offset = 0; offset < pairs; offset += 1) {
					const changed = wordDiff(colored[index + offset].text, colored[after + offset].text)
					if (changed !== null) {
						colored[index + offset].word = changed.old
						colored[after + offset].word = changed.new
					}
				}
				index = end > index ? end : index + 1
			}
			return colored
		}

		/**
		 * Split one coloured row into the spans the line prints, cutting tokens
		 * where the word-level wash starts and ends.
		 * @param {object} row - a coloured row.
		 * @returns {object[]} `{ text, cls, word }` segments.
		 */
		function rowSegments(row) {
			const tokens = Array.isArray(row.tokens) && row.tokens.length > 0 ? row.tokens : [{ text: row.text, cls: '' }]
			if (row.word === undefined) return tokens.map((token) => ({ text: token.text, cls: token.cls, word: false }))
			const [from, to] = row.word
			const segments = []
			let offset = 0
			for (const token of tokens) {
				const start = offset
				const end = offset + token.text.length
				offset = end
				const left = Math.max(start, from)
				const right = Math.min(end, to)
				if (left >= right) {
					segments.push({ text: token.text, cls: token.cls, word: false })
					continue
				}
				if (left > start) segments.push({ text: token.text.slice(0, left - start), cls: token.cls, word: false })
				segments.push({ text: token.text.slice(left - start, right - start), cls: token.cls, word: true })
				if (right < end) segments.push({ text: token.text.slice(right - start), cls: token.cls, word: false })
			}
			return segments
		}

		/** One code line: two number gutters, the sign, and the coloured text run. */
		function DiffRowView({ row }) {
			const segments = rowSegments(row)
			return h(
				'div',
				{ className: `gp-diff-line ${row.kind}` },
				h('span', { className: 'gp-ln' }, row.oldNo === '' ? '' : String(row.oldNo)),
				h('span', { className: 'gp-ln' }, row.newNo === '' ? '' : String(row.newNo)),
				h('span', { className: 'gp-sign' }, row.kind === 'add' ? '+' : row.kind === 'del' ? '-' : ''),
				h(
					'span',
					{ className: 'gp-code' },
					h(
						'span',
						{ className: 'gp-code-text' },
						segments.map((segment, index) =>
							h(
								'span',
								{
									key: index,
									className: `${segment.cls === '' ? '' : `gp-tok gp-tok-${segment.cls}`}${segment.word ? ' gp-word' : ''}`.trim(),
								},
								segment.text,
							),
						),
					),
				),
			)
		}

		/** The `@@ -a,b +c,d @@` rail, with the function context git appends. */
		function HunkRow({ row }) {
			const range =
				row.range === null || row.range === undefined
					? ''
					: `-${row.range.oldStart},${row.range.oldCount} +${row.range.newStart},${row.range.newCount}`
			return h(
				'div',
				{ className: 'gp-hunk' },
				h('span', { className: 'gp-hunk-mark' }, '@@'),
				h('span', { className: 'gp-hunk-range' }, range),
				h('span', { className: 'gp-hunk-mark' }, '@@'),
				row.section === '' ? null : h('span', { className: 'gp-hunk-section', title: row.section }, row.section),
			)
		}

		/** The sticky header of one file inside a multi-file patch. */
		function DiffFileHeader({ file, expanded, onToggle, t }) {
			const status = file.status === 'added' ? 'A' : file.status === 'deleted' ? 'D' : file.status === 'renamed' ? 'R' : 'M'
			const label = expanded ? t('diff.collapseFile') : t('diff.expandFile')
			const parts = splitPath(file.path)
			const renamed = file.oldPath !== '' && file.oldPath !== file.path
			return h(
				'div',
				{
					className: 'gp-file-head',
					role: 'button',
					tabIndex: 0,
					'aria-expanded': expanded,
					title: renamed ? `${file.oldPath} → ${file.path}` : file.path,
					'aria-label': label,
					onClick: onToggle,
					onKeyDown: (event) => {
						if (event.key === 'Enter' || event.key === ' ') {
							event.preventDefault()
							onToggle()
						}
					},
				},
				h(ChevronIcon, { className: `gp-chevron${expanded ? ' open' : ''}` }),
				h(FileTypeIcon, { path: file.path }),
				h(
					'span',
					{ className: 'gp-file-path' },
					parts.dir === '' ? null : h('span', { className: 'gp-file-dir' }, parts.dir),
					h('span', { className: 'gp-file-name' }, parts.name),
				),
				renamed ? h('span', { className: 'gp-file-old' }, `← ${file.oldPath}`) : null,
				h('span', { className: `gp-file-tag ${status}` }, status),
				h(
					'span',
					{ className: 'gp-file-stats' },
					file.additions > 0 ? h('span', { className: 'gp-add' }, `+${file.additions}`) : null,
					file.deletions > 0 ? h('span', { className: 'gp-del' }, `-${file.deletions}`) : null,
				),
			)
		}

		/** The commit message shown above a `git show` patch. */
		function CommitBanner({ commit, t }) {
			if (commit === null) return null
			const short = commit.hash.slice(0, 7)
			const date = String(commit.date ?? '').replace(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}):\d{2}.*$/u, '$1 $2')
			return h(
				'div',
				{ className: 'gp-commit' },
				h('div', { className: 'gp-commit-subject' }, commit.subject === '' ? fill(t('diff.commit'), { hash: short }) : commit.subject),
				h(
					'div',
					{ className: 'gp-commit-meta' },
					h('span', { className: 'gp-commit-hash', title: commit.hash }, short),
					commit.author === '' ? null : h('span', { className: 'gp-commit-author' }, commit.author),
					date === '' ? null : h('span', { className: 'gp-commit-date' }, date),
				),
				commit.body === '' ? null : h('div', { className: 'gp-commit-body' }, commit.body),
			)
		}

		/** The five-block add/delete overview next to the header counts. */
		function DiffOverview({ additions, deletions }) {
			const blocks = diffStatBlocks(additions, deletions)
			if (blocks.length === 0) return null
			return h(
				'span',
				{ className: 'gp-diffstat', 'aria-hidden': 'true' },
				blocks.map((kind, index) => h('i', { key: index, className: kind })),
			)
		}

		/** First-paint placeholder: a handful of shimmering rows. */
		function DiffSkeleton() {
			return h(
				'div',
				{ className: 'gp-skeleton' },
				// React rejects a string `style`; the width has to be a style object.
				Array.from({ length: 8 }, (_, index) => h('i', { key: index, style: { width: `${28 + ((index * 17) % 58)}%` } })),
			)
		}

		/**
		 * The diff page proper, with its hooks unconditional.
		 * @param {object} props - slot props.
		 * @returns {object} the preview.
		 */
		function DiffView(props) {
			const t = props.t ?? ((key) => key)
			const sessionId = props.sessionId
			const tabInfo = props.useTabInfo()
			const params = tabInfo?.tab?.navigation?.params
			const revision = tabInfo?.tab?.navigation?.revision ?? 0
			const tabActions = tabInfo?.tab?.actions
			const sessionCwd = useSessionCwd(props.useProjection, props.useSessions, sessionId)
			// TEMP: 面板打开改动页时带的仓库根优先，会话目录只作兜底。
			const paramCwd = typeof params?.cwd === 'string' && params.cwd !== '' ? params.cwd : undefined
			const cwd = paramCwd !== undefined ? paramCwd : typeof sessionCwd === 'string' && sessionCwd !== '' ? sessionCwd : undefined

			const request = useMemo(() => {
				const source = params ?? {}
				const next = { all: source.all === true }
				if (typeof source.path === 'string') next.path = source.path
				if (source.staged === true) next.staged = true
				if (source.untracked === true) next.untracked = true
				if (typeof source.hash === 'string') next.hash = source.hash
				return next
			}, [params])

			const [result, setResult] = useState(undefined)
			const [error, setError] = useState(undefined)
			const [loading, setLoading] = useState(false)
			const [version, setVersion] = useState(0)
			const signature = JSON.stringify(request)

			useEffect(() => {
				if (cwd === undefined || cwd === '') return undefined
				const controller = new AbortController()
				setLoading(true)
				call('diff', { cwd, ...request }, controller.signal)
					.then((next) => {
						setResult(next)
						setError(undefined)
					})
					.catch((failure) => {
						if (controller.signal.aborted !== true) setError(failure)
					})
					.finally(() => {
						if (controller.signal.aborted !== true) setLoading(false)
					})
				return () => controller.abort()
				// `signature` is the stable identity of `request`; `revision` re-opens.
				// eslint-disable-next-line react-hooks/exhaustive-deps
			}, [cwd, signature, version, revision])

			const mode =
				request.hash !== undefined
					? t('diff.mode.commit')
					: request.all === true
						? undefined
						: request.staged === true
							? t('diff.mode.staged')
							: request.untracked === true
								? t('diff.mode.untracked')
								: t('diff.mode.worktree')

			const patch = typeof result?.patch === 'string' ? result.patch : ''
			const model = useMemo(() => {
				const { commit, patch: body } = splitCommitPatch(patch)
				const parsed = parsePatch(body)
				const groups = parsed.files.map((file) => ({ file, rows: [], language: languageOf(file.path) }))
				for (const row of parsed.rows) {
					const group = groups[row.file]
					if (group !== undefined) group.rows.push(row)
				}
				for (const group of groups) group.rows = colorizeRows(group.rows, group.language)
				return { commit, parsed, groups }
			}, [patch])

			const [collapsed, setCollapsed] = useState(() => new Set())
			const toggleFile = useCallback((index) => {
				setCollapsed((current) => {
					const next = new Set(current)
					if (next.has(index)) next.delete(index)
					else next.add(index)
					return next
				})
			}, [])

			const openFile = () => {
				if (tabActions === undefined || typeof request.path !== 'string' || typeof result?.root !== 'string') return
				try {
					tabActions.openResource(fileAddress(sessionId, result.root, request.path))
				} catch (failure) {
					setError(failure)
				}
			}

			const commit = model.commit
			const isCommit = request.hash !== undefined
			const title =
				typeof request.path === 'string' && request.path !== ''
					? request.path
					: isCommit
						? t('diff.commitLabel')
						: request.all === true
							? t('diff.all')
							: t('diff.title')
			const showFileHeaders = model.groups.length > 1 || typeof request.path !== 'string'
			const hasRows = model.parsed.rows.length > 0

			return h(
				'div',
				{ className: `gp-root gp-diff${isCommit ? ' gp-diff-commit' : ''}` },
				h(
					'div',
					{ className: 'gp-diff-head' },
					typeof request.path === 'string' ? h(FileTypeIcon, { path: request.path }) : h(DiffIcon, null),
					h('span', { className: `gp-path${typeof request.path === 'string' ? '' : ' commit'}`, title }, title),
					mode === undefined || isCommit ? null : h('span', { className: 'gp-tag' }, mode),
					model.groups.length > 1 ? h('span', { className: 'gp-tag gp-tag-files' }, fill(t('diff.files'), { count: model.groups.length })) : null,
					h(DiffOverview, { additions: model.parsed.additions, deletions: model.parsed.deletions }),
					model.parsed.additions > 0 ? h('span', { className: 'gp-add' }, `+${model.parsed.additions}`) : null,
					model.parsed.deletions > 0 ? h('span', { className: 'gp-del' }, `-${model.parsed.deletions}`) : null,
					typeof request.path === 'string' ? h(IconButton, { label: t('diff.openFile'), onClick: openFile }, h(FileIcon, null)) : null,
					h(IconButton, { label: t('diff.refresh'), disabled: loading, onClick: () => setVersion((value) => value + 1) }, h(RefreshIcon, null)),
				),
				error === undefined ? null : h('div', { className: 'gp-error' }, h('span', null, error.message)),
				h(
					'div',
					{ className: 'gp-diff-body' },
					commit === null ? null : h(CommitBanner, { commit, t }),
					loading === true && hasRows === false && model.groups.length === 0
						? h(DiffSkeleton, null)
						: hasRows === false && model.groups.length === 0
							? h('div', { className: 'gp-note' }, result?.binary === true ? t('diff.binary') : t('diff.empty'))
							: model.groups.map((group, index) => {
									const expanded = !collapsed.has(index)
									return h(
										'section',
										{ key: index, className: 'gp-file' },
										showFileHeaders
											? h(DiffFileHeader, { file: group.file, expanded, onToggle: () => toggleFile(index), t })
											: null,
										expanded === false
											? null
											: h(
													'div',
													{ className: 'gp-file-body' },
													group.file.binary
														? h('div', { className: 'gp-note gp-file-note' }, t('diff.binary'))
														: group.rows.map((row, rowIndex) =>
																row.kind === 'hunk'
																	? h(HunkRow, { key: rowIndex, row })
																	: h(DiffRowView, { key: rowIndex, row }),
															),
												),
									)
								}),
					model.parsed.truncated === true
						? h('div', { className: 'gp-note' }, fill(t('diff.lines'), { count: model.parsed.rows.length }))
						: null,
				),
			)
		}

		/** The diff chip's live title: the file being previewed. */
		function DiffTitle(props) {
			const t = props.t ?? ((key) => key)
			if (typeof props.useTabInfo !== 'function') return h('span', null, t('diff.title'))
			return h(DiffTitleView, props)
		}

		/**
		 * The chip title, read from the tab's own navigation parameters so two
		 * diff tabs never share a label.
		 * @param {object} props - slot props.
		 * @returns {object} the title.
		 */
		function DiffTitleView(props) {
			const t = props.t ?? ((key) => key)
			const params = props.useTabInfo()?.tab?.navigation?.params ?? {}
			if (typeof params.path === 'string' && params.path !== '') return h('span', null, fill(t('diff.title.path'), { path: params.path }))
			if (typeof params.hash === 'string' && params.hash !== '') {
				const hash = params.hash.slice(0, 7)
				const subject = typeof params.subject === 'string' ? params.subject.trim() : ''
				return h(
					'span',
					null,
					subject === ''
						? fill(t('diff.title.path'), { path: hash })
						: fill(t('diff.title.commit'), { hash, subject }),
				)
			}
			return h('span', null, t('diff.title'))
		}

		/* ------------------------------------------------------------------ */
		/* Registration                                                        */
		/* ------------------------------------------------------------------ */

		/**
		 * Client plugin body: register both tab types, their dictionaries and
		 * their bodies.
		 * @param {object} ctx - client root context.
		 */
		function apply(ctx) {
			pluginCtx = ctx
			const t = ctx.locale.bind(NS)
			ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'git-panel: dictionaries')
			ctx.effect(() => installStyles(), 'git-panel: styles')

			/**
			 * The change rows' context menu.
			 *
			 * The shared menu service is optional: a build without it keeps the
			 * panel and simply has no right-click menu. `inject` covers a build
			 * where the service arrives after this plugin applied; the flag keeps a
			 * re-injected service from registering the same contribution twice
			 * (the registry rejects duplicates by id).
			 */
			let menuContributed = false
			const contributeMenu = (service) => {
				if (menuContributed) return
				menuContributed = true
				ctx.effect(
					() =>
						service.register({
							id: 'git-panel.change',
							target: CHANGE_TARGET,
							order: 200,
							resolve: (value) => changeMenuActions(value),
						}),
					'git-panel: change context menu',
				)
				ctx.effect(() => registerMenuIcons(ctx.slots), 'git-panel: change menu icons')
			}
			const contextMenus = serviceOf(ctx, 'contextMenus')
			if (contextMenus !== undefined && typeof contextMenus.register === 'function') {
				contributeMenu(contextMenus)
			} else {
				try {
					if (typeof ctx.inject === 'function') {
						ctx.inject(['contextMenus'], (scoped) => {
							const service = serviceOf(scoped, 'contextMenus') ?? serviceOf(ctx, 'contextMenus')
							if (service !== undefined && typeof service.register === 'function') contributeMenu(service)
						})
					}
				} catch {}
			}

			ctx.effect(
				() =>
					ctx.sidebarRightTabs.register({
						id: DIFF_ID,
						kind: DIFF_KIND,
						multiple: true,
						priority: 'extension',
						title: () => t('diff.title'),
					}),
				'git-panel: diff type',
			)

			ctx.effect(
				() =>
					ctx.slots.inject('sidebar.right.pane.tab', () =>
						ctx.slots.register(
							{
								name: 'sidebar.right.pane.tab',
								key: DIFF_ID,
								locale: NS,
								inject: (sessionId) => ({ sessionId, t }),
							},
							DiffBody,
						),
					),
				'git-panel: diff body',
			)

			ctx.effect(
				() =>
					ctx.slots.inject('sidebar.right.pane.tab.title', () =>
						ctx.slots.register(
							{
								name: 'sidebar.right.pane.tab.title',
								key: DIFF_ID,
								locale: NS,
								inject: (sessionId) => ({ sessionId, t }),
							},
							DiffTitle,
						),
					),
				'git-panel: diff title',
			)

			/*
			 * The right-Sidebar Git page was retired when the panel returned to
			 * the Chat aside. Saved right-Sidebar layouts may still contain its
			 * tabs; keep the type and body registered only so those tabs can
			 * close themselves instead of showing an unavailable page.
			 */
			ctx.effect(
				() =>
					ctx.sidebarRightTabs.register({
						id: LEGACY_PANEL_ID,
						kind: LEGACY_PANEL_KIND,
						priority: 'extension',
						title: () => t('panel.title'),
					}),
				'git-panel: legacy tab type',
			)
			ctx.effect(
				() =>
					ctx.slots.inject('sidebar.right.pane.tab', () =>
						ctx.slots.register(
							{
								name: 'sidebar.right.pane.tab',
								key: LEGACY_PANEL_ID,
								locale: NS,
								inject: (sessionId) => ({ sessionId, t }),
							},
							LegacyGitPanelTab,
						),
					),
				'git-panel: legacy tab body',
			)

			/*
			 * The Git panel and its header switch exist only on a host that offers
			 * the session panel face: the local host patch adds that service beside
			 * the list-shaped aside. Both registrations live inside their slots'
			 * declaration lifetimes, so a collapsing declaration removes them and
			 * its return reinstalls them.
			 */
			ctx.inject(['slots', 'sessionPanelFace'], (scope) => {
				const face = scope.sessionPanelFace
				sessionPanelFace = face
				scope.effect(() => {
					const stopPanel = scope.slots.inject('conversation.chat.aside', () =>
						scope.slots.register(
							{ name: 'conversation.chat.aside', id: 'git-panel', order: 50, locale: NS },
							GitPanelAside,
						),
					)
					const stopSwitch = scope.slots.inject('conversation.session.header.utilities', () =>
						scope.slots.register(
							{ name: 'conversation.session.header.utilities', id: 'git-panel', order: -9, locale: NS },
							GitPanelToggle,
						),
					)
					return () => {
						stopSwitch()
						stopPanel()
						if (sessionPanelFace === face) sessionPanelFace = undefined
					}
				}, 'git-panel: aside panel and switch')
			})
		}

		/* @file-icons:start — generated by scripts/build-file-icons.mjs from
		   VSCode Icons 13.0.0 (vscode-icons); icons via
		   @iconify-json/vscode-icons 1.2.107, mapping via
		   @vscode-icons/vscode-icons-api 1.0.4. Regenerate instead of editing. */
		const FILE_ICON_SVGS = {
			"ai": ["0 0 32 32","<path fill=\"#1c0a00\" d=\"M3.169 3.517h25.666v24.966H3.169Z\"/><path fill=\"#ff7f18\" d=\"M3.169 3.517h25.666v24.966H3.169ZM2 29.65h28V2.35H2Zm18.34-17.57c0-.093.035-.14.14-.14h1.832c.093 0 .14.035.14.14v9.205c0 .093-.023.14-.14.14h-1.807c-.117 0-.152-.058-.152-.152V12.08zm-.128-2.648a1.19 1.19 0 0 1 2.38 0a1.115 1.115 0 0 1-1.213 1.19a1.1 1.1 0 0 1-1.165-1.19Zm-5.25 6.487c-.327-1.3-1.1-4.118-1.388-5.483h-.023c-.245 1.365-.863 3.675-1.353 5.483Zm-3.243 1.89l-.922 3.5c-.023.093-.058.117-.175.117H8.909c-.117 0-.14-.035-.117-.175l3.313-11.6a3.8 3.8 0 0 0 .117-.968c0-.082.035-.117.093-.117h2.45c.082 0 .117.023.14.117l3.71 12.588c.023.093 0 .152-.093.152h-1.937c-.093 0-.152-.023-.175-.1l-.957-3.512H11.72Z\"/>"],
			"asciidoc": ["0 0 32 32","<path fill=\"#e40046\" d=\"M30 30H2V2h28Z\"/><path fill=\"#fff\" d=\"M23.731 24.83a.59.59 0 0 1-.763-.337L16.724 9.269L13.93 15.99h1.833a.59.59 0 0 1-.024 1.18H8.9a.59.59 0 0 1 .024-1.18h3.727v-.013L16.184 7.5a.59.59 0 0 1 .533-.363a.59.59 0 0 1 .557.366l6.785 16.546l.009.021a.59.59 0 0 1-.337.76\"/><path fill=\"#fff\" d=\"M14.516 18.791H7.679a.59.59 0 0 0-.024 1.18H11l-1.691 4.072a.59.59 0 0 0 1.085.464v-.011l1.875-4.509l.005-.016h2.215a.59.59 0 0 0 .023-1.18Z\"/>"],
			"assembly": ["0 0 32 32","<defs><linearGradient id=\"gp-icon-assembly-SVGjBYYUbYB\" x1=\"836.63\" x2=\"843.802\" y1=\"36.205\" y2=\"14.48\" gradientTransform=\"translate(525.922 30.249)scale(-.607)\" gradientUnits=\"userSpaceOnUse\"><stop offset=\"0\" stop-color=\"#fff\" stop-opacity=\"0\"/><stop offset=\"1\" stop-color=\"#fff\" stop-opacity=\".275\"/></linearGradient></defs><path fill=\"#0000bf\" d=\"M16 2c-1.246 3.056-2 5.057-3.391 8.022a22 22 0 0 0 3.591 3.134a14.9 14.9 0 0 1-4-2.283C10.43 14.579 7.646 19.855 2 30c5.186-2.994 9.012-4.648 12.691-4.966V24.2h-.834v-.837h.834v.837h1.675v-1.679h-1.675v-.834h-.834v-1.674h.834v-.834h1.675v.834h.834v.837h-.837v-.837h-1.672v1.675h1.675v.834h.834V24.2h-.837v.783c3.98.1 8.006 1.772 13.634 5.021c-.863-1.589-1.636-3.021-2.372-4.385a25.5 25.5 0 0 0-4.833-3.333A14.4 14.4 0 0 1 26.65 23.8C19.17 9.872 18.565 8.02 16 2m-5.489 17.179h1.671v.834h.837v5.021h-.837v-2.513h-1.671v2.512h-.838v-5.02h.837Zm0 .834v1.675h1.671v-1.675Zm7.526-.834h.837v.834h.837v.837h.834v-.837h.837v-.834h.837v5.855h-.837V20.85h-.837v.837h-.834v-.837h-.837v4.184h-.837Z\"/><path fill=\"#fff\" fill-opacity=\".166\" d=\"M23.881 18.642c-6.069-8.237-7.476-14.876-7.832-16.461a175 175 0 0 0 7.832 16.461\"/><path fill=\"url(#gp-icon-assembly-SVGjBYYUbYB)\" d=\"M16.051 2.12L15.6 3.227l-.461 1.131q-.226.548-.448 1.077c-.222.529-.3.7-.448 1.053s-.3.706-.465 1.066s-.329.729-.506 1.111s-.362.778-.561 1.193l-.089.181a22 22 0 0 0 3.578 3.117a14.9 14.9 0 0 1-3.989-2.276l-.14.287c-.065.133-.144.283-.212.42l-.106.219c-.878 1.793-2.006 3.984-3.524 6.822c3.551-2 7.381-4.887 14.338-2.4a226 226 0 0 1-1.812-3.507a113 113 0 0 1-1.354-2.776c-.196-.413-.38-.818-.554-1.2s-.339-.754-.5-1.118s-.3-.727-.447-1.081s-.291-.709-.434-1.066l-.109-.277c-.408-.956-.821-1.945-1.306-3.083\"/>"],
			"astro": ["0 0 32 32","<path fill=\"url(#gp-icon-astro-SVGjSGnPd0t)\" d=\"M11.025 20.499c-.532 1.75-.154 4.184 1.105 5.331v-.042l.042-.112c.154-.741.756-1.203 1.526-1.175c.713.014 1.12.392 1.217 1.217c.042.308.042.616.056.938v.098c0 .7.196 1.371.588 1.959c.35.56.84.993 1.497 1.287l-.028-.056l-.028-.112c-.49-1.469-.14-2.49 1.147-3.358l.392-.266l.868-.573a4.25 4.25 0 0 0 1.791-3.037c.07-.532 0-1.05-.154-1.553l-.21.14c-1.945 1.035-4.17 1.4-6.325.98c-1.301-.197-2.56-.56-3.498-1.652z\"/><path fill=\"#fff\" d=\"M4.925 20.191s3.736-1.82 7.486-1.82l2.84-8.759c.098-.42.406-.7.756-.7s.644.28.756.714l2.826 8.746c4.45 0 7.487 1.82 7.487 1.82L20.709 2.84c-.168-.518-.49-.84-.896-.84h-7.612c-.406 0-.7.322-.896.84z\"/><defs><linearGradient id=\"gp-icon-astro-SVGjSGnPd0t\" x1=\"8.19\" x2=\"16.91\" y1=\"23\" y2=\"18.89\" gradientTransform=\"translate(-.673 -2.198)scale(1.3993)\" gradientUnits=\"userSpaceOnUse\"><stop offset=\"0\" stop-color=\"#d83333\"/><stop offset=\"1\" stop-color=\"#f041ff\"/></linearGradient></defs>"],
			"audio": ["0 0 32 32","<path fill=\"#00007f\" d=\"M17.229 4a.9.9 0 0 0-.569.232l-7.6 6.32a1.16 1.16 0 0 1-.955.328H3.208A1.2 1.2 0 0 0 2 12.088v7.826a1.2 1.2 0 0 0 1.208 1.206H8.1a1.16 1.16 0 0 1 .955.328l7.6 6.32c.521.433 1.081.224 1.081-.289V4.522A.494.494 0 0 0 17.229 4M27 6.3l-1.791 1.793a14.71 14.71 0 0 1 0 15.844l1.785 1.776A17.19 17.19 0 0 0 27 6.3m-4.333 4.323L20.905 12.4a6.035 6.035 0 0 1 0 7.237l1.756 1.756a8.554 8.554 0 0 0 .01-10.769Z\"/>"],
			"avif": ["0 0 32 32","<path fill=\"#fbac30\" d=\"M29.913 20.149L23.481 9.03l-6.414 11.119Z\"/><path fill=\"#12b17d\" d=\"m29.913 20.149l-2.408-2.775h-8.022l-2.416 2.775Z\"/><path fill=\"#bb255c\" d=\"m23.481 24.33l4.024-6.956h-8.022Z\"/><path d=\"M8.309 19.138H5.258l-.3 1.02H2.345l2.923-7.939H8.3l2.922 7.939h-2.6Zm-2.435-2h1.82l-.91-2.794Zm3.768-4.916h2.729l1.709 5.339l1.709-5.339h2.729L15.6 20.158h-3.036l-2.922-7.939\"/><path fill=\"#f1f4d4\" d=\"m23.03 14.213l-.827.827l-.891-.938l1.93-1.883h1.35v4.769H23.03Z\"/>"],
			"babel": ["0 0 32 32","<path fill=\"#f4d44b\" d=\"M26.72 11.13a1.5 1.5 0 0 1-.35.73l-.11-.07a3 3 0 0 0 .17-.53v-.05q-.1 0-.2.33h-.04l-.03-.1h-.03c-.54 1.48-.78 2.18-1.27 3.32q-.14.44-.24.5l.06.03a1 1 0 0 1-.1.43a5 5 0 0 1-.46 1.09l.05.3a.04.04 0 0 1-.05.06h-.05q-.02-.13-.1-.12h-.02a1 1 0 0 0-.16.4h.05a.2.2 0 0 0 .1-.19h.16a.3.3 0 0 0-.06.2l.02.05l-.06.16v.03a.3.3 0 0 1 .2.06l.16-.07h.7l.2-.08h.59l.03-.05v.02a1 1 0 0 1 .4.02v.03h-.1v.06l.1-.04q.02 0 .03.05l-.2.04l-.01-.02l-.13.03h-.1q0 .06.05.06h.1l.43-.05l.2-.02v.02l.1-.03l.15-.02c.12 0 .1 0 .38-.05v-.03v.03a2 2 0 0 0 .56-.12l-.02-.05l-.2.02l-.4.02v-.03l.2-.03h.1l.04-.03v.03a7 7 0 0 0 1.79-.24c.06 0 .06-.06.1-.2l-.07-.01a2 2 0 0 1-.4.06l-.03-.05V17h.2l.24-.07c.02.02-.02.03 0 .03h.03q.04 0 .04-.06l-.03-.05a1 1 0 0 0-.32.08v-.02h-.17q0-.06-.06-.06h-.1q-.13-.01-.2.05v-.03h-.1l-.06.04v-.02l-.05.03v-.03l-.14-.01h-.04v.05l.08.02h.1l.04.02h.06l-.55.1h-.05c-.03 0 .02-.02 0-.02l-.05-.05h.2l.14-.06v-.05a3 3 0 0 1-.6.05v-.05c.5-.06.33-.02.5-.07l.02.02l.07-.03h.04a2 2 0 0 0 .6-.08h.1c0-.06.1-.06.1-.06v-.06c-.61.13-.78.09-.95.14v-.02l-.2.02l-.06.03q0-.03-.02-.03c-.02 0 0 0-.04.03l.04-.03l-.53.1a.02.02 0 0 0-.03-.04a3 3 0 0 1-.57.1l-.07.03h-.25l-.14.03q0-.02-.03-.02l-.2.04c-.06 0 0 0-.03-.02l-.06.02h-.26l-.4.06H25q-.22 0-.22-.06q.02-.24.1-.25v.05h.04q.07-.03.07-.08v-.05h-.05v-.15l.15-.2v.04h.06v-.05l-.05-.05l.1-.06v-.02h-.07v-.08a2 2 0 0 0 .22-.56l.06.02q.06.02.05-.06h-.06a.2.2 0 0 1 .02-.13a.3.3 0 0 0 .1-.27a.02.02 0 0 1 .04.02q.1-.06.17-.32a11 11 0 0 0 .55-1.4a8 8 0 0 0 .5-1.62h-.07l-.02.1l-.08-.02a.6.6 0 0 1 .13-.4l.05.2h.06l.04-.24q0-.04-.06-.04l-.05.03v-.3Zm-.65.8q-.02.1-.07.1v-.1zm-.23.53q.1-.34.16-.4v.04q-.04.32-.14.33v.13a.3.3 0 0 0-.05.16h-.03v-.18q.03 0 .06-.1Zm-.08.3l-.06.21h-.03v-.1q.04-.1.1-.11m-1.49 3.29l.02.04q.06 0 .05-.04v-.03zm.7.59v.02q.08 0 .13-.22l-.05-.02zm4.59.16v.02l-.04.06l.1-.03v-.1l-.06.1c0-.04.1-.07.03-.1c-.02.04 0 .04-.03.05m.17.16h.12c0-.04-.08-.05-.1-.05h-.02Zm-2.52.1l.07.05h-.14zm.27-.02v.03h-.1v-.02Zm-1.05.1q0 .03.03.03l.23-.04q.04 0 .05.04l-.47.03l.05.02v-.02l-.17.01v-.02h.15l.14-.04Zm.5-.03v.02c-.03 0 .03 0 0 .03h-.18Zm1.09.37v.05h.1h-.06l.1-.04c.61-.07.7-.04.67-.1v-.04a4 4 0 0 1-.83.13Zm.96-.08h.1v-.04h-.1Zm-2.68.17c.03 0-.03.03 0 .02l.32-.02v.02l-.17.04a.02.02 0 0 0-.03-.02h-.13Zm1.47-.04v.05c.13-.02.07 0 .1-.04v.03h.1v-.06h-.2Zm-3.21.4l.83-.07v-.05l-.66.06l-.15-.03Zm-11.75-4.46a10 10 0 0 0-.92 1.17q-.35.37-.34.44q-.1.06-.08.13l-.04-.02a.7.7 0 0 1-.46.32l-.2.05q-.04 0-.04.07h.07v.03l-.17.07l-.33.07h-.17c-.02.03.13 0 .07.02l-.2.06q-.2.04-.2-.04h-.03q0 .1-.04.1l.04-.01l-.02-.08l-.37.09l.04.02h-.06l-.05.03h-.06l-.1.03h-.1c-.1.1 0 .1 0 .1h.2v.1c-.5.1-.1 0-.26.04h.1v.1a.4.4 0 0 0-.2 0a1 1 0 0 0-.4.3c0 .1-.3.23 1.1-.1h.15q0-.03.03-.03l.17-.02l.3-.07l-.06.04q0-.02.02-.03h.1l.03.08l-1.17 1.88l-.27.32l-.13.43l.16-.05l-.05.17l.02.05l.04.04q-.03 0-.02.03v.02h.05q.12-.11.1-.2h.17v.05q-.07.02-.08.12v.03h.02c.44-.47 1.49-2.07 2.32-3.16q-.04-.17 1.32-.48h.03a3 3 0 0 1-.2 1.03a3 3 0 0 0-.17.53a4 4 0 0 0-.2.72l-.3 1.04a9 9 0 0 0-.48 1.7h.08l.05-.03q0 .02.03.02v-.08h.1q.1 0 .12-.16q0-.2.1-.22a2 2 0 0 1 .15-.52a2 2 0 0 1 .18-.57q.19-.66.27-.68l.02.06l-.1.23a11 11 0 0 1-.47 1.63l.05.2h.03a43 43 0 0 0 1.66-4.9a.7.7 0 0 1 .3-.49l-.03-.04v-.03a.3.3 0 0 0 .16-.1q0-.02-.21-.08l.42-1.82a12 12 0 0 0 .26-1.43v-.03a1 1 0 0 1-.25-.22v-.13h-.02q-.4.6-1.56 2.08Zm.6.42a1 1 0 0 1-.1.53q-.05.49-.36.56v-.02l-.17.06l-.08.02h-.12l-.01-.07a11 11 0 0 1 .78-1.1h.06Zm-.4 1.13l.04-.02v.05l-.46.14l-.1.05h-.1q0-.08.6-.22Zm-2.83.77l.07-.02v-.05h-.08Zm2.16-.07l.04.06l-.13.05h-.06l-.23.07h-.06l-.06-.02l.37-.1zm.27-.05l.27-.06v.02l-.35.1zm-2.8.76l.12-.03v.05c-.04 0 0 0-.07.05l-.3.05v-.03Zm.34-.06q.05-.02.06.04l-.08.02q-.04 0-.07-.04h.1Zm-1.32 3.31a.05.05 0 0 0 .08.04s.05 0 .04-.1l-.06.02l-.05.04Zm2.9.78a.05.05 0 0 1 .07.04v.03h-.1v-.06Zm4.2-8.38a9 9 0 0 1-.8.5v.06l.1-.03l.03.04l.05-.03h.03v.03a3 3 0 0 1-.56.43l.03.05l-.08-.02l-.1.04l.1.1l-.1-.03a.5.5 0 0 0-.37.27v.05l.2-.15v.1h-.07l.07.1a2 2 0 0 1 .4-.34q.1.04.1.07h.08a4 4 0 0 1 1.19-.64v.05q-.1.15-.14.16l.03.1a10 10 0 0 1-.54 1.36a38 38 0 0 1-2.08 4.31l.04.08l.26-.1h.03v.05h.06l.05-.03H14v.08l-.1.23a1 1 0 0 0-.17.4v.04h.05a3 3 0 0 0 .51-.75a9 9 0 0 0 1.5-.56a1.4 1.4 0 0 0 .8-.28v-.03l-.15.04h-.02v-.02a1 1 0 0 0 .53-.17q.74-.57 1.13-.81q1.19-.86 1.1-1.67a3 3 0 0 0-.5-.65q0-.1.34-.3l.7-.6a2 2 0 0 0 .26-.95v-.1q-.05-.46-.67-.75a3 3 0 0 0-1.33-.27a8 8 0 0 0-2.06.56Zm3.67 0v.1l-.78-.33c.5.02.8.1.8.27Zm-3.08 2.16q.1-.42.2-.47l.57-1.3q0-.11.35-.2h.1v.09l.45-.07q.7-.06.7.27h.05v-.12H19a.4.4 0 0 1 .2.27a.5.5 0 0 1-.1.26q-.06 0-.06-.08h-.05l-.02.16q-.35.53-.5.54q-.13.19-.17.19a3 3 0 0 1-.6.43a8 8 0 0 0-1.19.47h-.1v-.1a1 1 0 0 1 .13-.34m3.17-1.58v.06q-.05 0-.16-.25v-.05q.06 0 .15.24m-5.01.61v.03l-.08.03h-.03v-.05Zm1.65-.04v.08q-.02 0-.1.1v-.04a.3.3 0 0 0 .07-.14Zm-.25.54v.1h-.02v-.1Zm-.06.2q0 .11-.07.12h-.03l.04-.14zm-.12.25v.02l-.05.1h-.05v-.04q.08 0 .07-.1Zm-.1.24l-.04.13h-.02v-.13Zm2.77.1l.1.07a.04.04 0 0 1-.04.05l-.1-.04v-.07Zm-2.18.29v.05h-.1v-.04Zm1.77.18c.1.04.1.1.1.1v.02a.2.2 0 0 1-.2-.1Zm-2.28.56a6 6 0 0 0 1.47-.44h.16a1 1 0 0 1 .76.2v.1q-.18.52-.4.62l-.7.54a7 7 0 0 1-.83.5a6 6 0 0 1-1.51.7h-.03q.03-.14 1.09-2.23Zm.74-.3v.03h-.1v-.02Zm2.48-.1v.2q-.03.1-.07.1l-.03-.38q.1 0 .1.1Zm-4.18 1.76q-.07.25-.12.25v-.01a.3.3 0 0 1 .1-.24m.7.97a8 8 0 0 0 1.64-.86v.05q0 .05-.23.2a5 5 0 0 0-.81.45q-.75.26-.74.32a8 8 0 0 0-.86.37l-.14-.04a.2.2 0 0 1 .12-.2l.22.03l.42-.14v-.05h-.16a2 2 0 0 1 .47-.2h.08q-.2.02-.24.13a.05.05 0 0 0 .06.05zm.44-.27a1 1 0 0 0-.37.16h-.03v-.05a.6.6 0 0 0 .34-.16q.05 0 .06.04Zm-1.89.66l.06.03c0 .16-.1.25-.15.25l-.16-.04v-.07s0-.05.05-.06s.06.02.06.07l.14-.17Zm-8.88-6.45a10 10 0 0 1-1.05.67v.07l.1-.04q.08-.02.08.06l.07-.04h.04v.03a4 4 0 0 1-.74.57l.04.06h-.03l-.08-.03s0 .04-.1.04v.04l.08.1l-.1-.03a.7.7 0 0 0-.49.35l.05.07a1 1 0 0 1 .23-.2v.1l-.1.05l.1.13a3 3 0 0 1 .54-.45q.15.03.15.09h.06a6 6 0 0 1 1.58-.85v.07q-.15.2-.2.21l.05.13a12 12 0 0 1-.71 1.79a51 51 0 0 1-2.73 5.68l.04.1a1 1 0 0 0 .35-.13h.04v.06h.07l.1-.04q-.03.02.05.01v.07a.6.6 0 0 1-.12.32a2 2 0 0 0-.24.54v.03h.07a4 4 0 0 0 .67-.97a11 11 0 0 0 1.99-.75a2 2 0 0 0 1.04-.35v-.04l-.17.04h-.04v-.03a2 2 0 0 0 .7-.23q.98-.77 1.48-1.08q1.55-1.14 1.47-2.18a4 4 0 0 0-.69-.87q0-.13.47-.41l.9-.8a2.4 2.4 0 0 0 .37-1.24l-.01-.14q-.07-.6-.9-.97a3.4 3.4 0 0 0-1.75-.35a11 11 0 0 0-2.73.74m4.86.06l-.03.07l-.99-.42q1 .04 1.02.35M6.08 14.7q.1-.55.22-.63l.76-1.68q0-.16.5-.24h.1v.1q.5-.1.6-.1q.89-.07.94.37h.07l-.02-.18h.07a.5.5 0 0 1 .29.36a.5.5 0 0 1-.16.34q-.07 0-.08-.1H9.3l-.02.21q-.46.7-.66.7l-.22.25a4 4 0 0 1-.79.59a10 10 0 0 0-1.56.6l-.14-.03v-.1a1 1 0 0 1 .18-.45Zm4.16-2.08v.1q-.05-.02-.2-.35v-.06q.08 0 .2.32Zm-6.61.82v.02l-.1.04h-.04v-.06Zm2.18-.06v.1q-.04 0-.12.15v-.07a.3.3 0 0 0 .1-.18Zm-.34.7l.02.14h-.04v-.1Zm-.08.25q0 .16-.1.18h-.06a.4.4 0 0 0 .07-.17Zm-.3.65l-.01.2h-.04L5.02 15Zm3.66.14l.15.1a.06.06 0 0 1-.06.07a.3.3 0 0 0-.15-.06v-.1Zm-2.87.4v.05h-.15v-.05Zm2.32.23l.15.1v.06a.3.3 0 0 1-.26-.15Zm-2.98.72a8 8 0 0 0 1.92-.56l.2-.02a1.2 1.2 0 0 1 1 .24v.14q-.23.7-.53.84l-.9.72a9 9 0 0 1-1.08.66a8 8 0 0 1-2.01.93h-.04q.05-.2 1.43-2.95m.98-.38v.03h-.16v-.02Zm3.25-.14l.02.26q0 .1-.1.1l-.05-.45c.1.03.1.06.12.1Zm-5.5 2.33q-.08.34-.15.35v-.03a.4.4 0 0 1 .15-.32m.9 1.27A12 12 0 0 0 7 18.42v.06q0 .04-.3.27a6 6 0 0 0-1.06.6q-.99.34-.97.42a11 11 0 0 0-1.14.5a.4.4 0 0 1-.19-.04a.3.3 0 0 1 .16-.3a1 1 0 0 1 .3.05a3 3 0 0 1 .55-.18v-.07l-.22.02a3 3 0 0 1 .63-.3h.1v.03q-.26.01-.3.17a.06.06 0 0 0 .07.06zm-1.11-.82v.03a.06.06 0 0 1-.07.08v-.03a.1.1 0 0 1 .07-.08m1.68.47a2 2 0 0 0-.47.2H4.9v-.06a.7.7 0 0 0 .44-.2q.1 0 .1.06Zm-1.78.5l.14-.03v.04l-.1.04h-.1q.03-.04.1-.07m-.73.4l.07.04q-.03.3-.18.32l-.22-.05v-.1q-.02-.06.06-.07c.08 0 .07.02.07.1l.2-.2ZM23 11.18l-.06-.01l-.96.15l-.13-.02l-.25.05l-.47.2l.04.06l.1-.03h.16l-.02.16a.4.4 0 0 0-.27.3q-.34.14-.34.21v.04h.03l.07-.05l.07.1l.01.12q0 .05-1.15 2.42q-.99 2.28-1.05 2.5q-.34.1-.4.28q0 .06.21.08v.06l-.06.1v.12q0 .1.5.14q0-.03.04-.03a2 2 0 0 1-.06.43h.03a1 1 0 0 0 .2-.4q.1 0 .14.14a5 5 0 0 0-.43.98l.03.06h.04a8 8 0 0 1 .58-1.28l2.06-.2l.06-.05q0 .04.03.03h.07l.05-.04q0 .04.03.03l.74-.06q.3-.03.28-.18q0-.05.35-.09l.1.02q0-.03.35-.06q0-.2.12-.2v-.06l-.23.05l-.3-.04l-.1.04l-.51.02l-.06.03q0-.03-.04-.02l-.1.03l-.16-.04l-.06.03h-.13v-.02q1-.1 1-.27q.04 0 .05.06l.2-.05v-.06l-1.58.05q0 .02-.03.03h-.2l-.1.03l-.1-.03a2 2 0 0 0-.45.08h-.45l-.36.03l-.16-.02a8 8 0 0 1 .62-1.55a1.4 1.4 0 0 1 .33-.59l.1.03l.26-.08l.13.02a3 3 0 0 0 .76-.2l.16.03l.2-.04l.57-.05a4 4 0 0 0 .8-.16v-.06q-.16 0-.17-.06q0-.12-.24-.1v-.06l.16-.04l.41-.04v-.06h-.25v-.06l.16-.02q.07 0 .06-.06q-.32 0-.33-.03a14 14 0 0 1-2.28.04l-.1.04l-.03-.08a5 5 0 0 1 .7-1.27a.3.3 0 0 1-.05.15v.02H22q.25-.56.4-.58c.48-.04-.06-.07.95-.23l.1.03q.6-.12 1.66-.25v-.06l-.4.04v-.06a.2.2 0 0 0 .13-.05v.03l.1-.04l.14.02l.31-.06l.23-.02q.1-.05.1-.1v-.03h-.2q-.03-.06.03-.07l.44-.04l.2-.05q0 .03.04.03l.07-.04h.2a1 1 0 0 1 .27-.17l-.07-.1l-.3.01l-.04-.1q0-.02.2-.07l.06.02l.06-.03a.02.02 0 0 0 .03.02l.05-.03a.02.02 0 0 0 .04.03h.02v-.06h-.3l-.08.03v-.03l-2.35.2h-.3q0 .04-.04.04l-.06-.03l-.2.05h-.24l-.12.03c-.04 0 1.1-.06 1.06-.08l-.2.05h-.27l-.14.04l-.12-.02q-.08 0-.44.1Zm.07.19q0 .05.06.03v.06h-.1l-.08-.02l-.1.04h.02l-.16-.02v-.02zm.5-.06v.04l-.25.05h-.03l.03-.06zm-2.57.3h.1v-.06H21Zm.7-.06h.06l.06.03a.05.05 0 0 1-.05.06h-.1q-.02-.08.06-.1Zm2.3.12v.03l-.2.02v-.03Zm-.58.1v.02h-.13v-.02Zm.16.13q.05 0 .06.05l-.17.02v-.06zm-.3.06V12l-.23.02v-.03Zm-1.51 1.2v.03h.06l.02-.1v-.06q-.05 0-.1.13Zm-2.4 3.52a2 2 0 0 1-.12.44h-.1a2 2 0 0 1 .16-.43zm1.09.94q0 .05-.15.1h-.27v-.07h.4Zm.2.02v.03h-.16v-.02Z\"/>"],
			"bat": ["0 0 32 32","<g transform=\"translate(.2 .2)scale(.98886)\"><defs><radialGradient id=\"gp-icon-bat-SVGy1pJOGBU\" cx=\"22.74\" cy=\"22.74\" r=\"3.63\" gradientTransform=\"rotate(-81.5 21.8 23.55)scale(1 1.071)\" gradientUnits=\"userSpaceOnUse\"><stop offset=\"0\" stop-color=\"#bedcdc\"/><stop offset=\".5\" stop-color=\"#8e9e9e\" stop-opacity=\".74\"/><stop offset=\"1\" stop-color=\"#404f5c\" stop-opacity=\".84\"/></radialGradient><radialGradient id=\"gp-icon-bat-SVG0EwDaceR\" cx=\"11.34\" cy=\"11.34\" r=\"5.2\" gradientTransform=\"rotate(-81.5 10.87 11.74)scale(1 1.071)\" href=\"#gp-icon-bat-SVGy1pJOGBU\"/></defs><path fill=\"silver\" d=\"m24.81 27.32l2.4-2.41l1.21 2.41l-1.2 1.2zm-3.85.12h3.4l-.84 2.55h-1.7zm-2.8-2.63l2.4 2.4l-2.4 1.2l-1.2-1.2zm-.12-3.85v3.4l-2.55-.85v-1.7zm2.63-2.8l-2.41 2.4l-1.2-2.4l1.2-1.2zm3.84-.13h-3.4l.85-2.55h1.7zm2.8 2.63l-2.4-2.4l2.4-1.2l1.2 1.2zm.14 3.85v-3.4l2.55.85v1.7zM6.57 16.98l2.27 1.26l-1.47 1.57l-1.36-.76zm-2.18-3.15l1.33 2.23l-2.05.63l-.8-1.34zm-.3-3.8l.02 2.6l-2.09-.49l-.03-1.56zm1.6-3.47L4.44 8.84L2.87 7.37l.75-1.36zm3.15-2.18L6.6 5.72l-.63-2.05l1.34-.8zm3.81-.32l-2.6.05l.48-2.09l1.56-.03zm3.46 1.63l-2.28-1.26l1.47-1.56l1.36.75zm2.18 3.14l-1.34-2.22L19 5.98l.8 1.34zm.32 3.82l-.05-2.6l2.1.48l.02 1.56zm-1.63 3.46l1.26-2.27l1.57 1.46l-.76 1.36zm-3.14 2.18l2.23-1.34l.62 2.05l-1.33.8zm-3.81.32l2.6-.05l-.5 2.1l-1.55.02z\"/><g fill=\"none\"><g stroke=\"silver\"><circle cx=\"22.74\" cy=\"22.74\" r=\"3.47\" stroke-width=\"3.14\"/><circle cx=\"11.34\" cy=\"11.34\" r=\"5.16\" stroke-width=\"4.69\"/></g><g stroke=\"#a9a9a9\"><circle cx=\"22.74\" cy=\"22.74\" r=\"4.31\" stroke-width=\".72\"/><circle cx=\"11.34\" cy=\"11.34\" r=\"6.22\" stroke-width=\"1.04\"/></g><circle cx=\"22.74\" cy=\"22.74\" r=\"2.85\" stroke=\"url(#gp-icon-bat-SVGy1pJOGBU)\" stroke-width=\"1.55\"/><circle cx=\"11.34\" cy=\"11.34\" r=\"4.02\" stroke=\"url(#gp-icon-bat-SVG0EwDaceR)\" stroke-width=\"2.36\"/><g stroke=\"#a9a9a9\"><circle cx=\"22.74\" cy=\"22.74\" r=\"1.91\" stroke-width=\".32\"/><circle cx=\"11.34\" cy=\"11.34\" r=\"2.87\" stroke-width=\".48\"/></g></g></g>"],
			"binary": ["0 0 32 32","<path fill=\"#9f4246\" d=\"M20.929 2h-16.4v28h23.3V9Zm5.114 26.35H6.409V3.65h13.406l6.333 6.333V28.35ZM11.477 15.393c1.584 0 2.563-1.463 2.563-3.663c0-2.145-.8-3.443-2.4-3.443S9.068 9.75 9.068 11.95c0 2.15.803 3.443 2.409 3.443m-1.243-3.663c0-1.562.429-2.453 1.32-2.453c.649 0 1.045.55 1.221 1.474l-2.53 1.309a3 3 0 0 1-.011-.33m1.331 2.67c-.638 0-1.045-.528-1.221-1.43l2.53-1.309v.286c0 1.565-.418 2.453-1.309 2.453m10.27.847l.1-1.023h-1.65V8.21l-1.177.1v.8l-1.694.176l.022.891l1.672-.044v4.092h-1.849v1.025Zm-7.85 9.5l.1-1.023h-1.65V17.71l-1.177.1v.8l-1.694.176l.022.891l1.672-.044v4.092H9.409v1.025Zm5.442.143c1.584 0 2.563-1.463 2.563-3.663c0-2.145-.8-3.443-2.4-3.443s-2.574 1.463-2.574 3.663c.002 2.148.805 3.446 2.411 3.446Zm-1.243-3.66c0-1.562.429-2.453 1.32-2.453c.649 0 1.045.55 1.221 1.474l-2.53 1.309a3 3 0 0 1-.011-.33m1.331 2.67c-.638 0-1.045-.528-1.221-1.43l2.53-1.309v.286c0 1.565-.418 2.453-1.309 2.453\"/>"],
			"browserslist": ["0 0 32 32","<circle cx=\"16\" cy=\"16\" r=\"14\" fill=\"#ffd539\"/><path d=\"M21.2 7.3q.1-.1.2-.1l.2.2v.2a3 3 0 0 0-.5.1q.1-.2.1-.4m-3.9 4.2c-1.3 2-1.9 4.1-1.7 5.2a17 17 0 0 0 6.5-.17A14 14 0 0 0 26.06 15a3 3 0 0 0 .56-.44a8.4 8.4 0 0 1-3.82-2.12a5.1 5.1 0 0 1-1.65-4.72a9.3 9.3 0 0 0-3.84 3.76m4.38-4.3c-1.3 4.24 3.29 6.7 5.1 7.01c.73.13.1.8-.53 1.16a16 16 0 0 1-11.03 1.67c-.8-2.5 3.3-9.5 6.5-9.8Zm-1.3 5.5v-.03a.5.5 0 1 0 .61-.61a.8.8 0 1 1-.62.61m5.8 2.4l-.02-.03c.79-.73-.38-.61-1.2-1.2a1.2 1.2 0 1 1 1.2 1.2M15.28 27.94c.28-3.16-.74-4.6-2.56-7.46s-1.04-8.12 3.89-7.69c7.97.7 4.8 12.5-1.33 15.15m-4.22-1.2c1.4-2.84.95-4.54.28-7.87s1.94-7.95 6.39-5.78c7.2 3.5.01 13.39-6.67 13.66m-3.5-2.6c2.32-2.17 2.52-3.92 3.08-7.26s4.66-6.73 8.03-3.12c5.47 5.86-4.78 12.51-11.1 10.37ZM5.2 20.47c2.94-1.19 3.75-2.75 5.48-5.67s6.8-4.6 8.6 0c3.01 7.4-8.94 9.94-14.08 5.67m-.86-4.31c3.17-.05 4.5-1.22 7.14-3.32s7.97-1.9 8.06 3.05c.14 8-11.93 6.1-15.2.27m.7-4.31c2.98 1.1 4.63.47 7.86-.54s8.1 1.1 6.4 5.74c-2.72 7.52-13.3 1.41-14.26-5.2M7.29 8.1c2.39 2.08 4.15 2.09 7.53 2.31s7.2 3.9 3.94 7.66C13.5 24.11 5.8 14.62 7.28 8.1m3.4-2.74c1.49 2.8 3.12 3.44 6.2 4.86s5.3 6.2.9 8.6c-7.03 3.72-10.8-7.9-7.1-13.46m4.19-1.3c.39 3.14 1.68 4.33 4.05 6.75s2.7 7.7-2.2 8.3c-7.94 1-7.3-11.2-1.85-15.05m4.36.3c-.77 3.06 0 4.63 1.36 7.74s-.2 8.2-5 7c-7.81-1.95-2.84-13.11 3.63-14.76m4 1.8c-4.3 3.26-1.83 5.6-1.83 11.82c0 5.68-2.85 3.47-6.9.63C7.94 14 16.58 5.37 23.21 6.15\"/><path fill=\"#fff\" d=\"m21.36 16.5l-.05-.6a39 39 0 0 0-.24-2.1l-.03-.15l.23-.03a.82.82 0 0 0 .56-1.28a1 1 0 0 0-.68-.34h-.16l.17.16a.4.4 0 0 1 .18.32a.5.5 0 0 1-.26.47q-.14.1-.15-.1a11 11 0 0 1-.15-3.18a5 5 0 0 1 .17-.7l.09-.26v.2a5 5 0 0 0 .1.66a6.3 6.3 0 0 0 3.12 4.02a10 10 0 0 0 1.72.82a2 2 0 0 1 .4.16q.13.11-.31.4a14 14 0 0 1-3.77 1.48c-.98.23-.9.23-.93.05\"/>"],
			"bun": ["0 0 32 32","<path fill=\"#fbf0df\" d=\"M29 17c0 5.65-5.82 10.23-13 10.23S3 22.61 3 17c0-3.5 2.24-6.6 5.66-8.44S14.21 4.81 16 4.81s3.32 1.54 7.34 3.71C26.76 10.36 29 13.46 29 17\"/><path fill=\"none\" stroke=\"#000\" d=\"M16 27.65c7.32 0 13.46-4.65 13.46-10.65c0-3.72-2.37-7-5.89-8.85c-1.39-.75-2.46-1.41-3.37-2l-1.13-.69A6.14 6.14 0 0 0 16 4.35a6.9 6.9 0 0 0-3.3 1.23c-.42.24-.86.51-1.32.8c-.87.54-1.83 1.13-3 1.73C4.91 10 2.54 13.24 2.54 17c0 6 6.14 10.65 13.46 10.65Z\"/><ellipse cx=\"21.65\" cy=\"18.62\" fill=\"#febbd0\" rx=\"2.17\" ry=\"1.28\"/><ellipse cx=\"10.41\" cy=\"18.62\" fill=\"#febbd0\" rx=\"2.17\" ry=\"1.28\"/><path fill-rule=\"evenodd\" d=\"M11.43 18.11a2 2 0 1 0-2-2.05a2.05 2.05 0 0 0 2 2.05m9.2 0a2 2 0 1 0-2-2.05a2 2 0 0 0 2 2.05\"/><path fill=\"#fff\" fill-rule=\"evenodd\" d=\"M10.79 16.19a.77.77 0 1 0-.76-.77a.76.76 0 0 0 .76.77m9.2 0a.77.77 0 1 0 0-1.53a.77.77 0 0 0 0 1.53\"/><path fill=\"#b71422\" stroke=\"#000\" stroke-width=\".75\" d=\"M18.62 19.67a3.3 3.3 0 0 1-1.09 1.75a2.48 2.48 0 0 1-1.5.69a2.53 2.53 0 0 1-1.5-.69a3.28 3.28 0 0 1-1.08-1.75a.26.26 0 0 1 .29-.3h4.58a.27.27 0 0 1 .3.3Z\"/><path fill=\"#ccbea7\" fill-rule=\"evenodd\" d=\"M14.93 5.75a6.1 6.1 0 0 1-2.09 4.62c-.1.09 0 .27.11.22c1.25-.49 2.94-1.94 2.23-4.88c-.03-.15-.25-.11-.25.04m.85 0a6 6 0 0 1 .57 5c0 .13.12.24.21.13c.83-1 1.54-3.11-.59-5.31c-.1-.11-.27.04-.19.17Zm1-.06a6.1 6.1 0 0 1 2.53 4.38c0 .14.21.17.24 0c.34-1.3.15-3.51-2.66-4.66c-.12-.02-.21.18-.09.27ZM9.94 9.55a6.27 6.27 0 0 0 3.89-3.33c.07-.13.28-.08.25.07c-.64 3-2.79 3.59-4.13 3.51c-.14-.01-.14-.21-.01-.25\"/>"],
			"bundler": ["0 0 32 32","<path fill=\"#50bced\" d=\"M20.3 2.03c-.6.09-1.28.32-1.82.62a6.3 6.3 0 0 0-2.5 2.66c-.36.73-.43.97-.92 3.17c-.2.95-.21.98-.51 2.11l-.23.88l-.11.1a1 1 0 0 1-.35.25a42 42 0 0 1-2.72-1.5c-.1-.46-.26-.67-.63-.84a1 1 0 0 0-.78 0a48 48 0 0 0-2.2 1.23q-.42.3-.46.82c0 .1 0 .23.02.28q.04.1-.03.13l-.14.2l-.08.14l.14.24l.13.24l.17.05q.17.06.21.11c.04.06.04.06 0 .16a4 4 0 0 0-.33 1.83v.3l-.35-.17a3 3 0 0 0-1.64-.4c-.39 0-.6.05-.92.18a3.5 3.5 0 0 0-1.57 1.5l-.13.24l.26.5h.28l.12.23h.12l.13-.01l.07.11l.06.12h.14l.14-.01l.06.11l.07.13l.13-.02l.12-.01l.07.1l.06.12h.28l.05.12l.05.11l.29-.02l.11.24l.28-.02l.05.11l.05.12h.29l.11.22h.28l.07.11c.05.1.06.12.12.1c.15-.03.4-.01.5.03l.12.05l.14-.25c.15-.29.38-.63.5-.76c.1-.12.36-.31.52-.39c.1-.05.35-.12.45-.13l-.15.13q-.33.21-.41.46c-.12.31-.11.49.04.63c.1.1 4.24 2.34 4.39 2.38c.09.03.1.02.2-.02c.1-.05.12-.07.22-.29c.13-.27.08-.25.5-.2l.25.02l.24.14a17 17 0 0 0 1.7.91c.24.1.23.1 1.62-.68l.74-.41l-.06.33a3 3 0 0 0-.08.68c0 .33 0 .37.05.47c.11.24.48.54.84.68c.26.1.38.18.44.24s2.17 4.25 2.22 4.38l.02.55c0 .47 0 .47.07.6c.11.25.32.45.92.9c.5.38.63.44 1.06.5c.33.05.89.03 1.14-.03q.42-.11 1.17-.61c1.43-.96 2.08-1.47 2.27-1.8c.17-.3.17-.8 0-1.25c-.15-.35-2.3-4.63-2.74-5.44a79 79 0 0 1-1.54-3.01l-.17-.36l2.17-1.22l2.31-1.31c.19-.12.22-.2.2-.41c0-.18-.03-.25-.11-.31q-.2-.17-.58-.36l-.26-.14l.23-.23a6 6 0 0 0 1.52-2.37c.3-.8.39-1.34.38-2.16a4.6 4.6 0 0 0-1.75-3.81c-.29-.23-.35-.26-2.5-1.43c-2.73-1.48-2.67-1.45-3.2-1.59a5 5 0 0 0-1.7-.1\"/>"],
			"c": ["0 0 32 32","<path fill=\"#005f91\" d=\"M10.676 15.973a10.05 10.05 0 0 0 1.175 5.151a5.446 5.446 0 0 0 6.306 2.408a4.28 4.28 0 0 0 3.09-3.6l.109-.61c1.737.251 4.537.658 6.274.906l-.11.44a11.26 11.26 0 0 1-2.7 5.39a9.44 9.44 0 0 1-5.366 2.688a14.6 14.6 0 0 1-8.277-.819a10.15 10.15 0 0 1-5.777-6.24a16.23 16.23 0 0 1 .019-11.45a10.54 10.54 0 0 1 8.963-7.054a13.35 13.35 0 0 1 6.666.555a9.57 9.57 0 0 1 6.167 6.9c.094.352.114.417.114.417c-1.932.351-4.319.8-6.238 1.215c-.362-1.915-1.265-3.428-3.2-3.9a5.263 5.263 0 0 0-6.616 3.57a10.5 10.5 0 0 0-.385 1.439a12.3 12.3 0 0 0-.214 2.594\"/>"],
			"cargo": ["0 0 32 32","<g transform=\"translate(.63 .66)scale(.96071)\"><defs><symbol id=\"gp-icon-cargo-SVG6HwUuYmU\" viewBox=\"0 0 45.72 26.28\"><path fill=\"#231f20\" d=\"M0 16.3h22.9v10l22.8-13.2L22.9 0v9.97H0z\"/></symbol></defs><g transform=\"translate(.17 .35)scale(.971)\"><path fill=\"#977753\" d=\"M14.3 29.5v-.46l12.9-5.5l2.03.28v.39l-12.9 6.33z\"/><path fill=\"#7a552c\" d=\"m14.3 29.1l12.9-5.88l2.05.66l-13 6.26z\"/><path fill=\"#886947\" d=\"m14.3 27.6l2.01 1.09v1.42l-2.01-1.09z\"/><path fill=\"#9a7246\" d=\"m29.1 22.5l-1.52.77v1.42l1.52-.77z\"/><path fill=\"#694a27\" d=\"m20.2 24.8l2.01 1.09v1.42l-2.01-1.09z\"/><path fill=\"#9a7246\" d=\"m23.7 25.1l-1.52.77v1.42l1.52-.77z\"/><path fill=\"#715a40\" d=\"M8.72 26.7v-.4l12.9-5.51l2.03.29v.38l-12.9 6.28z\"/><path fill=\"#886947\" d=\"m8.72 24.9l2.01 1.09v1.42l-2.01-1.09z\"/><path fill=\"#6d471e\" d=\"m12.2 25.2l-1.52.77v1.42l1.52-.77z\"/><path fill=\"#7a5f41\" d=\"M3.45 24.1v-.35l12.9-5.5l2.03.28v.38l-12.9 6.23z\"/><path fill=\"#886947\" d=\"m3.45 22.3l2.01 1.09v1.42l-2.01-1.09z\"/><path fill=\"#6d471e\" d=\"m6.98 22.6l-1.52.77v1.42l1.52-.77z\"/><path fill=\"#977753\" d=\"M3.34 22.6v-.28s2.53-.1 1.7.1c1.03-.65 11.2-4.55 11.2-4.55l12.98 4.44l.06.28l-12.9 6.1z\"/><path fill=\"#c69c6d\" d=\"m3.3 22.4l13-4.52l13 4.52l-13 6.02z\"/><g stroke=\"#73561f\" stroke-width=\".05\"><path fill=\"#e5ac3d\" d=\"m16.4 6.64l-6.2-2.48v8.12l6.2 2.52z\"/><path fill=\"#e3b04e\" d=\"m16.3 6.67l6.12-2.44l-6.15-2.53l-6.14 2.47z\"/><use width=\"45.72\" height=\"26.28\" href=\"#gp-icon-cargo-SVG6HwUuYmU\" transform=\"matrix(0 -.029 .022 .013 10.6 6.25)\"/><path fill=\"#e5ac3d\" d=\"m22.5 17.1l6.2-2.48v7.31l-6.2 2.88z\"/><path fill=\"#e5ac3d\" d=\"m22.5 9.13l6.2-2.42v7.91l-6.2 2.51z\"/><path fill=\"#e3b04e\" d=\"m22.4 9.12l-6.03-2.56l6.06-2.27l6.2 2.4z\"/><path fill=\"#e5ac3d\" d=\"m10.1 17.1l-6.2-2.39v7.38l6.2 2.85z\"/><path fill=\"#e3b04e\" d=\"m10.1 17.1l6.2-2.42l-6.2-2.46l-6.2 2.4z\"/><path fill=\"none\" d=\"m6.95 15.9l6.15-2.5\"/><path fill=\"#e5ac3d\" d=\"m16.3 19.7l-6.2-2.46v7.72l6.2 2.96z\"/><path fill=\"#e5ac3d\" d=\"m16.2 19.7l6.26-2.48v7.66l-6.26 2.96z\"/><path fill=\"#e5ac3d\" d=\"m16.3 11.5l6.2-2.45v8.16l-6.2 2.48zm0 0l-6.2-2.48v8.12l6.2 2.52z\"/><path fill=\"#e3b04e\" d=\"m16.3 11.5l6.17-2.44l-6.2-2.53L10.07 9z\"/><path fill=\"none\" d=\"M12.8 10.1L19 7.68m-6-2.31l6.2-2.47m.6 2.39l6.3 2.44\"/><g fill=\"#fff\" stroke-width=\".07\"><path stroke-width=\".05\" d=\"m18.3 7.4l-6.2 2.48l1.4.62L19.7 8zm.3-4.78L12.3 5.1l1.5.6L20 3.23zM6.3 15.6l1.45.6l2.35-.9v-1.2z\" opacity=\".3\"/><path stroke-width=\".04\" d=\"m20.5 5.03l-1.3.52l6.2 2.42l1.3-.53z\" opacity=\".3\"/><path d=\"m7.72 16.2l-1.45-.6v1.7l.2-.2l.18.3l.1.1l.14-.2l.14.3h.13l.18-.1l.24.3h.14zM13.8 5.66l-1.5-.57v1.65l.3-.14l.1.29l.1.04l.2-.12l.1.23l.1.05l.2-.17l.3.33l.1.05zm-.2 4.84l-1.5-.6v1.7l.2-.2l.2.3h.1l.1-.1l.2.2l.1.1l.2-.2l.2.4h.2zM12.1 18l1.5.6v-1.7l-.2.2l-.2-.3h-.1l-.1.1l-.2-.2l-.1-.1l-.2.2l-.2-.3l-.2-.1zm-5.77 5.2l1.39.6l.05-1.7l-.2.1l-.19-.2l-.1-.1l-.14.1l-.14-.2h-.13l-.19.1l-.24-.3H6.3zm20.47-7.8l-1.5.6v-1.7l.2.2l.2-.3l.1-.1l.2.2l.1-.3h.1l.2.1l.2-.3h.2zm-1.4-7.41l1.4-.54v1.64l-.2-.13l-.2.28l-.1.04l-.1-.13l-.2.23l-.1.05l-.2-.17l-.2.33l-.2.05zm-5 17.91l-1.4.6v-1.7l.2.1l.2-.3h.1l.1.1l.2-.2l.1-.1l.2.2l.2-.3l.1-.1zM19 18.6l1.5-.5v1.6l-.2-.1l-.2.3H20l-.2-.1l-.1.2l-.1.1l-.2-.2l-.3.3l-.1.1z\" opacity=\".3\"/></g></g><use x=\"-6.41\" y=\"-5.23\" href=\"#gp-icon-cargo-SVGx2LO4brp\"/><path d=\"m15.31 23.42l-.19-.2v-.05l.16-.09l.02-.05l-.04-.06l-.2-.17l-.02-.06l.13-.12v-.06l-.05-.06l-.22-.13l-.02-.06l.1-.16l-.02-.07l-.05-.05l-.23-.08l-.03-.06l.05-.2l-.02-.07l-.06-.04l-.21-.04l-.05-.05l.01-.22l-.03-.07l-.06-.03l-.2.01l-.05-.05l-.04-.23l-.03-.07l-.07-.02l-.18.06l-.06-.04l-.07-.24l-.05-.06h-.06l-.15.1l-.06-.03l-.12-.24l-.05-.06l-.06.01l-.12.14h-.05l-.15-.24l-.06-.04h-.05l-.08.2h-.05l-.18-.2l-.06-.04l-.04.03l-.04.2h-.05l-.2-.16l-.06-.02l-.03.04v.23l-.04.02l-.21-.14l-.06-.01l-.02.05l.05.24l-.04.03l-.22-.1h-.06v.07l.1.24l-.04.04l-.22-.06a.04.04 0 0 0-.05.02v.07l.14.23v.05h-.2a.04.04 0 0 0-.06.02l.02.07l.16.22v.05l-.2.04a.04.04 0 0 0-.03.05l.03.06l.2.2v.06l-.16.1l-.02.03l.04.07l.2.16l.02.06l-.13.13v.06l.04.06l.23.12l.02.06l-.09.17v.06l.06.06l.22.08l.04.06l-.05.2l.02.06l.06.05l.2.04l.06.05v.2a.1.1 0 0 0 .02.1l.06.02h.2l.05.04l.04.23l.04.07h.06l.18-.04l.05.04l.08.24l.05.06h.06l.15-.1l.06.02l.1.24a.1.1 0 0 0 .07.06h.05l.12-.15l.05.02l.15.22l.06.04a.04.04 0 0 0 .05-.02l.1-.2l.03.03l.2.2l.05.04a.04.04 0 0 0 .04-.04l.03-.2h.05l.2.17l.06.02l.03-.04v-.2l.04-.05l.2.14l.08.01l.01-.05l-.05-.24l.04-.03l.22.1h.06v-.07l-.1-.24l.04-.04l.2.06a.04.04 0 0 0 .07-.02v-.06l-.14-.24l.02-.04h.2a.04.04 0 0 0 .05-.03l-.02-.07l-.16-.22v-.05l.2-.04l.02-.04zm-1.3 1.06a.2.2 0 0 1-.07-.2c0-.07.1-.1.16-.04a.2.2 0 0 1 .1.2c0 .06-.1.08-.17.04m-.06-.47c-.07-.04-.13 0-.14.03l-.07.3a2 2 0 0 1-.68-.14a3 3 0 0 1-.7-.43l-.07-.34a.2.2 0 0 0-.14-.16l-.3-.05q-.06-.1-.1-.23l1.33.55h.02v-.5h-.02l-.4-.17v-.3l.43.17a.5.5 0 0 1 .26.34l.08.38a.6.6 0 0 0 .24.33l.67.28h.03l-.15.13Zm-1.87-.33a.2.2 0 0 1-.16-.17q-.01-.13.1-.12a.2.2 0 0 1 .16.17c0 .1 0 .13-.1.1m-.5-2.27c0 .1 0 .15-.1.15a.2.2 0 0 1-.16-.14q-.04-.13.07-.15a.2.2 0 0 1 .18.14m-.16.3h.3q.09-.01.05-.13l-.06-.16l.23.1v1.06l-.47-.2a2 2 0 0 1-.06-.5zm1.27.4v-.28l.55.22c.04.02.2.12.2.25c0 .11-.13.1-.24.05l-.5-.2Zm2.02 1.13v.13l-.17-.07h-.02v.1c0 .18-.1.17-.2.15a.3.3 0 0 1-.19-.17a1 1 0 0 0-.26-.56c.17-.04.34-.12.34-.33a1 1 0 0 0-.26-.54a1 1 0 0 0-.35-.27l-1.76-.71a1.1 1.1 0 0 1 .92-.15l.2.3q.09.1.18.08l.23-.13a3 3 0 0 1 1.13 1.27l-.16.29a.2.2 0 0 0 .07.19l.3.26v.2ZM13 20.7q.07-.04.18.08c.11.12.05.16 0 .19s-.14-.01-.19-.08s-.06-.16 0-.19m1.57 1.9c0-.05.1-.05.2 0a.2.2 0 0 1 .04.2c0 .07-.1.06-.2 0a.2.2 0 0 1-.04-.2\" opacity=\".56\"/><path id=\"gp-icon-cargo-SVGx2LO4brp\" fill=\"#000\" d=\"m27.84 18.72l-.17-.04v-.05l.14-.2l.02-.07l-.03-.03h-.2v-.04l.1-.2l.02-.08a.04.04 0 0 0-.05-.02l-.2.05l-.03-.04l.09-.23v-.06a.04.04 0 0 0-.06 0l-.2.1l-.03-.04l.05-.22l-.02-.06h-.05l-.2.14h-.04v-.2a.04.04 0 0 0-.02-.07l-.06.02l-.18.17l-.05-.01l-.03-.2l-.04-.03l-.05.03l-.17.2h-.05l-.07-.17l-.04-.02l-.06.04l-.14.21l-.05.02l-.1-.13h-.05l-.05.04l-.1.2l-.06.05l-.14-.1h-.05l-.04.06l-.08.23l-.04.04l-.17-.06l-.06.02l-.03.06l-.04.22l-.04.05l-.19-.01l-.06.03l-.02.06v.2l-.03.06l-.2.03l-.06.04v.06l.03.2l-.03.05l-.2.07l-.05.05v.07l.08.16l-.02.05l-.2.12l-.05.06v.05l.13.12v.06l-.2.16l-.04.06l.02.05l.14.08v.06l-.17.2v.09l.17.04v.05l-.14.21l-.02.06l.04.03h.19v.04l-.1.22l-.01.07l.04.02l.2-.05l.03.03l-.1.25v.06h.05l.2-.1l.04.04l-.05.2l.01.07h.06l.2-.13h.04v.2a.04.04 0 0 0 .02.07l.06-.02l.18-.16h.04l.04.2l.03.03l.06-.03l.16-.2h.05l.1.2h.02l.05-.05l.14-.21l.05-.02l.1.14a.04.04 0 0 0 .06 0l.05-.05l.1-.23l.05-.02l.14.1h.05l.05-.06l.07-.23l.05-.04l.17.06l.06-.02l.03-.06l.04-.24l.05-.04h.2l.04-.02l.02-.07v-.2l.03-.06l.2-.03l.06-.04v-.07l-.03-.18l.03-.06l.2-.08l.05-.04v-.07l-.08-.15l.02-.06l.2-.12l.05-.06v-.05l-.13-.12l.02-.06l.19-.15l.03-.06l-.02-.05l-.14-.09v-.05l.17-.19l.03-.06zm-1.15 2q-.1 0-.1-.13a.2.2 0 0 1 .15-.16q.1 0 .1.1a.2.2 0 0 1-.15.18Zm-.06-.4a.2.2 0 0 0-.13.14l-.06.33a2 2 0 0 1-.62.4a1.4 1.4 0 0 1-.64.12l-.06-.3q-.03-.06-.13-.01l-.25.16l-.13-.1l1.22-.52q.02 0 .02-.03v-.45l-.02-.01l-.36.15v-.29l.4-.17a.16.16 0 0 1 .23.12c0 .06.05.25.07.3s.12.17.22.13l.6-.26h.03l-.14.22Zm-1.7 1.1q-.11.1-.15-.01a.2.2 0 0 1 .1-.2q.09-.04.14.04a.2.2 0 0 1-.09.2Zm-.47-1.76a.2.2 0 0 1-.06.2c-.06.05-.14.06-.16 0a.2.2 0 0 1 .06-.2c.06-.05.14-.05.16 0m-.14.42l.26-.24a.2.2 0 0 0 .06-.2l-.06-.08l.22-.09v1l-.43.18a1 1 0 0 1-.06-.4v-.2Zm1.15-.6v-.3l.5-.2c.03-.01.2-.05.2.07c0 .1-.13.2-.23.24l-.5.2Zm1.84-.5v.1l-.15.08l-.02.04v.1a.3.3 0 0 1-.18.27q-.14.06-.17 0c-.05-.26-.13-.3-.25-.34a1 1 0 0 0 .3-.58a.3.3 0 0 0-.23-.31a1 1 0 0 0-.32.03l-1.59.67a3 3 0 0 1 .84-.85l.2.12c0 .03.1 0 .15-.06l.2-.3a.9.9 0 0 1 1.03.33l-.14.4c0 .1 0 .1.06.13l.27.01zm-1.6-1.05q.1-.11.18-.07c.08.04.05.1 0 .18s-.13.1-.17.07s-.05-.1 0-.18Zm1.43.6a.2.2 0 0 1 .17-.13q.1.01.06.14a.2.2 0 0 1-.16.13q-.1-.02-.06-.15Z\" opacity=\".55\"/><g transform=\"matrix(0 -.029 .022 .013 0 0)\"><use width=\"45.72\" height=\"26.28\" x=\"-491.49\" y=\"195.91\" href=\"#gp-icon-cargo-SVG6HwUuYmU\"/><use width=\"45.72\" height=\"26.28\" x=\"-460.44\" y=\"403.64\" href=\"#gp-icon-cargo-SVG6HwUuYmU\"/><use width=\"45.72\" height=\"26.28\" x=\"-168.81\" y=\"477.27\" href=\"#gp-icon-cargo-SVG6HwUuYmU\"/><use width=\"45.72\" height=\"26.28\" x=\"-142.63\" y=\"681.82\" href=\"#gp-icon-cargo-SVG6HwUuYmU\"/></g><g transform=\"matrix(0 -.029 .02 -.012 0 0)\"><use width=\"45.72\" height=\"26.28\" x=\"-1088.97\" y=\"840\" href=\"#gp-icon-cargo-SVG6HwUuYmU\"/><use width=\"45.72\" height=\"26.28\" x=\"-1122.07\" y=\"1070\" href=\"#gp-icon-cargo-SVG6HwUuYmU\"/><use width=\"45.72\" height=\"26.28\" x=\"-864.14\" y=\"1155\" href=\"#gp-icon-cargo-SVG6HwUuYmU\"/><use width=\"45.72\" height=\"26.28\" x=\"-894.48\" y=\"1385\" href=\"#gp-icon-cargo-SVG6HwUuYmU\"/></g></g></g>"],
			"cheader": ["0 0 32 32","<path fill=\"#005f91\" d=\"M6.97 29V3h5.2v8.52c1.45-1.73 3.61-2.6 6.21-2.6c2.17 0 4.05.72 5.2 2.17c1.01 1.3 1.45 3.18 1.45 6.07V29h-5.2V18.02q0-2.38-.87-3.46c-.58-.73-1.59-1.02-2.74-1.02c-1.3 0-2.46.44-3.18 1.3c-.58.73-.87 2.03-.87 3.76V29Z\"/>"],
			"clojure": ["0 0 32 32","<path fill=\"#fff\" d=\"M16 2a14 14 0 1 0 14 14A14.016 14.016 0 0 0 16 2\"/><path fill=\"#91dc47\" d=\"M15.488 16.252c-.126.273-.265.579-.408.9a23 23 0 0 0-1.28 3.453a5.2 5.2 0 0 0-.119 1.155q0 .262.024.542a6.66 6.66 0 0 0 4.413.067a4 4 0 0 1-.44-.466c-.9-1.146-1.4-2.827-2.194-5.652m-3.315-5.695a6.677 6.677 0 0 0-.077 10.881c.411-1.71 1.44-3.276 2.983-6.415c-.092-.252-.2-.527-.313-.817a10.2 10.2 0 0 0-1.6-2.882a4.4 4.4 0 0 0-1-.767\"/><path fill=\"#63b132\" d=\"M21.84 23.7a11 11 0 0 1-2.257-.471a8.036 8.036 0 0 1-8.867-13.247a6 6 0 0 0-1.4-.171c-2.358.022-4.848 1.327-5.884 4.852a6.6 6.6 0 0 0-.074 1.361a12.649 12.649 0 0 0 23 7.274a14.7 14.7 0 0 1-3.448.459a9 9 0 0 1-1.07-.057\"/><path fill=\"#90b4fe\" d=\"M19.463 21.244a3.5 3.5 0 0 0 .5.172a6.69 6.69 0 0 0 2.737-5.393a6.68 6.68 0 0 0-8.79-6.348c1.358 1.548 2.011 3.761 2.643 6.181s.2.673.547 1.562a15.4 15.4 0 0 0 1.363 2.788a2.9 2.9 0 0 0 1 1.036\"/><path fill=\"#5881d8\" d=\"M16.013 3.372A12.63 12.63 0 0 0 5.731 8.656a6.43 6.43 0 0 1 3.48-1.009a6.8 6.8 0 0 1 3.182.772q.2.116.386.246a8.038 8.038 0 0 1 11.273 7.358a8 8 0 0 1-2.391 5.719a10 10 0 0 0 1.143.064a6.24 6.24 0 0 0 4.051-1.263a5.35 5.35 0 0 0 1.7-2.906A12.632 12.632 0 0 0 16.013 3.372\"/>"],
			"clojurescript": ["0 0 32 32","<path fill=\"#96ca4b\" d=\"M10.183 19.363a2.35 2.35 0 0 1-1.848-.71A2.96 2.96 0 0 1 7.7 16.62a2.98 2.98 0 0 1 .659-2.078a2.45 2.45 0 0 1 1.911-.728a3.54 3.54 0 0 1 1.522.313l-.346.914a3.5 3.5 0 0 0-1.189-.281q-1.389 0-1.387 1.841a2.23 2.23 0 0 0 .345 1.355a1.2 1.2 0 0 0 1.017.454a2.95 2.95 0 0 0 1.438-.377v.991a2.2 2.2 0 0 1-.652.255a3.5 3.5 0 0 1-.837.084Zm4.628-.096h-1.138v-7.531h1.138z\"/><path fill=\"#5f7fbf\" d=\"M16.633 21.645a2.5 2.5 0 0 1-.85-.122v-.9a2.6 2.6 0 0 0 .671.089q.729 0 .729-.824V13.91h1.138v6.053a1.68 1.68 0 0 1-.435 1.253a1.7 1.7 0 0 1-1.253.429m.479-9.145a.63.63 0 0 1 .167-.467a.65.65 0 0 1 .479-.166a.577.577 0 0 1 .633.633a.65.65 0 0 1-.166.46a.64.64 0 0 1-.467.166a.67.67 0 0 1-.479-.166a.6.6 0 0 1-.167-.46m7.167 5.245a1.41 1.41 0 0 1-.569 1.2a2.73 2.73 0 0 1-1.637.416a3.86 3.86 0 0 1-1.72-.326v-.985a4.25 4.25 0 0 0 1.758.435q1.05 0 1.049-.633a.5.5 0 0 0-.115-.339a1.4 1.4 0 0 0-.384-.281a6 6 0 0 0-.741-.326a3.5 3.5 0 0 1-1.253-.716a1.32 1.32 0 0 1-.326-.927A1.22 1.22 0 0 1 20.9 14.2a2.6 2.6 0 0 1 1.508-.377a4.3 4.3 0 0 1 1.784.384l-.371.856a4 4 0 0 0-1.457-.358q-.9.002-.9.512a.52.52 0 0 0 .237.428a5.2 5.2 0 0 0 1.023.479a5 5 0 0 1 .965.467a1.5 1.5 0 0 1 .448.492a1.4 1.4 0 0 1 .147.665Z\"/><path fill=\"#96ca4b\" d=\"m14.994 4.825l.175-.016V3.141l-.207.017a12.917 12.917 0 0 0 0 25.748l.207.017v-1.675l-.175-.015a11.249 11.249 0 0 1 0-22.408\"/><path fill=\"#5f7fbf\" d=\"M25.465 7.254a12.88 12.88 0 0 0-8.427-4.1l-.207-.017v1.672l.175.016a11.252 11.252 0 0 1 0 22.414l-.175.016v1.668l.207-.017a12.911 12.911 0 0 0 8.427-21.652\"/>"],
			"cmake": ["0 0 32 32","<defs><linearGradient id=\"gp-icon-cmake-SVGCgNrzdsa\" x1=\"9.955\" x2=\"16.68\" y1=\"9.096\" y2=\"23.324\" gradientTransform=\"matrix(1 0 0 -1 0 32)\" gradientUnits=\"userSpaceOnUse\"><stop offset=\"0\" stop-color=\"#1011a1\"/><stop offset=\"1\" stop-color=\"#6969e1\"/></linearGradient><linearGradient id=\"gp-icon-cmake-SVGrgqtQcHo\" x1=\"16.231\" x2=\"25.618\" y1=\"19.655\" y2=\"3.782\" gradientTransform=\"matrix(1 0 0 -1 0 32)\" gradientUnits=\"userSpaceOnUse\"><stop offset=\"0\" stop-color=\"#b40e0e\"/><stop offset=\"1\" stop-color=\"#ff5959\"/></linearGradient><linearGradient id=\"gp-icon-cmake-SVGV3I43cHR\" x1=\"21.663\" x2=\"8.381\" y1=\"4.823\" y2=\"5.938\" gradientTransform=\"matrix(1 0 0 -1 0 32)\" gradientUnits=\"userSpaceOnUse\"><stop offset=\"0\" stop-color=\"#01a300\"/><stop offset=\"1\" stop-color=\"#01df00\"/></linearGradient><linearGradient id=\"gp-icon-cmake-SVGhUomfdFs\" x1=\"14.643\" x2=\"14.472\" y1=\"8.368\" y2=\"14.145\" gradientTransform=\"matrix(1 0 0 -1 0 32)\" gradientUnits=\"userSpaceOnUse\"><stop offset=\"0\" stop-color=\"#848484\"/><stop offset=\"1\" stop-color=\"#d2d2d2\"/></linearGradient></defs><path fill=\"url(#gp-icon-cmake-SVGCgNrzdsa)\" d=\"M17.257 16.919L2.246 29.749L15.994 2.283Z\"/><path d=\"m2.262 29.768l-.038-.03L16.012 2.193l.008.088l1.263 14.649l-.01.008ZM15.977 2.374L2.324 29.649L17.23 16.908Z\"/><path fill=\"url(#gp-icon-cmake-SVGrgqtQcHo)\" d=\"M17.952 24.931L16 2.28l13.767 27.471Z\"/><path d=\"m29.818 29.8l-.061-.025l-11.828-4.827v-.015L15.975 2.282l.047-.013Zm-11.842-4.887L29.715 29.7L16.036 2.408Z\"/><path fill=\"url(#gp-icon-cmake-SVGV3I43cHR)\" d=\"m11.16 22.094l18.621 7.654H2.25Z\"/><path d=\"M29.781 29.773H2.183l.051-.044l8.921-7.665l.014.006l18.622 7.655Zm-27.464-.05h27.337l-18.489-7.6Z\"/><path fill=\"url(#gp-icon-cmake-SVGhUomfdFs)\" d=\"m11.189 22.112l6.059-5.168l.843 7.98Z\"/><path d=\"m18.149 25l-.077-.032l-6.978-2.842l6.194-5.283l.01.094Zm-6.865-2.9l6.748 2.749l-.824-7.8Z\"/><path d=\"M29.7 29.911H2.285a.22.22 0 0 1-.182-.088a.22.22 0 0 1 .022-.2L15.864 2.187a.17.17 0 0 1 .14-.1a.15.15 0 0 1 .13.085l13.733 27.435a.24.24 0 0 1 .02.226a.21.21 0 0 1-.187.078m-27.468-.16l.057.011h27.4l.073-.009a.2.2 0 0 0-.028-.077L16 2.248v.012L2.261 29.684a.3.3 0 0 0-.025.067Z\"/>"],
			"config": ["0 0 32 32","<path fill=\"#99b8c4\" d=\"m23.265 24.381l.9-.894c4.164.136 4.228-.01 4.411-.438l1.144-2.785l.085-.264l-.093-.231c-.049-.122-.2-.486-2.8-2.965V15.5c3-2.89 2.936-3.038 2.765-3.461l-1.139-2.814c-.171-.422-.236-.587-4.37-.474l-.9-.93a20 20 0 0 0-.141-4.106l-.116-.263l-2.974-1.3c-.438-.2-.592-.272-3.4 2.786l-1.262-.019c-2.891-3.086-3.028-3.03-3.461-2.855L9.149 3.182c-.433.175-.586.237-.418 4.437l-.893.89c-4.162-.136-4.226.012-4.407.438l-1.146 2.786l-.09.267l.094.232c.049.12.194.48 2.8 2.962v1.3c-3 2.89-2.935 3.038-2.763 3.462l1.138 2.817c.174.431.236.584 4.369.476l.9.935a20.2 20.2 0 0 0 .137 4.1l.116.265l2.993 1.308c.435.182.586.247 3.386-2.8l1.262.016c2.895 3.09 3.043 3.03 3.466 2.859l2.759-1.115c.436-.173.588-.234.413-4.436m-11.858-6.524a4.957 4.957 0 1 1 6.488 2.824a5.014 5.014 0 0 1-6.488-2.824\"/>"],
			"cpp": ["0 0 32 32","<path fill=\"#984c93\" d=\"M14.79 23.78a10 10 0 0 1-4.62.9a7.6 7.6 0 0 1-5.85-2.31a8.8 8.8 0 0 1-2.13-6.18a9.4 9.4 0 0 1 2.4-6.68a8.1 8.1 0 0 1 6.2-2.56a11 11 0 0 1 4 .64v3.72a7 7 0 0 0-3.7-1.03a4.8 4.8 0 0 0-3.67 1.52a5.8 5.8 0 0 0-1.4 4.11a5.7 5.7 0 0 0 1.32 3.97a4.5 4.5 0 0 0 3.55 1.47a7 7 0 0 0 3.9-1.1Zm2.34-9.12v-2.31h2.32v2.31h2.32v2.32h-2.32v2.32h-2.32v-2.32h-2.32v-2.32zm8.11 0v-2.31h2.32v2.31h2.32v2.32h-2.32v2.32h-2.32v-2.32h-2.32v-2.32z\"/>"],
			"cppheader": ["0 0 32 32","<path fill=\"#984c93\" d=\"M2 25V7h3.6v5.9c1-1.2 2.5-1.8 4.3-1.8c1.5 0 2.8.5 3.6 1.5c.7.9 1 2.2 1 4.2V25h-3.6v-7.6q0-1.65-.6-2.4c-.4-.5-1.1-.7-1.9-.7c-.9 0-1.7.3-2.2.9c-.4.5-.6 1.4-.6 2.6V25Zm15.11-10.17v-2.34h2.35v2.34h2.34v2.34h-2.34v2.35h-2.35v-2.35h-2.34v-2.34zm8.2 0v-2.34h2.35v2.34H30v2.34h-2.34v2.35h-2.35v-2.35h-2.34v-2.34z\"/>"],
			"csharp": ["0 0 32 32","<path fill=\"#368832\" d=\"M19.78 7h2.53v2.52h2.52V6.99h2.53v2.53h2.52v2.52h-2.53v2.52h2.53v2.53h-2.53v2.52h-2.52V17.1h-2.52v2.52h-2.53V17.1h-2.52v-2.53h2.52v-2.52h-2.52V9.52h2.52Zm2.53 7.57h2.52v-2.53h-2.52Zm-7.57 9.18a10 10 0 0 1-4.6.9a7.5 7.5 0 0 1-5.83-2.31a8.7 8.7 0 0 1-2.12-6.15a9.3 9.3 0 0 1 2.38-6.65a8 8 0 0 1 6.2-2.55a11 11 0 0 1 3.96.63v3.7a6.7 6.7 0 0 0-3.68-1.02a4.8 4.8 0 0 0-3.66 1.51A5.8 5.8 0 0 0 6 15.91a5.7 5.7 0 0 0 1.32 3.95a4.5 4.5 0 0 0 3.53 1.47a7 7 0 0 0 3.88-1.1Z\"/>"],
			"csv": ["0 0 32 32","<path fill=\"#91d290\" d=\"M22.038 2H6.375a1.755 1.755 0 0 0-1.75 1.75v24.5A1.755 1.755 0 0 0 6.375 30h19.25a1.755 1.755 0 0 0 1.75-1.75V6.856Zm.525 2.844l1.663 1.531h-1.663ZM6.375 28.25V3.75h14.438v4.375h4.813V28.25Z\"/><path fill=\"#73b568\" d=\"M8.125 15.097h13.076v1.75H8.125zm0 9.342h9.762v1.75H8.125zm0-4.676h15.75v1.75H8.125zm0-9.533h15.75v1.75H8.125z\"/>"],
			"cuda": ["0 0 32 32","<path fill=\"#80bc00\" d=\"M12.447 12.265v-1.674q.244-.018.494-.026c4.577-.143 7.581 3.934 7.581 3.934S17.278 19 13.8 19a4.2 4.2 0 0 1-1.353-.217v-5.071c1.782.215 2.14 1 3.212 2.788l2.383-2.009a6.3 6.3 0 0 0-4.672-2.281a9 9 0 0 0-.923.055m0-5.529v2.5q.246-.02.494-.03c6.366-.214 10.513 5.221 10.513 5.221s-4.764 5.792-9.726 5.792a7.4 7.4 0 0 1-1.281-.112v1.545a9 9 0 0 0 1.067.069c4.618 0 7.958-2.358 11.192-5.15c.535.43 2.731 1.474 3.182 1.932c-3.075 2.574-10.241 4.649-14.3 4.649c-.392 0-.769-.024-1.138-.06v2.172H30V6.736Zm0 12.051v1.32c-4.271-.762-5.457-5.2-5.457-5.2a9.23 9.23 0 0 1 5.457-2.64v1.447h-.006a4.1 4.1 0 0 0-3.184 1.456s.782 2.811 3.19 3.62m-7.586-4.077a10.58 10.58 0 0 1 7.586-4.122V9.236C6.848 9.685 2 14.427 2 14.427s2.746 7.939 10.447 8.665v-1.44c-5.647-.711-7.586-6.939-7.586-6.939\"/>"],
			"dartlang": ["0 0 32 32","<path fill=\"#66c3fa\" d=\"M16.79 2.16a1.3 1.3 0 0 0-.9.37l-.02.01l-8.47 4.9l8.45 8.45v.01l10.16 10.16l1.94-3.49L20.96 5.8l-3.25-3.25a1.3 1.3 0 0 0-.92-.38Z\"/><path fill=\"#215896\" d=\"m7.43 7.4l-4.9 8.47v.01a1.3 1.3 0 0 0-.38.91a1.3 1.3 0 0 0 .38.91l4.06 4.06L22.46 28l3.59-2l-.1-.09h-.03l-9.95-9.96z\"/><path fill=\"#235997\" d=\"m7.37 7.42l8.65 8.65h.01l9.95 9.97l3.8-.72V14.1l-4-3.92a6.4 6.4 0 0 0-3.58-1.6v-.03z\"/><path fill=\"#58b6f0\" d=\"m7.43 7.46l8.66 8.66l9.95 9.97l-.72 3.78H14.1l-3.92-4a6.4 6.4 0 0 1-1.6-3.57h-.03z\"/>"],
			"db": ["0 0 32 32","<path fill=\"#c4c7ce\" d=\"M8.562 15.256A21.2 21.2 0 0 0 16 16.449a21.2 21.2 0 0 0 7.438-1.194c1.864-.727 2.525-1.535 2.525-2V9.7a10.4 10.4 0 0 1-2.084 1.076A22.3 22.3 0 0 1 16 12.078a22.4 22.4 0 0 1-7.879-1.3A10.3 10.3 0 0 1 6.037 9.7v3.55c0 .474.663 1.278 2.525 2.006m0 6.705a15.6 15.6 0 0 0 2.6.741a25 25 0 0 0 4.838.453a25 25 0 0 0 4.838-.452a15.6 15.6 0 0 0 2.6-.741c1.864-.727 2.525-1.535 2.525-2v-3.39a10.7 10.7 0 0 1-1.692.825A23.5 23.5 0 0 1 16 18.74a23.5 23.5 0 0 1-8.271-1.348a11 11 0 0 1-1.692-.825v3.393c0 .466.663 1.271 2.525 2.001M16 30c5.5 0 9.963-1.744 9.963-3.894v-2.837a10.5 10.5 0 0 1-1.535.762l-.157.063A23.5 23.5 0 0 1 16 25.445a23.4 23.4 0 0 1-8.271-1.351l-.157-.063a10.5 10.5 0 0 1-1.535-.762v2.837C6.037 28.256 10.5 30 16 30\"/><ellipse cx=\"16\" cy=\"5.894\" fill=\"#c4c7ce\" rx=\"9.963\" ry=\"3.894\"/>"],
			"debian": ["0 0 32 32","<g fill=\"#a80030\"><path d=\"M18.2 16.79c-.46 0 .09.24.7.33l.45-.39a4 4 0 0 1-1.15.06m2.49-.62a3 3 0 0 0 .55-1.23a3 3 0 0 1-.39.85c-.87.55-.08-.32 0-.65c-.93 1.17-.13.7-.16 1.03m.91-2.4c.06-.83-.16-.56-.24-.24c.09.04.16.59.24.25M16.44 2.36c.25.05.54.1.5.14c.26-.06.33-.1-.5-.14m.5.14l-.18.04l.17-.02zm7.71 11.59a4 4 0 0 1-.44 1.76l-.4.2c-.33.64.03.4-.2.91a11 11 0 0 1-1.89 1.52c-.24 0 .17-.3.22-.4c-.68.47-.55.7-1.6 1l-.03-.08c-2.59 1.22-6.18-1.2-6.13-4.48c-.03.2-.08.16-.13.24a4.1 4.1 0 0 1 2.32-4.09a3.9 3.9 0 0 1 4.36.57a3.9 3.9 0 0 0-3.18-1.53a3.6 3.6 0 0 0-3.08 1.84c-.7.45-.79 1.71-1.1 1.94c-.4 3.03.78 4.34 2.79 5.88c.32.21.09.25.13.4a6 6 0 0 1-1.78-1.35a5 5 0 0 0 .93 1.06c-.63-.21-1.47-1.52-1.72-1.58c1.09 1.94 4.4 3.41 6.13 2.68a7 7 0 0 1-2.72-.31c-.38-.2-.9-.6-.8-.68a6.8 6.8 0 0 0 6.87-.97c.52-.4 1.09-1.1 1.25-1.1c-.25.4.04.2-.15.5c.52-.84-.22-.34.54-1.45l.28.4c-.1-.7.86-1.55.77-2.65c.22-.34.25.36 0 1.14c.34-.86.1-1 .18-1.7a6 6 0 0 1 .27.73a3.3 3.3 0 0 1 .32-1.88c-.1-.05-.33.37-.38-.6c0-.44.12-.23.16-.34a2 2 0 0 1-.44-1c.1-.15.26.38.4.4a10 10 0 0 1-.24-1.26c-.4-.8-.13.1-.45-.35c-.4-1.27.34-.29.4-.87a10 10 0 0 1 1.13 2.87a12 12 0 0 0-.57-2.04c.19.07-.3-1.45.25-.44a9 9 0 0 0-4.27-5.11c.22.2.49.44.39.48c-.88-.52-.72-.56-.85-.78c-.71-.3-.76.02-1.24 0a15 15 0 0 0-2.85-1.1l.06.27c-.9-.3-1.04.11-2.01 0c-.06-.05.3-.17.6-.2c-.85.1-.8-.18-1.66.02l.65-.36c-.7.04-1.68.4-1.38.08a16 16 0 0 0-4.34 2.3l-.04-.24c-.52.63-2.29 1.88-2.43 2.7l-.14.03a15 15 0 0 0-.66 1.47c-.36.6-.53.23-.47.33a22 22 0 0 0-1.36 3.6a21 21 0 0 1 .09 3.23c-.35 6.38 4.47 12.57 9.75 14a11 11 0 0 0 2.9.3c-1.15-.34-1.3-.18-2.43-.57c-.8-.39-.99-.82-1.56-1.32l.23.4c-1.13-.4-.66-.49-1.58-.78l.25-.32a2 2 0 0 1-1.13-.94l-.4.01q-.74-.87-.72-1.35l-.13.23c-.15-.25-1.77-2.22-.93-1.76a2 2 0 0 1-.59-.64l.17-.2a3 3 0 0 1-.72-1.4a1 1 0 0 0 .52.4c-1.02-2.54-1.08-.14-1.85-2.58l.16-.02a5 5 0 0 1-.3-.6l.07-.7c-.74-.86-.21-3.62-.1-5.14a15 15 0 0 1 1.02-2.3l-.25-.04c.48-.84 2.73-3.35 3.78-3.22c.5-.63-.1 0-.2-.16c1.1-1.15 1.47-.81 2.2-1.02c.82-.49-.68.18-.3-.19c1.4-.36.99-.8 2.81-.99c.2.1-.44.17-.6.31a7.5 7.5 0 0 1 5.32.32a7.8 7.8 0 0 1 4.12 5.98l.1.02a12 12 0 0 1-.2 3.16z\"/><path d=\"m13.14 17.43l-.07.32a6 6 0 0 0 .94 1.19c-.28-.55-.5-.77-.87-1.51m.72-.03a3 3 0 0 1-.36-.61a4 4 0 0 0 .5 1.03zm12.75-2.77l-.07.17a8 8 0 0 1-.8 2.58a8 8 0 0 0 .87-2.75M16.54 2.13a10 10 0 0 1 1.1-.13l-1.3.11zM5.52 8c.08.67-.5.93.14.49c.34-.76-.14-.21-.14-.5m-.74 3.1a7 7 0 0 0 .23-.97c-.4.51-.19.62-.23.97\"/></g>"],
			"diff": ["0 0 32 32","<path fill=\"#c00000\" d=\"M6.975 3h18.05v6.017H6.975z\"/><path fill=\"green\" d=\"M12.992 10.95v6.017H6.975v6.017h6.017V29h6.017v-6.017h6.017v-6.016h-6.018V10.95Z\"/>"],
			"docker": ["0 0 32 32","<defs><path id=\"gp-icon-docker-SVGXNbf8cBS\" d=\"M1.8.2H2V2h-.2zm-.3 0h.2V2h-.2zm-.3 0h.14V2h-.2V.2zM.8.2H1V2H.8zM.5.2h.2V2H.5zM.2.2h.15V2h-.2V.2zM0 0h2.17v2.18H0v-2.2z\"/></defs><path fill=\"#3a4e55\" d=\"M18.2 13.07h2.5v2.57h1.27a6 6 0 0 0 1.74-.3a5 5 0 0 0 .85-.38a3 3 0 0 1-.59-1.62a3.4 3.4 0 0 1 .62-2.42l.26-.3l.32.25a4 4 0 0 1 1.57 2.54a3.8 3.8 0 0 1 2.91.27l.35.2l-.18.35a3.6 3.6 0 0 1-3.65 1.74c-2.17 5.42-6.9 7.98-12.64 7.98a8 8 0 0 1-7.23-3.74l-.03-.04l-.22-.46a7.3 7.3 0 0 1-.58-3.69l.04-.38h2.14v-2.57h2.51v-2.51h5.02v-2.5h3.01v5Z\"/><path fill=\"#00aada\" d=\"M26.32 14.02a3.3 3.3 0 0 0-1.41-2.82a3.1 3.1 0 0 0 .29 3.82a5.3 5.3 0 0 1-3.23 1.04H5.88a7 7 0 0 0 .67 3.74l.2.33l.36.57q1 .06 1.83.04a9 9 0 0 0 2.67-.39a.19.19 0 1 1 .13.37l-.3.1a8 8 0 0 1-1.83.28h-.05l-.08.02a22 22 0 0 1-2 0h-.02a8 8 0 0 0 6.07 2.41c5.56 0 10.28-2.46 12.36-8c1.49.15 2.9-.23 3.56-1.49a3.5 3.5 0 0 0-3.12-.02\"/><path fill=\"#27b9ec\" d=\"M26.32 14.02a3.3 3.3 0 0 0-1.41-2.82a3.1 3.1 0 0 0 .28 3.82a5.3 5.3 0 0 1-3.22 1.04H6.85a5.2 5.2 0 0 0 2.1 4.7a9 9 0 0 0 2.67-.4a.19.19 0 1 1 .13.36l-.28.08a9 9 0 0 1-1.9.32c1.9.95 4.6.94 7.8-.3a22 22 0 0 0 9.06-6.85z\"/><path fill=\"#088cb9\" d=\"M5.9 17.73a6 6 0 0 0 .65 2.06l.18.34l.38.57q1 .1 1.8.04a9 9 0 0 0 2.7-.4a.2.2 0 1 1 .1.4l-.25.07a9 9 0 0 1-1.9.3h-1c-.37.03-.73 0-1.12 0a8 8 0 0 0 6.07 2.41c4.8 0 8.9-1.8 11.3-5.8Z\"/><path fill=\"#039cc7\" d=\"M7 17.7a4.8 4.8 0 0 0 1.94 3.04a9 9 0 0 0 2.67-.39a.19.19 0 1 1 .13.37l-.28.09a9 9 0 0 1-1.9.3c1.9 1 4.6.96 7.8-.24a21 21 0 0 0 5.35-3.13Z\"/><g fill=\"#00acd3\"><use x=\"8.06\" y=\"13.49\" href=\"#gp-icon-docker-SVGXNbf8cBS\"/><use x=\"10.58\" y=\"10.98\" href=\"#gp-icon-docker-SVGXNbf8cBS\"/><use x=\"13.09\" y=\"13.49\" href=\"#gp-icon-docker-SVGXNbf8cBS\"/><use x=\"15.6\" y=\"10.98\" href=\"#gp-icon-docker-SVGXNbf8cBS\"/><use x=\"18.1\" y=\"13.49\" href=\"#gp-icon-docker-SVGXNbf8cBS\"/></g><g fill=\"#26c2ee\"><use x=\"10.58\" y=\"13.49\" href=\"#gp-icon-docker-SVGXNbf8cBS\"/><use x=\"13.09\" y=\"10.98\" href=\"#gp-icon-docker-SVGXNbf8cBS\"/><use x=\"15.6\" y=\"13.49\" href=\"#gp-icon-docker-SVGXNbf8cBS\"/><use x=\"15.6\" y=\"8.47\" href=\"#gp-icon-docker-SVGXNbf8cBS\"/></g><path fill=\"#d5eef2\" d=\"M12.62 19.2a.6.6 0 1 1-.6.6a.6.6 0 0 1 .6-.6\"/><path fill=\"#3a4e55\" d=\"m12.62 19.36l.15.03a.18.18 0 1 0 .24.24a.43.43 0 1 1-.4-.27M2 17.95h27.9c-.59-.15-1.9-.36-1.69-1.16c-1.1 1.28-3.77.9-4.44.27c-.75 1.08-5.11.67-5.42-.18c-.94 1.1-3.85 1.1-4.79 0c-.3.85-4.66 1.26-5.41.18c-.67.63-3.34 1-4.44-.27c.21.8-1.1 1-1.71 1.16\"/><path fill=\"#c0dbe1\" d=\"M14.21 23.52a5.3 5.3 0 0 1-2.75-2.71a9 9 0 0 1-2 .3l-.9.03q-.56 0-1.17-.04a8 8 0 0 0 6.14 2.43h.7\"/><path fill=\"#d5eef2\" d=\"M12 21.77a5 5 0 0 1-.54-.96a9 9 0 0 1-1.99.3a6 6 0 0 0 2.5.7\"/>"],
			"dotenv": ["0 0 32 32","<g fill-rule=\"evenodd\"><path d=\"M3.17 3.17h25.66v25.66H3.17z\"/><path fill=\"#ecd53f\" fill-rule=\"nonzero\" d=\"M30 2v28H2V2zM14.76 20.54H9.98v6.44h4.9v-1.09h-3.6v-1.75h3.23v-1.08h-3.23v-1.43h3.48zm2.5 0h-1.27v6.44h1.21v-4.2l2.6 4.2h1.3v-6.44h-1.2v4.3zm5.97 0h-1.41l2.3 6.44h1.39l2.3-6.44h-1.37l-1.58 4.76zM8.3 24.96H6.34v1.96H8.3z\"/></g>"],
			"editorconfig": ["0 0 32 32","<path fill=\"#e3e3f8\" d=\"M8.7 18.35a1.3 1.3 0 0 0 .54-1.38c-.55.24-.52.78-.53 1.4m6.21 1.48a.87.87 0 0 0 .62-1.13a1.4 1.4 0 0 0-.62 1.14\"/><path fill=\"#fdfdfd\" d=\"M2.71 27.08a1.5 1.5 0 0 0 .53 1.35c1.4.8 6.37.18 8.05-.2a15 15 0 0 0 2.43-1.21a23 23 0 0 0 4.71-2.56c1.08-.79 2.8-3.03 2.99-4.36l-1.48-.33c-.04 1.5-.38 1.84-1.7 2.19a11 11 0 0 1-3.58.14a3.4 3.4 0 0 1-2.31-1.56c-1.07-1.42.23-2.4-1.45-2.5c-1.77 2.17-4.9.6-6.27.39a30 30 0 0 0-1.94 7.6a2.8 2.8 0 0 1 2.14.32c2.7 1.04.34 1.96-.73 1.69c-.73-.17-.96-.65-1.39-.96m3.52-12.54a12 12 0 0 1 2.99 1.12c1.5.75 1.78.65 1.92 1.7c.01.19-.02.3.53.47c.92.29-.53-.23 1.95-.22a17 17 0 0 1 5.94 1.29c.45.29.37.66 1.9.6a19 19 0 0 0-1.2-6.15c-.87-2-2-2.31-4.34-3.06c-1.36-.44-5.36-.92-6.6-.15c-1.16.72-1.38 1.6-2.46 3.1a5 5 0 0 0-.63 1.3\"/><path fill=\"#fdfdfd\" d=\"M15.84 18.25c.87.36-.04 2.67-1.26 2.1c-.39-1.1.54-1.73.8-2.23a9 9 0 0 0-2.46-.15c-.58.22-.7 1.45-.41 2.03c1.4 2.74 7.56 2.16 6.9.03c-.25-.86-.5-1-1.4-1.3a7 7 0 0 0-2.17-.48m-10.97-.3c.7.66 2.28.77 3.3.82c.13-1.35.24-2.37 1.33-2.29a1.6 1.6 0 0 1-.3 2.13a1.4 1.4 0 0 0 1.36-1.76a15 15 0 0 0-4.46-1.9a10 10 0 0 0-1.23 2.99\"/><path fill=\"#020202\" d=\"M3.23 26.58c.57-.05 2.08.39 2.2.87c-.94.11-2.12.03-2.2-.87m-.52.5c.43.3.66.79 1.4.96c1.06.27 3.41-.65.72-1.68a2.8 2.8 0 0 0-2.13-.33a30 30 0 0 1 1.94-7.6c1.37.22 4.49 1.78 6.27-.39c1.68.1.38 1.08 1.44 2.5a3.4 3.4 0 0 0 2.31 1.56a11 11 0 0 0 3.57-.14c1.34-.35 1.68-.7 1.71-2.2l1.48.34c-.19 1.34-1.9 3.57-2.99 4.36a23 23 0 0 1-4.71 2.56a15 15 0 0 1-2.43 1.21c-1.68.38-6.64 1-8.05.2a1.5 1.5 0 0 1-.53-1.35m12.21-7.23a1.4 1.4 0 0 1 .62-1.13a.87.87 0 0 1-.62 1.13m.92-1.6a7 7 0 0 1 2.2.47c.87.3 1.12.44 1.38 1.3c.65 2.14-5.52 2.72-6.91-.02c-.3-.57-.17-1.8.4-2.02a9 9 0 0 1 2.47.14c-.25.5-1.2 1.13-.8 2.23c1.22.56 2.13-1.75 1.26-2.1m-7.13.1c0-.6-.02-1.14.53-1.38a1.3 1.3 0 0 1-.53 1.38m-3.84-.4a10 10 0 0 1 1.22-3a15 15 0 0 1 4.46 1.9A1.4 1.4 0 0 1 9.2 18.6a1.6 1.6 0 0 0 .3-2.13c-1.08-.08-1.2.94-1.32 2.29c-1.02-.05-2.6-.16-3.3-.83ZM4 17.24c-.32-.89-.32-2.28 1.05-2.39l-.7 1.95c-.18.42-.18.32-.35.45m2.23-2.71a5 5 0 0 1 .63-1.3c1.08-1.52 1.3-2.38 2.46-3.1c1.24-.77 5.24-.3 6.6.14c2.33.75 3.48 1.06 4.34 3.07a19 19 0 0 1 1.2 6.16c-1.54.05-1.45-.32-1.9-.61a17 17 0 0 0-5.94-1.3c-2.48 0-1.02.51-1.95.23c-.55-.18-.51-.28-.53-.48c-.14-1.04-.4-.94-1.92-1.69a12 12 0 0 0-2.99-1.12m15.45-.43c-.17-.55.14-.51.67-.9a9 9 0 0 1 .93-.64c1.4-.8 4.02-.92 5.14.01a2.5 2.5 0 0 1 1.08 2.07a5.8 5.8 0 0 1-2.62 3.83a5.2 5.2 0 0 1-4.78 1.2c-.16-.38-.04-2.82-.22-3.72c-.17-.8-.08-.9.38-1.37c1.37-1.41 4.32-2.44 6-1.23c.7.52.5.72.87 1.13c.45-.49-.4-2.13-3.52-2.03c-2.12.07-3.04 1.72-3.93 1.65M8.97 9.14a8 8 0 0 1 2.28-4.6c1.35-1.04 2.77-2.03 4.84-.86c.52.3.49.44.55 1.16a3 3 0 0 1-.2 1.5c-1.38 4.45-2.53 1.9-6.94 2.95a6.4 6.4 0 0 1 2.12-3.4c1.2-1.17 2.06-1.92 3.86-1.68a1.84 1.84 0 0 1-.06 2.32c-.8 1.3-1 1.21-.88 2.1c.63-.16.82-.77 1.1-1.38c1.76-3.66-.78-4.11-2.35-3.44a10.4 10.4 0 0 0-3.52 3.75c-.12.24-.25.56-.37.83Zm6.91.19c.19-1.1 1.27-1.36 1.27-4.73c0-1.45-1.78-2.75-4.11-1.78c-2 .82-2.3 1.45-3.37 3.05c-1 1.52-.97 3.19-1.83 4.6c-.25.4-.48.53-.76.93c-.2.3-.35.68-.55 1.02a13 13 0 0 0-1.16 1.98c-1.05.03-1.93.04-2.04 1.13c-.14 1.48.56 1.85.56 2.4c0 .6-2.45 6.68-1.77 10.3c.19 1 .85 1 1.9 1.13a18 18 0 0 0 8.05-.7l4.1-1.97a19 19 0 0 0 3.56-2.5a12 12 0 0 0 1.31-1.72a3.2 3.2 0 0 0 .8-2.2a9 9 0 0 1 2.99 1c-.06.6-.36.3-.36.85a1.4 1.4 0 0 0 1.05-.9c-.36-.52-.74-.43-1.25-.85a8 8 0 0 1 1.72-.7c1.22-.51 3.3-2.04 3.82-3.44a4.5 4.5 0 0 0-.56-3.74a5.4 5.4 0 0 0-3.65-1.16c-1.58 0-3.2 1.13-4.49 1.62c-.48-.42-.52-.91-.88-1.38a12 12 0 0 0-4.35-2.24\"/><path fill=\"#fdf2f2\" d=\"M21.68 14.1c.9.09 1.8-1.57 3.93-1.64c3.12-.1 3.97 1.53 3.52 2.02c-.37-.4-.17-.6-.88-1.12c-1.68-1.21-4.63-.18-5.99 1.23c-.46.48-.55.57-.38 1.37c.18.9.06 3.33.22 3.72a5.2 5.2 0 0 0 4.78-1.2a5.8 5.8 0 0 0 2.62-3.83a2.5 2.5 0 0 0-1.08-2.07c-1.12-.93-3.74-.8-5.14-.02a9 9 0 0 0-.93.66c-.53.38-.84.34-.67.89M8.97 9.14l.43-.76c.11-.27.24-.58.37-.83a10.4 10.4 0 0 1 3.52-3.74c1.56-.67 4.11-.23 2.36 3.44c-.29.61-.48 1.22-1.1 1.38c-.13-.88.07-.8.87-2.1a1.84 1.84 0 0 0 .06-2.32c-1.8-.24-2.67.5-3.86 1.67A6.4 6.4 0 0 0 9.5 9.29c4.42-1.05 5.57 1.5 6.95-2.95a3 3 0 0 0 .19-1.5c-.05-.71-.03-.86-.54-1.15c-2.08-1.18-3.5-.2-4.84.85a8 8 0 0 0-2.29 4.6\"/><path fill=\"#efefef\" d=\"M4 17.24c.17-.12.17-.02.35-.44l.7-1.95c-1.38.11-1.38 1.5-1.05 2.4\"/><path fill=\"#faf1f1\" d=\"M5.43 27.45c-.12-.48-1.62-.92-2.2-.87c.08.9 1.26.99 2.2.87\"/>"],
			"elixir": ["0 0 32 32","<defs><linearGradient id=\"gp-icon-elixir-SVGSwnCKblo\" x1=\"17.249\" x2=\"14.973\" y1=\"-335.597\" y2=\"-309.994\" gradientTransform=\"matrix(1 0 0 -1 0 -306)\" gradientUnits=\"userSpaceOnUse\"><stop offset=\"0\" stop-color=\"#fff\" stop-opacity=\"0\"/><stop offset=\".01\" stop-color=\"#f7f6f8\" stop-opacity=\".04\"/><stop offset=\".09\" stop-color=\"#aa9cb3\" stop-opacity=\".39\"/><stop offset=\".2\" stop-color=\"#6f567e\" stop-opacity=\".66\"/><stop offset=\".32\" stop-color=\"#452459\" stop-opacity=\".86\"/><stop offset=\".5\" stop-color=\"#2d0843\" stop-opacity=\".97\"/><stop offset=\"1\" stop-color=\"#26003d\"/></linearGradient></defs><path fill=\"#7c648f\" d=\"M17.8 8.591c2.079 4.584 7.64 6.5 7.141 12.474c-.582 7.017-5.551 8.784-8.316 8.909a8.815 8.815 0 0 1-9.4-7.485C5.618 15.046 12.655 3.632 16.709 2A15.1 15.1 0 0 0 17.8 8.591m-.166 18.857a.42.42 0 0 0-.057-.327c-.593-1.1-5.81-1.645-6.907-1.752a8.3 8.3 0 0 0 1.635 1.3a7.8 7.8 0 0 0 2.814 1.041c.803.121 2.348.223 2.516-.263Z\"/><path fill=\"#26003d\" d=\"M18.248 10.618c4.47 4.823 6.445 4.979 6.237 10.478c-.249 6.476-4.543 8.191-7.058 8.42c-4.2.551-7.495-1.528-8.358-5.686c-1.757-6.767 3.909-17.807 7.568-19.47a15.3 15.3 0 0 0 1.621 6.24Z\" opacity=\".25\"/><path fill=\"url(#gp-icon-elixir-SVGSwnCKblo)\" d=\"M17.385 9.921C20.369 14 24.319 13.7 25 19.641c.094 6.923-3.6 9.283-6.237 9.948c-4.5 1.279-8.514-.645-10.094-5c-3.035-7 2.651-18.514 6.31-20.915a15.1 15.1 0 0 0 2.37 6.237Z\" opacity=\".75\"/>"],
			"eps": ["0 0 32 32","<defs><linearGradient id=\"gp-icon-eps-SVGET69QFWR\" x1=\"10\" x2=\"26\" y1=\"30\" y2=\"5\" gradientUnits=\"userSpaceOnUse\"><stop offset=\"0\" stop-color=\"#fff\"/><stop offset=\"1\" stop-color=\"#e6e6e6\"/></linearGradient><linearGradient id=\"gp-icon-eps-SVGZuvYNdpz\" x1=\"25\" x2=\"16\" y1=\"25\" y2=\"16\" gradientUnits=\"userSpaceOnUse\"><stop offset=\"0\" stop-color=\"#b3b3b3\"/><stop offset=\"1\" stop-color=\"#f2f2f2\"/></linearGradient><g id=\"gp-icon-eps-SVGWX2FFbwG\"><path fill=\"#fff\" d=\"M0 0h.75v.75H0z\"/><path fill=\"gray\" d=\"M.9.9H-.15V-.15H.9ZM.15.6H.6V.15H.15Z\"/></g></defs><path fill=\"#949494\" d=\"m24 2.1l5.6 5.77v22.06H8.8V30h20.87V7.95z\"/><path fill=\"url(#gp-icon-eps-SVGET69QFWR)\" d=\"M23.9 7.95V2.1l5.63 5.85zM24 2H8.74v1.4h13.7v6.86H8.74v19.67H29.6V7.87l-5.56-5.8z\"/><path fill=\"#909090\" d=\"M23.9 2.07v5.88h5.63z\"/><path fill=\"#fff\" d=\"M23.97 2v5.87h5.63z\"/><path fill=\"#949494\" d=\"M8.74 3.43H2.38v6.83h6.36z\"/><path fill=\"#909090\" d=\"M22.46 3.43H8.74v6.83h13.72z\"/><path fill=\"#030100\" d=\"M2.33 3.38h20.08v6.83H2.33z\"/><path fill=\"#fe7814\" d=\"M10 7.3H8.78v.84h1.37v1H7.86V4.6h2.22v1h-1.3v.73H10zm1.16-2.63a6 6 0 0 1 1.13-.1a1.4 1.4 0 0 1 1.08.36a1.6 1.6 0 0 1 .39 1.1a1.8 1.8 0 0 1-.33 1.11a1.4 1.4 0 0 1-1.14.47h-.22v1.53h-.91Zm.91 2l.2.01a.56.56 0 0 0 .59-.63a.5.5 0 0 0-.52-.57l-.27.03Zm2.7 1.26a1.7 1.7 0 0 0 .9.28q.46-.01.46-.37c0-.36-.15-.35-.53-.52a1.45 1.45 0 0 1-.96-1.37A1.32 1.32 0 0 1 16 4.53a2 2 0 0 1 .93.24l-.2.96a1.4 1.4 0 0 0-.74-.2q-.43.01-.43.32c0 .23.18.32.6.54a1.4 1.4 0 0 1 .9 1.36a1.36 1.36 0 0 1-1.46 1.46a2 2 0 0 1-1-.28Z\"/><path fill=\"url(#gp-icon-eps-SVGZuvYNdpz)\" d=\"M12.6 17.6s5.4-4.3 9.6-.2s.15 9.77.15 9.77Z\"/><path fill=\"#666\" d=\"m22.4 27.2l-.1-.1c.01-.03 3.86-5.57-.2-9.6s-9.4.1-9.44.16l-.1-.14c.05-.05 5.5-4.29 9.67-.15s.23 9.8.2 9.85\"/><path fill=\"#999\" d=\"m17.86 13.26l.13-.13l8.4 8.37l-.12.13z\"/><use x=\"21.8\" y=\"17.06\" href=\"#gp-icon-eps-SVGWX2FFbwG\"/><use x=\"12.23\" y=\"17.21\" href=\"#gp-icon-eps-SVGWX2FFbwG\"/><use x=\"21.97\" y=\"26.8\" href=\"#gp-icon-eps-SVGWX2FFbwG\"/><path fill=\"#999\" d=\"M17.55 12.82h.75v.75h-.75zm8.4 8.37h.76v.75h-.75z\"/>"],
			"epub": ["0 0 32 32","<path fill=\"#86b918\" d=\"M16 24.8L7.2 16L16 7.2l2.93 2.93L13.07 16L16 18.93l8.8-8.8l-7.67-7.66a1.6 1.6 0 0 0-2.26 0l-12.4 12.4a1.6 1.6 0 0 0 0 2.26l12.4 12.4a1.6 1.6 0 0 0 2.26 0l12.4-12.4a1.6 1.6 0 0 0 0-2.26l-1.8-1.8z\"/>"],
			"erlang": ["0 0 32 32","<path fill=\"#a2003e\" d=\"M6.388 23.867a11 11 0 0 1-3.441-8.234a10.77 10.77 0 0 1 2.864-7.5H2v15.73Zm20.066 0a16.4 16.4 0 0 0 2.537-3.136l-4.218-1.873a8.3 8.3 0 0 1-6.641 4.12c-4.359-.014-6.072-3.329-6.063-7.584H28.36a6.5 6.5 0 0 0 0-.935a9.06 9.06 0 0 0-2.029-6.326H30v15.73h-3.544ZM12.332 11.742a3.723 3.723 0 0 1 3.9-3.23a3.29 3.29 0 0 1 3.532 3.23Z\"/>"],
			"eslint": ["0 0 32 32","<path fill=\"#4b32c3\" d=\"m29.832 16.7l-6.354 10.717A1.26 1.26 0 0 1 22.36 28H9.647a1.26 1.26 0 0 1-1.118-.59l-6.356-10.7a1.26 1.26 0 0 1 0-1.272L8.527 4.676A1.34 1.34 0 0 1 9.647 4h12.709a1.34 1.34 0 0 1 1.118.678l6.354 10.786a1.2 1.2 0 0 1 0 1.238Zm-5.262 4.2v-9.614L16 6.466l-8.56 4.82V20.9L16 25.719Z\"/><path fill=\"#8080f2\" d=\"m21.802 19.188l-5.747 3.235l-5.742-3.235v-6.47l5.742-3.236l5.747 3.236z\"/>"],
			"excel": ["0 0 32 32","<defs><linearGradient id=\"gp-icon-excel-SVGSuUii0pt\" x1=\"4.494\" x2=\"13.832\" y1=\"-2092.086\" y2=\"-2075.914\" gradientTransform=\"translate(0 2100)\" gradientUnits=\"userSpaceOnUse\"><stop offset=\"0\" stop-color=\"#18884f\"/><stop offset=\".5\" stop-color=\"#117e43\"/><stop offset=\"1\" stop-color=\"#0b6631\"/></linearGradient></defs><path fill=\"#185c37\" d=\"M19.581 15.35L8.512 13.4v14.409A1.19 1.19 0 0 0 9.705 29h19.1A1.19 1.19 0 0 0 30 27.809V22.5Z\"/><path fill=\"#21a366\" d=\"M19.581 3H9.705a1.19 1.19 0 0 0-1.193 1.191V9.5L19.581 16l5.861 1.95L30 16V9.5Z\"/><path fill=\"#107c41\" d=\"M8.512 9.5h11.069V16H8.512Z\"/><path d=\"M16.434 8.2H8.512v16.25h7.922a1.2 1.2 0 0 0 1.194-1.191V9.391A1.2 1.2 0 0 0 16.434 8.2\" opacity=\".1\"/><path d=\"M15.783 8.85H8.512V25.1h7.271a1.2 1.2 0 0 0 1.194-1.191V10.041a1.2 1.2 0 0 0-1.194-1.191\" opacity=\".2\"/><path d=\"M15.783 8.85H8.512V23.8h7.271a1.2 1.2 0 0 0 1.194-1.191V10.041a1.2 1.2 0 0 0-1.194-1.191\" opacity=\".2\"/><path d=\"M15.132 8.85h-6.62V23.8h6.62a1.2 1.2 0 0 0 1.194-1.191V10.041a1.2 1.2 0 0 0-1.194-1.191\" opacity=\".2\"/><path fill=\"url(#gp-icon-excel-SVGSuUii0pt)\" d=\"M3.194 8.85h11.938a1.193 1.193 0 0 1 1.194 1.191v11.918a1.193 1.193 0 0 1-1.194 1.191H3.194A1.19 1.19 0 0 1 2 21.959V10.041A1.19 1.19 0 0 1 3.194 8.85\"/><path fill=\"#fff\" d=\"m5.7 19.873l2.511-3.884l-2.3-3.862h1.847L9.013 14.6c.116.234.2.408.238.524h.017q.123-.281.26-.546l1.342-2.447h1.7l-2.359 3.84l2.419 3.905h-1.809l-1.45-2.711A2.4 2.4 0 0 1 9.2 16.8h-.024a1.7 1.7 0 0 1-.168.351l-1.493 2.722Z\"/><path fill=\"#33c481\" d=\"M28.806 3h-9.225v6.5H30V4.191A1.19 1.19 0 0 0 28.806 3\"/><path fill=\"#107c41\" d=\"M19.581 16H30v6.5H19.581Z\"/>"],
			"file": ["0 0 32 32","<path fill=\"#c5c5c5\" d=\"M20.414 2H5v28h22V8.586ZM7 28V4h12v6h6v18Z\"/>"],
			"firebasehosting": ["0 0 32 32","<path fill=\"#ff9100\" d=\"M11.84 29.2c1.17.47 2.44.75 3.78.8c1.81.06 3.52-.31 5.06-1.02c-1.84-.72-3.51-1.78-4.93-3.1a8.5 8.5 0 0 1-3.9 3.32Z\"/><path fill=\"#ffc400\" d=\"M15.74 25.88c-3.25-3-5.22-7.35-5.05-12.12c0-.15.01-.31.02-.46a8.5 8.5 0 0 0-4.39.05c-.87 1.52-1.39 3.26-1.46 5.13c-.17 4.82 2.75 9.03 6.98 10.73a8.37 8.37 0 0 0 3.9-3.32Z\"/><path fill=\"#ff9100\" d=\"M15.74 25.88a8.4 8.4 0 0 0 1.27-4.15c.14-4.02-2.56-7.47-6.3-8.44c0 .15-.02.31-.02.46a15.69 15.69 0 0 0 5.05 12.12Z\"/><path fill=\"#dd2c00\" d=\"M16.59 2c-2.13 1.7-3.81 3.95-4.83 6.54a15.6 15.6 0 0 0-1.05 4.75a8.41 8.41 0 0 1 6.3 8.44a8.27 8.27 0 0 1-1.27 4.15a15.8 15.8 0 0 0 4.93 3.1c3.7-1.71 6.32-5.38 6.47-9.73c.1-2.82-.98-5.33-2.51-7.45c-1.62-2.24-8.04-9.79-8.04-9.79Z\"/><circle cx=\"23\" cy=\"23\" r=\"7\" fill=\"#fff\"/><path fill=\"#5e5e5e\" d=\"M23 19.5c-1.93 0-3.5 1.57-3.5 3.5s1.57 3.5 3.5 3.5s3.5-1.57 3.5-3.5s-1.57-3.5-3.5-3.5m-.35 6.28a2.8 2.8 0 0 1-2.38-3.41l1.68 1.68v.35c0 .39.32.7.7.7zm2.42-.89a.7.7 0 0 0-.67-.49h-.35v-1.05c0-.19-.16-.35-.35-.35h-2.1v-.7h.7c.19 0 .35-.16.35-.35v-.7h.7c.38 0 .7-.32.7-.7v-.14a2.796 2.796 0 0 1 1.02 4.48\"/>"],
			"font": ["0 0 32 32","<path fill=\"#cfcfcf\" d=\"m12.677 17.781l-2.626-6.256l-2.694 6.256Zm6.723 6.511h-7.069v-1.365l.458-.023a1.85 1.85 0 0 0 .972-.2a.31.31 0 0 0 .145-.263a4.2 4.2 0 0 0-.419-1.4l-.812-1.931H7.322L6.4 21.259a3.3 3.3 0 0 0-.349 1.157c0 .036 0 .119.154.241a2.5 2.5 0 0 0 1.191.247l.448.033v1.354H2v-1.31l.4-.07a2.2 2.2 0 0 0 1-.318a6.3 6.3 0 0 0 1.18-2.066l5.575-13.036H11.2l5.512 13.174a5.3 5.3 0 0 0 1.049 1.835a1.96 1.96 0 0 0 1.19.4l.454.027Zm6.441-2.732v-3.985a23 23 0 0 0-2.226.97a3.85 3.85 0 0 0-1.29 1.05a2.03 2.03 0 0 0-.388 1.2a1.95 1.95 0 0 0 .491 1.362a1.49 1.49 0 0 0 1.13.544a4.14 4.14 0 0 0 2.283-1.141m-3.333 2.949a2.83 2.83 0 0 1-2.139-.893a3.2 3.2 0 0 1-.833-2.285a2.96 2.96 0 0 1 .415-1.577a5 5 0 0 1 1.791-1.625a24 24 0 0 1 3.617-1.588v-.074a2.9 2.9 0 0 0-.383-1.833a1.33 1.33 0 0 0-1.075-.412a1.16 1.16 0 0 0-.816.26a.69.69 0 0 0-.277.536l.023.646a1.62 1.62 0 0 1-.4 1.158a1.48 1.48 0 0 1-2.1-.019a1.63 1.63 0 0 1-.391-1.134a2.8 2.8 0 0 1 1.182-2.177a4.8 4.8 0 0 1 3.125-.932a5.4 5.4 0 0 1 2.508.524a2.63 2.63 0 0 1 1.213 1.346a6.4 6.4 0 0 1 .244 2.2v3.55a15 15 0 0 0 .051 1.749a.7.7 0 0 0 .054.2c.085-.078.284-.225.864-.806l.819-.828v1.967l-.1.128c-.958 1.283-1.883 1.907-2.83 1.907a1.6 1.6 0 0 1-1.257-.557a1.8 1.8 0 0 1-.358-.74a9.7 9.7 0 0 1-1.433.977a3.6 3.6 0 0 1-1.514.332\"/>"],
			"fsharp": ["0 0 32 32","<path fill=\"#378bba\" d=\"M2 16L15.288 2.712v6.644L8.644 16l6.644 6.644v6.644Z\"/><path fill=\"#378bba\" d=\"m10.542 16l4.746-4.746v9.492Z\"/><path fill=\"#30b9db\" d=\"M30 16L16.237 2.712v6.644L22.881 16l-6.644 6.644v6.644Z\"/>"],
			"git": ["0 0 32 32","<path fill=\"#dd4c35\" d=\"M29.472 14.753L17.247 2.528a1.8 1.8 0 0 0-2.55 0l-2.539 2.539l3.22 3.22a2.141 2.141 0 0 1 2.712 2.73l3.1 3.1a2.143 2.143 0 1 1-1.285 1.21l-2.895-2.895v7.617a2.141 2.141 0 1 1-1.764-.062V12.3a2.146 2.146 0 0 1-1.165-2.814l-3.17-3.172L2.528 14.7a1.8 1.8 0 0 0 0 2.551l12.225 12.221a1.8 1.8 0 0 0 2.55 0L29.472 17.3a1.8 1.8 0 0 0 0-2.551\"/><path fill=\"#fff\" d=\"m12.158 5.067l3.22 3.22a2.141 2.141 0 0 1 2.712 2.73l3.1 3.1a2.143 2.143 0 1 1-1.285 1.21l-2.895-2.895v7.617a2.141 2.141 0 1 1-1.764-.062V12.3a2.146 2.146 0 0 1-1.165-2.814l-3.17-3.172\"/>"],
			"gnu": ["0 0 32 32","<path fill=\"#fff\" d=\"M7.4 18.62a.54.54 0 0 1-.6.24a1 1 0 0 0-.86.08c-.3.22-.63.05-.57-.34a1.2 1.2 0 0 1 .57-.97c.83-.47.26-.8.71-1.28s.36-.62.34-1.26a4.7 4.7 0 0 1-3.37-1.88a6 6 0 0 1-1.44-3.74a6.3 6.3 0 0 1 .64-3.77a5.3 5.3 0 0 1 2.55-2.47a7 7 0 0 1 3.46-.76a5 5 0 0 1 2.4.44a5 5 0 0 0 1.53.8a1.2 1.2 0 0 0 .77-.23c.05 1.18-1 1.28-1.96 1.31s-1.51-.38-2.4-.24a4.2 4.2 0 0 0-3 1.75a3.8 3.8 0 0 0-.66 2.67a1.9 1.9 0 0 0 1.42 1.78c.5.01.6-.14 1.04-.41s2.64-3.01 3.4-3.63a3.5 3.5 0 0 1 2.3-.8a3 3 0 0 1 1.65.28a12 12 0 0 1 1.56 1.04a9 9 0 0 0 .67-.58a2.9 2.9 0 0 1 2.38-.7a3.6 3.6 0 0 1 1.78.78a14 14 0 0 1 2.01 2.4a3.6 3.6 0 0 0 1.6 1.48c.77.24 1.34-.75 1.43-1.3a6 6 0 0 0 .11-.92a4 4 0 0 0-.14-1.12a4 4 0 0 0-.45-1.01a3.6 3.6 0 0 0-1.3-1.24a4 4 0 0 0-1.36-.4a14 14 0 0 0-1.38.2c-.58.03-1.62.16-2.07-.28a1.2 1.2 0 0 1-.37-.85a1 1 0 0 0 .47.2c.35.02.69-.27.99-.44a7 7 0 0 1 .89-.53a6 6 0 0 1 2.67-.23a6 6 0 0 1 2.18.72a6 6 0 0 1 1.62 1.46A5 5 0 0 1 29.63 7a9 9 0 0 1 .02 3.81a8 8 0 0 1-1.7 2.8a4.4 4.4 0 0 1-2.29 1.1l.08.48c.07.2.2.42.44.35a.24.24 0 0 1 .28.06c.14.1.07.57-.3.77a1.5 1.5 0 0 1-.69.13a7 7 0 0 1-1.08-.05c-.34-.06-.54-.3-.9-.36a4 4 0 0 1-1.44-.75l-.36-.2l.18.54c.08.24.02.34.04.47l.08.35c.1.1.12.2.27.24a2 2 0 0 0 .54-.04c.16-.02.26-.1.38-.08a1 1 0 0 1 .33.2c.1.07.2.1.27.3a3 3 0 0 1 .18.89a2 2 0 0 1-.1.74a1.3 1.3 0 0 1-.38.54a6 6 0 0 1-.95.76l.2.3c.1.1.32.22.42.33a.5.5 0 0 1 .15.33a.7.7 0 0 1-.11.43a2 2 0 0 1-.93.56a3 3 0 0 1 .03 1.05c-.04.16-.12.51-.32.6a4 4 0 0 1-.8.1c-.24.03-.38.06-.56.1a3 3 0 0 0-.33.5a.4.4 0 0 0 0 .33c.05.15.21.37.26.55a1 1 0 0 1 0 .53a1 1 0 0 1-.25.46c-.15.16-.45.27-.6.4s-.3.14-.24.35a1.6 1.6 0 0 0 .77.85a1 1 0 0 0 .64-.05c0 .25-.23.4-.37.58a2 2 0 0 0 1-.6a2.5 2.5 0 0 1-.75.96a3 3 0 0 1-.6.4a3 3 0 0 0 1 0a2 2 0 0 1-.75.24a2 2 0 0 1-.85-.06a6 6 0 0 1-.94-.55a1 1 0 0 0 .22.44a3 3 0 0 0 .64.33a9 9 0 0 1-.96-.1a2 2 0 0 1-.55-.2l-.45-.3a1 1 0 0 0 .22.4a2 2 0 0 0 .48.23a2 2 0 0 1-.5 0a1.4 1.4 0 0 1-.51-.24a4 4 0 0 1-.52-.47a2 2 0 0 1-.4-.53c-.05-.15.04-.26.06-.39a1 1 0 0 0-.32.2a.4.4 0 0 0-.1.37a3 3 0 0 0 .3.6c-.34-.29-.54-.4-.62-.73a1 1 0 0 1 .28-.85c.07-.11.19-.22.26-.33a5 5 0 0 1-.47-.46c-.13-.17-.2-.4-.31-.56a3 3 0 0 0-.49-.4a6 6 0 0 1 .42.9a.6.6 0 0 1-.14.49c-.1.12-.2.14-.34.22s-.32.02-.4.12a.4.4 0 0 0-.02.4l.3.47a1 1 0 0 1-.38-.33c-.08-.1-.2-.22-.23-.37a.5.5 0 0 1 .08-.41c.1-.14.36-.18.5-.29s.17-.17.16-.3s-.13-.24-.25-.31a8 8 0 0 1-1.07-.8a1 1 0 0 1-.28-.45a.5.5 0 0 1 .09-.37c.08-.15.36-.34.4-.51s-.1-.2-.24-.26s-.37.03-.5-.07s.04-.3-.1-.42s-.43-.04-.6-.17a1 1 0 0 1-.27-.46a1 1 0 0 1-.02-.5c.03-.13.15-.15.2-.22s.14-.12.05-.22s-.39 0-.56-.12s-.07-.43-.18-.56s-.33-.1-.44-.13s-.16.1-.23-.13s-.07-.92-.16-1.17s-.27-.02-.36-.28a7 7 0 0 1-.04-1.04l-.18-1.05c-.6.4-2.5.92-2.67 1.21\"/><path fill=\"#030303\" d=\"M16.61 8.34a4 4 0 0 0 .08.93a1 1 0 0 0 .38.65c.45.34.75.29 1.1.48a1 1 0 0 1 .44.42a.4.4 0 0 1-.16.42a.36.36 0 0 0 .36-.48c-.05-.13-.3-.18-.36-.3a.5.5 0 0 1-.04-.4c.06-.23.52-.45.69-.62a.8.8 0 0 0 .2-.9a2.8 2.8 0 0 0-1.43-1.12a3 3 0 0 0-.5-.15a1.7 1.7 0 0 1 .87.79c.14.37.02.5.02.83c0 .15.2.23.3.32s.06.14 0 .26a.3.3 0 0 0-.12-.24c-.13-.1-.27-.07-.34-.26c-.11-.29.1-.55-.14-.88a1 1 0 0 0-.72-.51a1 1 0 0 0-.42.06l-.22-.25a5 5 0 0 0-1.32-1a3 3 0 0 0-1.59-.29a3 3 0 0 0-2.17.77c-.8.7-2.88 3.33-3.37 3.67a1.7 1.7 0 0 1-1.24.44A2.1 2.1 0 0 1 5.27 9a4 4 0 0 1 .71-2.83a4.2 4.2 0 0 1 3.2-1.88a12 12 0 0 1 2.41.23c.77 0 1.52-.13 1.75-.75a1 1 0 0 1-.67.12a7 7 0 0 1-1.62-.8a5 5 0 0 0-2.27-.38a6 6 0 0 0-3.17.67a6 6 0 0 0-2.56 2.44a6 6 0 0 0-.65 3.62A6 6 0 0 0 3.8 13a4.5 4.5 0 0 0 3.27 1.77l.33-1.43l-.6.83l.03-.92l-.52.64l-.24-.89l-.43.71l-.2-.99l-.63.5l.2-.81l-.81.1l.38-.58h-.75l.43-.75l-.65-.1l.51-.68l-.81-.24l.67-.64l-.65-.54l.51-.4l-.48-.65l.51-.6l-.19-.8l.44-.37l.13-.9l.5-.26l.42-.7l.77-.1l.39-.62l.79.04l.74-.4l.76.17l.9-.26l.63.15l.84.13l.82.65l-1.26-.44l-.63.3l-.51-.32l-.36.24l-.63.06l-.58-.04l-.41.52H6.6l-.3.69l-.75.27l-.07.79l-.54.4l.17.75l-.47.76l.36.67l-.35.62l.47.3l-.1.98l.64.17l.15.74l.7-.08l.45.5l.54-.53a6 6 0 0 0 2.17-1.6a10 10 0 0 1 2.56-2.48a3.5 3.5 0 0 1 2.46-.49c.9.16 1.2.7 1.83 1.25a1 1 0 0 1 .2-.25zm4.63 5.87l-.2.14l-.35.09q.27.4.52.82c.24.42.3.6.46.88l-.02-.5l-.17-.54zm-.06-1.54l.17.1a1 1 0 0 1 .24.26a1 1 0 0 1 .05.47c-.06-.02-.13 0-.2-.06s-.07-.16-.15-.2a.4.4 0 0 0-.22-.06a1 1 0 0 1 .04.34a.43.43 0 0 1-.4.4a1 1 0 0 1-.33-.05l.13.26a2 2 0 0 0 .44-.07l.35-.2a2 2 0 0 1 .4-.07l-.3.3l.23.71c.18.12.34.18.57.3a7 7 0 0 0 .77.52a3 3 0 0 0 .76.26c.3.05.54.3.83.34a6 6 0 0 0 1.08.03c.26-.03.6-.16.63-.45a.6.6 0 0 1-.73-.4c-.07-.18-.04-.52-.14-.73s-.27-.3-.47-.54a8 8 0 0 1-.66-1.04c-.18-.36-.22-.75-.37-1.07a5 5 0 0 0-.54-.82a3 3 0 0 0-1.3-1.17a6 6 0 0 0-.95-.25c-.13.06-.3.13-.34.28a.6.6 0 0 0 .14.49a2 2 0 0 1 .56.69a3 3 0 0 1 .03 1.02a1 1 0 0 1-.32.41m-1.44.17a3 3 0 0 1 .84-.24l.45.01a2 2 0 0 0 .3-.45a3 3 0 0 0-.04-.81c-.17-.42-.34-.44-.58-.68a1.4 1.4 0 0 1-.23-.74l-.1-.36a5 5 0 0 0-.98-.04a1 1 0 0 0 .38-.57a1 1 0 0 0-.13-.77a3 3 0 0 0-.57-.6c-.2-.17-.5-.32-.7-.47a6 6 0 0 1 .77-.28a2.5 2.5 0 0 1 1.82.45a5 5 0 0 1 1.04.82c.38.4.85 1.13 1.22 1.55a8 8 0 0 0 .99 1.04a5 5 0 0 0 .9.5l.48.5l.4-.47l.61.07l.13-.7l.57-.15l-.1-.93l.41-.3l-.3-.58l.31-.64l-.4-.73l.16-.7l-.48-.4l-.06-.74l-.66-.25l-.27-.65h-.74l-.36-.5l-.5.04l-.55-.06l-.32-.23l-.45.3l-.56-.3l-1.08.43l.7-.62l.75-.1l.57-.16l.76.26l.67-.17l.65.37l.69-.04l.33.6l.7.09l.35.67l.44.24l.12.86l.38.37l-.16.75l.44.57l-.42.62l.45.38l-.58.5l.6.62l-.72.23l.46.65l-.57.1l.38.72h-.66l.33.53l-.71-.1l.16.8l-.53-.48l-.2.94l-.35-.68l-.2.83l-.47-.6v.87l-.5-.79a4 4 0 0 0 .38 1.37a3.5 3.5 0 0 0 2.22-1.03a7 7 0 0 0 1.61-2.72a9 9 0 0 0 0-3.58A5.5 5.5 0 0 0 28.4 5a8 8 0 0 0-1.6-1.47a6 6 0 0 0-3.18-.69a4 4 0 0 0-1.32.25c-.6.23-1.1.71-1.72.95a.6.6 0 0 1-.52 0a1 1 0 0 0 .7.57a6 6 0 0 0 1.42-.01a9 9 0 0 1 1.44-.2a3 3 0 0 1 1.47.42a4 4 0 0 1 1.38 1.31a4 4 0 0 1 .45 1.07a5 5 0 0 1 .15 1.16a4 4 0 0 1-.1 1.03c-.22.77-.68 1.56-1.63 1.43c-.59-.07-1.47-1.17-1.76-1.56a16 16 0 0 0-1.95-2.38a3 3 0 0 0-1.68-.75a2.6 2.6 0 0 0-2.37.82l.53.17a4 4 0 0 1 1.09.71a1.2 1.2 0 0 1 .5.96c0 .3-.24.54-.47.75c-.14.13-.32.25-.43.35c-.15.14-.33.29-.15.5l.3.21c.16.12.09.57-.13.7a.7.7 0 0 1-.82-.08c.29-.04.47-.08.46-.3c0-.15-.17-.26-.34-.34a5 5 0 0 1-1.11-.44c-.42-.3-.43-.46-.53-.91a3 3 0 0 0-.65.1c-.26.1-.55.3-.79.35a1.7 1.7 0 0 1-1.05 0a4 4 0 0 0-2.08.36a6 6 0 0 0-.96.12a6 6 0 0 0-1.68.98a9 9 0 0 0-1.96 4.02c-.05.56.1.94-.25 1.22s-.35.99-.46 1.18s-.26.1-.52.4s-.4.22-.4.74a2 2 0 0 1 .86-.32c.24 0 .24.32.89-.32c.35-.35 1.02-.36 1.48-.5a4.7 4.7 0 0 0 2.14-1.41a5.5 5.5 0 0 0 1.4-3.35a4 4 0 0 1-.04 1.24a3.5 3.5 0 0 0 .15 2.42l.3.59a5 5 0 0 1-.63-.95l-.25-.67a5 5 0 0 1-1.44 1.64a3 3 0 0 0 .07 1.16c.13.36-.07.79.02 1.04s.32.1.4.35s-.04.74.07.97s.4.1.52.18a1 1 0 0 1 .25.29c.07.1-.03.35.12.41s.38.02.53.1a.4.4 0 0 1 .13.41c-.04.16-.2.24-.26.4a.4.4 0 0 0 .02.42a1 1 0 0 0 .45.32c.2.08.46.03.65.14a2 2 0 0 1 .47.46a.6.6 0 0 1 .13.43a1 1 0 0 1-.16.5c-.09.15-.28.34.02.64s.3.16.46.35c-.02-.32-.16-.6-.06-.85s.4-.3.56-.4a3 3 0 0 0 .38-.4v.48c-.04.27-.12.5.27.54a1 1 0 0 0 .53-.17c-.1.2-.26.32-.3.53a1 1 0 0 0 .16.64a2 2 0 0 0 .57.5a2 2 0 0 0 .42.2q-.02.3-.01.6a1 1 0 0 0 .2.52a2 2 0 0 0 .46.38c-.1-.22-.27-.42-.27-.65a.7.7 0 0 1 .28-.6c.22-.19.75-.37.98-.56a1 1 0 0 0 .42-.5a2 2 0 0 0 .07-.67a2 2 0 0 1 .12.56a2 2 0 0 1-.22.78a1.2 1.2 0 0 0 .6-.6c.06.04.02.14.05.35q.16-.16.34-.3a1 1 0 0 0 .28-.33a1 1 0 0 0 0-.45a3 3 0 0 0-.33-.54c-.1-.18.02-.34 0-.56a2 2 0 0 0-.6-.1c-.21.03-.47.3-.7.3s-.36-.2-.55-.3a3 3 0 0 0-.58-.07a5 5 0 0 1 1.83-.45a12 12 0 0 1 1.7-.14a4 4 0 0 0 .76.03c.17-.05.13-.18.19-.3a1.7 1.7 0 0 0-.01-1.08a8 8 0 0 0-1.55-.09c-.5.04-1.1.3-1.63.3a3 3 0 0 1-1.51-.33a4 4 0 0 1-.98-1.1c-.21-.34-.49-.98-.65-1.27a2 2 0 0 0-.33-.5a2 2 0 0 0-.5-.19c.2.02.4-.04.58.06c.24.14.53.74.69 1.01c.16-.56.12-.8.6-1.1a2 2 0 0 0-.5 1.29c.33.52.78 1.36 1.37 1.6a4 4 0 0 0 .8.17a6 6 0 0 0 2.12-.3a6 6 0 0 1 1.67-.05c.2 0 .71-.11.81-.33a.4.4 0 0 0-.03-.38c-.08-.13-.3-.2-.4-.3l-.28-.36a8 8 0 0 1-1.23.14l.77-.27a5 5 0 0 0 .77-.42a3 3 0 0 0 .5-.4a3 3 0 0 0 .47-.52a1.4 1.4 0 0 0 .14-.69a2 2 0 0 0-.1-.8a.6.6 0 0 0-.42-.29c-.15-.05-.25.07-.4.1s-.3.1-.53 0a2 2 0 0 1-.7-.63c-.23-.32-.4-.85-.63-1.24a21 21 0 0 0-1.37-1.97a4 4 0 0 1-.11-.59a3 3 0 0 1 .07-1.11a1 1 0 0 1 .5-.7a.6.6 0 0 1 .38 0a.25.25 0 0 1 .16.28c-.04.15-.14.16-.21.23a1 1 0 0 0-.21.37a2 2 0 0 1 .4.02a.5.5 0 0 1 .34.33a.6.6 0 0 0-.45-.22l-.31.04l-.12.38c-.05.1-.16.08-.2.2a1 1 0 0 0-.02.44m.55.2c-.2 0-.26 0-.43.1l.27.41a.7.7 0 0 1 .15-.51Zm-7.01-1.84l.04-.2c-.3-.07-.43.12-.6.49c-.07.13 0 .21-.07.3s-.2.07-.3.16s-.22.25-.33.34a4 4 0 0 1-.77.41a3 3 0 0 0 .62-.51c.05-.1.04-.28.13-.37s.13-.15.24-.18s.08-.15.12-.26a1 1 0 0 1 .18-.29a1 1 0 0 1 .33-.33c.16-.06.4 0 .53-.03s.05-.12.13-.17s.25-.02.37-.07a1 1 0 0 0 .43-.44a2 2 0 0 1-.11 1a1.5 1.5 0 0 1-.74.88a2 2 0 0 1-.43.16c.08-.1.18-.14.22-.3a4 4 0 0 0 .02-.6Zm1.88 1.48h.5l.39-.06c-.01-.21 0-.61-.2-.76a2 2 0 0 0-.8.01a8 8 0 0 0-1.01.38a3 3 0 0 1 .91-.5a2 2 0 0 1 .94-.1c.1.03.12.07.18.16a2 2 0 0 1 .27.9l.16.22a1 1 0 0 1 .07.33c-.06-.08-.02-.18-.17-.24a2 2 0 0 0-.6.02a.5.5 0 0 1-.23.92a.53.53 0 0 1-.63-.33a1 1 0 0 1-.02-.4a.8.8 0 0 0-.68.27a1.3 1.3 0 0 0 .51.49a2 2 0 0 0 .5.2a3 3 0 0 0 .67.02a.7.7 0 0 0 .44-.2a1 1 0 0 0 .21-.48a1 1 0 0 1-.08.43a.8.8 0 0 1-.77.4a3 3 0 0 1-1-.2a1.5 1.5 0 0 1-.73-.6a2 2 0 0 1-.02-.56c.33-.22.4-.16.8-.23l.42-.1Zm.92-2.16a2 2 0 0 0 .52.2c.14 0 .18-.1.27-.15a7 7 0 0 0 .52 1.32c.1.17.15.1.22.26s.1.5.18.72l.24.56a8 8 0 0 1-.57-.9c-.12-.23-.04-.25-.13-.48s-.28-.58-.42-.87a1 1 0 0 1-.3 0c-.08-.01-.06-.1-.12-.15s-.18-.03-.28-.1a.6.6 0 0 1-.13-.4Zm-1.94 7.68c.14-.1.5-.02.8 0l-.61.16c-.02.06-.01.13-.06.2s-.13.07-.2.11c0-.2-.07-.35.07-.47m2.54-3.7a3 3 0 0 0 .2-.59c-.02.24.03.52-.1.7s-.32.15-.5.2c.14-.1.3-.15.4-.3Zm-.24 2.78a1 1 0 0 1 .5-.9a2 2 0 0 1 .68-.24a3 3 0 0 1 1.2.15a7 7 0 0 1 .68.45c.23.14.4.23.63.4c.34.23.54.5.79.65a2 2 0 0 0 .43.11a1 1 0 0 1-.4.04a2 2 0 0 1-.51-.3a4 4 0 0 0-.57-.42c-.15-.08-.39-.18-.54-.28s-.44-.33-.59-.4a2 2 0 0 0-.74-.15a1.6 1.6 0 0 0-.95.26a.7.7 0 0 0-.26.66l.23-.3a.7.7 0 0 1 .6-.13a.5.5 0 0 1 .45.4l-.24-.14a.6.6 0 0 0-.5.05c-.2.1-.15.28-.18.45l-.07.23l-.2-.1v.25l.1.3a2 2 0 0 1-.39-.45a1 1 0 0 1-.14-.6Zm1.88.31a1 1 0 0 1 .42.1l.3.23a2 2 0 0 1 .5.86a5 5 0 0 1 .08.74a5 5 0 0 0-.22-.67a1.7 1.7 0 0 0-.78-.8a.4.4 0 0 0-.24-.02q.06.05.07.15a.3.3 0 0 1-.13.26a.5.5 0 0 1-.54-.1a.5.5 0 0 1-.12-.54c.1-.22.44-.22.65-.2Zm-10.3.64a.7.7 0 0 0-.61.4a.54.54 0 0 1-.6.22a1 1 0 0 0-.86.08c-.3.2-.62.05-.57-.34a1.2 1.2 0 0 1 .58-.97c.82-.47.25-.79.7-1.27s.36-.63.34-1.27a4.7 4.7 0 0 1-3.37-1.88a6 6 0 0 1-1.45-3.73a6.3 6.3 0 0 1 .64-3.77a5.3 5.3 0 0 1 2.54-2.5a7 7 0 0 1 3.46-.75a5 5 0 0 1 2.4.44a5 5 0 0 0 1.54.8a1.2 1.2 0 0 0 .77-.22c.05 1.17-1 1.27-1.96 1.3s-1.51-.37-2.4-.22a4.2 4.2 0 0 0-3 1.75a3.8 3.8 0 0 0-.65 2.65a1.9 1.9 0 0 0 1.42 1.78c.5.01.6-.13 1.04-.41s2.63-3.01 3.39-3.63a3.5 3.5 0 0 1 2.3-.8a3 3 0 0 1 1.65.27a12 12 0 0 1 1.57 1.06a9 9 0 0 0 .67-.58a2.9 2.9 0 0 1 2.38-.7a3.6 3.6 0 0 1 1.8.78a14 14 0 0 1 2 2.4a3.6 3.6 0 0 0 1.6 1.48c.76.23 1.33-.75 1.42-1.3a6 6 0 0 0 .1-.92a4 4 0 0 0-.12-1.12a4 4 0 0 0-.45-1a3.6 3.6 0 0 0-1.3-1.24a4 4 0 0 0-1.38-.42a14 14 0 0 0-1.38.2c-.57.04-1.6.17-2.05-.27a1.2 1.2 0 0 1-.38-.85a1 1 0 0 0 .47.18c.36.03.69-.26.99-.43a7 7 0 0 1 .89-.53a6 6 0 0 1 2.67-.23A6 6 0 0 1 27 3.4a6 6 0 0 1 1.62 1.46A5 5 0 0 1 29.65 7a9 9 0 0 1 .01 3.8a8 8 0 0 1-1.7 2.8a4.4 4.4 0 0 1-2.29 1.1q.03.26.1.48c.05.2.18.43.43.35a.24.24 0 0 1 .28.06c.13.12.06.57-.3.77a1.4 1.4 0 0 1-.7.14a7 7 0 0 1-1.1-.05c-.32-.06-.52-.32-.88-.36a4 4 0 0 1-1.44-.76l-.36-.2l.17.55q.04.25.05.47c.01.22.06.24.08.36c.1.07.12.2.27.23a2 2 0 0 0 .54-.04c.16-.02.26-.1.38-.08a1 1 0 0 1 .33.2c.1.07.2.1.28.29a3 3 0 0 1 .17.89a2 2 0 0 1-.1.74a1.3 1.3 0 0 1-.38.54a6 6 0 0 1-.95.76l.2.3c.1.1.33.22.42.33a.5.5 0 0 1 .15.33a.7.7 0 0 1-.11.43a2 2 0 0 1-.93.57a3 3 0 0 1 .03 1.05c-.04.16-.12.51-.32.6a4 4 0 0 1-.8.1l-.56.1a3 3 0 0 0-.33.49a.4.4 0 0 0 0 .34c.06.15.21.37.26.54a1 1 0 0 1 0 .53a1 1 0 0 1-.25.46c-.15.16-.45.27-.6.4s-.28.14-.24.35a1.6 1.6 0 0 0 .77.86a1 1 0 0 0 .64-.05c0 .25-.23.4-.36.58a2 2 0 0 0 1-.6a2.5 2.5 0 0 1-.75.96a3 3 0 0 1-.6.4a3 3 0 0 0 .99 0a2 2 0 0 1-.74.23a2 2 0 0 1-.85-.06a6 6 0 0 1-.94-.54a1 1 0 0 0 .22.44a3 3 0 0 0 .62.32a10 10 0 0 1-.95-.1a2 2 0 0 1-.54-.2l-.45-.29a1 1 0 0 0 .2.4a2 2 0 0 0 .49.22a2 2 0 0 1-.5 0a1.4 1.4 0 0 1-.5-.24a4 4 0 0 1-.52-.47a2 2 0 0 1-.4-.52c-.06-.15.03-.26.05-.4a1 1 0 0 0-.32.22a.4.4 0 0 0-.1.36a3 3 0 0 0 .29.59c-.33-.29-.52-.4-.6-.72a1 1 0 0 1 .26-.85c.08-.11.2-.22.26-.33a5 5 0 0 1-.47-.46c-.13-.17-.17-.4-.31-.56a3 3 0 0 0-.48-.4a6 6 0 0 1 .42.88a.6.6 0 0 1-.14.5c-.1.13-.2.15-.34.23s-.31.02-.4.12a.4.4 0 0 0-.01.4l.3.47a1 1 0 0 1-.38-.33c-.1-.11-.22-.22-.23-.37a.5.5 0 0 1 .07-.41c.1-.14.36-.18.5-.3s.17-.16.16-.3s-.13-.23-.25-.31a8 8 0 0 1-1.07-.82a1 1 0 0 1-.28-.43a.5.5 0 0 1 .1-.37c.07-.15.35-.34.38-.5s-.1-.2-.23-.26s-.37.03-.5-.07s.04-.3-.1-.42s-.43-.04-.6-.17a1 1 0 0 1-.27-.46a1 1 0 0 1-.02-.5c.03-.13.15-.15.2-.22s.14-.12.05-.23s-.39 0-.56-.12s-.06-.43-.17-.56s-.34-.08-.45-.12s-.16.1-.23-.13s-.07-.92-.16-1.19s-.27 0-.36-.27a7 7 0 0 1-.04-1.04l-.18-1.05a4 4 0 0 1-1.64.64a11 11 0 0 0 .33 4.29c.54 1.75 1.63 2.79 3.1 4.28a9 9 0 0 1-3.44-4.16a10 10 0 0 1-.4-4.22\"/>"],
			"go": ["0 0 32 32","<path fill=\"#00acd7\" d=\"M2.02 12.7h1.47q.1.02.05.1l-.3.46a.3.3 0 0 1-.18.1H2.02zm0 1.62h.56a.1.1 0 0 1 .09.1l-.15.42a.2.2 0 0 1-.15.1h-.35zm0 1.6h.17q.1 0 .1.13l-.03.42a.13.13 0 0 1-.12.12h-.12zm14.48-2.88c-1.1.27-1.86.49-2.94.76c-.27.08-.29.1-.51-.18c-.27-.28-.45-.48-.83-.65a3 3 0 0 0-3.16.26a3.8 3.8 0 0 0-1.8 3.32a2.8 2.8 0 0 0 2.37 2.75a3.2 3.2 0 0 0 2.98-1.15q.22-.28.47-.65H9.7c-.36 0-.44-.23-.33-.52c.23-.54.65-1.45.9-1.91a.5.5 0 0 1 .43-.28h6.37c-.03.47-.03.94-.1 1.42a7.4 7.4 0 0 1-1.43 3.43a7.4 7.4 0 0 1-5 2.98a6.3 6.3 0 0 1-4.71-1.17a5.4 5.4 0 0 1-2.22-3.88a7 7 0 0 1 1.48-5.13Q6.98 9.98 10 9.41a6 6 0 0 1 4.65.86a5.4 5.4 0 0 1 2.03 2.47q.15.22-.18.3m5.8 9.68a6.6 6.6 0 0 1-4.27-1.55a5.4 5.4 0 0 1-1.89-3.37a6.7 6.7 0 0 1 1.42-5.29a7.2 7.2 0 0 1 4.9-2.92a6.5 6.5 0 0 1 4.99.9a5.4 5.4 0 0 1 2.47 3.9a6.8 6.8 0 0 1-2.02 5.93a8 8 0 0 1-4.2 2.24c-.47.1-.94.1-1.4.16m4.17-7.09l-.06-.57a2.87 2.87 0 0 0-3.56-2.33a3.8 3.8 0 0 0-3.07 3.05a2.9 2.9 0 0 0 1.61 3.3q1.45.62 2.85-.1q2.08-1.08 2.23-3.35\"/>"],
			"go-package": ["0 0 32 32","<g stroke-width=\".12\"><path fill=\"#f2e6c9\" d=\"M7.4 3.68q2.94-.02 5.87 0L11.9 9.66H2.12zm9.93-.01h5.86l5.29 6h-9.8z\"/><path fill=\"#efc75e\" d=\"M13.28 3.67h4.05l1.37 6h-6.8q.7-3 1.37-6\"/><path fill=\"#e7bf55\" d=\"M2.12 9.66h9.78v6.35l.25.01h6.54V9.67h9.79v18.3H2.12z\"/><path fill=\"#dbb551\" d=\"M11.9 9.67h6.79v6.34l-.2.02h-6.34l-.24-.02z\"/><path fill=\"#f2f2f2\" d=\"M4.05 22.01h8.82v3.4H4.05z\"/><g fill=\"#ce3262\"><path d=\"M7.34 18.78q-.07 0-.03-.06l.24-.32a.2.2 0 0 1 .13-.06h4.22q.07 0 .04.07l-.2.3a.2.2 0 0 1-.11.08zm-1.78 1.09q-.07 0-.04-.06l.24-.32a.2.2 0 0 1 .13-.06h5.4a.06.06 0 0 1 .06.07l-.1.29a.1.1 0 0 1-.1.07zm2.85 1.1q-.08-.02-.03-.09l.16-.3a.2.2 0 0 1 .12-.06h2.37q.07 0 .07.08l-.02.28a.1.1 0 0 1-.09.08zm12.3-2.4l-2 .51c-.17.05-.19.06-.34-.11a2 2 0 0 0-.55-.45a2.1 2.1 0 0 0-2.15.18a2.6 2.6 0 0 0-1.2 2.24a1.9 1.9 0 0 0 1.59 1.86q1.21.14 2.02-.79l.31-.42h-2.27c-.26 0-.32-.16-.24-.36c.16-.37.44-.99.61-1.28a.3.3 0 0 1 .3-.2h4.3q0 .47-.07.96a5 5 0 0 1-.97 2.31a5 5 0 0 1-3.37 2.02a4.2 4.2 0 0 1-3.18-.8a3.8 3.8 0 0 1-1.5-2.61a4.7 4.7 0 0 1 1-3.46a5.2 5.2 0 0 1 3.31-2.05a4 4 0 0 1 3.14.57a4 4 0 0 1 1.37 1.67q.1.15-.11.2\"/><path d=\"M24.62 25.12a4.5 4.5 0 0 1-2.89-1.05a3.8 3.8 0 0 1-1.28-2.29a4.6 4.6 0 0 1 .96-3.58a5 5 0 0 1 3.32-1.97a4.4 4.4 0 0 1 3.36.61a3.7 3.7 0 0 1 1.68 2.63a4.6 4.6 0 0 1-1.36 4.02a5.4 5.4 0 0 1-2.85 1.5q-.47.09-.94.12m2.82-4.79l-.04-.4a1.95 1.95 0 0 0-2.23-1.6l-.18.03a2.6 2.6 0 0 0-2.08 2.06A2 2 0 0 0 24 22.64a2.2 2.2 0 0 0 1.94-.06a2.6 2.6 0 0 0 1.5-2.26\"/></g></g>"],
			"gradle": ["0 0 32 32","<path fill=\"#d2d2d2\" d=\"M21.463 26.37h-1.838a.83.83 0 0 1-.823-.725a2.381 2.381 0 0 0-4.722 0a.83.83 0 0 1-.823.725H11.4a.83.83 0 0 1-.836-.705a2.377 2.377 0 0 0-4.719 0a.84.84 0 0 1-.826.725h-1.9a.83.83 0 0 1-.816-.676a14.3 14.3 0 0 1 .48-7.557A10.66 10.66 0 0 1 6.6 13.079l.389-.277A1.83 1.83 0 0 1 7.9 10.47c6.237-2.972 10.45-.826 13.516.738c2.286 1.169 3.55 1.728 4.7.575A2.048 2.048 0 0 0 23.442 8.7a.836.836 0 0 1-1.087-.075l-.542-.542a.837.837 0 0 1 .006-1.183l.013-.013A4.726 4.726 0 0 1 28.4 7a5.7 5.7 0 0 1 1.58 4.386c-.179 2.531-1.9 5.036-5.12 7.442c-.748.562-2.5 2.339-2.567 6.741a.836.836 0 0 1-.833.826Zm-1.828-.813h1.819c.026-1.6.369-5.489 2.906-7.387c2.968-2.224 4.624-4.572 4.784-6.828a4.83 4.83 0 0 0-1.339-3.733a3.883 3.883 0 0 0-5.388-.1l.526.526a2.89 2.89 0 0 1 3.765 4.365c-1.633 1.633-3.507.683-5.676-.421a18.2 18.2 0 0 0-5.313-1.986a12.35 12.35 0 0 0-7.458 1.258a.98.98 0 0 0-.471 1.3q.018.037.039.075l.066.114L9.6 15.682a.98.98 0 0 0 1.33.388h.005l.043-.023l.055-.026l.689-.385a18 18 0 0 0 2.427-1.809a.417.417 0 0 1 .59.022a.42.42 0 0 1-.042.584a18 18 0 0 1-2.548 1.9l-.787.441l-.058.026a1.836 1.836 0 0 1-2.42-.706l-1.5-2.54l-.326.219a9.8 9.8 0 0 0-3.5 4.676a13.47 13.47 0 0 0-.447 7.09h1.897a3.223 3.223 0 0 1 6.391 0h1.842a3.22 3.22 0 0 1 6.387 0Zm1.423-10.45l-1.306-.653a.826.826 0 1 1 1.306.653\"/>"],
			"graphql": ["0 0 32 32","<g fill=\"#e10098\"><path d=\"M4.728 22.702L16.05 3.09l1.017.586L5.745 23.289z\"/><path d=\"M4.494 21.135h22.647v1.174H4.494z\"/><path d=\"m4.943 21.794l.587-1.017l11.327 6.54l-.587 1.017zm9.84-17.046l.588-1.016l11.327 6.54l-.587 1.017z\"/><path d=\"m4.946 10.27l11.327-6.54l.587 1.016l-11.327 6.54z\"/><path d=\"m14.579 3.678l1.016-.587l11.323 19.612l-1.016.586z\"/><path d=\"M5.393 9.49h1.174v13.081H5.393zm19.684 0h1.174v13.081h-1.174z\"/><path d=\"m15.559 26.95l9.85-5.688l.514.888l-9.852 5.688z\"/><path d=\"M27.807 22.953a2.472 2.472 0 1 1-.905-3.373a2.47 2.47 0 0 1 .905 3.373M8.109 11.58a2.472 2.472 0 1 1-.905-3.373a2.47 2.47 0 0 1 .905 3.373M3.837 22.953a2.472 2.472 0 1 1 3.373.905a2.47 2.47 0 0 1-3.373-.905M23.535 11.58a2.472 2.472 0 1 1 3.373.905a2.47 2.47 0 0 1-3.373-.905m-7.713 18.294a2.472 2.472 0 1 1 2.472-2.472a2.465 2.465 0 0 1-2.472 2.472m0-22.753a2.472 2.472 0 1 1 2.472-2.472a2.465 2.465 0 0 1-2.472 2.472\"/></g>"],
			"groovy": ["0 0 32 32","<path fill=\"#333\" d=\"M7.45 22.86c0-.04.5-.85 1.1-1.8a7 7 0 0 0 .95-1.8a2 2 0 0 0-.6.11c-.76.27-.92.2-1.49-.67c-.62-.94-.64-1.03-.32-1.39c.2-.23.2-.3-.15-.63a1.4 1.4 0 0 1-.37-.51a18 18 0 0 0-3.65-1.5a4 4 0 0 1-.92-.4a21 21 0 0 1 2.38-.02l2.38.05l.23-.37c.98-1.55 2.46-2.94 3.12-2.94a1.3 1.3 0 0 1 .62.29c.33.26.38.42.43 1.54a6 6 0 0 0 .17 1.35c.05.06.23-.01.38-.15a.7.7 0 0 1 .7-.16a.6.6 0 0 0 .66-.17a24 24 0 0 0 1.45-2.34a9 9 0 0 1 .54-.91l.75-1.2c.21-.34.25-.3 1.52 1.84c1.32 2.2 2.03 3.03 2.4 2.74a3 3 0 0 1 1.9-.02c.2.1.3.1.45 0a.7.7 0 0 1 .96.07c.12.2.15.2.32 0a1 1 0 0 1 .7-.23c.38 0 .53.08.66.36l.16.37l2.56-.1a23 23 0 0 1 2.56-.02a24 24 0 0 1-2.32.94a79 79 0 0 0-2.37.9a4 4 0 0 0 .13.92a2.84 2.84 0 0 1-1.56 3.56a1 1 0 0 0-.51.24a11 11 0 0 0 .66 1.09c.36.56.6 1.02.54 1.02c-.1 0-2.76-1.02-6.88-2.66a15 15 0 0 0-1.64-.58c-.17 0-1.65.56-5.98 2.27c-2.52.99-2.61 1.02-2.61.9Zm5.16-2.34l2.95-1.13c.49-.17.65-.13 3.02.8l4.32 1.69q.76.3.68.13c-.77-1.3-.8-1.33-1.33-1.23q-.96.19-1.25-.39c-.14-.25-.1-.37.24-.72c.5-.5.4-1-.22-1.35a2 2 0 0 1-.69-.75l-.24-.51l-.52.35a1.9 1.9 0 0 1-2.06.06l-.47-.3l-.56.39a1.8 1.8 0 0 1-1.84.14q-.26-.12-.26.1c0 .12-.17.29-.37.38a1.4 1.4 0 0 1-1.64-.2l-.37-.37l-.3.4a4 4 0 0 1-.85.7a6 6 0 0 0-1.46 1.83c-.5.8-.9 1.5-.9 1.55a2 2 0 0 0 .85-.27c.46-.2 1.94-.78 3.28-1.3Zm11.34-.56c1.02-.57 1.25-1.63.8-3.6c-.37-1.65-.56-2.18-.78-2.26q-.23-.09-.09.2c.56 1.35.6 2.01.1 2.2c-.34.13-.7-.35-.98-1.32c-.22-.75-.44-1.09-.61-.91c-.05.04.03.28.16.53a7 7 0 0 1 .39 1.67a6 6 0 0 0 .38 1.56c.3.49.8.37 1.12-.27s.34-.21.04.52c-.32.76-1.26.99-2.35.57q-.25-.12-.23.27a1.5 1.5 0 0 1-.3.75l-.3.38l.4.06a4 4 0 0 0 2.25-.35M9.35 18.7c2.11-.61 2.5-1.32 1.79-3.36a6 6 0 0 1-.3-1.14c0-.5-.26-.27-.45.41c-.25.9-1.01 1.68-1.66 1.67c-.56 0-.74-.1-.97-.54c-.4-.79.04-1.99 1.2-3.17c.83-.86 1.29-.94 1.29-.22c0 1.13-.78 2.78-1.18 2.53c-.2-.12-.17-.67.06-1.09c.2-.36.16-.9-.07-.9c-.26 0-.77.95-.84 1.55c-.06.53-.02.66.23.8c.9.48 2.06-.98 2.12-2.63c.03-.87-.14-1.11-.67-.98c-.8.2-2.9 2.9-2.9 3.72a1.2 1.2 0 0 0 .89 1.23a2.3 2.3 0 0 0 2.53-1.25l.27-.44v.6c0 .87-.56 1.33-2.35 1.9c-.45.14-.83.27-.85.3a4 4 0 0 0 .89 1.24a8 8 0 0 0 .97-.24Zm12.76-1.08c.21-.24.25-.49.2-1.4c-.05-.97-.1-1.14-.49-1.54c-.69-.73-1.54-.54-1.04.22c.26.4.59.33.47-.1c-.09-.35.08-.36.38-.02c.56.63.42 1.5-.24 1.5c-.45 0-.6-.18-.89-1.2a2 2 0 0 0-.36-.86a.21.21 0 0 0-.18.36a8 8 0 0 1 .46 1.42c.44 1.73 1.06 2.33 1.69 1.63Zm-8.38.03c.1-.06.13-.35.1-.66c-.07-.5-.1-.53-.37-.39c-.39.2-.8-.19-.94-.89c-.1-.54-.14-.53.64-.2c.1.03.34-.1.55-.3c.38-.39.5-.84.23-.84a.15.15 0 0 0-.15.15c0 .2-.4.18-.5-.04q-.07-.21-.36.15a1 1 0 0 1-.43.33c-.08 0-.19-.15-.24-.33c-.1-.32-.1-.32-.3-.06c-.18.24-.18.31-.01.48a5 5 0 0 1 .52 1.88a.9.9 0 0 0 1.27.72Zm2.69-.77a1.9 1.9 0 0 0 .42-2.11a.95.95 0 0 0-1.23-.63c-.43.11-1.08 1.36-1.08 2.08c0 1.12 1.06 1.49 1.89.66M15.4 16a1 1 0 0 1-.29-.7c0-.37.02-.38.2-.15c.22.3.61.34.76.1a.3.3 0 0 0-.06-.32c-.23-.23-.2-.55.05-.55c.28 0 .67.57.67.98a1.4 1.4 0 0 1-.9.94a1 1 0 0 1-.43-.3m3.94.85a1.76 1.76 0 0 0-.14-2.43a1.2 1.2 0 0 0-1.48-.13a3 3 0 0 0-.5 1.93a1.28 1.28 0 0 0 2.12.62Zm-1.25-1.08a.8.8 0 0 1-.32-.78q-.01-.66.14-.23c.15.38.47.52.75.33c.17-.1.17-.16-.05-.33c-.29-.22-.34-.53-.1-.53a2.4 2.4 0 0 1 1.02 1.1c0 .25-.57.67-.89.67a1 1 0 0 1-.55-.23m8.66-.65l1.55-.6h-1.66c-1.48 0-1.66.03-1.65.26a3 3 0 0 0 .2.92zm-20.22-.1l.16-.48l-1.4-.05a5 5 0 0 0-1.4.05a17 17 0 0 0 2.46.95zm9.53-1.46a2 2 0 0 1 .82.3c.2.17.28.16.57-.08a1 1 0 0 1 .56-.28c.1 0 .2-.04.2-.08a42 42 0 0 0-2.2-3.6a44 44 0 0 0-2.35 3.92q-.03.16.23.1a.5.5 0 0 1 .47.16c.2.2.24.2.65-.15a1 1 0 0 1 1.05-.29\"/><path fill=\"#6398aa\" d=\"m14.5 14.1l-.12-.1a.5.5 0 0 0-.5-.16h-.14q-.1 0-.07-.1a10 10 0 0 1 .55-1.03A45 45 0 0 1 16 9.82c.08.06.45.63.96 1.45a28 28 0 0 1 1.25 2.14q0 .06-.19.08a1.2 1.2 0 0 0-.6.3l-.2.15l-.1.03h-.1l-.1-.1a1 1 0 0 0-.43-.2a3 3 0 0 0-.7-.14a.7.7 0 0 0-.44.07a2 2 0 0 0-.4.3c-.27.2-.36.26-.45.22Zm-8.25 1.37a23 23 0 0 1-2.3-.91q-.04-.02-.02-.03a5 5 0 0 1 1.14-.04l1.62.05l-.32.93q0 .04-.1 0m18.9.2a4 4 0 0 1-.17-.88c0-.08 0-.1.04-.14c.09-.07.25-.1.7-.11h2.55l-1.25.47l-1.84.68ZM8.5 22.07a8 8 0 0 1 .53-.93a8 8 0 0 1 1.83-2.42a4 4 0 0 0 .97-.88l.17-.21l.23.22a1.3 1.3 0 0 0 1.06.5c.52 0 1.1-.3 1.1-.56q0-.1.1-.12l.2.06a2 2 0 0 0 .7.15a2 2 0 0 0 .58-.08a2 2 0 0 0 .7-.38l.37-.22l.3.17l.42.23a2 2 0 0 0 1.55-.04l.47-.28l.3-.2l.15.3l.2.38a2 2 0 0 0 .65.6a1 1 0 0 1 .47.62c.01.22-.08.42-.36.72c-.2.24-.27.33-.27.46a.6.6 0 0 0 .22.42a1.2 1.2 0 0 0 1.1.2l.3-.03c.18 0 .3.1.53.44c.16.24.5.8.5.84s-.02.02-.04.02l-.4-.11c-.21-.07-2.62-1-3.42-1.32a71 71 0 0 0-3.17-1.2a1.5 1.5 0 0 0-.83-.1c-.25.07-3.72 1.41-5.75 2.23a14 14 0 0 1-1.3.5c-.16.04-.15.04-.15 0Z\"/>"],
			"haskell": ["0 0 32 32","<path fill=\"#453a62\" d=\"M2 25.882L8.588 16L2 6.118h4.941L13.529 16l-6.588 9.882z\"/><path fill=\"#5e5086\" d=\"M8.588 25.882L15.177 16L8.588 6.118h4.941l13.177 19.764h-4.941l-4.118-6.176l-4.118 6.176z\"/><path fill=\"#8f4e8b\" d=\"m24.51 20.118l-2.196-3.294L30 16.823v3.295zm-3.294-4.941l-2.196-3.294L30 11.882v3.295z\"/>"],
			"html": ["0 0 32 32","<path fill=\"#e44f26\" d=\"M5.902 27.201L3.655 2h24.69l-2.25 25.197L15.985 30z\"/><path fill=\"#f1662a\" d=\"m16 27.858l8.17-2.265l1.922-21.532H16z\"/><path fill=\"#ebebeb\" d=\"M16 13.407h-4.09l-.282-3.165H16V7.151H8.25l.074.83l.759 8.517H16zm0 8.027l-.014.004l-3.442-.929l-.22-2.465H9.221l.433 4.852l6.332 1.758l.014-.004z\"/><path fill=\"#fff\" d=\"M15.989 13.407v3.091h3.806l-.358 4.009l-3.448.93v3.216l6.337-1.757l.046-.522l.726-8.137l.076-.83zm0-6.256v3.091h7.466l.062-.694l.141-1.567l.074-.83z\"/>"],
			"image": ["0 0 32 32","<path fill=\"#2dcc9f\" d=\"M30 5.851v20.298H2V5.851z\"/><path fill=\"#fff\" d=\"M24.232 8.541a2.2 2.2 0 1 0 1.127.623a2.2 2.2 0 0 0-1.127-.623M18.111 20.1q-2.724-3.788-5.45-7.575L4.579 23.766h10.9q1.316-1.832 2.634-3.663M22.057 16q-2.793 3.882-5.584 7.765h11.169Q24.851 19.882 22.057 16\"/>"],
			"ini": ["0 0 32 32","<path fill=\"#99b8c4\" d=\"m23.265 24.381l.9-.894c4.164.136 4.228-.01 4.411-.438l1.144-2.785l.085-.264l-.093-.231c-.049-.122-.2-.486-2.8-2.965V15.5c3-2.89 2.936-3.038 2.765-3.461l-1.139-2.814c-.171-.422-.236-.587-4.37-.474l-.9-.93a20 20 0 0 0-.141-4.106l-.116-.263l-2.974-1.3c-.438-.2-.592-.272-3.4 2.786l-1.262-.019c-2.891-3.086-3.028-3.03-3.461-2.855L9.149 3.182c-.433.175-.586.237-.418 4.437l-.893.89c-4.162-.136-4.226.012-4.407.438l-1.146 2.786l-.09.267l.094.232c.049.12.194.48 2.8 2.962v1.3c-3 2.89-2.935 3.038-2.763 3.462l1.138 2.817c.174.431.236.584 4.369.476l.9.935a20.2 20.2 0 0 0 .137 4.1l.116.265l2.993 1.308c.435.182.586.247 3.386-2.8l1.262.016c2.895 3.09 3.043 3.03 3.466 2.859l2.759-1.115c.436-.173.588-.234.413-4.436m-11.858-6.524a4.957 4.957 0 1 1 6.488 2.824a5.014 5.014 0 0 1-6.488-2.824\"/>"],
			"jar": ["0 0 32 32","<path fill=\"#5382a1\" d=\"M12.325 23.654s-1.07.622.761.833a16 16 0 0 0 5.8-.246a10 10 0 0 0 1.541.752c-5.481 2.349-12.405-.136-8.1-1.339m-.671-3.066s-1.2.888.633 1.078a22.6 22.6 0 0 0 7.481-.359a3.3 3.3 0 0 0 1.152.7c-6.627 1.938-14.009.153-9.266-1.421m5.644-5.198a2.05 2.05 0 0 1-.355 2.954s3.429-1.77 1.854-3.987c-1.471-2.067-2.6-3.095 3.508-6.636c0 0-9.586 2.394-5.007 7.669\"/><path fill=\"#5382a1\" d=\"M24.552 25.921s.792.652-.872 1.157c-3.164.958-13.168 1.248-15.948.038c-1-.435.874-1.038 1.464-1.164a3.8 3.8 0 0 1 .966-.108c-1.111-.783-7.181 1.537-3.083 2.2c11.176 1.812 20.372-.816 17.473-2.124M12.84 17.412s-5.089 1.209-1.8 1.648a38 38 0 0 0 6.731-.072a53 53 0 0 0 4.221-.555a9 9 0 0 0-1.28.685c-5.168 1.359-15.151.727-12.277-.663a9.6 9.6 0 0 1 4.407-1.042m9.127 5.102c5.253-2.73 2.824-5.353 1.129-5a4 4 0 0 0-.6.161a.96.96 0 0 1 .449-.346c3.354-1.179 5.933 3.478-1.083 5.322a.5.5 0 0 0 .106-.138M18.8 2s2.909 2.91-2.759 7.386c-4.546 3.59-1.037 5.637 0 7.975c-2.653-2.394-4.6-4.5-3.294-6.463C14.664 8.019 19.976 6.623 18.8 2\"/><path fill=\"#5382a1\" d=\"M13.356 29.912c5.042.323 12.786-.179 12.969-2.565c0 0-.353.9-4.167 1.623a41.5 41.5 0 0 1-12.76.2s.645.533 3.959.746\"/>"],
			"java": ["0 0 32 32","<path fill=\"#5382a1\" d=\"M12.56 23.57s-1.06.61.75.82a16 16 0 0 0 5.74-.24a10 10 0 0 0 1.52.74c-5.42 2.33-12.27-.13-8.01-1.32m-.67-3.03s-1.19.87.63 1.06a22 22 0 0 0 7.4-.35a3 3 0 0 0 1.13.69c-6.55 1.92-13.85.15-9.16-1.4\"/><path fill=\"#e76f00\" d=\"M17.48 15.4a2.03 2.03 0 0 1-.35 2.91s3.39-1.75 1.83-3.94c-1.46-2.04-2.57-3.06 3.47-6.56c0 0-9.48 2.37-4.95 7.58\"/><path fill=\"#5382a1\" d=\"M24.64 25.81s.79.65-.86 1.14c-3.13.95-13.02 1.24-15.77.04c-.99-.43.87-1.02 1.45-1.15a4 4 0 0 1 .95-.1c-1.1-.78-7.1 1.51-3.04 2.17c11.05 1.8 20.14-.8 17.27-2.1M13.06 17.4s-5.03 1.2-1.78 1.63a38 38 0 0 0 6.66-.08a52 52 0 0 0 4.17-.55a9 9 0 0 0-1.26.68c-5.11 1.35-14.99.72-12.15-.66a9.5 9.5 0 0 1 4.36-1.03m9.03 5.05c5.2-2.7 2.8-5.3 1.12-4.94a4 4 0 0 0-.6.16a1 1 0 0 1 .45-.35c3.32-1.16 5.87 3.44-1.07 5.27z\"/><path fill=\"#e76f00\" d=\"M18.96 2.16s2.87 2.87-2.73 7.3c-4.5 3.55-1.03 5.57 0 7.89c-2.62-2.37-4.55-4.45-3.26-6.4c1.9-2.84 7.15-4.22 6-8.8\"/><path fill=\"#5382a1\" d=\"M13.57 29.76c4.99.32 12.65-.18 12.83-2.54c0 0-.35.89-4.12 1.6a41 41 0 0 1-12.62.2s.64.53 3.91.74\"/>"],
			"js": ["0 0 32 32","<path fill=\"#f5de19\" d=\"M18.774 19.7a3.73 3.73 0 0 0 3.376 2.078c1.418 0 2.324-.709 2.324-1.688c0-1.173-.931-1.589-2.491-2.272l-.856-.367c-2.469-1.052-4.11-2.37-4.11-5.156c0-2.567 1.956-4.52 5.012-4.52A5.06 5.06 0 0 1 26.9 10.52l-2.665 1.711a2.33 2.33 0 0 0-2.2-1.467a1.49 1.49 0 0 0-1.638 1.467c0 1.027.636 1.442 2.1 2.078l.856.366c2.908 1.247 4.549 2.518 4.549 5.376c0 3.081-2.42 4.769-5.671 4.769a6.58 6.58 0 0 1-6.236-3.5ZM6.686 20c.538.954 1.027 1.76 2.2 1.76c1.124 0 1.834-.44 1.834-2.15V7.975h3.422v11.683c0 3.543-2.078 5.156-5.11 5.156A5.31 5.31 0 0 1 3.9 21.688Z\"/>"],
			"jsconfig": ["0 0 32 32","<path fill=\"#f5de19\" d=\"M18.774 19.7a3.73 3.73 0 0 0 3.376 2.078c1.418 0 2.324-.709 2.324-1.688c0-1.173-.931-1.589-2.491-2.272l-.856-.367c-2.469-1.052-4.11-2.37-4.11-5.156c0-2.567 1.956-4.52 5.012-4.52A5.06 5.06 0 0 1 26.9 10.52l-2.665 1.711a2.33 2.33 0 0 0-2.2-1.467A1.49 1.49 0 0 0 20.4 12.1q-.007.067-.007.135c0 1.027.636 1.442 2.1 2.078l.856.366c2.908 1.247 4.549 2.518 4.549 5.376c0 3.081-2.42 4.769-5.671 4.769A6.58 6.58 0 0 1 16 21.32ZM6.686 20c.538.954 1.027 1.76 2.2 1.76c1.124 0 1.834-.44 1.834-2.15V7.975h3.422v11.683c0 3.543-2.078 5.156-5.11 5.156A5.31 5.31 0 0 1 3.9 21.688Z\"/><path fill=\"#99b8c4\" d=\"m27.2 25.482l.363-.361c1.68.055 1.706 0 1.78-.177l.462-1.124l.034-.107l-.039-.093c-.02-.049-.081-.2-1.13-1.2v-.526c1.211-1.166 1.185-1.226 1.116-1.4l-.46-1.136c-.069-.17-.1-.237-1.763-.191L27.2 18.8a8 8 0 0 0-.057-1.657l-.047-.106l-1.2-.525c-.177-.081-.239-.11-1.372 1.124l-.509-.008c-1.167-1.245-1.222-1.223-1.4-1.152l-1.115.452c-.175.071-.236.1-.169 1.79l-.36.359c-1.68-.055-1.7 0-1.778.177l-.462 1.124l-.036.108l.038.094c.02.048.078.194 1.13 1.2v.52c-1.211 1.166-1.184 1.226-1.115 1.4l.459 1.137c.07.174.1.236 1.763.192l.363.377a8 8 0 0 0 .055 1.654l.047.107l1.208.528c.176.073.236.1 1.366-1.13l.509.006c1.168 1.247 1.228 1.223 1.4 1.154l1.113-.45c.176-.075.237-.097.169-1.793m-4.788-2.632a2 2 0 1 1 2.618 1.14a2.023 2.023 0 0 1-2.618-1.14\"/>"],
			"json": ["0 0 32 32","<path fill=\"#f5de19\" d=\"M4.014 14.976a2.5 2.5 0 0 0 1.567-.518a2.38 2.38 0 0 0 .805-1.358a15.3 15.3 0 0 0 .214-2.944q.012-2.085.075-2.747a5.2 5.2 0 0 1 .418-1.686a3 3 0 0 1 .755-1.018A3.05 3.05 0 0 1 9 4.125A6.8 6.8 0 0 1 10.544 4h.7v1.96h-.387a2.34 2.34 0 0 0-1.723.468a3.4 3.4 0 0 0-.425 2.092a36 36 0 0 1-.137 4.133a4.7 4.7 0 0 1-.768 2.06A4.6 4.6 0 0 1 6.1 16a3.8 3.8 0 0 1 1.992 1.754a8.9 8.9 0 0 1 .618 3.865q0 2.435.05 2.9a1.76 1.76 0 0 0 .504 1.181a2.64 2.64 0 0 0 1.592.337h.387V28h-.7a5.7 5.7 0 0 1-1.773-.2a2.97 2.97 0 0 1-1.324-.93a3.35 3.35 0 0 1-.681-1.63a24 24 0 0 1-.165-3.234a16.5 16.5 0 0 0-.214-3.106a2.4 2.4 0 0 0-.805-1.361a2.5 2.5 0 0 0-1.567-.524Zm23.972 2.035a2.5 2.5 0 0 0-1.567.524a2.4 2.4 0 0 0-.805 1.361a16.5 16.5 0 0 0-.212 3.109a24 24 0 0 1-.169 3.234a3.35 3.35 0 0 1-.681 1.63a2.97 2.97 0 0 1-1.324.93a5.7 5.7 0 0 1-1.773.2h-.7V26.04h.387a2.64 2.64 0 0 0 1.592-.337a1.76 1.76 0 0 0 .506-1.186q.05-.462.05-2.9a8.9 8.9 0 0 1 .618-3.865A3.8 3.8 0 0 1 25.9 16a4.6 4.6 0 0 1-1.7-1.286a4.7 4.7 0 0 1-.768-2.06a36 36 0 0 1-.137-4.133a3.4 3.4 0 0 0-.425-2.092a2.34 2.34 0 0 0-1.723-.468h-.387V4h.7a6.8 6.8 0 0 1 1.54.125a3.05 3.05 0 0 1 1.149.581a3 3 0 0 1 .755 1.018a5.2 5.2 0 0 1 .418 1.686q.062.662.075 2.747a15.3 15.3 0 0 0 .212 2.947a2.38 2.38 0 0 0 .805 1.355a2.5 2.5 0 0 0 1.567.518Z\"/>"],
			"json5": ["0 0 32 32","<path fill=\"#fff\" d=\"m12.82 15.17l.67-5.68H20v2h-4.4l-.27 2.2l.26-.11l.37-.13l.46-.1a3 3 0 0 1 .5-.06a4 4 0 0 1 1.48.26a3 3 0 0 1 1.08.72a3 3 0 0 1 .66 1.17a5 5 0 0 1 .23 1.6a4 4 0 0 1-.24 1.37a3.3 3.3 0 0 1-1.9 2.03a4 4 0 0 1-1.71.32a5 5 0 0 1-1.46-.23a4 4 0 0 1-1.25-.65a3 3 0 0 1-.88-1.05a3 3 0 0 1-.32-1.38h2.58a1.5 1.5 0 0 0 .39.96a1.4 1.4 0 0 0 1.56.2a1 1 0 0 0 .4-.4a2 2 0 0 0 .2-.62a4 4 0 0 0 .07-.74a3 3 0 0 0-.1-.74a2 2 0 0 0-.28-.56a1 1 0 0 0-.5-.35a2 2 0 0 0-.7-.13a2 2 0 0 0-.52.06a2 2 0 0 0-.38.13a1 1 0 0 0-.27.2l-.2.2z\"/><g fill=\"#999\"><path id=\"gp-icon-json5-SVGpZFYGInx\" d=\"M6 23.34a5 5 0 0 1-1.33-.58a3 3 0 0 1-.84-.82a3 3 0 0 1-.46-1a5 5 0 0 1-.13-1.15v-1.55a2 2 0 0 0-.08-.6a1 1 0 0 0-.22-.49a1 1 0 0 0-.4-.3a1 1 0 0 0-.54-.11v-1.73a1.1 1.1 0 0 0 .94-.4a2 2 0 0 0 .3-1.1v-1.55a5 5 0 0 1 .13-1.14a3 3 0 0 1 .46-1.01A3 3 0 0 1 4.67 9a5 5 0 0 1 1.31-.58l.48 1.34a1 1 0 0 0-.49.33a2 2 0 0 0-.3.5a3 3 0 0 0-.16.64a6 6 0 0 0-.05.7v1.6a3 3 0 0 1-.33 1.37a2.4 2.4 0 0 1-1.08.98a2.4 2.4 0 0 1 1.08 1a3 3 0 0 1 .34 1.37v1.55a6 6 0 0 0 .04.74a3 3 0 0 0 .16.64a2 2 0 0 0 .3.5a1 1 0 0 0 .5.32l-.48 1.35\"/><use href=\"#gp-icon-json5-SVGpZFYGInx\" transform=\"matrix(-1 0 0 1 32 0)\"/><path d=\"M24.24 20.3a4 4 0 0 1-.12.92a5 5 0 0 1-.34.9a5 5 0 0 1-.5.8a4 4 0 0 1-.6.66l-1.3-.6q.1-.27.25-.53l.27-.56a4 4 0 0 0 .2-.66a3 3 0 0 0 .09-.8v-1.77h2.06l-.01 1.63\"/><path id=\"gp-icon-json5-SVGPhJ1xdVs\" d=\"M8.21 19.4a1 1 0 0 1 .1-.52a1 1 0 0 1 .3-.4a1.4 1.4 0 0 1 .45-.27a2 2 0 0 1 .6-.1a2 2 0 0 1 .55.1a1 1 0 0 1 .45.27a1 1 0 0 1 .3.4a1.3 1.3 0 0 1-.01 1.02a1 1 0 0 1-.3.42a1 1 0 0 1-.44.26a2 2 0 0 1-.6.1a2 2 0 0 1-.55-.1a1.4 1.4 0 0 1-.45-.26a1.2 1.2 0 0 1-.4-.93\"/><use y=\"-6.09\" href=\"#gp-icon-json5-SVGPhJ1xdVs\"/></g>"],
			"julia": ["0 0 32 32","<circle cx=\"8.309\" cy=\"22.592\" r=\"5.86\" fill=\"#d5635c\"/><path fill=\"#cb3c33\" d=\"M8.309 28.9a6.309 6.309 0 1 1 6.309-6.309A6.316 6.316 0 0 1 8.309 28.9m0-11.719a5.41 5.41 0 1 0 5.41 5.41a5.416 5.416 0 0 0-5.41-5.409Z\"/><circle cx=\"16\" cy=\"9.408\" r=\"5.86\" fill=\"#60ad51\"/><path fill=\"#389826\" d=\"M16 15.717a6.309 6.309 0 1 1 6.309-6.309A6.316 6.316 0 0 1 16 15.717M16 4a5.41 5.41 0 1 0 5.41 5.41A5.416 5.416 0 0 0 16 4\"/><circle cx=\"23.691\" cy=\"22.592\" r=\"5.86\" fill=\"#aa79c1\"/><path fill=\"#9558b2\" d=\"M23.691 28.9A6.309 6.309 0 1 1 30 22.592a6.316 6.316 0 0 1-6.309 6.308m0-11.719a5.41 5.41 0 1 0 5.41 5.41a5.416 5.416 0 0 0-5.41-5.409Z\"/>"],
			"jupyter": ["0 0 32 32","<path fill=\"#767677\" d=\"M26.233 3.588A1.69 1.69 0 1 1 24.473 2a1.67 1.67 0 0 1 1.76 1.585Z\"/><path fill=\"#f37726\" d=\"M16.375 23.111c-4.487 0-8.43-1.61-10.469-3.988a11.162 11.162 0 0 0 20.938 0c-2.034 2.377-5.962 3.988-10.469 3.988m0-15.463c4.487 0 8.43 1.61 10.469 3.988a11.162 11.162 0 0 0-20.938 0c2.039-2.383 5.963-3.988 10.469-3.988\"/><path fill=\"#9e9e9e\" d=\"M10.2 27.739a2.109 2.109 0 1 1-.2-.8a2.1 2.1 0 0 1 .2.8\"/><path fill=\"#616262\" d=\"M6.416 7.106A1.226 1.226 0 1 1 7.608 5.83a1.24 1.24 0 0 1-1.192 1.276\"/>"],
			"kotlin": ["0 0 32 32","<g fill=\"none\"><path fill=\"url(#gp-icon-kotlin-SVG5NiZhbGj)\" d=\"M30 30H2V2h28L15.711 15.794z\"/><defs><radialGradient id=\"gp-icon-kotlin-SVG5NiZhbGj\" cx=\"0\" cy=\"0\" r=\"1\" gradientTransform=\"matrix(-28 0 0 -28 30 2)\" gradientUnits=\"userSpaceOnUse\"><stop offset=\"0\" stop-color=\"#e44857\"/><stop offset=\".504\" stop-color=\"#c711e1\"/><stop offset=\"1\" stop-color=\"#7f52ff\"/></radialGradient></defs></g>"],
			"lerna": ["0 0 32 32","<defs><linearGradient id=\"gp-icon-lerna-SVGtCAHUcvN\" x1=\"-2.61\" x2=\"29.5\" y1=\"34\" y2=\"2\" gradientUnits=\"userSpaceOnUse\"><stop offset=\".01\" stop-color=\"#5e0074\"/><stop offset=\"1\" stop-color=\"#fb0400\"/></linearGradient></defs><path fill=\"url(#gp-icon-lerna-SVGtCAHUcvN)\" fill-rule=\"evenodd\" d=\"M7.2 2c-.1.1.3.4.7.8c.9.9 1 1.1.7 1.4c-.2.2-.2.2 0 .3c.4 0 1 .8.9 1.1c-.1 0-.2.1-.3.1c-.3.1-.4.2-.2.3c.6.2 1.2 1 .9 1.2c-.1.2-.4.1-1.1-.2c-1.5-.7-2.4-.8-2.8-.5q-.45.15.3.3c1.2.3 1.1.7-.2.8c-1 .1-1.6.3-1.7.4c-.2.2-.1.3.4.3c.5-.1.6 0 .6 0c.2.3 0 .5-1.3.9c-1 .4-1.3.5-1.8 1c-.4.3-.4.3.5.1c1-.4 2.3-.4 2 0c-.1.2 0 .2.3.1c.9-.3 2.7-.2 2.9.2s.1.8-.2 1.2c-.4.6-.4.9 0 .7c.9-.5 1.8 0 2.4 1.1c.4.7.3 1-.1 1.6c-.4.5-.4.8 0 .5c.3-.2.7-.2 1.1 0c.3.2 1.1.8 1.1.9c-.1.2-.6.6-.8.7c-.1 0-.3.1-.4.3c-.1.1-.3.2-.3.2c-.1 0-.2 0-.2.1c-.1.1-.2.2-.3.2c0 0-.1 0-.2.1c-.2.1-.3.2-.3.2c-.1 0-.2 0-.3.1s-.2.1-.3.1c0 0-.1 0-.2.1s-.2.1-.3.1c0 0-.1.1-.2.1c-.8.4-.9.4-2.8-.7c-.7-.4-.8-.5-.6-.7v-.4c-.1-.3-.2-.4-1-1.1c-.6-.5-.7-.8-.8-2.3q0-1.95-.3 0c-.3 1.6-.2 2.9.3 4.4l.1.2v-.2c.2-.7.3-.7.7-.1c.4.5.7.7 1.3 1.2c.2.1.4.3.4.4s-.4.4-.7.5s-1.1 1-1.4 1.7c-1.6 3.2.2 6.1 3.3 5.4l.4-.2l.5.5c.3.4.4.4.6.4c.1 0 .2.1.3.2c.1.2.2.1.2-.1c0-.4.4-.6.6-.3l.1.1l.1-.1c0-.2 0-.3-.1-.7s-.1-.4.1-.5c.3-.3-.3-.8-.8-.6c-.3.1-.4-.1-.1-.6c.2-.4.4-1.1.4-1.4s.2-.3 1-.4c.8 0 .8 0 .8.3l.1.2l.1-.1c.1-.1.2-.3.3-.4c.2-.5.2-.5.6-.4c.6.2 1 .6.7.8c-.2.1-.1.7.1.7s.5.3.5.4s.1.2.2.2c.2 0 .3.3.2.9c-.1.4 0 .6.2.8c.1.2.2.2.2.1c.1-.5.7-.6 1.2-.2c.9.7 1.5 1.1 1.7 1c.1 0 .2 0 .3.1c.1.3.2.1.2-.5c0-.7 0-.8.3-.6c.1.1.2.1.2-.1s-.2-.5-.3-.7c-.1-.1-.2-.2-.2-.3c0-.3-.5-.6-.8-.5c-.1 0-.2.1-.3.2c-.8.7-2-.9-1.9-2.4c0-.6.1-.8.4-.6s.1-.5-.3-.9c-.1-.2-.3-.4-.3-.5c-.1 0-.2-.1-.3-.2c-.7-.1-.2-.6.8-.7s1.3.3 1.5 1.9c.2 1.1.3 1.2.4.3c.1-.5.3-.9.5-1c.1-.1.3.1.6.4c.6.6 1 .8 1.4 1c.5.1.6.1.5.7c-.1.5-.1.5.1.6c.1.2.1.2.1.7c0 .4 0 .4.1.5c.2.1.2.1.3.5c0 .3.1.5.1.6s0 .1-.1.3c-.4.3-.4.8-.2 1.2c.2.2.2.2.2.1c0-.5.7-.3 1.1.3c.5.8 1.1 1.4 1.3 1.4c.2-.1.4.1.3.3c0 .1 0 .1.1 0s.3-.5.3-.7c0-.3.5-.6.7-.4c.1.2.3-.1.3-.4s.1-.5.3-.3c.1 0 .3.1.4.1s.2 0 .3.1c.2.3.3 0 .2-.5c0-.5.3-.9.5-.5l.1.1l.1-.2c.1-.4 0-.8-.6-1.3l-.2-.2l-.3.1c-.6.4-1.2-.2-1.6-1.6c-.9-2.6-.9-2.8-.5-3.9c.3-.6.3-.7.3-1.2v-.6l.3-.4c.4-.5.7-.9 1-1.4c.1-.3.3-.4.3-.2c0 0 .1.5.3.9c.3 1 .3 1.1 0 1.1c-.1 0-.2 0-.2.1c-.1 0 .3.1.6.1c.5-.1.7.1.4.5c-.4.4-.2.5.2.1c.2-.1.3-.2.4-.2l.2-.2c0-.1.1-.2.2-.2s1 .6 1.3.9s.5.1.2-.2c-.2-.2-.2-.4 0-.4c.1-.1.1-.1.1-.2c0-.2.5-.7.7-.7h.2c0-.1.1-.9.2-1c0-.2-.6.5-.7.7c-.2.3-.4.3-.6.2c-.2-.2-.2-.2 0-.5s0-1.1-.3-1c-.1 0-.1 0-.1-.1c.1-.1.3-.3.3-.2s.3 0 .3-.1c0-.2-.3-.2-.7.1c-.1.2-.3.3-.4.3l-.4.2c-.4.2-.5.2-.7.1c-.1-.1-.2-.1-.1.1s.1.4-.1.4c-.1.1-.4-.2-.5-.6c0-.2-.1-.5-.1-.7c-.1-.1-.1-.4-.2-.5c0-.2 0-.4-.1-.5c0-.2-.1-.4-.2-.6c0 0-.1-.1-.1-.2c-.1-.2-.5-.6-.7-.7c-.1 0-.3-.1-.4-.1c-.1-.1-.4-.2-.8-.3c-.8-.4-.9-.5-.3-.6c.3-.1.5 0 1.2.5s1 .6 1.6.7c.4.1.5.1.6.3c.2.2.4.5.6.6c.1 0 .2.1.2.1s.1.2.3.3c.3.4.4.3.4-.3c-.1-.3.1-.5.2-.3c.1.1.4.1.5 0h.2c.1.1.1.1.1 0c.1 0 .2-.1.4-.3c.4-.3.4-.3 0-.4l-.4-.2c-.1 0-.1.1-.1.2c0 .2-.1.3-.4.3c-.2 0-.5-.3-.4-.5c0-.1.2-.2.2 0c.1.1.4-.3.3-.5c0-.1.1-.1.1-.1l.1-.1c0-.1.1-.2.2-.2c.2-.1.2-.2.2-.2c-.1-.2-.8-.3-1-.2s-.5.1-.6-.1c-.2-.2-.6-.3-.9-.2c-.1.1-.3.1-.5.2c-.2 0-.2 0-.3.2c0 .2-.1.2-.5.1c-.6-.1-.9-.4-1-.8c0-.2-.1-.3-.2-.3c-.2-.1-.4-.6-.2-.5c.2 0 .8.6.8.8c0 .3.1.3.7 0c.4-.2.4-.2 0-.4s-.5-.3-.3-.4c.1 0 .3-.1.5-.1c.5-.3 1.3-.3 1.7 0l.3.1v-.2c0-.2-.2-.7-.3-.7c-.2 0-.2-.3 0-.3c.3-.1.8-.7.9-1v-.5c.2-.5.2-.5-.3 0c-.4.4-.4.4-.3.6c.2.3-.2.6-.7.5l-.3-.1v.2c0 .1 0 .1-.1.1c-.2 0-.2-1 0-1.1c.2 0 .2 0 .1.4c-.1.1-.1.3-.1.3c.1 0 .1 0 .1-.1s.2-.1.4 0c.1.1.1.1.1-.1s-.2-.7-.3-.8q-.3-.15 0-.6c.1-.2.1-.2 0-.2s-.5.5-.7 1c-.4.8-.7 1-1.1.8c-.2-.2-.2 0 0 .2c.2.3.1.5-.3.5c-.1 0-.1 0-.1.2l.1.2h-.4c-.3 0-.3 0-.3-.2s.1-.2.1-.2c.2 0 .3-.3.2-.8c-.1-.6.1-1 .3-1c.1 0 .1-.1 0-.1c-.1-.1-.9.3-1.2.6l-.2.2c-.1 0-.2 0-.2.1c-.3.2-.4.2-.5-.1c-.1-.2-.1-.2-.2-.1c0 .2-.2.2-.3 0c-.2-.4-.3.1-.1 1l.1.3l-.3.3c-.3.3-.6.3-.6.1c0-.1 0-.1.1-.1c.2.1.2-.1.2-.8c-.1-.6-.1-.7 0-.7s.1-.1.1-.1c0-.2-.5-.2-.8 0c-.4.2-.5.2-.5.1s.2-.2.5-.4c.3-.1.7-.3.8-.4c.4-.3.5-.3 1.1 0c.5.3.6.3.6.1c0-.1-.1-.3-.2-.5L23 7l.3-.2c.2-.2.3-.2.3-.1c.1.2.3-.3.3-.7c0-.1 0-.3.1-.4q.15-.3 0-.3c-.1 0-.8.8-.8 1c0 .1-.4.2-.6.1s-.2-.3-.1-.3s.1 0 .1-.1l.1-.1c.3 0 .4-.5.2-1.1c-.1-.3-.1-.3 0-.5c.2-.2.2-.2 0-.2c-.1 0-.4.3-.8.8c-.2.2-.3.3-.4.3s-.2 0-.3.4c-.1.5-.2.5-.5.5c-.2 0-.2 0-.2.1c.1.2.1.3 0 .4q-.3.15 0 .3c.3.1.2.2-.2.4s-.7.5-1.1 1c-.2.4-.4.5-.5.3c-.1-.1-.1 0-.1.1c0 .2-.2.3-.4.1c-.3-.2-.6-.9-.4-.9c.1 0 .4.1.5.3q.15.3.3 0c.1-.3.1-.9 0-1c-.2-.1-.1-.3 0-.3h.3c.1-.1.2-.1.2 0h.1l.2-.2c.2-.1.5-.3.5-.4s-.8-.2-1-.2c-.1.1-.1.1-.1.2c0 .2-.2.3-.3.1c-.1-.1-.1-.4 0-.5c.2 0 .2-.3.2-.7c0-.2.1-.3.2-.4c.3-.4-.1-.5-.5-.1c-.1 0-.2.1-.2.1c-.1 0-.2.1-.3.2c-.2.2-.3.3-.4.2h-.2c-.1.2-.7.4-.7.3l-.1-.1s-.1.1-.1.2c0 0 0 .1-.1.2c-.1.2-.2.3 0 .3s0 .2-.5.5s-.6.4-.4.4c0 0 .1 0 .2.1c.1 0 .3.1.5.1h.3v.4c0 .6 0 .6.1.6s.2.2.1.4c0 .1 0 .2.2.1c.1 0 .1 0 .2.1c.1.3.4.6.7.8c.2.1.3.2.2.3c-.1 0-.3.5-.5.9c-.3.8-.1 2.1.5 2.6c.3.2.7.5.8.5l.1.1c0 .1.1.1.2.1h.4c.1.1.5.2.8.2c.7.2 1.1.5.8.8c-.1.1-.1.1 0 .1c.2.1.2.4.1.5c-.1 0-.1.1-.1.2c0 .3-.2.4-.3.2c0-.2-.2-.1-.3.1s-.3.1-.3-.1c-.1-.1-.1-.1-.2 0c-.3.3-1.5-.4-2-1.2c-.7-.9-1.1-2-1-2.8c0-.6-.1-.9-.3-.3c0 .3-.1.2-.6-.2s-.6-.5-.4-.5c.4 0 .2-1.1-.5-2.2C13.9 6.9 7.6 2 7.2 2m1.7 1.5c-.1 0-.1.1 0 .2v.4c0 .2.1.3.5.5l.3.1l.1-.1c.2-.3.2-.3-.3-.8c-.4-.4-.5-.5-.6-.3M22.5 5c0 .1-.1.1 0 .2v.2c0 .1 0 .1.1.1s.1-.1.1-.2c0 0 0-.1.1-.1v-.1c0-.1 0-.1-.3-.1M7.3 6.9c0 .1-.1.3-.1.5c0 .4 0 .4.4.5s1.4.4 2.2.8c.8.3 1 .3 1 .1c0-.1-.6-.5-.7-.5c0 0-.2-.1-.4-.3l-.4-.2s-.4-.2-.8-.5c-.7-.4-1.1-.5-1.2-.4m2.9.1q-.15.15 0 .3c.3.2.5-.1.3-.3c-.1-.1-.2-.2-.3 0M5.7 8.1c-.1.1-.1.1 0 .3c0 .1 0 .2-.1.4c-.3.3-.2.3 1 .4c1.5 0 2.1.1 3.7.9c.7.3.8.4.9.3c.3-.3-1.2-1.2-3.1-1.8c-.6-.2-1.1-.4-1.2-.4c-.1-.2-1.1-.2-1.2-.1m18.2.6c-.1 0-.1 0-.1.3s.1.3.3.1c.3-.3.2-.5-.2-.4m-4.2.3c-.2.1-.2.1-.2.3q0 .3.3 0c0-.1.1-.2.2-.2s.1 0 .1-.1s0-.1-.4 0m.5.5c-.1.2-.3.4-.3.4h-.1c-.2 0-.3.2-.2.3q.15 0 0 0v.2h.4c0 .2.2.1.2-.2c0-.1.1-.2.1-.2c.1.3.3-.1.3-.6c.1-.2-.1-.2-.4.1m-14.9.1c-.2.3.1.5.5.4c.4 0 .5-.2.4-.3c-.1-.2-.8-.2-.9-.1m17.8.1c0 .1.1.2.3.2c.1 0 .2 0 .2-.1c0-.2-.4-.3-.5-.1m-2.2.8c0 .1 0 .1.1.1s.1.1.1.1c0 .1.1.1.1.1c.1 0 .1 0 .1-.1v-.1c-.1 0-.1 0-.1-.1c-.1-.2-.3-.2-.3 0m3.7 0c0 .1.1.3.3.3s.2-.2.1-.3c-.1 0-.1 0-.1-.1s-.1-.1-.2-.1s-.1 0-.1.2m-1.6-.1c-.1 0-.2.1-.2.2c0 .2.5.2.5-.1c0-.1 0-.1-.3-.1m-4.6 1c-.2.5.1.9.7 1.3c.7.3.8.2.4-.3c-.1-.1-.2-.3-.2-.4s-.1-.2-.1-.2s-.1 0-.1-.1c0-.2-.1-.2-.3-.1c-.1.1-.1.1-.1-.2s-.2-.3-.3 0m3.9-.1c0 .2.1.2.4.1s.2-.2-.1-.2s-.3 0-.3.1m-6.7.3c0 .1.1.2.1.3c.1 0 .1.1.1.1c0 .1.1.2.3.2c.4 0 .3-.2-.3-.7l-.2-.1zm6.1.1c-.1.1-.2.2-.1.2c0 0 .1.2.2.3c0 .2.1.3.1.3c.1 0 .1 0 .1.1c0 0 0 .1.1.1l.1-.1c0-.1 0-.1-.1-.1c0 0-.2-.5-.2-.7s0-.2-.2-.1m5.5 1c0 .1 0 .1-.2.2c-.2 0-.2.2.1.2c.1 0 .2 0 .3-.2s.1-.3-.1-.3c-.1 0-.1 0-.1.1m-8.6 0c-.1 0 0 .2 0 .2c.1 0 .2.1.2.1c0 .1.1.1.2.1s.1.1.1.1h.2c.1 0 .1 0 .1-.1s0-.1-.1-.2h-.2c0-.1 0-.1-.1-.1c-.2.1-.2 0-.2-.1s-.1-.1-.2 0m-4 .2c-.2.2 0 .5.2.4c0 0 .1 0 .1.1c0 .2.4.3.6.1c0-.1-.3-.5-.4-.4c-.1 0-.2-.1-.2-.1c-.1-.2-.2-.2-.3-.1m2.2 0c-.1.1-.1.1 0 .3c.1.1.1.2.1.2c0 .1.1.1.1.1c.1 0 .1-.1.1-.5c-.1-.2-.2-.2-.3-.1m3.7.4c0 .1.3.2.5.2c0 0 .1-.1.1-.2c-.1-.1-.6-.2-.6 0m.7 0c-.1.1-.1.3 0 .3c.2 0 .3-.1.3-.2s-.2-.2-.3-.1m-5.6.3c0 .2 0 .3.1.3c.1-.1.1-.1.1 0h.1c.1 0 .1.1.1.1c0 .2.2.1.3 0c.2-.3.2-.3-.1-.3c-.1 0-.2 0-.2-.1c0 0-.1-.1-.2-.1l-.2-.1zm8.1-.1c-.1.1-.1.2 0 .2s.2 0 .2.1s.1.2.2.2c0 0 .1 0 0 .1c0 .1.1.1.2.2c.2 0 .2 0 .1.3c0 .2 0 .2.1.2c.3 0 .3-.5.1-.8l-.2-.2h-.1c-.1 0-.1 0-.1-.1s-.4-.3-.5-.2m-1.8.2c0 .4.7.5.8.1c0-.2-.3-.4-.4-.2q0 .15 0 0c-.1-.2-.4-.1-.4.1m-4.9 0c0 .1.4.9.5 1.1l.2.2s0 .1.1.1l.1-.1c0-.1-.1-.1-.1-.1v-.1s-.2-.2-.3-.5c-.1-.2-.3-.5-.3-.6s-.2-.2-.2 0m5.7.3c-.2.3-.1.4.1.4c.2-.1.3-.1.2 0c-.3.3-.1.5.3.3c.2-.1.2-.3-.1-.6s-.3-.3-.5-.1m-6.1.7c-.1.1 0 .4 0 .4c.1 0 .2 0 .2.2c0 .1 0 .1.1.1s.2.1.2.2s0 .2.1.2l.2.2c0 .2.1.3.3.2c.1 0 .1 0 .1.1s.1.1.1.1c.1 0 .2.1.2.1c0 .1.2.2.3.1q0-.15 0 0c.1.1.1.1.4.1s.6.3.5.5c0 .1.2.3.3.2s.3 0 .5 0c.2.1.4 0 .3-.2c0-.1-.1-.2-.6-.4c-.3-.1-.6-.3-.6-.3c-.1-.1-.3-.2-.5-.3c-.6-.2-.9-.4-1.4-1c-.5-.5-.6-.6-.7-.5m6.7.1c-.2.2-.1.4.2.4c.1 0 .1 0 0 .1s-.1.1 0 .3l.1.2h-.1c-.1 0-.2 0-.2.1c0 .2.1.4.2.4h.1c-.1.1-.2.1-.2.1c-.1 0-.1.1-.1.3c0 .4.3.3.5-.1c.1-.2.2-.9.1-.9c-.1-.1-.1-.2-.1-.3c.1-.5-.3-.8-.5-.6m1.4 0c0 .1.1.5.1.5c.1 0 .2-.2.2-.4s-.2-.3-.3-.1m.6.3c0 .1 0 .3.1.5c0 .3.4.5.4.2c0-.1-.1-.1-.1-.1c-.1 0-.1 0-.1-.1c.1 0 .1-.3 0-.3s-.1-.1-.1-.1c.1-.1 0-.3-.1-.3s-.2 0-.1.2m-11.5.3h-.2s-.1 0-.1.1c-.1 0-.4.1-.6.3c-.8.4-.8.4-.4.9c.4.4.4.4.6.2c.1-.1.6-.5 1-.7s.2-.1-.2.2c-.2.1-.5.3-.7.5l-.3.3l.1.3c.2.4.3.6.4.6c0 0 1.5-1.4 1.5-1.5c0 0 0-.1.1-.2c0-.1 0-.1-.1-.2s-.1-.1 0-.2c.3-.2 0-.7-.3-.6q-.15.15-.3 0c-.2-.1-.4-.1-.5 0m11 .1c-.2 0-.2.1-.1.5c0 .4.4.1.4-.4c0-.2-.1-.2-.3-.1m-9 1c-.1.1-.3.4-.1.4c.1 0 .6-.4.6-.5s-.3-.1-.5.1m8.8-.1c-.1.1-.3.4-.2.5c.2.1.3 0 .4-.1c.1-.4.1-.5-.2-.4m-8.5.6v.2c.1.2-.2.3-.3.1c-.2-.2-.2-.2-1.3.7c-.9.8-.9.8 0 1.1q.75.15 1.2.6c.1.2.3.2.4.1c-.1.2.2 1 .5 1c.2 0 .3-.2.1-.4c-.1-.1-.1-.1 0-.1c.3 0 .4-.4.3-.6c-.1-.1-.1-.1-.1-.2c.1 0 .1-.1.1-.1c0-.1.1-.2.1-.2c.2 0 .3-.3.2-.5v-.5c0-.3 0-.4-.1-.5c-.1 0-.1-.1-.1-.2c.1-.4-.4-.5-.5-.2c-.1.1-.1.1-.2.1c0 0 0-.1.1-.1c.1-.3-.2-.5-.4-.3m5.1.2c-.2.2.1.5.3.3c.1-.1.1-.2 0-.2c-.1-.2-.2-.2-.3-.1m1.9.1c-.2.2.1.4.3.2c0 0 .1-.1 0-.2q-.15-.15-.3 0m-1.7.5c0 .1-.1.1-.1.1c-.2 0-.3.2-.2.4c.1 0 .1.1 0 .2q-.15.3.3.3c.3 0 .3 0 .3.2c-.1.5.5.2.6-.3c.1-.3-.1-.5-.3-.4c-.1.1-.2 0-.1-.2c.1-.3-.3-.5-.5-.3M4.7 18c-.2.2.1.4.3.2c.1-.1.1-.1 0-.2s-.2-.2-.3 0m13.5.4s-.1.1-.1.2c0 0 0 .2-.1.2c0 .1-.1.2 0 .3l-.1.1c-.2.1-.8 1.5-.7 1.7c.1.1.2.1.6-.2c.2-.2.5-.4.8-.5c.4-.3.5-.4.4-.6c-.1 0-.1-.2-.2-.4c0-.2 0-.4-.1-.4c-.1-.1-.1-.1-.1-.2c.2-.2-.2-.4-.4-.2m1.2.3c-.1.1 0 .6.1.6c.3.2.6-.4.4-.6c-.1-.1-.4-.1-.5 0m3.3.5c-.1 0-.2.1-.2.2c-.1.1-.1.1-.2 0q-.15-.3-.3 0c-.1 0-.2.1-.3.2c-.2.1-.3.2-.3.2c0 .1 0 .2-.1.2c-.1.2-.1.3 0 .4c.2.2.4.1.8-.3c.2-.2.3-.3.4-.2c.1 0 .2-.1.3-.2c.3-.2.4-.2.2 0s.1.5.3.3s.2-.3 0-.4v-.2c.2-.3-.2-.4-.6-.2m-.2.8l-.2.2c0 .1 0 .1-.1.1c-.2-.1-.7.6-.5.8c.2.1.7-.2.7-.5c0-.1 0-.1.1-.1c.2 0 .6-.3.5-.5c-.1-.1-.3-.1-.5 0m-10.1.1c-.1.2-.1.3.3.5c.5.1.6-.2.2-.5c-.3-.2-.4-.2-.5 0m-.5.6c-.3.3-.1.5.4.5c.8 0 1-.4.3-.6c-.2 0-.3 0-.4-.1c-.1 0-.2 0-.3.2m-.5.6c-.4.4.5.8 1 .5c.3-.2.1-.5-.4-.5c-.1 0-.3-.1-.4-.1s-.2 0-.2.1m-.5.6c-.2.3 0 .6.5.5c.6 0 .6-.3 0-.5c-.3-.1-.4-.1-.5 0m-5.1.4c-.6.5-1.4 1.4-1.5 2c0 .4.1.5 1.2 1c.3.2.8.2.9.1c.1-.2.1-.5 0-.7c-.1-.1-.1-.1 0-.4s0-.4-.2-.4c-.1 0-.1-.3.2-.6c.1-.2.1-.3.1-.6c0-.6-.1-.7-.7-.4m15.3 0c-.1.1 0 .4.2.4s.4-.3.3-.4s-.4-.1-.5 0m-10.8.1c-.2.2-.2.3 0 .4c.1 0 .2.1.4.2l.2.1l.2-.2c.2-.2.2-.3-.2-.5s-.5-.2-.6 0m12.4.2c-.1.1-.1.3.1.4c.2.2.4-.3.3-.5c-.2-.1-.3-.1-.4.1m-13 .1c-.3.3.4.9.6.7s.1-.3-.1-.5c-.3-.3-.4-.3-.5-.2m11.5.3c-.1.1-.1.3 0 .4c.2.2.5-.2.4-.4s-.2-.2-.4 0m1.7.4c-.1.1-.1.3.2.3c.2 0 .3-.2.2-.3c-.1-.2-.3-.2-.4 0m.2.5c-.1.2.1.5.3.4c.1-.1.1-.3 0-.4q-.15-.15-.3 0m-1.4.2c-.2.3.1 2.1.4 2.6c.3.6.6.7 1 .5c.3-.1.5 0 .8.3c.2.1.3.1.4 0c0-.1-.4-.7-.7-1c-.3-.2-.6-.2-.6.1c-.1.1-.1.1-.3-.1c-.3-.1-.2-.4 0-.7s.2-.4 0-.5c-.1-.1-.2-.2-.2-.3s-.1-.2-.2-.3c-.1 0-.1-.1-.1-.3c-.1-.5-.3-.6-.5-.3m1.7.5c-.2.2.1.4.3.3q.15-.15 0-.3t-.3 0M6.3 26.7c-.2.2.1.4.3.2c.1-.1.1-.1 0-.2c0-.1-.2-.2-.3 0\"/>"],
			"less": ["0 0 32 32","<defs><linearGradient id=\"gp-icon-less-SVGyKO4M8Nr\" x1=\"16.1\" x2=\"16.1\" y1=\"9.79\" y2=\"22.21\" gradientUnits=\"userSpaceOnUse\"><stop offset=\".15\" stop-color=\"#2a4f84\"/><stop offset=\".39\" stop-color=\"#294e82\"/><stop offset=\"1\" stop-color=\"#172e4e\"/></linearGradient></defs><path fill=\"url(#gp-icon-less-SVGyKO4M8Nr)\" d=\"M28.56 19.82a2.4 2.4 0 0 1-2.4 2.4H6.04a2.4 2.4 0 0 1-2.4-2.4V12.2a2.4 2.4 0 0 1 2.4-2.4h20.13a2.4 2.4 0 0 1 2.4 2.4Z\"/><g fill=\"#f6f6f6\"><path id=\"gp-icon-less-SVGg7odjdek\" d=\"M24.35 15.84a2 2 0 0 1 1.58 1.89a1.7 1.7 0 0 1-.66 1.4a3 3 0 0 1-1.86.56a4.6 4.6 0 0 1-2.24-.62a2 2 0 0 1 .16-.67a2 2 0 0 1 .35-.57a4 4 0 0 0 1.65.5a1 1 0 0 0 .51-.12a.3.3 0 0 0 .18-.3q0-.35-.55-.53l-.65-.24q-1.48-.54-1.48-1.77a1.8 1.8 0 0 1 .62-1.42a2.6 2.6 0 0 1 1.68-.65a5 5 0 0 1 1.15.15a5 5 0 0 1 1.03.47a2 2 0 0 1-.13.73a1.2 1.2 0 0 1-.38.56a4 4 0 0 0-1.66-.45a.5.5 0 0 0-.36.1a.3.3 0 0 0-.13.28q0 .28.45.44z\"/><use x=\"-5.25\" href=\"#gp-icon-less-SVGg7odjdek\"/><path d=\"M15.26 15.92a3 3 0 0 0-.17-1a2 2 0 0 0-.5-.79a2 2 0 0 0-.77-.5a3 3 0 0 0-1.03-.33a3 3 0 0 0-1.18.36a2 2 0 0 0-.82.65a3 3 0 0 0-.5.97a4 4 0 0 0-.15 1.2a6 6 0 0 0 .13 1.27a3 3 0 0 0 .45 1a2 2 0 0 0 .82.66a3 3 0 0 0 1.25.28a4 4 0 0 0 2.32-.71a2 2 0 0 0-.48-1.08a6 6 0 0 1-.86.26a3 3 0 0 1-.66.07a1 1 0 0 1-.81-.29a1.2 1.2 0 0 1-.27-.77h3.08a5 5 0 0 0 .16-1.25m-3.25.08a2.4 2.4 0 0 1 .21-1a.6.6 0 0 1 .56-.26a.7.7 0 0 1 .58.28a2 2 0 0 1 .2.86V16z\"/></g><path fill=\"#f6f6f6\" stroke=\"#404040\" stroke-miterlimit=\"10\" stroke-width=\".25\" d=\"M29.05 16.79a1.6 1.6 0 0 0-.53 1.26v2.06a1.8 1.8 0 0 1-.68 1.55a3 3 0 0 1-1.66.55h-.37v-1.03a1.2 1.2 0 0 0 .6-.33a1.4 1.4 0 0 0 .41-1.05v-1.65a2.6 2.6 0 0 1 .26-1.33a2.5 2.5 0 0 1 1.2-.84a2.5 2.5 0 0 1-1.32-1.18a3 3 0 0 1-.14-1.16v-1.52a1.5 1.5 0 0 0-.37-1.05a1 1 0 0 0-.64-.32V9.8h.93a1.7 1.7 0 0 1 1.02.45a2 2 0 0 1 .67 1a2 2 0 0 1 .09.7v1.76a2 2 0 0 0 .5 1.39a2 2 0 0 0 .85.48v.79a2 2 0 0 0-.82.42Zm-23.33-7h-.33a1.7 1.7 0 0 0-1.02.45a1.7 1.7 0 0 0-.68 1a4 4 0 0 0-.04.7v1.76a2 2 0 0 1-.54 1.4a3 3 0 0 1-.98.47v.79a3 3 0 0 1 .95.43a1.6 1.6 0 0 1 .58 1.26v2.06a1.8 1.8 0 0 0 .63 1.55a3 3 0 0 0 1.66.55h.42v-1.02a1.5 1.5 0 0 1-.64-.34a1.4 1.4 0 0 1-.38-1.05v-1.66a2.5 2.5 0 0 0-.3-1.32a2.5 2.5 0 0 0-1.2-.83a2.5 2.5 0 0 0 1.32-1.18a3 3 0 0 0 .18-1.17v-1.52a1.5 1.5 0 0 1 .32-1.05a1.3 1.3 0 0 1 .57-.27h.43v-1z\"/><path fill=\"#f6f6f6\" d=\"M9.54 18.12h-.32c-.35 0-.48-.18-.48-.55V10.8a1.3 1.3 0 0 0-.27-.86c-.15-.16-.41-.16-.78-.16h-.81v8.11a2 2 0 0 0 .35 1.24a1.4 1.4 0 0 0 1.15.39a8 8 0 0 0 1.27-.12a2 2 0 0 0 .04-.5a2 2 0 0 0-.15-.8Z\"/>"],
			"libreoffice-calc": ["0 0 32 32","<defs><linearGradient id=\"gp-icon-libreoffice-calc-SVGIqJReSyg\" x1=\"4\" x2=\"28\" y1=\"31\" y2=\"1\" gradientUnits=\"userSpaceOnUse\"><stop offset=\"0\" stop-color=\"#007c3c\"/><stop offset=\"1\" stop-color=\"#78fc4e\"/></linearGradient></defs><g fill-rule=\"evenodd\" stroke-linecap=\"square\"><path fill=\"url(#gp-icon-libreoffice-calc-SVGIqJReSyg)\" d=\"M7 0C4.784 0 3 1.784 3 4v24c0 2.216 1.784 4 4 4h18c2.216 0 4-1.784 4-4V12L17 0zm13 0l9 9V0z\" transform=\"translate(2 2)scale(.875)\"/><path fill-opacity=\".199\" d=\"M4.625 25.625v.875c0 1.939 1.561 3.5 3.5 3.5h15.75c1.939 0 3.5-1.561 3.5-3.5v-.875c0 1.939-1.561 3.5-3.5 3.5H8.125a3.49 3.49 0 0 1-3.5-3.5\"/><path fill-opacity=\".201\" d=\"M19.5 2h1.225l6.65 6.65v1.225z\"/><path fill=\"#fafafa\" d=\"M9.875 13.375A.873.873 0 0 0 9 14.25v6.125c0 .485.39.875.875.875h5.25v-.875h-1.75V19.5h1.75v-.875h-1.75v-.875h7v-3.5a.873.873 0 0 0-.875-.875zm0 .875H12.5v.875H9.875zm3.5 0H16v.875h-2.625zm3.5 0H19.5v.875h-2.625zm-7 1.75H12.5v.875H9.875zm3.5 0H16v.875h-2.625zm3.5 0H19.5v.875h-2.625zm-7 1.75H12.5v.875H9.875zm0 1.75H12.5v.875H9.875z\"/><path fill=\"#b4f48b\" d=\"M16 17.75a.873.873 0 0 0-.875.875V23c0 .485.39.875.875.875h6.125c.485 0 .875-.39.875-.875v-4.375a.873.873 0 0 0-.875-.875zm1.75.875h.875V23h-.875zM16 19.5h.875V23H16zm5.25.875h.875V23h-.875zm-1.75.875h.875V23H19.5z\"/></g>"],
			"libreoffice-impress": ["0 0 32 32","<defs><linearGradient id=\"gp-icon-libreoffice-impress-SVGngmjzbJk\" x1=\"4\" x2=\"28\" y1=\"31\" y2=\"1\" gradientUnits=\"userSpaceOnUse\"><stop offset=\"0\" stop-color=\"#d0120d\"/><stop offset=\"1\" stop-color=\"#fe9c45\"/></linearGradient></defs><g fill-rule=\"evenodd\" stroke-linecap=\"square\"><path fill=\"url(#gp-icon-libreoffice-impress-SVGngmjzbJk)\" d=\"M7 0C4.784 0 3 1.784 3 4v24c0 2.216 1.784 4 4 4h18c2.216 0 4-1.784 4-4V12L17 0zm13 0l9 9V0z\" transform=\"translate(2 2)scale(.875)\"/><path fill-opacity=\".199\" d=\"M4.625 25.625v.875c0 1.939 1.561 3.5 3.5 3.5h15.75c1.939 0 3.5-1.561 3.5-3.5v-.875c0 1.939-1.561 3.5-3.5 3.5H8.125a3.49 3.49 0 0 1-3.5-3.5\"/><path fill-opacity=\".201\" d=\"M19.5 2h1.225l6.65 6.65v1.225z\"/><g fill=\"#fafafa\" transform=\"translate(2 2)scale(.875)\"><rect width=\"16\" height=\"1\" x=\"8\" y=\"13\" ry=\".5\"/><rect width=\"12\" height=\"1\" x=\"10\" y=\"15\" ry=\".5\"/><circle cx=\"8.5\" cy=\"19.5\" r=\".5\"/><circle cx=\"8.5\" cy=\"21.5\" r=\".5\"/><circle cx=\"8.5\" cy=\"23.5\" r=\".5\"/><rect width=\"5\" height=\"1\" x=\"10\" y=\"19\" ry=\".5\"/><rect width=\"5\" height=\"1\" x=\"10\" y=\"21\" ry=\".5\"/><rect width=\"5\" height=\"1\" x=\"10\" y=\"23\" ry=\".5\"/></g><path fill=\"#fecfb5\" d=\"M16.875 18.625A.873.873 0 0 0 16 19.5V23c0 .485.39.875.875.875h5.25c.485 0 .875-.39.875-.875v-3.5a.873.873 0 0 0-.875-.875zm4.744.88a.44.44 0 0 1 .378.123a.44.44 0 0 1 0 .619l-2.06 2.06l-.874-.876l-1.441 1.44a.44.44 0 0 1-.619 0a.44.44 0 0 1 0-.618l2.06-2.06l.875.876l1.44-1.44a.44.44 0 0 1 .241-.124\"/></g>"],
			"libreoffice-math": ["0 0 32 32","<defs><linearGradient id=\"gp-icon-libreoffice-math-SVGimcRbe8c\" x1=\"4\" x2=\"28\" y1=\"31\" y2=\"1\" gradientUnits=\"userSpaceOnUse\"><stop offset=\"0\" stop-color=\"#c10018\"/><stop offset=\"1\" stop-color=\"#ff5a96\"/></linearGradient></defs><g fill-rule=\"evenodd\"><path fill=\"url(#gp-icon-libreoffice-math-SVGimcRbe8c)\" d=\"M7 0C4.784 0 3 1.784 3 4v24c0 2.216 1.784 4 4 4h18c2.216 0 4-1.784 4-4V12L17 0zm13 0l9 9V0z\" transform=\"translate(2 2)scale(.875)\"/><g stroke-linecap=\"square\"><path fill-opacity=\".199\" d=\"M4.625 25.625v.875c0 1.939 1.561 3.5 3.5 3.5h15.75c1.939 0 3.5-1.561 3.5-3.5v-.875c0 1.939-1.561 3.5-3.5 3.5H8.125a3.49 3.49 0 0 1-3.5-3.5\"/><path fill-opacity=\".201\" d=\"M19.5 2h1.225l6.65 6.65v1.225z\"/></g><g fill=\"#fafafa\" transform=\"translate(2 2)scale(.875)\"><path d=\"M15.191 13L11.5 20.383L9.808 17H8.5a.5.5 0 0 0-.5.5a.5.5 0 0 0 .5.5h.691l2.309 4.617L15.808 14H23.5a.5.5 0 0 0 .5-.5a.5.5 0 0 0-.5-.5z\" color=\"#000\"/><rect width=\"4\" height=\"1\" x=\"8\" y=\"24\" ry=\".5\"/><rect width=\"4\" height=\"1\" x=\"14\" y=\"24\" ry=\".5\"/><rect width=\"4\" height=\"1\" x=\"20\" y=\"24\" ry=\".5\"/></g><path fill=\"#fda8b3\" d=\"M17.653 16.005a.88.88 0 0 0-.522.251a.875.875 0 0 0 0 1.238l1.132 1.131l-1.132 1.131a.875.875 0 0 0 0 1.238a.875.875 0 0 0 1.238 0l1.131-1.132l1.131 1.132a.875.875 0 0 0 1.238 0a.875.875 0 0 0 0-1.238l-1.13-1.131l1.13-1.131a.875.875 0 0 0 0-1.238a.875.875 0 0 0-1.237 0L19.5 17.388l-1.131-1.132a.88.88 0 0 0-.716-.25\" color=\"#000\"/></g>"],
			"libreoffice-writer": ["0 0 32 32","<defs><linearGradient id=\"gp-icon-libreoffice-writer-SVG5rtOJcHW\" x1=\"4\" x2=\"28\" y1=\"31\" y2=\"1\" gradientUnits=\"userSpaceOnUse\"><stop offset=\"0\" stop-color=\"#083fa6\"/><stop offset=\"1\" stop-color=\"#2dcbfd\"/></linearGradient></defs><g fill-rule=\"evenodd\" stroke-linecap=\"square\"><path fill=\"url(#gp-icon-libreoffice-writer-SVG5rtOJcHW)\" d=\"M7 0C4.784 0 3 1.784 3 4v24c0 2.216 1.784 4 4 4h18c2.216 0 4-1.784 4-4V12L17 0zm13 0l9 9V0z\" transform=\"translate(2 2)scale(.875)\"/><path fill-opacity=\".199\" d=\"M4.625 25.625v.875c0 1.939 1.561 3.5 3.5 3.5h15.75c1.939 0 3.5-1.561 3.5-3.5v-.875c0 1.939-1.561 3.5-3.5 3.5H8.125a3.49 3.49 0 0 1-3.5-3.5\"/><path fill-opacity=\".201\" d=\"M19.5 2h1.225l6.65 6.65v1.225z\"/><g fill=\"#fafafa\" transform=\"translate(2 2)scale(.875)\"><rect width=\"7\" height=\"1\" x=\"8\" y=\"13\" ry=\".5\"/><rect width=\"7\" height=\"1\" x=\"8\" y=\"15\" ry=\".5\"/><rect width=\"7\" height=\"1\" x=\"8\" y=\"17\" ry=\".5\"/><rect width=\"16\" height=\"1\" x=\"8\" y=\"20\" ry=\".5\"/><rect width=\"16\" height=\"1\" x=\"8\" y=\"22\" ry=\".5\"/><rect width=\"7\" height=\"1\" x=\"8\" y=\"24\" ry=\".5\"/></g><path fill=\"#9ae9f9\" d=\"M17.75 13.375a.873.873 0 0 0-.875.875v2.625c0 .485.39.875.875.875h4.375c.485 0 .875-.39.875-.875V14.25a.873.873 0 0 0-.875-.875zm3.938.875a.44.44 0 0 1 .437.438a.44.44 0 0 1-.437.437a.44.44 0 0 1-.438-.437a.44.44 0 0 1 .438-.438m-2.77.463a.54.54 0 0 1 .326.156l2.006 2.006h-3.5l.598-1.794a.54.54 0 0 1 .57-.368\"/></g>"],
			"license": ["0 0 32 32","<g transform=\"translate(-2.62 -2.16)scale(1.17173)\"><g fill=\"#755838\"><rect width=\"2\" height=\"22\" x=\"15\" y=\"4\" ry=\".92\"/><rect width=\"9.42\" height=\"2\" x=\"11.29\" y=\"25\" ry=\"1\"/><rect width=\"7.67\" height=\"2\" x=\"12.16\" y=\"8\" ry=\"1\"/><rect width=\"4.72\" height=\"2\" x=\"3.79\" y=\"13.05\" ry=\"1\" transform=\"rotate(332.68)\"/><rect width=\"4.72\" height=\"2\" x=\"-24.73\" y=\"-1.72\" ry=\"1\" transform=\"rotate(27.32)scale(-1 1)\"/><rect width=\"6.55\" height=\"2\" x=\"4.86\" y=\"9.46\" ry=\"1\"/><rect width=\"12.28\" height=\"2\" x=\"-14.97\" y=\"24.88\" ry=\"1\" transform=\"rotate(287.75)\"/><rect width=\"12.28\" height=\"2\" x=\"-29.49\" y=\"-19.96\" ry=\"1\" transform=\"rotate(72.25)scale(-1 1)\"/><rect width=\"6.55\" height=\"2\" x=\"20.88\" y=\"9.42\" ry=\"1\"/></g><use fill=\"none\" stroke=\"#755838\" stroke-width=\"1.7\" href=\"#gp-icon-license-SVGUi8C6cRp\" transform=\"rotate(358.15 38.12 -508.6)\"/><g fill=\"#755838\"><rect width=\"12.28\" height=\"2\" x=\"-19.73\" y=\"10.28\" ry=\"1\" transform=\"rotate(287.75)\"/><rect width=\"12.28\" height=\"2\" x=\"-24.89\" y=\"-5.31\" ry=\"1\" transform=\"rotate(72.25)scale(-1 1)\"/></g><use fill=\"none\" stroke=\"#755838\" stroke-width=\"1.7\" href=\"#gp-icon-license-SVGUi8C6cRp\" transform=\"rotate(358.15 33 -33.02)\"/></g><defs><path id=\"gp-icon-license-SVGUi8C6cRp\" d=\"M3.49 20.26a4.8 4.8 0 0 0 3.19 1.2a4.8 4.8 0 0 0 3.01-1.1\"/></defs>"],
			"log": ["0 0 32 32","<path fill=\"#00bd02\" d=\"M29.4 27.6H2.5V4.5h26.9Zm-25.9-1h24.9V5.5H3.5Z\"/><path fill=\"#00bd02\" d=\"M2.5 5.5h26.9v1.9H2.5zm8.833 4H19.5v1h-8.167zm0 2.583h12.5v1h-12.5zm0 2.667H21.95v1H11.333zm0 2.833H25.5v1H11.333zm0 2.917h9.834v1h-9.834zm.167 2.583h12.167v1H11.5zM5.5 9.5h4.333v1H5.5zm0 2.583h4.333v1H5.5z\"/><path fill=\"#00bd02\" d=\"M5.5 12.083h4.333v1H5.5zm0 2.584h4.333v1H5.5zm0 2.583h4.333v1H5.5zm0 3.25h4.333v1H5.5zm0 2.583h4.333v1H5.5z\"/>"],
			"lua": ["0 0 32 32","<path fill=\"none\" stroke=\"gray\" stroke-dasharray=\"1.18\" stroke-width=\".32\" d=\"M28.03 9.9a13.48 13.48 0 1 1-3.7-4.5\"/><path fill=\"navy\" d=\"M5.6 16.03a10.42 10.42 0 1 0 20.85 0a10.42 10.42 0 1 0-20.84 0M23.4 5.61a3.06 3.06 0 1 0 6.1 0a3.06 3.06 0 1 0-6.1 0\"/><path fill=\"#fff\" d=\"M17.29 11.7a3.06 3.06 0 1 0 6.1 0a3.06 3.06 0 1 0-6.1 0m-4.08 9.54v-.77H9.83V14.4h-.88v6.84zm4.69 0v-4.92h-.78v2.72c0 1-.53 1.65-1.34 1.65a.93.93 0 0 1-1.02-.96v-3.4H14v3.7c0 .82.6 1.34 1.55 1.34a1.9 1.9 0 0 0 1.66-.9v.77zm5.72-.02v-.59l-.17.01q-.42 0-.43-.39v-2.72q-.01-1.33-1.85-1.34c-1.19 0-1.92.45-1.97 1.6h.8c.06-.61.4-.88 1.15-.88q1.07.02 1.09.73v.2c0 .33-.2.47-.8.55a6 6 0 0 0-1.59.29a1.26 1.26 0 0 0-.87 1.28c0 .89.62 1.41 1.62 1.41a2.3 2.3 0 0 0 1.67-.72a.84.84 0 0 0 .8.66a2 2 0 0 0 .54-.1m-1.36-1.68a1.33 1.33 0 0 1-1.48 1.16c-.61 0-.97-.21-.97-.75c0-.51.35-.74 1.18-.86a4 4 0 0 0 1.27-.28z\"/>"],
			"markdown": ["0 0 32 32","<path fill=\"none\" stroke=\"#755838\" d=\"M2.5 7.955h27v16.091h-27z\"/><path fill=\"#755838\" d=\"M5.909 20.636v-9.272h2.727l2.728 3.409l2.727-3.409h2.727v9.272h-2.727v-5.318l-2.727 3.409l-2.728-3.409v5.318zm17.046 0l-4.091-4.5h2.727v-4.772h2.727v4.772h2.727z\"/>"],
			"matlab": ["0 0 32 32","<defs><linearGradient id=\"gp-icon-matlab-SVGreNHsegy\" x1=\"16.803\" x2=\"15.013\" y1=\"16.631\" y2=\"22.411\" gradientTransform=\"matrix(1 0 0 -1 0 32)\" gradientUnits=\"userSpaceOnUse\"><stop offset=\"0\" stop-color=\"#512\"/><stop offset=\".23\" stop-color=\"#523\"/><stop offset=\".36\" stop-color=\"#534\"/><stop offset=\".51\" stop-color=\"#645\"/><stop offset=\".66\" stop-color=\"#568\"/><stop offset=\".84\" stop-color=\"#29d\"/></linearGradient><linearGradient id=\"gp-icon-matlab-SVGuDGJ3bff\" x1=\"29.71\" x2=\"11.71\" y1=\"18.983\" y2=\"14.563\" gradientUnits=\"userSpaceOnUse\"><stop offset=\".081\" stop-color=\"#c33\"/><stop offset=\".189\" stop-color=\"#de5239\"/><stop offset=\".313\" stop-color=\"#f06e3e\"/><stop offset=\".421\" stop-color=\"#fa8042\"/><stop offset=\".5\" stop-color=\"#fe8643\"/><stop offset=\".58\" stop-color=\"#fa7f42\"/><stop offset=\".696\" stop-color=\"#ef6c3e\"/><stop offset=\".833\" stop-color=\"#dc4c37\"/><stop offset=\".916\" stop-color=\"#cf3633\"/></linearGradient></defs><path fill=\"#49d\" d=\"m2 17.55l7.97-3.22a20.7 20.7 0 0 1 2.72-2.95c.66-.35 1.9-.16 4.17-2.98c2.2-2.75 2.9-5.1 3.93-5.1c1.63 0 2.83 3.52 4.65 8.85A116 116 0 0 0 30 24.12c-1.9-1.77-3.52-3.68-5.37-3.63c-1.72.04-3.63 2.08-5.72 4.7c-1.66 2.1-3.86 3.54-4.72 3.51c0 0-2.22-6.28-4.08-7.3a2.64 2.64 0 0 0-2.39.2L2 17.54Z\"/><path fill=\"url(#gp-icon-matlab-SVGreNHsegy)\" d=\"M19.8 4.02c-.67.9-1.48 2.55-2.94 4.38c-2.27 2.82-3.5 2.63-4.17 2.98a19.7 19.7 0 0 0-2.72 2.95l3.3 2.41c2.8-3.82 4.3-7.96 5.47-10.64a13.6 13.6 0 0 1 1.06-2.08\"/><path fill=\"url(#gp-icon-matlab-SVGuDGJ3bff)\" d=\"M20.8 3.3c-2.18 0-3.67 11.48-11.72 17.89c2.26-.37 4.22 5.24 5.12 7.51c4-.68 7.2-8.33 10.43-8.21c1.85.07 3.47 1.86 5.37 3.63C25.66 15 23.63 3.3 20.8 3.3\"/>"],
			"maven": ["0 0 32 32","<defs><linearGradient id=\"gp-icon-maven-SVG3aXOjKkX\" x1=\"-7275\" x2=\"-7244\" y1=\"2083\" y2=\"2046\" gradientTransform=\"matrix(-.023 -.116 -.116 .023 79.7 -889)\" gradientUnits=\"userSpaceOnUse\"><stop offset=\"0\" stop-color=\"#f69923\"/><stop offset=\".312\" stop-color=\"#f79a23\"/><stop offset=\".838\" stop-color=\"#e97826\"/></linearGradient><linearGradient id=\"gp-icon-maven-SVGvlGO3plc\" x1=\"-7504\" x2=\"-7283\" y1=\"2087\" y2=\"2087\" gradientTransform=\"matrix(-.023 -.116 -.116 .023 79.7 -889)\" gradientUnits=\"userSpaceOnUse\"><stop offset=\".323\" stop-color=\"#9e2064\"/><stop offset=\".63\" stop-color=\"#c92037\"/><stop offset=\".751\" stop-color=\"#cd2335\"/><stop offset=\"1\" stop-color=\"#e97826\"/></linearGradient><linearGradient id=\"gp-icon-maven-SVGmSM6fbQC\" x1=\"-7477\" x2=\"-7346\" y1=\"2064\" y2=\"2064\" gradientTransform=\"matrix(-.023 -.116 -.116 .023 79.7 -889)\" gradientUnits=\"userSpaceOnUse\"><stop offset=\"0\" stop-color=\"#282662\"/><stop offset=\".095\" stop-color=\"#662e8d\"/><stop offset=\".788\" stop-color=\"#9f2064\"/><stop offset=\".949\" stop-color=\"#cd2032\"/></linearGradient><linearGradient id=\"gp-icon-maven-SVGCogbnboM\" x1=\"-7491\" x2=\"-7271\" y1=\"2089\" y2=\"2089\" href=\"#gp-icon-maven-SVGvlGO3plc\"/><linearGradient id=\"gp-icon-maven-SVGkVNoJPOU\" x1=\"-7475\" x2=\"-7359\" y1=\"2086\" y2=\"2086\" href=\"#gp-icon-maven-SVGmSM6fbQC\"/><linearGradient id=\"gp-icon-maven-SVG0JsbNdHX\" x1=\"-7491\" x2=\"-7271\" y1=\"2066\" y2=\"2066\" href=\"#gp-icon-maven-SVGvlGO3plc\"/><linearGradient id=\"gp-icon-maven-SVGbf7AdcCT\" x1=\"-7505\" x2=\"-7284\" y1=\"2067\" y2=\"2067\" href=\"#gp-icon-maven-SVGvlGO3plc\"/><linearGradient id=\"gp-icon-maven-SVGJbd4pd5e\" x1=\"-7491\" x2=\"-7271\" y1=\"2059\" y2=\"2059\" href=\"#gp-icon-maven-SVGvlGO3plc\"/><linearGradient id=\"gp-icon-maven-SVG470qpbNN\" x1=\"-7491\" x2=\"-7271\" y1=\"2060\" y2=\"2060\" href=\"#gp-icon-maven-SVGvlGO3plc\"/><linearGradient id=\"gp-icon-maven-SVGwqHgLeSc\" x1=\"-8308\" x2=\"-8277\" y1=\"2040\" y2=\"2000\" gradientTransform=\"matrix(.074 -.112 -.112 -.074 864 -776)\" href=\"#gp-icon-maven-SVG3aXOjKkX\"/><linearGradient id=\"gp-icon-maven-SVGlYcXvKkY\" x1=\"-8537\" x2=\"-8316\" y1=\"2044\" y2=\"2044\" gradientTransform=\"matrix(.074 -.112 -.112 -.074 864 -776)\" href=\"#gp-icon-maven-SVGvlGO3plc\"/><linearGradient id=\"gp-icon-maven-SVG14zH5cLs\" x1=\"-8510\" x2=\"-8378\" y1=\"2022\" y2=\"2022\" gradientTransform=\"matrix(.074 -.112 -.112 -.074 864 -776)\" href=\"#gp-icon-maven-SVGmSM6fbQC\"/><linearGradient id=\"gp-icon-maven-SVGjdBvbeYu\" x1=\"-8524\" x2=\"-8303\" y1=\"2046\" y2=\"2046\" gradientTransform=\"matrix(.074 -.112 -.112 -.074 864 -776)\" href=\"#gp-icon-maven-SVGvlGO3plc\"/><linearGradient id=\"gp-icon-maven-SVG1hdnSc6g\" x1=\"-8508\" x2=\"-8392\" y1=\"2043\" y2=\"2043\" gradientTransform=\"matrix(.074 -.112 -.112 -.074 864 -776)\" href=\"#gp-icon-maven-SVGmSM6fbQC\"/><linearGradient id=\"gp-icon-maven-SVGrkmX4csu\" x1=\"-8524\" x2=\"-8303\" y1=\"2023\" y2=\"2023\" gradientTransform=\"matrix(.074 -.112 -.112 -.074 864 -776)\" href=\"#gp-icon-maven-SVGvlGO3plc\"/><linearGradient id=\"gp-icon-maven-SVGvd5ikp8E\" x1=\"-8538\" x2=\"-8317\" y1=\"2024\" y2=\"2024\" gradientTransform=\"matrix(.074 -.112 -.112 -.074 864 -776)\" href=\"#gp-icon-maven-SVGvlGO3plc\"/><linearGradient id=\"gp-icon-maven-SVGHc42rdHK\" x1=\"-8524\" x2=\"-8303\" y1=\"2016\" y2=\"2016\" gradientTransform=\"matrix(.074 -.112 -.112 -.074 864 -776)\" href=\"#gp-icon-maven-SVGvlGO3plc\"/><linearGradient id=\"gp-icon-maven-SVGPccNfT7B\" x1=\"-8524\" x2=\"-8303\" y1=\"2017\" y2=\"2017\" gradientTransform=\"matrix(.074 -.112 -.112 -.074 864 -776)\" href=\"#gp-icon-maven-SVGvlGO3plc\"/><path id=\"gp-icon-maven-SVGG6b54b5p\" fill=\"#be202e\" d=\"M10.924 13.495a6 6 0 0 1-.206.211c.036-.033.073-.072.107-.108a1 1 0 0 0 .099-.103\"/><path id=\"gp-icon-maven-SVGeWImsdsE\" fill=\"#be202e\" d=\"m10.4 12.356l.032-.03q.07-.067.128-.136c-.05.055-.107.108-.161.166Z\"/><path id=\"gp-icon-maven-SVGsBCEWcHb\" fill=\"#be202e\" d=\"M10.827 13.6c-.033.037-.07.069-.107.108a1 1 0 0 1 .107-.108\"/><path id=\"gp-icon-maven-SVG3Bz4seLd\" fill=\"#be202e\" d=\"M10.4 12.359c.012-.009.021-.021.036-.033c-.012.009-.021.021-.036.033\"/><path id=\"gp-icon-maven-SVGsONjse2U\" fill=\"#be202e\" d=\"M19.9 15.6q-.168.007-.334.006h.172a1 1 0 0 0 .162-.006\"/><path id=\"gp-icon-maven-SVGO7CZubdc\" fill=\"#be202e\" d=\"M20.4 14.3h.05q.109.002.212-.008q-.127-.002-.261.006z\"/><path id=\"gp-icon-maven-SVGnS4ieepc\" fill=\"#be202e\" d=\"M19.7 15.7h-.172a2 2 0 0 1 .172 0\"/><path id=\"gp-icon-maven-SVGJfWwCbMc\" fill=\"#be202e\" d=\"M20.4 14.3h.055z\"/></defs><path fill=\"url(#gp-icon-maven-SVG3aXOjKkX)\" d=\"M5.98 2.53a9.5 9.5 0 0 0-.4 2.66l1.43.691a18 18 0 0 1 .1-2.54l.011-.092c0 .031-.009.061-.011.092a16 16 0 0 0-.003 2.51a28 28 0 0 0 2.11-2a3.04 3.04 0 0 0-1.59-1.7s-1.26-.51-1.64.389z\"/><path fill=\"none\" d=\"M9.688 9.722a.02.02 0 0 0 .012-.013l-.08.071c0 .007-.009.013-.01.019ZM10.6 12.2q-.059.069-.128.136a2 2 0 0 0 .128-.136m-.859 7.576c0-.021-.014-.044-.018-.065l-.355-1.3q-.187-.712-.359-1.391a104 104 0 0 1-.647-2.75q-.116-.538-.221-1.047l-.066-.336l-.126-.647c-.061-.315-.073-.386-.109-.575q-.016-.098-.034-.186l-.006-.035l-.069.062l-.142-.07q.001.023.01.047q.072.428.152.863l.093.5c.088.465.181.926.282 1.393s.2.94.308 1.4s.214.914.324 1.368s.222.9.338 1.346a66 66 0 0 0 .45 1.674q.15.547.3 1.073l.229.115l.076-.068a.1.1 0 0 0-.009-.029c-.149-.45-.277-.903-.401-1.342\"/><use href=\"#gp-icon-maven-SVGG6b54b5p\"/><use href=\"#gp-icon-maven-SVGG6b54b5p\" opacity=\".35\"/><use href=\"#gp-icon-maven-SVGeWImsdsE\"/><use href=\"#gp-icon-maven-SVGeWImsdsE\" opacity=\".35\"/><path fill=\"url(#gp-icon-maven-SVGvlGO3plc)\" d=\"M7.38 10.092q-.1-.712-.18-1.4q-.083-.715-.131-1.408c0-.028-.005-.056 0-.081A23 23 0 0 1 7 5.878l-1.425-.687c0 .086-.01.175-.013.269q-.022.51-.028 1.085c0 .43 0 .878.008 1.347c.01.432.028.882.051 1.34q.034.587.081 1.192v.046l1.906.965c-.063-.451-.133-.899-.2-1.343\"/><path fill=\"url(#gp-icon-maven-SVGmSM6fbQC)\" d=\"M10.2 21.362q.152.536.328 1.095v.015c.016.054.029.105.049.157c.076.251.149.474.307.984a1.93 1.93 0 0 1 1.094.262a1.56 1.56 0 0 0-1.041-.566a3.35 3.35 0 0 0 1.827-2.977a4 4 0 0 0-.047-.326a1.35 1.35 0 0 1-.766 1.152a3.77 3.77 0 0 0 .61-2.373q-.023-.29-.075-.619a3.06 3.06 0 0 1-1.772 2.462l-.578.532c.021.067.039.133.064.202\"/><path fill=\"url(#gp-icon-maven-SVGCogbnboM)\" d=\"m9.453 19.735l-.365-1.374q-.173-.665-.338-1.346c-.165-.681-.218-.911-.324-1.368s-.21-.934-.308-1.4s-.19-.931-.282-1.393a29 29 0 0 1-.093-.5c-.053-.286-.1-.574-.152-.863a.2.2 0 0 0-.01-.047l-1.895-.967a1 1 0 0 1 .007.091c.038.429.075.865.126 1.3s.106.89.172 1.341q.084.568.179 1.138l.041.228a28 28 0 0 0 .639 2.707q.122.415.246.794c.072.212.15.425.225.635q.272.738.6 1.438l1.915.97q-.15-.528-.3-1.073z\"/><path fill=\"url(#gp-icon-maven-SVGkVNoJPOU)\" d=\"M7.947 20.208a15 15 0 0 0 .881 1.627c.011.016.022.038.033.054a3.9 3.9 0 0 0-1.46-.113a5.37 5.37 0 0 1 2.353 1.371a2.5 2.5 0 0 1-1.112.558a2.46 2.46 0 0 0 1.22-.108a3 3 0 0 0-.742 1.447a3.1 3.1 0 0 1 1.205-1.276a140 140 0 0 0 2.034 6.14a.58.58 0 0 0 .09-.541a131 131 0 0 1-2.095-6.468c-.03-.1-.056-.2-.089-.3l-.025-.084q-.16-.55-.326-1.132c-.024-.09-.05-.174-.074-.265l-1.915-.97a.4.4 0 0 0 .022.06\"/><path fill=\"url(#gp-icon-maven-SVG0JsbNdHX)\" d=\"m7.806 11.476l.034.186c.037.19.07.382.109.575l.126.647q.03.166.066.336q.105.51.221 1.047c.1.441.2.894.311 1.366c.1.446.218.911.336 1.384c.115.451.231.913.359 1.391c.112.423.233.858.355 1.3c0 .021.014.044.018.065q.185.66.386 1.353a.1.1 0 0 0 .009.029l.578-.532c-.015 0-.026.013-.045.021a5.55 5.55 0 0 0 1.408-3.114a7.5 7.5 0 0 0-.018-1.737a12 12 0 0 0-.278-1.486a19 19 0 0 0-.425-1.456a3 3 0 0 1-.441.637l-.1.11c-.033.037-.07.069-.107.108a3.38 3.38 0 0 0 .416-2.507a3.2 3.2 0 0 1-.572.991q-.059.069-.128.136c-.012.009-.021.021-.036.033a3.5 3.5 0 0 0 .371-.814a2 2 0 0 0 .043-.17q.029-.13.047-.263c.005-.058.014-.112.019-.171a2.5 2.5 0 0 0 0-.413c0-.046 0-.087-.011-.13q-.015-.095-.031-.182c-.046-.267-.1-.5-.149-.7q-.038-.15-.076-.275c-.012-.033-.018-.065-.03-.1c-.031-.091-.056-.175-.084-.245a3 3 0 0 0-.105-.242a.5.5 0 0 1-.042.115a3.8 3.8 0 0 1-.65.934l.533-.487l-.536.484a.02.02 0 0 0-.009.013A1 1 0 0 0 9.6 9.8c0-.007.009-.013.01-.019l-1.82 1.665c.015.013.017.023.016.03\"/><path fill=\"url(#gp-icon-maven-SVGbf7AdcCT)\" d=\"M7.1 5.845q.034.6.1 1.344l.009.078c.041.433.094.9.162 1.409c.058.439.122.9.2 1.4c.065.433.145.886.227 1.367l1.82-1.667a3 3 0 0 0 .457-1.647c0-.143-.011-.293-.022-.447a14 14 0 0 0-.158-1.432a13 13 0 0 0-.271-1.287a7 7 0 0 0-.209-.653a8 8 0 0 0-.2-.454A29 29 0 0 1 7.1 5.845\"/><use href=\"#gp-icon-maven-SVGsBCEWcHb\"/><use href=\"#gp-icon-maven-SVGsBCEWcHb\" opacity=\".35\"/><path fill=\"url(#gp-icon-maven-SVGJbd4pd5e)\" d=\"M10.827 13.6c-.033.037-.07.069-.107.108a1 1 0 0 1 .107-.108\"/><use href=\"#gp-icon-maven-SVG3Bz4seLd\"/><use href=\"#gp-icon-maven-SVG3Bz4seLd\" opacity=\".35\"/><path fill=\"url(#gp-icon-maven-SVG470qpbNN)\" d=\"M10.4 12.359c.012-.009.021-.021.036-.033c-.012.009-.021.021-.036.033\"/><path fill=\"url(#gp-icon-maven-SVGwqHgLeSc)\" d=\"M24.6 2.89a10.8 10.8 0 0 0-2.43 1.82l.6 1.69a20 20 0 0 1 2.1-1.96l.082-.066c-.026.024-.056.042-.082.066a18 18 0 0 0-2 2.01a31 31 0 0 0 3.29.072a3.44 3.44 0 0 0 .071-2.64s-.612-1.41-1.63-.993z\"/><path fill=\"none\" d=\"M21.9 11.627a.02.02 0 0 0 .017 0l-.121-.007c-.006 0-.017 0-.023.008ZM20.6 14.3q-.103.008-.212.008q.11 0 .212-.008m-6.642 5.463c.014-.02.023-.046.037-.067c.255-.456.5-.9.75-1.331a126 126 0 0 1 1.645-2.781a82 82 0 0 1 1.703-2.687l.413-.621q.189-.278.369-.55q.064-.092.12-.176l.021-.03h-.1l-.058-.169c-.008.015-.021.03-.029.046q-.285.4-.563.815q-.158.236-.325.479c-.3.444-.591.889-.879 1.346s-.584.918-.867 1.375s-.554.905-.826 1.359s-.537.9-.8 1.352a76 76 0 0 0-.973 1.713q-.315.559-.611 1.1l.093.274l.116.006a.1.1 0 0 0 .016-.031c.242-.504.499-.971.748-1.422\"/><use href=\"#gp-icon-maven-SVGsONjse2U\"/><use href=\"#gp-icon-maven-SVGsONjse2U\" opacity=\".35\"/><use href=\"#gp-icon-maven-SVGO7CZubdc\"/><use href=\"#gp-icon-maven-SVGO7CZubdc\" opacity=\".35\"/><path fill=\"url(#gp-icon-maven-SVGlYcXvKkY)\" d=\"M19.751 10.091q.486-.652.968-1.272a36 36 0 0 1 2.073-2.423l-.6-1.685q-.107.1-.224.205q-.426.395-.884.851q-.517.515-1.064 1.091c-.335.356-.678.732-1.023 1.119q-.44.5-.882 1.024l-.034.039l.767 2.291c.305-.413.604-.831.903-1.24\"/><path fill=\"url(#gp-icon-maven-SVG14zH5cLs)\" d=\"M13.063 21.4q-.299.554-.605 1.142c0 .005-.007.01-.008.015c-.03.057-.06.108-.085.165c-.138.262-.256.5-.534 1.036a2.2 2.2 0 0 1 .673 1.08a1.77 1.77 0 0 0-.388-1.282c1.558.3 2.973.1 3.836-.945q.114-.141.221-.3a1.52 1.52 0 0 1-1.532.318a4.26 4.26 0 0 0 2.376-1.429q.211-.25.431-.558a3.46 3.46 0 0 1-3.383.574l-.888-.031c-.038.076-.077.143-.114.215\"/><path fill=\"url(#gp-icon-maven-SVGjdBvbeYu)\" d=\"M13.758 19.5q.393-.69.8-1.4q.389-.675.8-1.352c.411-.677.549-.906.826-1.359s.573-.919.867-1.375s.587-.9.879-1.346c.107-.162.213-.318.325-.479q.278-.408.563-.815c.008-.015.021-.03.029-.046l-.757-2.284a1 1 0 0 1-.067.079c-.31.376-.626.756-.934 1.149s-.622.8-.927 1.217c-.257.35-.508.7-.76 1.058c-.049.07-.1.146-.148.217a29 29 0 0 0-2.069 3.522c-.111.228-.217.461-.323.69q-.367.81-.661 1.633l.771 2.3c.2-.365.406-.728.611-1.1c.055-.099.117-.201.175-.309\"/><path fill=\"url(#gp-icon-maven-SVG1hdnSc6g)\" d=\"M12.17 18.686a17 17 0 0 0-.583 2.01c0 .022-.013.048-.016.07a4.4 4.4 0 0 0-1.086-1.251a6.1 6.1 0 0 1 .805 2.973a2.8 2.8 0 0 1-1.339-.435a2.8 2.8 0 0 0 1.068.883a3.4 3.4 0 0 0-1.747.575a3.5 3.5 0 0 1 1.984-.069C10.2 25.432 9.12 27.645 8.015 30a.65.65 0 0 0 .5-.364c.2-.426 1.51-3.226 3.453-6.872c.054-.1.113-.205.168-.314l.046-.087q.308-.57.637-1.17l.151-.272v-.005l-.771-2.3a.4.4 0 0 0-.029.07\"/><path fill=\"url(#gp-icon-maven-SVGrkmX4csu)\" d=\"m18.994 11.544l-.12.176c-.121.182-.247.363-.369.55s-.271.409-.413.621q-.106.158-.214.323q-.321.494-.654 1.018q-.41.645-.835 1.346c-.27.443-.549.906-.829 1.381q-.4.68-.816 1.4q-.368.646-.75 1.331c-.014.02-.023.046-.037.067q-.375.677-.765 1.4a.1.1 0 0 0-.016.031l.888.031c-.015-.008-.032-.01-.053-.019a6.27 6.27 0 0 0 3.607-1.389a8.5 8.5 0 0 0 1.368-1.411a14 14 0 0 0 .956-1.417q.41-.688.815-1.51a3.3 3.3 0 0 1-.861.162l-.168.009h-.172a3.82 3.82 0 0 0 2.326-1.688a3.6 3.6 0 0 1-1.248.344q-.103.009-.212.008h-.055a4 4 0 0 0 .945-.36a2 2 0 0 0 .17-.1q.127-.083.247-.174l.151-.122a3 3 0 0 0 .326-.335c.034-.039.066-.073.094-.114q.064-.088.119-.171a10 10 0 0 0 .597-.966c.016-.036.037-.067.054-.1c.048-.1.094-.186.127-.264a3 3 0 0 0 .107-.278a.6.6 0 0 1-.125.059a4.2 4.2 0 0 1-1.265.236l.816.031l-.816-.031a.02.02 0 0 0-.017 0a1 1 0 0 0-.128 0c.006 0 .017 0 .023-.008l-2.79-.1c.005.018-.002.028-.008.033\"/><path fill=\"url(#gp-icon-maven-SVGvd5ikp8E)\" d=\"M22.9 6.452q-.45.51-.986 1.164l-.055.07q-.465.57-.989 1.263c-.3.4-.62.824-.954 1.29c-.292.4-.587.829-.9 1.281l2.79.1a3.4 3.4 0 0 0 1.677-.962q.167-.177.338-.377A16 16 0 0 0 24.828 9a14 14 0 0 0 .8-1.251a8 8 0 0 0 .351-.691c.077-.183.141-.356.2-.525a33 33 0 0 1-3.279-.081\"/><use href=\"#gp-icon-maven-SVGnS4ieepc\"/><use href=\"#gp-icon-maven-SVGnS4ieepc\" opacity=\".35\"/><path fill=\"url(#gp-icon-maven-SVGHc42rdHK)\" d=\"M19.7 15.7h-.172a2 2 0 0 1 .172 0\"/><use href=\"#gp-icon-maven-SVGJfWwCbMc\"/><use href=\"#gp-icon-maven-SVGJfWwCbMc\" opacity=\".35\"/><path fill=\"url(#gp-icon-maven-SVGPccNfT7B)\" d=\"M20.4 14.3h.055z\"/>"],
			"mdx": ["0 0 32 32","<path fill=\"#d2d2d2\" d=\"m20.3 16.5l-3.9 3.9l-4-3.9l1.1-1.1l2.1 2.1v-5.7h1.5v5.8l2.1-2.1Zm-16.8-.8l2.7 2.7L9 15.7v4.4h1.5V12l-4.3 4.3L2 12v8.1h1.5Z\"/><path fill=\"#f9ac00\" d=\"m28.8 20l-3.1-3.1l-3.1 3.1l-1-1.1l3.1-3.1l-3.2-3.2l1.1-1l3.1 3.2l3.2-3.2l1.1 1l-3.2 3.2l3.1 3.1Z\"/>"],
			"netlify": ["0 0 32 32","<path fill=\"#d2d2d2\" d=\"m13.481 16.46l11.76 3.578c.392.117.647.058.882-.187l3.372-3.332a.706.706 0 0 0 0-1.038l-3.362-3.332c-.245-.236-.49-.294-.882-.177l-11.77 3.577c-.49.147-.49.755 0 .912m-2.107 1.587l-.039 6.36c0 .637.128.98.431 1.274l3.764 3.793c.294.314.666.314.94 0l3.234-3.234q.47-.47 0-.95l-7.546-7.547c-.333-.333-.784-.147-.784.304m0-4.086c-.039.45.451.637.784.294l7.546-7.546c.314-.294.314-.667 0-.941L16.47 2.496c-.274-.275-.637-.275-.94 0l-3.764 3.802c-.303.304-.421.549-.421.95zM6.69 19.704q-.49.441-.95 0L2.504 16.47c-.313-.284-.313-.646 0-.95l3.234-3.244q.47-.46.951 0l3.234 3.234c.304.314.304.686 0 .95z\"/>"],
			"nim": ["0 0 32 32","<path fill=\"#f3d400\" d=\"M16.111 6.405s-1.073.847-2.167 1.69a15.4 15.4 0 0 0-4.527.651c-1.1-.7-2.07-1.469-2.07-1.469S6.52 8.7 6 9.535a11.4 11.4 0 0 0-2.236 1.482C2.961 10.7 2.03 10.31 2 10.3c1.063 2.145 1.778 4.292 3.722 5.583c3.1-4.889 17.48-4.439 20.639-.028C28.4 14.787 29.2 12.5 30 10.38c-.088.029-1.181.395-1.889.665a11.5 11.5 0 0 0-1.986-1.51c-.537-.984-1.319-2.313-1.319-2.313s-.927.689-2 1.44a21.3 21.3 0 0 0-4.681-.512c-1-.826-2.014-1.746-2.014-1.746Z\"/><path fill=\"#ffe953\" d=\"m3.1 14.854l2.554 6.185c4.435 5.85 15.759 6.257 20.7.113a584 584 0 0 0 2.745-6.333a13.4 13.4 0 0 1-4.6 3.869a12.2 12.2 0 0 1-2.983.793l-5.465-2.832l-5.5 2.775a15.7 15.7 0 0 1-2.983-.764A14.1 14.1 0 0 1 3.1 14.854\"/>"],
			"node": ["0 0 32 32","<path fill=\"#83cd29\" d=\"M16 30a2.15 2.15 0 0 1-1.076-.288L11.5 27.685c-.511-.286-.262-.387-.093-.446a6.8 6.8 0 0 0 1.549-.7a.26.26 0 0 1 .255.019l2.631 1.563a.34.34 0 0 0 .318 0l10.26-5.922a.32.32 0 0 0 .157-.278V10.075a.33.33 0 0 0-.159-.283l-10.26-5.917a.32.32 0 0 0-.317 0L5.587 9.794a.33.33 0 0 0-.162.281v11.841a.32.32 0 0 0 .161.274L8.4 23.814c1.525.762 2.459-.136 2.459-1.038V11.085a.3.3 0 0 1 .3-.3h1.3a.3.3 0 0 1 .3.3v11.692c0 2.035-1.108 3.2-3.038 3.2a4.4 4.4 0 0 1-2.363-.642l-2.697-1.547a2.17 2.17 0 0 1-1.076-1.872V10.075A2.16 2.16 0 0 1 4.661 8.2l10.261-5.924a2.25 2.25 0 0 1 2.156 0L27.338 8.2a2.17 2.17 0 0 1 1.077 1.87v11.846a2.17 2.17 0 0 1-1.077 1.872l-10.26 5.924A2.15 2.15 0 0 1 16 30\"/><path fill=\"#83cd29\" d=\"M14.054 17.953a.3.3 0 0 1 .3-.3h1.327a.3.3 0 0 1 .295.251c.2 1.351.8 2.032 3.513 2.032c2.161 0 3.082-.489 3.082-1.636c0-.661-.261-1.152-3.62-1.481c-2.808-.278-4.544-.9-4.544-3.144c0-2.07 1.745-3.305 4.67-3.305c3.287 0 4.914 1.141 5.12 3.589a.3.3 0 0 1-.295.323h-1.336a.3.3 0 0 1-.288-.232c-.319-1.421-1.1-1.875-3.2-1.875c-2.36 0-2.634.822-2.634 1.438c0 .746.324.964 3.51 1.385c3.153.417 4.651 1.007 4.651 3.223c0 2.236-1.864 3.516-5.115 3.516c-4.495.006-5.436-2.055-5.436-3.784\"/>"],
			"npm": ["0 0 32 32","<path fill=\"#c12127\" d=\"M2 2h28v28H2\"/><path fill=\"#fff\" d=\"M7.25 7.25h17.5v17.5h-3.5v-14H16v14H7.25\"/>"],
			"nx": ["0 0 32 32","<path fill=\"#d2d2d2\" d=\"m15.985 18.494l-3.552-5.552l-.006 4.665L6.306 7.3H2v17.4h4.258l.014-10.293l6.058 9.831Zm-3.551-6.721h4.253l.009-.049V7.3h-4.258l-.005 4.423Z\"/><path fill=\"#96d8e9\" d=\"M23.259 16.6a2.4 2.4 0 0 0-2.3 1.559a2.29 2.29 0 0 1 2.733-.863a2.47 2.47 0 0 0 1.552.33a2.44 2.44 0 0 0-1.985-1.026\"/><path fill=\"#48c4e5\" d=\"M28.085 18.69c0-.521-.284-.642-.873-.856a2.5 2.5 0 0 1-1.292-.794c-.071-.093-.136-.2-.206-.31a2.5 2.5 0 0 0-.622-.749a2.26 2.26 0 0 0-1.378-.375a2.89 2.89 0 0 0-2.675 1.794a2.715 2.715 0 0 1 4.669.453a.87.87 0 0 0 .975.389c.574-.123.535.421 1.4.6Z\"/><path fill=\"#d2d2d2\" d=\"M29.98 18.578v-.011a6.4 6.4 0 0 0-6.266-6.4a6.26 6.26 0 0 0-5.234 2.821l-.022-.038l-1.773-2.783h-4.251l4.04 6.327l-3.943 6.206h4.13l1.8-2.76l1.829 2.76h4.13l-3.745-5.9a.8.8 0 0 1-.1-.373a3.14 3.14 0 0 1 3.139-3.139a2.47 2.47 0 0 1 2.4 1.526c.74.963 2.217.542 2.217 1.8a.824.824 0 1 0 1.648-.025v-.011Zm.004.889a1.57 1.57 0 0 1-.12.863c-.235.545-.628.363-.628.363a.32.32 0 0 1-.133-.48c.228-.352.679-.313.881-.746\"/>"],
			"objectivec": ["0 0 32 32","<path fill=\"#c2c2c2\" d=\"M11.29 15.976a8.9 8.9 0 0 0 1.039 4.557a4.82 4.82 0 0 0 5.579 2.13a3.79 3.79 0 0 0 2.734-3.181c.095-.535.1-.54.1-.54c1.537.222 4.014.582 5.55.8l-.1.389A9.96 9.96 0 0 1 23.8 24.9a8.35 8.35 0 0 1-4.747 2.378a12.93 12.93 0 0 1-7.322-.725a8.98 8.98 0 0 1-5.106-5.524A14.35 14.35 0 0 1 6.642 10.9a9.32 9.32 0 0 1 7.929-6.24a11.8 11.8 0 0 1 5.9.491a8.47 8.47 0 0 1 5.456 6.1c.083.311.1.369.1.369c-1.709.311-3.821.705-5.518 1.075c-.323-1.695-1.122-3.029-2.831-3.445a4.656 4.656 0 0 0-5.853 3.158a9 9 0 0 0-.341 1.273a11 11 0 0 0-.194 2.295\"/><path fill=\"#c2c2c2\" d=\"M2.033 30V2h5.934v2.227H4.723v23.546h3.244V30zm27.934-.001h-5.934v-2.228h3.244V4.226h-3.244V1.999h5.934z\"/>"],
			"objectivecpp": ["0 0 32 32","<path fill=\"#c2c2c2\" d=\"M19.5 24.833a11.24 11.24 0 0 1-5.13 1.009a8.37 8.37 0 0 1-6.492-2.576A9.75 9.75 0 0 1 5.512 16.4a10.4 10.4 0 0 1 2.659-7.406a9.02 9.02 0 0 1 6.9-2.841a12.2 12.2 0 0 1 4.43.7v4.129a7.5 7.5 0 0 0-4.108-1.142a5.28 5.28 0 0 0-4.075 1.685A6.48 6.48 0 0 0 9.766 16.1a6.37 6.37 0 0 0 1.464 4.4a5.02 5.02 0 0 0 3.941 1.639a8.03 8.03 0 0 0 4.329-1.223Z\"/><path fill=\"#c2c2c2\" d=\"M16.572 15.081V13.24h1.841v1.841h1.84v1.84h-1.84v1.841h-1.841v-1.841h-1.839V15.08zm6.44 0V13.24h1.841v1.841h1.84v1.84h-1.84v1.841h-1.841v-1.841h-1.839V15.08zM2.035 30V2.001h5.933v2.227H4.725v23.545h3.243V30z\"/><path fill=\"#c2c2c2\" d=\"M29.965 29.999h-5.933v-2.228h3.243V4.227h-3.243V2h5.933z\"/>"],
			"ocaml": ["0 0 32 32","<defs><linearGradient id=\"gp-icon-ocaml-SVGPtfwib2x\" x2=\"0\" y1=\"21\" y2=\"28\" gradientUnits=\"userSpaceOnUse\"><stop stop-color=\"#f29104\"/><stop offset=\"1\" stop-color=\"#ec6813\"/></linearGradient><linearGradient id=\"gp-icon-ocaml-SVGivS4wdFk\" y1=\"4\" y2=\"28\" href=\"#gp-icon-ocaml-SVGPtfwib2x\"/><linearGradient id=\"gp-icon-ocaml-SVGKLCOoctY\" y1=\"19\" y2=\"28\" href=\"#gp-icon-ocaml-SVGPtfwib2x\"/></defs><path fill=\"#fff\" d=\"M16.57 25.25a4 4 0 0 0-.04-.71c-.06-.2-.2-.2-.3-.38a3.5 3.5 0 0 1-.53-1.47c-.02-.45-.2-.9-.22-1.34v-.7l-.04-.3l-.04-.18l.06-.14a3 3 0 0 1 .65-.04l.77.02a8 8 0 0 0 1.53-.06a3.7 3.7 0 0 0 1.95-.85a5 5 0 0 0 1.54-2c.18-.4.18-1.1.55-1.4c.44-.38 1.19-.34 1.7-.58a1.2 1.2 0 0 1 .8-.14c.22.04.63.32.73-.06c-.08-.04-.1-.14-.14-.18c.42-.03 0-1-.15-1.2a2 2 0 0 0-1.14-.54a3.5 3.5 0 0 0-1.54-.22c-.88.18-.82-.33-1.34-.33c-.63 0-1.73.04-1.93.63a2 2 0 0 1-.33.5c-.14.19 0 .37-.04.58c-.08.22-.18.99-.28 1.26c-.18.46-.39 1.03-.79 1.03a3 3 0 0 1-1.43-.08l-.95-.34c-1.02-.43-1.2-.9-1.2-.9a3 3 0 0 1-.5-.87c-.13-.41-.32-.77-.4-1s-.3-.6-.45-1a3 3 0 0 0-.71-1.05c-.32-.27-.61-.73-1.26-.6a1.6 1.6 0 0 0-.87.33c-.22.17-.3.57-.5.88c-.11.18-.31.7-.5 1.16a2 2 0 0 1-.34.65c-.12.08-.25.2-.41.14a1 1 0 0 1-.32-.2a5 5 0 0 1-.7-1.12a11 11 0 0 0-.8-1.24a1 1 0 0 0-.98-.55c-1.02 0-1.1.57-1.56 1.42a6 6 0 0 1-.67 1.4c-.23.25-.94 1.34-1.45 1.5v7.6l.1-.24c.2-.42.65-.81.9-1.23a4 4 0 0 0 .38-.7a4 4 0 0 1 .24-.72a.8.8 0 0 1 .57-.33c.35-.06.65.5 1.08.71c.2.08 1.06.4 1.32.45q.66.16 1.34.28c.2 0 .45.1.7.1a7 7 0 0 1 1.09.1a2.3 2.3 0 0 0-.8 1.22c-.17.43-.28.93-.48 1.34c-.22.47-.67.67-.6 1.22a3 3 0 0 1 .01.69a4 4 0 0 1-.22.69c-.1.3-.2 1.36-.35 1.67l.9-.12a11 11 0 0 0 .22-1.32a4 4 0 0 1 .73-1.28c.33-.38.31-.85.51-1.3a13 13 0 0 1 .77-1.3c.49-.81.81-1.81 1.85-2.03a3 3 0 0 1 1.02.7a5 5 0 0 1 .89 1.1a13 13 0 0 1 .89 2.69a1.2 1.2 0 0 0 .39.7a6 6 0 0 1 .43.74c.08.17.2.57.3.78a6 6 0 0 1 .32.83l.84-.02h.03v-.02a10 10 0 0 1-.8-2.73\"/><path fill=\"url(#gp-icon-ocaml-SVGPtfwib2x)\" d=\"M16.22 27.24c-.1-.2-.22-.61-.3-.8a6 6 0 0 0-.43-.73a1 1 0 0 1-.4-.7a13 13 0 0 0-.89-2.68a5 5 0 0 0-.88-1.1a3 3 0 0 0-1.02-.7c-1.05.2-1.37 1.21-1.86 2.02a13 13 0 0 0-.77 1.3c-.2.43-.17.92-.5 1.3a3.4 3.4 0 0 0-.74 1.28c-.04.1-.11 1.08-.21 1.32l1.54-.1c1.43.1 1.02.65 3.25.53l3.52-.12a6 6 0 0 0-.31-.82\"/><path fill=\"url(#gp-icon-ocaml-SVGivS4wdFk)\" d=\"M26.46 3.8H5.54a3.5 3.5 0 0 0-3.52 3.53v7.68c.51-.18 1.22-1.26 1.46-1.52a6 6 0 0 0 .67-1.4c.45-.83.53-1.42 1.55-1.42a1 1 0 0 1 .99.55a10 10 0 0 1 .79 1.24a5 5 0 0 0 .7 1.13l.31.2c.16.06.3-.06.42-.14a2 2 0 0 0 .34-.65c.2-.45.39-.96.5-1.16c.2-.32.28-.71.5-.89a1.6 1.6 0 0 1 .87-.31c.65-.14.94.31 1.26.59a3 3 0 0 1 .7 1.06c.17.4.36.77.46.98a9 9 0 0 1 .4 1a4 4 0 0 0 .5.87s.18.47 1.2.91a9 9 0 0 0 .95.33a3 3 0 0 0 1.44.08c.4 0 .6-.57.79-1.02c.1-.28.21-1.05.27-1.26s-.1-.37.04-.57c.16-.22.26-.24.33-.51c.2-.6 1.3-.63 1.93-.63c.53 0 .46.5 1.34.33a3 3 0 0 1 1.54.22a2 2 0 0 1 1.14.55c.16.2.57 1.16.16 1.2c.04.04.08.14.14.18c-.1.37-.5.1-.73.05a1.2 1.2 0 0 0-.81.14c-.51.21-1.24.2-1.7.57c-.37.32-.37 1-.54 1.4a5 5 0 0 1-1.54 2.01a4 4 0 0 1-1.95.85a8 8 0 0 1-1.53.06l-.77-.02c-.16 0-.67-.02-.65.04l-.06.13l.04.2l.04.32q-.02.32 0 .67c.02.45.2.86.21 1.34a3 3 0 0 0 .53 1.47c.1.16.24.18.3.37a4 4 0 0 1 .04.72a10 10 0 0 0 .83 2.76v.01c.51-.08 1.04-.27 1.71-.37c1.24-.18 2.96-.1 4.06-.2c2.8-.26 4.31 1.14 6.81.57V7.33a3.55 3.55 0 0 0-3.54-3.53\"/><path fill=\"url(#gp-icon-ocaml-SVGKLCOoctY)\" d=\"M8.48 23.57c.2-.43.31-.9.47-1.34a2.3 2.3 0 0 1 .81-1.22a7 7 0 0 0-1.1-.1l-.7-.1l-1.33-.27a14 14 0 0 1-1.32-.46c-.45-.2-.75-.76-1.08-.7a.8.8 0 0 0-.57.34a4 4 0 0 0-.24.7c-.1.24-.26.47-.37.7a12 12 0 0 0-.93 1.2l-.1.3v4.75a5 5 0 0 1 .73.16a9 9 0 0 0 4.37.36l.18-.02c.14-.32.25-1.36.35-1.68a6 6 0 0 0 .22-.69a3 3 0 0 0-.02-.7c-.04-.56.41-.75.63-1.23\"/>"],
			"org": ["0 0 32 32","<defs><g id=\"gp-icon-org-SVGZxbl8dlt\"><g stroke=\"#000\"><g stroke-width=\".52\"><use href=\"#gp-icon-org-SVGN2DCIfMF\"/><use href=\"#gp-icon-org-SVGEYWwdctG\"/><use href=\"#gp-icon-org-SVGrRP46gTu\"/><use href=\"#gp-icon-org-SVGP1Tvve1Q\"/></g><g stroke-width=\".09\"><path id=\"gp-icon-org-SVGN2DCIfMF\" fill=\"#7a9\" d=\"M5.62 22.6s1.74 6.26 8.07 4.28a9.9 9.9 0 0 1 10.16 2.69c.6.6-1.52-5.18-6-7.77c-2.64-1.44-.98-3.93-.79-4.8a2.54 2.54 0 0 0 3.66-.8c1.39.37 2.32-.25 3.5.19c.73.32 3.8.12 2.65-1.58c.71-.47.79-.32 1.15-1.03a1.2 1.2 0 0 0-.38-1.27c-.04-.55-.5-.76-1.04-.37a23 23 0 0 0-3.1-.17a7 7 0 0 1-2.42-.9c.16-.2.08-.67-.95-.7a7 7 0 0 0-1.6-.56a.5.5 0 0 1-.52-.44a1.9 1.9 0 0 1-.68-1.63c0-.57-1.05.05-1.05 1.17a1.35 1.35 0 0 1-1 1.35a1.7 1.7 0 0 1-.51-1.03c-.1-.66-.85-1.66-1.22-.43a8 8 0 0 0-.72 2.3c-.2 1.3-.1 1.4-.1 1.4l-5.65 4Z\"/><path id=\"gp-icon-org-SVGEYWwdctG\" fill=\"#a04d32\" d=\"M14.9 16.5c0-.6-.27-1.22-1.22-2.5a4 4 0 0 1-.56-1.1a3.8 3.8 0 0 1-.1-2.98c-.46.28-.62 1.16-2.27 1.71a10 10 0 0 1-2.25.42c-1.66.13-4.84 3-5.05 5.74a10 10 0 0 0 .62 3.86l.04.1l.15.35a4 4 0 0 0 1.38 1.72a4 4 0 0 0 .97.57a2.3 2.3 0 0 1-.4-2.14a1 1 0 0 0 .64.83a.9.9 0 0 1 0-.8a3.2 3.2 0 0 0 1.42 1.86a5 5 0 0 1-.65-2.66a8 8 0 0 0 1.83 2.42a6.4 6.4 0 0 1-1.21-3.3a3.5 3.5 0 0 0 1.14 1.14a2.4 2.4 0 0 1-.4-1.46a5 5 0 0 0 2.49 1.4a6 6 0 0 1-2.14-2.19a3 3 0 0 0 1.55.24a2 2 0 0 1-1-1.57a11 11 0 0 0 2.79 2.03a8 8 0 0 1-2-2.81a2 2 0 0 0 1.06.26a3.3 3.3 0 0 1-.73-1.6a3.5 3.5 0 0 0 1.24 1.23a2.4 2.4 0 0 1-.1-2.1a3.2 3.2 0 0 1 1.2 1.62a3.6 3.6 0 0 0-.32-1.83c.38.1.83.58 1.42 1.72a6 6 0 0 0-.72-2.03c.52.6 1.3 2.2 1.18 1.88Z\"/><path id=\"gp-icon-org-SVGrRP46gTu\" fill=\"#796958\" d=\"M17.7 9.75s0 1.3 1.2.45c.62.02.35-.67.35-.67a.7.7 0 0 0 .32-.99c.53.02.45-.82.38-1.1a.76.76 0 0 0 .3-1.07c.51-.11.52-.71.48-1.13c.52-.03.45-.95.45-1.14c.45-.3.35-.68.42-1.14c.28-.56-.1-.72-.36-.12c-.3.52-.66.75-.65 1.13c.13.22-.98.54-.63 1.22c-.25.3-.83.7-.62 1.17c-.1.23-.85.77-.53 1.28c-.7.46-.66.58-.51 1c-.37.24-.77.7-.57 1.1Z\"/><path id=\"gp-icon-org-SVGP1Tvve1Q\" fill=\"#a04d32\" d=\"M17.75 9.77a.3.3 0 0 1-.07-.3s.07-.7-2.83-.02c-.2.12.42.82.42.82s.07.03.18-.08c.04.2.14.7.04.8a.7.7 0 0 0 .29-.72a1.1 1.1 0 0 1 .81.66a.8.8 0 0 0-.07-.72a1.5 1.5 0 0 1 .93.54a1 1 0 0 0 0-.5a1.5 1.5 0 0 1 .65.51a1.4 1.4 0 0 0-.36-.99Z\"/></g></g><g fill=\"#314b49\"><path stroke=\"#314b49\" stroke-linecap=\"round\" stroke-linejoin=\"round\" stroke-width=\".13\" d=\"M19.1 11.95c.26-.1.15-.08.2-.1a5.5 5.5 0 0 1-2.49-.2c.1 0 .45.2.5.2c.03.12.01.25.5.47a1.5 1.5 0 0 0 1.2-.1c0-.3 0-.2.1-.3\"/><path stroke=\"#314b49\" stroke-width=\".09\" d=\"M24.7 15.27c-.5-.37-.84-.05-1.12-.07a2.7 2.7 0 0 1 1.43-.36c.44 0 .67.38.97.38a2 2 0 0 0 .9-.4c-.18.13.07.29-.1.51a.8.8 0 0 1-.46.35a1.3 1.3 0 0 1-1.62-.4Z\"/><path d=\"M14.03 8.69a3.5 3.5 0 0 0 .06 2.65c.63 1.28.08-1.18.8-.72c.6.07-.4-.55-.34-1.35c-.04-.5-.3-.9-.5-.6m11.15 4.6c0 .2-.24.34-.53.34c.62-.2-.03-.8-.53-.35c0-.2.2-.35.5-.35s.56.16.56.35m-.9-.46c.66-.03 1.1.07.96.56c.1-.2.23-.5-.18-.6a1 1 0 0 0-.8.05\"/></g><path fill=\"#fff\" d=\"M20.82 3.64a1 1 0 0 0-.13.37c0 .14.4.1.5-.04c-.27 0-.5.05-.37-.33m-.74 1.08a.4.4 0 0 0-.03.4c.07.17.5.17.6.03c-.26 0-.7-.05-.57-.43m-.54 1.12a.5.5 0 0 0-.09.45c0 .14.5.17.63.03c-.3 0-.64-.08-.54-.48m-.53 1.24a.4.4 0 0 0-.03.51a.8.8 0 0 0 .77-.12c-.27 0-.84 0-.74-.39m-.52 1a.4.4 0 0 0 0 .57a1 1 0 0 0 .92-.1c-.3 0-1.05-.24-.92-.47m-.55 1.17a.4.4 0 0 0-.03.5a1.7 1.7 0 0 0 1.18-.16c-.3 0-1.25.05-1.15-.34\"/><path d=\"M14.97 14.57s1.17 2.35 3.05 2.42s1.9-.47 1.9-.47a5.6 5.6 0 0 1-4.95-1.95m.54 1.33a3 3 0 0 0 1.34 1.1s-1.3 1.9-.6 3.5s2.25 1.9 4.02 3.66a24 24 0 0 1 3 4.33s-3.1-2.46-5.1-2.33a8 8 0 0 0-1.86-3.05c-1.95-1.95-2.8-4.5-.8-7.2\" opacity=\".26\"/><path fill=\"#fff\" d=\"M12.26 11.15a6.8 6.8 0 0 1-4.2 1.4c-3 1.17-4.8 4.63-4.16 7a17 17 0 0 0 .7 2.5c-.18-1.05-.27-2 .15-2.38a.8.8 0 0 0 .8.43a1 1 0 0 1 0-1.25a.7.7 0 0 0 .77.24a.9.9 0 0 1 0-1.26a3 3 0 0 0 1.33 1.7a3.2 3.2 0 0 1-.5-2.28a.7.7 0 0 0 .65 0a.7.7 0 0 1 0-.82a3 3 0 0 0 1.64.78a3 3 0 0 1-1.17-1.64a.9.9 0 0 1 .9-.4c-.3-.2-.25-.4 0-.7a2 2 0 0 0 1.1.2c-.46-.3-1.43-.87 2-3.52\" opacity=\".18\"/><path fill=\"#fff\" d=\"M16.86 7.9c.2-.2.2-.1.15 0a1.5 1.5 0 0 0 .14 1.1l-.67.03a1.5 1.5 0 0 1 .4-1.15\" opacity=\".27\"/></g></defs><use href=\"#gp-icon-org-SVGZxbl8dlt\" transform=\"translate(.06 -.2)scale(1.01)\"/>"],
			"package": ["0 0 32 32","<path fill=\"#f2e6c9\" d=\"M7.61 3.093c2.078-.019 4.159 0 6.238-.008c-.493 2.123-.966 4.252-1.457 6.376H2.9c-.3 0-.6.01-.9-.012c1.864-2.124 3.749-4.23 5.61-6.356m10.553-.007h6.22C26.251 5.212 28.137 7.32 30 9.449c-1.2.025-2.4 0-3.6.011h-6.795c-.472-2.127-.976-4.246-1.442-6.374\"/><path fill=\"#efc75e\" d=\"M13.848 3.086h4.315c.466 2.128.969 4.247 1.444 6.373h-7.216c.491-2.122.964-4.25 1.457-6.373\"/><path fill=\"#e7bf55\" d=\"M2 9.448c.3.022.6.011.9.012h9.491q-.002 3.368.007 6.735a2 2 0 0 0 .256.018h6.743q.1-.002.2-.014c.019-2.247 0-4.494.009-6.741h6.795c1.2-.006 2.4.014 3.6-.011v19.466h-28z\"/><path fill=\"#dbb551\" d=\"M12.391 9.462h7.216c-.008 2.247.011 4.494-.009 6.741a3 3 0 0 1-.2.014h-6.743a2 2 0 0 1-.255-.017c-.014-2.248 0-4.494-.009-6.738\"/><path fill=\"#f2f2f2\" d=\"M4.044 22.581h9.37v3.608h-9.37z\"/>"],
			"patch": ["0 0 32 32","<defs><clipPath id=\"gp-icon-patch-SVGTybqRcsL\"><path id=\"gp-icon-patch-SVGerj2RdDE\" d=\"M27.71 6.72c-1.43-1.7-3.07-2.65-3.84-2.24L2.82 22.11a1 1 0 0 0-.23.9l-.03.08a5 5 0 0 0 .66 1.78l.26.43a11 11 0 0 0 .8 1.11a6.2 6.2 0 0 0 3.27 2.33l.29.01a1 1 0 0 0 .4-.15l20.94-17.57c.4-.33.3-1.13-.09-2.08l-.23-.45a10 10 0 0 0-1.15-1.77z\"/></clipPath><clipPath id=\"gp-icon-patch-SVGMJZC5cyt\"><path id=\"gp-icon-patch-SVGDiWiZyiK\" d=\"m20.19 12.83l.22.27c1.02 1.22 1.58 2.43 1.25 2.7l-6.43 5.41c-.33.28-1.43-.48-2.45-1.7l-.22-.28c-1.03-1.21-1.59-2.42-1.26-2.7l6.44-5.4c.33-.28 1.42.48 2.45 1.7\"/></clipPath><mask id=\"gp-icon-patch-SVGaovfIbgb\"><path fill=\"#fff\" d=\"M0 0h32v32H0z\"/><g stroke=\"#000\" stroke-linecap=\"round\" stroke-width=\".37\"><path id=\"gp-icon-patch-SVG3uB5CbSb\" fill=\"#000\" d=\"M28.1 7.88h0m-.87-.65h0m-.88-.68h0m-.88-.7h0m-.87-.67h0m4.01 4.8h0m-.87-.7h0m-.88-.68h0m-.88-.69h0m-.87-.68h0m3.3 3.95h0m-4.18-4.63h0m3.29 3.98h0m-4.16-4.67h0m3.16 3.95h0m-.88-.68h0m-.89-.68h0m-.87-.7h0m3.24 3.98h0m-4.1-4.64h0m3.23 3.96h0m-4.1-4.65h0m3.23 3.97h0m-.88-.7h0M23.63 9h0m-.88-.68h0m-.88-.7h0m3.97 4.87h0m-.87-.7h0m-.89-.67h0m-.87-.7h0m-.87-.68h0m-.88-.66h0m-.88-.7h0m3.96 4.86h0m-.88-.68h0m-.87-.7h0m-.88-.68h0m-.88-.69h0m-.86-.68h0m4.04 4.92h0m-4.94-5.61h0m4.06 4.92h0m-.88-.68h0m-.88-.68h0m-.88-.7h0m-.88-.67h0m-.87-.68h0m3.96 4.85h0m-4.83-5.54h0m3.96 4.88h0m-.88-.71h0m-.88-.68h0m-2.63-2.03h0m4.02 4.77h0m-1.24.52h0m-4.02-4.63h0m3.73 5.84h0m-4.96-5.32h0m-.29 1.21h0m3.96 4.87h0m-4.85-5.56h0m-.4 1.43h0m3.96 4.88h0M12.3 15.3h0m4.03 4.92h0m-.42 1.44h0m-4.83-5.54h0m3.95 4.86h0m-2.63-2.06h0m-.87-.68h0m-.88-.68h0m4.02 4.79h0M9.8 16.88h0m4 4.78h0m-.88-.68h0m-.87-.68h0m-.88-.7h0m-.88-.67h0m3.16 3.94h0m-4.03-4.63h0m3.15 3.94h0m-.88-.68h0m-.87-.69h0m-.89-.68h0m3.26 3.94h0m-4.13-4.63h0m3.25 3.93h0m-4.12-4.62h0m3.25 3.94h0m-.86-.69h0m-.87-.69h0m-.89-.68h0m-.87-.69h0m3.96 4.86h0m-4.84-5.55h0m3.96 4.87h0m-.87-.7h0m-.89-.65h0m-.87-.69h0m-.87-.68h0m-.89-.69h0m3.97 4.86h0M5.77 20h0m3.96 4.87h0m-.88-.68h0m-.87-.69h0m-.88-.69h0m-.87-.68h0m-.88-.68h0m4.05 4.91h0m-.89-.68h0M7.64 25h0m-.88-.69h0m-.86-.65h0m-.89-.74h0m-.87-.65h0m3.96 4.85h0m-.88-.68h0m-.87-.69h0m-.88-.68h0m-.88-.69h0m-.87-.7h0m3.13 4.12h0m-.87-.68h0m-.85-.67h0m-.9-.7h0M23.57 4.47h0m-2.6 2.45h0m-1.27.73h0m-2.92 3.07h0m-1.29.68h0m-2.81 2.47h0m-1.26.71h0M8.59 17.6h0m-4.15 3.18h0m-1.19.82h0m-.41 1.43h0m.53 2.1h0m4.38 3.38h0m1.23-.68h0m1.31-.76h0m4.07-3.53h0m2.87-2.62h0m1.23-.85h0m2.83-2.73h0m1.24-.46h0m2.86-3h0m1.36-.73h0m2.28-4.49h0\"/></g></mask><g id=\"gp-icon-patch-SVGeS3jpyPs\"><g stroke=\"#925e4b\" stroke-linecap=\"round\" mask=\"url(#gp-icon-patch-SVGaovfIbgb)\"><use fill=\"#db9275\" stroke-linejoin=\"round\" stroke-width=\".19\" href=\"#gp-icon-patch-SVGerj2RdDE\"/><use stroke-width=\".75\" clip-path=\"url(#gp-icon-patch-SVGTybqRcsL)\" href=\"#gp-icon-patch-SVG3uB5CbSb\"/></g><use fill=\"#c47f67\" href=\"#gp-icon-patch-SVGDiWiZyiK\"/><path stroke=\"#bd7a62\" stroke-linecap=\"round\" stroke-width=\".56\" d=\"M20.29 13.4h0m.9.67h0m-1.77-1.33h0m-.87-.7h0m-.89-.7h0m3.15 4.15h0m-.88-.72h0m-.86-.68h0m-.89-.68h0m-.87-.7h0m3.14 3.97h0m-4.05-4.65h0M19.58 16h0m-.87-.69h0m-.87-.68h0m-.89-.68h0m-.87-.7h0m3.2 3.92h0m-.88-.65h0m-.87-.68h0m-.87-.68h0m-.89-.7h0m-.86-.68h0m3.08 4.18h0m-.87-.68h0m-.88-.68h0m-.88-.7h0m-.87-.68h0m-.91-.69h0m3.11 4.22h0m-.88-.73h0m-.87-.68h0m-.87-.68h0m-.88-.69h0m3.19 4.25h0m-.9-.69h0m-.88-.68h0m-.87-.69h0m-.88-.68h0m-.88-.68h0m3.09 4.15h0m-.88-.66h0m-.87-.69h0m-.9-.69h0\" clip-path=\"url(#gp-icon-patch-SVGMJZC5cyt)\"/><path fill=\"#a76c58\" d=\"M17.79 11.4q-.2-.06-.32 0l-6.2 5.2c-.32.28.24 1.5 1.28 2.73a5 5 0 0 0 2.2 1.75a7 7 0 0 1-1.98-1.7c-1.04-1.23-1.6-2.44-1.27-2.72z\"/><path fill=\"#d7a08e\" d=\"M15.2 20.99q.2.06.31-.01l6.2-5.2c.33-.28-.24-1.5-1.27-2.73a5 5 0 0 0-2.21-1.74A7 7 0 0 1 20.2 13c1.04 1.23 1.6 2.44 1.27 2.72z\"/></g></defs><use href=\"#gp-icon-patch-SVGeS3jpyPs\" transform=\"translate(-.54 -1.13)scale(1.034)\"/>"],
			"pdf": ["0 0 32 32","<defs><linearGradient id=\"gp-icon-pdf-SVG9537fbaQ\" x1=\"14.65\" x2=\"21.72\" y1=\"23.04\" y2=\"10.26\" gradientUnits=\"userSpaceOnUse\"><stop stop-color=\"#fff\"/><stop offset=\"1\" stop-color=\"#e1e1e1\"/></linearGradient><linearGradient id=\"gp-icon-pdf-SVGg2DW1OnA\" x1=\"23.56\" x2=\"24.64\" y1=\"7.73\" y2=\"6.73\" gradientUnits=\"userSpaceOnUse\"><stop stop-color=\"#fff\"/><stop offset=\"1\" stop-color=\"#c8c8c8\"/></linearGradient><linearGradient id=\"gp-icon-pdf-SVGA6asEvgQ\" x1=\"14.06\" x2=\"10.71\" y1=\"13.03\" y2=\"2.71\" gradientUnits=\"userSpaceOnUse\"><stop offset=\".13\" stop-color=\"#8a0000\"/><stop offset=\".4\" stop-color=\"#a00000\"/><stop offset=\".87\" stop-color=\"#fa0000\"/></linearGradient><linearGradient id=\"gp-icon-pdf-SVG6NOIecvj\" x1=\"14.2\" x2=\"10.58\" y1=\"13.44\" y2=\"2.3\" gradientUnits=\"userSpaceOnUse\"><stop offset=\".32\" stop-color=\"#5e0000\"/><stop offset=\".62\" stop-color=\"#ae0000\"/><stop offset=\"1\" stop-color=\"#e70000\"/></linearGradient><filter id=\"gp-icon-pdf-SVGjgGxNdVJ\" width=\"120%\" height=\"120%\" x=\"-10%\" y=\"-10%\"><feGaussianBlur stdDeviation=\".2\"/></filter><filter id=\"gp-icon-pdf-SVGglLFcesn\" width=\"140%\" height=\"140%\" x=\"-20%\" y=\"-20%\"><feGaussianBlur stdDeviation=\".25\"/></filter><filter id=\"gp-icon-pdf-SVGhfK2nbdZ\" width=\"120%\" height=\"140%\" x=\"-10%\" y=\"-20%\"><feGaussianBlur stdDeviation=\".08\"/></filter><path id=\"gp-icon-pdf-SVGAG7jueUq\" fill=\"#000\" d=\"M9.06 3.16h11.6a32 32 0 0 1 7.53 7.54v17.84H9.06Z\"/><path id=\"gp-icon-pdf-SVGDE1XGddX\" fill=\"#000\" d=\"M20.66 3.16a32 32 0 0 1 7.5 7.5a6.8 6.8 0 0 0-5.3-2a6 6 0 0 0-2.2-5.5\"/><g id=\"gp-icon-pdf-SVG1obJtboh\"><use stroke=\"#000\" stroke-width=\".3\" filter=\"url(#gp-icon-pdf-SVGjgGxNdVJ)\" href=\"#gp-icon-pdf-SVGAG7jueUq\" opacity=\".6\" transform=\"translate(.03 .3)\"/><g stroke=\"#c8c8c8\" stroke-width=\".5\"><use fill=\"url(#gp-icon-pdf-SVG9537fbaQ)\" href=\"#gp-icon-pdf-SVGAG7jueUq\"/><use stroke=\"none\" filter=\"url(#gp-icon-pdf-SVGglLFcesn)\" href=\"#gp-icon-pdf-SVGDE1XGddX\" opacity=\".75\" transform=\"matrix(.8026 0 0 .831 5 1.36)\"/><use fill=\"url(#gp-icon-pdf-SVGg2DW1OnA)\" href=\"#gp-icon-pdf-SVGDE1XGddX\"/></g><path fill=\"#c8c8c8\" d=\"M3.34 4.5h18.1v6.7H3.34z\"/><path fill=\"#f91d0a\" d=\"M15.82 19.86c.47-.92 1-1.95 1.42-2.98l.17-.4c-.56-2.12-.89-3.81-.6-4.9a.8.8 0 0 1 .77-.46h.26c.48 0 .7.6.73.85a4 4 0 0 1-.14 1.07a3 3 0 0 0-.16-1.1q-.31-.66-.56-.74a.5.5 0 0 0-.2.4a6 6 0 0 0-.08.95a11 11 0 0 0 .44 2.72l.14-.44l.43-1.69s-.1 1.96-.23 2.55l-.09.37a8.6 8.6 0 0 0 2.14 3.35a7 7 0 0 0 1.24.86a17 17 0 0 1 2.52-.2a3 3 0 0 1 1.93.44a.7.7 0 0 1 .22.49l-.04.28c0-.05 0-.3-.76-.55a9 9 0 0 0-3.08-.04c1.57.77 3.1 1.15 3.58.92a1 1 0 0 0 .26-.26a3 3 0 0 1-.15.5a1 1 0 0 1-.37.24c-.77.2-2.76-.26-4.49-1.25a37 37 0 0 0-5.77 1.37c-1.67 2.94-2.93 4.28-3.96 3.77l-.37-.2a.4.4 0 0 1-.14-.47c.11-.58.85-1.46 2.32-2.34c.16-.1.86-.47.86-.47s-.52.51-.65.6c-1.17.97-2.03 2.18-2.01 2.65v.04c1-.14 2.5-2.17 4.42-5.94m.6.31l-.92 1.69a25 25 0 0 1 4.97-1.41l-.63-.48a9 9 0 0 1-2.1-2.73a23 23 0 0 1-1.32 2.94\"/><path d=\"M3.54 4.83h17.97v6.35H3.5z\" filter=\"url(#gp-icon-pdf-SVGhfK2nbdZ)\" opacity=\".3\"/><path fill=\"url(#gp-icon-pdf-SVGA6asEvgQ)\" d=\"M3.75 5h17.3v5.8H3.75z\"/><path fill=\"url(#gp-icon-pdf-SVG6NOIecvj)\" d=\"M21.34 11.1H3.44V4.62h17.9Zm-.64-5.84H4.08v5.2H20.7Z\"/><path fill=\"#fff9f9\" d=\"M8.26 5.8h1.26a1.1 1.1 0 0 1 .86.35a1.3 1.3 0 0 1 .3.94a1.4 1.4 0 0 1-.3.94a1.1 1.1 0 0 1-.86.33h-.5V9.7h-.76zm.76.75v1.1h.42a.4.4 0 0 0 .34-.16a.6.6 0 0 0 .12-.4a.6.6 0 0 0-.12-.4a.4.4 0 0 0-.34-.14h-.4m2.93.03v2.37h.3a1 1 0 0 0 .68-.3a1.4 1.4 0 0 0 .24-.89a1.4 1.4 0 0 0-.24-.88a1 1 0 0 0-.7-.3h-.3m-.74-.76h.8a3 3 0 0 1 1 .12a1.3 1.3 0 0 1 .55.43a2 2 0 0 1 .3.61a3 3 0 0 1 .1.8a3 3 0 0 1-.1.77a2 2 0 0 1-.3.6a1.3 1.3 0 0 1-.57.43a3 3 0 0 1-1 .12h-.79V5.8m3.35 0h2.05v.78h-1.29v.72h1.21v.76h-1.21v1.65h-.76z\"/></g></defs><use href=\"#gp-icon-pdf-SVG1obJtboh\" transform=\"translate(-.74 -.9)scale(1.046)\"/>"],
			"perl": ["0 0 32 32","<defs><linearGradient id=\"gp-icon-perl-SVGpZmc8bZQ\" x1=\"244.82\" x2=\"1115.3\" y1=\"-272.52\" y2=\"-272.52\" gradientTransform=\"rotate(66.45 1.83 -12.4)scale(.30955)\" gradientUnits=\"userSpaceOnUse\"><stop offset=\"0\" stop-color=\"#0073a1\"/><stop offset=\"1\" stop-color=\"#003555\"/></linearGradient></defs><path fill=\"#fff\" d=\"M30 16a14 14 0 1 1-28 0a14 14 0 0 1 28 0\"/><path fill=\"url(#gp-icon-perl-SVGpZmc8bZQ)\" d=\"M153.53 15.44a135 135 0 0 0-56.17 11.2C29.14 56.39-2.05 135.79 27.67 204a134.7 134.7 0 0 0 148.03 78.3c2.62-8.36 4.77-17.53 4.77-27.53q0-2.12-.11-4.3s4.81-8.2 8.6-18.9c4.7-13.23 2.21-27.8-5.92-39.32l-1.46-2.05c-47.89 0-71.57-43.43-77.57-69.84c-2.49-10.85-4.5-11.93-11.28-11.93c-12.54 0-21.6-5.2-21.6-5.2c-11.5 5.28-16.67 3.12-15.12-2.38c-5.01-.55-4.9-6.24-1.85-11.48c3.82-6.55 11.64-11 21-11h5c10.35 0 12.48-5.42 23.14-4.27q2.49.25 4.62.79c2.96-3.4 6.31-4.82 10.38-4.54c.63.08 1.03.63.9 1.22l-.98 4.58a4.9 4.9 0 0 0 1.34 4.62c8.6 8.05 13.54 21.8 19.07 34.19c8.96 18.27 30.6 43.65 65.3 11.09c24.39-22.9 39.13-42 63.35-43.87a134.7 134.7 0 0 0-113.77-66.74m-57.2 66.3c-3.56 0-7.1 2.85-5.9 3.36c.27.11.73.19 1.25.24a4.75 4.75 0 0 0 4.67 4.03a4.7 4.7 0 0 0 4.62-4.03a5 5 0 0 0 1.25-.24c1.2-.51-2.34-3.37-5.9-3.37m125.87 129.54a6.7 6.7 0 0 0-6.33 4.7v.04c-4.3 13.82-12.67 31.66-12.67 31.66s-8.33 14.74-13.04 31.26a134 134 0 0 0 14.88-5.26a135 135 0 0 0 26.78-15.6a87 87 0 0 0-4.48-7.91s-2.77-12.28-8.06-25.66a142 142 0 0 0 2.25-6.71l.04-.16c.16-.32.51-.44.91-.44h.04c2.76.44 5.68.87 9.08 1.27q1.55.1 3.16.27c1.3.12 2.56.24 3.86.32c.32 12.42 5.7 24.29 7.07 27.12a135 135 0 0 0 24.78-33.4a165 165 0 0 1-35.14.08q-1.65-.18-3.31-.32q-4.56-.53-8.57-1.18a7 7 0 0 0-1.25-.08\" transform=\"translate(2 2)scale(.09333)\"/>"],
			"photoshop": ["0 0 32 32","<path fill=\"#0c0824\" d=\"M3.167 3.517h25.666v24.966H3.167Z\"/><path fill=\"#31c5f0\" d=\"M3.167 3.517h25.666v24.966H3.167ZM2 29.65h28V2.35H2Zm18.877-16.1c-.922 0-1.237.467-1.237.852c0 .42.21.712 1.447 1.353c1.832.887 2.4 1.738 2.4 2.987c0 1.867-1.423 2.87-3.348 2.87a5.1 5.1 0 0 1-2.392-.5c-.082-.035-.093-.093-.093-.187v-1.717c0-.117.058-.152.14-.093a4.33 4.33 0 0 0 2.345.688c.922 0 1.307-.385 1.307-.91c0-.42-.268-.793-1.447-1.4c-1.657-.793-2.345-1.6-2.345-2.94c0-1.505 1.178-2.753 3.22-2.753a5.4 5.4 0 0 1 2.088.327a.26.26 0 0 1 .117.233v1.6c0 .093-.058.152-.175.117a3.94 3.94 0 0 0-2.03-.525Zm-10.034 1.388c.268.023.478.023.945.023c1.365 0 2.648-.478 2.648-2.333c0-1.482-.922-2.228-2.473-2.228c-.467 0-.91.023-1.12.035Zm-2.077-6.2c0-.082.163-.14.257-.14a70 70 0 0 1 3.01-.058c3.232 0 4.492 1.773 4.492 4.037c0 2.963-2.147 4.235-4.783 4.235c-.443 0-.595-.023-.91-.023v4.48c0 .093-.035.14-.14.14H8.907c-.093 0-.14-.035-.14-.14V8.743Z\"/>"],
			"php": ["0 0 32 32","<defs><radialGradient id=\"gp-icon-php-SVGg0IYsWuh\" cx=\"10.41\" cy=\"11.22\" r=\"18.38\" gradientUnits=\"userSpaceOnUse\"><stop stop-color=\"#fff\"/><stop offset=\".5\" stop-color=\"#4c6b96\"/><stop offset=\"1\" stop-color=\"#231f20\"/></radialGradient></defs><ellipse cx=\"16\" cy=\"16\" fill=\"url(#gp-icon-php-SVGg0IYsWuh)\" rx=\"14\" ry=\"7.37\"/><ellipse cx=\"16\" cy=\"16\" fill=\"#6280b6\" rx=\"13.45\" ry=\"6.82\"/><defs><g id=\"gp-icon-php-SVGQMddac5H\"><path id=\"gp-icon-php-SVG6isrEclI\" d=\"M10.18 13.91a1.7 1.7 0 0 1 1.22.34a1.3 1.3 0 0 1 .14 1.16a2 2 0 0 1-.64 1.22a2.4 2.4 0 0 1-1.45.37h-.98l.6-3.09Zm-3.92 6.21h1.61l.38-1.96h1.4a5 5 0 0 0 1.48-.19a3 3 0 0 0 1.07-.64a3.2 3.2 0 0 0 1-1.8a2.3 2.3 0 0 0-.38-2.05a2.6 2.6 0 0 0-2.03-.74H7.7Z\"/><path d=\"M14.39 10.78h1.6l-.39 1.96h1.42a2.8 2.8 0 0 1 1.85.47a1.6 1.6 0 0 1 .31 1.51l-.67 3.44h-1.62l.63-3.26a1 1 0 0 0-.08-.76a1 1 0 0 0-.8-.2h-1.27l-.82 4.23h-1.6Z\"/><use x=\"12.55\" href=\"#gp-icon-php-SVG6isrEclI\"/></g></defs><use fill=\"#fff\" stroke=\"#fff\" stroke-linejoin=\"round\" stroke-width=\".45\" href=\"#gp-icon-php-SVGQMddac5H\"/><use fill=\"#000004\" href=\"#gp-icon-php-SVGQMddac5H\"/>"],
			"pip": ["0 0 32 32","<defs><linearGradient id=\"gp-icon-pip-SVGZXgnfeoC\" x1=\"17.649\" x2=\"28.104\" y1=\"8.845\" y2=\"19.301\" gradientUnits=\"userSpaceOnUse\"><stop offset=\"0\" stop-color=\"#387eb8\"/><stop offset=\"1\" stop-color=\"#366994\"/></linearGradient><linearGradient id=\"gp-icon-pip-SVGkMfE6b4n\" x1=\"10.011\" x2=\"20.363\" y1=\"22.109\" y2=\"11.758\" gradientTransform=\"matrix(1 0 0 -1 0 32.257)\" gradientUnits=\"userSpaceOnUse\"><stop offset=\"0\" stop-color=\"#ffe052\"/><stop offset=\"1\" stop-color=\"#ffc331\"/></linearGradient><linearGradient id=\"gp-icon-pip-SVGfAyvneeC\" x1=\"-.155\" x2=\"10.301\" y1=\"8.846\" y2=\"19.301\" href=\"#gp-icon-pip-SVGZXgnfeoC\"/></defs><path fill=\"url(#gp-icon-pip-SVGZXgnfeoC)\" d=\"m24.989 7.936l-.028-.009c-5.58 0-5.15 2.794-5.15 2.794v10.605s-.006 2.749 2.562 2.749h.018c2.513 0 2.51-2.747 2.51-2.747V16.52h2.972C30 16.52 30 15.159 30 15.159v-4.913s.333-2.31-5.011-2.31m3.7 2.541a.914.914 0 1 1-.89-.936l-.024.007a.914.914 0 0 1 .914.914z\"/><path fill=\"url(#gp-icon-pip-SVGkMfE6b4n)\" d=\"M16.01 24.073h-.017c-2.561 0-2.561-3.585-2.561-3.585v-8.78s-.007-3.531 2.561-3.524h.018c2.51 0 2.51 3.524 2.51 3.524v8.78s0 3.584-2.511 3.585m.947-2.3a.914.914 0 1 0-.89.937l-.024-.007a.914.914 0 0 0 .914-.914Z\"/><path fill=\"url(#gp-icon-pip-SVGfAyvneeC)\" d=\"m7.186 7.936l-.028-.012c-5.58 0-5.15 2.794-5.15 2.794v10.608s-.008 2.75 2.56 2.75h.018c2.513 0 2.51-2.747 2.51-2.747V16.52h2.971c2.129 0 2.124-1.361 2.124-1.361v-4.913s.335-2.31-5.005-2.31m3.7 2.541A.914.914 0 1 1 10 9.54l-.024.007a.914.914 0 0 1 .914.914v.015Z\"/>"],
			"pnpm": ["0 0 32 32","<path fill=\"#f9ad00\" d=\"M30 10.75h-8.749V2H30Zm-9.626 0h-8.75V2h8.75Zm-9.625 0H2V2h8.749ZM30 20.375h-8.749v-8.75H30Z\"/><path fill=\"#fff\" d=\"M20.374 20.375h-8.75v-8.75h8.75Zm0 9.625h-8.75v-8.75h8.75ZM30 30h-8.749v-8.75H30Zm-19.251 0H2v-8.75h8.749Z\"/>"],
			"poetry": ["0 0 32 32","<defs><radialGradient id=\"gp-icon-poetry-SVG4bG21b9S\" cx=\"24\" cy=\"34\" r=\"28\" gradientUnits=\"userSpaceOnUse\"><stop stop-color=\"#6877ec\"/><stop offset=\"1\" stop-color=\"#4352b9\"/></radialGradient><radialGradient id=\"gp-icon-poetry-SVGWJC2pbFT\" cx=\"5\" cy=\"1\" r=\"37\" href=\"#gp-icon-poetry-SVG4bG21b9S\"><stop stop-color=\"#00d5ff\"/><stop offset=\"1\" stop-color=\"#0080c5\"/></radialGradient><radialGradient id=\"gp-icon-poetry-SVGFVBp5Xos\" cx=\"15\" cy=\"0\" r=\"22\" href=\"#gp-icon-poetry-SVG4bG21b9S\"><stop stop-color=\"#fff\"/><stop offset=\"1\"/></radialGradient><linearGradient id=\"gp-icon-poetry-SVGJFIrrOsO\" x1=\"6\" x2=\"16\" y1=\"5\" y2=\"27\" gradientUnits=\"userSpaceOnUse\"><stop stop-color=\"#294ca7\"/><stop offset=\"1\" stop-color=\"#fff\"/></linearGradient><linearGradient id=\"gp-icon-poetry-SVGjGS3GdIm\" x1=\"-9\" x2=\"25\" y1=\"-5\" y2=\"34\" href=\"#gp-icon-poetry-SVGJFIrrOsO\"><stop stop-color=\"#6877ec\"/><stop offset=\"1\" stop-color=\"#fff\"/></linearGradient><linearGradient id=\"gp-icon-poetry-SVGGeJBfelr\" x1=\"-5\" x2=\"25\" y1=\"-12\" y2=\"23\" href=\"#gp-icon-poetry-SVGJFIrrOsO\"><stop stop-color=\"#8397cc\"/><stop offset=\".7\" stop-color=\"#e2e6f3\"/><stop offset=\"1\" stop-color=\"#fff\"/></linearGradient></defs><g fill=\"url(#gp-icon-poetry-SVG4bG21b9S)\"><path id=\"gp-icon-poetry-SVGNZtP6byK\" d=\"M10.49 30a28 28 0 0 0 14.32-7.82L5 2v22.4z\"/></g><path fill=\"url(#gp-icon-poetry-SVGWJC2pbFT)\" d=\"M5 24.4c12.15 0 22-10.02 22-22.4H5z\"/><path fill=\"url(#gp-icon-poetry-SVGJFIrrOsO)\" d=\"m5 24.4l.85.87c6-.2 11.4-2.8 15.3-6.8l-.6-.6a22 22 0 0 1-7.13 4.84A22 22 0 0 1 5 24.4\"/><use fill=\"url(#gp-icon-poetry-SVGjGS3GdIm)\" href=\"#gp-icon-poetry-SVGNZtP6byK\"/><path fill=\"url(#gp-icon-poetry-SVGGeJBfelr)\" d=\"M24.81 22.18L5 2l18 21.86a29 29 0 0 0 1.81-1.68\"/><path fill=\"url(#gp-icon-poetry-SVGFVBp5Xos)\" d=\"m5 2l15.56 15.85l.4-.43z\"/>"],
			"powerpoint": ["0 0 32 32","<defs><linearGradient id=\"gp-icon-powerpoint-SVGNTQfxeQw\" x1=\"4.494\" x2=\"13.832\" y1=\"-1748.086\" y2=\"-1731.914\" gradientTransform=\"translate(0 1756)\" gradientUnits=\"userSpaceOnUse\"><stop offset=\"0\" stop-color=\"#ca4c28\"/><stop offset=\".5\" stop-color=\"#c5401e\"/><stop offset=\"1\" stop-color=\"#b62f14\"/></linearGradient></defs><path fill=\"#ed6c47\" d=\"M18.93 17.3L16.977 3h-.146A12.9 12.9 0 0 0 3.953 15.854V16Z\"/><path fill=\"#ff8f6b\" d=\"M17.123 3h-.146v13l6.511 2.6L30 16v-.146A12.9 12.9 0 0 0 17.123 3\"/><path fill=\"#d35230\" d=\"M30 16v.143A12.905 12.905 0 0 1 17.12 29h-.287a12.907 12.907 0 0 1-12.88-12.857V16Z\"/><path d=\"M17.628 9.389V23.26a1.2 1.2 0 0 1-.742 1.1a1.2 1.2 0 0 1-.45.091H7.027a10 10 0 0 1-.521-.65a12.74 12.74 0 0 1-2.553-7.657v-.286A12.7 12.7 0 0 1 6.05 8.85a9 9 0 0 1 .456-.65h9.93a1.2 1.2 0 0 1 1.192 1.189\" opacity=\".1\"/><path d=\"M16.977 10.04v13.871a1.2 1.2 0 0 1-.091.448a1.2 1.2 0 0 1-1.1.741H7.62q-.309-.314-.593-.65a10 10 0 0 1-.521-.65a12.74 12.74 0 0 1-2.553-7.657v-.286A12.7 12.7 0 0 1 6.05 8.85h9.735a1.2 1.2 0 0 1 1.192 1.19\" opacity=\".2\"/><path d=\"M16.977 10.04v12.571a1.2 1.2 0 0 1-1.192 1.189H6.506a12.74 12.74 0 0 1-2.553-7.657v-.286A12.7 12.7 0 0 1 6.05 8.85h9.735a1.2 1.2 0 0 1 1.192 1.19\" opacity=\".2\"/><path d=\"M16.326 10.04v12.571a1.2 1.2 0 0 1-1.192 1.189H6.506a12.74 12.74 0 0 1-2.553-7.657v-.286A12.7 12.7 0 0 1 6.05 8.85h9.084a1.2 1.2 0 0 1 1.192 1.19\" opacity=\".2\"/><path fill=\"url(#gp-icon-powerpoint-SVGNTQfxeQw)\" d=\"M3.194 8.85h11.938a1.193 1.193 0 0 1 1.194 1.191v11.918a1.193 1.193 0 0 1-1.194 1.191H3.194A1.19 1.19 0 0 1 2 21.959V10.041A1.19 1.19 0 0 1 3.194 8.85\"/><path fill=\"#fff\" d=\"M9.293 12.028a3.3 3.3 0 0 1 2.174.636a2.27 2.27 0 0 1 .756 1.841a2.56 2.56 0 0 1-.373 1.376a2.5 2.5 0 0 1-1.059.935a3.6 3.6 0 0 1-1.591.334H7.687v2.8H6.141v-7.922ZM7.686 15.94h1.331a1.74 1.74 0 0 0 1.177-.351a1.3 1.3 0 0 0 .4-1.025q0-1.309-1.525-1.31H7.686z\"/>"],
			"powershell": ["0 0 32 32","<defs><linearGradient id=\"gp-icon-powershell-SVGaVba93Vn\" x1=\"23.325\" x2=\"7.26\" y1=\"-118.543\" y2=\"-104.193\" gradientTransform=\"matrix(1 0 0 -1 0 -96)\" gradientUnits=\"userSpaceOnUse\"><stop offset=\"0\" stop-color=\"#5391fe\"/><stop offset=\"1\" stop-color=\"#3e6dbf\"/></linearGradient><linearGradient id=\"gp-icon-powershell-SVG7XRbSdmK\" x1=\"7.1\" x2=\"23.001\" y1=\"-104.002\" y2=\"-118.292\" href=\"#gp-icon-powershell-SVGaVba93Vn\"/></defs><path fill=\"url(#gp-icon-powershell-SVGaVba93Vn)\" fill-rule=\"evenodd\" d=\"M3.174 26.589a1.15 1.15 0 0 1-.928-.423a1.23 1.23 0 0 1-.21-1.052L6.233 6.78a1.8 1.8 0 0 1 1.681-1.37h20.912a1.16 1.16 0 0 1 .928.423a1.24 1.24 0 0 1 .21 1.052l-4.2 18.335a1.8 1.8 0 0 1-1.681 1.37H3.174Z\"/><path fill=\"url(#gp-icon-powershell-SVG7XRbSdmK)\" fill-rule=\"evenodd\" d=\"M7.914 5.646h20.912a.913.913 0 0 1 .908 1.187l-4.2 18.334a1.575 1.575 0 0 1-1.451 1.187H3.174a.913.913 0 0 1-.908-1.187l4.2-18.334a1.57 1.57 0 0 1 1.448-1.187\"/><path fill=\"#2c5591\" fill-rule=\"evenodd\" d=\"M16.04 21.544h5.086a1.118 1.118 0 0 1 0 2.234H16.04a1.118 1.118 0 0 1 0-2.234m3.299-4.966a1.76 1.76 0 0 1-.591.6l-9.439 6.775a1.224 1.224 0 0 1-1.438-1.977l8.512-6.164v-.126L11.035 10a1.224 1.224 0 0 1 1.782-1.672l6.418 6.827a1.166 1.166 0 0 1 .104 1.423\"/><path fill=\"#fff\" fill-rule=\"evenodd\" d=\"M19.1 16.342a1.75 1.75 0 0 1-.59.6l-9.436 6.776a1.225 1.225 0 0 1-1.439-1.977l8.513-6.164v-.127L10.8 9.761a1.224 1.224 0 0 1 1.783-1.672L19 14.916a1.16 1.16 0 0 1 .1 1.426m-3.2 5.07h5.086a1.059 1.059 0 1 1 0 2.118H15.9a1.059 1.059 0 1 1 0-2.118\"/>"],
			"prettier": ["0 0 32 32","<g stroke-linecap=\"round\" stroke-width=\"1.3\"><path stroke=\"#56b3b4\" d=\"M2.83 2.77h15.92M2.83 8.06h9.26m10.55 0h1.31M8.03 10.71h1.32M13.32 16h10.55m-21.2 2.65h5.3m-5.3 7.94h2.65\"/><path stroke=\"#ea5e5e\" d=\"M2.83 5.41h3.96m11.92 5.3h6.61M2.86 16h1.31m6.62 2.65h5.3M2.88 29.2H9.5\"/><path stroke=\"#f7b93e\" d=\"M9.45 5.41h13.19M2.8 10.71h2.64m13.19 2.64h6.61M6.7 16h3.97M6.7 21.3h11.92M8.06 26.58h1.32\"/><path stroke=\"#bf85bf\" d=\"M14.7 8.06h5.29m-17.2 5.3h6.62m9.26 5.29h3.96M2.82 21.29h1.31m-1.31 2.65h6.6\"/><path stroke=\"#4d616e\" d=\"M21.34 2.77h7.94M25.3 5.4h3.97m-2.65 2.65h2.65m-17.2 2.65h3.97m11.92 0h1.32m-17.2 2.64h3.97m11.92 0h1.32M26.65 16h2.65m-3.97 2.65h3.97m-7.94 2.64H24m2.65 0h2.65m-17.2 2.65h2.65m2.65 0h11.92m-17.2 2.65h5.3m2.65 0h1.32m2.64 0h5.3m-17.2 2.64h7.95m2.64 0h6.62\" opacity=\".5\"/></g>"],
			"prisma": ["0 0 32 32","<path fill=\"#d2d2d2\" fill-rule=\"evenodd\" d=\"m25.21 24.21l-12.471 3.718a.525.525 0 0 1-.667-.606l4.456-21.511a.43.43 0 0 1 .809-.094l8.249 17.661a.6.6 0 0 1-.376.832m2.139-.878L17.8 2.883A1.53 1.53 0 0 0 16.491 2a1.51 1.51 0 0 0-1.4.729L4.736 19.648a1.59 1.59 0 0 0 .018 1.7l5.064 7.909a1.63 1.63 0 0 0 1.83.678l14.7-4.383a1.6 1.6 0 0 0 1-2.218Z\"/>"],
			"protobuf": ["0 0 32 32","<path fill=\"#d44235\" d=\"m5.218 11.768l2.429-3.312h6.623l-5.74 7.728H5.218z\"/><path fill=\"#f7bb07\" d=\"M23.175 15.816h3.46v4.49l-2.503 3.237h-6.476z\"/><path fill=\"#4081ec\" d=\"M2.348 16.037c0-.399.007-.402 2.87-4.269l9.052 11.775H7.794c-5.443-7.047-5.446-7.056-5.446-7.506\"/><path fill=\"#0f9855\" d=\"M17.656 8.456h6.402c5.358 7 5.59 7.26 5.594 7.58c.003.322-.047.469-3.018 4.27z\"/>"],
			"pyenv": ["0 0 32 32","<defs><linearGradient id=\"gp-icon-pyenv-SVG0HJh4crz\" x1=\"-133.268\" x2=\"-133.198\" y1=\"-202.91\" y2=\"-202.84\" gradientTransform=\"matrix(189.38 0 0 189.81 25243.061 38519.17)\" gradientUnits=\"userSpaceOnUse\"><stop offset=\"0\" stop-color=\"#6f6f6f\"/><stop offset=\"1\" stop-color=\"#5e5e5e\"/></linearGradient><linearGradient id=\"gp-icon-pyenv-SVGklWpvehB\" x1=\"-133.575\" x2=\"-133.495\" y1=\"-203.203\" y2=\"-203.133\" gradientTransform=\"matrix(189.38 0 0 189.81 25309.061 38583.42)\" gradientUnits=\"userSpaceOnUse\"><stop offset=\"0\" stop-color=\"#dadada\"/><stop offset=\"1\" stop-color=\"#c5c5c5\"/></linearGradient></defs><path fill=\"url(#gp-icon-pyenv-SVG0HJh4crz)\" d=\"M15.885 2.1c-7.1 0-6.651 3.07-6.651 3.07v3.19h6.752v1H6.545S2 8.8 2 16.005s4.013 6.912 4.013 6.912H8.33v-3.361s-.13-4.013 3.9-4.013h6.762s3.772.06 3.772-3.652V5.8s.572-3.712-6.842-3.712Zm-3.732 2.137a1.214 1.214 0 1 1-1.183 1.244v-.02a1.214 1.214 0 0 1 1.214-1.214Z\"/><path fill=\"url(#gp-icon-pyenv-SVGklWpvehB)\" d=\"M16.085 29.91c7.1 0 6.651-3.08 6.651-3.08v-3.18h-6.751v-1h9.47S30 23.158 30 15.995s-4.013-6.912-4.013-6.912H23.64V12.4s.13 4.013-3.9 4.013h-6.765S9.2 16.356 9.2 20.068V26.2s-.572 3.712 6.842 3.712h.04Zm3.732-2.147A1.214 1.214 0 1 1 21 26.519v.03a1.214 1.214 0 0 1-1.214 1.214z\"/>"],
			"pypi": ["0 0 32 32","<g stroke=\"#ccc\" stroke-linejoin=\"bevel\" stroke-width=\".1\"><path fill=\"#f7f7f4\" d=\"m6.37 13.24l3.84 1.39l3.88-1.41l-3.84-1.4z\"/><path fill=\"#efeeea\" d=\"m6.37 13.24l3.84 1.39v4.5l-3.84-1.4z\"/><path fill=\"#f7f7f4\" d=\"m10.23 10.09l3.82 1.39l3.9-1.41l-3.84-1.4zm-7.71 9.09l3.83 1.4l3.9-1.42l-3.84-1.4zm3.85-3.15l3.84 1.4L14.09 16l-3.84-1.4z\"/><path fill=\"#efeeea\" d=\"m10.23 10.09l3.82 1.39v4.5l-3.84-1.39zm-7.71 9.09l3.83 1.4v4.5l-3.82-1.4zm3.85 1.4l3.84 1.4v4.5l-3.84-1.4zm0-4.54l3.84 1.38v4.5l-3.84-1.4zm3.86 5.94l3.82 1.4v4.5l-3.83-1.4z\"/><path fill=\"#fff\" d=\"M25.59 19.18v4.5l3.89-1.41v-4.51zm-11.54 4.19v4.5l3.89-1.41v-4.5z\"/><g fill=\"#ffd242\"><path d=\"M21.75 20.58v4.5l3.88-1.41v-4.5z\"/><path d=\"M17.9 21.98v4.5l3.9-1.42v-4.5zm7.69-7.35v4.5l3.9-1.41v-4.5z\"/><path d=\"M25.59 10.08v4.5l3.89-1.41V8.66zm-3.84 5.95v4.5l3.88-1.41V14.6z\"/><path d=\"M17.9 17.43v4.5l3.9-1.42v-4.5z\"/></g><path fill=\"#ffc91d\" d=\"m21.77 8.69l3.82 1.39l3.9-1.41l-3.84-1.4z\"/><g fill=\"#3775a9\"><path d=\"M21.75 11.48v4.5l3.88-1.41v-4.5z\"/><path d=\"M21.75 6.93v4.5l3.88-1.4v-4.5zm-3.86 5.95v4.5l3.9-1.4v-4.52zm-3.84 5.95v4.5l3.9-1.42v-4.5z\"/><path d=\"M14.05 14.28v4.5l3.89-1.42v-4.5zm3.84-5.95v4.5l3.9-1.4v-4.5z\"/></g><g fill=\"#2f6491\"><path d=\"m17.91 5.54l3.84 1.4l3.88-1.42l-3.83-1.4zm-7.69 11.9l3.83 1.39v4.5l-3.84-1.4zm0-4.55l3.83 1.4l3.9-1.43l-3.84-1.39z\"/><path d=\"m10.23 12.89l3.82 1.4v4.5l-3.84-1.4zm3.84-5.95l3.82 1.4l3.9-1.42l-3.83-1.4z\"/><path d=\"m14.07 6.94l3.82 1.4v4.5l-3.82-1.4z\"/></g></g><g fill=\"#fff\" transform=\"matrix(.5915 -.2153 0 .6294 -1625.66 -495.13)\"><circle cx=\"2781\" cy=\"1754\" r=\"1.26\"/><circle cx=\"2789\" cy=\"1775\" r=\"1.26\"/></g>"],
			"python": ["0 0 32 32","<defs><linearGradient id=\"gp-icon-python-SVGg4rxgcri\" x1=\"-133.268\" x2=\"-133.198\" y1=\"-202.91\" y2=\"-202.84\" gradientTransform=\"matrix(189.38 0 0 189.81 25243.061 38519.17)\" gradientUnits=\"userSpaceOnUse\"><stop offset=\"0\" stop-color=\"#387eb8\"/><stop offset=\"1\" stop-color=\"#366994\"/></linearGradient><linearGradient id=\"gp-icon-python-SVG5ouQmWbV\" x1=\"-133.575\" x2=\"-133.495\" y1=\"-203.203\" y2=\"-203.133\" gradientTransform=\"matrix(189.38 0 0 189.81 25309.061 38583.42)\" gradientUnits=\"userSpaceOnUse\"><stop offset=\"0\" stop-color=\"#ffe052\"/><stop offset=\"1\" stop-color=\"#ffc331\"/></linearGradient></defs><path fill=\"url(#gp-icon-python-SVGg4rxgcri)\" d=\"M15.885 2.1c-7.1 0-6.651 3.07-6.651 3.07v3.19h6.752v1H6.545S2 8.8 2 16.005s4.013 6.912 4.013 6.912H8.33v-3.361s-.13-4.013 3.9-4.013h6.762s3.772.06 3.772-3.652V5.8s.572-3.712-6.842-3.712Zm-3.732 2.137a1.214 1.214 0 1 1-1.183 1.244v-.02a1.214 1.214 0 0 1 1.214-1.214Z\"/><path fill=\"url(#gp-icon-python-SVG5ouQmWbV)\" d=\"M16.085 29.91c7.1 0 6.651-3.08 6.651-3.08v-3.18h-6.751v-1h9.47S30 23.158 30 15.995s-4.013-6.912-4.013-6.912H23.64V12.4s.13 4.013-3.9 4.013h-6.765S9.2 16.356 9.2 20.068V26.2s-.572 3.712 6.842 3.712h.04Zm3.732-2.147A1.214 1.214 0 1 1 21 26.519v.03a1.214 1.214 0 0 1-1.214 1.214z\"/>"],
			"pythonconfig": ["0 0 32 32","<defs><linearGradient id=\"gp-icon-pythonconfig-SVGg4rxgcri\" x1=\"-133.268\" x2=\"-133.198\" y1=\"-202.91\" y2=\"-202.84\" gradientTransform=\"matrix(189.38 0 0 189.81 25243.061 38519.17)\" gradientUnits=\"userSpaceOnUse\"><stop offset=\"0\" stop-color=\"#387eb8\"/><stop offset=\"1\" stop-color=\"#366994\"/></linearGradient><linearGradient id=\"gp-icon-pythonconfig-SVG5ouQmWbV\" x1=\"-133.575\" x2=\"-133.495\" y1=\"-203.203\" y2=\"-203.133\" gradientTransform=\"matrix(189.38 0 0 189.81 25309.061 38583.42)\" gradientUnits=\"userSpaceOnUse\"><stop offset=\"0\" stop-color=\"#ffe052\"/><stop offset=\"1\" stop-color=\"#ffc331\"/></linearGradient></defs><path fill=\"url(#gp-icon-pythonconfig-SVGg4rxgcri)\" d=\"M15.885 2.1c-7.1 0-6.651 3.07-6.651 3.07v3.19h6.752v1H6.545S2 8.8 2 16.005s4.013 6.912 4.013 6.912H8.33v-3.361s-.13-4.013 3.9-4.013h6.762s3.772.06 3.772-3.652V5.8s.572-3.712-6.842-3.712Zm-3.732 2.137a1.214 1.214 0 1 1-1.183 1.244v-.02a1.214 1.214 0 0 1 1.214-1.214Z\"/><path fill=\"url(#gp-icon-pythonconfig-SVG5ouQmWbV)\" d=\"M16.085 29.91c7.1 0 6.651-3.08 6.651-3.08v-3.18h-6.751v-1h9.47S30 23.158 30 15.995s-4.013-6.912-4.013-6.912H23.64V12.4s.13 4.013-3.9 4.013h-6.765S9.2 16.356 9.2 20.068V26.2s-.572 3.712 6.842 3.712h.04Zm3.732-2.147A1.214 1.214 0 1 1 21 26.519v.03a1.214 1.214 0 0 1-1.214 1.214z\"/><path fill=\"#99b8c4\" d=\"m27.075 25.107l.363-.361c1.68.055 1.706 0 1.78-.177l.462-1.124l.034-.107l-.038-.093c-.02-.049-.081-.2-1.13-1.2v-.526c1.211-1.166 1.185-1.226 1.116-1.4l-.46-1.136c-.069-.17-.1-.237-1.763-.191l-.364-.367a8 8 0 0 0-.057-1.657l-.047-.106l-1.2-.525c-.177-.081-.239-.11-1.372 1.124l-.509-.008c-1.167-1.245-1.222-1.223-1.4-1.152l-1.115.452c-.175.071-.236.1-.169 1.79l-.36.359c-1.68-.055-1.7 0-1.778.177L18.606 20l-.036.108l.038.094c.02.048.078.194 1.13 1.2v.525c-1.211 1.166-1.184 1.226-1.115 1.4l.459 1.137c.07.174.1.236 1.763.192l.363.377a8 8 0 0 0 .055 1.654l.047.107l1.208.528c.176.073.236.1 1.366-1.13l.509.006c1.168 1.247 1.228 1.223 1.4 1.154l1.113-.45c.176-.075.237-.102.169-1.795m-4.788-2.632a2 2 0 1 1 2.618 1.14a2.023 2.023 0 0 1-2.618-1.14\"/>"],
			"r": ["0 0 32 32","<defs><linearGradient id=\"gp-icon-r-SVGKqV9jdVi\" x1=\"-134.811\" x2=\"-134.772\" y1=\"-103.284\" y2=\"-103.323\" gradientTransform=\"matrix(721.094 0 0 -482.937 97213.595 -49874.512)\" gradientUnits=\"userSpaceOnUse\"><stop offset=\"0\" stop-color=\"#cbced0\"/><stop offset=\"1\" stop-color=\"#84838b\"/></linearGradient><linearGradient id=\"gp-icon-r-SVG5aLaoevq\" x1=\"-135.378\" x2=\"-135.339\" y1=\"-102.985\" y2=\"-103.024\" gradientTransform=\"matrix(398 0 0 -406.124 53893 -41812.836)\" gradientUnits=\"userSpaceOnUse\"><stop offset=\"0\" stop-color=\"#276dc3\"/><stop offset=\"1\" stop-color=\"#165caa\"/></linearGradient></defs><path fill=\"url(#gp-icon-r-SVGKqV9jdVi)\" d=\"M16 23.956c-7.732 0-14-4.2-14-9.376S8.268 5.2 16 5.2s14 4.2 14 9.38s-6.268 9.376-14 9.376M18.143 8.87C12.266 8.87 7.5 11.74 7.5 15.28s4.764 6.41 10.641 6.41s10.214-1.962 10.214-6.41s-4.335-6.41-10.212-6.41\"/><path fill=\"url(#gp-icon-r-SVG5aLaoevq)\" d=\"M23.321 19.726a11 11 0 0 1 1.34.5a2.6 2.6 0 0 1 .68.485a1.8 1.8 0 0 1 .311.447l3.339 5.63h-5.4l-2.524-4.74a6 6 0 0 0-.835-1.145a.88.88 0 0 0-.641-.291h-1.28v6.173h-4.776V11.026h9.591s4.374.074 4.374 4.235s-4.179 4.465-4.179 4.465m-2.077-5.28h-2.891v2.681h2.893a1.323 1.323 0 0 0 1.34-1.364a1.247 1.247 0 0 0-1.342-1.316Z\"/>"],
			"rake": ["0 0 32 32","<path fill=\"#666\" d=\"m16.043 2l7.314 4.249l.001 7.371l6.319 3.642v8.64L22.441 30l-6.398-3.632L9.646 30l-7.323-4.182v-8.556l6.34-3.623l.009-7.38z\"/><path fill=\"#cde\" d=\"M16.019 3.07v7.399l-6.398-3.7\"/><path fill=\"#b2cde5\" d=\"m22.417 6.769l-6.398 3.7V3.07\"/><path fill=\"#3379ba\" d=\"M22.417 6.769v7.4l-6.398-3.7\"/><path fill=\"#0057a9\" d=\"M9.621 6.769v7.4l6.398-3.7\"/><path fill=\"#ccc\" d=\"M16.019 10.469v7.4l-6.398-3.7\"/><path fill=\"#e5e5e5\" d=\"m16.022 10.469l-.003 7.4l6.398-3.697\"/><path fill=\"#4c4c4c\" d=\"M22.417 14.169v7.4l-6.398-3.7\"/><path d=\"M9.621 14.169v7.4l6.398-3.7\"/><path fill=\"#191919\" d=\"M16.019 17.869v7.4l-6.398-3.7\"/><path fill=\"#666\" d=\"m16.022 17.869l-.003 7.4l6.398-3.697\"/><path fill=\"#cde\" d=\"M9.621 14.169v7.4l-6.397-3.7\"/><path fill=\"#0057a9\" d=\"M3.224 17.869v7.4l6.397-3.7\"/><path fill=\"#3379ba\" d=\"M9.621 21.569v7.4l-6.397-3.7\"/><path fill=\"#4c89c3\" d=\"m9.624 21.569l-.003 7.4l6.398-3.697\"/><path fill=\"#b2cde5\" d=\"m28.815 17.872l-6.398 3.697l.003-7.4\"/><path fill=\"#3379ba\" d=\"M28.815 17.869v7.4l-6.398-3.7m0 0v7.4l-6.398-3.7\"/><path fill=\"#4c89c3\" d=\"m22.42 21.569l-.003 7.4l6.398-3.697\"/>"],
			"reactjs": ["0 0 32 32","<path fill=\"#f5de19\" d=\"M6.28 21.576c1.984 0 3.344-1.056 3.344-3.376v-7.648h-2.24v7.616c0 1.12-.464 1.408-1.2 1.408c-.768 0-1.088-.528-1.44-1.152L2.92 19.528c.528 1.12 1.568 2.048 3.36 2.048m8.64 0c2.128 0 3.712-1.104 3.712-3.12c0-1.872-1.072-2.704-2.976-3.52l-.56-.24c-.96-.416-1.376-.688-1.376-1.36c0-.544.416-.96 1.072-.96c.64 0 1.056.272 1.44.96l1.744-1.12c-.736-1.296-1.76-1.792-3.184-1.792c-2 0-3.28 1.28-3.28 2.96c0 1.824 1.072 2.688 2.688 3.376l.56.24c1.024.448 1.632.72 1.632 1.488c0 .64-.592 1.104-1.52 1.104c-1.104 0-1.728-.576-2.208-1.36l-1.824 1.056c.656 1.296 2 2.288 4.08 2.288m4.432-.144h2.352l1.68-2.896c.336-.576.672-1.536.672-1.536s.416.976.752 1.536l1.712 2.896h2.56l-3.616-5.968l2.912-4.912h-2.384l-1.056 1.872c-.32.56-.624 1.488-.624 1.488s-.4-.944-.72-1.488l-1.104-1.872h-2.544l2.96 4.896z\"/>"],
			"reactts": ["0 0 32 32","<path fill=\"#007acc\" d=\"M5.448 21.432h2.24V12.52h3.104v-1.968H2.344v1.968h3.104zm10.048.144c2.128 0 3.712-1.104 3.712-3.12c0-1.872-1.072-2.704-2.976-3.52l-.56-.24c-.96-.416-1.376-.688-1.376-1.36c0-.544.416-.96 1.072-.96c.64 0 1.056.272 1.44.96l1.744-1.12c-.736-1.296-1.76-1.792-3.184-1.792c-2 0-3.28 1.28-3.28 2.96c0 1.824 1.072 2.688 2.688 3.376l.56.24c1.024.448 1.632.72 1.632 1.488c0 .64-.592 1.104-1.52 1.104c-1.104 0-1.728-.576-2.208-1.36l-1.824 1.056c.656 1.296 2 2.288 4.08 2.288m4.432-.144h2.352l1.68-2.896c.336-.576.672-1.536.672-1.536s.416.976.752 1.536l1.712 2.896h2.56l-3.616-5.968l2.912-4.912h-2.384l-1.056 1.872c-.32.56-.624 1.488-.624 1.488s-.4-.944-.72-1.488l-1.104-1.872H20.52l2.96 4.896z\"/>"],
			"rest": ["0 0 32 32","<path fill=\"#ce3f31\" d=\"M16 30A13.86 13.86 0 0 1 2.286 16A14.15 14.15 0 0 1 6.3 6.1a13.517 13.517 0 0 1 19.4 0a14.15 14.15 0 0 1 4.014 9.9A13.86 13.86 0 0 1 16 30\"/><path fill=\"#fff\" d=\"M11.869 23.015h-.4a4.3 4.3 0 0 1-1.048-.113a1.4 1.4 0 0 1-.767-.548a2.2 2.2 0 0 1-.409-1.026a13 13 0 0 1-.086-1.728a13 13 0 0 0-.08-1.687a1.77 1.77 0 0 0-.405-.924a1.33 1.33 0 0 0-1.026-.391V15.4a1.33 1.33 0 0 0 1.026-.391a1.77 1.77 0 0 0 .405-.924a13 13 0 0 0 .08-1.687a13 13 0 0 1 .084-1.731a2.2 2.2 0 0 1 .409-1.026a1.4 1.4 0 0 1 .767-.548a4.3 4.3 0 0 1 1.048-.113h.4v1.14h-.226q-.76 0-.931.4a7.7 7.7 0 0 0-.172 2.17a4.9 4.9 0 0 1-.416 2.316A2.12 2.12 0 0 1 8.859 16a2.1 2.1 0 0 1 1.264.986a4.9 4.9 0 0 1 .417 2.314a7.7 7.7 0 0 0 .172 2.17q.172.4.931.4h.226Zm1.6-3.141h1.035V16.42h1.459l1.97 3.454h1.184l-2.077-3.566a2.24 2.24 0 0 0 1.833-2.319c0-1.7-1.2-2.294-2.855-2.294h-2.544Zm1.035-4.3V12.53h1.359c1.272 0 1.97.386 1.97 1.459s-.7 1.583-1.97 1.583Zm5.557-6.591h.4a4.3 4.3 0 0 1 1.048.113a1.4 1.4 0 0 1 .767.548a2.2 2.2 0 0 1 .409 1.026a13 13 0 0 1 .084 1.731a13 13 0 0 0 .08 1.687a1.77 1.77 0 0 0 .405.924a1.33 1.33 0 0 0 1.026.391v1.191a1.33 1.33 0 0 0-1.026.391a1.77 1.77 0 0 0-.405.924a13 13 0 0 0-.08 1.687a13 13 0 0 1-.084 1.731a2.2 2.2 0 0 1-.409 1.026a1.4 1.4 0 0 1-.767.548a4.3 4.3 0 0 1-1.048.113h-.4v-1.14h.226q.76 0 .931-.4A7.7 7.7 0 0 0 21.4 19.3a4.9 4.9 0 0 1 .416-2.316A2.1 2.1 0 0 1 23.075 16a2.12 2.12 0 0 1-1.264-.994a4.9 4.9 0 0 1-.416-2.316a7.7 7.7 0 0 0-.172-2.17q-.172-.4-.931-.4h-.226Z\"/>"],
			"ruby": ["0 0 32 32","<defs><linearGradient id=\"gp-icon-ruby-SVGofdRKcra\" x1=\"30\" x2=\"22\" y1=\"24\" y2=\"19\" gradientUnits=\"userSpaceOnUse\"><stop stop-color=\"#871101\"/><stop offset=\".99\" stop-color=\"#911209\"/></linearGradient><linearGradient id=\"gp-icon-ruby-SVGTwB03dXp\" x1=\"23\" x2=\"16\" y1=\"33\" y2=\"28\" href=\"#gp-icon-ruby-SVGofdRKcra\"/><linearGradient id=\"gp-icon-ruby-SVGYY86zeKc\" x1=\"27\" x2=\"21\" y1=\"18\" y2=\"13\" href=\"#gp-icon-ruby-SVGofdRKcra\"><stop stop-color=\"#7e110b\"/><stop offset=\".99\" stop-color=\"#9e0c00\"/></linearGradient></defs><path fill=\"#e2242a\" d=\"m23.7 20.47l-16 9.49l20.71-1.4L30 7.7z\"/><path fill=\"url(#gp-icon-ruby-SVGofdRKcra)\" d=\"m28.44 28.54l-1.78-12.28l-4.85 6.4z\"/><path fill=\"url(#gp-icon-ruby-SVGTwB03dXp)\" d=\"m28.46 28.54l-13.03-1.02l-7.65 2.41z\"/><path fill=\"#e62923\" d=\"m7.8 29.94l3.25-10.67l-7.17 1.54z\"/><path fill=\"#e62923\" d=\"m21.81 22.7l-3-11.74L10.25 19zm7.51-11.57l-8.1-6.62l-2.26 7.3zm-3.79-8.98l-4.77 2.63l-3-2.67zM2 24.38l2-3.64l-1.62-4.34z\"/><path fill=\"#fcb19d\" d=\"m2.27 16.26l1.63 4.6l7.06-1.57l8.06-7.5l2.27-7.22l-3.57-2.53l-6.09 2.28C9.71 6.1 5.98 9.64 5.85 9.7c-.13.07-2.46 4.47-3.58 6.56\"/><path fill=\"#e2242a\" d=\"M7.98 7.98c4.16-4.12 9.52-6.56 11.58-4.48s-.12 7.12-4.28 11.24s-9.46 6.7-11.51 4.62c-2.06-2.08.05-7.26 4.21-11.38\"/><path fill=\"#b8211c\" d=\"m7.8 29.93l3.22-10.7l10.7 3.45c-3.85 3.63-8.16 6.71-13.93 7.25\"/><path fill=\"url(#gp-icon-ruby-SVGYY86zeKc)\" d=\"m19.04 11.77l2.75 10.91c3.24-3.4 6.15-7.07 7.57-11.6z\"/><path fill=\"#b8211c\" d=\"M29.34 11.14c1.1-3.33 1.35-8.1-3.84-8.99l-4.27 2.36zM2 24.34c.15 5.48 4.11 5.57 5.8 5.61l-3.9-9.1z\"/><path fill=\"#cf251f\" d=\"m19.05 11.79l7.61 4.66c.16.1 2.17-3.38 2.62-5.34zm-8.03 7.44l4.3 8.3a27 27 0 0 0 6.4-4.85zm-7.13 1.63l-.59 7.29c1.13 1.58 2.72 1.71 4.38 1.59c-1.2-3-3.61-9-3.8-8.88ZM21.2 4.53l8.59 1.2c-.46-1.94-1.87-3.19-4.26-3.58z\"/>"],
			"rust": ["0 0 32 32","<defs><radialGradient id=\"gp-icon-rust-SVGO8Jj6MAt\" gradientTransform=\"rotate(-30 61.17 .2)scale(.8748 -.5252)\" gradientUnits=\"userSpaceOnUse\"><stop offset=\"0\" stop-color=\"#7d7d7d\"/><stop offset=\".27\" stop-color=\"#7e7c7a\"/><stop offset=\".61\" stop-color=\"#867162\"/><stop offset=\"1\" stop-color=\"#a04f12\"/></radialGradient><mask id=\"gp-icon-rust-SVGhCWLtWff\"><g fill=\"#fff\"><path d=\"M15.12 5.3a.83.83 0 1 1 .83.83a.83.83 0 0 1-.83-.83M5.2 12.83a.83.83 0 1 1 .83.84a.83.83 0 0 1-.83-.83m19.86.03a.83.83 0 1 1 .83.84a.83.83 0 0 1-.83-.84M7.6 14.01a.76.76 0 0 0 .38-1l-.37-.84h1.45v6.55H6.14a10 10 0 0 1-.33-3.9Zm6.07.16v-1.92h3.5c.14 0 1.22.2 1.22 1.01c0 .67-.83.91-1.51.91Zm-4.72 10.4a.83.83 0 1 1 .83.82a.83.83 0 0 1-.83-.83m12.33.04a.83.83 0 1 1 .83.83a.83.83 0 0 1-.83-.83m.26-1.89a.76.76 0 0 0-.9.59l-.42 1.95a10.3 10.3 0 0 1-8.55-.04l-.42-1.95a.76.76 0 0 0-.9-.58l-1.72.36A10 10 0 0 1 7.75 22h8.4c.07 0 .13 0 .13-.1v-3q0-.07-.16-.07h-2.45v-1.88h2.65a1.7 1.7 0 0 1 1.63 1.42c.11.41.34 1.76.5 2.19c.16.48.8 1.45 1.48 1.45h4.33a10 10 0 0 1-.95 1.1Zm4.65-7.8a10 10 0 0 1 .02 1.76h-1.05q-.15.01-.15.17v.48c0 1.14-.64 1.39-1.2 1.45c-.54.06-1.13-.22-1.2-.55a3.6 3.6 0 0 0-1.67-2.8c1.03-.66 2.1-1.63 2.1-2.92a3.3 3.3 0 0 0-1.61-2.7a4.6 4.6 0 0 0-2.2-.72H8.37a10.3 10.3 0 0 1 5.73-3.24l1.28 1.34a.76.76 0 0 0 1.07.03l1.44-1.37a10.3 10.3 0 0 1 7.02 5l-1 2.22a.76.76 0 0 0 .4 1ZM16 3.31a12.69 12.69 0 1 0 0 25.38a12.69 12.69 0 1 0 0-25.38\"/><g id=\"gp-icon-rust-SVGkPTnNdYA\"><g id=\"gp-icon-rust-SVGF8VNrbNQ\"><g id=\"gp-icon-rust-SVGTi0YfbCi\"><g id=\"gp-icon-rust-SVGCi8AckVs\"><path id=\"gp-icon-rust-SVGN4AgRccI\" d=\"m28.22 14.63l.4-.04l.97-.95a.4.4 0 0 0-.01-.6l-.12-.07l-1.27-.49l-.37.11z\"/><use href=\"#gp-icon-rust-SVGN4AgRccI\" transform=\"rotate(11.25 16 16)\"/></g><use href=\"#gp-icon-rust-SVGCi8AckVs\" transform=\"rotate(22.5 16 16)\"/></g><use href=\"#gp-icon-rust-SVGTi0YfbCi\" transform=\"rotate(45 16 16)\"/></g><use href=\"#gp-icon-rust-SVGF8VNrbNQ\" transform=\"rotate(90 16 16)\"/></g><use href=\"#gp-icon-rust-SVGkPTnNdYA\" transform=\"rotate(180 16 16)\"/></g></mask></defs><path fill=\"url(#gp-icon-rust-SVGO8Jj6MAt)\" d=\"M0 0h32v32H0z\" mask=\"url(#gp-icon-rust-SVGhCWLtWff)\"/>"],
			"sass": ["0 0 32 32","<path fill=\"#cd6799\" d=\"M26.1 17.57a6 6 0 0 0-2.53.6a5 5 0 0 1-.56-1.32a4 4 0 0 1-.06-1.1a10 10 0 0 1 .33-1.2c0-.04-.06-.28-.62-.3s-1.05.11-1.1.26a6 6 0 0 0-.23.83a20 20 0 0 1-1.71 3.3a3.2 3.2 0 0 1-.45-2.07a10 10 0 0 1 .33-1.19c0-.05-.06-.3-.62-.3s-1.05.1-1.1.26s-.12.5-.23.83a146 146 0 0 1-2.3 5.12l-.02.04l-.15.3c-.08.13-.16.26-.2.26a2 2 0 0 1 0-.87c.2-1.05.7-2.7.7-2.76c0-.03.08-.31-.32-.46a.5.5 0 0 0-.58.1c-.03 0-.06.1-.06.1s.45-1.86-.85-1.86a4 4 0 0 0-2.48 1.68l-1.88 1.02c-.3.2-.6.3-.9.5l-.07-.06c-1.57-1.68-4.46-2.86-4.34-5.11c.05-.82.33-2.96 5.56-5.57c4.3-2.12 7.73-1.54 8.32-.23c.85 1.86-1.83 5.32-6.28 5.82a3.4 3.4 0 0 1-2.81-.71c-.23-.26-.27-.27-.36-.22c-.14.08-.05.3 0 .44a2.6 2.6 0 0 0 1.6 1.26a8.6 8.6 0 0 0 5.22-.52c2.7-1.04 4.8-3.94 4.19-6.37c-.62-2.47-4.71-3.28-8.59-1.9a20 20 0 0 0-6.6 3.78c-2.12 2-2.46 3.73-2.32 4.46c.5 2.58 4.05 4.25 5.47 5.5l-.2.1c-.7.36-3.42 1.77-4.1 3.27c-.76 1.7.13 2.92.72 3.08a4.4 4.4 0 0 0 4.7-1.9a4.7 4.7 0 0 0 .43-4.36l-.02-.03l.56-.33l1.03-.58a7 7 0 0 0-.37 1.87a4 4 0 0 0 .84 2.7a1 1 0 0 0 .67.22c.6 0 .87-.5 1.18-1.1c.37-.73.7-1.57.7-1.57s-.42 2.28.7 2.28c.42 0 .83-.53 1.02-.8l.03-.05l.06-.1v-.01q.25-.42 1.08-2.01c.7-1.4 1.4-3.13 1.4-3.13a9 9 0 0 0 .26 1.12a11 11 0 0 0 .58 1.31q-.25.35-.27.36l-.43.55a16 16 0 0 0-1.3 1.65a.45.45 0 0 0 .11.6a1 1 0 0 0 .7.11a3 3 0 0 0 1.01-.23a4 4 0 0 0 .9-.47a2 2 0 0 0 .84-1.74a4 4 0 0 0-.32-1.23l.15-.21a23 23 0 0 0 1.53-2.66a9 9 0 0 0 .27 1.13a8 8 0 0 0 .5 1.13a5 5 0 0 0-1.5 1.92c-.32.93-.07 1.35.4 1.45a1.4 1.4 0 0 0 .75-.16a3 3 0 0 0 .95-.49a2.1 2.1 0 0 0 1.04-1.72a3 3 0 0 0-.23-1.02a5.4 5.4 0 0 1 2.71-.31c2.44.28 2.92 1.8 2.82 2.44a1.6 1.6 0 0 1-.77 1.1c-.17.1-.23.13-.2.21c.01.12.1.11.24.09A1.9 1.9 0 0 0 30 20.7c.08-1.5-1.35-3.14-3.89-3.13ZM7.33 23.9c-.81.88-1.93 1.21-2.42.93c-.52-.3-.32-1.6.68-2.53a13 13 0 0 1 1.9-1.42l.5-.3l.06-.03l.12-.08a3.5 3.5 0 0 1-.84 3.43m5.88-4c-.28.69-.87 2.44-1.23 2.34c-.3-.08-.5-1.41-.06-2.72a6 6 0 0 1 .96-1.76c.44-.49.93-.65 1.04-.45a9 9 0 0 1-.7 2.6m4.84 2.3q-.2.11-.28.09l.05-.1s.61-.66.85-.96l.48-.6v.06c0 .78-.76 1.31-1.1 1.52Zm3.75-.84c-.09-.06-.07-.27.22-.9a3 3 0 0 1 .83-1.08a2 2 0 0 1 .08.47a1.55 1.55 0 0 1-1.13 1.51\"/>"],
			"scala": ["0 0 32 32","<defs><linearGradient id=\"gp-icon-scala-SVGxuZ1Vd8S\" x1=\"-134.907\" x2=\"-134.896\" y1=\"204.572\" y2=\"204.572\" gradientTransform=\"matrix(1538 0 0 -961.25 207495 196661)\" gradientUnits=\"userSpaceOnUse\"><stop offset=\"0\" stop-color=\"#e62d2a\"/><stop offset=\".6\" stop-color=\"#df3f3d\"/><stop offset=\".8\" stop-color=\"#df3f3d\"/><stop offset=\"1\" stop-color=\"#e62d2a\"/></linearGradient><linearGradient id=\"gp-icon-scala-SVGSywV0BWL\" x1=\"-134.907\" x2=\"-134.896\" y1=\"203.781\" y2=\"203.781\" gradientTransform=\"matrix(1538 0 0 -961.25 207495 195892)\" href=\"#gp-icon-scala-SVGxuZ1Vd8S\"/><linearGradient id=\"gp-icon-scala-SVGpRg1QdBw\" x1=\"-134.907\" x2=\"-134.896\" y1=\"205.363\" y2=\"205.363\" gradientTransform=\"matrix(1538 0 0 -961.25 207495 197430)\" href=\"#gp-icon-scala-SVGxuZ1Vd8S\"/></defs><path fill=\"#7f0c1d\" d=\"M7.384 19.231v2.154c0 .363 7.833.971 12.937 2.154c2.465-.571 4.295-1.277 4.295-2.154v-2.154c0-.877-1.83-1.582-4.295-2.154c-5.1 1.183-12.937 1.791-12.937 2.154m0-8.616v2.154c0 .363 7.833.971 12.937 2.154c2.465-.571 4.295-1.277 4.295-2.154v-2.154c0-.877-1.83-1.582-4.295-2.154c-5.1 1.183-12.937 1.791-12.937 2.154\"/><path fill=\"url(#gp-icon-scala-SVGxuZ1Vd8S)\" d=\"M7.384 14.923v6.462c0-.538 17.232-1.615 17.232-4.308v-6.462c0 2.692-17.232 3.769-17.232 4.308\"/><path fill=\"url(#gp-icon-scala-SVGSywV0BWL)\" d=\"M7.384 6.308v6.462c0-.538 17.232-1.615 17.232-4.308V2c0 2.692-17.232 3.769-17.232 4.308\"/><path fill=\"url(#gp-icon-scala-SVGpRg1QdBw)\" d=\"M7.384 23.538V30c0-.538 17.232-1.615 17.232-4.308v-6.461c0 2.692-17.232 3.769-17.232 4.308\"/>"],
			"scss": ["0 0 32 32","<path fill=\"#cd6799\" d=\"M16.171 18.7c-.481.221-1.008.509-2.063 1.088c-.4.225-.818.45-1.207.662c-.027-.027-.055-.061-.082-.089c-2.087-2.23-5.947-3.805-5.783-6.8c.061-1.091.436-3.955 7.413-7.433c5.742-2.83 10.311-2.046 11.1-.307c1.134 2.479-2.449 7.092-8.379 7.761a4.47 4.47 0 0 1-3.751-.948c-.314-.341-.361-.361-.477-.293c-.191.1-.068.409 0 .586a3.5 3.5 0 0 0 2.141 1.684a11.4 11.4 0 0 0 6.956-.689c3.594-1.391 6.4-5.258 5.578-8.5c-.825-3.287-6.281-4.371-11.443-2.537a26 26 0 0 0-8.79 5.047c-2.844 2.66-3.294 4.972-3.11 5.94c.662 3.437 5.4 5.674 7.3 7.331q-.148.08-.259.143c-.948.471-4.562 2.36-5.463 4.358c-1.023 2.264.164 3.887.948 4.105a5.83 5.83 0 0 0 6.281-2.544a6.3 6.3 0 0 0 .559-5.8a5 5 0 0 1 .716-.477c.484-.286.945-.568 1.354-.786a10.5 10.5 0 0 1 4.475-.989c3.246.382 3.887 2.407 3.764 3.26a2.16 2.16 0 0 1-1.03 1.459c-.225.143-.3.191-.28.293c.027.15.136.143.327.116a2.535 2.535 0 0 0 1.766-2.257c.1-2-1.807-4.194-5.183-4.174a7.8 7.8 0 0 0-2.946.587q-.225.093-.437.2Zm-4.825 7.839c-1.078 1.173-2.578 1.616-3.226 1.241c-.7-.4-.423-2.135.9-3.376a17 17 0 0 1 2.53-1.889c.157-.1.389-.232.668-.4l.075-.041l.164-.1a4.66 4.66 0 0 1-1.111 4.565\"/>"],
			"shell": ["0 0 32 32","<path fill=\"#d9b400\" d=\"M29.4 27.6H2.5V4.5h26.9Zm-25.9-1h24.9V5.5H3.5Z\"/><path fill=\"#d9b400\" d=\"m6.077 19.316l-.555-.832l4.844-3.229l-4.887-4.071l.641-.768l5.915 4.928zM12.7 18.2h7.8v1h-7.8zM2.5 5.5h26.9v1.9H2.5z\"/>"],
			"sketch": ["0 0 32 32","<path fill=\"#fdb300\" d=\"M8.109 4.26L16 3.433l7.891.828L30 12.4L16 28.567L2 12.4Z\"/><path fill=\"#ea6c00\" d=\"M7.671 12.395L16 28.567L2 12.395zm16.658 0L16 28.567l14-16.172z\"/><path fill=\"#fdad00\" d=\"M7.671 12.395h16.658L16 28.567z\"/><path fill=\"#fdd231\" d=\"m16 3.433l-7.891.827l-.438 8.135zm0 0l7.891.827l.438 8.135z\"/><path fill=\"#fdad00\" d=\"M30 12.395L23.891 4.26l.438 8.135zm-28 0L8.109 4.26l-.438 8.135z\"/><path fill=\"#feeeb7\" d=\"m16 3.433l-8.329 8.962h16.658z\"/>"],
			"solidity": ["0 0 32 32","<path fill=\"#c1c1c1\" d=\"m20.477 2l-4.5 8h-9l4.5-8zM11.52 30l4.5-8h9l-4.5 8z\" opacity=\".45\"/><path fill=\"#c1c1c1\" d=\"M15.975 10h9l-4.5-8h-9Zm.047 12h-9l4.5 8h9Z\" opacity=\".6\"/><path fill=\"#c1c1c1\" d=\"m11.477 18l4.5-8l-4.5-8l-4.5 8Zm9.043-4l-4.5 8l4.5 8l4.5-8Z\" opacity=\".8\"/>"],
			"sql": ["0 0 32 32","<path fill=\"#ffda44\" d=\"M8.562 15.256A21.2 21.2 0 0 0 16 16.449a21.2 21.2 0 0 0 7.438-1.194c1.864-.727 2.525-1.535 2.525-2V9.7a10.4 10.4 0 0 1-2.084 1.076A22.3 22.3 0 0 1 16 12.078a22.4 22.4 0 0 1-7.879-1.3A10.3 10.3 0 0 1 6.037 9.7v3.55c0 .474.663 1.278 2.525 2.006m0 6.705a15.6 15.6 0 0 0 2.6.741a25 25 0 0 0 4.838.453a25 25 0 0 0 4.838-.452a15.6 15.6 0 0 0 2.6-.741c1.864-.727 2.525-1.535 2.525-2v-3.39a10.7 10.7 0 0 1-1.692.825A23.5 23.5 0 0 1 16 18.74a23.5 23.5 0 0 1-8.271-1.348a11 11 0 0 1-1.692-.825v3.393c0 .466.663 1.271 2.525 2.001M16 30c5.5 0 9.963-1.744 9.963-3.894v-2.837a10.5 10.5 0 0 1-1.535.762l-.157.063A23.5 23.5 0 0 1 16 25.445a23.4 23.4 0 0 1-8.271-1.351l-.157-.063a10.5 10.5 0 0 1-1.535-.762v2.837C6.037 28.256 10.5 30 16 30\"/><ellipse cx=\"16\" cy=\"5.894\" fill=\"#ffda44\" rx=\"9.963\" ry=\"3.894\"/>"],
			"sqlite": ["0 0 32 32","<defs><linearGradient id=\"gp-icon-sqlite-SVGwuIXyeeC\" x1=\"-118.318\" x2=\"-116.751\" y1=\"45.638\" y2=\"45.638\" gradientTransform=\"matrix(0 11.486 11.486 0 -510.889 1363.307)\" gradientUnits=\"userSpaceOnUse\"><stop offset=\"0\" stop-color=\"#97d9f6\"/><stop offset=\".92\" stop-color=\"#0f80cc\"/><stop offset=\"1\" stop-color=\"#0f80cc\"/></linearGradient></defs><path fill=\"#0f80cc\" d=\"M23.192 3.242H5.623a2.147 2.147 0 0 0-2.141 2.141v19.376A2.147 2.147 0 0 0 5.623 26.9h11.572c-.132-5.758 1.835-16.932 5.997-23.658\"/><path fill=\"url(#gp-icon-sqlite-SVGwuIXyeeC)\" d=\"M22.554 3.867H5.623a1.52 1.52 0 0 0-1.516 1.516v17.962a42 42 0 0 1 13.569-2.684a123.6 123.6 0 0 1 4.878-16.794\"/><path fill=\"#003b57\" d=\"M27.29 2.608c-1.2-1.073-2.66-.642-4.1.634q-.32.286-.638.625A25.4 25.4 0 0 0 17.1 15a10 10 0 0 1 .634 1.822c.036.14.069.272.1.384c.062.265.1.437.1.437s-.022-.083-.113-.346l-.059-.17l-.038-.094c-.16-.373-.6-1.16-.8-1.5c-.167.493-.315.954-.438 1.371a12 12 0 0 1 .908 2.8s-.03-.115-.171-.515a19 19 0 0 0-.9-1.708a4 4 0 0 0-.264 1.724a6 6 0 0 1 .493 1.383c.334 1.283.566 2.846.566 2.846l.02.263a26 26 0 0 0 .065 3.205a11.4 11.4 0 0 0 .584 3.1l.18-.1a13.9 13.9 0 0 1-.478-4.628a35.3 35.3 0 0 1 1.938-9.688c2.01-5.308 4.8-9.568 7.35-11.6c-2.326 2.1-5.474 8.9-6.417 11.418a45.7 45.7 0 0 0-2.254 8A6.2 6.2 0 0 1 21.39 20s1.233-1.521 2.674-3.693a26 26 0 0 0-2.755.733c-.7.294-.889.394-.889.394a24 24 0 0 1 4.215-2.007c2.676-4.215 5.592-10.2 2.656-12.824\"/>"],
			"stylelint": ["0 0 32 32","<path fill=\"#cfcfcf\" d=\"M16.19 29.434c3.063-10.949 2.974-11 5.187-18.806l.532.308c.29.166.526.029.526-.3V6.908c.588-2.057 1.047-3.647 1.183-4.123h2.4L30 6.474l-2.617 2.261l1.979 2.14l-13.04 18.559c-.063.105-.152.081-.132 0m1.425-23.6c.119 0 .214.065.214.147v1.906c0 .08-.1.145-.214.145h-3.22c-.119 0-.215-.065-.215-.146V5.978c0-.081.1-.147.214-.147h3.221Zm3.976-2.114l-3.543 2.046a.4.4 0 0 1 .066.213v1.909a.4.4 0 0 1-.1.259l3.579 2.066c.244.141.444.026.444-.255V3.976c-.003-.282-.202-.397-.446-.256M13.9 7.888v-1.91a.4.4 0 0 1 .066-.213l-3.549-2.046c-.244-.14-.444-.025-.444.256v5.981c0 .281.2.4.445.255L14 8.146a.4.4 0 0 1-.1-.259Zm1.783 21.546h.132c-3.062-10.949-2.974-11-5.187-18.806l-.532.308c-.289.166-.526.029-.526-.3V6.908c-.594-2.056-1.053-3.647-1.189-4.123h-2.4L2 6.474l2.616 2.261l-1.979 2.141Zm.217-17.417a.967.967 0 1 0-.967-.967a.967.967 0 0 0 .967.967m0 5.75a.967.967 0 1 0-.967-.967a.967.967 0 0 0 .967.968Zm0 5.752a.967.967 0 1 0-.967-.967a.967.967 0 0 0 .967.968Z\"/>"],
			"stylus": ["0 0 32 32","<g fill=\"#c2c2c2\"><path d=\"M6.32 20.78c.73-.87.8-1.77.25-3.43c-.36-1.06-.95-1.87-.52-2.53c.46-.7 1.45-.02.63.91l.16.12c.98.11 1.47-1.23.73-1.62c-1.93-1-3.63.94-2.88 3.19c.32.95.77 1.96.4 2.76a1.8 1.8 0 0 1-1.32 1.12c-.84.04-.28-1.9.7-2.38c.07-.05.2-.1.08-.25a2.1 2.1 0 0 0-2.3 1.2c-1.19 2.25 2.23 3.08 4.06.9m21.15-6.63c.28.68.7 1.36.45 1.96c-.2.51-.48.72-.78.77c-.41.08-.3-1.24.42-1.63c.06-.04.16-.21.07-.31a1.64 1.64 0 0 0-1.7.96c-.8 1.69 1.82 2.15 3.1.5c.52-.67.54-1.33.05-2.51c-.3-.76-.79-1.32-.49-1.82c.32-.53 1.1-.07.51.63l.13.08c.75.04 1.06-.96.49-1.2a1.83 1.83 0 0 0-2.25 2.57\"/><path d=\"M17.95 12.34c-.52-.42-1.98.28-2.39 1.3a16 16 0 0 1-2.05 4.04c-.8.88-.88.2-.8-.31a15 15 0 0 1 2-4.71c-.25-.35-1.79-.3-2.85 1.35c-.4.63-1.31 2.72-2.32 4.36c-.22.36-.5.1-.29-.73a40 40 0 0 1 1.88-5.68a39 39 0 0 1 6.92-.82c.26-.07.44-.3 0-.32a47 47 0 0 0-6.6.44a5 5 0 0 1 1.45-1.94a1.8 1.8 0 0 0-2.27.72a12 12 0 0 0-.82 1.45a24 24 0 0 0-3.98.86c-.78.3-.7 1.25-.22 1.07a32 32 0 0 1 3.82-1.1A30 30 0 0 0 7.57 18c-.44 2.5 1.1 2.48 1.86 1.5c.81-1.07 2.52-4.85 2.79-5.25c.08-.14.18-.06.13.06c-1.91 3.8-1.75 5.28-.2 4.95a5 5 0 0 0 2.2-1.96c.07-.15.2-.14.18-.07c-1.21 3.14-2.75 5.68-3.78 6.48c-.94.72-1.64-.84 1.68-3.08c.5-.34.27-.8-.29-.63a30 30 0 0 0-8.78 3.32c-.16.11-.31.21-.31.44c0 .14.25.09.36.01a23 23 0 0 1 7.69-2.87h.11q.17-.01.04.1l-.4.2c-1.77.69-2.83 2.2-2.46 2.99c.32.67 2.05.43 2.87-.01c2.01-1.1 3.47-3.23 4.47-6.18c.87-2.61 1.96-5.58 2.22-5.66m11.67 6.03a48 48 0 0 0-13.43.97c-.93.24-.67.73-.2.64l.2-.05a42 42 0 0 1 12.39-.24c.43.08 1.74-1.23 1.04-1.32m-10.76-.39c.91-.45 2.27-3.27 3.16-4.82c.06-.1.18-.02.1.06c-2.24 3.87-1.3 4.32-.4 4.27c1.2-.07 2.29-1.78 2.53-2.17c.1-.15.15-.03.1.08c-.06.18-.27.5-.46.92c-.27.6.02.84.25.95c.37.18 1.38.06 1.54-.56c-1-.02 1.41-4.79 1.66-5.08a1.7 1.7 0 0 0-2.2.97c-1.02 2.02-1.87 3.64-2.4 3.67c-1.05.06 1.2-4.5 1.55-4.64c-.22-.32-1.64-.19-2.43 1.04c-.28.44-2.02 3.52-2.45 4.02c-.75.9-.8.13-.6-.77a11 11 0 0 1 .36-1.12a5 5 0 0 1 1.36-1.85c2.2-2.44 3.46-4.42 2.96-5.2c-.44-.69-1.92-.38-2.86 1.04c-1.75 2.62-3.36 6.2-3.56 7.83s.99 1.76 1.8 1.36m.92-4.8c.07-.17.12-.22.26-.52a25 25 0 0 1 2.44-4.38c.42-.44 1.01.16-.05 1.8a17 17 0 0 1-2.12 2.64q-.32.34-.46.52q-.1.13-.1-.04\"/></g>"],
			"svelte": ["0 0 32 32","<path fill=\"#ff3e00\" d=\"M26.47 5.7a8.973 8.973 0 0 0-11.793-2.454L7.96 7.4a7.46 7.46 0 0 0-3.481 5.009a7.7 7.7 0 0 0 .8 5.058a7.4 7.4 0 0 0-1.151 2.8a7.8 7.8 0 0 0 1.4 6.028a8.977 8.977 0 0 0 11.794 2.458L24.04 24.6a7.47 7.47 0 0 0 3.481-5.009a7.67 7.67 0 0 0-.8-5.062a7.35 7.35 0 0 0 1.152-2.8A7.8 7.8 0 0 0 26.47 5.7\"/><path fill=\"#fff\" d=\"M14.022 26.64A5.41 5.41 0 0 1 8.3 24.581a4.68 4.68 0 0 1-.848-3.625a4 4 0 0 1 .159-.61l.127-.375l.344.238a8.8 8.8 0 0 0 2.628 1.274l.245.073l-.025.237a1.44 1.44 0 0 0 .271.968a1.63 1.63 0 0 0 1.743.636a1.5 1.5 0 0 0 .411-.175l6.7-4.154a1.37 1.37 0 0 0 .633-.909a1.4 1.4 0 0 0-.244-1.091a1.63 1.63 0 0 0-1.726-.622a1.5 1.5 0 0 0-.413.176l-2.572 1.584a5 5 0 0 1-1.364.582a5.415 5.415 0 0 1-5.727-2.06a4.68 4.68 0 0 1-.831-3.628A4.5 4.5 0 0 1 9.9 10.09l6.708-4.154a5 5 0 0 1 1.364-.581A5.41 5.41 0 0 1 23.7 7.414a4.68 4.68 0 0 1 .848 3.625a4 4 0 0 1-.159.61l-.127.375l-.344-.237a8.7 8.7 0 0 0-2.628-1.274l-.245-.074l.025-.237a1.44 1.44 0 0 0-.272-.968a1.63 1.63 0 0 0-1.725-.622a1.5 1.5 0 0 0-.411.176l-6.722 4.14a1.35 1.35 0 0 0-.631.908a1.4 1.4 0 0 0 .244 1.092a1.63 1.63 0 0 0 1.726.621a1.5 1.5 0 0 0 .413-.175l2.562-1.585a4.9 4.9 0 0 1 1.364-.581a5.42 5.42 0 0 1 5.728 2.059a4.68 4.68 0 0 1 .843 3.625a4.5 4.5 0 0 1-2.089 3.013l-6.707 4.154a4.9 4.9 0 0 1-1.364.581\"/>"],
			"svg": ["0 0 32 32","<path fill=\"#ffb13b\" stroke=\"#000\" stroke-width=\"3.71\" d=\"M7.73 14.44a2.2 2.2 0 1 0 0 3.11h16.54a2.2 2.2 0 1 0 0-3.11Z\"/><path fill=\"#ffb13b\" stroke=\"#000\" stroke-width=\"3.71\" d=\"M11.26 9.05a2.2 2.2 0 1 0-2.21 2.2l11.7 11.7a2.2 2.2 0 1 0 2.2-2.21Z\"/><path fill=\"#ffb13b\" stroke=\"#000\" stroke-width=\"3.71\" d=\"M17.56 7.73a2.2 2.2 0 1 0-3.12 0v16.53a2.2 2.2 0 1 0 3.12 0Z\"/><path fill=\"#ffb13b\" stroke=\"#000\" stroke-width=\"3.71\" d=\"M22.95 11.25a2.2 2.2 0 1 0-2.2-2.2L9.05 20.74a2.2 2.2 0 1 0 2.2 2.2Z\"/><path fill=\"#ffb13b\" d=\"M7.73 14.44a2.2 2.2 0 1 0 0 3.11h16.54a2.2 2.2 0 1 0 0-3.11Z\"/><path fill=\"#ffb13b\" d=\"M11.26 9.05a2.2 2.2 0 1 0-2.21 2.2l11.7 11.7a2.2 2.2 0 1 0 2.2-2.21Z\"/><path fill=\"#ffb13b\" d=\"M17.56 7.73a2.2 2.2 0 1 0-3.12 0v16.53a2.2 2.2 0 1 0 3.12 0Z\"/><path fill=\"#ffb13b\" d=\"M22.95 11.25a2.2 2.2 0 1 0-2.2-2.2L9.05 20.74a2.2 2.2 0 1 0 2.2 2.2Z\"/><path d=\"M2.1 16h27.8v9.82a4 4 0 0 1-4.07 4.08H6.17a4 4 0 0 1-4.07-4.08Z\"/><path fill=\"#fff\" d=\"M6.27 22.94a3.6 3.6 0 1 1 6.16-2.55H10.3a1.49 1.49 0 1 0-2.55 1.05a1.6 1.6 0 0 0 1.05.44a4 4 0 0 1 2.55 1.06a3.6 3.6 0 1 1-6.15 2.54h2.11a1.49 1.49 0 1 0 2.55-1.05a2 2 0 0 0-1.05-.44a4.4 4.4 0 0 1-2.55-1.05m13.36-6.16l-2.55 12.3h-2.11l-2.54-12.3h2.1l1.5 7.22l1.49-7.2Zm3.6 5.1h3.6v3.6a3.6 3.6 0 1 1-7.2 0v-5.1a3.6 3.6 0 0 1 7.2 0h-2.1a1.5 1.5 0 1 0-3 0v5.1a1.5 1.5 0 0 0 3 0V24h-1.5z\"/>"],
			"swift": ["0 0 32 32","<defs><linearGradient id=\"gp-icon-swift-SVGkG5neddW\" x1=\"-134.494\" x2=\"-134.497\" y1=\"-171.82\" y2=\"-171.89\" gradientTransform=\"matrix(240 0 0 -205.6 32295 -35312.585)\" gradientUnits=\"userSpaceOnUse\"><stop offset=\"0\" stop-color=\"#f88535\"/><stop offset=\"1\" stop-color=\"#fd2221\"/></linearGradient></defs><path fill=\"url(#gp-icon-swift-SVGkG5neddW)\" d=\"M19.422 4.007s6.217 3.554 7.844 9.2c1.466 5.1.292 7.534.292 7.534a8.9 8.9 0 0 1 1.742 2.8a4.83 4.83 0 0 1 .29 4.453s-.1-2.08-3.2-2.511c-2.841-.4-3.874 2.366-9.3 2.232A18.43 18.43 0 0 1 2 19.354C4.651 20.8 8.124 23.045 12.449 22.7s5.228-1.674 5.228-1.674A67 67 0 0 1 4.891 7.643c3.4 2.845 11.822 8.507 11.626 8.363A76 76 0 0 1 8.092 6.24s12.636 10.389 13.653 10.323c.418-.861 2.579-5.318-2.324-12.557Z\"/>"],
			"tailwind": ["0 0 32 32","<path fill=\"#44a8b3\" d=\"M9 13.7q1.4-5.6 7-5.6c5.6 0 6.3 4.2 9.1 4.9q2.8.7 4.9-2.1q-1.4 5.6-7 5.6c-5.6 0-6.3-4.2-9.1-4.9q-2.8-.7-4.9 2.1m-7 8.4q1.4-5.6 7-5.6c5.6 0 6.3 4.2 9.1 4.9q2.8.7 4.9-2.1q-1.4 5.6-7 5.6c-5.6 0-6.3-4.2-9.1-4.9q-2.8-.7-4.9 2.1\"/>"],
			"tex": ["0 0 32 32","<path fill=\"#cfcfcf\" d=\"M11.333 13.122c-.128-1.562-.241-2.756-2.287-2.756H7.91v8.4h2.145v.611l-3.083-.029l-3.082.029v-.611h2.144v-8.4h-1.15c-2.046 0-2.159 1.208-2.287 2.756H2l.284-3.367h9.362l.284 3.367h-.6Z\"/><path fill=\"#cfcfcf\" d=\"M19.289 22.53H10.41v-.61h1.506v-8.453H10.41v-.611h8.637l.412 3.367h-.6c-.213-1.833-.682-2.756-2.855-2.756h-2.213V17.2h.838c1.364 0 1.505-.6 1.505-1.662h.6v3.935h-.6c0-1.08-.142-1.662-1.505-1.662h-.838v4.106h2.216c2.472 0 3-1.108 3.3-3.225h.6Z\"/><path fill=\"#cfcfcf\" d=\"M27.727 19.186c-.54 0-1.96 0-2.415.029V18.6h1.179l-2.557-3.552l-2.529 3.381a4.1 4.1 0 0 0 1.295.171v.611c-.355-.029-1.576-.029-2.017-.029c-.4 0-1.548 0-1.875.029V18.6h.383a8 8 0 0 0 .824-.043c.5-.043.54-.085.667-.256l2.854-3.801l-3.153-4.418H19V9.47c.384.028 1.79.028 2.273.028c.582 0 1.918 0 2.429-.028v.611h-1.174l2.117 2.955l2.074-2.784a4.1 4.1 0 0 0-1.293-.17V9.47c.356.028 1.591.028 2.032.028c.4 0 1.534 0 1.861-.028v.611h-.369a5 5 0 0 0-.838.043c-.469.043-.526.071-.667.256l-2.4 3.21l3.591 5.01H30v.611c-.355-.025-1.818-.025-2.273-.025\"/>"],
			"text": ["0 0 32 32","<path fill=\"#c2c2c2\" d=\"M22.038 2H6.375a1.755 1.755 0 0 0-1.75 1.75v24.5A1.755 1.755 0 0 0 6.375 30h19.25a1.755 1.755 0 0 0 1.75-1.75V6.856Zm.525 2.844l1.663 1.531h-1.663ZM6.375 28.25V3.75h14.438v4.375h4.813V28.25Z\"/><path fill=\"#829ec2\" d=\"M8.125 15.097h13.076v1.75H8.125zm0 9.342h9.762v1.75H8.125zm0-4.676h15.75v1.75H8.125zm0-9.533h15.75v1.75H8.125z\"/>"],
			"toml": ["0 0 32 32","<path fill=\"#7f7f7f\" d=\"M22.76 6.83v3.25h-5v15.09h-3.5V10.08h-5V6.83Z\"/><path fill=\"#bfbfbf\" d=\"M2 2h6.2v3.09H5.34v21.8H8.2V30H2Zm28 28h-6.2v-3.09h2.86V5.11H23.8V2H30Z\"/>"],
			"tsconfig": ["0 0 32 32","<path fill=\"#007acc\" d=\"M23.827 8.243a4.4 4.4 0 0 1 2.223 1.281a6 6 0 0 1 .852 1.143c.011.045-1.534 1.083-2.471 1.662c-.034.023-.169-.124-.322-.35a2.01 2.01 0 0 0-1.67-1c-1.077-.074-1.771.49-1.766 1.433a1.3 1.3 0 0 0 .153.666c.237.49.677.784 2.059 1.383c2.544 1.1 3.636 1.817 4.31 2.843a5.16 5.16 0 0 1 .416 4.333a4.76 4.76 0 0 1-3.932 2.815a11 11 0 0 1-2.708-.028a6.53 6.53 0 0 1-3.616-1.884a6.3 6.3 0 0 1-.926-1.371a3 3 0 0 1 .327-.208c.158-.09.756-.434 1.32-.761l1.024-.6l.214.312a4.8 4.8 0 0 0 1.35 1.292a3.3 3.3 0 0 0 3.458-.175a1.545 1.545 0 0 0 .2-1.974c-.276-.4-.84-.727-2.443-1.422a8.8 8.8 0 0 1-3.349-2.055a4.7 4.7 0 0 1-.976-1.777a7.1 7.1 0 0 1-.062-2.268a4.33 4.33 0 0 1 3.644-3.374a9 9 0 0 1 2.691.084m-8.343 1.483l.011 1.454h-4.63v13.148H7.6V11.183H2.97V9.755a14 14 0 0 1 .04-1.466c.017-.023 2.832-.034 6.245-.028l6.211.017Z\"/><path fill=\"#99b8c4\" d=\"m27.075 25.107l.363-.361c1.68.055 1.706 0 1.78-.177l.462-1.124l.034-.107l-.038-.093c-.02-.049-.081-.2-1.13-1.2v-.526c1.211-1.166 1.185-1.226 1.116-1.4l-.46-1.136c-.069-.17-.1-.237-1.763-.191l-.364-.367a8 8 0 0 0-.057-1.657l-.047-.106l-1.2-.525c-.177-.081-.239-.11-1.372 1.124l-.509-.008c-1.167-1.245-1.222-1.223-1.4-1.152l-1.115.452c-.175.071-.236.1-.169 1.79l-.36.359c-1.68-.055-1.7 0-1.778.177L18.606 20l-.036.108l.038.094c.02.048.078.194 1.13 1.2v.525c-1.211 1.166-1.184 1.226-1.115 1.4l.459 1.137c.07.174.1.236 1.763.192l.363.377a8 8 0 0 0 .055 1.654l.047.107l1.208.528c.176.073.236.1 1.366-1.13l.509.006c1.168 1.247 1.228 1.223 1.4 1.154l1.113-.45c.176-.075.237-.102.169-1.795m-4.788-2.632a2 2 0 1 1 2.618 1.14a2.023 2.023 0 0 1-2.618-1.14\"/>"],
			"turbo": ["0 0 32 32","<g transform=\"translate(.02 .47)scale(.97041)\"><defs><linearGradient id=\"gp-icon-turbo-SVGItQiulID\" x1=\"-209.59\" x2=\"-223.36\" y1=\"167.02\" y2=\"153.25\" gradientTransform=\"matrix(1 0 0 -1 234 178)\" gradientUnits=\"userSpaceOnUse\"><stop offset=\"0\" stop-color=\"#0096ff\"/><stop offset=\"1\" stop-color=\"#ff1e56\"/></linearGradient></defs><path fill=\"#f5f5f5\" d=\"M16.1 6.9a9.1 9.1 0 1 0 9.1 9.1a9.1 9.1 0 0 0-9.1-9.1m0 13.81A4.71 4.71 0 1 1 20.81 16a4.7 4.7 0 0 1-4.71 4.71\"/><path fill=\"url(#gp-icon-turbo-SVGItQiulID)\" fill-rule=\"evenodd\" d=\"M16.86 5.41V2a14 14 0 0 1 0 28v-3.4a10.62 10.62 0 0 0 0-21.18ZM8.08 23a10.6 10.6 0 0 1-2.57-6.19h-3.4a14 14 0 0 0 3.56 8.59zm7.26 7v-3.4A10.6 10.6 0 0 1 9.15 24l-2.4 2.4a14 14 0 0 0 8.59 3.6\"/></g>"],
			"typescript": ["0 0 32 32","<path fill=\"#007acc\" d=\"M23.827 8.243a4.4 4.4 0 0 1 2.223 1.281a6 6 0 0 1 .852 1.143c.011.045-1.534 1.083-2.471 1.662c-.034.023-.169-.124-.322-.35a2.01 2.01 0 0 0-1.67-1c-1.077-.074-1.771.49-1.766 1.433a1.3 1.3 0 0 0 .153.666c.237.49.677.784 2.059 1.383c2.544 1.095 3.636 1.817 4.31 2.843a5.16 5.16 0 0 1 .416 4.333a4.76 4.76 0 0 1-3.932 2.815a11 11 0 0 1-2.708-.028a6.53 6.53 0 0 1-3.616-1.884a6.3 6.3 0 0 1-.926-1.371a3 3 0 0 1 .327-.208c.158-.09.756-.434 1.32-.761l1.024-.6l.214.312a4.8 4.8 0 0 0 1.35 1.292a3.3 3.3 0 0 0 3.458-.175a1.545 1.545 0 0 0 .2-1.974c-.276-.395-.84-.727-2.443-1.422a8.8 8.8 0 0 1-3.349-2.055a4.7 4.7 0 0 1-.976-1.777a7.1 7.1 0 0 1-.062-2.268a4.33 4.33 0 0 1 3.644-3.374a9 9 0 0 1 2.691.084m-8.343 1.483l.011 1.454h-4.63v13.148H7.6V11.183H2.97V9.755a14 14 0 0 1 .04-1.466c.017-.023 2.832-.034 6.245-.028l6.211.017Z\"/>"],
			"vb": ["0 0 32 32","<path fill=\"#00519a\" d=\"M6.67 7.836L9 18.915l2.336-11.079H16l-4.664 16.328H6.672L2 7.836Zm11.661 0h7.6a4.08 4.08 0 0 1 2.9 1.749a3.8 3.8 0 0 1 .571 2.04a4 4 0 0 1-.571 2.034a4.1 4.1 0 0 1-2.341 1.763a4.1 4.1 0 0 1 2.929 1.756a3.8 3.8 0 0 1 .58 2.1a4.66 4.66 0 0 1-.579 2.546a5.05 5.05 0 0 1-3.5 2.338h-7.589ZM23 14.252h1.166a1.754 1.754 0 0 0 0-3.5H23Zm0 7h1.39a2.047 2.047 0 0 0 0-4.089H23Z\"/>"],
			"vercel": ["0 0 32 32","<defs><linearGradient id=\"gp-icon-vercel-SVGhEEgheoe\" x1=\"1.459\" x2=\"1.096\" y1=\"32.377\" y2=\"32.82\" gradientTransform=\"matrix(113 0 0 -100 -112 3301)\" gradientUnits=\"userSpaceOnUse\"><stop offset=\"0\"/><stop offset=\"1\" stop-color=\"#fff\"/></linearGradient></defs><path fill=\"url(#gp-icon-vercel-SVGhEEgheoe)\" fill-rule=\"evenodd\" d=\"m16 3.611l14 24.778H2z\"/>"],
			"video": ["0 0 32 32","<mask id=\"gp-icon-video-SVGhzYdycph\"><path fill=\"#fff\" d=\"M0 0h32v32H0z\"/><g id=\"gp-icon-video-SVG3hbajdnT\"><rect id=\"gp-icon-video-SVGUeJ02cjk\" width=\"2.54\" height=\"2.54\" x=\"4.55\" y=\"4.54\" rx=\".64\"/><use y=\"3.82\" href=\"#gp-icon-video-SVGUeJ02cjk\"/><use y=\"7.64\" href=\"#gp-icon-video-SVGUeJ02cjk\"/><use y=\"11.46\" href=\"#gp-icon-video-SVGUeJ02cjk\"/><use y=\"15.28\" href=\"#gp-icon-video-SVGUeJ02cjk\"/><use y=\"19.1\" href=\"#gp-icon-video-SVGUeJ02cjk\"/></g><use x=\"20.36\" href=\"#gp-icon-video-SVG3hbajdnT\"/></mask><g mask=\"url(#gp-icon-video-SVGhzYdycph)\"><rect width=\"25.45\" height=\"28\" x=\"3.27\" y=\"2\" fill=\"#c0392b\" rx=\"2.55\"/><path fill=\"#e75749\" d=\"M3.28 16V4.55A2.55 2.55 0 0 1 5.82 2h20.34a2.55 2.55 0 0 1 2.55 2.55V16z\"/></g><path fill=\"#fff\" d=\"m13.46 12.1l6.35 3.85l-6.35 3.8z\"/>"],
			"vite": ["0 0 32 32","<g transform=\"translate(1.09 1.09)scale(.932)\"><mask id=\"gp-icon-vite-SVG6wOjtcbg\"><path fill=\"#fff\" d=\"M40.05 45.7c-.67.85-2.02.38-2.02-.7V34.7a2.26 2.26 0 0 0-2.27-2.25H24.4a1.13 1.13 0 0 1-.92-1.8l7.48-10.46c1.07-1.5 0-3.58-1.84-3.58H15.34a1.13 1.13 0 0 1-.92-1.8l9.7-13.56c.2-.3.55-.48.92-.48h28.9c.9 0 1.45 1.04.9 1.8l-7.47 10.46a2.26 2.26 0 0 0 1.84 3.58H60.6c.94 0 1.47 1.09.89 1.83z\"/></mask><g mask=\"url(#gp-icon-vite-SVG6wOjtcbg)\" transform=\"translate(1 6.8)scale(.393)\"><path fill=\"#9135ff\" d=\"M0 0h62v47H0z\"/><g filter=\"url(#gp-icon-vite-SVGEsqpVc1t)\"><ellipse cx=\"24\" cy=\"38\" fill=\"#eee6ff\" rx=\"15\" ry=\"6\"/></g><g filter=\"url(#gp-icon-vite-SVGEsqpVc1t)\"><ellipse cx=\"5\" cy=\"19\" fill=\"#eee6ff\" rx=\"30\" ry=\"10\"/></g><g filter=\"url(#gp-icon-vite-SVGQv8P6csY)\"><ellipse cx=\"4\" cy=\"18\" fill=\"#8900ff\" rx=\"30\" ry=\"6\"/></g><g filter=\"url(#gp-icon-vite-SVGQv8P6csY)\"><ellipse cx=\"9\" cy=\"36\" fill=\"#8900ff\" rx=\"31\" ry=\"6\"/></g><g filter=\"url(#gp-icon-vite-SVGQv8P6csY)\"><ellipse cx=\"10\" cy=\"37\" fill=\"#8900ff\" rx=\"31\" ry=\"6\"/></g><g filter=\"url(#gp-icon-vite-SVGEsqpVc1t)\"><ellipse cx=\"67\" cy=\"12\" fill=\"#eee6ff\" rx=\"22\" ry=\"14\"/></g><g id=\"gp-icon-vite-SVGhv7AFFBI\" filter=\"url(#gp-icon-vite-SVGQv8P6csY)\"><ellipse cx=\"68\" cy=\"16\" fill=\"#8900ff\" rx=\"22\" ry=\"4\"/></g><use href=\"#gp-icon-vite-SVGhv7AFFBI\"/><g filter=\"url(#gp-icon-vite-SVGQv8P6csY)\"><ellipse cx=\"15\" cy=\"10\" fill=\"#8900ff\" rx=\"4\" ry=\"29\" transform=\"rotate(40 15 10)\"/></g><g filter=\"url(#gp-icon-vite-SVGQv8P6csY)\"><ellipse cx=\"62\" cy=\"-5\" fill=\"#8900ff\" rx=\"4\" ry=\"29\" transform=\"rotate(38 62 -5)\"/></g><g filter=\"url(#gp-icon-vite-SVGQv8P6csY)\"><ellipse cx=\"56\" cy=\"7\" fill=\"#00c2ff\" rx=\"6\" ry=\"10\" transform=\"rotate(38 56 7)\"/></g><g id=\"gp-icon-vite-SVGpgnRAevd\" filter=\"url(#gp-icon-vite-SVGQv8P6csY)\"><ellipse cx=\"12\" cy=\"39\" fill=\"#8900ff\" rx=\"4\" ry=\"29\" transform=\"rotate(38 12 39)\"/></g><use href=\"#gp-icon-vite-SVGpgnRAevd\"/><g filter=\"url(#gp-icon-vite-SVGQv8P6csY)\"><ellipse cx=\"50\" cy=\"31\" fill=\"#8900ff\" rx=\"4.4\" ry=\"29\" transform=\"rotate(38 50 31)\"/></g><g filter=\"url(#gp-icon-vite-SVGQv8P6csY)\"><ellipse cx=\"52.6\" cy=\"33\" fill=\"#00c2ff\" rx=\"6\" ry=\"15\" transform=\"rotate(38 52.6 33)\"/></g></g><path fill=\"#fff\" d=\"M3.72 6.8C.1 11.98.08 20 3.72 25.2h2.45c-3.64-5.2-3.62-13.22 0-18.4zm24.56 0h-2.45c3.62 5.18 3.64 13.2 0 18.4h2.45c3.64-5.2 3.62-13.22 0-18.4\"/><defs><filter id=\"gp-icon-vite-SVGEsqpVc1t\" width=\"4\" height=\"4\" x=\"-2\" y=\"-2\" color-interpolation-filters=\"sRGB\"><feGaussianBlur stdDeviation=\"7.7\"/></filter><filter id=\"gp-icon-vite-SVGQv8P6csY\" width=\"4\" height=\"4\" x=\"-2\" y=\"-2\" color-interpolation-filters=\"sRGB\"><feGaussianBlur stdDeviation=\"4.6\"/></filter></defs></g>"],
			"vlang": ["0 0 32 32","<path fill=\"#536b8a\" d=\"M20.4 28.93L29.78 2.9a.5.5 0 0 0-.56-.72l-7.36.7a1.4 1.4 0 0 0-1.13.9l-8.66 24.87a.56.56 0 0 0 .57.8h7.16a.7.7 0 0 0 .57-.4Z\"/><path fill=\"#5d87bf\" d=\"m2.8 2.18l7.35.71a1.5 1.5 0 0 1 1.13.9l8.84 25.26a.28.28 0 0 1-.28.4h-7.21a1.3 1.3 0 0 1-1.14-.8L2.23 2.9a.5.5 0 0 1 .56-.72\"/>"],
			"vue": ["0 0 32 32","<path fill=\"#41b883\" d=\"M24.4 3.925H30l-14 24.15L2 3.925h10.71l3.29 5.6l3.22-5.6Z\"/><path fill=\"#41b883\" d=\"m2 3.925l14 24.15l14-24.15h-5.6L16 18.415L7.53 3.925Z\"/><path fill=\"#35495e\" d=\"M7.53 3.925L16 18.485l8.4-14.56h-5.18L16 9.525l-3.29-5.6Z\"/>"],
			"wasm": ["0 0 32 32","<path fill=\"#654ff0\" d=\"M19.15 2.06v.15a3.2 3.2 0 1 1-6.4 0v-.15H2.03v27.88H29.9V2.06Z\"/><path fill=\"#fff\" d=\"M8.5 17.09h1.84l1.27 6.71h.02l1.51-6.71h1.73l1.37 6.8h.03l1.44-6.8h1.8l-2.35 9.87h-1.83l-1.36-6.72h-.03l-1.46 6.72h-1.87Zm13.1 0h2.91l2.9 9.87h-1.9l-.64-2.2h-3.32l-.48 2.2H19.2Zm1.11 2.43l-.8 3.62h2.5l-.92-3.63Z\"/>"],
			"word": ["0 0 32 32","<defs><linearGradient id=\"gp-icon-word-SVG2m3AVb6p\" x1=\"4.494\" x2=\"13.832\" y1=\"-1712.086\" y2=\"-1695.914\" gradientTransform=\"translate(0 1720)\" gradientUnits=\"userSpaceOnUse\"><stop offset=\"0\" stop-color=\"#2368c4\"/><stop offset=\".5\" stop-color=\"#1a5dbe\"/><stop offset=\"1\" stop-color=\"#1146ac\"/></linearGradient></defs><path fill=\"#41a5ee\" d=\"M28.806 3H9.705a1.19 1.19 0 0 0-1.193 1.191V9.5l11.069 3.25L30 9.5V4.191A1.19 1.19 0 0 0 28.806 3\"/><path fill=\"#2b7cd3\" d=\"M30 9.5H8.512V16l11.069 1.95L30 16Z\"/><path fill=\"#185abd\" d=\"M8.512 16v6.5l10.418 1.3L30 22.5V16Z\"/><path fill=\"#103f91\" d=\"M9.705 29h19.1A1.19 1.19 0 0 0 30 27.809V22.5H8.512v5.309A1.19 1.19 0 0 0 9.705 29\"/><path d=\"M16.434 8.2H8.512v16.25h7.922a1.2 1.2 0 0 0 1.194-1.191V9.391A1.2 1.2 0 0 0 16.434 8.2\" opacity=\".1\"/><path d=\"M15.783 8.85H8.512V25.1h7.271a1.2 1.2 0 0 0 1.194-1.191V10.041a1.2 1.2 0 0 0-1.194-1.191\" opacity=\".2\"/><path d=\"M15.783 8.85H8.512V23.8h7.271a1.2 1.2 0 0 0 1.194-1.191V10.041a1.2 1.2 0 0 0-1.194-1.191\" opacity=\".2\"/><path d=\"M15.132 8.85h-6.62V23.8h6.62a1.2 1.2 0 0 0 1.194-1.191V10.041a1.2 1.2 0 0 0-1.194-1.191\" opacity=\".2\"/><path fill=\"url(#gp-icon-word-SVG2m3AVb6p)\" d=\"M3.194 8.85h11.938a1.193 1.193 0 0 1 1.194 1.191v11.918a1.193 1.193 0 0 1-1.194 1.191H3.194A1.19 1.19 0 0 1 2 21.959V10.041A1.19 1.19 0 0 1 3.194 8.85\"/><path fill=\"#fff\" d=\"M6.9 17.988q.035.276.046.481h.028q.015-.195.065-.47c.05-.275.062-.338.089-.465l1.255-5.407h1.624l1.3 5.326a8 8 0 0 1 .162 1h.022a8 8 0 0 1 .135-.975l1.039-5.358h1.477l-1.824 7.748h-1.727l-1.237-5.126q-.054-.222-.122-.578t-.084-.52h-.021q-.021.189-.084.561t-.1.552L7.78 19.871H6.024L4.19 12.127h1.5l1.131 5.418a5 5 0 0 1 .079.443\"/>"],
			"xml": ["0 0 32 32","<path fill=\"#f1662a\" d=\"m20.42 21.157l2.211 2.211L30 16l-7.369-7.369l-2.211 2.212L25.58 16Zm-8.84-10.314L9.369 8.631L2 16l7.369 7.369l2.211-2.211L6.42 16Zm5.831-3.166l1.6.437l-4.42 16.209l-1.6-.437z\"/>"],
			"yaml": ["0 0 32 32","<path fill=\"#ffe885\" d=\"M2 12.218c.755 0 1.51-.008 2.264 0l.053.038l2.761 2.758c.891-.906 1.8-1.794 2.7-2.7c.053-.052.11-.113.192-.1h1.823a1.4 1.4 0 0 1 .353.019c-.7.67-1.377 1.369-2.069 2.05L5.545 18.8c-.331.324-.648.663-.989.975c-.754.022-1.511.007-2.266.007c1.223-1.209 2.431-2.433 3.658-3.637c-1.321-1.304-2.63-2.62-3.948-3.927m10.7 0h1.839v7.566c-.611 0-1.222.012-1.832-.008v-4.994c-1.6 1.607-3.209 3.2-4.811 4.8c-.089.08-.166.217-.305.194c-.824-.006-1.649 0-2.474 0Q8.916 16 12.7 12.218m2.258.002c.47-.009.939 0 1.409 0c.836.853 1.69 1.689 2.536 2.532q1.268-1.267 2.539-2.532h1.4q-.008 3.784 0 7.567c-.471 0-.943.006-1.414 0q.008-2.387 0-4.773c-.844.843-1.676 1.7-2.526 2.536c-.856-.835-1.687-1.695-2.532-2.541c0 1.594-.006 3.188.006 4.781c-.472 0-.943.005-1.415 0q-.003-3.79-.003-7.57m8.301-.003c.472 0 .944-.007 1.416 0q-.007 3.083 0 6.166h3.782c.063.006.144-.012.191.045c.448.454.907.9 1.353 1.354q-3.371.007-6.741 0q.007-3.782-.001-7.565\"/>"],
			"yarn": ["0 0 32 32","<path fill=\"#2188b6\" d=\"M28.208 24.409a10.5 10.5 0 0 0-3.959 1.822a23.7 23.7 0 0 1-5.835 2.642a1.63 1.63 0 0 1-.983.55a62 62 0 0 1-6.447.577c-1.163.009-1.876-.3-2.074-.776a1.573 1.573 0 0 1 .866-2.074a4 4 0 0 1-.514-.379c-.171-.171-.352-.514-.406-.388c-.225.55-.343 1.894-.947 2.5c-.83.839-2.4.559-3.328.072c-1.019-.541.072-1.813.072-1.813a.73.73 0 0 1-.992-.343a4.85 4.85 0 0 1-.667-2.949a5.37 5.37 0 0 1 1.749-2.895a9.3 9.3 0 0 1 .658-4.4a10.45 10.45 0 0 1 3.165-3.661S6.628 10.747 7.35 8.817c.469-1.262.658-1.253.812-1.308a3.6 3.6 0 0 0 1.452-.857a5.27 5.27 0 0 1 4.41-1.7S15.2 1.4 16.277 2.09a18.4 18.4 0 0 1 1.533 2.886s1.281-.748 1.425-.469a11.33 11.33 0 0 1 .523 6.132a14 14 0 0 1-2.6 5.411c-.135.225 1.551.938 2.615 3.887c.983 2.7.108 4.96.262 5.212c.027.045.036.063.036.063s1.127.09 3.391-1.308a8.5 8.5 0 0 1 4.277-1.604a1.081 1.081 0 0 1 .469 2.11Z\"/>"],
			"zig": ["0 0 32 32","<path fill=\"#f7a41d\" d=\"M5.733 19.731v-7.467h2.8V8.531H2v14.933h3.547l3.36-3.733zm20.72-11.2l-3.36 3.733h3.174v7.467h-2.8v3.733H30V8.531z\"/><path fill=\"#f7a41d\" d=\"m26.875 6.707l-6.362 1.824H9.467v3.733h7.38L5.115 25.293l6.382-1.829h11.036v-3.733h-7.385z\"/>"],
			"zip": ["0 0 32 32","<defs><linearGradient id=\"gp-icon-zip-SVGNeEntbnR\" x1=\"17.6\" x2=\"21.1\" gradientUnits=\"userSpaceOnUse\"><stop offset=\"0\" stop-color=\"#4d4d4d\"/><stop offset=\".5\" stop-color=\"#fff\"/><stop offset=\"1\" stop-color=\"#4d4d4d\"/></linearGradient><linearGradient id=\"gp-icon-zip-SVGsty6fc2A\" x1=\"17\" x2=\"20.4\" href=\"#gp-icon-zip-SVGNeEntbnR\"/><linearGradient id=\"gp-icon-zip-SVGbqzOPdKN\" x1=\"18.1\" x2=\"19.34\" href=\"#gp-icon-zip-SVGNeEntbnR\"/><linearGradient id=\"gp-icon-zip-SVGDGBx3ccM\" x1=\"16\" x2=\"21.4\" href=\"#gp-icon-zip-SVGNeEntbnR\"/></defs><path fill=\"#c09553\" d=\"M27.67 27.67V17.33L23 15V2H4.33v28h23.34Zm-4.67 0v-9.11l2.33 1.22v7.89Z\"/><g id=\"gp-icon-zip-SVGU0XEsdkn\"><path id=\"gp-icon-zip-SVG8Q3dPe1z\" fill=\"url(#gp-icon-zip-SVGNeEntbnR)\" d=\"M17.65 7.16h3.45v1h-3.45z\"/><use y=\"2.3\" href=\"#gp-icon-zip-SVG8Q3dPe1z\"/><use y=\"4.6\" href=\"#gp-icon-zip-SVG8Q3dPe1z\"/><use y=\"6.9\" href=\"#gp-icon-zip-SVG8Q3dPe1z\"/><use y=\"9.2\" href=\"#gp-icon-zip-SVG8Q3dPe1z\"/><use y=\"11.5\" href=\"#gp-icon-zip-SVG8Q3dPe1z\"/><use y=\"13.8\" href=\"#gp-icon-zip-SVG8Q3dPe1z\"/><use y=\"16.1\" href=\"#gp-icon-zip-SVG8Q3dPe1z\"/><use y=\"18.4\" href=\"#gp-icon-zip-SVG8Q3dPe1z\"/></g><use x=\"-1.41\" y=\"1.16\" href=\"#gp-icon-zip-SVGU0XEsdkn\"/><use y=\"20.7\" href=\"#gp-icon-zip-SVG8Q3dPe1z\"/><use x=\"-1.41\" y=\"21.84\" href=\"#gp-icon-zip-SVG8Q3dPe1z\"/><path fill=\"url(#gp-icon-zip-SVGsty6fc2A)\" d=\"M20.1 5.9a.55.55 0 0 0-.55-.5v.5h.08l.2 2.55H17.6l.2-2.5h.1v-.57h-.04a.55.55 0 0 0-.55.5L17 16.48a.5.5 0 0 0 .5.53h2.45a.5.5 0 0 0 .5-.53Zm-1.38 10.51a1.17 1.17 0 1 1 1.17-1.17a1.17 1.17 0 0 1-1.17 1.17\"/><path fill=\"url(#gp-icon-zip-SVGbqzOPdKN)\" d=\"M18.1 3.8h1.24v3.06H18.1z\"/><path fill=\"url(#gp-icon-zip-SVGDGBx3ccM)\" d=\"M21.4 4.56a2.55 2.55 0 0 0-2.55-2.55h-.28a2.55 2.55 0 0 0-2.43 3.3a8 8 0 0 1 .26 2.57a1.8 1.8 0 0 0 .64 1.27l.1-3.44a.6.6 0 0 1 .6-.55h.15V3.6h1.65v1.56h.1a.6.6 0 0 1 .6.55l.12 3.46a1.8 1.8 0 0 0 .67-1.3v-.2a8 8 0 0 1 .24-2.3a3 3 0 0 0 .13-.8\"/>"],
		}
		const FILE_ICON_SVGS_LIGHT = {
			"astro": ["0 0 32 32","<path fill=\"url(#gp-icon-astro-light-SVGjSGnPd0t)\" d=\"M11.025 20.499c-.532 1.75-.154 4.184 1.105 5.331v-.042l.042-.112c.154-.741.756-1.203 1.526-1.175c.713.014 1.12.392 1.217 1.217c.042.308.042.616.056.938v.098c0 .7.196 1.371.588 1.959c.35.56.84.993 1.497 1.287l-.028-.056l-.028-.112c-.49-1.469-.14-2.49 1.147-3.358l.392-.266l.868-.573a4.25 4.25 0 0 0 1.791-3.037c.07-.532 0-1.05-.154-1.553l-.21.14c-1.945 1.035-4.17 1.4-6.325.98c-1.301-.197-2.56-.56-3.498-1.652z\"/><path fill=\"#17191e\" d=\"M4.925 20.191s3.736-1.82 7.486-1.82l2.84-8.759c.098-.42.406-.7.756-.7s.644.28.756.714l2.826 8.746c4.45 0 7.487 1.82 7.487 1.82L20.709 2.84c-.168-.518-.49-.84-.896-.84h-7.612c-.406 0-.7.322-.896.84z\"/><defs><linearGradient id=\"gp-icon-astro-light-SVGjSGnPd0t\" x1=\"8.19\" x2=\"16.91\" y1=\"23\" y2=\"18.89\" gradientTransform=\"translate(-.673 -2.198)scale(1.3993)\" gradientUnits=\"userSpaceOnUse\"><stop offset=\"0\" stop-color=\"#d83333\"/><stop offset=\"1\" stop-color=\"#f041ff\"/></linearGradient></defs>"],
			"babel": ["0 0 32 32","<path fill=\"#fbc02d\" d=\"M26.72 11.13a1.5 1.5 0 0 1-.35.73l-.11-.07a3 3 0 0 0 .17-.53v-.05q-.1 0-.2.33h-.04l-.03-.1h-.03c-.54 1.48-.78 2.18-1.27 3.32q-.14.44-.24.5l.06.03a1 1 0 0 1-.1.43a5 5 0 0 1-.46 1.09l.05.3a.04.04 0 0 1-.05.06h-.05q-.02-.13-.1-.12h-.02a1 1 0 0 0-.16.4h.05a.2.2 0 0 0 .1-.19h.16a.3.3 0 0 0-.06.2l.02.05l-.06.16v.03a.3.3 0 0 1 .2.06l.16-.07h.7l.2-.08h.59l.03-.05v.02a1 1 0 0 1 .4.02v.03h-.1v.06l.1-.04q.02 0 .03.05l-.2.04l-.01-.02l-.13.03h-.1q0 .06.05.06h.1l.43-.05l.2-.02v.02l.1-.03l.15-.02c.12 0 .1 0 .38-.05v-.03v.03a2 2 0 0 0 .56-.12l-.02-.05l-.2.02l-.4.02v-.03l.2-.03h.1l.04-.03v.03a7 7 0 0 0 1.79-.24c.06 0 .06-.06.1-.2l-.07-.01a2 2 0 0 1-.4.06l-.03-.05V17h.2l.24-.07c.02.02-.02.03 0 .03h.03q.04 0 .04-.06l-.03-.05a1 1 0 0 0-.32.08v-.02h-.17q0-.06-.06-.06h-.1q-.13-.01-.2.05v-.03h-.1l-.06.04v-.02l-.05.03v-.03l-.14-.01h-.04v.05l.08.02h.1l.04.02h.06l-.55.1h-.05c-.03 0 .02-.02 0-.02l-.05-.05h.2l.14-.06v-.05a3 3 0 0 1-.6.05v-.05c.5-.06.33-.02.5-.07l.02.02l.07-.03h.04a2 2 0 0 0 .6-.08h.1c0-.06.1-.06.1-.06v-.06c-.61.13-.78.09-.95.14v-.02l-.2.02l-.06.03q0-.03-.02-.03c-.02 0 0 0-.04.03l.04-.03l-.53.1a.02.02 0 0 0-.03-.04a3 3 0 0 1-.57.1l-.07.03h-.25l-.14.03q0-.02-.03-.02l-.2.04c-.06 0 0 0-.03-.02l-.06.02h-.26l-.4.06H25q-.22 0-.22-.06q.02-.24.1-.25v.05h.04q.07-.03.07-.08v-.05h-.05v-.15l.15-.2v.04h.06v-.05l-.05-.05l.1-.06v-.02h-.07v-.08a2 2 0 0 0 .22-.56l.06.02q.06.02.05-.06h-.06a.2.2 0 0 1 .02-.13a.3.3 0 0 0 .1-.27a.02.02 0 0 1 .04.02q.1-.06.17-.32a11 11 0 0 0 .55-1.4a8 8 0 0 0 .5-1.62h-.07l-.02.1l-.08-.02a.6.6 0 0 1 .13-.4l.05.2h.06l.04-.24q0-.04-.06-.04l-.05.03v-.3Zm-.65.8q-.02.1-.07.1v-.1zm-.23.53q.1-.34.16-.4v.04q-.04.32-.14.33v.13a.3.3 0 0 0-.05.16h-.03v-.18q.03 0 .06-.1Zm-.08.3l-.06.21h-.03v-.1q.04-.1.1-.11m-1.49 3.29l.02.04q.06 0 .05-.04v-.03zm.7.59v.02q.08 0 .13-.22l-.05-.02zm4.59.16v.02l-.04.06l.1-.03v-.1l-.06.1c0-.04.1-.07.03-.1c-.02.04 0 .04-.03.05m.17.16h.12c0-.04-.08-.05-.1-.05h-.02Zm-2.52.1l.07.05h-.14zm.27-.02v.03h-.1v-.02Zm-1.05.1q0 .03.03.03l.23-.04q.04 0 .05.04l-.47.03l.05.02v-.02l-.17.01v-.02h.15l.14-.04Zm.5-.03v.02c-.03 0 .03 0 0 .03h-.18Zm1.09.37v.05h.1h-.06l.1-.04c.61-.07.7-.04.67-.1v-.04a4 4 0 0 1-.83.13Zm.96-.08h.1v-.04h-.1Zm-2.68.17c.03 0-.03.03 0 .02l.32-.02v.02l-.17.04a.02.02 0 0 0-.03-.02h-.13Zm1.47-.04v.05c.13-.02.07 0 .1-.04v.03h.1v-.06h-.2Zm-3.21.4l.83-.07v-.05l-.66.06l-.15-.03Zm-11.75-4.46a10 10 0 0 0-.92 1.17q-.35.37-.34.44q-.1.06-.08.13l-.04-.02a.7.7 0 0 1-.46.32l-.2.05q-.04 0-.04.07h.07v.03l-.17.07l-.33.07h-.17c-.02.03.13 0 .07.02l-.2.06q-.2.04-.2-.04h-.03q0 .1-.04.1l.04-.01l-.02-.08l-.37.09l.04.02h-.06l-.05.03h-.06l-.1.03h-.1c-.1.1 0 .1 0 .1h.2v.1c-.5.1-.1 0-.26.04h.1v.1a.4.4 0 0 0-.2 0a1 1 0 0 0-.4.3c0 .1-.3.23 1.1-.1h.15q0-.03.03-.03l.17-.02l.3-.07l-.06.04q0-.02.02-.03h.1l.03.08l-1.17 1.88l-.27.32l-.13.43l.16-.05l-.05.17l.02.05l.04.04q-.03 0-.02.03v.02h.05q.12-.11.1-.2h.17v.05q-.07.02-.08.12v.03h.02c.44-.47 1.49-2.07 2.32-3.16q-.04-.17 1.32-.48h.03a3 3 0 0 1-.2 1.03a3 3 0 0 0-.17.53a4 4 0 0 0-.2.72l-.3 1.04a9 9 0 0 0-.48 1.7h.08l.05-.03q0 .02.03.02v-.08h.1q.1 0 .12-.16q0-.2.1-.22a2 2 0 0 1 .15-.52a2 2 0 0 1 .18-.57q.19-.66.27-.68l.02.06l-.1.23a11 11 0 0 1-.47 1.63l.05.2h.03a43 43 0 0 0 1.66-4.9a.7.7 0 0 1 .3-.49l-.03-.04v-.03a.3.3 0 0 0 .16-.1q0-.02-.21-.08l.42-1.82a12 12 0 0 0 .26-1.43v-.03a1 1 0 0 1-.25-.22v-.13h-.02q-.4.6-1.56 2.08Zm.6.42a1 1 0 0 1-.1.53q-.05.49-.36.56v-.02l-.17.06l-.08.02h-.12l-.01-.07a11 11 0 0 1 .78-1.1h.06Zm-.4 1.13l.04-.02v.05l-.46.14l-.1.05h-.1q0-.08.6-.22Zm-2.83.77l.07-.02v-.05h-.08Zm2.16-.07l.04.06l-.13.05h-.06l-.23.07h-.06l-.06-.02l.37-.1zm.27-.05l.27-.06v.02l-.35.1zm-2.8.76l.12-.03v.05c-.04 0 0 0-.07.05l-.3.05v-.03Zm.34-.06q.05-.02.06.04l-.08.02q-.04 0-.07-.04h.1Zm-1.32 3.31a.05.05 0 0 0 .08.04s.05 0 .04-.1l-.06.02l-.05.04Zm2.9.78a.05.05 0 0 1 .07.04v.03h-.1v-.06Zm4.2-8.38a9 9 0 0 1-.8.5v.06l.1-.03l.03.04l.05-.03h.03v.03a3 3 0 0 1-.56.43l.03.05l-.08-.02l-.1.04l.1.1l-.1-.03a.5.5 0 0 0-.37.27v.05l.2-.15v.1h-.07l.07.1a2 2 0 0 1 .4-.34q.1.04.1.07h.08a4 4 0 0 1 1.19-.64v.05q-.1.15-.14.16l.03.1a10 10 0 0 1-.54 1.36a38 38 0 0 1-2.08 4.31l.04.08l.26-.1h.03v.05h.06l.05-.03H14v.08l-.1.23a1 1 0 0 0-.17.4v.04h.05a3 3 0 0 0 .51-.75a9 9 0 0 0 1.5-.56a1.4 1.4 0 0 0 .8-.28v-.03l-.15.04h-.02v-.02a1 1 0 0 0 .53-.17q.74-.57 1.13-.81q1.19-.86 1.1-1.67a3 3 0 0 0-.5-.65q0-.1.34-.3l.7-.6a2 2 0 0 0 .26-.95v-.1q-.05-.46-.67-.75a3 3 0 0 0-1.33-.27a8 8 0 0 0-2.06.56Zm3.67 0v.1l-.78-.33c.5.02.8.1.8.27Zm-3.08 2.16q.1-.42.2-.47l.57-1.3q0-.11.35-.2h.1v.09l.45-.07q.7-.06.7.27h.05v-.12H19a.4.4 0 0 1 .2.27a.5.5 0 0 1-.1.26q-.06 0-.06-.08h-.05l-.02.16q-.35.53-.5.54q-.13.19-.17.19a3 3 0 0 1-.6.43a8 8 0 0 0-1.19.47h-.1v-.1a1 1 0 0 1 .13-.34m3.17-1.58v.06q-.05 0-.16-.25v-.05q.06 0 .15.24m-5.01.61v.03l-.08.03h-.03v-.05Zm1.65-.04v.08q-.02 0-.1.1v-.04a.3.3 0 0 0 .07-.14Zm-.25.54v.1h-.02v-.1Zm-.06.2q0 .11-.07.12h-.03l.04-.14zm-.12.25v.02l-.05.1h-.05v-.04q.08 0 .07-.1Zm-.1.24l-.04.13h-.02v-.13Zm2.77.1l.1.07a.04.04 0 0 1-.04.05l-.1-.04v-.07Zm-2.18.29v.05h-.1v-.04Zm1.77.18c.1.04.1.1.1.1v.02a.2.2 0 0 1-.2-.1Zm-2.28.56a6 6 0 0 0 1.47-.44h.16a1 1 0 0 1 .76.2v.1q-.18.52-.4.62l-.7.54a7 7 0 0 1-.83.5a6 6 0 0 1-1.51.7h-.03q.03-.14 1.09-2.23Zm.74-.3v.03h-.1v-.02Zm2.48-.1v.2q-.03.1-.07.1l-.03-.38q.1 0 .1.1Zm-4.18 1.76q-.07.25-.12.25v-.01a.3.3 0 0 1 .1-.24m.7.97a8 8 0 0 0 1.64-.86v.05q0 .05-.23.2a5 5 0 0 0-.81.45q-.75.26-.74.32a8 8 0 0 0-.86.37l-.14-.04a.2.2 0 0 1 .12-.2l.22.03l.42-.14v-.05h-.16a2 2 0 0 1 .47-.2h.08q-.2.02-.24.13a.05.05 0 0 0 .06.05zm.44-.27a1 1 0 0 0-.37.16h-.03v-.05a.6.6 0 0 0 .34-.16q.05 0 .06.04Zm-1.89.66l.06.03c0 .16-.1.25-.15.25l-.16-.04v-.07s0-.05.05-.06s.06.02.06.07l.14-.17Zm-8.88-6.45a10 10 0 0 1-1.05.67v.07l.1-.04q.08-.02.08.06l.07-.04h.04v.03a4 4 0 0 1-.74.57l.04.06h-.03l-.08-.03s0 .04-.1.04v.04l.08.1l-.1-.03a.7.7 0 0 0-.49.35l.05.07a1 1 0 0 1 .23-.2v.1l-.1.05l.1.13a3 3 0 0 1 .54-.45q.15.03.15.09h.06a6 6 0 0 1 1.58-.85v.07q-.15.2-.2.21l.05.13a12 12 0 0 1-.71 1.79a51 51 0 0 1-2.73 5.68l.04.1a1 1 0 0 0 .35-.13h.04v.06h.07l.1-.04q-.03.02.05.01v.07a.6.6 0 0 1-.12.32a2 2 0 0 0-.24.54v.03h.07a4 4 0 0 0 .67-.97a11 11 0 0 0 1.99-.75a2 2 0 0 0 1.04-.35v-.04l-.17.04h-.04v-.03a2 2 0 0 0 .7-.23q.98-.77 1.48-1.08q1.55-1.14 1.47-2.18a4 4 0 0 0-.69-.87q0-.13.47-.41l.9-.8a2.4 2.4 0 0 0 .37-1.24l-.01-.14q-.07-.6-.9-.97a3.4 3.4 0 0 0-1.75-.35a11 11 0 0 0-2.73.74m4.86.06l-.03.07l-.99-.42q1 .04 1.02.35M6.08 14.7q.1-.55.22-.63l.76-1.68q0-.16.5-.24h.1v.1q.5-.1.6-.1q.89-.07.94.37h.07l-.02-.18h.07a.5.5 0 0 1 .29.36a.5.5 0 0 1-.16.34q-.07 0-.08-.1H9.3l-.02.21q-.46.7-.66.7l-.22.25a4 4 0 0 1-.79.59a10 10 0 0 0-1.56.6l-.14-.03v-.1a1 1 0 0 1 .18-.45Zm4.16-2.08v.1q-.05-.02-.2-.35v-.06q.08 0 .2.32Zm-6.61.82v.02l-.1.04h-.04v-.06Zm2.18-.06v.1q-.04 0-.12.15v-.07a.3.3 0 0 0 .1-.18Zm-.34.7l.02.14h-.04v-.1Zm-.08.25q0 .16-.1.18h-.06a.4.4 0 0 0 .07-.17Zm-.3.65l-.01.2h-.04L5.02 15Zm3.66.14l.15.1a.06.06 0 0 1-.06.07a.3.3 0 0 0-.15-.06v-.1Zm-2.87.4v.05h-.15v-.05Zm2.32.23l.15.1v.06a.3.3 0 0 1-.26-.15Zm-2.98.72a8 8 0 0 0 1.92-.56l.2-.02a1.2 1.2 0 0 1 1 .24v.14q-.23.7-.53.84l-.9.72a9 9 0 0 1-1.08.66a8 8 0 0 1-2.01.93h-.04q.05-.2 1.43-2.95m.98-.38v.03h-.16v-.02Zm3.25-.14l.02.26q0 .1-.1.1l-.05-.45c.1.03.1.06.12.1Zm-5.5 2.33q-.08.34-.15.35v-.03a.4.4 0 0 1 .15-.32m.9 1.27A12 12 0 0 0 7 18.42v.06q0 .04-.3.27a6 6 0 0 0-1.06.6q-.99.34-.97.42a11 11 0 0 0-1.14.5a.4.4 0 0 1-.19-.04a.3.3 0 0 1 .16-.3a1 1 0 0 1 .3.05a3 3 0 0 1 .55-.18v-.07l-.22.02a3 3 0 0 1 .63-.3h.1v.03q-.26.01-.3.17a.06.06 0 0 0 .07.06zm-1.11-.82v.03a.06.06 0 0 1-.07.08v-.03a.1.1 0 0 1 .07-.08m1.68.47a2 2 0 0 0-.47.2H4.9v-.06a.7.7 0 0 0 .44-.2q.1 0 .1.06Zm-1.78.5l.14-.03v.04l-.1.04h-.1q.03-.04.1-.07m-.73.4l.07.04q-.03.3-.18.32l-.22-.05v-.1q-.02-.06.06-.07c.08 0 .07.02.07.1l.2-.2ZM23 11.18l-.06-.01l-.96.15l-.13-.02l-.25.05l-.47.2l.04.06l.1-.03h.16l-.02.16a.4.4 0 0 0-.27.3q-.34.14-.34.21v.04h.03l.07-.05l.07.1l.01.12q0 .05-1.15 2.42q-.99 2.28-1.05 2.5q-.34.1-.4.28q0 .06.21.08v.06l-.06.1v.12q0 .1.5.14q0-.03.04-.03a2 2 0 0 1-.06.43h.03a1 1 0 0 0 .2-.4q.1 0 .14.14a5 5 0 0 0-.43.98l.03.06h.04a8 8 0 0 1 .58-1.28l2.06-.2l.06-.05q0 .04.03.03h.07l.05-.04q0 .04.03.03l.74-.06q.3-.03.28-.18q0-.05.35-.09l.1.02q0-.03.35-.06q0-.2.12-.2v-.06l-.23.05l-.3-.04l-.1.04l-.51.02l-.06.03q0-.03-.04-.02l-.1.03l-.16-.04l-.06.03h-.13v-.02q1-.1 1-.27q.04 0 .05.06l.2-.05v-.06l-1.58.05q0 .02-.03.03h-.2l-.1.03l-.1-.03a2 2 0 0 0-.45.08h-.45l-.36.03l-.16-.02a8 8 0 0 1 .62-1.55a1.4 1.4 0 0 1 .33-.59l.1.03l.26-.08l.13.02a3 3 0 0 0 .76-.2l.16.03l.2-.04l.57-.05a4 4 0 0 0 .8-.16v-.06q-.16 0-.17-.06q0-.12-.24-.1v-.06l.16-.04l.41-.04v-.06h-.25v-.06l.16-.02q.07 0 .06-.06q-.32 0-.33-.03a14 14 0 0 1-2.28.04l-.1.04l-.03-.08a5 5 0 0 1 .7-1.27a.3.3 0 0 1-.05.15v.02H22q.25-.56.4-.58c.48-.04-.06-.07.95-.23l.1.03q.6-.12 1.66-.25v-.06l-.4.04v-.06a.2.2 0 0 0 .13-.05v.03l.1-.04l.14.02l.31-.06l.23-.02q.1-.05.1-.1v-.03h-.2q-.03-.06.03-.07l.44-.04l.2-.05q0 .03.04.03l.07-.04h.2a1 1 0 0 1 .27-.17l-.07-.1l-.3.01l-.04-.1q0-.02.2-.07l.06.02l.06-.03a.02.02 0 0 0 .03.02l.05-.03a.02.02 0 0 0 .04.03h.02v-.06h-.3l-.08.03v-.03l-2.35.2h-.3q0 .04-.04.04l-.06-.03l-.2.05h-.24l-.12.03c-.04 0 1.1-.06 1.06-.08l-.2.05h-.27l-.14.04l-.12-.02q-.08 0-.44.1Zm.07.19q0 .05.06.03v.06h-.1l-.08-.02l-.1.04h.02l-.16-.02v-.02zm.5-.06v.04l-.25.05h-.03l.03-.06zm-2.57.3h.1v-.06H21Zm.7-.06h.06l.06.03a.05.05 0 0 1-.05.06h-.1q-.02-.08.06-.1Zm2.3.12v.03l-.2.02v-.03Zm-.58.1v.02h-.13v-.02Zm.16.13q.05 0 .06.05l-.17.02v-.06zm-.3.06V12l-.23.02v-.03Zm-1.51 1.2v.03h.06l.02-.1v-.06q-.05 0-.1.13Zm-2.4 3.52a2 2 0 0 1-.12.44h-.1a2 2 0 0 1 .16-.43zm1.09.94q0 .05-.15.1h-.27v-.07h.4Zm.2.02v.03h-.16v-.02Z\"/>"],
			"config": ["0 0 32 32","<path fill=\"#40535b\" d=\"m23.265 24.381l.9-.894c4.164.136 4.228-.01 4.411-.438l1.144-2.785l.085-.264l-.093-.231c-.049-.122-.2-.486-2.8-2.965V15.5c3-2.89 2.936-3.038 2.765-3.461l-1.139-2.814c-.171-.422-.236-.587-4.37-.474l-.9-.93a20 20 0 0 0-.141-4.106l-.116-.263l-2.974-1.3c-.438-.2-.592-.272-3.4 2.786l-1.262-.019c-2.891-3.086-3.028-3.03-3.461-2.855L9.149 3.182c-.433.175-.586.237-.418 4.437l-.893.89c-4.162-.136-4.226.012-4.407.438l-1.146 2.786l-.09.267l.094.232c.049.12.194.48 2.8 2.962v1.3c-3 2.89-2.935 3.038-2.763 3.462l1.138 2.817c.174.431.236.584 4.369.476l.9.935a20.2 20.2 0 0 0 .137 4.1l.116.265l2.993 1.308c.435.182.586.247 3.386-2.8l1.262.016c2.895 3.09 3.043 3.03 3.466 2.859l2.759-1.115c.436-.173.588-.234.413-4.436m-11.858-6.524a4.957 4.957 0 1 1 6.488 2.824a5.014 5.014 0 0 1-6.488-2.824\"/>"],
			"db": ["0 0 32 32","<path fill=\"#74777c\" d=\"M8.562 15.256A21.2 21.2 0 0 0 16 16.449a21.2 21.2 0 0 0 7.438-1.194c1.864-.727 2.525-1.535 2.525-2V9.7a10.4 10.4 0 0 1-2.084 1.076A22.3 22.3 0 0 1 16 12.078a22.4 22.4 0 0 1-7.879-1.3A10.3 10.3 0 0 1 6.037 9.7v3.55c0 .474.663 1.278 2.525 2.006m0 6.705a15.6 15.6 0 0 0 2.6.741a25 25 0 0 0 4.838.453a25 25 0 0 0 4.838-.452a15.6 15.6 0 0 0 2.6-.741c1.864-.727 2.525-1.535 2.525-2v-3.39a10.7 10.7 0 0 1-1.692.825A23.5 23.5 0 0 1 16 18.74a23.5 23.5 0 0 1-8.271-1.348a11 11 0 0 1-1.692-.825v3.393c0 .466.663 1.271 2.525 2.001M16 30c5.5 0 9.963-1.744 9.963-3.894v-2.837a10.5 10.5 0 0 1-1.535.762l-.157.063A23.5 23.5 0 0 1 16 25.445a23.4 23.4 0 0 1-8.271-1.351l-.157-.063a10.5 10.5 0 0 1-1.535-.762v2.837C6.037 28.256 10.5 30 16 30\"/><ellipse cx=\"16\" cy=\"5.894\" fill=\"#74777c\" rx=\"9.963\" ry=\"3.894\"/>"],
			"firebasehosting": ["0 0 32 32","<path fill=\"#ff9100\" d=\"M11.84 29.2c1.17.47 2.44.75 3.78.8c1.81.06 3.52-.31 5.06-1.02c-1.84-.72-3.51-1.78-4.93-3.1a8.5 8.5 0 0 1-3.9 3.32Z\"/><path fill=\"#ffc400\" d=\"M15.74 25.88c-3.25-3-5.22-7.35-5.05-12.12c0-.15.01-.31.02-.46a8.5 8.5 0 0 0-4.39.05c-.87 1.52-1.39 3.26-1.46 5.13c-.17 4.82 2.75 9.03 6.98 10.73a8.37 8.37 0 0 0 3.9-3.32Z\"/><path fill=\"#ff9100\" d=\"M15.74 25.88a8.4 8.4 0 0 0 1.27-4.15c.14-4.02-2.56-7.47-6.3-8.44c0 .15-.02.31-.02.46a15.69 15.69 0 0 0 5.05 12.12Z\"/><path fill=\"#dd2c00\" d=\"M16.59 2c-2.13 1.7-3.81 3.95-4.83 6.54a15.6 15.6 0 0 0-1.05 4.75a8.41 8.41 0 0 1 6.3 8.44a8.27 8.27 0 0 1-1.27 4.15a15.8 15.8 0 0 0 4.93 3.1c3.7-1.71 6.32-5.38 6.47-9.73c.1-2.82-.98-5.33-2.51-7.45c-1.62-2.24-8.04-9.79-8.04-9.79Z\"/><circle cx=\"23\" cy=\"23\" r=\"7\" fill=\"#5e5e5e\"/><path fill=\"#fff\" d=\"M23 19.5c-1.93 0-3.5 1.57-3.5 3.5s1.57 3.5 3.5 3.5s3.5-1.57 3.5-3.5s-1.57-3.5-3.5-3.5m-.35 6.28a2.8 2.8 0 0 1-2.38-3.41l1.68 1.68v.35c0 .39.32.7.7.7zm2.42-.89a.7.7 0 0 0-.67-.49h-.35v-1.05c0-.19-.16-.35-.35-.35h-2.1v-.7h.7c.19 0 .35-.16.35-.35v-.7h.7c.38 0 .7-.32.7-.7v-.14a2.796 2.796 0 0 1 1.02 4.48\"/>"],
			"font": ["0 0 32 32","<path d=\"m12.677 17.781l-2.626-6.256l-2.694 6.256Zm6.723 6.511h-7.069v-1.365l.458-.023a1.85 1.85 0 0 0 .972-.2a.31.31 0 0 0 .145-.263a4.2 4.2 0 0 0-.419-1.4l-.812-1.931H7.322L6.4 21.259a3.3 3.3 0 0 0-.349 1.157c0 .036 0 .119.154.241a2.5 2.5 0 0 0 1.191.247l.448.033v1.354H2v-1.31l.4-.07a2.2 2.2 0 0 0 1-.318a6.3 6.3 0 0 0 1.18-2.066l5.575-13.036H11.2l5.512 13.174a5.3 5.3 0 0 0 1.049 1.835a1.96 1.96 0 0 0 1.19.4l.454.027Zm6.441-2.732v-3.985a23 23 0 0 0-2.226.97a3.85 3.85 0 0 0-1.29 1.05a2.03 2.03 0 0 0-.388 1.2a1.95 1.95 0 0 0 .491 1.362a1.49 1.49 0 0 0 1.13.544a4.14 4.14 0 0 0 2.283-1.141m-3.333 2.949a2.83 2.83 0 0 1-2.139-.893a3.2 3.2 0 0 1-.833-2.285a2.96 2.96 0 0 1 .415-1.577a5 5 0 0 1 1.791-1.625a24 24 0 0 1 3.617-1.588v-.074a2.9 2.9 0 0 0-.383-1.833a1.33 1.33 0 0 0-1.075-.412a1.16 1.16 0 0 0-.816.26a.69.69 0 0 0-.277.536l.023.646a1.62 1.62 0 0 1-.4 1.158a1.48 1.48 0 0 1-2.1-.019a1.63 1.63 0 0 1-.391-1.134a2.8 2.8 0 0 1 1.182-2.177a4.8 4.8 0 0 1 3.125-.932a5.4 5.4 0 0 1 2.508.524a2.63 2.63 0 0 1 1.213 1.346a6.4 6.4 0 0 1 .244 2.2v3.55a15 15 0 0 0 .051 1.749a.7.7 0 0 0 .054.2c.085-.078.284-.225.864-.806l.819-.828v1.967l-.1.128c-.958 1.283-1.883 1.907-2.83 1.907a1.6 1.6 0 0 1-1.257-.557a1.8 1.8 0 0 1-.358-.74a9.7 9.7 0 0 1-1.433.977a3.6 3.6 0 0 1-1.514.332\"/>"],
			"gradle": ["0 0 32 32","<path fill=\"#02303a\" d=\"M28.477 7.021a4.436 4.436 0 0 0-6.169-.1a.4.4 0 0 0-.133.3a.43.43 0 0 0 .123.307l.56.559a.42.42 0 0 0 .553.039a2.5 2.5 0 0 1 1.522-.508a2.545 2.545 0 0 1 1.8 4.343C23.22 15.493 18.5 5.618 7.829 10.7a1.45 1.45 0 0 0-.7 1.924a1 1 0 0 0 .057.109L9.013 15.9a1.45 1.45 0 0 0 1.962.54l.046-.026l-.036.026l.812-.456a18.6 18.6 0 0 0 2.557-1.9a.44.44 0 0 1 .582-.019a.417.417 0 0 1 .06.587a.4.4 0 0 1-.06.06a19.4 19.4 0 0 1-2.674 2.017l-.029.016l-.811.453a2.26 2.26 0 0 1-1.122.294a2.32 2.32 0 0 1-2.015-1.162l-1.733-2.988c-3.323 2.348-5.341 6.871-4.258 12.594a.424.424 0 0 0 .417.343H4.68a.42.42 0 0 0 .434-.369a2.89 2.89 0 0 1 5.732 0a.42.42 0 0 0 .411.369h1.92a.425.425 0 0 0 .421-.369a2.887 2.887 0 0 1 5.729 0a.42.42 0 0 0 .417.369h1.9a.42.42 0 0 0 .42-.414c.046-2.677.767-5.752 2.826-7.291c7.11-5.329 5.236-9.897 3.587-11.553m-7.265 8.061l-1.358-.682a.854.854 0 1 1 1.358.685Z\"/>"],
			"ini": ["0 0 32 32","<path fill=\"#40535b\" d=\"m23.265 24.381l.9-.894c4.164.136 4.228-.01 4.411-.438l1.144-2.785l.085-.264l-.093-.231c-.049-.122-.2-.486-2.8-2.965V15.5c3-2.89 2.936-3.038 2.765-3.461l-1.139-2.814c-.171-.422-.236-.587-4.37-.474l-.9-.93a20 20 0 0 0-.141-4.106l-.116-.263l-2.974-1.3c-.438-.2-.592-.272-3.4 2.786l-1.262-.019c-2.891-3.086-3.028-3.03-3.461-2.855L9.149 3.182c-.433.175-.586.237-.418 4.437l-.893.89c-4.162-.136-4.226.012-4.407.438l-1.146 2.786l-.09.267l.094.232c.049.12.194.48 2.8 2.962v1.3c-3 2.89-2.935 3.038-2.763 3.462l1.138 2.817c.174.431.236.584 4.369.476l.9.935a20.2 20.2 0 0 0 .137 4.1l.116.265l2.993 1.308c.435.182.586.247 3.386-2.8l1.262.016c2.895 3.09 3.043 3.03 3.466 2.859l2.759-1.115c.436-.173.588-.234.413-4.436m-11.858-6.524a4.957 4.957 0 1 1 6.488 2.824a5.014 5.014 0 0 1-6.488-2.824\"/>"],
			"js": ["0 0 32 32","<path fill=\"#fbc02d\" d=\"M18.774 19.7a3.73 3.73 0 0 0 3.376 2.078c1.418 0 2.324-.709 2.324-1.688c0-1.173-.931-1.589-2.491-2.272l-.856-.367c-2.469-1.052-4.11-2.37-4.11-5.156c0-2.567 1.956-4.52 5.012-4.52A5.06 5.06 0 0 1 26.9 10.52l-2.665 1.711a2.33 2.33 0 0 0-2.2-1.467a1.49 1.49 0 0 0-1.638 1.467c0 1.027.636 1.442 2.1 2.078l.856.366c2.908 1.247 4.549 2.518 4.549 5.376c0 3.081-2.42 4.769-5.671 4.769a6.58 6.58 0 0 1-6.236-3.5ZM6.686 20c.538.954 1.027 1.76 2.2 1.76c1.124 0 1.834-.44 1.834-2.15V7.975h3.422v11.683c0 3.543-2.078 5.156-5.11 5.156A5.31 5.31 0 0 1 3.9 21.688Z\"/>"],
			"jsconfig": ["0 0 32 32","<path fill=\"#fbc02d\" d=\"M18.774 19.7a3.73 3.73 0 0 0 3.376 2.078c1.418 0 2.324-.709 2.324-1.688c0-1.173-.931-1.589-2.491-2.272l-.856-.367c-2.469-1.052-4.11-2.37-4.11-5.156c0-2.567 1.956-4.52 5.012-4.52A5.06 5.06 0 0 1 26.9 10.52l-2.665 1.711a2.33 2.33 0 0 0-2.2-1.467A1.49 1.49 0 0 0 20.4 12.1q-.007.067-.007.135c0 1.027.636 1.442 2.1 2.078l.856.366c2.908 1.247 4.549 2.518 4.549 5.376c0 3.081-2.42 4.769-5.671 4.769A6.58 6.58 0 0 1 16 21.32ZM6.686 20c.538.954 1.027 1.76 2.2 1.76c1.124 0 1.834-.44 1.834-2.15V7.975h3.422v11.683c0 3.543-2.078 5.156-5.11 5.156A5.31 5.31 0 0 1 3.9 21.688Z\"/><path fill=\"#99b8c4\" d=\"m27.2 25.482l.363-.361c1.68.055 1.706 0 1.78-.177l.462-1.124l.034-.107l-.039-.093c-.02-.049-.081-.2-1.13-1.2v-.526c1.211-1.166 1.185-1.226 1.116-1.4l-.46-1.136c-.069-.17-.1-.237-1.763-.191L27.2 18.8a8 8 0 0 0-.057-1.657l-.047-.106l-1.2-.525c-.177-.081-.239-.11-1.372 1.124l-.509-.008c-1.167-1.245-1.222-1.223-1.4-1.152l-1.115.452c-.175.071-.236.1-.169 1.79l-.36.359c-1.68-.055-1.7 0-1.778.177l-.462 1.124l-.036.108l.038.094c.02.048.078.194 1.13 1.2v.52c-1.211 1.166-1.184 1.226-1.115 1.4l.459 1.137c.07.174.1.236 1.763.192l.363.377a8 8 0 0 0 .055 1.654l.047.107l1.208.528c.176.073.236.1 1.366-1.13l.509.006c1.168 1.247 1.228 1.223 1.4 1.154l1.113-.45c.176-.075.237-.097.169-1.793m-4.788-2.632a2 2 0 1 1 2.618 1.14a2.023 2.023 0 0 1-2.618-1.14\"/>"],
			"json": ["0 0 32 32","<path fill=\"#fbc02d\" d=\"M4.014 14.976a2.5 2.5 0 0 0 1.567-.518a2.38 2.38 0 0 0 .805-1.358a15.3 15.3 0 0 0 .214-2.944q.012-2.085.075-2.747a5.2 5.2 0 0 1 .418-1.686a3 3 0 0 1 .755-1.018A3.05 3.05 0 0 1 9 4.125A6.8 6.8 0 0 1 10.544 4h.7v1.96h-.387a2.34 2.34 0 0 0-1.723.468a3.4 3.4 0 0 0-.425 2.092a36 36 0 0 1-.137 4.133a4.7 4.7 0 0 1-.768 2.06A4.6 4.6 0 0 1 6.1 16a3.8 3.8 0 0 1 1.992 1.754a8.9 8.9 0 0 1 .618 3.865q0 2.435.05 2.9a1.76 1.76 0 0 0 .504 1.181a2.64 2.64 0 0 0 1.592.337h.387V28h-.7a5.7 5.7 0 0 1-1.773-.2a2.97 2.97 0 0 1-1.324-.93a3.35 3.35 0 0 1-.681-1.63a24 24 0 0 1-.165-3.234a16.5 16.5 0 0 0-.214-3.106a2.4 2.4 0 0 0-.805-1.361a2.5 2.5 0 0 0-1.567-.524Zm23.972 2.035a2.5 2.5 0 0 0-1.567.524a2.4 2.4 0 0 0-.805 1.361a16.5 16.5 0 0 0-.212 3.109a24 24 0 0 1-.169 3.234a3.35 3.35 0 0 1-.681 1.63a2.97 2.97 0 0 1-1.324.93a5.7 5.7 0 0 1-1.773.2h-.7V26.04h.387a2.64 2.64 0 0 0 1.592-.337a1.76 1.76 0 0 0 .506-1.186q.05-.462.05-2.9a8.9 8.9 0 0 1 .618-3.865A3.8 3.8 0 0 1 25.9 16a4.6 4.6 0 0 1-1.7-1.286a4.7 4.7 0 0 1-.768-2.06a36 36 0 0 1-.137-4.133a3.4 3.4 0 0 0-.425-2.092a2.34 2.34 0 0 0-1.723-.468h-.387V4h.7a6.8 6.8 0 0 1 1.54.125a3.05 3.05 0 0 1 1.149.581a3 3 0 0 1 .755 1.018a5.2 5.2 0 0 1 .418 1.686q.062.662.075 2.747a15.3 15.3 0 0 0 .212 2.947a2.38 2.38 0 0 0 .805 1.355a2.5 2.5 0 0 0 1.567.518Z\"/>"],
			"json5": ["0 0 32 32","<path d=\"m12.82 15.17l.67-5.68H20v2h-4.4l-.27 2.2l.26-.11l.37-.13l.46-.1a3 3 0 0 1 .5-.06a4 4 0 0 1 1.48.26a3 3 0 0 1 1.08.72a3 3 0 0 1 .66 1.17a5 5 0 0 1 .23 1.6a4 4 0 0 1-.24 1.37a3.3 3.3 0 0 1-1.9 2.03a4 4 0 0 1-1.71.32a5 5 0 0 1-1.46-.23a4 4 0 0 1-1.25-.65a3 3 0 0 1-.88-1.05a3 3 0 0 1-.32-1.38h2.58a1.5 1.5 0 0 0 .39.96a1.4 1.4 0 0 0 1.56.2a1 1 0 0 0 .4-.4a2 2 0 0 0 .2-.62a4 4 0 0 0 .07-.74a3 3 0 0 0-.1-.74a2 2 0 0 0-.28-.56a1 1 0 0 0-.5-.35a2 2 0 0 0-.7-.13a2 2 0 0 0-.52.06a2 2 0 0 0-.38.13a1 1 0 0 0-.27.2l-.2.2z\"/><g fill=\"#999\"><path id=\"gp-icon-json5-light-SVGpZFYGInx\" d=\"M6 23.34a5 5 0 0 1-1.33-.58a3 3 0 0 1-.84-.82a3 3 0 0 1-.46-1a5 5 0 0 1-.13-1.15v-1.55a2 2 0 0 0-.08-.6a1 1 0 0 0-.22-.49a1 1 0 0 0-.4-.3a1 1 0 0 0-.54-.11v-1.73a1.1 1.1 0 0 0 .94-.4a2 2 0 0 0 .3-1.1v-1.55a5 5 0 0 1 .13-1.14a3 3 0 0 1 .46-1.01A3 3 0 0 1 4.67 9a5 5 0 0 1 1.31-.58l.48 1.34a1 1 0 0 0-.49.33a2 2 0 0 0-.3.5a3 3 0 0 0-.16.64a6 6 0 0 0-.05.7v1.6a3 3 0 0 1-.33 1.37a2.4 2.4 0 0 1-1.08.98a2.4 2.4 0 0 1 1.08 1a3 3 0 0 1 .34 1.37v1.55a6 6 0 0 0 .04.74a3 3 0 0 0 .16.64a2 2 0 0 0 .3.5a1 1 0 0 0 .5.32l-.48 1.35\"/><use href=\"#gp-icon-json5-light-SVGpZFYGInx\" transform=\"matrix(-1 0 0 1 32 0)\"/><path d=\"M24.24 20.3a4 4 0 0 1-.12.92a5 5 0 0 1-.34.9a5 5 0 0 1-.5.8a4 4 0 0 1-.6.66l-1.3-.6q.1-.27.25-.53l.27-.56a4 4 0 0 0 .2-.66a3 3 0 0 0 .09-.8v-1.77h2.06l-.01 1.63\"/><path id=\"gp-icon-json5-light-SVGPhJ1xdVs\" d=\"M8.21 19.4a1 1 0 0 1 .1-.52a1 1 0 0 1 .3-.4a1.4 1.4 0 0 1 .45-.27a2 2 0 0 1 .6-.1a2 2 0 0 1 .55.1a1 1 0 0 1 .45.27a1 1 0 0 1 .3.4a1.3 1.3 0 0 1-.01 1.02a1 1 0 0 1-.3.42a1 1 0 0 1-.44.26a2 2 0 0 1-.6.1a2 2 0 0 1-.55-.1a1.4 1.4 0 0 1-.45-.26a1.2 1.2 0 0 1-.4-.93\"/><use y=\"-6.09\" href=\"#gp-icon-json5-light-SVGPhJ1xdVs\"/></g>"],
			"lerna": ["0 0 32 32","<g transform=\"translate(.15 .2)scale(.98886)\"><defs><linearGradient id=\"gp-icon-lerna-light-SVGdkC2Jbpv\" x1=\"-2.61\" x2=\"29.5\" y1=\"34\" y2=\"2\" gradientUnits=\"userSpaceOnUse\"><stop offset=\"0\" stop-color=\"#5e0074\"/><stop offset=\"1\" stop-color=\"#00045b\"/></linearGradient></defs><path fill=\"url(#gp-icon-lerna-light-SVGdkC2Jbpv)\" fill-rule=\"evenodd\" d=\"M7.2 2c-.1.1.3.4.7.8c.9.9 1 1.1.7 1.4c-.2.2-.2.2 0 .3c.4 0 1 .8.9 1.1c-.1 0-.2.1-.3.1c-.3.1-.4.2-.2.3c.6.2 1.2 1 .9 1.2c-.1.2-.4.1-1.1-.2c-1.5-.7-2.4-.8-2.8-.5q-.45.15.3.3c1.2.3 1.1.7-.2.8c-1 .1-1.6.3-1.7.4c-.2.2-.1.3.4.3c.5-.1.6 0 .6 0c.2.3 0 .5-1.3.9c-1 .4-1.3.5-1.8 1c-.4.3-.4.3.5.1c1-.4 2.3-.4 2 0c-.1.2 0 .2.3.1c.9-.3 2.7-.2 2.9.2s.1.8-.2 1.2c-.4.6-.4.9 0 .7c.9-.5 1.8 0 2.4 1.1c.4.7.3 1-.1 1.6c-.4.5-.4.8 0 .5c.3-.2.7-.2 1.1 0c.3.2 1.1.8 1.1.9c-.1.2-.6.6-.8.7c-.1 0-.3.1-.4.3c-.1.1-.3.2-.3.2c-.1 0-.2 0-.2.1c-.1.1-.2.2-.3.2c0 0-.1 0-.2.1c-.2.1-.3.2-.3.2c-.1 0-.2 0-.3.1s-.2.1-.3.1c0 0-.1 0-.2.1s-.2.1-.3.1c0 0-.1.1-.2.1c-.8.4-.9.4-2.8-.7c-.7-.4-.8-.5-.6-.7v-.4c-.1-.3-.2-.4-1-1.1c-.6-.5-.7-.8-.8-2.3q0-1.95-.3 0c-.3 1.6-.2 2.9.3 4.4l.1.2v-.2c.2-.7.3-.7.7-.1c.4.5.7.7 1.3 1.2c.2.1.4.3.4.4s-.4.4-.7.5s-1.1 1-1.4 1.7c-1.6 3.2.2 6.1 3.3 5.4l.4-.2l.5.5c.3.4.4.4.6.4c.1 0 .2.1.3.2c.1.2.2.1.2-.1c0-.4.4-.6.6-.3l.1.1l.1-.1c0-.2 0-.3-.1-.7s-.1-.4.1-.5c.3-.3-.3-.8-.8-.6c-.3.1-.4-.1-.1-.6c.2-.4.4-1.1.4-1.4s.2-.3 1-.4c.8 0 .8 0 .8.3l.1.2l.1-.1c.1-.1.2-.3.3-.4c.2-.5.2-.5.6-.4c.6.2 1 .6.7.8c-.2.1-.1.7.1.7s.5.3.5.4s.1.2.2.2c.2 0 .3.3.2.9c-.1.4 0 .6.2.8c.1.2.2.2.2.1c.1-.5.7-.6 1.2-.2c.9.7 1.5 1.1 1.7 1c.1 0 .2 0 .3.1c.1.3.2.1.2-.5c0-.7 0-.8.3-.6c.1.1.2.1.2-.1s-.2-.5-.3-.7c-.1-.1-.2-.2-.2-.3c0-.3-.5-.6-.8-.5c-.1 0-.2.1-.3.2c-.8.7-2-.9-1.9-2.4c0-.6.1-.8.4-.6s.1-.5-.3-.9c-.1-.2-.3-.4-.3-.5c-.1 0-.2-.1-.3-.2c-.7-.1-.2-.6.8-.7s1.3.3 1.5 1.9c.2 1.1.3 1.2.4.3c.1-.5.3-.9.5-1c.1-.1.3.1.6.4c.6.6 1 .8 1.4 1c.5.1.6.1.5.7c-.1.5-.1.5.1.6c.1.2.1.2.1.7c0 .4 0 .4.1.5c.2.1.2.1.3.5c0 .3.1.5.1.6s0 .1-.1.3c-.4.3-.4.8-.2 1.2c.2.2.2.2.2.1c0-.5.7-.3 1.1.3c.5.8 1.1 1.4 1.3 1.4c.2-.1.4.1.3.3c0 .1 0 .1.1 0s.3-.5.3-.7c0-.3.5-.6.7-.4c.1.2.3-.1.3-.4s.1-.5.3-.3c.1 0 .3.1.4.1s.2 0 .3.1c.2.3.3 0 .2-.5c0-.5.3-.9.5-.5l.1.1l.1-.2c.1-.4 0-.8-.6-1.3l-.2-.2l-.3.1c-.6.4-1.2-.2-1.6-1.6c-.9-2.6-.9-2.8-.5-3.9c.3-.6.3-.7.3-1.2v-.6l.3-.4c.4-.5.7-.9 1-1.4c.1-.3.3-.4.3-.2c0 0 .1.5.3.9c.3 1 .3 1.1 0 1.1c-.1 0-.2 0-.2.1c-.1 0 .3.1.6.1c.5-.1.7.1.4.5c-.4.4-.2.5.2.1c.2-.1.3-.2.4-.2l.2-.2c0-.1.1-.2.2-.2s1 .6 1.3.9s.5.1.2-.2c-.2-.2-.2-.4 0-.4c.1-.1.1-.1.1-.2c0-.2.5-.7.7-.7h.2c0-.1.1-.9.2-1c0-.2-.6.5-.7.7c-.2.3-.4.3-.6.2c-.2-.2-.2-.2 0-.5s0-1.1-.3-1c-.1 0-.1 0-.1-.1c.1-.1.3-.3.3-.2s.3 0 .3-.1c0-.2-.3-.2-.7.1c-.1.2-.3.3-.4.3l-.4.2c-.4.2-.5.2-.7.1c-.1-.1-.2-.1-.1.1s.1.4-.1.4c-.1.1-.4-.2-.5-.6c0-.2-.1-.5-.1-.7c-.1-.1-.1-.4-.2-.5c0-.2 0-.4-.1-.5c0-.2-.1-.4-.2-.6c0 0-.1-.1-.1-.2c-.1-.2-.5-.6-.7-.7c-.1 0-.3-.1-.4-.1c-.1-.1-.4-.2-.8-.3c-.8-.4-.9-.5-.3-.6c.3-.1.5 0 1.2.5s1 .6 1.6.7c.4.1.5.1.6.3c.2.2.4.5.6.6c.1 0 .2.1.2.1s.1.2.3.3c.3.4.4.3.4-.3c-.1-.3.1-.5.2-.3c.1.1.4.1.5 0h.2c.1.1.1.1.1 0c.1 0 .2-.1.4-.3c.4-.3.4-.3 0-.4l-.4-.2c-.1 0-.1.1-.1.2c0 .2-.1.3-.4.3c-.2 0-.5-.3-.4-.5c0-.1.2-.2.2 0c.1.1.4-.3.3-.5c0-.1.1-.1.1-.1l.1-.1c0-.1.1-.2.2-.2c.2-.1.2-.2.2-.2c-.1-.2-.8-.3-1-.2s-.5.1-.6-.1c-.2-.2-.6-.3-.9-.2c-.1.1-.3.1-.5.2c-.2 0-.2 0-.3.2c0 .2-.1.2-.5.1c-.6-.1-.9-.4-1-.8c0-.2-.1-.3-.2-.3c-.2-.1-.4-.6-.2-.5c.2 0 .8.6.8.8c0 .3.1.3.7 0c.4-.2.4-.2 0-.4s-.5-.3-.3-.4c.1 0 .3-.1.5-.1c.5-.3 1.3-.3 1.7 0l.3.1v-.2c0-.2-.2-.7-.3-.7c-.2 0-.2-.3 0-.3c.3-.1.8-.7.9-1v-.5c.2-.5.2-.5-.3 0c-.4.4-.4.4-.3.6c.2.3-.2.6-.7.5l-.3-.1v.2c0 .1 0 .1-.1.1c-.2 0-.2-1 0-1.1c.2 0 .2 0 .1.4c-.1.1-.1.3-.1.3c.1 0 .1 0 .1-.1s.2-.1.4 0c.1.1.1.1.1-.1s-.2-.7-.3-.8q-.3-.15 0-.6c.1-.2.1-.2 0-.2s-.5.5-.7 1c-.4.8-.7 1-1.1.8c-.2-.2-.2 0 0 .2c.2.3.1.5-.3.5c-.1 0-.1 0-.1.2l.1.2h-.4c-.3 0-.3 0-.3-.2s.1-.2.1-.2c.2 0 .3-.3.2-.8c-.1-.6.1-1 .3-1c.1 0 .1-.1 0-.1c-.1-.1-.9.3-1.2.6l-.2.2c-.1 0-.2 0-.2.1c-.3.2-.4.2-.5-.1c-.1-.2-.1-.2-.2-.1c0 .2-.2.2-.3 0c-.2-.4-.3.1-.1 1l.1.3l-.3.3c-.3.3-.6.3-.6.1c0-.1 0-.1.1-.1c.2.1.2-.1.2-.8c-.1-.6-.1-.7 0-.7s.1-.1.1-.1c0-.2-.5-.2-.8 0c-.4.2-.5.2-.5.1s.2-.2.5-.4c.3-.1.7-.3.8-.4c.4-.3.5-.3 1.1 0c.5.3.6.3.6.1c0-.1-.1-.3-.2-.5L23 7l.3-.2c.2-.2.3-.2.3-.1c.1.2.3-.3.3-.7c0-.1 0-.3.1-.4q.15-.3 0-.3c-.1 0-.8.8-.8 1c0 .1-.4.2-.6.1s-.2-.3-.1-.3s.1 0 .1-.1l.1-.1c.3 0 .4-.5.2-1.1c-.1-.3-.1-.3 0-.5c.2-.2.2-.2 0-.2c-.1 0-.4.3-.8.8c-.2.2-.3.3-.4.3s-.2 0-.3.4c-.1.5-.2.5-.5.5c-.2 0-.2 0-.2.1c.1.2.1.3 0 .4q-.3.15 0 .3c.3.1.2.2-.2.4s-.7.5-1.1 1c-.2.4-.4.5-.5.3c-.1-.1-.1 0-.1.1c0 .2-.2.3-.4.1c-.3-.2-.6-.9-.4-.9c.1 0 .4.1.5.3q.15.3.3 0c.1-.3.1-.9 0-1c-.2-.1-.1-.3 0-.3h.3c.1-.1.2-.1.2 0h.1l.2-.2c.2-.1.5-.3.5-.4s-.8-.2-1-.2c-.1.1-.1.1-.1.2c0 .2-.2.3-.3.1c-.1-.1-.1-.4 0-.5c.2 0 .2-.3.2-.7c0-.2.1-.3.2-.4c.3-.4-.1-.5-.5-.1c-.1 0-.2.1-.2.1c-.1 0-.2.1-.3.2c-.2.2-.3.3-.4.2h-.2c-.1.2-.7.4-.7.3l-.1-.1s-.1.1-.1.2c0 0 0 .1-.1.2c-.1.2-.2.3 0 .3s0 .2-.5.5s-.6.4-.4.4c0 0 .1 0 .2.1c.1 0 .3.1.5.1h.3v.4c0 .6 0 .6.1.6s.2.2.1.4c0 .1 0 .2.2.1c.1 0 .1 0 .2.1c.1.3.4.6.7.8c.2.1.3.2.2.3c-.1 0-.3.5-.5.9c-.3.8-.1 2.1.5 2.6c.3.2.7.5.8.5l.1.1c0 .1.1.1.2.1h.4c.1.1.5.2.8.2c.7.2 1.1.5.8.8c-.1.1-.1.1 0 .1c.2.1.2.4.1.5c-.1 0-.1.1-.1.2c0 .3-.2.4-.3.2c0-.2-.2-.1-.3.1s-.3.1-.3-.1c-.1-.1-.1-.1-.2 0c-.3.3-1.5-.4-2-1.2c-.7-.9-1.1-2-1-2.8c0-.6-.1-.9-.3-.3c0 .3-.1.2-.6-.2s-.6-.5-.4-.5c.4 0 .2-1.1-.5-2.2c-1.4-2-7.7-7.3-8.1-6.9m1.7 1.5c-.1 0-.1.1 0 .2v.4c0 .2.1.3.5.5l.3.1l.1-.1c.2-.3.2-.3-.3-.8c-.4-.4-.5-.5-.6-.3M22.5 5c0 .1-.1.1 0 .2v.2c0 .1 0 .1.1.1s.1-.1.1-.2c0 0 0-.1.1-.1v-.1c0-.1 0-.1-.3-.1M7.3 6.9c0 .1-.1.3-.1.5c0 .4 0 .4.4.5s1.4.4 2.2.8c.8.3 1 .3 1 .1c0-.1-.6-.5-.7-.5c0 0-.2-.1-.4-.3l-.4-.2s-.4-.2-.8-.5c-.7-.4-1.1-.5-1.2-.4m2.9.1q-.15.15 0 .3c.3.2.5-.1.3-.3c-.1-.1-.2-.2-.3 0M5.7 8.1c-.1.1-.1.1 0 .3c0 .1 0 .2-.1.4c-.3.3-.2.3 1 .4c1.5 0 2.1.1 3.7.9c.7.3.8.4.9.3c.3-.3-1.2-1.2-3.1-1.8c-.6-.2-1.1-.4-1.2-.4c-.1-.2-1.1-.2-1.2-.1m18.2.6c-.1 0-.1 0-.1.3s.1.3.3.1c.3-.3.2-.5-.2-.4m-4.2.3c-.2.1-.2.1-.2.3q0 .3.3 0c0-.1.1-.2.2-.2s.1 0 .1-.1s0-.1-.4 0m.5.5c-.1.2-.3.4-.3.4h-.1c-.2 0-.3.2-.2.3q.15 0 0 0v.2h.4c0 .2.2.1.2-.2c0-.1.1-.2.1-.2c.1.3.3-.1.3-.6c.1-.2-.1-.2-.4.1m-14.9.1c-.2.3.1.5.5.4c.4 0 .5-.2.4-.3c-.1-.2-.8-.2-.9-.1m17.8.1c0 .1.1.2.3.2c.1 0 .2 0 .2-.1c0-.2-.4-.3-.5-.1m-2.2.8c0 .1 0 .1.1.1s.1.1.1.1c0 .1.1.1.1.1c.1 0 .1 0 .1-.1v-.1c-.1 0-.1 0-.1-.1c-.1-.2-.3-.2-.3 0m3.7 0c0 .1.1.3.3.3s.2-.2.1-.3c-.1 0-.1 0-.1-.1s-.1-.1-.2-.1s-.1 0-.1.2m-1.6-.1c-.1 0-.2.1-.2.2c0 .2.5.2.5-.1c0-.1 0-.1-.3-.1m-4.6 1c-.2.5.1.9.7 1.3c.7.3.8.2.4-.3c-.1-.1-.2-.3-.2-.4s-.1-.2-.1-.2s-.1 0-.1-.1c0-.2-.1-.2-.3-.1c-.1.1-.1.1-.1-.2s-.2-.3-.3 0m3.9-.1c0 .2.1.2.4.1s.2-.2-.1-.2s-.3 0-.3.1m-6.7.3c0 .1.1.2.1.3c.1 0 .1.1.1.1c0 .1.1.2.3.2c.4 0 .3-.2-.3-.7l-.2-.1zm6.1.1c-.1.1-.2.2-.1.2c0 0 .1.2.2.3c0 .2.1.3.1.3c.1 0 .1 0 .1.1c0 0 0 .1.1.1l.1-.1c0-.1 0-.1-.1-.1c0 0-.2-.5-.2-.7s0-.2-.2-.1m5.5 1c0 .1 0 .1-.2.2c-.2 0-.2.2.1.2c.1 0 .2 0 .3-.2s.1-.3-.1-.3c-.1 0-.1 0-.1.1m-8.6 0c-.1 0 0 .2 0 .2c.1 0 .2.1.2.1c0 .1.1.1.2.1s.1.1.1.1h.2c.1 0 .1 0 .1-.1s0-.1-.1-.2h-.2c0-.1 0-.1-.1-.1c-.2.1-.2 0-.2-.1s-.1-.1-.2 0m-4 .2c-.2.2 0 .5.2.4c0 0 .1 0 .1.1c0 .2.4.3.6.1c0-.1-.3-.5-.4-.4c-.1 0-.2-.1-.2-.1c-.1-.2-.2-.2-.3-.1m2.2 0c-.1.1-.1.1 0 .3c.1.1.1.2.1.2c0 .1.1.1.1.1c.1 0 .1-.1.1-.5c-.1-.2-.2-.2-.3-.1m3.7.4c0 .1.3.2.5.2c0 0 .1-.1.1-.2c-.1-.1-.6-.2-.6 0m.7 0c-.1.1-.1.3 0 .3c.2 0 .3-.1.3-.2s-.2-.2-.3-.1m-5.6.3c0 .2 0 .3.1.3c.1-.1.1-.1.1 0h.1c.1 0 .1.1.1.1c0 .2.2.1.3 0c.2-.3.2-.3-.1-.3c-.1 0-.2 0-.2-.1c0 0-.1-.1-.2-.1l-.2-.1zm8.1-.1c-.1.1-.1.2 0 .2s.2 0 .2.1s.1.2.2.2c0 0 .1 0 0 .1c0 .1.1.1.2.2c.2 0 .2 0 .1.3c0 .2 0 .2.1.2c.3 0 .3-.5.1-.8l-.2-.2h-.1c-.1 0-.1 0-.1-.1s-.4-.3-.5-.2m-1.8.2c0 .4.7.5.8.1c0-.2-.3-.4-.4-.2q0 .15 0 0c-.1-.2-.4-.1-.4.1m-4.9 0c0 .1.4.9.5 1.1l.2.2s0 .1.1.1l.1-.1c0-.1-.1-.1-.1-.1v-.1s-.2-.2-.3-.5c-.1-.2-.3-.5-.3-.6s-.2-.2-.2 0m5.7.3c-.2.3-.1.4.1.4c.2-.1.3-.1.2 0c-.3.3-.1.5.3.3c.2-.1.2-.3-.1-.6s-.3-.3-.5-.1m-6.1.7c-.1.1 0 .4 0 .4c.1 0 .2 0 .2.2c0 .1 0 .1.1.1s.2.1.2.2s0 .2.1.2l.2.2c0 .2.1.3.3.2c.1 0 .1 0 .1.1s.1.1.1.1c.1 0 .2.1.2.1c0 .1.2.2.3.1q0-.15 0 0c.1.1.1.1.4.1s.6.3.5.5c0 .1.2.3.3.2s.3 0 .5 0c.2.1.4 0 .3-.2c0-.1-.1-.2-.6-.4c-.3-.1-.6-.3-.6-.3c-.1-.1-.3-.2-.5-.3c-.6-.2-.9-.4-1.4-1c-.5-.5-.6-.6-.7-.5m6.7.1c-.2.2-.1.4.2.4c.1 0 .1 0 0 .1s-.1.1 0 .3l.1.2h-.1c-.1 0-.2 0-.2.1c0 .2.1.4.2.4h.1c-.1.1-.2.1-.2.1c-.1 0-.1.1-.1.3c0 .4.3.3.5-.1c.1-.2.2-.9.1-.9c-.1-.1-.1-.2-.1-.3c.1-.5-.3-.8-.5-.6m1.4 0c0 .1.1.5.1.5c.1 0 .2-.2.2-.4s-.2-.3-.3-.1m.6.3c0 .1 0 .3.1.5c0 .3.4.5.4.2c0-.1-.1-.1-.1-.1c-.1 0-.1 0-.1-.1c.1 0 .1-.3 0-.3s-.1-.1-.1-.1c.1-.1 0-.3-.1-.3s-.2 0-.1.2m-11.5.3h-.2s-.1 0-.1.1c-.1 0-.4.1-.6.3c-.8.4-.8.4-.4.9c.4.4.4.4.6.2c.1-.1.6-.5 1-.7s.2-.1-.2.2c-.2.1-.5.3-.7.5l-.3.3l.1.3c.2.4.3.6.4.6c0 0 1.5-1.4 1.5-1.5c0 0 0-.1.1-.2c0-.1 0-.1-.1-.2s-.1-.1 0-.2c.3-.2 0-.7-.3-.6q-.15.15-.3 0c-.2-.1-.4-.1-.5 0m11 .1c-.2 0-.2.1-.1.5c0 .4.4.1.4-.4c0-.2-.1-.2-.3-.1m-9 1c-.1.1-.3.4-.1.4c.1 0 .6-.4.6-.5s-.3-.1-.5.1m8.8-.1c-.1.1-.3.4-.2.5c.2.1.3 0 .4-.1c.1-.4.1-.5-.2-.4m-8.5.6v.2c.1.2-.2.3-.3.1c-.2-.2-.2-.2-1.3.7c-.9.8-.9.8 0 1.1q.75.15 1.2.6c.1.2.3.2.4.1c-.1.2.2 1 .5 1c.2 0 .3-.2.1-.4c-.1-.1-.1-.1 0-.1c.3 0 .4-.4.3-.6c-.1-.1-.1-.1-.1-.2c.1 0 .1-.1.1-.1c0-.1.1-.2.1-.2c.2 0 .3-.3.2-.5v-.5c0-.3 0-.4-.1-.5c-.1 0-.1-.1-.1-.2c.1-.4-.4-.5-.5-.2c-.1.1-.1.1-.2.1c0 0 0-.1.1-.1c.1-.3-.2-.5-.4-.3m5.1.2c-.2.2.1.5.3.3c.1-.1.1-.2 0-.2c-.1-.2-.2-.2-.3-.1m1.9.1c-.2.2.1.4.3.2c0 0 .1-.1 0-.2q-.15-.15-.3 0m-1.7.5c0 .1-.1.1-.1.1c-.2 0-.3.2-.2.4c.1 0 .1.1 0 .2q-.15.3.3.3c.3 0 .3 0 .3.2c-.1.5.5.2.6-.3c.1-.3-.1-.5-.3-.4c-.1.1-.2 0-.1-.2c.1-.3-.3-.5-.5-.3M4.7 18c-.2.2.1.4.3.2c.1-.1.1-.1 0-.2s-.2-.2-.3 0m13.5.4s-.1.1-.1.2c0 0 0 .2-.1.2c0 .1-.1.2 0 .3l-.1.1c-.2.1-.8 1.5-.7 1.7c.1.1.2.1.6-.2c.2-.2.5-.4.8-.5c.4-.3.5-.4.4-.6c-.1 0-.1-.2-.2-.4c0-.2 0-.4-.1-.4c-.1-.1-.1-.1-.1-.2c.2-.2-.2-.4-.4-.2m1.2.3c-.1.1 0 .6.1.6c.3.2.6-.4.4-.6c-.1-.1-.4-.1-.5 0m3.3.5c-.1 0-.2.1-.2.2c-.1.1-.1.1-.2 0q-.15-.3-.3 0c-.1 0-.2.1-.3.2c-.2.1-.3.2-.3.2c0 .1 0 .2-.1.2c-.1.2-.1.3 0 .4c.2.2.4.1.8-.3c.2-.2.3-.3.4-.2c.1 0 .2-.1.3-.2c.3-.2.4-.2.2 0s.1.5.3.3s.2-.3 0-.4v-.2c.2-.3-.2-.4-.6-.2m-.2.8l-.2.2c0 .1 0 .1-.1.1c-.2-.1-.7.6-.5.8c.2.1.7-.2.7-.5c0-.1 0-.1.1-.1c.2 0 .6-.3.5-.5c-.1-.1-.3-.1-.5 0m-10.1.1c-.1.2-.1.3.3.5c.5.1.6-.2.2-.5c-.3-.2-.4-.2-.5 0m-.5.6c-.3.3-.1.5.4.5c.8 0 1-.4.3-.6c-.2 0-.3 0-.4-.1c-.1 0-.2 0-.3.2m-.5.6c-.4.4.5.8 1 .5c.3-.2.1-.5-.4-.5c-.1 0-.3-.1-.4-.1s-.2 0-.2.1m-.5.6c-.2.3 0 .6.5.5c.6 0 .6-.3 0-.5c-.3-.1-.4-.1-.5 0m-5.1.4c-.6.5-1.4 1.4-1.5 2c0 .4.1.5 1.2 1c.3.2.8.2.9.1c.1-.2.1-.5 0-.7c-.1-.1-.1-.1 0-.4s0-.4-.2-.4c-.1 0-.1-.3.2-.6c.1-.2.1-.3.1-.6c0-.6-.1-.7-.7-.4m15.3 0c-.1.1 0 .4.2.4s.4-.3.3-.4s-.4-.1-.5 0m-10.8.1c-.2.2-.2.3 0 .4c.1 0 .2.1.4.2l.2.1l.2-.2c.2-.2.2-.3-.2-.5s-.5-.2-.6 0m12.4.2c-.1.1-.1.3.1.4c.2.2.4-.3.3-.5c-.2-.1-.3-.1-.4.1m-13 .1c-.3.3.4.9.6.7s.1-.3-.1-.5c-.3-.3-.4-.3-.5-.2m11.5.3c-.1.1-.1.3 0 .4c.2.2.5-.2.4-.4s-.2-.2-.4 0m1.7.4c-.1.1-.1.3.2.3c.2 0 .3-.2.2-.3c-.1-.2-.3-.2-.4 0m.2.5c-.1.2.1.5.3.4c.1-.1.1-.3 0-.4q-.15-.15-.3 0m-1.4.2c-.2.3.1 2.1.4 2.6c.3.6.6.7 1 .5c.3-.1.5 0 .8.3c.2.1.3.1.4 0c0-.1-.4-.7-.7-1c-.3-.2-.6-.2-.6.1c-.1.1-.1.1-.3-.1c-.3-.1-.2-.4 0-.7s.2-.4 0-.5c-.1-.1-.2-.2-.2-.3s-.1-.2-.2-.3c-.1 0-.1-.1-.1-.3c-.1-.5-.3-.6-.5-.3m1.7.5c-.2.2.1.4.3.3q.15-.15 0-.3t-.3 0M6.3 26.7c-.2.2.1.4.3.2c.1-.1.1-.1 0-.2c0-.1-.2-.2-.3 0\"/></g>"],
			"mdx": ["0 0 32 32","<path d=\"m20.3 16.5l-3.9 3.9l-4-3.9l1.1-1.1l2.1 2.1v-5.7h1.5v5.8l2.1-2.1Zm-16.8-.8l2.7 2.7L9 15.7v4.4h1.5V12l-4.3 4.3L2 12v8.1h1.5Z\"/><path fill=\"#f9ac00\" d=\"m28.8 20l-3.1-3.1l-3.1 3.1l-1-1.1l3.1-3.1l-3.2-3.2l1.1-1l3.1 3.2l3.2-3.2l1.1 1l-3.2 3.2l3.1 3.1Z\"/>"],
			"netlify": ["0 0 32 32","<path d=\"m13.481 16.46l11.76 3.578c.392.117.647.058.882-.187l3.372-3.332a.706.706 0 0 0 0-1.038l-3.362-3.332c-.245-.236-.49-.294-.882-.177l-11.77 3.577c-.49.147-.49.755 0 .912m-2.107 1.587l-.039 6.36c0 .637.128.98.431 1.274l3.764 3.793c.294.314.666.314.94 0l3.234-3.234q.47-.47 0-.95l-7.546-7.547c-.333-.333-.784-.147-.784.304m0-4.086c-.039.45.451.637.784.294l7.546-7.546c.314-.294.314-.667 0-.941L16.47 2.496c-.274-.275-.637-.275-.94 0l-3.764 3.802c-.303.304-.421.549-.421.95zM6.69 19.704q-.49.441-.95 0L2.504 16.47c-.313-.284-.313-.646 0-.95l3.234-3.244q.47-.46.951 0l3.234 3.234c.304.314.304.686 0 .95z\"/>"],
			"nim": ["0 0 32 32","<path fill=\"#dfad00\" d=\"M16.111 6.405s-1.073.847-2.167 1.69a15.4 15.4 0 0 0-4.527.651c-1.1-.7-2.07-1.469-2.07-1.469S6.52 8.7 6 9.535a11.4 11.4 0 0 0-2.236 1.482C2.961 10.7 2.03 10.31 2 10.3c1.063 2.145 1.778 4.292 3.722 5.583c3.1-4.889 17.48-4.439 20.639-.028C28.4 14.787 29.2 12.5 30 10.38c-.088.029-1.181.395-1.889.665a11.5 11.5 0 0 0-1.986-1.51c-.537-.984-1.319-2.313-1.319-2.313s-.927.689-2 1.44a21.3 21.3 0 0 0-4.681-.512c-1-.826-2.014-1.746-2.014-1.746Z\"/><path fill=\"#f6d600\" d=\"m3.1 14.854l2.554 6.185c4.435 5.85 15.759 6.257 20.7.113a584 584 0 0 0 2.745-6.333a13.4 13.4 0 0 1-4.6 3.869a12.2 12.2 0 0 1-2.983.793l-5.465-2.832l-5.5 2.775a15.7 15.7 0 0 1-2.983-.764A14.1 14.1 0 0 1 3.1 14.854\"/>"],
			"nx": ["0 0 32 32","<path fill=\"#143055\" d=\"m15.985 18.494l-3.552-5.552l-.006 4.665L6.306 7.3H2v17.4h4.258l.014-10.293l6.058 9.831Zm-3.551-6.721h4.253l.009-.049V7.3h-4.258l-.005 4.423Z\"/><path fill=\"#96d8e9\" d=\"M23.259 16.6a2.4 2.4 0 0 0-2.3 1.559a2.29 2.29 0 0 1 2.733-.863a2.47 2.47 0 0 0 1.552.33a2.44 2.44 0 0 0-1.985-1.026\"/><path fill=\"#48c4e5\" d=\"M28.085 18.69c0-.521-.284-.642-.873-.856a2.5 2.5 0 0 1-1.292-.794c-.071-.093-.136-.2-.206-.31a2.5 2.5 0 0 0-.622-.749a2.26 2.26 0 0 0-1.378-.375a2.89 2.89 0 0 0-2.675 1.794a2.715 2.715 0 0 1 4.669.453a.87.87 0 0 0 .975.389c.574-.123.535.421 1.4.6Z\"/><path fill=\"#143055\" d=\"M29.98 18.578v-.011a6.4 6.4 0 0 0-6.266-6.4a6.26 6.26 0 0 0-5.234 2.821l-.022-.038l-1.773-2.783h-4.251l4.04 6.327l-3.943 6.206h4.13l1.8-2.76l1.829 2.76h4.13l-3.745-5.9a.8.8 0 0 1-.1-.373a3.14 3.14 0 0 1 3.139-3.139a2.47 2.47 0 0 1 2.4 1.526c.74.963 2.217.542 2.217 1.8a.824.824 0 1 0 1.648-.025v-.011Zm.004.889a1.57 1.57 0 0 1-.12.863c-.235.545-.628.363-.628.363a.32.32 0 0 1-.133-.48c.228-.352.679-.313.881-.746\"/>"],
			"pnpm": ["0 0 32 32","<path fill=\"#f9ad00\" d=\"M30 10.75h-8.749V2H30Zm-9.626 0h-8.75V2h8.75Zm-9.625 0H2V2h8.749ZM30 20.375h-8.749v-8.75H30Z\"/><path fill=\"#4e4e4e\" d=\"M20.374 20.375h-8.75v-8.75h8.75Zm0 9.625h-8.75v-8.75h8.75ZM30 30h-8.749v-8.75H30Zm-19.251 0H2v-8.75h8.749Z\"/>"],
			"prettier": ["0 0 32 32","<g stroke-linecap=\"round\" stroke-width=\"1.3\"><path stroke=\"#56b3b4\" d=\"M2.83 2.77h15.92M2.83 8.06h9.26m10.55 0h1.31M8.03 10.71h1.32M13.32 16h10.55m-21.2 2.65h5.3m-5.3 7.94h2.65\"/><path stroke=\"#ea5e5e\" d=\"M2.83 5.41h3.96m11.92 5.3h6.61M2.86 16h1.31m6.62 2.65h5.3M2.88 29.2H9.5\"/><path stroke=\"#f7b93e\" d=\"M9.45 5.41h13.19M2.8 10.71h2.64m13.19 2.64h6.61M6.7 16h3.97M6.7 21.3h11.92M8.06 26.58h1.32\"/><path stroke=\"#bf85bf\" d=\"M14.7 8.06h5.29m-17.2 5.3h6.62m9.26 5.29h3.96M2.82 21.29h1.31m-1.31 2.65h6.6\"/><path stroke=\"#d0d4d8\" d=\"M21.34 2.77h7.94M25.3 5.4h3.97m-2.65 2.65h2.65m-17.2 2.65h3.97m11.92 0h1.32m-17.2 2.64h3.97m11.92 0h1.32M26.65 16h2.65m-3.97 2.65h3.97m-7.94 2.64H24m2.65 0h2.65m-17.2 2.65h2.65m2.65 0h11.92m-17.2 2.65h5.3m2.65 0h1.32m2.64 0h5.3m-17.2 2.64h7.95m2.64 0h6.62\" opacity=\".5\"/></g>"],
			"prisma": ["0 0 32 32","<path fill=\"#0c344b\" fill-rule=\"evenodd\" d=\"m25.21 24.21l-12.471 3.718a.525.525 0 0 1-.667-.606l4.456-21.511a.43.43 0 0 1 .809-.094l8.249 17.661a.6.6 0 0 1-.376.832m2.139-.878L17.8 2.883A1.53 1.53 0 0 0 16.491 2a1.51 1.51 0 0 0-1.4.729L4.736 19.648a1.59 1.59 0 0 0 .018 1.7l5.064 7.909a1.63 1.63 0 0 0 1.83.678l14.7-4.383a1.6 1.6 0 0 0 1-2.218Z\"/>"],
			"reactjs": ["0 0 32 32","<path fill=\"#fbc02d\" d=\"M6.28 21.576c1.984 0 3.344-1.056 3.344-3.376v-7.648h-2.24v7.616c0 1.12-.464 1.408-1.2 1.408c-.768 0-1.088-.528-1.44-1.152L2.92 19.528c.528 1.12 1.568 2.048 3.36 2.048m8.64 0c2.128 0 3.712-1.104 3.712-3.12c0-1.872-1.072-2.704-2.976-3.52l-.56-.24c-.96-.416-1.376-.688-1.376-1.36c0-.544.416-.96 1.072-.96c.64 0 1.056.272 1.44.96l1.744-1.12c-.736-1.296-1.76-1.792-3.184-1.792c-2 0-3.28 1.28-3.28 2.96c0 1.824 1.072 2.688 2.688 3.376l.56.24c1.024.448 1.632.72 1.632 1.488c0 .64-.592 1.104-1.52 1.104c-1.104 0-1.728-.576-2.208-1.36l-1.824 1.056c.656 1.296 2 2.288 4.08 2.288m4.432-.144h2.352l1.68-2.896c.336-.576.672-1.536.672-1.536s.416.976.752 1.536l1.712 2.896h2.56l-3.616-5.968l2.912-4.912h-2.384l-1.056 1.872c-.32.56-.624 1.488-.624 1.488s-.4-.944-.72-1.488l-1.104-1.872h-2.544l2.96 4.896z\"/>"],
			"rust": ["0 0 32 32","<g fill=\"#050505\"><path d=\"M15.12 5.3a.83.83 0 1 1 .83.83a.83.83 0 0 1-.83-.83M5.2 12.83a.83.83 0 1 1 .83.84a.83.83 0 0 1-.83-.83m19.86.03a.83.83 0 1 1 .83.84a.83.83 0 0 1-.83-.84M7.6 14.03a.76.76 0 0 0 .39-1l-.38-.84h1.45v6.54H6.14a10 10 0 0 1-.33-3.9Zm6.07.16v-1.93h3.46c.18 0 1.26.2 1.26 1.01c0 .67-.83.91-1.51.91ZM8.96 24.56a.83.83 0 1 1 .83.83a.83.83 0 0 1-.83-.83m12.33.04a.83.83 0 1 1 .83.83a.83.83 0 0 1-.83-.83m.26-1.89a.76.76 0 0 0-.9.59l-.42 1.95a10.3 10.3 0 0 1-8.54-.04l-.42-1.95a.76.76 0 0 0-.9-.58l-1.72.36a10 10 0 0 1-.9-1.05h8.4c.08 0 .14 0 .14-.1v-2.96q0-.12-.16-.1h-2.45v-1.88h2.65a1.7 1.7 0 0 1 1.63 1.4c.1.42.33 1.77.5 2.2c.15.48.8 1.45 1.47 1.45h4.33a10 10 0 0 1-.95 1.1Zm4.65-7.82a10 10 0 0 1 .02 1.78h-1.05q-.15.01-.15.17v.49c0 1.13-.64 1.38-1.2 1.44c-.54.06-1.13-.22-1.2-.55a3.6 3.6 0 0 0-1.67-2.8c1.03-.66 2.1-1.62 2.1-2.92a3.3 3.3 0 0 0-1.61-2.7a4.6 4.6 0 0 0-2.2-.72H8.37a10.3 10.3 0 0 1 5.73-3.24l1.28 1.34a.76.76 0 0 0 1.07.03l1.43-1.37a10.3 10.3 0 0 1 7.02 5l-.98 2.22a.76.76 0 0 0 .39 1ZM16 3.31a12.69 12.69 0 1 0 0 25.38a12.69 12.69 0 1 0 0-25.38\"/><g id=\"gp-icon-rust-light-SVGkPTnNdYA\"><g id=\"gp-icon-rust-light-SVGF8VNrbNQ\"><g id=\"gp-icon-rust-light-SVGTi0YfbCi\"><g id=\"gp-icon-rust-light-SVGCi8AckVs\"><path id=\"gp-icon-rust-light-SVGN4AgRccI\" d=\"m28.22 14.63l.4-.04l.97-.95a.4.4 0 0 0-.01-.6l-.12-.07l-1.27-.49l-.37.11z\"/><use href=\"#gp-icon-rust-light-SVGN4AgRccI\" transform=\"rotate(11.25 16 16)\"/></g><use href=\"#gp-icon-rust-light-SVGCi8AckVs\" transform=\"rotate(22.5 16 16)\"/></g><use href=\"#gp-icon-rust-light-SVGTi0YfbCi\" transform=\"rotate(45 16 16)\"/></g><use href=\"#gp-icon-rust-light-SVGF8VNrbNQ\" transform=\"rotate(90 16 16)\"/></g><use href=\"#gp-icon-rust-light-SVGkPTnNdYA\" transform=\"rotate(180 16 16)\"/></g>"],
			"solidity": ["0 0 32 32","<path d=\"m20.477 2l-4.5 8h-9l4.5-8z\" opacity=\".45\"/><path d=\"M15.975 10h9l-4.5-8h-9Z\" opacity=\".6\"/><path d=\"m11.477 18l4.5-8l-4.5-8l-4.5 8Z\" opacity=\".8\"/><path d=\"m11.52 30l4.5-8h9l-4.5 8z\" opacity=\".45\"/><path d=\"M16.022 22h-9l4.5 8h9Z\" opacity=\".6\"/><path d=\"m20.52 14l-4.5 8l4.5 8l4.5-8Z\" opacity=\".8\"/>"],
			"stylelint": ["0 0 32 32","<path d=\"M16.19 29.289c3.063-10.949 2.974-11 5.187-18.806l.532.308c.29.166.526.029.526-.3V6.763c.588-2.057 1.047-3.647 1.183-4.123h2.4L30 6.329L27.383 8.59l1.979 2.14l-13.04 18.559c-.063.105-.152.081-.132 0m1.425-23.6c.119 0 .214.065.214.147v1.907c0 .08-.1.145-.214.145h-3.22c-.119 0-.215-.065-.215-.146V5.834c0-.081.1-.147.214-.147h3.221Zm3.976-2.113l-3.543 2.045a.4.4 0 0 1 .066.213v1.909a.4.4 0 0 1-.1.259l3.579 2.066c.244.141.444.026.444-.255V3.832c-.003-.282-.202-.397-.446-.256M13.9 7.743V5.834a.4.4 0 0 1 .066-.213l-3.549-2.047c-.244-.14-.444-.025-.444.256v5.982c0 .281.2.4.445.255L14 8a.4.4 0 0 1-.1-.259Zm1.783 21.546h.132c-3.062-10.949-2.974-11-5.187-18.806l-.532.308c-.289.166-.526.029-.526-.3V6.763C8.976 4.708 8.517 3.116 8.381 2.64h-2.4L2 6.329L4.616 8.59l-1.979 2.141Zm.217-17.416a.967.967 0 1 0-.967-.967a.967.967 0 0 0 .967.967m0 5.75a.967.967 0 1 0-.967-.967a.967.967 0 0 0 .967.967m0 5.752a.967.967 0 1 0-.967-.967a.967.967 0 0 0 .967.967\"/>"],
			"stylus": ["0 0 32 32","<g fill=\"#333\"><path d=\"M6.32 20.78c.73-.87.8-1.77.25-3.43c-.36-1.06-.95-1.87-.52-2.53c.46-.7 1.45-.02.63.91l.16.12c.98.11 1.47-1.23.73-1.62c-1.93-1-3.63.94-2.88 3.19c.32.95.77 1.96.4 2.76a1.8 1.8 0 0 1-1.32 1.12c-.84.04-.28-1.9.7-2.38c.07-.05.2-.1.08-.25a2.1 2.1 0 0 0-2.3 1.2c-1.19 2.25 2.23 3.08 4.06.9m21.15-6.63c.28.68.7 1.36.45 1.96c-.2.51-.48.72-.78.77c-.41.08-.3-1.24.42-1.63c.06-.04.16-.21.07-.31a1.64 1.64 0 0 0-1.7.96c-.8 1.69 1.82 2.15 3.1.5c.52-.67.54-1.33.05-2.51c-.3-.76-.79-1.32-.49-1.82c.32-.53 1.1-.07.51.63l.13.08c.75.04 1.06-.96.49-1.2a1.83 1.83 0 0 0-2.25 2.57\"/><path d=\"M17.95 12.34c-.52-.42-1.98.28-2.39 1.3a16 16 0 0 1-2.05 4.04c-.8.88-.88.2-.8-.31a15 15 0 0 1 2-4.71c-.25-.35-1.79-.3-2.85 1.35c-.4.63-1.31 2.72-2.32 4.36c-.22.36-.5.1-.29-.73a40 40 0 0 1 1.88-5.68a39 39 0 0 1 6.92-.82c.26-.07.44-.3 0-.32a47 47 0 0 0-6.6.44a5 5 0 0 1 1.45-1.94a1.8 1.8 0 0 0-2.27.72a12 12 0 0 0-.82 1.45a24 24 0 0 0-3.98.86c-.78.3-.7 1.25-.22 1.07a32 32 0 0 1 3.82-1.1A30 30 0 0 0 7.57 18c-.44 2.5 1.1 2.48 1.86 1.5c.81-1.07 2.52-4.85 2.79-5.25c.08-.14.18-.06.13.06c-1.91 3.8-1.75 5.28-.2 4.95a5 5 0 0 0 2.2-1.96c.07-.15.2-.14.18-.07c-1.21 3.14-2.75 5.68-3.78 6.48c-.94.72-1.64-.84 1.68-3.08c.5-.34.27-.8-.29-.63a30 30 0 0 0-8.78 3.32c-.16.11-.31.21-.31.44c0 .14.25.09.36.01a23 23 0 0 1 7.69-2.87h.11q.17-.01.04.1l-.4.2c-1.77.69-2.83 2.2-2.46 2.99c.32.67 2.05.43 2.87-.01c2.01-1.1 3.47-3.23 4.47-6.18c.87-2.61 1.96-5.58 2.22-5.66m11.67 6.03a48 48 0 0 0-13.43.97c-.93.24-.67.73-.2.64l.2-.05a42 42 0 0 1 12.39-.24c.43.08 1.74-1.23 1.04-1.32m-10.76-.39c.91-.45 2.27-3.27 3.16-4.82c.06-.1.18-.02.1.06c-2.24 3.87-1.3 4.32-.4 4.27c1.2-.07 2.29-1.78 2.53-2.17c.1-.15.15-.03.1.08c-.06.18-.27.5-.46.92c-.27.6.02.84.25.95c.37.18 1.38.06 1.54-.56c-1-.02 1.41-4.79 1.66-5.08a1.7 1.7 0 0 0-2.2.97c-1.02 2.02-1.87 3.64-2.4 3.67c-1.05.06 1.2-4.5 1.55-4.64c-.22-.32-1.64-.19-2.43 1.04c-.28.44-2.02 3.52-2.45 4.02c-.75.9-.8.13-.6-.77a11 11 0 0 1 .36-1.12a5 5 0 0 1 1.36-1.85c2.2-2.44 3.46-4.42 2.96-5.2c-.44-.69-1.92-.38-2.86 1.04c-1.75 2.62-3.36 6.2-3.56 7.83s.99 1.76 1.8 1.36m.92-4.8c.07-.17.12-.22.26-.52a25 25 0 0 1 2.44-4.38c.42-.44 1.01.16-.05 1.8a17 17 0 0 1-2.12 2.64q-.32.34-.46.52q-.1.13-.1-.04\"/></g>"],
			"tex": ["0 0 32 32","<path d=\"M11.333 13.122c-.128-1.562-.241-2.756-2.287-2.756H7.91v8.4h2.145v.611l-3.083-.029l-3.082.029v-.611h2.144v-8.4h-1.15c-2.046 0-2.159 1.208-2.287 2.756H2l.284-3.367h9.362l.284 3.367h-.6Z\"/><path d=\"M19.289 22.53H10.41v-.61h1.506v-8.453H10.41v-.611h8.637l.412 3.367h-.6c-.213-1.833-.682-2.756-2.855-2.756h-2.213V17.2h.838c1.364 0 1.505-.6 1.505-1.662h.6v3.935h-.6c0-1.08-.142-1.662-1.505-1.662h-.838v4.106h2.216c2.472 0 3-1.108 3.3-3.225h.6Z\"/><path d=\"M27.727 19.186c-.54 0-1.96 0-2.415.029V18.6h1.179l-2.557-3.552l-2.529 3.381a4.1 4.1 0 0 0 1.295.171v.611c-.355-.029-1.576-.029-2.017-.029c-.4 0-1.548 0-1.875.029V18.6h.383a8 8 0 0 0 .824-.043c.5-.043.54-.085.667-.256l2.854-3.801l-3.153-4.418H19V9.47c.384.028 1.79.028 2.273.028c.582 0 1.918 0 2.429-.028v.611h-1.174l2.117 2.955l2.074-2.784a4.1 4.1 0 0 0-1.293-.17V9.47c.356.028 1.591.028 2.032.028c.4 0 1.534 0 1.861-.028v.611h-.369a5 5 0 0 0-.838.043c-.469.043-.526.071-.667.256l-2.4 3.21l3.591 5.01H30v.611c-.355-.025-1.818-.025-2.273-.025\"/>"],
			"toml": ["0 0 32 32","<path d=\"M22.76 6.83v3.25h-5v15.09h-3.5V10.08h-5V6.83Z\"/><path fill=\"#7e7f7f\" d=\"M2 2h6.2v3.09H5.34v21.8H8.2V30H2Zm28 28h-6.2v-3.09h2.86V5.11H23.8V2H30Z\"/>"],
			"turbo": ["0 0 32 32","<g transform=\"translate(.02 .47)scale(.97041)\"><defs><linearGradient id=\"gp-icon-turbo-light-SVGItQiulID\" x1=\"-209.59\" x2=\"-223.36\" y1=\"167.02\" y2=\"153.25\" gradientTransform=\"matrix(1 0 0 -1 234 178)\" gradientUnits=\"userSpaceOnUse\"><stop offset=\"0\" stop-color=\"#0096ff\"/><stop offset=\"1\" stop-color=\"#ff1e56\"/></linearGradient></defs><path d=\"M16.1 6.9a9.1 9.1 0 1 0 9.1 9.1a9.1 9.1 0 0 0-9.1-9.1m0 13.81A4.71 4.71 0 1 1 20.81 16a4.7 4.7 0 0 1-4.71 4.71\"/><path fill=\"url(#gp-icon-turbo-light-SVGItQiulID)\" fill-rule=\"evenodd\" d=\"M16.86 5.41V2a14 14 0 0 1 0 28v-3.4a10.62 10.62 0 0 0 0-21.18ZM8.08 23a10.6 10.6 0 0 1-2.57-6.19h-3.4a14 14 0 0 0 3.56 8.59zm7.26 7v-3.4A10.6 10.6 0 0 1 9.15 24l-2.4 2.4a14 14 0 0 0 8.59 3.6\"/></g>"],
			"vercel": ["0 0 32 32","<defs><linearGradient id=\"gp-icon-vercel-light-SVGmAm0PeNo\" x1=\"1.288\" x2=\"1.143\" y1=\"32.55\" y2=\"32.75\" gradientTransform=\"matrix(114 0 0 -100 -113 3301)\" gradientUnits=\"userSpaceOnUse\"><stop offset=\"0\" stop-color=\"#fff\"/><stop offset=\"1\"/></linearGradient></defs><path fill=\"url(#gp-icon-vercel-light-SVGmAm0PeNo)\" fill-rule=\"evenodd\" d=\"m16 3.719l14 24.562H2z\"/>"],
			"vite": ["0 0 32 32","<g transform=\"translate(1.09 1.09)scale(.932)\"><mask id=\"gp-icon-vite-light-SVG6wOjtcbg\"><path fill=\"#fff\" d=\"M40.05 45.7c-.67.85-2.02.38-2.02-.7V34.7a2.26 2.26 0 0 0-2.27-2.25H24.4a1.13 1.13 0 0 1-.92-1.8l7.48-10.46c1.07-1.5 0-3.58-1.84-3.58H15.34a1.13 1.13 0 0 1-.92-1.8l9.7-13.56c.2-.3.55-.48.92-.48h28.9c.9 0 1.45 1.04.9 1.8l-7.47 10.46a2.26 2.26 0 0 0 1.84 3.58H60.6c.94 0 1.47 1.09.89 1.83z\"/></mask><g mask=\"url(#gp-icon-vite-light-SVG6wOjtcbg)\" transform=\"translate(1 6.8)scale(.393)\"><path fill=\"#9135ff\" d=\"M0 0h62v47H0z\"/><g filter=\"url(#gp-icon-vite-light-SVGEsqpVc1t)\"><ellipse cx=\"24\" cy=\"38\" fill=\"#eee6ff\" rx=\"15\" ry=\"6\"/></g><g filter=\"url(#gp-icon-vite-light-SVGEsqpVc1t)\"><ellipse cx=\"5\" cy=\"19\" fill=\"#eee6ff\" rx=\"30\" ry=\"10\"/></g><g filter=\"url(#gp-icon-vite-light-SVGQv8P6csY)\"><ellipse cx=\"4\" cy=\"18\" fill=\"#8900ff\" rx=\"30\" ry=\"6\"/></g><g filter=\"url(#gp-icon-vite-light-SVGQv8P6csY)\"><ellipse cx=\"9\" cy=\"36\" fill=\"#8900ff\" rx=\"31\" ry=\"6\"/></g><g filter=\"url(#gp-icon-vite-light-SVGQv8P6csY)\"><ellipse cx=\"10\" cy=\"37\" fill=\"#8900ff\" rx=\"31\" ry=\"6\"/></g><g filter=\"url(#gp-icon-vite-light-SVGEsqpVc1t)\"><ellipse cx=\"67\" cy=\"12\" fill=\"#eee6ff\" rx=\"22\" ry=\"14\"/></g><g id=\"gp-icon-vite-light-SVGhv7AFFBI\" filter=\"url(#gp-icon-vite-light-SVGQv8P6csY)\"><ellipse cx=\"68\" cy=\"16\" fill=\"#8900ff\" rx=\"22\" ry=\"4\"/></g><use href=\"#gp-icon-vite-light-SVGhv7AFFBI\"/><g filter=\"url(#gp-icon-vite-light-SVGQv8P6csY)\"><ellipse cx=\"15\" cy=\"10\" fill=\"#8900ff\" rx=\"4\" ry=\"29\" transform=\"rotate(40 15 10)\"/></g><g filter=\"url(#gp-icon-vite-light-SVGQv8P6csY)\"><ellipse cx=\"62\" cy=\"-5\" fill=\"#8900ff\" rx=\"4\" ry=\"29\" transform=\"rotate(38 62 -5)\"/></g><g filter=\"url(#gp-icon-vite-light-SVGQv8P6csY)\"><ellipse cx=\"56\" cy=\"7\" fill=\"#00c2ff\" rx=\"6\" ry=\"10\" transform=\"rotate(38 56 7)\"/></g><g id=\"gp-icon-vite-light-SVGpgnRAevd\" filter=\"url(#gp-icon-vite-light-SVGQv8P6csY)\"><ellipse cx=\"12\" cy=\"39\" fill=\"#8900ff\" rx=\"4\" ry=\"29\" transform=\"rotate(38 12 39)\"/></g><use href=\"#gp-icon-vite-light-SVGpgnRAevd\"/><g filter=\"url(#gp-icon-vite-light-SVGQv8P6csY)\"><ellipse cx=\"50\" cy=\"31\" fill=\"#8900ff\" rx=\"4.4\" ry=\"29\" transform=\"rotate(38 50 31)\"/></g><g filter=\"url(#gp-icon-vite-light-SVGQv8P6csY)\"><ellipse cx=\"52.6\" cy=\"33\" fill=\"#00c2ff\" rx=\"6\" ry=\"15\" transform=\"rotate(38 52.6 33)\"/></g></g><path fill=\"#08060e\" d=\"M3.72 6.8C.1 11.98.08 20 3.72 25.2h2.45c-3.64-5.2-3.62-13.22 0-18.4zm24.56 0h-2.45c3.62 5.18 3.64 13.2 0 18.4h2.45c3.64-5.2 3.62-13.22 0-18.4\"/><defs><filter id=\"gp-icon-vite-light-SVGEsqpVc1t\" width=\"4\" height=\"4\" x=\"-2\" y=\"-2\" color-interpolation-filters=\"sRGB\"><feGaussianBlur stdDeviation=\"7.7\"/></filter><filter id=\"gp-icon-vite-light-SVGQv8P6csY\" width=\"4\" height=\"4\" x=\"-2\" y=\"-2\" color-interpolation-filters=\"sRGB\"><feGaussianBlur stdDeviation=\"4.6\"/></filter></defs></g>"],
			"yaml": ["0 0 32 32","<path fill=\"#fbc02d\" d=\"M2 12.218c.755 0 1.51-.008 2.264 0l.053.038l2.761 2.758c.891-.906 1.8-1.794 2.7-2.7c.053-.052.11-.113.192-.1h1.823a1.4 1.4 0 0 1 .353.019c-.7.67-1.377 1.369-2.069 2.05L5.545 18.8c-.331.324-.648.663-.989.975c-.754.022-1.511.007-2.266.007c1.223-1.209 2.431-2.433 3.658-3.637c-1.321-1.304-2.63-2.62-3.948-3.927m10.7 0h1.839v7.566c-.611 0-1.222.012-1.832-.008v-4.994c-1.6 1.607-3.209 3.2-4.811 4.8c-.089.08-.166.217-.305.194c-.824-.006-1.649 0-2.474 0Q8.916 16 12.7 12.218m2.258.002c.47-.009.939 0 1.409 0c.836.853 1.69 1.689 2.536 2.532q1.268-1.267 2.539-2.532h1.4q-.008 3.784 0 7.567c-.471 0-.943.006-1.414 0q.008-2.387 0-4.773c-.844.843-1.676 1.7-2.526 2.536c-.856-.835-1.687-1.695-2.532-2.541c0 1.594-.006 3.188.006 4.781c-.472 0-.943.005-1.415 0q-.003-3.79-.003-7.57m8.301-.003c.472 0 .944-.007 1.416 0q-.007 3.083 0 6.166h3.782c.063.006.144-.012.191.045c.448.454.907.9 1.353 1.354q-3.371.007-6.741 0q.007-3.782-.001-7.565\"/>"],
		}
		const FILE_ICON_BY_EXTENSION = {
			"7z": "zip",
			"aac": "audio",
			"adoc": "asciidoc",
			"ai": "ai",
			"apk": "package",
			"asm": "assembly",
			"astro": "astro",
			"avi": "video",
			"avif": "avif",
			"bash": "shell",
			"bat": "bat",
			"bin": "binary",
			"bmp": "image",
			"bz2": "zip",
			"c": "c",
			"cc": "cpp",
			"cfg": "config",
			"cjs": "js",
			"clj": "clojure",
			"cljs": "clojurescript",
			"cmd": "bat",
			"conf": "config",
			"cpp": "cpp",
			"cs": "csharp",
			"css": "tailwind",
			"csv": "csv",
			"cts": "typescript",
			"cu": "cuda",
			"cxx": "cpp",
			"dart": "dartlang",
			"db": "db",
			"deb": "debian",
			"diff": "diff",
			"dll": "binary",
			"dmg": "package",
			"doc": "word",
			"docx": "word",
			"env": "dotenv",
			"eot": "font",
			"eps": "eps",
			"epub": "epub",
			"erl": "erlang",
			"ex": "elixir",
			"exe": "binary",
			"exs": "elixir",
			"fig": "matlab",
			"fish": "shell",
			"flac": "audio",
			"fs": "fsharp",
			"fsi": "fsharp",
			"fsx": "fsharp",
			"gif": "image",
			"go": "go",
			"gql": "graphql",
			"graphql": "graphql",
			"groovy": "groovy",
			"gz": "zip",
			"h": "cheader",
			"heic": "image",
			"hpp": "cppheader",
			"hs": "haskell",
			"htm": "html",
			"html": "html",
			"hxx": "cppheader",
			"ico": "image",
			"ini": "ini",
			"ipa": "package",
			"ipynb": "jupyter",
			"iso": "package",
			"jar": "jar",
			"java": "java",
			"jl": "julia",
			"jpeg": "image",
			"jpg": "image",
			"js": "js",
			"json": "json",
			"json5": "json5",
			"jsonc": "json",
			"jsx": "reactjs",
			"kt": "kotlin",
			"kts": "kotlin",
			"less": "less",
			"log": "log",
			"lua": "lua",
			"m": "objectivec",
			"m4a": "audio",
			"markdown": "markdown",
			"md": "markdown",
			"mdx": "mdx",
			"mjs": "js",
			"mkv": "video",
			"ml": "ocaml",
			"mm": "objectivecpp",
			"mov": "video",
			"mp3": "audio",
			"mp4": "video",
			"mts": "typescript",
			"nim": "nim",
			"odp": "libreoffice-impress",
			"ods": "libreoffice-calc",
			"odt": "libreoffice-writer",
			"ogg": "audio",
			"opus": "audio",
			"org": "org",
			"otf": "libreoffice-math",
			"patch": "patch",
			"pdf": "pdf",
			"php": "php",
			"pkg": "package",
			"pl": "perl",
			"plist": "config",
			"pm": "perl",
			"png": "image",
			"ppt": "powerpoint",
			"pptx": "powerpoint",
			"prisma": "prisma",
			"properties": "config",
			"proto": "protobuf",
			"ps1": "powershell",
			"psd": "photoshop",
			"py": "python",
			"pyi": "python",
			"r": "r",
			"rar": "zip",
			"rb": "ruby",
			"rpm": "package",
			"rs": "rust",
			"rst": "rest",
			"rtf": "word",
			"s": "assembly",
			"sass": "sass",
			"scala": "scala",
			"scss": "scss",
			"sh": "shell",
			"sketch": "sketch",
			"so": "binary",
			"sol": "solidity",
			"sql": "sql",
			"sqlite": "sqlite",
			"sqlite3": "sqlite",
			"styl": "stylus",
			"stylus": "stylus",
			"svelte": "svelte",
			"svg": "svg",
			"swift": "swift",
			"tar": "zip",
			"tex": "tex",
			"tgz": "zip",
			"tif": "image",
			"tiff": "image",
			"toml": "toml",
			"ts": "typescript",
			"tsv": "csv",
			"tsx": "reactts",
			"ttf": "font",
			"txt": "text",
			"v": "vlang",
			"vb": "vb",
			"vue": "vue",
			"wasm": "wasm",
			"wav": "audio",
			"webm": "video",
			"webp": "image",
			"woff": "font",
			"woff2": "font",
			"xhtml": "html",
			"xls": "excel",
			"xlsx": "excel",
			"xml": "xml",
			"xz": "zip",
			"yaml": "yaml",
			"yml": "yaml",
			"zig": "zig",
			"zip": "zip",
			"zsh": "shell",
			"zst": "zip",
		}
		const FILE_ICON_BY_NAME = {
			".babelrc": "babel",
			".babelrc.js": "babel",
			".browserslistrc": "browserslist",
			".dockerignore": "docker",
			".editorconfig": "editorconfig",
			".env": "dotenv",
			".env.development": "dotenv",
			".env.example": "dotenv",
			".env.local": "dotenv",
			".env.production": "dotenv",
			".eslintignore": "eslint",
			".eslintrc": "eslint",
			".eslintrc.json": "eslint",
			".gitattributes": "git",
			".gitignore": "git",
			".gitkeep": "git",
			".gitmodules": "git",
			".node-version": "node",
			".npmrc": "npm",
			".nvmrc": "node",
			".prettierignore": "prettier",
			".prettierrc": "prettier",
			".prettierrc.json": "prettier",
			".python-version": "pyenv",
			".ruby-version": "ruby",
			".stylelintrc": "stylelint",
			"build.gradle": "gradle",
			"build.gradle.kts": "gradle",
			"bun.lockb": "bun",
			"cargo.lock": "cargo",
			"cargo.toml": "cargo",
			"changelog.md": "markdown",
			"cmakelists.txt": "cmake",
			"code_of_conduct.md": "markdown",
			"compose.yaml": "docker",
			"compose.yml": "docker",
			"contributing.md": "markdown",
			"docker-compose.yaml": "docker",
			"docker-compose.yml": "docker",
			"dockerfile": "docker",
			"firebase.json": "firebasehosting",
			"gemfile": "bundler",
			"gemfile.lock": "bundler",
			"gnumakefile": "gnu",
			"go.mod": "go-package",
			"go.sum": "go-package",
			"gradlew": "gradle",
			"jsconfig.json": "jsconfig",
			"lerna.json": "lerna",
			"license": "license",
			"license.md": "license",
			"makefile": "gnu",
			"mvnw": "maven",
			"netlify.toml": "netlify",
			"npm-shrinkwrap.json": "npm",
			"nx.json": "nx",
			"package-lock.json": "npm",
			"package.json": "npm",
			"pipfile": "python",
			"pnpm-lock.yaml": "pnpm",
			"poetry.lock": "poetry",
			"pom.xml": "maven",
			"pyproject.toml": "pypi",
			"rakefile": "rake",
			"readme": "markdown",
			"readme.md": "markdown",
			"requirements.txt": "pip",
			"security.md": "markdown",
			"settings.gradle": "gradle",
			"setup.cfg": "python",
			"setup.py": "pythonconfig",
			"tsconfig.json": "tsconfig",
			"turbo.json": "turbo",
			"vercel.json": "vercel",
			"vite.config.js": "vite",
			"vite.config.ts": "vite",
			"yarn.lock": "yarn",
		}
		/* @file-icons:end */

		return {
			name: 'git-panel',
			inject: ['slots', 'locale', 'sidebarRightTabs', 'sidebarRight'],
			apply,
			// Exposed for the package's own tests; not part of any slot contract.
			__test: {
				ChangeBadge,
				ChangeRow,
				CHANGE_TARGET,
				MENU_ICON_KEYS,
				rowActionPlan,
				changeMenuPlan,
				changeMenuActions,
				sectionActionPlan,
				panelRuntimes,
				branchSummaryOf,
				messages: { zh, en },
				changeKindOf,
				diffRequestFor,
				commitDiffRequest,
				discardRequestFor,
				discardConfirmationFor,
				previewsAsImage,
				FILE_ICON_BY_EXTENSION,
				FILE_ICON_BY_NAME,
				FILE_ICON_SVGS,
				FILE_ICON_SVGS_LIGHT,
				fileIconFor,
				FileTypeIcon,
				fill,
				graphShapes,
				graphRefs,
				graphBadges,
				GraphFooter,
				CommitTip,
				commitStats,
				attemptCopy,
				commitTipPosition,
				mergeGraphPage,
				Refs,
				groupEdges,
				layoutGraph,
				parsePatch,
				splitCommitPatch,
				wordDiff,
				languageOf,
				tokenizeLine,
				diffStatBlocks,
				relativeTime,
				absoluteTime,
				splitPath,
				fileAddress,
				LEGACY_PANEL_ID,
				LEGACY_PANEL_KIND,
				GitPanelAside,
				LegacyGitPanelTab,
				GitPanelToggle,
				GitPanelView,
				ConfirmDialog,
				attachPanelRuntime,
				asideEnabled,
				setAsideEnabled,
				openAside,
				sessionPanelShown,
				DiffSkeleton,
				DiffBody,
				DiffTitleView,
				branchActionOf,
				sameWorktreePath,
				sessionCwdOf,
				errorTextOf,
				worktreeLabelOf,
				worktreeNameOf,
				WorktreeBar,
				WorktreeMenuItem,
			},
		}
	},
})
