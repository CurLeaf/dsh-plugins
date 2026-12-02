# @qzsy/dsh-build-farm

构建农场接入 DeepSeek Harness，保持为一个独立插件：

- **Host**：`build_farm_*` 工具（提交 / 状态 / 日志 / 取消 / 列表）+ 两条同源路由，令牌只在 Host 进程。
- **Client**：一个「构建」页，通过任务看板的 `kanbanFloatTabs` 扩展点挂进它唯一的悬浮面板。

农场控制台默认 `http://192.168.1.19:8090`（`build-farm serve` 常驻）。插件不重做控制台，也不 iframe 嵌网页；它只消费农场的 HTTP API。

## 配置

```yaml
- id: build-farm
  name: '@qzsy/dsh-build-farm'
  config:
    apiBase: http://192.168.1.19:8090   # 可选
    token: bfagt_xxx                    # 可选，覆盖配置文件
    pollMs: 3000                        # Host 打农场的最小间隔
```

令牌优先级：`config.token` → `~/.config/build-farm/config.json` 的 `token`（agent pack 写入的 600 文件，`bf.py` 也用这份）。令牌只留在 Host 进程，浏览器拿不到，也不会出现在日志里。

## 工具

| 工具 | 用途 |
| --- | --- |
| `build_farm_submit` | 提交一条不带源码的命令，返回任务 id 和排队名次 |
| `build_farm_status` | 阶段、耗时、脚本自报进度、当前 BuildKit 步骤、日志增长、最近 5 行 |
| `build_farm_logs` | 按行号游标读日志，最多 500 行，返回 `next` |
| `build_farm_cancel` | 取消还在排队的任务（已开始的会被农场拒绝） |
| `build_farm_list` | 当前运行 + 排队任务 |

命令在构建机的空任务目录里执行，所以要在命令里自己 clone 代码。网页提交与 `build_farm_submit` 走同一条 `/api/tasks` 路径。

工具只回有界摘要；实时画面交给任务看板悬浮面板里的「构建」页，模型不需要每 30 秒口播一次进度。

## 入口：任务看板的「构建」页

入口只有一个——任务看板右下角的悬浮钮。展开后来源 tab 是 本地任务 / 云效任务 / **构建**。

- 插件不注册自己的悬浮按钮：它在 client 半注入 `kanbanFloatTabs` 服务，调用 `register({ id: 'build', order: 60, label, component })`。任务看板只负责入口和 tab 骨架，不知道构建农场的存在。
- 构建页每 2.5 秒轮询 Host 的 `/api/build-farm/state`；Host 最多每 `pollMs` 打一次农场，并发请求共用同一份 in-flight 快照。
- 日志走 `/api/build-farm/logs`，按 `since` 游标增量拉，只保留面板里最近的 400 行；任务结束后只补一次。
- 超过 5 分钟没有新日志时在行内提示（对应农场的 `log_idle_seconds`）。
- 插件没启用、路由未注册或农场不可达时，「构建」页里显示可读错误，不影响看板本身。

「构建」tab 只在悬浮面板出现；页面 / 侧栏的看板保持原来的两个 tab。入口合并的实现位于任务看板仓库的 `client.js`（`kanbanFloatTabs` 服务），不包含任何构建农场专用逻辑。

## 安全

- 浏览器只和 DSH 同源路由说话；农场令牌、内网地址都不下发。
- 路由走宿主的 `connection.fetch`，Host/Origin 校验和会话 Cookie 由宿主先做。
- 不写入会话自定义事件，不做 iframe，不直连 `192.168.1.19`。

## 已知限制

- 「构建」页依赖任务看板提供 `kanbanFloatTabs` 扩展点（`@qzsy/dsh-super-kanban` 0.1.1+ 的本仓库版本）；看板没装或版本过旧时，client 半会等待该服务，只有工具可用。
- 只展示、不提供网页端提交表单；提交由 agent 工具或农场控制台完成。
- 取消按钮只在工具里；构建页目前只读。
- 看板悬浮钮的角标仍然只数待办，不数构建任务。
- 农场 `progress` 接口不存在时自动降级为只看状态和日志。
