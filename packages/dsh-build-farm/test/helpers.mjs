/**
 * 一个假的构建农场 HTTP 端点，够测客户端聚合和工具行为。
 */
export function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

/**
 * @param {{
 *   tasks?: object[],
 *   recent?: object[],
 *   progress?: Record<string, object>,
 *   logs?: Record<string, string[]>,
 *   submit?: object,
 * }} [seed]
 */
export function fakeFarm(seed = {}) {
  const tasks = seed.tasks ?? []
  const recent = seed.recent ?? []
  const progress = seed.progress ?? {}
  const logs = seed.logs ?? {}
  const calls = []

  const fetchImpl = async (url, init = {}) => {
    const parsed = new URL(url)
    const route = parsed.pathname
    calls.push({
      route,
      search: parsed.search,
      method: init.method ?? 'GET',
      authorization: init.headers?.Authorization ?? '',
      body: init.body === undefined ? undefined : JSON.parse(init.body),
    })

    if (route === '/api/tasks' && (init.method ?? 'GET') === 'GET') {
      const wanted = parsed.searchParams.get('status') ?? ''
      const source = wanted.includes('success') ? recent : tasks
      return jsonResponse({ tasks: source, total: source.length })
    }
    if (init.method === 'POST' && route === '/api/tasks') {
      return jsonResponse(seed.submit ?? { id: 't-new', rank: 2, priority: 0 }, 202)
    }
    const progressMatch = route.match(/^\/api\/tasks\/([^/]+)\/progress$/)
    if (progressMatch !== null) {
      const id = decodeURIComponent(progressMatch[1])
      if (progress[id] === undefined) return jsonResponse({ error: '找不到任务' }, 404)
      return jsonResponse(progress[id])
    }
    const cancelMatch = route.match(/^\/api\/tasks\/([^/]+)\/cancel$/)
    if (init.method === 'POST' && cancelMatch !== null) {
      const id = decodeURIComponent(cancelMatch[1])
      const state = progress[id] ?? {}
      if (state.status !== 'pending' && state.status !== undefined) {
        return jsonResponse({ error: '任务已经开始，不能取消' }, 409)
      }
      return jsonResponse({ id, status: 'failed', reason: 'cancelled' })
    }
    const logMatch = route.match(/^\/api\/tasks\/([^/]+)\/log$/)
    if (logMatch !== null) {
      const id = decodeURIComponent(logMatch[1])
      const all = logs[id] ?? []
      const since = Number.parseInt(parsed.searchParams.get('since') ?? '0', 10)
      const page = all.slice(since, since + 2000)
      return jsonResponse({ lines: page, next: since + page.length, total: all.length })
    }
    return jsonResponse({ error: 'not found' }, 404)
  }

  return { fetchImpl, calls }
}

/** 挂一个 401 的假端点。 */
export function unauthorizedFarm() {
  return {
    calls: [],
    fetchImpl: async () => jsonResponse({ error: '需要登录' }, 401),
  }
}
