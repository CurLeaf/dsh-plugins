# @qzsy/dsh-git-panel

对话右侧的一个 **Git 面板**（与会话面板共用同一个 aside 位置，二者互斥）：当前会话工作目录的改动、提交框、暂存/丢弃、改动预览标签页，和一张提交分支图。会话被 Agent 移进 linked worktree 时，面板跟着当前工作树走；同一仓库有多个 worktree 时，可以在面板里看清并只读切换它们（不改变会话的工作目录）。

功能与交互按本机 Cursor IDE 的 Git 模块对齐——它的源码控制面板（`CHANGES`）加上面板底下那张源码控制图（`GRAPH`）。差别在落点：Cursor 把它放在左侧活动栏；这里把完整面板放在对话右侧的旁侧列里，改动预览仍是右侧栏的标签页。

会话工作目录不是 Git 仓库（例如停在 `~/WorkSpace` 这类聚合目录）时，面板回退到**插件自己所在的检出**：Host 启动时从包路径向上找 `.git`，不写死任何机器路径；从 npm 安装、上层没有 `.git` 时就没有回退。

## 看得见的效果

面板落在对话右侧的 aside 卡片里（与会话面板同一个位置），页头的 Git 开关显示或隐藏它；点行打开的改动预览仍是右侧栏的标签页：

- **顶部就是提交框**：不再有独立工具条；仓库动作全部并进了分支图顶栏（见下）。
- **提交框**：单行提交信息输入框，`Ctrl/⌘+Enter` 直接提交；生成提交信息草稿与提交按钮左右并排收在输入框右侧，两枚都是普通的 Lucide 线性图标按钮。
- **CHANGES 分区**：分组列出 冲突 / 已暂存 / 未暂存 / 未跟踪，每行带**文件类型图标**（按文件名与扩展名识别，内嵌 VSCode Icons：TypeScript / React / Vue / JSON / Markdown / Go / Rust / Python / Java / 图片 / 音视频 / 字体 / 归档 / 配置文件 / 通用文件……）与**改动类型字母**（`M` 修改 / `A` 新增 / `U` 未跟踪 / `D` 删除 / `R` 重命名 / `C` 复制 / `T` 类型变更 / `!` 冲突；按 VS Code 源码控制的单字母着色约定，悬停时让位给行内动作）、`+/-` 行数，删除行带删除线。**点行**打开这个文件的改动（图片行打开图片预览）——和 Cursor 一样，行内就不再放重复的「看改动」按钮。**悬停**时右侧按 Cursor 的顺序出现三枚行内动作：[打开文件] [丢弃改动] [暂存]；已暂存行是 [打开文件] [取消暂存]，冲突行是 [打开文件] [暂存]（暂存即标记冲突已解决）再加本产品的 [引用到对话]。**右键**（或 `Shift+F10`、菜单键）打开共享的上下文菜单，分组与 Cursor 的源码控制行一致：导航（查看改动 / 打开文件）、修改（暂存或取消暂存、丢弃改动…）、已暂存行的「与工作区比较」（index 对工作区）、复制路径，冲突行末尾是「引用到对话」；菜单动作走的是面板当前的闭包，行被替换后不会作用到旧文件上。分区标题右侧是这一组的动作，顺序与 Cursor 的分组动作一致：[预览全部改动] [全部丢弃] [全部暂存]；已暂存分区是 [全部取消暂存]，冲突分区是 [全部暂存（标记已解决）]——暂存即解决，所以没有「全部丢弃」。
- **GRAPH 分区**：泳道图（合并节点画空心圈）+ 分支/标签/远端徽标 + 摘要 + 作者 + 相对时间。提交历史按页懒加载：首屏取 60 条，列表滚到底自动再取下一页（也可以点列表末尾的「加载更多提交」），没有总条数上限；历史刷新、切换「当前分支 / 全部引用」或换仓库后回到第一页。徽标按 Cursor / VS Code 源码控制图的默认语义画：**每行只有一枚带名字的徽标**（排第一的那枚），同一行其余引用收成**紧凑徽标**——远端是云图标、tag 是标签图标、非当前本地分支是分支图标，同类多于一个才显示数量，全名进悬停；当前分支用宿主的品牌色，远端与 tag 分别用链接色和告警色。「当前分支」模式下只标 HEAD 行的「当前分支 + 它的 upstream（`git rev-parse @{upstream}`，由 Host 随图返回）」，别的本地分支、别的远端、tag 默认不出徽标；切到「全部引用」后所有引用才出徽标（仍然每行只带一个名字）。远端符号引用 `origin/HEAD`、`old-demo/HEAD` 这类永远不画。**悬停一行**会在行旁（面向对话一侧；窗口太窄时回退到行上/下方）弹出 Claude 系提交卡片：作者、相对时间与括号里的完整本地时间、提交标题与正文、按需读取的「文件数 / `+A` / `-D`」改动统计、这次提交的全部引用，以及带「复制完整 hash」按钮的短 hash；卡片延迟 220ms 出现，可移入停留并点击复制，也可键盘聚焦提交行后按 Tab 进入卡片；Esc、滚动或窗口尺寸变化时收起，提交统计按需调用 `commitDetail` 并缓存最近 64 条。点选一行**直接自动展开右侧栏并打开这次提交的改动标签页**，不再在分支图里展开提交说明面板；标签标题带短 hash 与提交说明（`1b45c32 - fix(tenant): …`），正文就是扁平页首的提交说明加按文件分组的 diff。
- **分支图顶栏**：左边是折叠热区（chevron + 「分支图」），右边是仓库动作——当前分支胶囊（内含 `↑ahead / ↓behind`，点开向上弹出本地分支菜单）、「当前分支 / 全部引用」切换、抓取、同步、刷新。折叠热区只覆盖左侧标签簇，不会误触右侧按钮；面板窄于 300px 时自动隐藏「抓取」（同步已经包含 fetch）。
- **跑起来的时候看得见**：抓取/同步在点下的那个按钮上就地转圈，下面多一条细进度行，写明正在做哪件事（抓取 / 拉取 / 推送 / 同步）和已经花掉几秒——`git fetch` 只有一次 JSON 答复，没有百分比可画，用秒数代替编造的进度条。切换分支时胶囊立刻换成目标分支名并转圈，不再整栏变灰干等。
- **状态一次到位**：每个写操作（暂存、丢弃、提交、切换、抓取、同步）的答复里直接带回它造成的新 status，分支胶囊和 `↑↓` 计数在同一帧翻牌，不再多跑一次往返；右侧刷新按 `force` 读取，不会被 Host 那 1.2 秒的读缓存吞掉。抓取只动引用，所以改动的行和提交框在这期间仍可点；拉取/同步会改工作区时才会锁住它们。弹开的分支菜单每次都重读一遍引用，切完分支再打开不会还标着上一个分支。
- **改动预览标签页**：点文本文件行/提交行 → 新标签显示统一 diff，按 Claude 系编辑感排版，并做去卡片化的文档式分区：页首是扁平提交说明（衬线标题、纯文本 hash、作者与时间），文件之间只用发丝线分隔，没有圆角文件卡片；仍是旧/新双行号 + 符号列、行级淡红绿底与配对删改行的**词级高亮**、沿用宿主代码配色的语法高亮、中性 `@@` hunk 头带函数上下文；提交与「预览全部改动」里按文件分组，文件头粘性吸顶、可点开折叠。未跟踪的新文件没有 index 版本，由 Host 直接合成「整篇新增」的补丁，所以看到的是全绿；「预览全部改动」把已暂存、未暂存、新文件拼成一张总 diff。
- **打开文件标签页**：文件行的「打开文件」走侧栏自己的 `openResource`（`dsh-resource://file/session/...`），落进任何文件链接都会用的那个预览器。
- **图片行**：PNG / JPEG / GIF / WebP / BMP / ICO / SVG 的改动没有可读补丁，点行直接打开右侧栏的图片预览（走文档预览器，可缩放、可平移），行内动作也换成图片预览按钮。已删除的图片、冲突里的图片和预览器不渲染的格式（`.psd`、`.tiff` 等）仍走 diff。

样式以 Claude 系的会话面板为参照收简：面板仍是一张卡片，内部按提交框、改动、分支图用发丝线分区；强调色换成宿主品牌色，文件图标改用 VSCode Icons（保留官方亮暗变体），分支、标签与计数不再使用带底色的胶囊；字体、圆角、表面、文字和分隔线都取宿主 token（`--dsw-radius-*`、`--dsw-font-family`、`--dsw-alias-*`），提交标题使用 Claude 衬线字族，diff 页用去卡片化的文档式分区，只在改动行和 hunk 条上保留克制的暖色层次，亮色与暗色主题自动跟随。容器宽到能容纳两栏时（≥720px），提交框与改动在左、分支图在右并排；窄栏仍按上下分区，分支图保留可拖拽的高度和单独滚动。

所有丢弃都要点一次确认才执行——不会一点就掉改动。确认框 portal 到窗口中央，不再挤在侧栏内：Claude 风格的 16px 圆角卡片、衬线标题与克制间距，说明下面用一条浅底目标行列出将受影响的文件路径；文件尚未提交时文案会直接说明「丢弃后会被删除」，全部丢弃时只提真正会受影响的类别。按钮沿用 Claude 自己的确认模态：取消是描边胶囊，确认丢弃是品牌强调色实心胶囊；目标行的文件图标和改动行共用同一套 `FileTypeIcon` / VSCode Icons，不另画一套通用图标。默认焦点落在「取消」，Esc 或点遮罩取消，Tab 只在两个决定之间循环，关闭后焦点回到触发它的按钮（悬停按钮已隐藏时回到那一行）；确认后真的执行：已跟踪文件回到上一次提交，未跟踪与「已暂存的新文件」连内容一起删掉，列表随即刷新。

## 多 worktree

面板的「当前目录」来自 Session 的 `workingDirectory` 投影，而不是 Session header 里最初的 `cwd`：Agent / worktree 工具把会话移进 linked worktree、或让它回到主检出，面板会直接跟过去（投影缺失时回退到 Session 摘要的 `cwd`）。

同一个仓库注册了多个 worktree 时，面板顶部会出现一条紧凑的**工作树胶囊**（只有一个 worktree 时不出现）：

- 胶囊显示当前分支（游离 HEAD 时显示短 hash）和目录名；展开后列出 `git worktree list --porcelain -z` 读到的同仓库 worktree，带「当前会话 / 主工作树 / 已锁定 / 可清理 / 目录不存在」等标记。悬停给完整路径；裸仓库、可清理和目录不存在的项不可查看。菜单顶部写明「点一行只切换面板视图」。
- 选择器打开时才重读列表；它不跟着 4 秒的状态轮询走。面板的手动刷新也会重读。
- **切换只改变面板的视图作用域**：不写 Session 的 working directory，不给模型排变更通知。正在看别的 worktree 时，提交框/CHANGES 上方会显示“正在查看 X · 会话仍在 Y”横幅和「回到会话」按钮。
- 切换前后，仓库绑定的状态按 cwd 隔离：CommitBox 的草稿会随 cwd 重新挂载，选中的提交、丢弃确认、提示和进行中的写操作状态都会清空；旧 worktree 的在途响应不会把 status 写进新视图。分支图、status、写操作和 diff 标签都跟着当前选中的 worktree 走。
- 分支菜单知道一个本地分支被哪个 worktree 检出（`%(worktreepath)`）：被别的 worktree 占用的分支不再发 `git checkout`，点击直接把面板切到那个 worktree。Host 的 `checkout` 也把 Git 的 “already used by worktree / already checked out at” 映射为结构化的 `branch-in-use`（带 `branch` 与 `worktree`），即使占用信息过期，界面也不会只展示一行原始 fatal。
- 选中的 worktree 目录被删除或损坏时，面板显示「此工作树已不存在」，给出「回到会话」与「重试」，不会静默切换到插件自己的检出或其他仓库。
- 本期**不做**在面板里创建 / 删除 / prune worktree，也不改 Session 当前目录；工作树的创建与进入交给宿主自己的 worktree 工具（会话进入后 `workingDirectory` 投影变化，面板自动跟随）。

## 对话右侧的 Git 面板

同一个面板以**对话右侧的一块面板**出现在宿主 Chat View 的 aside 槽位 `conversation.chat.aside`：
`id` 是 `git-panel`，`order` 是 50，排在会话面板（`id` 为 `session-panel`、`order` 为 -10）之后。
提交框、CHANGES 分组与分支图都在这一块里；点行打开的改动预览仍落在右侧栏的标签页。

- **与会话面板互斥**：两块面板共用一个 aside 层，同一时间只显示一块。打开 Git 面板会先关闭会话面板；
  打开会话面板会关闭 Git 面板。Git 面板默认关闭，因此新页面先显示会话面板；读者上次的选择分别记在两个
  `localStorage` 键里（本插件是 `dsh-git-panel:aside`，`'on'` 显示、其余隐藏）。
- **宿主要求（本地补丁）**：插件需要宿主把 `conversation.chat.aside` 声明成 `list`、给会话面板注册
  `id: session-panel` / `order: -10`，并由 `dsh-client-ui-session-panel` 提供 `sessionPanelFace`
  服务（`visibility`、`dockable`、`hide()`），这样两块面板的组件都保持挂载，两个页头开关可以互斥切换。
  本仓库的 `scripts/patch-host.mjs` 会对已安装的 `dsh-client-ui-chat` 与
  `dsh-client-ui-session-panel` 客户端 bundle 打这个补丁（备份在 `$DSH_HOME/backups/`）；DSH 升级会
  覆盖 bundle，升级后重跑 `node scripts/patch-host.mjs`。未打补丁的宿主上本插件照常加载，但不会出现
  面板与页头开关。
- **注册方式**：面板与页头开关都通过 `ctx.slots.inject(...)` 在各自槽位的声明生命周期里注册；插件不读取
  宿主 DOM，也不向 `document.body` 写标记。0.5.x 保存在右侧栏布局里的 `git-panel` 页面类型只保留为一个
  挂载即自关闭的过渡页（非活动标签页在首次被选中时才挂载并关闭），不再提供任何打开入口。
- **开关**：页头的 Git 开关（会话面板开关右边）显示或隐藏这块面板。
- **打开落点不变**：aside 不是标签页，面板从 `sidebarRight` 服务拿到 `openTab` / `openResource`，
  所以改动预览与文件打开的结果和右侧栏一致；宿主没有这个服务时面板照常渲染，只是点行不打开任何东西。
- **面板自己定位**：插件按宿主会话面板的同一套 aside 几何，把 `data-git-panel-aside` 容器固定在对话右侧
  （宽度随 aside 栏宽在 300–360px 之间），不再依赖主题先提供列位置；面板占满右侧列的高度，输入区只在
  左侧对话列里，不会再把面板底部压短。主题仍可用更具体的选择器覆盖宽度、卡片外观与右侧预留空间。

## 结构

```
lib/index.js             Host 半：一个鉴权路由 POST /api/git-panel
lib/client.js            浏览器半：改动预览标签页 + 面板与预览页 + 内嵌文件图标
                          + 改动行的行内动作与共享上下文菜单贡献 + 会话面板旁的 aside 面板
scripts/build-file-icons.mjs  重新生成 lib/client.js 里的文件图标表
scripts/patch-host.mjs       给已安装 DSH 的 chat / session-panel 客户端打 aside 互斥补丁
test/                    host 侧真仓库行为测试 + client 侧注册契约测试
THIRD_PARTY_NOTICES.md   VSCode Icons 的来源、授权与署名文本
docs/user-journey/       多 worktree 用户旅程方案（插图、13 页 deck、提示词）
```

改动行的右键菜单走宿主的共享上下文菜单服务（`@deepseek-ai/dsh-client-ui-context-menu`，
目标家族 `gitChange`），所以它和文件树、会话标题等菜单用同一套弹层、键盘导航与图标座位；
`dsh.client.inject` 里声明了这个包，保证服务先于本插件到达。

**改包名时必须同时改两处**：`cordis.patch.yml` 的 `insert[].name`，以及 `lib/client.js` 里
`window.__ModuleLoader__.load({ id })` 的 `id`。web loader 按包名去抓脚本，脚本注册的名字和包名
不一致会被判成「loaded without registering」，那是整页插件加载失败（白屏），不是只掉一个分区。
`test/client.test.mjs` 现在直接拿 `package.json` 的 `name` 断言这个 id，改名漏了会先在这里红。

## 文件图标

文件类型图标取自 [VSCode Icons](https://github.com/vscode-icons/vscode-icons)（vscode-icons 13.0.0）的一个子集：映射来自官方 [@vscode-icons/vscode-icons-api](https://github.com/vscode-icons/vscode-icons-api) 1.0.4，SVG 主体来自 [@iconify-json/vscode-icons](https://icon-sets.iconify.design/vscode-icons/) 1.2.107。`lib/client.js` 里按「精确文件名 → 最长扩展名 → 通用文件」三级解析，`@file-icons` 标记之间是生成块；每个类型同时内嵌深色与浅色主题变体，运行时按宿主 `body[data-ds-dark-theme]` 切换。客户端插件由 web loader 按单文件 bundle 加载，没有相对 `require`，所以图标直接内嵌，运行时不发额外请求。

改目录（多加扩展名/文件名）或换主题版本后重跑：

```bash
node scripts/build-file-icons.mjs
```

脚本按固定版本和 tarball 完整性下载图标包，只挑选 `EXTENSIONS` / `FILE_NAMES` 里的条目，替换生成块、不动 `lib/client.js` 其余部分。授权与署名见 `THIRD_PARTY_NOTICES.md`。

Host 半只做 git：读（`meta` / `status` / `graph` / `diff` / `commitDetail` / `branches` / `worktrees`）与写（`stage` / `unstage` / `discard` / `commit` / `undoCommit` / `network` / `checkout` / `stash`）。浏览器半只渲染和调它。

安全边界都在 Host 半：

- 路由只通过 `connection` 服务注册，走和其它 Host 功能一样的 Host/Origin 栅栏 + 登录 cookie。
- `cwd` 必须是绝对目录，且解析后落在 Git 工作树里。
- `cwd` 解析出的 `commonDir` 决定 worktree 列表属于哪个仓库；每个 worktree 的 `current` 按工作树顶层（不是调用方的子目录）比较。
- 写操作点名的每个路径都要在仓库根内重新解析，`..`、绝对路径、软链逃逸一律在 git 跑起来之前拒绝。
- 命令一律用参数数组 spawn（不过 shell），环境变量洗过：无交互提示、无分页器、C locale。
- 提交信息从 stdin 进去（`git commit -F -`），所以换行、引号、`$(...)` 都不会被任何一层改写。
- 写操作的拒绝按原因分开报：`HTTP 401` 是浏览器登录状态失效（重新打开 `dsh web` 打印的地址），`HTTP 403` 是当前连接不是 Host 的 owner 或页面不在 Host 信任的来源（共享 / 远程 / 反向代理入口不能写）；git 或 Node 的 `Permission denied` / `EACCES` 归为 `permission-denied`，指出哪个仓库路径要由运行 dsh 的系统用户修复写权限（浏览器也会识别旧 Host 返回的原始 stderr，刷新即可生效）。会话的 Agent 权限预设（只读 / 工作区写入 / 完全权限）不参与这条路径：面板的写操作直接由 Host 进程执行。

## 安装

```bash
# 1) 装进 profile（本地改代码用 link:，发版后用包名）
dsh plugin --profile web add link:/path/to/dsh-plugins/packages/dsh-git-panel

# 2) 包名会记进 ~/.dsh/profiles/web/package.json 的 dsh.profile.bundles，
#    bundle 自己的 cordis.patch.yml 声明 insert 行，用户层 patch 不用动

# 3) 退出并重启 DeepSeek Harness —— 新增 bundle 不在已运行进程的模块图里，
#    刷新窗口不够

# 4) 给已安装的 DSH 客户端打 aside 互斥补丁；DSH 升级后需要重跑
node scripts/patch-host.mjs
```

确认组合进去了：

```bash
dsh --profile web --dump-config | grep -A2 dsh-git-panel
```

## 测试

```bash
node --test test/*.test.mjs
```

- `test/host.test.mjs`：NUL 分帧解析（porcelain v2 / numstat -z / `%D` 装饰）、路径逃逸拒绝、真临时仓库里的
  status → stage → unstage → discard、提交（含 smart commit 与合并提交的 `--numstat` 路径）→ graph → commitDetail、diff 三种范围、
  分支列表与切换、linked worktree 各自独立的 status / index 与 worktree 列表、分支占用和 `branch-in-use`、
  undoCommit 退回归暂存区、stash 往返、非仓库目录答 `repo:false`、discard 在目录权限拒绝时给出 `permission-denied`、
  路由注册与错误信封。
- `test/client.test.mjs`：用桩 loader 跑真实 `lib/client.js`，断言改动预览标签页的 id/kind/优先级、
  效果注册数量、Chat aside 面板与页头开关的注册选项与开关偏好（以及右侧栏旧 Git 页的过渡注册）、改动行的行内动作顺序与上下文菜单计划（含「面板不在了就没有动作」）、
  菜单贡献的目标家族与图标座位、确认对话框（portal 到 document.body、标题/说明、独立目标路径行、默认取消、破坏性/非破坏性动作、文件计数与文案分支）、
  Claude 提交悬停卡片的元素顺序、统计、引用、短 hash 复制与复制失败状态、加载/失败/空改动状态与窗口内定位，以及纯函数
  （diff 解析、泳道布局、文件地址、占位符、相对时间本地化、工作树标签与分支占用决策）。

## 已知边界

- 只看当前会话工作目录所在仓库；同一仓库的 linked worktree 可以在顶部胶囊里查看/切换，但多仓库工作区仍不会并列显示。
- 已删除的图片没有工作区文件可画，点行仍是二进制 diff 提示，不做「旧版本图片」预览。
- 不做 hunk 级暂存（Cursor / VS Code 的 `stageSelectedRanges`）、不做编辑器内联 blame、不做合并编辑器。
- 提交图按 `--date-order` 分页懒加载（每页 60 条，滚到底取下一页，不设总条数上限），不做节点动画；悬停卡片只负责预览，复制 hash 之外的提交动作仍进入改动标签页完成。
- 上下文菜单依赖宿主的 `contextMenus` 服务；更老的 DSH 没有这个服务时行仍然可点、行内动作仍在，
  只是右键不弹菜单（不退回自绘菜单）。
- 面板依赖本地宿主补丁提供列表形状的 `conversation.chat.aside` 与 `sessionPanelFace` 服务；DSH 升级会
  覆盖这两个客户端 bundle，需重跑 `node scripts/patch-host.mjs`，否则面板与页头开关不会出现。右侧栏只
  保留改动预览标签页；0.5.x 保存的右侧栏 Git 标签页由挂载即自关闭的过渡页清理。
- 菜单里没有 Cursor 的「添加到 .gitignore」「在文件管理器中显示」：前者要新增一条写 `.gitignore` 的
  Host 动作，后者在 Web 端没有对应能力。
- `network`（抓取/拉取/推送）依赖本机 git 的凭据配置；没有可用凭据时把 git 的 stderr 原样报出来。
- 工作树列表依赖 `git worktree list --porcelain -z`；很老的 Git 若没有 `-z`，面板不会出现工作树胶囊，其余功能照常。
- 工作树选择器里的裸仓库、可清理和目录不存在项不可查看；会话**自己所在**的 worktree 被外部删除时，仍沿用原有“会话目录不在仓库就回退到插件检出”的策略。
- 面板不写 Session 的 working directory：切换面板里的工作树只改变查看范围；会话要在 worktree 之间切换，使用宿主自己的 worktree 工具或其它方式，面板通过 `workingDirectory` 投影跟随。
