/**
 * 分支图线条的三条回归：血统染色、宽度预算、路径合并。
 *
 * 用与 client.test.mjs 相同的 stub-loader 方式驱动发布产物，只断言三件事：
 *
 *   - 车道压缩后，同一条血统的线**不再换色**（旧实现按车道下标取色，会换）
 *   - 车道数很多时画布宽度被预算压住（旧实现是 18px × 车道数）
 *   - 同一行里同色的线合并成一条 path（旧实现是每车道一个 path）
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import vm from 'node:vm'

const here = dirname(fileURLToPath(import.meta.url))
const CLIENT_PATH = join(here, '..', 'lib', 'client.js')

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
		useMemo: (factory) => factory(),
		useCallback: (fn) => fn,
		useRef: (initial) => ({ current: initial }),
	}
}

function loadClient() {
	let plugin
	const context = {
		window: {
			__ModuleLoader__: {
				load: (entry) => {
					plugin = entry.factory((name) => {
						if (name === 'react') return stubReact()
						if (name === 'react-dom') return { createPortal: (node) => node }
						throw new Error(`unexpected require: ${name}`)
					})
				},
			},
			addEventListener: () => {},
			removeEventListener: () => {},
			localStorage: { getItem: () => null, setItem: () => {} },
		},
		document: {
			baseURI: 'http://127.0.0.1:8710/',
			createElement: () => ({ style: {}, appendChild() {} }),
			head: { appendChild() {} },
		},
		fetch: async () => ({ ok: false, json: async () => ({}) }),
		EventSource: class { addEventListener() {} close() {} },
		console,
		setInterval: () => 0,
		clearInterval: () => {},
		setTimeout: () => 0,
		clearTimeout: () => {},
	}
	vm.createContext(context)
	vm.runInContext(readFileSync(CLIENT_PATH, 'utf8'), context, { filename: CLIENT_PATH })
	return plugin.__test
}

/** A-A-A: 合并出三条并行车道，第一条立刻结束，逼出一次车道压缩。 */
function compactionHistory() {
	return [
		{ hash: 'A', parents: ['P', 'Q', 'R'], subject: 'merge 3' },
		{ hash: 'P', parents: [], subject: 'P root' },
		{ hash: 'Q', parents: [], subject: 'Q root' },
		{ hash: 'R', parents: [], subject: 'R root' },
	]
}

test('血统染色：车道压缩后 R 仍是它自己的颜色，而不是新下标的颜色', () => {
	const { layoutGraph, graphShapes } = loadClient()
	const { rows, laneCount } = layoutGraph(compactionHistory())

	// 第 0 行：合并点扇出三条线，各自立刻拿到目标车道的血统色
	const first = rows[0]
	assert.deepEqual([...first.edges.map((e) => e.to)], [0, 1, 2])
	const pEdge = first.edges.find((e) => e.to === 0)
	const qEdge = first.edges.find((e) => e.to === 1)
	const rEdge = first.edges.find((e) => e.to === 2)
	assert.ok(pEdge !== undefined && qEdge !== undefined && rEdge !== undefined)
	assert.equal(new Set([pEdge.color, qEdge.color, rEdge.color]).size, 3, '扇出的三条线必须三种颜色')

	// 第 1 行：lane0（P）结束，Q、R 各左移一位；R 的线必须还是原来的颜色
	const second = rows[1]
	const moved = second.edges.find((e) => e.from === 2)
	assert.ok(moved !== undefined, 'R 的过路线应该存在')
	assert.equal(moved.to, 1, 'R 压缩后落在 lane1')
	assert.equal(moved.color, rEdge.color, '压缩不得换色')

	// 节点色也跟着血统走
	const rRow = rows[3]
	assert.equal(graphShapes(rRow, laneCount).node.color, rEdge.color)
})

test('宽度策略：中等车道压进预算，密集车道保底 5px', () => {
	const { layoutGraph, graphShapes } = loadClient()

	// 12 条车道：仍在预算内（12px 间距，宽 156）
	const mid = [{ hash: 'M', parents: Array.from({ length: 11 }, (_v, i) => `m${i}`) }]
	for (let i = 0; i < 11; i += 1) mid.push({ hash: `m${i}`, parents: [] })
	const midLayout = layoutGraph(mid)
	const midShapes = graphShapes(midLayout.rows[0], midLayout.laneCount)
	assert.ok(midShapes.width <= 262, `中等车道应压进预算，实际 ${midShapes.width}`)
	assert.equal(midShapes.width, 16 + (midLayout.laneCount - 1) * 12, '仍在预算内时按 12px 间距排布')

	// 59 条车道：间距保底 5px，画布变宽、由面板横向滚动
	const wide = [{ hash: 'W', parents: Array.from({ length: 59 }, (_v, i) => `w${i}`) }]
	for (let i = 0; i < 59; i += 1) wide.push({ hash: `w${i}`, parents: [] })
	const wideLayout = layoutGraph(wide)
	const wideShapes = graphShapes(wideLayout.rows[0], wideLayout.laneCount)
	const pitch = (wideShapes.width - 16) / (wideLayout.laneCount - 1)
	assert.ok(pitch >= 4.99, `车道间距不得低于 5px，实际 ${pitch}`)
	assert.ok(wideShapes.width > 262, '超出预算时画布变宽而不是继续压缩')
})

test('路径合并：同色同宽的线合成一条 path，元素数远少于车道数', () => {
	const { layoutGraph, graphShapes, groupEdges } = loadClient()
	const commits = [{ hash: 'M', parents: Array.from({ length: 20 }, (_v, i) => `p${i}`), subject: 'wide' }]
	for (let i = 0; i < 20; i += 1) commits.push({ hash: `p${i}`, parents: [], subject: `p${i}` })
	const { rows, laneCount } = layoutGraph(commits)

	// 第 2 行是一条过路行：车道很多，但颜色只有 8 种
	const shapes = graphShapes(rows[1], laneCount)
	const groups = groupEdges(shapes.edges)
	assert.equal(groups.length, 8, '8 色调色板 → 最多 8 条 path（本例正好每种颜色一条）')
	assert.ok(shapes.edges.length > groups.length, '边数应远多于合并后的 path 数')
	const expected = new Map()
	for (const edge of shapes.edges) {
		const key = `${edge.color}|${edge.width}|${edge.opacity}`
		expected.set(key, (expected.get(key) ?? 0) + 1)
	}
	for (const group of groups) {
		const key = `${group.color}|${group.width}|${group.opacity}`
		assert.equal(group.d.split('M').length - 1, expected.get(key), '每条 path 的子路径数应等于该组边数')
	}
})

test('布局：改动区 flex-1 + 可拖分隔条 + 定高分支图面板', () => {
	const src = readFileSync(CLIENT_PATH, 'utf8')
	const changes = src.indexOf("className: 'gp-changes'")
	const resizer = src.indexOf("className: 'gp-resizer'")
	const panel = src.indexOf("'gp-graph-panel'")
	const graphSection = src.indexOf("title: t('graph.title')")

	assert.ok(changes > 0, '改动区应使用 gp-changes')
	assert.ok(resizer > changes, '分隔条应挂在改动区之后')
	assert.ok(panel > resizer, '分支图面板应挂在分隔条之后')
	assert.ok(graphSection > panel, '分支图 section 应在面板内部')
	assert.ok(src.includes("className: 'gp-layout'"), '面板有左右两栏的布局容器')
	assert.ok(src.includes("className: 'gp-main'"), '提交框与改动列表在同一栏')

	assert.match(src, /\.gp-panel \.gp-main\{[^}]*min-height:0/, '主栏自适应剩余高度')
	assert.match(src, /\.gp-resizer\{[^}]*cursor:row-resize/, '分隔条可上下拖')
	assert.match(src, /\.gp-graph-panel\{[^}]*flex:none/, '分支图面板不参与 flex 伸缩')
	assert.match(src, /\[data-git-panel-aside\]\{[^}]*position:absolute/, '面板自带对话右侧的定位')
	assert.match(src, /\[data-git-panel-aside\]\{[^}]*--dsh-composer-height:0px/, '面板不再为输入区让出底部高度')
	assert.match(
		src,
		/\[data-git-panel-aside\]\{[^}]*height:calc\(var\(--dsh-conversation-viewport-height,100dvh\) - 24px\)/,
		'面板高度占满右侧',
	)
	assert.match(src, /DEFAULT_GRAPH_HEIGHT_RATIO = 0\.37/, '默认分支图高度按面板占比')
	assert.match(
		src,
		/'--gp-graph-height': graphHeight === undefined \? DEFAULT_GRAPH_HEIGHT : `\$\{graphHeight\}px`/,
		'默认占比与拖拽后的像素高度共存',
	)
	assert.match(
		src,
		/@container \(min-width: 720px\)\{[\s\S]*?\.gp-panel \.gp-layout\{[\s\S]*?grid-template-rows:minmax\(0,1fr\)/,
		'宽面板改用左右两栏',
	)
	assert.equal(src.includes('gp-graph-shadow'), false, '不再用背景色阴影切断交叉线')
})

test('密集车道：节点随车道间距收缩，不压到邻道', () => {
	const { layoutGraph, graphShapes } = loadClient()
	const commits = [{ hash: 'M', parents: Array.from({ length: 59 }, (_v, i) => `p${i}`) }]
	for (let i = 0; i < 59; i += 1) commits.push({ hash: `p${i}`, parents: [] })
	const { rows, laneCount } = layoutGraph(commits)
	const shapes = graphShapes(rows[0], laneCount)
	const laneWidth = (shapes.width - 16) / (laneCount - 1)

	assert.ok(shapes.node.radius < 4, `密集时应缩小节点，实际 ${shapes.node.radius}`)
	assert.ok(shapes.node.radius * 2 <= laneWidth + 0.01, '节点直径不得超过车道间距')
})

test('文件图标使用 VSCode Icons，并随亮暗主题切换变体', () => {
	const src = readFileSync(CLIENT_PATH, 'utf8')
	assert.match(src, /VSCode Icons 13\.0\.0/, '生成块标注 VSCode Icons 版本')
	assert.match(src, /const FILE_ICON_SVGS_LIGHT = \{/, '内嵌浅色主题变体')
	assert.match(
		src,
		/body:not\(\[data-ds-dark-theme\]\) \.gp-ftype \.gp-ftype-light\{[^}]*display:block/,
		'浅色主题显示浅色图标',
	)
	assert.equal(src.includes('filter:grayscale'), false, '文件图标不再强制灰阶')
	assert.match(
		src,
		/\.gp-panel \.gp-row \.gp-ftype\{[^}]*translateY\(1px\)/,
		'文件行图标与文件名的视觉中线对齐',
	)
})

test('折叠与吸附：分支图折叠后隐藏拖拽条并吸底', () => {
	const src = readFileSync(CLIENT_PATH, 'utf8')

	// 拖拽条的 hover 分割线不可再出现
	assert.equal(src.includes('gp-resizer::before'), false, '拖拽条的 hover 分割线应已移除')

	// 分支图折叠：无内联高度（回到内容高度，作为最后一个 flex 子项吸底）、隐藏拖拽条
	assert.match(
		src,
		/style: expanded\.graph === false[\s\S]*?'--gp-graph-height': graphHeight === undefined \? DEFAULT_GRAPH_HEIGHT : `\$\{graphHeight\}px`/,
		'折叠时不应保留高度',
	)
	assert.match(src, /\.gp-panel \.gp-graph-panel\[data-collapsed\]\{[^}]*height:auto/, '折叠后的面板回到内容高度')
	assert.match(src, /expanded\.graph === false\s*\?\s*null\s*:\s*h\('div',\s*\{\s*className: 'gp-resizer'/, '折叠时应隐藏拖拽条')

	// 拖到很矮就吸附
	assert.match(src, /settled < 120/, '拖到 120px 以下应折叠吸附')
	assert.match(src, /Math\.max\(0, startHeight/, '拖动下限应放到 0 以便触发吸附')
})
