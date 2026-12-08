# Orca Feishu IM (`feishu-im`)

将飞书 / Lark 机器人通过常驻 WebSocket 长连接接入本地 **Orca Bots**，无需公网服务器、域名或 Webhook。

本项目在 MIT 协议下复用并适配了 [`xmanrui/dsh-im`](https://github.com/xmanrui/dsh-im) 的飞书核心模块（扫码一键注册、WSClient 握手修复、CardKit 2.0 流式卡片、分步过程卡片、Live CoT、斜杠命令注册、群权限与回调修复），并构建了面向 Orca Bots 的多机器人长连接桥接架构。

## 快速开始（3 步启用）

> 本插件为 `trusted-worker` 类型（需要常驻 Node.js 进程以维持飞书 WebSocket 长连接），要求 **Orca `>= 1.4.274`** 与 **Node.js `>= 22.0.0`**。首次安装或开发加载须由本机 Owner 核对权限后通过 `--approve <fingerprint>` 确认。

### 1. 获取插件目录

- **方式 A：Git 克隆**
  ```bash
  git clone https://github.com/francis65916/orca-feishu-im.git ./orca-feishu-im
  ```
- **方式 B：下载 `.zip` 压缩包**
  从 GitHub Release 或仓库页面下载源码压缩包并解压到本地目录 `./orca-feishu-im`（目录内已自带构建好的 `dist/worker.mjs` 与 `panel/app.js`，无需额外 `npm install`）。

### 2. 安装或开发加载并审批

- **正式安装（推荐）**：
  ```bash
  # 1) 可选：提前查看插件权限清单与文件摘要
  orca plugin inspect ./orca-feishu-im --json

  # 2) 发起安装（输出 6 项权限清单与审批指纹）
  orca plugin install ./orca-feishu-im --json

  # 3) 核对权限无误后，用返回的指纹完成审批
  orca plugin install ./orca-feishu-im --approve <fingerprint> --json
  ```
- **本地开发加载**：
  ```bash
  orca plugin dev load ./orca-feishu-im --json
  orca plugin dev load ./orca-feishu-im --approve <fingerprint> --json
  ```

### 3. 打开侧边栏面板并连接机器人

```bash
orca plugin open local.feishu-im --panel feishu-panel --json
```

在侧边栏面板中可选择以下任一方式接入：
- **扫码一键接入**：本地生成飞书开放平台设备授权二维码，自动申请长连接、斜杠命令、媒体收发与卡片回调权限，并将扫码人自动加入访问白名单。
- **手动凭据接入**：填入已有飞书 / Lark 自建应用的 `App ID` 与 `App Secret`（支持 `feishu.cn` 与 `larksuite.com`）。`App Secret` 仅存入 `orca.secrets`（系统钥匙串），绝不写入 `orca.storage` 或日志；当 `secrets.protection === "unavailable"` 时拒绝明文落盘并在侧边栏告警。

---

## 核心能力

### 1. 运行态卡片 Bot 与会话标识
- 流式卡片（CardKit 2.0）、分步过程卡片（Step-Push）、原生过程面板（Live CoT）及心跳等待卡片均在运行态展示当前绑定的 Orca Bot 与会话标题：
  - `已连接 Orca <botName>(<chatTitle>)，正在思考…`
  - 仅指定 Bot 无会话标题时展示 `已连接 Orca <botName>，正在思考…`，未解析到 Bot 名时自动回退为 `Orca Bot`。
- 支持 `/new [标题]`：传入自定义标题时直接显示 `<botName>(<自定义标题>)`，未传标题时显示 `<botName>(新会话)`；Home Chat 显示 `<botName>(Home)`。
- 支持 4 种展示模式：`streaming_card`（流式卡片）、`step_push`（分步可折叠工具/思考面板）、`post`（分步消息推送）、`live_cot`（原生过程面板，当前在 Orca `agent read --json` 仅返回工具名/状态时展示工具进度，当 Orca 暴露思考文本、工具参数或输出时自动完整渲染），且交互卡片弹出前自动冻结换卡（`rotate`）。

### 2. 多机器人与多会话隔离
- **多机器人并行管理**：支持同时挂载多个飞书 / Lark 机器人（按 `(appId, domain)` 去重），并各自独立维护默认 Orca Bot、白名单、群聊策略与会话绑定。
- **灵活的会话管理**：通过 `/menu`（交互式下拉菜单 + 数字 `1~6` 兜底）、`/bots`、`/chats`、`/new [标题]` 随时切换当前聊天绑定的 Orca Bot 与会话。
- **聊天与话题隔离**：
  - **私聊（DM）**：按对端用户隔离（`p2p:<open_id>`），确保在私聊线程中回复仍命中同一会话上下文。
  - **普通群聊（默认自动开 Thread）**：每个机器人均支持独立的 `groupReplyInThread` 策略（可在侧边栏「权限与展示」→「群聊 Thread 话题回复」中切换）：
    - **`always`（默认推荐）**：普通群聊中每一条顶层 `@机器人`（或全群响应模式下的顶层消息）都会自动以 `reply_in_thread: true` 开启独立 Thread 话题，并在首轮收到飞书返回的 `thread_id` 后自动将会话绑定、卡片上下文、`Needs you`、超时续推（Deferred Delivery）及文件附件回填迁移至 `group:<chat_id>:thread:<thread_id>`；各顶层消息在飞书侧严格隔离为独立 Thread 且互不串线（在默认 `useHomeChat: true` 下，指向同一共享 Home Chat 的并发回合仍会按 `#withChatLock` 有序排队以保护上下文连贯性；使用独立会话如 `useHomeChat: false` 或 `/new` 时多条顶层 Thread 可完全并行执行），后续在对应 Thread 内继续追问无缝延续同一会话。
    - **`topic_only`（传统模式）**：普通群聊按群共享单一非 Thread 会话（`group:<chat_id>`），仅话题群（`chat_mode === 'topic'`）使用 Thread 回复。
    - 同时支持「仅 `@机器人`」与「全部群消息」两种触发策略，保留非 Bot `@提及` 与发言人姓名上下文，并支持图片、文件、语音、视频、表情包及合并转发附件的流式有界下载。
  - **话题群 / 群内话题**：按话题线程独立隔离（`group:<chat_id>:thread:<thread_id>`，话题群根消息缺失 `thread_id` 时借助 `im:chat:readonly` 识别 `chat_mode === 'topic'` 并回退到 `root_id`），互不串线。
- **`/watch` 异步推送隐私规则**：
  - 私聊（DM）默认自动开启后台监听；若多个私聊绑定到同一 Home Chat，自动监听权会转移给最近活跃的私聊，避免重复广播。
  - 仅当群聊 / 话题独占一个**非 Home** 专属会话时才允许自动监听；若其他聊天也绑定该会话，非显式群聊监听会自动关闭。
  - **绑定 Home Chat 的群聊绝不会在未授权时收到 Home Chat 的异步后台推送**，除非群内成员显式执行 `/watch on`。
  - 开启 `/watch on` 或经历上下文压缩（compaction）时采用冷启动静默水位（watermark），不会倒灌历史消息。

### 3. 出站图片与文件投递
- **卡片内联本地图片**：Bot 回复中的 Markdown 本地图片 `![alt](/abs/path.png)` 或 `![alt](file:///abs/path.png)`（支持 `~/` 与百分号编码，仅匹配代码块与行内代码之外）会自动上传到飞书换取 `img_key` 并直接嵌入卡片（单轮最多自动上传 5 张；支持 `.png` / `.jpg` / `.jpeg` / `.webp` / `.gif` / `.bmp` / `.ico` / `.tiff` / `.tif`，`.svg` 自动降级为文件附件发送）。
- **显式文件附件指令**：在回复正文（代码块与行内代码之外）写入 `[feishu-file:/abs/path.zip]` 或 `<!-- feishu-file: /abs/path.zip -->` 可自动上传并发送飞书文件消息（单轮最多 5 个文件）。
  - **重要说明**：普通的 Markdown 引用链接（如 `[bridge.mjs](file:///abs/path/bridge.mjs)`）**不会**被当作附件上传；它们仅由卡片 Markdown 清洗器降级为可读文本，防止触发飞书 Card 2.0 `230001 invalid href` 报错。
- **Worker 主动外发 RPC**：插件 Worker 提供 `message.send`（`format`: `text` | `markdown` | `card`）、`message.sendFile`、`message.sendImage` 三个面板/主机 RPC，支持按 `chatId` / `openId` / `replyToMessageId`（含 `threadId`、`replyInThread`）主动发送消息、文件与图片。
- **扩展名 → 飞书 `file_type` 映射**：`.opus` → `opus`、`.mp4` → `mp4`、`.pdf` → `pdf`、`.doc`/`.docx` → `doc`、`.xls`/`.xlsx` → `xls`、`.ppt`/`.pptx` → `ppt`，其余扩展名统一映射为 `stream`。
- **大小上限与路径安全护栏**：
  - 大小上限：文件 `<= 30 MiB`、图片 `<= 10 MiB`；拒绝 0 字节空文件与目录/管道/设备等非普通文件。
  - 出站目录白名单：默认仅允许 OS `tmpdir()`、`/tmp`、`~/.gemini/antigravity-cli/brain`、`~/projects`、`~/orca/workspaces`（可按机器人通过 `allowedOutboundDirs` 配置），在 `realpath` 解析后校验目录包含关系，阻断 `..` 路径穿越与软链接逃逸。
  - 敏感文件黑名单（`realpath` 前后双重拦截）：禁止发送 `.ssh`、`.aws`、`.gnupg`、`.kube`、`.git`、`.npmrc`、`.netrc`、`bot.json`、`secrets.json`、`.env*`、`id_rsa`/`id_ed25519`/`id_ecdsa`/`id_dsa`、`credentials*` 以及 `*.pem`/`*.key`/`*.p12`/`*.pfx`/`*.kdbx`。

### 4. 异步后台推送与双向 `Needs you`
- **`Session Watcher`**：订阅 Orca `agent.status.changed` 事件（750 ms 防抖唤醒）并辅以 20 秒兜底轮询，在后台任务完成后自动将新回复与 `Needs you` 事项推送至已开启监听的飞书聊天，通过尾部签名水位与 24 小时已投递摘要哈希防止重复推送。
- **`Deferred Delivery`（超时续推）**：当单轮交互超过等待超时（默认 300 秒）时，自动持久化一条延迟投递记录（默认 2 小时 TTL），严格绑定原 `convKey` / 目标会话 / 话题线程与当轮边界（绝不越界读取后续轮次），待 Orca Bot 在后台完成后自动补发最终答复。
- **持久化单选 / 多选 `Needs you` 卡片**：待确认问题与自定义回答状态均持久化至 `orca.storage`（卡片状态 7 天 TTL、上限 200 条；自定义输入 10 分钟 TTL），Worker 重启后点击按钮依然有效；支持单选按钮、多选勾选提交、自定义文本回复（可用 `/cancel` 取消），回答后自动通过 `orca agent send` 回传并原地更新为无按钮「已回答」回执卡。

### 5. 可靠性与工程加固
- **指数退避自动重连**：遇到可恢复的启动/运行期故障（如 Orca 尚未就绪 `graph_not_ready` / `orca_not_ready`、网络抖动或 WebSocket 断连）时自动按 `2s → 4s → 8s → 15s → 30s` 指数退避重连，稳定连接 30 秒后重置计数；对不可恢复的鉴权/配置错误（缺失密钥、无效 App ID/Secret、飞书鉴权码 `403`/`514`/`10003`/`10014`/`99991663`/`99991664`）快速失败不空转。
- **持久化去重与陈旧消息防护**：已处理 `message_id` 持久化至 `orca.storage`（最多 2,000 条 / 12 小时 TTL），叠加 30 分钟 `create_time` 陈旧消息拦截、卡片动作去重（1,000 条 / 10 分钟 TTL），以及严格的 `app_id` 与操作者白名单校验。
- **严格 JSON 存储清洗屏障**：所有写入 `orca.storage.set` 的数据统一经 `sanitizeJsonValue` 归一化，清除 `undefined`、`NaN`/`Infinity`、`BigInt`、`Map`/`Set`、`Date`、`Error`、TypedArray 及循环引用；回复发出后的绑定持久化失败也会被隔离记录，避免向用户误报失败。
- **卡片字节分块与表格上限降级**：精确按 **24 KB（`24,000` 字节）UTF-8 JSON** 预算分块（保护 Markdown 代码围栏与 UTF-16 代理对不被截断），严格遵守飞书单卡最多 **3 张 Markdown 表格** 的限制；遇到飞书 `230099` / `11310` 报错自动降级表格重试，遇到邮箱合规审计拒绝（`EMAIL_ADDRESS`）自动脱敏邮箱重试。
- **`FlushController` 节流与 `230020` 退避**：流式刷新采用互斥与最新值合并（默认 600 ms 最小间隔），命中飞书 `230020` 或 HTTP `429` 限流时动态指数退避（最高 4 秒），并保证终态答复最多 3 次带退避重试必达。
- **`im:chat:readonly` 与旧应用 `/repair` 提示**：新版扫码注册默认包含 `im:chat:readonly`（用于话题群 `chat_mode` 识别）、`im:resource` 与 `card.action.trigger`；如果旧版飞书应用缺少这些权限或卡片按钮无响应，可在私聊发送 `/repair`（支持 `/repair qr`、`/repair status`、`/repair cancel`、`/repair verify`）或在侧边栏点击「补全权限与回调」扫码一键升级并验证回调。

---

## 飞书斜杠命令

| 命令 | 说明 |
| --- | --- |
| `/menu` 或 `/m` | 打开交互式 Orca Bot 助手菜单卡片（支持 Bot / 会话下拉与数字 `1~6` 兜底） |
| `/bots [序号或名称]` | 列出可用 Orca Bots 并切换当前飞书聊天绑定的 Bot（别名 `/bot`） |
| `/chats [序号或ID]` | 列出并切换当前 Bot 的已有会话，含 Home Chat（别名 `/chat`、`/sessions`） |
| `/new [标题]` | 准备在当前 Bot 开启全新会话（下一条消息即作为首轮提问并自动创建会话） |
| `/status` | 查看飞书长连接状态、绑定 Orca Bot、当前会话、展示模式与群聊策略 |
| `/steer <指令>` | 跳过队列，立即向运行中的 Bot 回合发送转向指令（`orca agent send --now`） |
| `/stop` | 立即停止在飞书等待当前进行中的回合（注：当前 Orca CLI 暂不支持远端强制中断） |
| `/cancel` | 取消等待中的 `Needs you` 自定义回答输入 |
| `/watch [on\|off\|status]` | 开启、关闭或查看后台异步任务自动推送状态 |
| `/mode [streaming\|step-push\|post\|live-cot]` | 切换流式卡片 / 分步过程卡片 / 分步推送 / Live CoT 模式 |
| `/repair [qr\|status\|cancel\|verify]` | 补全飞书权限（含 `im:chat:readonly`、`im:resource`）与 `card.action.trigger` 回调并验证（仅私聊） |
| `/help` | 查看命令帮助 |

---

## 插件设置与 Orca 命令

- **Orca 设置项（Settings）**：`defaultOrcaBot`、`presentationMode`、`groupResponseMode`、`cardRefreshIntervalMs`（500–10000 ms，默认 1500 ms）、`needsYouSync`、`debugLogs`。
- **Orca 命令面板**：`feishu-im.status`（查看连接状态）、`feishu-im.reconnectAll`（重连所有已启用机器人）、`feishu-im.refreshBots`（刷新 Orca Bots 列表）。

---

## 已知边界与开发验证

1. **仅支持 Orca Bots**：通过 `orca bot list` / `orca bot chats` / `orca agent send|wait|read` / `orca bot item` 直接对接 Orca Bot 会话，不做工作区终端 Coding Agent PTY 抓取；DSH 专属命令（`/model`、`/fork`、`/compact`、`/preset`）会返回明确提示。
2. **自包含构建与 50 MiB 插件包限制**：Orca 在 `plugin inspect` / `dev load` / `install` 时要求插件目录无符号链接、文件数不超过 2,000、总大小不超过 50 MiB。本仓库将打包产物 `dist/worker.mjs` 与 `panel/app.js` 纳入版本控制，运行时零 `node_modules` 依赖。如需修改源码后重新构建与验证：
   ```bash
   npm run deps:install   # 将构建依赖安装到 ~/.cache/orca-feishu-im-build（不污染插件目录）
   npm run build          # 重新打包 dist/worker.mjs 与 panel/app.js
   npm run check:build    # 内存中构建并逐字节校验 dist/worker.mjs 与 panel/app.js 与 src/ 一致
   npm test               # 运行 Node 单元与集成测试
   orca plugin test . --json
   orca plugin validate . --json
   orca plugin check . --json
   orca plugin inspect . --json
   ```
3. **Orca CLI 探测顺序**：`trusted-worker` 通过 `execFile` 调用 `orca --environment local --json`，跨平台依次探测 `ORCA_CLI_COMMAND` / `ORCA_CLI_PATH`、`PATH`（Linux 优先 `orca-ide`）以及 macOS / Linux / Windows 常见安装路径。
4. **面板零外网请求**：侧边栏 HTML 面板仅通过 `orca.plugin.request` / `orca.plugin.on` 与本地 worker 通信，二维码由本地打包的 `qrcode` 绘制到 `<canvas>`，符合 Orca 隔离 iframe 无网络约束。

## 开源许可与致谢

- 本项目为**社区维护的非官方 Orca 插件**（基于 Orca 插件体系构建），采用 [MIT License](./LICENSE)。
- 核心飞书协议与卡片模块在 MIT 协议下复用并适配自 [`xmanrui/dsh-im`](https://github.com/xmanrui/dsh-im)，相关源码归属及打包依赖声明见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。
- 架构设计与工程模式参考并致谢以下开源项目的灵感启发与交叉对照（仅设计思路参考，非代码拷贝）：[`larksuite/openclaw-lark`](https://github.com/larksuite/openclaw-lark)、[`chenhg5/cc-connect`](https://github.com/chenhg5/cc-connect) 与 [`zarazhangrui/lark-coding-agent-bridge`](https://github.com/zarazhangrui/lark-coding-agent-bridge)。
- 本项目借助 **Orca** 多 Agent 编排与 **Antigravity** 辅助开发及独立代码审查完成。
