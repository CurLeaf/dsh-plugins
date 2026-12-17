# 多 worktree Git 面板 · 用户旅程全套方案

> 适用对象：`@qzsy/dsh-git-panel` 的多 worktree 体验设计提案  
> 产出日期：2026-12-16  
> 视觉资产：7 张生图（Magpie / `qzsy/gemini-nano-banana-3-c`）+ 6 个界面状态设计稿（嵌在 deck 里，HTML/CSS 矢量排版）+ 1 份 13 页可打印 deck  
> 阅读顺序：本文件 → `slides/user-journey.html`（或 `slides/user-journey.pdf`）

> **2026-12-17 更新**：产品选择改为“点选 worktree 行即绑定会话并进入”（方式 1），不再保留“仅切换面板视图 / 回到会话横幅”的只读分离。本文档中关于只读查看、横幅与“回到会话”的交互描述是早期方案；`workingDirectory` 投影、Host 校验与按 cwd 隔离状态的部分仍然适用。当前行为以包根目录的 `README.md` 为准。

## 0. 一页结论

用户并不需要一块“同时显示所有 worktree 改动”的巨型面板。他们需要三件确定的事：

1. **面板在看哪里**——它必须等于 Session 当前的 `workingDirectory`，不是 Session 创建时的旧目录。
2. **切到别处看到了什么**——面板可以去看别的 worktree，但**不能顺手把 Session 也搬过去**；要能一键回到会话所在 worktree。
3. **失败之后往哪走**——分支被别的 worktree 占用、worktree 目录被删，都不要只丢一行 `fatal` 或静默回退到另一个仓库，要给出下一步。

这套方案把“多 worktree”拆成六个可讲述、可验收的阶段：

| # | 阶段 | 一句话 | 核心机制 |
|---|---|---|---|
| 01 | 跟随 | 会话进 worktree，面板跟着进 | `useProjection('workingDirectory')` |
| 02 | 识别 | 一眼知道当前是哪个 worktree | `git worktree list --porcelain -z` + 顶部 worktree 胶囊 |
| 03 | 切换 | 看别的工作树，不搬 Session | 面板内 `selectedWorktree`，与 Session 目录解耦 |
| 04 | 解阻 | 分支被占用时给出路，而不是 fatal | `%(worktreepath)` + `branch-in-use` 结构化错误 |
| 05 | 隔离 | 每个 worktree 的改动、草稿、diff 各归各 | 所有请求带 `cwd`；状态按 `cwd` 清空/重挂载；diff 标签带 `cwd` |
| 06 | 回稳 | worktree 没了也不骗我 | `repo:false` 区分 missing 与“会话不在仓库”；回会话入口 |

**本期不做**：面板内创建/删除/prune worktree、自动把 Session 移进另一个 worktree、所有 worktree 改动并列展示、stash 列表（stash 是仓库级共享的）。这些放到 P2，并优先与 DSH 自己的 worktree 服务集成。

## 1. 用户与场景

### 1.1 Persona

**林澈**，29 岁，独立开发者 / 全栈工程师，维护一个中型 monorepo。她在 DeepSeek Harness 里同时推进三条工作线：

- `main`：一个需要当天合并的热修；
- `feat/search`：Agent 正在实现的新搜索流程，已在独立 worktree 里改了一半；
- 一个实验分支：隔几天回来看一次。

她让 Agent 在 worktree 里工作，是为了“别把主检出的未完成改动弄脏”。她愿意用 Git 面板做暂存、提交和看 diff，但**不愿意为了看另一条工作线再开一个终端或窗口**。

### 1.2 场景时间线

| 时间 | 发生了什么 | Session 的目录 | 她看到的面板 |
|---|---|---|---|
| 09:20 | 新会话在 `main` 开始 | `<repo>` | 主工作树 |
| 09:47 | Agent 创建并进入 `feat/search` 的 worktree | `<repo>/.agents/worktrees/dsh-7a3e` | **现在仍显示 `main`（问题）** |
| 10:05 | 她想看一眼 `main` 的热修改动 | 同上 | 只能另开窗口，或在分支菜单撞上 `already used by worktree` |
| 10:12 | 她切回 `main` 后提交、再回到 `feat/search` | 同上 | 不确定提交框里的草稿会不会串到另一边 |
| 11:30 | 归档后 worktree 被回收 | `<repo>` | 面板可能静默显示成别的仓库 |

### 1.3 她真正要的三件事

- **归属清楚**：我现在操作的是哪个 worktree、哪条分支、哪个目录。
- **切换不误伤**：我可以查看另一个 worktree，但 Session 的上下文不被偷偷改掉；不会把 A 的草稿提交到 B。
- **失败有出路**：分支被占用、目录消失、会话被移走，都有一眼能懂的下一步。

## 2. 用户旅程地图

> 完整视觉版见 `slides/user-journey.html` / `.pdf`；各阶段的情绪曲线为：松一口气 → 确认 → 谨慎 → 豁然 → 专注 → 安心。

| 阶段 | 用户心声 | 触发与动作 | 面板回应 | 工程落点 | 成功信号 |
|---|---|---|---|---|---|
| 01 跟随 | “Agent 已经在 feat/search 里了，面板还停在 main？” | Agent 进入 worktree；用户切回面板 | 顶部出现 `feat/search` + 目录名；CHANGES 变成该 worktree；分支图 HEAD 行随分支切换 | 面板 cwd = `workingDirectory` 投影，缺失时回退 session 摘要 `cwd` | 进入 worktree 后首次渲染即指向新 worktree；无旧数据闪现 |
| 02 识别 | “这个仓库现在有几个工作树？这块面板看的是哪一个？” | 仓库存在多个 worktree；扫过顶部 / 点开选择器 | 顶部出现紧凑 worktree 选择器（>1 才出现）；展开列出分支、目录名、主工作树/当前会话/锁定/可清理；完整路径在悬停里 | `git worktree list --porcelain -z`；用 canonical root（不是 cwd 字符串）判断 current；`commonDir` 判断同一仓库 | 识别当前 worktree 少于 2 秒；单 worktree 时不增加顶部高度 |
| 03 切换 | “我想看 main 上那个热修，但别把 Session 挪过去。” | 从选择器选中 `main` | 提交框、CHANGES、分支图跟着切到 `main`；出现“正在查看 main · 会话仍在 feat/search”横幅与“回到会话”按钮 | 面板内维护 `selectedWorktree`；不改 Session 的 working directory；草稿、选中提交、确认框、pending 随 cwd 重挂载/清空 | 切换不产生 `workspace-root/change` 事件；A 的草稿不落到 B；一键回会话 |
| 04 解阻 | “为什么这个分支切不了？别只丢给我一行 fatal。” | 在 `main` 的分支菜单里点某个已在其他 worktree 检出的分支 | 行内标注“已检出于 <目录>”，点击把面板切到那个 worktree，而不是发 checkout；竞态时 Host 返回 `branch-in-use` + worktree 路径 | `branches` 的 `for-each-ref` 增加 `%(worktreepath)`；`checkout` 识别新旧两种 Git 报错并结构化 | 分支占用导致的原始 Git 报错展示次数为 0；从菜单到目标 worktree 一次点击 |
| 05 隔离 | “每个 worktree 的改动、暂存、提交和 diff 都别串。” | 在选中的 worktree 里暂存、提交、打开 diff | 写操作只落到选中 worktree；提交后分支胶囊、↑↓、CHANGES 同帧刷新；diff 标签标题区分来源（同一路径在两个 worktree 都能辨认）；文件打开走绝对路径 | Host 每次重新 `locateRepository`；路径 containment 以当前 worktree root 为准；status 缓存按 cwd；diff 标签参数带 `cwd` | 跨 worktree 串台事故 0；写操作返回的 `status.cwd` 与请求 cwd 一致；diff 来源可辨 |
| 06 回稳 | “worktree 被清掉了 / 目录没了，面板别静默跳去别的仓库。” | worktree 被删除、归档清理、目录丢失；或 Session 离开 worktree | 明确的“此 worktree 不存在”状态；提供“回到会话 worktree”/“重试”；不会悄悄显示插件自己的检出或旧数据；Session 切回主检出时面板自动跟随 | 区分“会话停在非仓库目录”的 fallback 与“选中的 worktree 不存在”；`repo:false` 时清空状态、停止轮询 | 选中 worktree 消失时误落其他仓库 0 次；回到安全落点 ≤ 2 次点击 |

## 3. 六个阶段展开

### 01 跟随：面板在看哪里，由 Session 说了算

**场景**：Agent 通过 worktree 工具或 Forge 的“新建 worktree”进入一个新检出。Session 的 `workingDirectory` 已经变了，Git 面板里的地址栏却没动。

**设计**：面板只认 **Session 当前工作目录**。当前 DSH 里会话 header 的 `cwd` 是“最初项目”，不会随 worktree 移动；真正的当前目录是 `workingDirectory` 投影。面板应以它为准，缺失时才回退到 summary 的 `cwd`。

**为什么不是“让用户手动选一次”**：手动选择是工作，不是体验。Agent 进入哪个 worktree，面板就应该在哪个 worktree。

**工程落点**：

```js
const projected = props.useProjection('workingDirectory')
const sessionCwd = projected ?? sessions.byId[sessionId]?.cwd
```

开启跟随之后，切换 worktree 时要把面板内与仓库绑定的状态一起重置：提交草稿、选中提交/详情、丢弃确认、进行中的写操作、notice/error。最省心的方法是按 effective cwd 给主体内容做 React key，外层只保留折叠、图表高度等纯 UI 偏好。

**成功信号**：进入 worktree 后第一次渲染就指向新 worktree；没有任何一帧旧 worktree 的 CHANGES。

### 02 识别：多 worktree 时，先给一个“我在哪”

**场景**：仓库现在有两个及以上 worktree。用户需要知道面板在看哪一个，以及还有哪些。

**设计**：

- 仅在 worktree 数量 > 1 时出现一条紧凑的顶部 worktree 胶囊；单 worktree 不占额外空间。
- 胶囊显示当前分支（detached 时短 hash）和目录名；多枚徽标只承担判断：**当前会话 / 主工作树 / 已锁定 / 可清理**。
- 点开选择器列出同仓库所有 worktree；每行给分支、目录名、完整路径的悬停提示。脏改计数按需取，不跟着 4 秒轮询把每个 worktree 的 `git status` 跑一遍。
- 同名目录用完整路径区分，不拿 basename 当唯一键。
- 主工作树如果是 bare（没有工作区），展示但不能被选为改动视图；属于不可用的登记项。

**工程落点**：

- 新增只读 action `worktrees`：`git worktree list --porcelain -z`，按 NUL 分帧，支持带空格/换行的路径。
- 解析结果给每个 worktree：`path` / `branch` / `head` / `detached` / `bare` / `primary` / `current` / `locked` / `prunable`。
- 用 `git rev-parse --git-common-dir`（并 resolve 相对路径）判断是不是同一个仓库；`current` 比较的是 worktree 的 canonical root，不是用户传入的 cwd。
- 不把 worktree 列表塞进 4 秒一次的状态轮询；面板挂载、手动刷新、打开选择器时读取。

**成功信号**：用户不需要回忆或切换窗口就能回答“我现在在哪儿”；只有一个 worktree 时界面不长出新东西。

### 03 切换：看别处，不搬家

**场景**：Session 在 `feat/search`，但用户要看/提交 `main` 的热修。

**设计**：

- 面板内选择 `main` 只改变**面板的视图作用域**；Session 的 working directory 保持 `feat/search`，没有 `workspace-root/change` 事件，也不会给模型排通知。
- 切换后顶部显示轻横幅：“正在查看 `main` · 会话仍在 `feat/search`”，旁边一个“回到会话”按钮。
- 切换前的一切仓库状态按 cwd 丢弃或隔离：提交框草稿、选中的 commit、详情、确认丢弃浮层、pending、错误/提示。否则用户在 A 里打的字会出现在 B 的提交按钮下，这是这套设计里最危险的 bug。
- 切换本身不弹二次确认；横幅与“回到会话”已经给足方向。

**工程落点**：`effectiveCwd = selectedWorktree ?? sessionCwd`；所有 `run` / `call` / `useGraphFeed` 使用它；`run` 回来写 status 前校验 `result.status.cwd === effectiveCwd`。切换后旧请求结果不能用新 cwd 的界面接收。

**成功信号**：切换无 session 副作用；A 的草稿、选中项、确认框不会跨到 B；一次点击可返回会话 worktree。

### 04 解阻：分支被占用，给一条路

**场景**：`main` 的工作区里，分支菜单列出 `feat/search`。用户一点，Git 说：

```
fatal: 'feat/search' is already used by worktree at '.../dsh-7a3e'
```

**设计**：

- 分支菜单直接标注占用它的 worktree；这类行不再尝试 checkout，而是“切换到该 worktree”。点击后面板切过去，菜单关闭。
- 不是“禁止 + 灰掉”就完事：灰掉只能阻止操作，不能帮用户完成他本来想做的事（看那个分支的改动）。
- 即使 UI 的占用信息过期（占用信息是菜单打开时读的），Host 也把 checkout 的报错识别成结构化的 `branch-in-use`，带 `branch` 与 `worktree`，供 UI 兜底展示与跳转。
- 分支图提交详情里的“切换到这个分支”复用同一条处理。

**工程落点**：`branches` 的本地分支 `for-each-ref` 加 `%(worktreepath)`；`checkout` 识别 `is already used by worktree at` 与旧版的 `is already checked out at`，返回 `new PanelError('branch-in-use', message, { branch, worktree })`。

**成功信号**：用户不再看到原始 fatal；从“切不了”到“看到那个 worktree”只差一次点击。

### 05 隔离：各归各的改动、提交与预览

**场景**：用户最终在一个 worktree 里暂存、提交、看 diff；另一个 worktree 可能同时有 agent 在改文件。

**设计**：

- 所有写操作（stage / unstage / discard / resolve / commit / undoCommit / network / checkout / stash）都带当前面板 cwd；Host 每次重新解析，拒绝把路径操作带出该 worktree root。
- status、changes、graph、branches、diff、commitDetail 都读同一个 cwd；状态缓存按 cwd 隔离。
- diff 标签页的参数里保留 cwd（现有代码已经传了，旅程里要保留这个性质），所以一个 diff 标签永远绑定它打开时的工作树；切换面板不会改写已打开的 diff 标签。
- 同一路径在两个 worktree 都改了：diff 标签标题可以追加简短 worktree 标识（如分支名），否则两个 “search.tsx · 改动” 无法分辨。
- “打开文件”走 `fileAddress(sessionId, root, path)` 的绝对路径；DSH 的文件资源读取允许读取会话工作区外的绝对路径，所以查看另一个 worktree 的文件不要求把 Session 搬过去。这一点实现时要实际回归验证文档预览与图片预览。
- 提交后分支胶囊、↑↓ 与 CHANGES 用同一次响应刷新（沿用现有 `settleStatus` 的语义），不额外等一轮。

**成功信号**：写操作响应里的 `status.cwd` 与请求 cwd 一致；切换后请求带的是新 cwd；没有跨 worktree 串台事故；同一路径的两个 diff 可辨。

### 06 回稳：worktree 消失后的确定性

**场景**：

1. worktree 目录被外部删除、被归档清理，或磁盘上消失；
2. Session 离开 worktree 回到主检出；
3. Session 本来就不在仓库里（停在 `~/WorkSpace` 这类聚合目录）。

**设计**：

- 三种情况分开处理：
  - **会话目录变了**（用户 / Agent 切回主检出）：面板跟随到主检出，选择器状态自然回到“会话 worktree”。
  - **会话在非仓库目录**：保留现有“回退到插件自己的检出”兜底，但要明确标记，不要和真实 worktree 混在一起。
  - **当前选择的 worktree 不存在**：显示明确的 missing 状态，路径、原因、可选动作（回到会话 / 重试）。不静默跳回插件检出，也不保留旧数据。
- 选择器移除不可用条目，或标记“可清理”（prunable）；不把 prunable 的 worktree 当作可操作对象。
- 如果 DSH 的 worktree 服务在场，恢复 worktree 属于它已有的能力（“恢复工作树”）；Git 面板不重复实现恢复，只在文案里说明下一步。删除/清理 worktree 属于 P2，本期不做。

**成功信号**：选中 worktree 被删除时，面板不会显示另一个仓库的数据；用户 ≤ 2 次点击回到会话 worktree。

## 4. 界面状态设计稿

`slides/user-journey.html` 每个阶段页都带一个“面板状态”小稿（**示意，非实际截图**），按阶段覆盖：

1. 跟随：顶部 worktree 胶囊 + 当前分支 + 当前会话徽标；
2. 识别：worktree 选择器展开，两个同仓库 worktree，一个带“当前会话”；
3. 切换：非会话 worktree 横幅 + “回到会话”；
4. 解阻：分支菜单中占用分支的“已检出于 <目录> / 切换”行；
5. 隔离：两个同名文件的 diff 标签，标题带分支区分；
6. 回稳：missing worktree 状态与两个动作。

界面语言沿用现有面板的宿主 token、浅色卡片和 Cursor 式分组；新增的 worktree 胶囊与横幅不引入新的视觉体系——延续 `--dsw-*` 字体、圆角、分隔线，仅补一个“工作树”图标与徽标语义。

## 5. 设计原则

1. **一个真相**：当前 worktree 只认 Session 的 `workingDirectory` 投影与 Git 解析出的真实 root，不读 Session header 的旧 `cwd`。
2. **切换只改面板，不改会话**：看别处不等于搬家；返回会话一键可达。
3. **先把归属说清楚**：分支、目录、当前会话、diff 来源，同名也能分辨。
4. **失败必须有下一步**：`branch-in-use` 与 missing worktree 都是可操作状态，不是 raw fatal 或空白。
5. **隔离要做在状态层**：草稿、选中项、确认框、pending 都绑定 cwd；切换即清空旧作用域。
6. **克制**：不在本期造 worktree、不做所有 worktree 并列、不替用户挪 Session。

## 6. 范围边界

**本期（P0 / P1）**

- 面板跟随 `workingDirectory` 投影；cwd 变化时状态正确重置。
- `worktrees` 只读 action 与 worktree 选择器（>1 才出现）。
- 面板内切换 worktree（读写都可，作用于选中 worktree；明确标注非会话 worktree）。
- 分支占用标注与跳转；`branch-in-use` 结构化错误。
- diff 标签保留来源 cwd；同名文件 diff 标题可辨。
- 缺失/删除 worktree 状态；不静默回退；回到会话。
- 保留现有安全边界：Host 每次重解析 cwd，路径 containment、参数数组 spawn、凭据环境不变。

**后续（P2）**

- 面板内创建 / 删除 / prune worktree：需要重新校验登记、拒绝强删、设计确认流程；如果接 DSH 的 worktree 服务，要走它的会话记录、路径池和归档清理，而不是平行造一套。
- ~~“让会话进入此 worktree”显式动作~~ → 已改为“方式 1”：点选工作树行并确认后，Host `bindWorktree` 调用 `workingDirectory.set` 并把目录写进 Session 日志；不再保留只读查看与“回到会话”横幅。会话自己通过原生 worktree 工具创建/进入 worktree 时仍会自动切换并由面板跟随。
- 多 worktree 改动聚合视图；stash 视图（仓库共享）。

## 7. 推进顺序

| 阶段 | 内容 | 验收 |
|---|---|---|
| P0 正确性 | 读 `workingDirectory`；cwd 变化清状态；Host `commonDir`；`worktree list` 解析；`branches` 加 worktree 占用 | 会话进入 worktree 后面板首次渲染即正确；无旧数据闪现 |
| P1 体验 | worktree 选择器；非会话横幅；分支占用跳转；diff 标签来源；missing 状态 | 两 worktree 来回切不串台；无法 checkout 时有路可走 |
| P2 进阶 | 创建/删除/prune；会话进入 worktree；聚合视图 | 与 DSH worktree 服务对齐，不与 Session 记录冲突 |

## 8. 度量与验收

- **归属正确率**：面板 effective cwd 与 Session `workingDirectory` 一致的首次渲染次数 / 总次数 = 100%。
- **切台错误**：写操作响应的 `status.cwd` 与请求 cwd 不一致次数 = 0；切换后不出现 A 的草稿在 B 的提交框里。
- **死路消除**：branch-in-use 导致的原始 Git 报错面向用户展示次数 = 0；占用分支到目标 worktree 一步可达。
- **选择器克制**：worktree 数量 ≤ 1 时选择器不出现；worktree 列表不进入 4 秒 polling。
- **性能**：不新增每次轮询的 `git worktree list`；worktree 列表按需/刷新时读；选择器脏改计数按需加载。
- **测试**：Host 用真实临时仓库 + `git worktree add` 验证 linked worktree 中 status/stage/commit 隔离、worktree list 解析、分支占用、缓存 key；Client 验证 cwd 变化后状态重置、请求带新 cwd、diff 参数保留、分支菜单不再发 checkout。
- **安全**：worktree 选择只能由 Host 返回的登记项驱动；Host 对请求重新解析、拒绝逃逸路径、删除动作不得默认带 `--force`（P2 才涉及）。

## 9. 生图方案：让模型做它擅长的部分

**合理分工**：

- **生图模型**负责氛围与叙事隐喻：奶油纸面、暖橙分支线、并行工作台、角色视角。这些图不讲具体按钮和文案，可被中英文材料复用。
- **HTML/CSS 矢量排版**负责所有精确内容：阶段标题、用户心声、界面状态、分支名、按钮文案、指标。生图模型直出密集中文 UI 文字会错字、糊字，不能作为交付级界面稿；界面状态用矢量排版才能保证点得准、改得动。
- 因此本套资产里：7 张图无文字；6 个界面状态是设计稿（标注“示意，非截图”）；二者叠加成可打印的用户旅程。

**模型与参数**（Magpie MCP `generate_image`，见 `scripts/generate.mjs`）：

- 模型：`qzsy/gemini-nano-banana-3-c`
- 画幅：`16:9`；分辨率：`2K`；每张 `n=1`
- 锚点：`00-cover.jpg` 先出；其余 6 张以锚点作为 `reference_images`，参考角色、场景、配色与笔触，不复制构图
- 每张返回约 20–50 秒；总生成 7 张（锚点 + 6 阶段）
- 提示词全文在 `prompts/`；每张图旁的 `.json` 记录模型、尺寸、分辨率、参考图、耗时与时间

**一致性规则**（详见 `prompts/STYLE.md`）：

- 同一角色：短深发、奶油色针织衫、锈橙围巾、深色长裤；背影/侧背影为主，五官简化，避免身份漂移。
- 同一场景：暖奶油色工作室 + 并排木桌 + 笔记本/马克杯/绿植；一条暖橙色 Git 分支线沿墙分叉；一个奶油色浮动“Git 面板”卡片，只含抽象文件行、红绿小块和分支线。
- 同一画幅与纸感：gouache 质感、细墨线、纸张颗粒、左上窗光、长而柔的阴影。
- 硬约束：无文字、无字母、无数字、无 Logo、无水印、无界面文案。
- 逐张读回检查：主体是否到位、角色/主色是否一致、画幅是否正确、是否混入文字；不合格重出。

**为什么需要“锚点 + 参考图”**：系列一致性不能靠每张独立写提示词——并行纯文生图会逐张漂移。先定一张锚点，确认后再派生，是本机 `wb-miora-image-generation` 工作流里要求的做法；这次也按它执行。

## 10. 交付物

| 文件 | 用途 |
|---|---|
| `slides/user-journey.html` | 可交互浏览的 13 页用户旅程 deck（可改文案后重导 PDF） |
| `slides/user-journey.pdf` | 可直接分享 / 打印的版本（16:9，13 页） |
| `slides/preview/slide-01.png` … `slide-13.png` | 由 PDF 导出的 13 张页面 PNG，便于快速预览与贴图 |
| `assets/00-cover.jpg` … `assets/06-return.jpg` | 7 张 16:9 生图原图，无文字 |
| `prompts/*.md` | 每张图的完整提示词与风格锚点 |
| `scripts/generate.mjs` | 本机 Magpie MCP 生图脚本（不随插件运行，仅供复现） |
| `README.md` | 本文件 |

> 本方案描述的是待实现的目标体验；界面状态页为设计稿，不是当前插件的实际截图。实现时以第 3、6、8 节的工程约束为准。
