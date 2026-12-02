/**
 * 插件配置归一。
 *
 * 令牌来源有两条，按优先级：
 *   1. cordis.patch.yml 这一行的 `config.token`（临时换令牌、测试用）；
 *   2. agent pack 安装的 `~/.config/build-farm/config.json`（600，bf.py 也用这份）。
 *
 * 令牌只存在于 Host 进程里：不再下发给浏览器，也不进日志。
 */
import { readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** 构建农场控制台。serve 常驻在 192.168.1.19。 */
export const DEFAULT_API_BASE = 'http://192.168.1.19:8090'
/** 悬浮入口打开时的刷新间隔。 */
export const DEFAULT_POLL_MS = 3000
/** 单次农场请求超时。 */
export const DEFAULT_TIMEOUT_MS = 8000

/** agent pack 写的配置路径，和 bf.py 保持一致。 */
export function agentConfigPath(env = process.env) {
  if (typeof env.BUILD_FARM_CONFIG === 'string' && env.BUILD_FARM_CONFIG.trim() !== '') {
    return env.BUILD_FARM_CONFIG.trim()
  }
  const base = typeof env.XDG_CONFIG_HOME === 'string' && env.XDG_CONFIG_HOME.trim() !== ''
    ? env.XDG_CONFIG_HOME.trim()
    : path.join(os.homedir(), '.config')
  return path.join(base, 'build-farm', 'config.json')
}

/**
 * 读 agent pack 的配置；读不到或格式不对返回 null，插件仍可用显式 token。
 * @param {string} file
 * @returns {{apiBase: string, token: string} | null}
 */
export function readAgentConfig(file) {
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    if (raw === null || typeof raw !== 'object') return null
    return {
      apiBase: typeof raw.api_base === 'string' ? raw.api_base : '',
      token: typeof raw.token === 'string' ? raw.token : '',
    }
  } catch {
    return null
  }
}

function clampInt(value, min, max, fallback) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(value)))
}

function trimSlash(url) {
  return String(url).trim().replace(/\/+$/, '')
}

/** agent pack 写的 api_base 以 `/api` 结尾，控制台地址不带；插件内部统一成控制台根。 */
function consoleBase(url) {
  return trimSlash(url).replace(/\/api$/i, '')
}

/**
 * 归一插件配置。
 * @param {unknown} config patch 行里的 config。
 * @param {{configPath?: string, env?: NodeJS.ProcessEnv}} [deps] 测试注入点。
 * @returns {{apiBase: string, token: string, pollMs: number, timeoutMs: number, configPath: string}}
 */
export function normalizeConfig(config = {}, deps = {}) {
  const source = config !== null && typeof config === 'object' ? config : {}
  const file = deps.configPath ?? agentConfigPath(deps.env)
  const fromFile = readAgentConfig(file)
  const apiBase = consoleBase(
    typeof source.apiBase === 'string' && source.apiBase.trim() !== ''
      ? source.apiBase
      : fromFile?.apiBase || DEFAULT_API_BASE,
  )
  const rowToken = typeof source.token === 'string' ? source.token.trim() : ''
  const token = rowToken !== '' ? rowToken : fromFile?.token ?? ''
  return {
    apiBase,
    token,
    pollMs: clampInt(source.pollMs, 1000, 60_000, DEFAULT_POLL_MS),
    timeoutMs: clampInt(source.timeoutMs, 1000, 30_000, DEFAULT_TIMEOUT_MS),
    configPath: file,
  }
}
