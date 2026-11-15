# agentChatGroup · Agent 群聊（本地版）

把本机已安装的 CLI Agent（Claude Code / Codex / Gemini CLI / Qwen Code / Qoder / CodeBuddy / opencode / DeepSeek / 自定义命令）拉进一个群聊。用 `@` 派活，被点名的 Agent 会以真实子进程执行任务，过程与结果通过 SSE 实时流式回显；每个成员独立保存会话上下文。

- 零 npm 依赖：Node.js 原生 http + SSE + 原生前端，无需安装依赖或构建。
- 仅监听 `127.0.0.1`，消息与配置只存本机。
- 聊天内容一律通过 **stdin** 传给 CLI，避免 Windows 命令行转义与中文编码问题。
- 支持在消息里附加文件，以及为消息选择/新增工作区。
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
2. 一条消息可以 `@` 多个成员，它们会并行执行；每个成员产生一条独立回复气泡。
3. 点击「添加文件」或直接把文件拖进输入框，可附加任意文件/文档（单个上限 50 MB，最多 20 个）。文件会复制到 `data/uploads/<id>/`，Agent 收到的是本机绝对路径，可直接读取。
4. 输入框上方的下拉框可为这条消息选择工作区；点「＋ 工作区」可新增/删除工作区。选中后，本条消息中所有 Agent 都会在该目录下执行，而不是成员各自的默认目录。
5. 气泡上可看到成员头像、名称、状态（执行中 / 已完成 / 执行失败 / 已停止）、用时、上下文轮次与模型；用户气泡会显示所附文件与工作区。
6. 执行中可点击气泡右下角的「停止」终止该成员的进程树。
7. 右侧成员面板可查看工作目录、CLI 命令、权限模式、会话上下文，并支持：
   - 编辑成员资料（名称、类型、命令、工作目录、权限、头像字母、颜色、附加参数）
   - 重置会话上下文（下次执行开启新会话）
   - 从群里移除（历史消息保留）
8. 左侧「本机检测」可刷新探测结果，并把可用 CLI 直接加入群；「清空聊天记录」会停止执行中的任务并清空时间线。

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
| DeepSeek | `deepseek exec <prompt>`（该 CLI 只接受命令行参数） | 不支持续聊，每次都是单次执行 |
| 自定义命令 | 直接执行命令，prompt 由 stdin 传入，stdout 按纯文本回显 | 不支持（取决于命令自身） |

注意：

- `.ps1` 不能直接作为命令启动，请使用同目录的 `.cmd` 包装（例如 `claude.cmd`）。
- 权限模式由成员配置决定，默认取各 CLI 的自动编辑/工作区写入档位；如需更保守可改为 default/plan 等。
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
| `agentchat_list_members` | 列出成员：名称、id、类型、是否执行中、工作目录 |
| `agentchat_send` | 发消息并默认等待执行完成；`members` 可传多个并行派活，省略时从 `text` 的 `@名称` 解析；`files` 传本机绝对路径作为附件；`workspace` 指定工作区 |
| `agentchat_recent_messages` | 读取最近时间线（用户/成员/系统） |
| `agentchat_list_workspaces` / `agentchat_add_workspace` | 查看与新增工作区 |

在 IDE 里直接说「用 agentchat 让 Qoder 看看 src 里的报错并修掉，把结果贴回来」，IDE Agent 就会调用 `agentchat_send` 并把真实 CLI 的回复取回。

注意：

- 等待上限默认 300 秒（`timeout_seconds` 可调到 1800）；单个成员输出超过 6000 字会截断，完整内容在群聊界面。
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

- `data/config.json`：成员配置、工作区列表与会话 ID。
- `data/history.json`：聊天记录（最多保留 400 条）。
- `data/uploads/`：消息附件副本，按消息上传批次存放。
- 以上均为本机文件，已加入 `.gitignore`。
- 项目代码、日志、本 README 均不包含任何密钥。CLI 需要的 API Key 请放在系统环境变量或各 CLI 自身配置中。

## 目录结构

```
agentChat/
├─ server.js          # HTTP 服务、REST API、SSE 广播
├─ lib/
│  ├─ store.js        # 配置/历史持久化、成员 CRUD、会话管理
│  ├─ detect.js       # 本机 CLI 探测、预设与权限选项
│  ├─ runner.js       # 子进程执行、流式解析、停止/超时
│  └─ mcp-server.js   # MCP stdio 桥，供 IDE 里的 Agent 读写群聊
├─ public/
│  ├─ index.html      # 群聊界面
│  ├─ styles.css      # 视觉样式（含深色主题）
│  ├─ theme.js        # 主题预置：加载样式前确定明暗，避免首屏闪白
│  ├─ app.js          # 交互、SSE、@ 提及、成员管理
│  └─ favicon.svg
└─ data/              # 运行时生成（本机数据）
```

## 常见问题

- **执行失败并显示 `API Error: Connection refused`（Claude）**：CLI 当前指向的网关不可用，检查其自身配置或网络代理；工具只负责如实回显。
- **Codex 提示 `Free quota exhausted`**：Codex 免费额度用尽，需在对应控制台充值或关闭 free tier only。
- **CodeBuddy（WorkBuddy）提示 401 / 未登录**：先在终端执行 `codebuddy` 完成登录，再回群聊使用。
- **Gemini 提示 `fetch failed`**：网络无法访问其接口，检查代理/网络。
- **DeepSeek 无法续聊**：`deepseek exec` 是单次执行，不保存会话；成员面板中的上下文轮次固定为单次。
- **中文乱码**：服务端已固定 UTF-8 解码并关闭 CLI 颜色输出；若自定义命令仍乱码，请确保其输出为 UTF-8。
- **进程卡住**：点击气泡上的停止，或等待 10 分钟硬超时；服务重启时会把残留的「执行中」标记为「已停止」。
