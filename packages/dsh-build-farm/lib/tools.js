/**
 * Agent 工具：提交、状态、日志、取消。
 *
 * 工具只回有界摘要和游标，不把整段日志塞进上下文；悬浮入口负责给人看实时画面，
 * 所以模型不必每 30 秒轮询一次。
 */
import { cancelTask, fetchLogs, submitTask } from './farm.js'

const STATUS_TEXT = {
  pending: '排队中',
  preparing: '准备',
  syncing: '同步源码',
  running: '执行命令',
  collecting: '收集产物',
  success: '成功',
  failed: '失败',
  cancelled: '已取消',
}

const MAX_LOG_LINES = 500

/** 任务 id 只允许字母、数字、下划线和连字符。 */
function normalizeId(raw) {
  if (typeof raw !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(raw)) {
    throw new Error('id 必须是构建农场任务 id（字母、数字、下划线或连字符）')
  }
  return raw
}

function fmtDuration(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0))
  if (total < 60) return `${total} 秒`
  if (total < 3600) return `${Math.floor(total / 60)} 分 ${total % 60} 秒`
  return `${Math.floor(total / 3600)} 小时 ${Math.floor((total % 3600) / 60)} 分`
}

function fmtPercent(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return ''
  return `${Math.round(value * 10) / 10}%`
}

function statusText(value) {
  return STATUS_TEXT[value] ?? value ?? '未知'
}

function formatProgress(progress) {
  if (progress === null || typeof progress !== 'object') return '太旧的服务端没有 progress 接口，只能看状态和日志。'
  const parts = [`状态：${statusText(progress.status)}`]
  if (progress.phase !== undefined && progress.phase !== '' && progress.phase !== progress.status) {
    parts[0] += `，阶段：${statusText(progress.phase)}`
  }
  if (progress.status === 'pending' && progress.rank) parts.push(`排队：第 ${progress.rank} 位`)
  if (progress.final !== true) {
    parts.push(`已跑：${fmtDuration(progress.elapsed_seconds)}`)
  } else {
    parts.push(`总耗时：${fmtDuration(progress.elapsed_seconds)}`)
  }
  if (progress.total > 0) {
    const pct = fmtPercent(progress.percent)
    parts.push(`脚本进度：${progress.done}/${progress.total}${pct !== '' ? `（${pct}）` : ''}${progress.label ? `，${progress.label}` : ''}`)
  }
  if (progress.current_step) parts.push(`当前步骤：${progress.current_step}`)
  if (progress.log_lines) {
    const idle = typeof progress.log_idle_seconds === 'number' ? `，最近输出 ${fmtDuration(progress.log_idle_seconds)}前` : ''
    parts.push(`日志：${progress.log_lines} 行${idle}`)
  }
  if (progress.final === true && progress.exit_code !== undefined && progress.exit_code !== null) {
    parts.push(`退出码：${progress.exit_code}`)
  }
  if (progress.reason) parts.push(`原因：${progress.reason}`)
  const tail = Array.isArray(progress.last_lines) ? progress.last_lines.filter(line => typeof line === 'string') : []
  if (tail.length > 0) parts.push(`最近输出：\n${tail.join('\n')}`)
  return parts.join('\n')
}

const textOutput = (extra = {}, required = []) => ({
  schema: {
    type: 'object',
    additionalProperties: false,
    properties: { text: { type: 'string', description: 'Human-readable summary.' }, ...extra },
    required: ['text', ...required],
  },
  render: (_args, value) => [{ type: 'text', text: value.text }],
})

/**
 * 建一组工具定义。execute 里自己校验参数（不引 dsh-tools 的 defineTool）。
 * @param {ReturnType<typeof import('./farm.js').createFarmClient>} client
 * @param {{defaultProjectId?: string}} [options]
 */
export function createTools(client, { defaultProjectId = '' } = {}) {
  return [
    {
      name: 'build_farm_submit',
      description: 'Submit a shell command to the intranet build farm (192.168.1.19) and return its task id. The command runs on the build machine in an empty task directory, so clone or fetch code inside it. Prefer this over running heavy builds or docker build on the development machine.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          command: { type: 'string', description: 'Shell command to run on the build machine.' },
          name: { type: 'string', description: 'Task name shown in the farm console. Defaults to the first line of the command, clipped to 40 characters.' },
          project_id: { type: 'string', description: 'Optional farm project id. Omit to submit without a project.' },
          priority: { type: 'number', description: 'Queue priority from -10 to 10; higher starts earlier. Defaults to 0.' },
        },
        required: ['command'],
      },
      output: textOutput({
        id: { type: 'string', description: 'Task id used by the other build_farm tools.' },
        rank: { type: 'number', description: 'Queue position at submission time.' },
      }, ['id', 'rank']),
      async execute(args, exec) {
        const command = typeof args.command === 'string' ? args.command.trim() : ''
        if (command === '') throw new Error('command 不能为空')
        const firstLine = command.split('\n').find(line => line.trim() !== '') ?? command
        const name = typeof args.name === 'string' && args.name.trim() !== ''
          ? args.name.trim().slice(0, 80)
          : firstLine.trim().slice(0, 40)
        const priority = Number.isFinite(args.priority) ? Math.max(-10, Math.min(10, Math.trunc(args.priority))) : 0
        const projectId = typeof args.project_id === 'string' && args.project_id.trim() !== ''
          ? args.project_id.trim()
          : defaultProjectId
        const res = await submitTask(client, { command, name, projectId, priority }).catch(error => {
          throw mapError(error)
        })
        if (res.id === null) throw new Error('构建农场没有返回任务 id')
        return {
          id: res.id,
          rank: res.rank,
          text: `已提交任务 ${res.id}（${name}），排第 ${res.rank} 位。任务在构建机上执行，可在右下角悬浮入口看实时进度和日志。`,
        }
      },
    },
    {
      name: 'build_farm_status',
      description: 'Read one build-farm task: lifecycle phase, elapsed time, script-reported progress, current BuildKit step, log growth, and the last output lines. Use it after submit and around phase changes; do not poll more often than every 30 seconds.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string', description: 'Task id returned by build_farm_submit.' },
        },
        required: ['id'],
      },
      output: textOutput({
        id: { type: 'string' },
        status: { type: 'string' },
        final: { type: 'boolean' },
      }, ['id', 'status', 'final']),
      async execute(args) {
        const id = normalizeId(args.id)
        const progress = await client.get(`/api/tasks/${encodeURIComponent(id)}/progress`).catch(error => {
          throw mapError(error)
        })
        return {
          id,
          status: typeof progress?.status === 'string' ? progress.status : 'unknown',
          final: progress?.final === true,
          text: `任务 ${id}\n${formatProgress(progress)}`,
        }
      },
    },
    {
      name: 'build_farm_logs',
      description: 'Read log lines after a line cursor. Returns at most `limit` lines plus the `next` cursor for another read; the farm itself caps one response at 2000 lines. Use `since: 0` for the beginning and `tail: true` for the newest lines.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string', description: 'Task id.' },
          since: { type: 'number', description: 'First line to return, 0-based. Defaults to 0.' },
          limit: { type: 'number', description: 'Maximum lines to return, 1 to 500. Defaults to 200.' },
          tail: { type: 'boolean', description: 'Read the newest lines instead: asks the farm for the tail from `since` and returns the last `limit` lines.' },
        },
        required: ['id'],
      },
      output: textOutput({
        lines: { type: 'array', items: { type: 'string' } },
        next: { type: 'number' },
        total: { type: 'number' },
      }, ['lines', 'next', 'total']),
      async execute(args) {
        const id = normalizeId(args.id)
        const since = Number.isFinite(args.since) ? Math.max(0, Math.trunc(args.since)) : 0
        const limit = Number.isFinite(args.limit) ? Math.max(1, Math.min(MAX_LOG_LINES, Math.trunc(args.limit))) : 200
        const data = await fetchLogs(client, id, { since, limit, tail: args.tail === true }).catch(error => {
          throw mapError(error)
        })
        const body = data.lines.length > 0 ? data.lines.join('\n') : '（没有新日志）'
        return {
          lines: data.lines,
          next: data.next,
          total: data.total,
          text: `${body}\n\n[已读到第 ${data.next} 行，共 ${data.total} 行；下次 since=${data.next}]`,
        }
      },
    },
    {
      name: 'build_farm_cancel',
      description: 'Cancel a build-farm task that is still queued. A task that already started cannot be cancelled; read build_farm_status first when unsure.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string', description: 'Task id.' },
        },
        required: ['id'],
      },
      output: textOutput({
        id: { type: 'string' },
        status: { type: 'string' },
      }, ['id', 'status']),
      async execute(args) {
        const id = normalizeId(args.id)
        const res = await cancelTask(client, id).catch(error => {
          throw mapError(error)
        })
        return {
          id: res.id,
          status: res.status,
          text: `已取消任务 ${res.id}。`,
        }
      },
    },
    {
      name: 'build_farm_list',
      description: 'List the build-farm tasks that are currently running or queued, with ids, phases, and queue positions. Use it to check what occupies the build machine before submitting more work.',
      parameters: { type: 'object', additionalProperties: false, properties: {} },
      output: textOutput({ count: { type: 'number' } }, ['count']),
      async execute() {
        const data = await client.get('/api/tasks?status=queued,running&page_size=50').catch(error => {
          throw mapError(error)
        })
        const tasks = Array.isArray(data?.tasks) ? data.tasks : []
        if (tasks.length === 0) return { count: 0, text: '构建机空闲：没有运行中或排队中的任务。' }
        const lines = tasks.map(task => {
          const status = statusText(task.status)
          const phase = task.phase && task.phase !== task.status ? `/${statusText(task.phase)}` : ''
          return `${task.id}  ${task.name ?? ''}  ${status}${phase}  ${fmtDuration(elapsed(task))}`
        })
        return { count: tasks.length, text: `运行中或排队中 ${tasks.length} 个任务：\n${lines.join('\n')}` }
      },
    },
  ]
}

function elapsed(task) {
  const start = Date.parse(task?.started_at ?? '')
  if (!Number.isFinite(start)) return 0
  const end = task?.finished_at ? Date.parse(task.finished_at) : Date.now()
  return Math.max(0, Math.round(((Number.isFinite(end) ? end : Date.now()) - start) / 1000))
}

/** 把 FarmError 翻译成模型能照着改的说法。 */
function mapError(error) {
  if (error?.code === 'farm/unauthorized') {
    return new Error('构建农场令牌失效或缺失：请到控制台重新复制「Agent 接入」，或在插件配置里填 token。')
  }
  if (error?.code === 'farm/unreachable') {
    return new Error('连不上构建农场（192.168.1.19:8090）：确认 serve 在跑、本机在内网。')
  }
  if (error?.code === 'farm/http' && error?.status === 409) {
    return new Error('任务已经开始，不能取消。')
  }
  return error instanceof Error ? error : new Error(String(error))
}
