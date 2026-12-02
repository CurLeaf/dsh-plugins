/**
 * 构建农场 API 客户端与快照聚合。
 *
 * 只依赖 fetch，不引第三方包。所有请求都带 Bearer 令牌；令牌只留在 Host 进程。
 * 农场接口契约见 cpu-build-farm 仓库的 `internal/serve/server.go`。
 */
import { DEFAULT_TIMEOUT_MS } from './config.js'

/** 活跃任务的对外查询：queued + running。 */
const ACTIVE_QUERY = '/api/tasks?status=queued,running&page_size=50'
/** 悬浮入口里的「最近」只取 4 条。 */
const RECENT_QUERY = '/api/tasks?status=success,failed,cancelled&page_size=4'
/** 一次快照最多补几次 progress，避免农场被打爆。 */
const MAX_PROGRESS = 12
/** 单次日志最多返回多少行给浏览器。 */
export const DEFAULT_LOG_LIMIT = 200

/** 带状态码和稳定 code 的农场错误，路由层据此区分令牌失效和网络失败。 */
export class FarmError extends Error {
  /**
   * @param {string} message 人类可读的原因。
   * @param {{status?: number, code?: string, body?: unknown}} [meta]
   */
  constructor(message, { status = 0, code = 'farm/error', body = null } = {}) {
    super(message)
    this.name = 'FarmError'
    this.status = status
    this.code = code
    this.body = body
  }
}

/**
 * 建一个最小 API 客户端。
 * @param {{apiBase: string, token: string, timeoutMs?: number, fetchImpl?: typeof fetch}} options
 */
export function createFarmClient({ apiBase, token, timeoutMs = DEFAULT_TIMEOUT_MS, fetchImpl = globalThis.fetch }) {
  const root = String(apiBase).replace(/\/+$/, '')

  async function request(method, route, { body, signal } = {}) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error('timeout')), timeoutMs)
    const forwardAbort = () => controller.abort(signal?.reason)
    if (signal !== undefined) {
      if (signal.aborted) controller.abort(signal.reason)
      else signal.addEventListener('abort', forwardAbort, { once: true })
    }
    try {
      const headers = { Accept: 'application/json' }
      if (token !== '') headers.Authorization = `Bearer ${token}`
      if (body !== undefined) headers['Content-Type'] = 'application/json'
      const res = await fetchImpl(`${root}${route}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      })
      const text = await res.text()
      let data = null
      if (text !== '') {
        try {
          data = JSON.parse(text)
        } catch {
          data = null
        }
      }
      if (!res.ok) {
        const detail = data !== null && typeof data === 'object' && typeof data.error === 'string'
          ? data.error
          : `构建农场返回 ${res.status}`
        throw new FarmError(detail, {
          status: res.status,
          code: res.status === 401 ? 'farm/unauthorized' : 'farm/http',
          body: data,
        })
      }
      return data
    } catch (error) {
      if (error instanceof FarmError) throw error
      if (controller.signal.aborted) {
        throw new FarmError(signal?.aborted ? '请求已取消' : `构建农场请求超时（${root}）`, {
          code: signal?.aborted ? 'farm/aborted' : 'farm/timeout',
        })
      }
      throw new FarmError(`连不上构建农场 ${root}：${error?.message ?? String(error)}`, { code: 'farm/unreachable' })
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener?.('abort', forwardAbort)
    }
  }

  return {
    base: root,
    get: (route, options) => request('GET', route, options),
    post: (route, body, options) => request('POST', route, { ...options, body }),
  }
}

function numberOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function stringOrNull(value) {
  return typeof value === 'string' && value !== '' ? value : null
}

function elapsedSeconds(task, now) {
  const start = Date.parse(task.started_at ?? '')
  if (!Number.isFinite(start)) return 0
  const end = task.finished_at !== undefined && task.finished_at !== null ? Date.parse(task.finished_at) : now
  return Math.max(0, Math.round(((Number.isFinite(end) ? end : now) - start) / 1000))
}

/** 任务列表项 → 悬浮入口用的精简形状。 */
function toTaskItem(task, now) {
  return {
    id: String(task.id),
    name: typeof task.name === 'string' && task.name !== '' ? task.name : String(task.id),
    kind: stringOrNull(task.kind),
    status: stringOrNull(task.status) ?? 'pending',
    worker: stringOrNull(task.worker),
    phase: stringOrNull(task.phase) ?? '',
    priority: numberOrNull(task.priority) ?? 0,
    submitted_at: stringOrNull(task.submitted_at),
    started_at: stringOrNull(task.started_at),
    finished_at: stringOrNull(task.finished_at),
    exit_code: numberOrNull(task.exit_code),
    reason: stringOrNull(task.reason),
    elapsed_seconds: elapsedSeconds(task, now),
    percent: null,
    done: null,
    total: null,
    label: null,
    current_step: null,
    rank: null,
    log_lines: null,
    log_idle_seconds: null,
    max_parallel: null,
  }
}

/** progress 里只挑 UI 需要的字段，避免把整个对象原样带给浏览器。 */
function mergeProgress(item, progress) {
  if (progress === null || typeof progress !== 'object') return item
  const keys = [
    'status', 'phase', 'final', 'rank', 'active_tasks', 'max_parallel', 'elapsed_seconds',
    'phase_seconds', 'log_lines', 'log_idle_seconds', 'current_step', 'done', 'total', 'label',
    'percent', 'exit_code', 'reason',
  ]
  for (const key of keys) {
    if (progress[key] !== undefined) item[key] = progress[key]
  }
  return item
}

/**
 * 拉一份悬浮入口快照：活跃、排队、最近，并给活跃任务补 progress。
 * @param {ReturnType<typeof createFarmClient>} client
 * @param {{now?: number}} [options]
 */
export async function loadSnapshot(client, { now = Date.now() } = {}) {
  const [live, recent] = await Promise.all([client.get(ACTIVE_QUERY), client.get(RECENT_QUERY)])
  const tasks = Array.isArray(live?.tasks) ? live.tasks : []
  const items = tasks.map(task => toTaskItem(task, now))
  const pending = items.filter(item => item.status === 'pending')
  const active = items.filter(item => item.status !== 'pending')

  const targets = [...active, ...pending].slice(0, MAX_PROGRESS)
  await Promise.all(targets.map(async (item) => {
    try {
      mergeProgress(item, await client.get(`/api/tasks/${encodeURIComponent(item.id)}/progress`))
    } catch {
      // 旧版农场没有 progress 或单条失败：保留列表里的状态即可。
    }
  }))

  const recentItems = (Array.isArray(recent?.tasks) ? recent.tasks : [])
    .map(task => toTaskItem(task, now))
  const maxParallel = [...active, ...pending]
    .map(item => item.max_parallel)
    .find(value => typeof value === 'number' && value > 0) ?? null
  const worker = [...active, ...pending, ...recentItems]
    .map(item => item.worker)
    .find(value => typeof value === 'string' && value !== '') ?? null

  return {
    apiBase: client.base,
    updatedAt: new Date(now).toISOString(),
    worker,
    maxParallel,
    active,
    pending,
    recent: recentItems,
  }
}

/**
 * 读增量日志。`since` 是行号游标；返回的 `next` 给下一次用。
 *
 * `tail: true` 保留最新的 limit 行（悬浮面板用），游标仍然推进到农场给的 next；
 * 默认从 since 往后取 limit 行，游标只推进到实际返回的位置，避免静默跳过日志。
 * @param {ReturnType<typeof createFarmClient>} client
 * @param {string} id
 * @param {{since?: number, limit?: number, tail?: boolean}} [options]
 */
export async function fetchLogs(client, id, { since = 0, limit = DEFAULT_LOG_LIMIT, tail = false } = {}) {
  const data = await client.get(`/api/tasks/${encodeURIComponent(id)}/log?since=${since}`)
  const lines = Array.isArray(data?.lines) ? data.lines.filter(line => typeof line === 'string') : []
  const farmNext = numberOrNull(data?.next) ?? since + lines.length
  const total = numberOrNull(data?.total) ?? farmNext
  const cap = Math.max(1, limit)
  if (tail) {
    return { lines: lines.slice(-cap), next: farmNext, total }
  }
  const shown = lines.slice(0, cap)
  return { lines: shown, next: since + shown.length, total }
}

/**
 * 提交一条不带源码的任务（和网页提交同一条路径）。
 * @param {ReturnType<typeof createFarmClient>} client
 * @param {{command: string, name: string, projectId?: string, priority?: number}} input
 */
export async function submitTask(client, { command, name, projectId, priority = 0 }) {
  const spec = {
    name,
    command,
    priority,
    source: { mode: 'none' },
  }
  if (typeof projectId === 'string' && projectId !== '') spec.project_id = projectId
  const res = await client.post('/api/tasks', spec)
  return {
    id: typeof res?.id === 'string' ? res.id : null,
    rank: numberOrNull(res?.rank) ?? 0,
    priority: numberOrNull(res?.priority) ?? priority,
  }
}

/**
 * 取消排队中的任务；已经开始的任务农场会拒绝（409）。
 * @param {ReturnType<typeof createFarmClient>} client
 * @param {string} id
 */
export async function cancelTask(client, id) {
  const job = await client.post(`/api/tasks/${encodeURIComponent(id)}/cancel`, {})
  return {
    id: typeof job?.id === 'string' ? job.id : id,
    status: stringOrNull(job?.status) ?? 'cancelled',
    reason: stringOrNull(job?.reason),
  }
}
