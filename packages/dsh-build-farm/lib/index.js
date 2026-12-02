/**
 * 构建农场 DSH 插件（Host 半边）。
 *
 * 两件事：
 *   1. 给 agent 四个工具（提交 / 状态 / 日志 / 取消）+ 一个列表工具；
 *   2. 给右下角悬浮入口两条同源路由，浏览器只跟 Host 说话，令牌不出 Host。
 *
 * 路由走 `connection.fetch`：Host/Origin 校验和浏览器会话 Cookie 由宿主的
 * connection 层先做掉，再进到这里，和 restart-button 用的是同一条通道。
 *
 * @module @qzsy/dsh-build-farm
 */
import { normalizeConfig } from './config.js'
import { createFarmClient, fetchLogs, loadSnapshot, DEFAULT_LOG_LIMIT } from './farm.js'
import { createTools } from './tools.js'

/** 稳定 Loader 身份。 */
export const name = 'build-farm'

/** 需要工具注册表；connection 按需注入。 */
export const inject = ['tools']

/** 悬浮入口快照。 */
export const STATE_ROUTE = '/api/build-farm/state'
/** 悬浮入口的增量日志。 */
export const LOGS_ROUTE = '/api/build-farm/logs'

const ID_RE = /^[A-Za-z0-9_-]{1,80}$/

function clampNumber(raw, min, max, fallback) {
  const value = Number.parseInt(raw ?? '', 10)
  if (!Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, value))
}

function errorView(error) {
  return {
    code: typeof error?.code === 'string' ? error.code : 'farm/error',
    message: typeof error?.message === 'string' ? error.message : String(error),
  }
}

/**
 * 插件入口。
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {unknown} rawConfig profile patch 行里的 config。
 */
export function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig)
  const client = createFarmClient(config)

  for (const tool of createTools(client)) {
    ctx.effect(() => ctx.tools.register(tool), `build-farm: ${tool.name}`)
  }

  // 快照缓存：悬浮入口每 2.5 秒问一次，Host 最多每 pollMs 打农场一次；
  // 并发请求共用同一个 in-flight promise。
  let cache = { at: 0, value: null, pending: null }

  const snapshot = async () => {
    const now = Date.now()
    if (cache.value !== null && now - cache.at < config.pollMs) return cache.value
    if (cache.pending !== null) return cache.pending
    cache.pending = (async () => {
      try {
        const value = await loadSnapshot(client)
        cache = { at: Date.now(), value, pending: null }
        return value
      } catch (error) {
        if (cache.value !== null) return { ...cache.value, stale: true, error: errorView(error) }
        throw error
      } finally {
        cache.pending = null
      }
    })()
    return cache.pending
  }

  ctx.inject(['connection'], (scoped) => {
    const connection = scoped.get?.('connection') ?? scoped.connection
    const routes = connection?.fetch
    if (routes === undefined || routes === null || typeof routes.register !== 'function') {
      ctx.logger?.warn?.('[build-farm] connection.fetch 不可用，悬浮入口不会生效；工具仍然可用')
      return
    }

    scoped.effect(
      () => routes.register({
        path: STATE_ROUTE,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: async () => {
          try {
            return Response.json(await snapshot())
          } catch (error) {
            return Response.json({ error: errorView(error) })
          }
        },
      }),
      'build-farm: state route',
    )

    scoped.effect(
      () => routes.register({
        path: LOGS_ROUTE,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: async (request) => {
          const url = new URL(request.url)
          const id = url.searchParams.get('id') ?? ''
          if (!ID_RE.test(id)) {
            return Response.json({ error: { code: 'farm/bad-request', message: '缺少或非法的任务 id' } }, { status: 400 })
          }
          const since = clampNumber(url.searchParams.get('since'), 0, 10_000_000, 0)
          const limit = clampNumber(url.searchParams.get('limit'), 1, 500, DEFAULT_LOG_LIMIT)
          try {
            return Response.json(await fetchLogs(client, id, { since, limit, tail: true }))
          } catch (error) {
            return Response.json({ error: errorView(error) })
          }
        },
      }),
      'build-farm: logs route',
    )

    ctx.logger?.info?.(`[build-farm] ${config.apiBase}（令牌${config.token === '' ? '缺失' : '已加载'}）`)
  })
}
