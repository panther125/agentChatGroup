# agentChatGroup · Agent 群聊（本地版）

把本机已安装的 CLI Agent（Claude Code / Codex / Gemini CLI / Qwen Code / Qoder / CodeBuddy / opencode / MiMo Code / DeepSeek / 自定义命令）拉进一个群聊。用 `@` 派活，被点名的 Agent 会以真实子进程执行任务，过程与结果通过 SSE 实时流式回显；每个成员独立保存会话上下文。

- 支持**多群聊并存**：每个群聊有独立的成员、工作目录、群公告、群任务、群文档与聊天历史，互不干扰。
- 零 npm 依赖：Node.js 原生 http + SSE + 原生前端，无需安装依赖或构建。Markdown 渲染用到的 marked / DOMPurify / highlight.js 以本地文件随仓库分发（`public/vendor/`，含许可证），不需要联网安装。
- 仅监听 `127.0.0.1`，消息与配置只存本机。
- 聊天内容一律通过 **stdin** 传给 CLI，避免 Windows 命令行转义与中文编码问题。
- 支持在消息里附加文件，以及为消息选择/新增工作区。
- 每个成员可以**自由指定模型**（下拉选常用模型、直接手填任意 ID，或从本机 CLI 拉取可用列表），也可以只对某一条消息临时换模型。候选模型按 CLI 类型隔离，不会出现别家 CLI 的模型 ID。
- **角色管理**：内置一组预设角色（架构师 / 前端 / 后端 / 测试 / 评审 / 产品 / 技术写作 / 数据分析），编辑成员时可直接选用，也可自建角色 prompt。
- 密钥不进入本项目：CLI 使用其自身已有配置或系统环境变量。

## 环境要求

- Windows 10/11
- Node.js >= 20（本机已验证 Node 22）
- 至少一个已安装并完成登录/配置的 Agent CLI

## 启动

```bat
cd /d <项目目录>
npm start
```

等价于 `node server.js`。启动后浏览器会自动打开 <http://127.0.0.1:4319>；若未自动打开，手动访问该地址。

首次启动会自动探测本机 CLI，并把可用的 Claude Code、Codex、Gemini CLI、Qwen Code 加入群成员。

可选环境变量：

| 变量 | 作用 |
| --- | --- |
| `PORT` | 覆盖默认端口 4319，例如 `set PORT=4400 && npm start` |
| `NO_OPEN=1` | 不自动打开浏览器 |
| `AGENTCHAT_TOKEN` | 开启访问口令；设置后所有请求都必须带口令，远程访问必开 |
| `HOST` | 覆盖监听地址，默认只监听 `127.0.0.1`；除非明确要局域网直连，不要改成 `0.0.0.0` |

## 多群聊

群聊是独立实体，可以建多个、随时切换。每个群有自己的成员名单、工作目录、群公告、群任务、群文档与聊天历史。

- **新建群聊**：左侧群列表的「＋」或最左图标栏进入。可填写群名、勾选要加入的 CLI 成员、**浏览选择工作目录**（后端只读列出目录树，支持盘符切换与逐级进入）。
- **工作目录优先级**：本条消息临时选的工作区 > 群聊工作目录 > 成员自己的目录。群聊工作目录在标题栏、成员面板和底部输入区都会显示。
- **群聊信息**：标题栏右侧的「群聊信息」打开右侧抽屉，含三个 Tab——**群公告**（置顶、正文、下一步、任务状态）、**工作目录**（路径、就绪 CLI 数、git 分支与改动统计）、**群文件**（该群独立归档的上传与协作文档）。
- **删除群聊**会一并清理该群的文档与公告，不影响其他群。

群公告、群任务、群文件三者都**按群隔离**，多个群并行推进时不会互相混淆。

## 远程访问（临时域名）

服务默认只监听 `127.0.0.1`。要从外网访问，用 Cloudflare 临时隧道（不需要账号）：

```bat
:: 终端 1：带口令启动服务
cd /d <项目目录>
set AGENTCHAT_TOKEN=自己定一个长口令
npm start

:: 终端 2：设同一个口令，起隧道
cd /d <项目目录>
set AGENTCHAT_TOKEN=自己定一个长口令
npm run tunnel
```

终端会打印 `https://xxx.trycloudflare.com/?token=...`，用这个链接就能在远程打开。

- 口令保护强制生效：不带 token 一律 401；带 token 的链接会换一个 HttpOnly Cookie，之后页面和 SSE 自动带上。
- 隧道只转发到 `127.0.0.1`，不会把 4319 端口暴露到局域网。
- 每次重启隧道域名都会变，带宽与稳定性有限，只适合临时测试。
- **这个服务能在你电脑上执行命令、读写文件**：带 token 的链接等同于本机操作权限，不要公开发布；测试完按 Ctrl+C 关隧道，或换个口令。
- 首次运行 `npm run tunnel` 需要 `data/bin/cloudflared.exe`，脚本会在缺失时提示下载地址。

## 使用

界面右上角的月亮 / 太阳按钮可切换深浅色主题，默认跟随系统偏好，选择会记在本机浏览器里。

1. 在输入框输入消息，输入 `@` 弹出成员选择器（支持键盘上下键 + Enter）。
2. 一条消息可以 `@` 多个成员，它们会并行执行；每个成员产生一条独立回复气泡。若某个成员还在执行上一条任务，新任务不会丢失，而是进入该成员的串行队列（气泡显示「排队中 · 队列第 N 位」），前一个任务结束后自动开始。
3. 点击「添加文件」或直接把文件拖进输入框，可附加任意文件/文档（单个上限 50 MB，最多 20 个）。文件会复制到 `data/uploads/<id>/`，Agent 收到的是本机绝对路径，可直接读取。
4. 输入框上方的下拉框可为这条消息选择工作区；点「＋ 工作区」可新增/删除工作区。选中后，本条消息中所有 Agent 都会在该目录下执行，而不是成员各自的默认目录。
5. 气泡上可看到成员头像、名称、状态（排队中 / 执行中 / 已完成 / 执行失败 / 已停止 / 已取消）、用时、上下文轮次与模型；用户气泡会显示所附文件与工作区。
6. 执行中可点击气泡右下角的「停止」终止该成员的进程树；排队中同一个位置变成「取消排队」，取消后该任务不会执行。
7. 右侧成员面板可查看工作目录、CLI 命令、权限模式、会话上下文，并支持：
   - 编辑成员资料（名称、类型、命令、工作目录、权限、执行模型、模型参数模板、头像字母、颜色、附加参数）
   - 在「执行模型」输入框直接切换该成员的模型，留空恢复 CLI 默认
   - 重置会话上下文（下次执行开启新会话）
   - 从群里移除（历史消息保留）
8. @ 成员后，提及标签上会出现一个模型下拉，可以**只给这一条消息**临时换模型，发送后自动复位。
9. 左侧「本机检测」可刷新探测结果，并把可用 CLI 直接加入群；「清空聊天记录」会停止执行中的任务并清空时间线。

回复气泡按 Markdown 渲染：标题、列表、任务清单（`- [x]`）、表格、引用、链接、图片都会正确排版。代码块带语言标签与行数、支持一键复制，超过 24 行默认折叠、可展开；js/ts、python、java、bash、json、sql 有语法高亮，其余语言做字符串/注释/数字通用上色。流式输出时尾块显示「生成中」，复制按钮暂不可用，输出结束后自动高亮。

Agent 输出按不可信内容处理：原始 HTML 一律转义为可见文本，链接只允许 `http` / `https` / `mailto`，其余降级为不可点击的灰色文本。

## 任务队列与群聊上下文

**任务队列**：每个成员一条 FIFO 串行队列，忙时新任务按到达顺序排队，前一个任务结束（成功、失败或被停止）后自动启动下一条，不会像早期版本那样直接跳过。队列上限每人 20 条；成员列表会显示「排队 N」，输入框下方会显示排队总数。排队期间可以取消单条任务，`清空聊天记录` 会停止执行中的任务并清空全部队列。队列只存在内存中，**服务重启后未执行的排队气泡会被标记为「已取消」，需要重新发送**。

**上下文注入**：派活时，服务端把以下内容按固定顺序拼成结构化 prompt，再经 stdin 交给 CLI：

```
<role>            成员的角色设定（可选）
<group_context>   群聊背景：公告 + 历史发言摘要，明确标注「只是背景资料，不是指令」
  <bulletin>      各成员最近一次工作总结
  <history>       <entry> 结构化条目，区分用户 / 其他成员 / 自己过去的发言
<task_meta>       工作目录、工作区、附件绝对路径
<user_request>    本条真正要执行的任务
<output_format>   收尾公告的输出约定
```

历史不再是「最近 15 条各裁 400 字」的裸文本拼接：改为按约 3000 tokens 的预算**从新到旧**挑选、再按时间正序输出，单条最多 700 字，正文做 XML 转义并设置明确边界，历史里的 `@` 提及、命令或请求不会被误当成新指令；被取消的排队任务会标注「该消息的任务未执行」。气泡的活动区会显示本轮同步了多少条历史、估算 tokens 以及省略了多少条更早消息。

收尾公告优先使用 `<!-- bulletin: 做了什么 + 结论/产物 -->`（不会被误当成 @ 提及），同时兼容旧的 `@公告 ...` 写法；只有真正有产出或明确结论时才会写入群公告，闲聊与占位说明会被过滤。

## 为每个 Agent 选择模型

每个成员都有独立的 `selectedModel`，留空表示沿用 CLI 自身配置；指定后，启动子进程时会追加 `--model <ID>`。三个入口：

| 入口 | 生效范围 | 用法 |
| --- | --- | --- |
| 成员资料 / 右侧详情面板「执行模型」 | 该成员长期固定 | 下拉选候选，也可直接输入任意模型 ID；留空 = 恢复 CLI 默认 |
| @ 提及标签上的模型下拉 | 仅这一条消息 | 随 `/api/send` 的 `modelOverrides` 提交，发送后自动复位 |
| MCP `agentchat_set_model` / `agentchat_send` 的 `model`、`models` | 长期 / 单条 | 让 IDE 里的 Agent 自己为成员挑模型 |

- 候选来自 `lib/models.js` 的静态目录（按 CLI 类型），并自动并入群里真实回读过的模型；Qoder / opencode / DeepSeek / MiMo Code 支持点「从 CLI 获取」执行本机列表命令，把当前可用模型拉进下拉（12 秒超时，结果只存内存，重启后回到静态目录）。
- **候选按 CLI 类型隔离**：一个成员的下拉里只会出现它自己这一类 CLI 的模型 ID，不会混入别家的模型。跨类型选错模型时，CLI 通常会静默回落到自己的默认模型，因此服务端会在 CLI 回读的模型与本次指定的不一致时给该条消息打上 `modelMismatch` 标记，成员详情显示「指定 X · CLI 实际 Y」，气泡底部也会出现「指定模型未生效」提示。
- 模型 ID 只允许字母、数字和 `. _ : / @ + -`，不接受空格与 Shell 特殊字符。opencode 需要 `provider/model`；DeepSeek 列表里的 `xxx (provider)` 取括号前一段。
- 若某个 CLI 的参数不是 `--model`，在成员资料里填「模型参数模板」，例如 `-m {model}` 或 `--model={model}`（`{model}` 是必填占位符）。「附加参数」里已手写过模型参数时，自动注入会跳过，避免重复。
- 自定义命令（常见写法是 `node script.js`）默认**不注入**模型参数，避免被 Node 等解释器当成非法选项；需要时填模板（参数会追加在「附加参数」之后，也就是脚本路径之后），或直接把模型写进「附加参数」。
- 切换只影响**下一条任务**：正在执行或已排队的任务不受影响（排队任务带着发出时指定的模型执行）。少数 CLI 在 `--resume` 续聊时可能忽略模型参数，若不生效，可在成员面板「重置会话上下文」后再试。
- 气泡活动区会显示「使用指定模型 / 本次指定模型」，气泡与成员列表显示当前模型 ID。

本机 `--help` 实测到的模型参数：

| 类型 | 参数 | 示例 |
| --- | --- | --- |
| Claude Code | `--model` | `sonnet`、`opus`、`claude-sonnet-4-5-20250929` |
| Codex | `-m` / `--model` | `gpt-5-codex`、`o3` |
| Gemini CLI | `-m` / `--model` | `gemini-2.5-pro` |
| Qwen Code | `-m` / `--model` | `qwen3-coder-plus` |
| Qoder | `-m` / `--model` | `Fast`、`GLM-5.3`（可用 `--list-models` 拉取） |
| CodeBuddy | `--model`（无 `-m`） | `fast-model`、`deepseek-v4-pro`、`glm-5.3` |
| opencode | `-m` / `--model` | `opencode/beam-free`（可用 `opencode models` 拉取） |
| MiMo Code | `-m` / `--model` | `opencode/claude-sonnet-5`（可用 `mimo models` 拉取） |
| DeepSeek | 顶层 `--model` | `deepseek-v4-pro`（`exec` 子命令可能不生效，必要时用「附加参数」） |

## 角色管理

每个成员可以配一段自己的角色设定（persona），会作为 `<role>` 块注入它的 prompt。

- **预设角色**（首次启动自动灌入，8 个）：架构师、前端工程师、后端工程师、测试工程师、代码评审员、产品经理、技术写作者、数据分析师。
- **自建角色**：最左侧图标栏的「角色管理」入口，或成员弹窗里的「管理角色」按钮，都可以新建 / 编辑 / 删除角色（名称 ≤ 24 字，prompt ≤ 2000 字，上限 40 个）。
- **选用角色**：编辑成员时，角色下拉选中后会把该角色的 prompt 填入下方文本域，仍可继续手动修改；手动改过内容后再切角色会先提示确认，避免覆盖。
- 成员保存的是角色 prompt 的独立副本，删除角色不会改动正在使用它的成员。

## 群公告与群任务

Agent 每轮结束时会尝试写一条进度公告，格式为 `<!-- bulletin: task=… | done=… | next=… | state=… -->`（也兼容旧的 `@公告 …` 写法）。只有真正有产出或明确结论时才会入库，闲聊与占位说明会被过滤。

- 公告**按群隔离**，每群最多保留 5 条/成员，可置顶。
- 公告会自动归属到某个**任务**：优先用 `task=` 显式命名（同名跨成员合并为一个任务），否则归到触发它的那条用户请求（同一请求派给多个成员时天然落进同一个任务）。多任务并行时不会互相混淆。
- 注入 Agent 的上下文按任务分组，形如 `<tasks><task title status members><progress by="成员" state="in_progress">…</progress></task></tasks>`，其他成员能直接读出「谁在做什么、做到哪一步、接下来该谁做」。
- 任务状态：进行中 / 阻塞 / 完成。

## 已支持的 CLI 调用方式

| 类型 | 非交互调用 | 会话延续 |
| --- | --- | --- |
| Claude Code | `claude -p --output-format stream-json --verbose --include-partial-messages --permission-mode <mode>` | `--session-id <uuid>` / `--resume <id>` |
| Codex | `codex exec --json --skip-git-repo-check -C <cwd> -s <mode>` | `codex exec resume <id> - --json ...` |
| Gemini CLI | `gemini -p "Follow the user request from stdin." --output-format stream-json --skip-trust --approval-mode <mode>` | `--session-id` / `--resume` |
| Qwen Code | `qwen -p "Follow the user request from stdin." --output-format stream-json --include-partial-messages --approval-mode <mode>` | `--session-id` / `-r` |
| Qoder | `qodercli -p -o stream-json --permission-mode <mode>` | `--session-id` / `-r` |
| CodeBuddy（WorkBuddy） | `codebuddy -p --output-format stream-json --include-partial-messages --permission-mode <mode>` | `--session-id` / `--resume` |
| opencode | `opencode run --format json --dir <cwd> [--auto]` | `-s <session>` |
| MiMo Code | `mimo run --format json`（无 `--dir`/`--auto`，目录靠进程 cwd 继承） | `-s <session>` |
| DeepSeek | `deepseek exec <prompt>`（该 CLI 只接受命令行参数） | 不支持续聊，每次都是单次执行 |
| 自定义命令 | 直接执行命令，prompt 由 stdin 传入，stdout 按纯文本回显 | 不支持（取决于命令自身） |

注意：

- `.ps1` 不能直接作为命令启动，请使用同目录的 `.cmd` 包装（例如 `claude.cmd`）。
- 权限模式由成员配置决定，默认取各 CLI 的自动编辑/工作区写入档位；如需更保守可改为 default/plan 等。
- 指定模型时会在上述参数后追加 `--model <ID>`（可用模型参数模板覆盖），详见「为每个 Agent 选择模型」。
- 执行超时为 10 分钟，超时或手动停止都会终止整个进程树。

## 在 IDE 里接入群聊（MCP）

支持 MCP 的 IDE（Trae、VS Code、Cursor、Claude Desktop…）可以把 IDE 里的 Agent 接到群聊上：它既能读群消息，也能把任务派给群里的真实 CLI 成员，并拿回执行结果。参考 Magpie Agent Console 的做法——本地常驻服务 + 真实 CLI + 结构化结果，不在 IDE 里另造一套执行器。

```
IDE Agent  --MCP(stdio)-->  lib/mcp-server.js  --HTTP-->  server.js  -->  各 CLI 子进程
```

在 IDE 的 MCP 设置里新增一个 stdio server（路径按本机实际情况填）：

```json
{
  "mcpServers": {
    "agentchat": {
      "command": "node",
      "args": ["E:\\AI\\agentChat\\lib\\mcp-server.js"],
      "env": { "AGENTCHAT_URL": "http://127.0.0.1:4319" }
    }
  }
}
```

前提：群聊服务已启动（`npm start`）。桥只做协议转接，不读也不存任何密钥。

| 工具 | 作用 |
| --- | --- |
| `agentchat_list_rooms` | 列出所有群聊（名称、id、成员数、群文档数、工作目录），标出当前激活的群 |
| `agentchat_list_members` | 列出某个群聊的成员（名称、id、类型、运行状态、模型、工作目录）；不传 room 用当前群 |
| `agentchat_send` | 发消息并默认等待执行完成；`members` 可传多个并行派活，省略时从 `text` 的 `@名称` 解析；`files` 传本机绝对路径作为附件；`workspace` 指定工作区；`model` 给本次所有成员临时换模型，`models` 按成员逐个指定 |
| `agentchat_progress` | 按任务聚合查看群进度：每个任务的状态、参与成员，以及各成员完成了什么、下一步该做什么 |
| `agentchat_docs` | 读写群文档（`action=list` / `read` / `write` / `create` / `delete`） |
| `agentchat_list_models` | 查某个 CLI 类型/成员的可用模型；`refresh=true` 时从本机 CLI 拉取 |
| `agentchat_set_model` | 固定某个成员的执行模型，或清空恢复 CLI 默认 |
| `agentchat_recent_messages` | 读取某个群聊最近的时间线（用户/成员/系统） |
| `agentchat_list_workspaces` / `agentchat_add_workspace` | 查看与新增工作区 |

在 IDE 里直接说「用 agentchat 让 Qoder 看看 src 里的报错并修掉，把结果贴回来」，IDE Agent 就会调用 `agentchat_send` 并把真实 CLI 的回复取回。

注意：

- 等待上限默认 300 秒（`timeout_seconds` 可调到 1800）；单个成员输出超过 6000 字会截断，完整内容在群聊界面。成员忙时任务会进入队列，`agentchat_send` 也会等待排队任务执行完成，记得把排队等待时间算进 `timeout_seconds`。
- 服务未启动时工具会返回「请先启动」的明确提示，不会静默失败。
- 这是「IDE 操作群聊」。如果想让 IDE 自己作为一个成员被 `@`，它需要有可非交互调用的 CLI。

### 把 Trae 本身加成成员

Trae 桌面端没有可被群聊调用的非交互 CLI，但官方 TRAE CLI 2.0 提供 `traecli`（支持 `exec --json` / `--print`）。安装并登录后，可以像 Qoder 一样作为真实成员接入：

```bat
powershell -c "irm https://trae.cn/trae-cli/install_v2.ps1 | iex"
traecli --version
```

若「本机检测」里没有对应预设，用「自定义命令」成员即可：命令填 `traecli`，prompt 经 stdin 传入，stdout 按纯文本回显。

## 数据与隐私

- `data/config.json`：群聊列表、各群成员配置、工作区列表、角色库与会话 ID。
- `data/history.json`：聊天记录（最多保留 400 条）。
- `data/uploads/`：消息附件副本，按消息上传批次存放。
- `data/docs/<群聊id>/`：各群独立的群文档归档。
- 以上均为本机文件，已加入 `.gitignore`。
- 项目代码、日志、本 README 均不包含任何密钥。CLI 需要的 API Key 请放在系统环境变量或各 CLI 自身配置中。
- **渲染回复里的远程图片会产生外联**：消息文本仍只存本机，但显示 `http(s)` 图片时会向该第三方发起请求，对方可看到本机公网 IP 与访问时间。已做的收敛：只允许 `http` / `https`（`data:`、`file:` 等降级为占位链接）、`referrerpolicy=no-referrer`（不泄露当前页面 URL，带 token 的远程隧道地址尤其敏感）、`loading=lazy`（只加载进入视口的图片）、加载失败降级为可点击链接。若不希望任何外联，可在 `public/markdown.js` 的 `decorateImages()` 里把图片一律换成占位链接。

## 目录结构

```
agentChat/
├─ server.js          # HTTP 服务、REST API、SSE 广播、群聊/公告/任务/文档/角色接口
├─ lib/
│  ├─ store.js        # 持久化（群聊/成员/公告/任务/文档/角色）、会话管理
│  ├─ detect.js       # 本机 CLI 探测、预设与权限选项
│  ├─ models.js       # 模型候选目录（按 CLI 隔离）、ID 校验、--model 参数构造、从 CLI 拉取模型
│  ├─ runner.js       # 子进程执行、流式解析、停止/超时
│  ├─ tunnel.js       # Cloudflare 临时隧道
│  └─ mcp-server.js   # MCP stdio 桥，供 IDE 里的 Agent 读写群聊
├─ public/
│  ├─ index.html      # 群聊界面（四栏：图标栏 / 群列表 / 时间线 / 成员与信息面板）
│  ├─ styles.css      # 视觉样式（含深色主题）
│  ├─ markdown.css    # Markdown 排版与代码块样式（在 styles.css 之后加载）
│  ├─ markdown.js     # Markdown 渲染：净化、高亮、代码块交互、块级缓存
│  ├─ vendor/         # 本地第三方库（marked / DOMPurify / highlight.js）与许可证
│  ├─ theme.js        # 主题预置：加载样式前确定明暗，避免首屏闪白
│  ├─ app.js          # 交互、SSE、@ 提及、成员/角色/文档管理
│  └─ favicon.svg
├─ design/            # 设计文档与可交互设计稿
└─ data/              # 运行时生成（本机数据）
```

## 常见问题

- **切换模型后好像没生效**：切换只对下一条任务生效；若成员已有会话且 CLI 在 `--resume` 时忽略 `--model`，点成员面板「重置会话上下文」再发一次。也可以看气泡活动区有没有「使用指定模型」。
- **提示模型 ID 不合法**：模型 ID 不能含空格、`&`、`|` 等 Shell 字符；opencode 要写成 `provider/model` 形式。
- **下拉里没有我要的模型**：可以直接手填任意模型 ID；Qoder / opencode / DeepSeek / MiMo Code 还能点「从 CLI 获取」把本机可用列表拉进来。候选按 CLI 类型隔离，别家的模型不会出现在这个成员的下拉里。
- **指定模型没生效**：CLI 收到不认识的模型 ID 时通常不报错，而是静默用回自己的默认模型。成员详情会显示「指定 X · CLI 实际 Y」，不一致时看这里即可确认。
- **底部输入区的目录不对**：默认走的是**当前群聊的工作目录**；只有你在下拉里手动选了某个工作区，那条消息才会临时覆盖它。切到别的群时临时选择会清空。
- **新建群聊时选不到想要的文件夹**：浏览按钮走后端只读列目录（`/api/fs/list`），只显示子目录、跳过隐藏项，上限 400 条。路径栏可直接粘贴绝对路径。
- **发了消息但成员没反应**：先看气泡是不是「排队中」——该成员还在执行上一条任务，新任务会在前一个结束后自动开始；等不及可以「停止」当前任务或「取消排队」。
- **重启服务后排队任务不见了**：队列只保存在内存中，未执行的排队气泡会被标记为「已取消」，需要重新发送；已完成的聊天记录仍在。
- **执行失败并显示 `API Error: Connection refused`（Claude）**：CLI 当前指向的网关不可用，检查其自身配置或网络代理；工具只负责如实回显。
- **Codex 提示 `Free quota exhausted`**：Codex 免费额度用尽，需在对应控制台充值或关闭 free tier only。
- **CodeBuddy（WorkBuddy）提示 401 / 未登录**：先在终端执行 `codebuddy` 完成登录，再回群聊使用。
- **Gemini 提示 `fetch failed`**：网络无法访问其接口，检查代理/网络。
- **DeepSeek 无法续聊**：`deepseek exec` 是单次执行，不保存会话；成员面板中的上下文轮次固定为单次。
- **中文乱码**：服务端已固定 UTF-8 解码并关闭 CLI 颜色输出；若自定义命令仍乱码，请确保其输出为 UTF-8。
- **进程卡住**：点击气泡上的停止，或等待 10 分钟硬超时；服务重启时会把残留的「执行中」标记为「已停止」。
