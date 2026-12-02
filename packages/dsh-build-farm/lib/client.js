window.__ModuleLoader__.load({
  id: '@qzsy/dsh-build-farm',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const STATUS = {
      pending: '排队',
      preparing: '准备',
      syncing: '同步源码',
      running: '执行',
      collecting: '收集产物',
      success: '成功',
      failed: '失败',
      cancelled: '已取消',
    }
    const POLL_MS = 2500
    const LOG_POLL_MS = 1500
    const LOG_LINES = 120
    const LOG_MAX = 400

    const CSS = `
.bfp-root{--bfp-line:var(--dsw-alias-border-l2,rgba(0,0,0,.10));--bfp-line-soft:var(--dsw-alias-border-l1,rgba(0,0,0,.06));
  --bfp-ink:var(--dsw-alias-label-primary,#0f1115);--bfp-muted:color-mix(in srgb,var(--bfp-ink) 62%,transparent);
  --bfp-surface:color-mix(in srgb,var(--dsw-alias-bg-module-platform,#f5f6f7) 52%,var(--dsw-alias-bg-base,#fff));
  --bfp-hover:var(--dsw-alias-interactive-bg-hover,rgba(38,49,72,.06));
  --bfp-accent:var(--dsw-alias-state-business-primary,#4176e6);--bfp-green:var(--dsw-alias-state-success-primary,#22c55e);
  --bfp-amber:var(--dsw-alias-state-warn-primary,#f59e0b);--bfp-red:var(--dsw-alias-state-error-primary,#ec1313);
  flex:1;min-height:0;display:flex;flex-direction:column;gap:8px;overflow:auto;padding:0 2px 2px;color:var(--bfp-ink);
  font:13px/1.45 var(--dsh-font-family-text-default,-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif)}
body[data-ds-dark-theme] .bfp-root{--bfp-muted:color-mix(in srgb,var(--bfp-ink) 72%,transparent);
  --bfp-surface:color-mix(in srgb,var(--dsw-alias-bg-module-platform,#161419) 60%,var(--dsw-alias-bg-layer-1,#1d1b20))}
.bfp-head{flex:none;display:flex;align-items:center;gap:8px;font-size:11.5px;color:var(--bfp-muted)}
.bfp-worker{margin-inline-start:auto;font-variant-numeric:tabular-nums}
.bfp-error{flex:none;margin:0;padding:6px 10px;border-radius:8px;background:var(--bfp-surface);color:var(--bfp-red);font-size:12px}
.bfp-empty{flex:none;margin:18px 0;text-align:center;color:var(--bfp-muted);font-size:12.5px}
.bfp-section{flex:none;display:flex;flex-direction:column;gap:4px}
.bfp-section-title{margin:6px 4px 2px;display:flex;align-items:center;gap:6px;font-size:11px;font-weight:600;letter-spacing:.02em;color:var(--bfp-muted)}
.bfp-count{min-width:16px;padding:0 5px;border-radius:999px;background:var(--bfp-surface);text-align:center;font-size:10.5px;line-height:16px}
.bfp-item{display:flex;flex-direction:column;gap:4px}
.bfp-row{display:flex;flex-direction:column;gap:5px;width:100%;padding:8px 9px;border:1px solid transparent;border-radius:10px;background:transparent;text-align:start;cursor:pointer;color:inherit;font:inherit}
.bfp-row:hover{background:var(--bfp-hover)}
.bfp-row[aria-expanded=true]{background:var(--bfp-surface);border-color:var(--bfp-line-soft)}
.bfp-row:focus-visible{outline:2px solid color-mix(in srgb,var(--bfp-accent) 60%,transparent);outline-offset:-2px}
.bfp-top{display:flex;align-items:center;gap:7px;min-width:0}
.bfp-dot{flex:none;width:7px;height:7px;border-radius:50%;background:var(--bfp-muted)}
.bfp-dot[data-status=running],.bfp-dot[data-status=preparing],.bfp-dot[data-status=syncing],.bfp-dot[data-status=collecting]{background:var(--bfp-accent)}
.bfp-dot[data-status=success]{background:var(--bfp-green)}
.bfp-dot[data-status=failed]{background:var(--bfp-red)}
.bfp-dot[data-status=pending]{background:var(--bfp-amber)}
.bfp-name{flex:1;min-width:0;font-size:12.5px;font-weight:550;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.bfp-state{flex:none;font-size:11px;color:var(--bfp-muted)}
.bfp-time{flex:none;font-size:11px;color:var(--bfp-muted);font-variant-numeric:tabular-nums}
.bfp-bar{position:relative;height:4px;border-radius:99px;background:color-mix(in srgb,var(--bfp-ink) 10%,transparent);overflow:hidden}
.bfp-bar>i{position:absolute;inset:0 auto 0 0;border-radius:99px;background:var(--bfp-accent);transition:width .4s ease}
.bfp-bar.is-final>i{background:var(--bfp-green)}
.bfp-bar.is-pending>i{background:var(--bfp-amber)}
.bfp-bar.is-indeterminate>i{width:38%;animation:bfp-slide 1.3s ease-in-out infinite}
@keyframes bfp-slide{from{left:-38%}to{left:100%}}
.bfp-sub{display:flex;align-items:center;gap:6px;min-width:0;font-size:11.5px;color:var(--bfp-muted)}
.bfp-step{flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.bfp-warn{flex:none;color:var(--bfp-amber)}
.bfp-log{margin:0 2px 2px;padding:8px 10px;max-height:180px;overflow:auto;border:1px solid var(--bfp-line-soft);border-radius:10px;background:var(--bfp-surface);
  font:11.5px/1.5 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;white-space:pre-wrap;word-break:break-all;color:var(--bfp-ink)}
.bfp-log.is-empty{margin:0 2px 2px;border:0;background:transparent;color:var(--bfp-muted);font-family:inherit;font-size:11.5px}
@media (prefers-reduced-motion:reduce){.bfp-bar.is-indeterminate>i{animation:none}}
`

    function fmtSeconds(seconds) {
      const total = Math.max(0, Math.round(Number(seconds) || 0))
      if (total < 60) return `${total} 秒`
      if (total < 3600) return `${Math.floor(total / 60)} 分 ${total % 60} 秒`
      return `${Math.floor(total / 3600)} 小时 ${Math.floor((total % 3600) / 60)} 分`
    }

    function stateText(item) {
      if (item.status === 'pending') return item.rank ? `排第 ${item.rank} 位` : '排队'
      return STATUS[item.status] || item.status
    }

    /** 一条任务展开后的实时日志：按 since 游标只取新增行。 */
    function BuildLog({ id, final }) {
      const [lines, setLines] = React.useState([])
      const [failed, setFailed] = React.useState(false)
      const ref = React.useRef(null)
      const stick = React.useRef(true)

      React.useEffect(() => {
        let alive = true
        let timer = null
        let since = 0
        let acc = []
        setLines([])
        setFailed(false)
        const tick = async () => {
          try {
            const res = await fetch(`api/build-farm/logs?id=${encodeURIComponent(id)}&since=${since}&limit=${LOG_LINES}`, { cache: 'no-store' })
            const data = res.ok ? await res.json().catch(() => null) : null
            if (!alive) return
            if (!data || data.error) setFailed(true)
            else if (Array.isArray(data.lines)) {
              if (data.lines.length > 0) {
                acc = acc.concat(data.lines).slice(-LOG_MAX)
                setLines(acc)
                setFailed(false)
              }
              if (typeof data.next === 'number') since = data.next
            }
          } catch {
            if (alive) setFailed(true)
          }
          if (alive && !final) timer = window.setTimeout(tick, LOG_POLL_MS)
        }
        tick()
        return () => { alive = false; window.clearTimeout(timer) }
      }, [id, final])

      React.useEffect(() => {
        const el = ref.current
        if (el !== null && stick.current) el.scrollTop = el.scrollHeight
      }, [lines])

      if (lines.length === 0) {
        return h('div', { className: 'bfp-log is-empty' }, failed ? '日志读取失败' : '还没有日志输出')
      }
      return h('pre', {
        className: 'bfp-log',
        ref,
        onScroll: (event) => {
          const el = event.currentTarget
          stick.current = el.scrollTop + el.clientHeight >= el.scrollHeight - 24
        },
      }, lines.join('\n'))
    }

    /** 挂在任务看板悬浮面板里的「构建」页：只读，走宿主同源路由。 */
    function BuildPanel() {
      const [snapshot, setSnapshot] = React.useState(null)
      const [error, setError] = React.useState(null)
      const [openId, setOpenId] = React.useState('')

      React.useEffect(() => {
        let alive = true
        let timer = null
        const tick = async () => {
          try {
            const res = await fetch('api/build-farm/state', { cache: 'no-store' })
            const data = res.ok ? await res.json().catch(() => null) : null
            if (!alive) return
            if (!data) setError('构建农场插件未接入')
            else if (data.error) setError(data.error.message || '构建农场暂时不可用')
            else {
              setError(null)
              setSnapshot(data)
            }
          } catch {
            if (alive) setError('连不上 DSH 宿主')
          }
          if (alive) timer = window.setTimeout(tick, document.visibilityState === 'hidden' ? 12000 : POLL_MS)
        }
        tick()
        return () => { alive = false; window.clearTimeout(timer) }
      }, [])

      const active = Array.isArray(snapshot?.active) ? snapshot.active : []
      const pending = Array.isArray(snapshot?.pending) ? snapshot.pending : []
      const recent = Array.isArray(snapshot?.recent) ? snapshot.recent : []
      const summary = snapshot?.maxParallel
        ? `${active.length}/${snapshot.maxParallel} 运行，${pending.length} 排队`
        : `${active.length + pending.length} 个任务`

      const row = (item) => {
        const final = item.status === 'success' || item.status === 'failed' || item.status === 'cancelled'
        const running = item.status === 'preparing' || item.status === 'syncing' || item.status === 'running' || item.status === 'collecting'
        const percent = typeof item.percent === 'number' && Number.isFinite(item.percent)
          ? Math.max(0, Math.min(100, item.percent))
          : null
        const idle = typeof item.log_idle_seconds === 'number' ? item.log_idle_seconds : 0
        const step = item.current_step || item.label || (typeof item.log_lines === 'number' ? `日志 ${item.log_lines} 行` : '')
        const sub = item.status === 'pending'
          ? '等待构建机空出'
          : [item.phase ? STATUS[item.phase] || item.phase : '', step].filter(Boolean).join(' · ')
        const open = openId === item.id
        const bar = percent === null && !running
          ? null
          : h('div', {
            className: `bfp-bar${final ? ' is-final' : ''}${item.status === 'pending' ? ' is-pending' : ''}${percent === null ? ' is-indeterminate' : ''}`,
          }, percent === null ? h('i') : h('i', { style: { width: `${percent}%` } }))
        return h('div', { key: item.id, className: 'bfp-item' },
          h('button', {
            type: 'button',
            className: 'bfp-row',
            'aria-expanded': open,
            onClick: () => setOpenId(open ? '' : item.id),
          },
          h('span', { className: 'bfp-top' },
            h('span', { className: 'bfp-dot', 'data-status': item.status }),
            h('span', { className: 'bfp-name', title: item.name }, item.name),
            h('span', { className: 'bfp-state' }, stateText(item)),
            h('span', { className: 'bfp-time' }, fmtSeconds(item.elapsed_seconds))),
          bar,
          h('span', { className: 'bfp-sub' },
            h('span', { className: 'bfp-step', title: sub },
              final && item.exit_code !== null && item.exit_code !== undefined ? `退出码 ${item.exit_code}` : sub),
            idle > 300 && !final ? h('span', { className: 'bfp-warn' }, `${Math.round(idle / 60)} 分钟无输出`) : null)),
          open ? h(BuildLog, { id: item.id, final }) : null)
      }

      const section = (label, items) => items.length === 0 ? null : h('section', { className: 'bfp-section' },
        h('div', { className: 'bfp-section-title' }, label, h('span', { className: 'bfp-count' }, items.length)),
        items.map(row))

      return h('div', { className: 'bfp-root' },
        h('div', { className: 'bfp-head' },
          h('span', null, summary),
          snapshot?.worker ? h('span', { className: 'bfp-worker' }, snapshot.worker) : null),
        error ? h('p', { className: 'bfp-error', role: 'alert' }, error) : null,
        !error && active.length === 0 && pending.length === 0 && recent.length === 0
          ? h('p', { className: 'bfp-empty' }, '构建机空闲')
          : null,
        section('运行中', active),
        section('排队中', pending),
        section('最近完成', recent))
    }

    function apply(ctx) {
      ctx.effect(() => {
        const tag = document.createElement('style')
        tag.id = 'dsh-build-farm-styles'
        tag.textContent = CSS
        document.head.appendChild(tag)
        return () => tag.remove()
      }, 'build-farm: styles')

      // 入口合并：不注册自己的悬浮按钮，把「构建」页挂到任务看板唯一的悬浮面板里。
      ctx.effect(() => ctx.kanbanFloatTabs.register({
        id: 'build',
        order: 60,
        label: () => '构建',
        component: BuildPanel,
      }), 'build-farm: kanban float tab')
    }

    return { inject: ['kanbanFloatTabs'], apply }
  },
})
