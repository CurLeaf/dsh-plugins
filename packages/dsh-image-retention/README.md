# @qzsy/dsh-image-retention

图片保留规划（Host 插件）：**每次模型请求之前**决定哪些历史图片不再重发。它解决的是「一轮轮读图 → 每轮请求都把全部历史图片重新 base64 一遍」的图片索引膨胀：

- 同一张图被重复读入（同 `attachmentId`）→ 只保留最新一次出现；
- 同名文件的不同版本（生成/读入不断叠加 v1、v2、v3…）→ 只保留最新版本，旧版本变成带文件路径的占位文字（模型仍可按路径重读）；
- 剩下还在预算内的图片从最旧开始卸载到内联预算以内，最新一条用户消息里的图片最后才动。

每次决策都写入基座同款的持久化 `image/offload` 事件，模型侧看到的是占位文字（带原路径），会话重放结果一致。

## 为什么需要

模型可见历史里的图片**不会去重、不会过期**：发生一次 `read_image` / 生成一张图，之后每次请求都会重新序列化。39 张图 ≈ 30 MiB base64，一个 HTTP 网关常见的 6 MiB `client_max_body_size` 就会直接 413，而 413 在 DSH 里映射成不可重试的 `INVALID_REQUEST`——不是 token 超限，不会自动恢复。

基座自带的 `@deepseek-ai/dsh-compaction-image-offload` 只在**已经报错之后**按「最旧优先」卸载一次，属于被动兜底；本插件把同样的 `image/offload` 机制变成**发请求之前的主动规划**，并加上去重与版本折叠。

## 装

```bash
dsh plugin --profile desktop add link:~/WorkSpace/dsh-plugins/packages/dsh-image-retention
```

装完退出并重启 DeepSeek Harness。安装后 bundle 层补丁会：禁用基座 `image-offload` 行 → 挂载本插件行（`image-retention`）。这是必须的：同一进程里 `image/offload` 投影类型只能注册一次，本包重新注册同款投影。

## 行为

| 情形 | 决策 | 模型看到 |
| --- | --- | --- |
| 同一个 `attachmentId` 出现多次（重复读图） | 仅保留最新一次 | 旧位置是 `图片已卸载（KB）` 占位 |
| 同名不同内容的图片（草稿版本链） | 只保留最新版本 | 旧版本是占位文字 + 源路径 |
| 剩余图片 base64 估算 > 动态预算 | 从旧到新卸载 | 同上 |
| 最新一条用户消息里的图片 | 预算淘汰时最后才动 | 优先保留 |

预算不是固定值，而是**按每次请求实时算**：

```
可用 = 6 MiB × 0.9                       # 网关 nginx client_max_body_size 硬墙，留 10% 余量
图片预算 = min(可用 - 历史文本字节数 - 256 KB 结构开销, 5 MiB × 0.95)
```

- `6 MiB` 是实测的网关请求体硬上限（`/v1/messages` 边界 6,291,456 B，越过直接 nginx 413，DSH 映射成不可重试的 `INVALID_REQUEST`）；
- `5 MiB` 是 `llm-deepseek` 路由的 `maxInlineRequestImageBytes`，profile 里同步设置；超过它 adapter 会先抛 `IMAGE_OFFLOAD_REQUIRED`；
- 历史文本字节数由 `estimateTextBytes()` 按 UTF-8 实测（消息文本、thinking、工具参数、工具结果文本），文本越长图片预算越小；
- 想更激进地保留图片：调大 `lib/planner.js` 的 `BODY_UTILIZATION`（如 0.94）或 `ADAPTER_IMAGE_BUDGET_BYTES`，同时把 profile 的 `maxInlineRequestImageBytes` 调到同值——两者必须同步，且都别贴到 6 MiB。
- `DEFAULT_TARGET_BYTES`（`5 MiB × 0.85`）只用于 adapter 报错后的兜底路径，那里拿不到准确文本量。

## 架构：单轨决策，三层触发

本插件不是"双轨"：**决策算法只有一份**（`lib/planner.js` 的 `planImageRetention`），所有触发点都调它，事件类型只有基座的 `image/offload`，投影只有这一个 owner（基座 `image-offload` 行被本包 patch `disabled` 禁用）。三层触发是纵深，不是并行逻辑：

| 层 | 时机 | 作用 |
| --- | --- | --- |
| pre-step（主路径） | 每次模型请求前 | 主动按文本感知预算规划并写入 `image/offload`，正常情况不会走到下面两层 |
| adapter 预算 | 序列化时，图片 base64 > `maxInlineRequestImageBytes`（5 MiB） | 只抛 `IMAGE_OFFLOAD_REQUIRED`，不改变任何数据；是"估计失准/配置漂移"的探测器 |
| request-error / summary-error | 上一层的 code 冒出来时 | 用同一个 planner 再规划一次并 `{kind:"retry"}`（摘要请求返回 `true`），收敛后请求重发 |

最外层是网关 nginx `client_max_body_size` 6 MiB 硬墙：413 在 DSH 里映射成**不可重试**的 `INVALID_REQUEST`，带不出 `IMAGE_OFFLOAD_REQUIRED`，所以它只能靠主路径提前避让。

保留 adapter 探测层是**有意的选择**：413 在网关侧不可恢复，探测器不改正常路径、只在估计失准时兜一次，这层耦合值得留着（单轨化会让插件失效直接变成终态 413）。

## 已知耦合与兜底（知情项）

- **预算常量双写**：`planner.js` 的 `ADAPTER_IMAGE_BUDGET_BYTES`（5 MiB）必须等于 profile `llm-deepseek.maxInlineRequestImageBytes`。漂移后果可恢复但有代价：插件值偏高 → adapter 先抛错、多一次兜底重裁；profile 值偏低 → 提前裁图。`imageOffloadCountQuantum: 1` 已设，兜底路径不会按 20 张粒度误删。
- **基座行禁用靠 `{id, name}` 匹配**（`cordis.patch.yml` 中 `id: image-offload` + `name: @deepseek-ai/dsh-compaction-image-offload`）。升级 DSH 后若基座改名，禁用会静默失效，基座重新注册投影：事件同构仍兼容，但会多一份 reactive handler。升级后需人工确认 `cordis_inspect` 里 `include:image-offload` 仍为 `inactive`。
- **投影与失败码是基座代码的拷贝**（上游不导出）。升级 DSH 后需复核 `image/offload` 事件的 `{targets:[{seq,imageIndexes}]}` 校验与 `IMAGE_OFFLOAD_REQUIRED` 常量名未变。
- **四处 catch-and-warn 吞异常**（投影重复注册、pre-step、request-error、summary-error）：刻意保证"剪枝失败绝不弄挂 turn"，代价是失败只在日志可见。pre-step 吞异常的后果是当次请求不裁剪、可能撞 413 墙（不会崩）。

## DSH 升级核查清单

1. `cordis_inspect` `Config.listConfigs`：`include:image-offload` 仍为 `inactive`、`include:image-retention` 仍被加载；
2. `node --test` 21 项全绿（投影校验、pre-step、兜底返回值）；
3. 跑一次真机看会话日志出现 `image/offload` 且请求成功；
4. 核对上面的预算双写常量与 6 MiB 墙仍未变。

## 测试

```bash
cd packages/dsh-image-retention && node --test test/*.test.mjs
```

- `planner.test.mjs`：去重、版本折叠、预算淘汰顺序、最新用户消息保护、`minimumOffload` 契约、文本感知预算（`imageBudgetTarget`/`estimateTextBytes`）。
- `plugin.test.mjs`：投影校验/回放、`agent/pre-step` 主动剪枝、request-error/summary-error 兜底返回 `{kind:"retry"}` / `true`。

## 边界

- 占位文字带原路径，模型需要旧版本时仍可 `read_image` 重读；不需要时永远不再重发。
- 版本折叠按「文件名」启发式判断：不同目录下同名的两张图也会被折叠，占位里保留各自路径可回溯。
- 不改 user/message 文本，不用 `surfaceOp:'replace'`，不新造事件类型——所以旧会话仍能正常打开与重放。
- 与 `image-gen` 等生成插件天然协同：每次生成的新 f 版本会替换旧版本占用，而不是叠加。
