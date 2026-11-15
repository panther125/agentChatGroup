# 同工作区并发治理 · 设计文档

对应「可完善功能」清单第 6 项。设计稿：[workspace-lock-mockup.html](./workspace-lock-mockup.html)（浏览器直接打开，右上角可切深浅色）。

状态：**待批准**。批准后再写实现代码。

## 1. 问题

队列是**按成员**串行的，跨成员完全并行：

- `server.js:44` `memberQueues = new Map()`，key 是 memberId；`server.js:1155` 只判断 `runner.isBusy(member.id)`。
- `server.js:746` `const activeCwd = userMessage.workspace?.path || member.cwd || ROOT`。
- `lib/runner.js:346` 只保证「同一成员同时只有一个子进程」。

于是：`@Claude @Qwen` 两个成员，默认 cwd 都是同一个项目目录 → 两个子进程同时在同一棵文件树里读写。没有任何锁、串行选项或冲突提示。典型后果是后写的覆盖先写的、`git index.lock` 争用、一个 Agent 读到另一个改了一半的文件。

新成员默认 `cwd = ROOT`（`lib/store.js:107`），所以**什么都不配置的新用户，第一次 @ 两个成员就会踩到**。

## 2. 已确认决策

| # | 决策 | 选择 | 接受的成本 |
| --- | --- | --- | --- |
| 1 | 默认行为 | **同一工作区默认串行** | 只读任务（审查、分析）也要排队，多成员协作的并行速度优势在默认态消失 |
| 2 | 逃生阀 | **每条消息可勾「允许并行」** | 勾选后踩文件风险回到现状，由用户自己承担；开关是一次性的，发送后自动复位 |
| 3 | 锁粒度 | **父子目录也算冲突** | 配了嵌套 cwd（`E:\AI` 与 `E:\AI\agentChat`）时会被过度串行 |
| 4 | 事后冲突检测 | **不做** | 逃生阀并行时真的踩了文件，系统不会事后告诉你；靠串行从源头避免 |

## 3. 核心模型

### 3.1 占用表，而不是互斥锁

不新增需要手动加锁/解锁的数据结构。**直接复用 `runner.active`**：每个正在执行的 run 记下它真实的 cwd，占用情况由「当前有哪些 active run」推导出来。

```
runner.start()  → run.cwd = invocation.cwd   （spawn 实际使用的目录）
runner.finish() → this.active.delete(run.id) （已有逻辑，无需改动）
```

这样做的理由：`finish()` 已经覆盖了正常结束、spawn 失败、超时、手动停止、强制结束全部路径，占用会随 run 消失自动释放，**不存在忘记解锁或幽灵锁**。清空聊天（`stopAll`）、服务重启（`interruptStaleRuns`）也自然一致。

新增只读查询：`runner.activeRuns()` 返回 `[{ id, memberId, memberName, cwd }]`。

### 3.2 路径规范化与冲突判定

```
norm(p) = path.resolve(p).replace(/\//g, '\\').toLowerCase()   // Windows 大小写不敏感
conflict(a, b) = a === b || a.startsWith(b + '\\') || b.startsWith(a + '\\')
```

按**路径段边界**判断祖先关系，避免 `E:\AI` 误匹配 `E:\AI2`。规范化统一处理大小写、正反斜杠、尾斜杠、相对路径。

### 3.3 串行 / 并行语义

| 任务类型 | 启动前检查占用 | 启动后是否占用目录 |
| --- | --- | --- |
| 串行（默认） | 检查，有冲突就排队 | 占用 |
| 并行（勾选逃生阀） | **不检查**，立即启动 | **仍然占用** |

关键点：并行任务虽然自己不等别人，但它确实在写文件，所以**后来的串行任务必须等它结束**。两个并行任务之间互不等待（这正是用户勾选的意图）。

### 3.4 调度器改造

保留现有 per-member FIFO 队列（复用队列位置、取消排队、队列上限 20 的全部逻辑与 UI），只把「消费队列」从单成员改成全局：

```
drainQueue(memberId)  →  drainQueues()
```

原因：一个 run 结束释放的是**工作区**，被解锁的可能是**别的成员**的队头。现有 `onEnd` 只调 `drainQueue(member.id)`（`server.js:844`），必须改成全局扫描。

```
drainQueues():
  循环直到本轮没有任何任务被启动:
    遍历每个成员队列:
      成员忙 → 跳过（队头阻塞是正确的：同一成员的会话有顺序依赖）
      队头 job 的工作区有冲突且非并行 → 更新 queueReason，跳过
      否则 → 出队并 startAgentRun
```

同步顺序遍历 + `startAgentRun` 内同步 spawn，保证同一轮里先启动的 run 立刻对后面的判定可见，不会两个任务同时抢到同一目录。

### 3.5 消除 cwd 计算的分歧

现在 cwd 在两处各算一次：`server.js:746`（用于提示词里的任务元信息）和 `lib/runner.js:55-56`（用于 spawn，带存在性回退）。调度器要预判 cwd，就必须和最终 spawn 用的目录一致。

做法：在 `server.js` 抽出唯一的 `resolveCwd(member, userMessage)`，调度器与 `startAgentRun` 都用它，并把结果作为 `cwdOverride` 传下去。`buildInvocation` 的存在性校验保留（目录可能在排队期间被删）。

**已知 race**：若目录在「调度判定」与「spawn」之间被删，`buildInvocation` 会回退到 `member.cwd`，与预判路径不同。占用表记录的是 `invocation.cwd`（真实值），所以占用始终准确，只是这一次判定用错了路径。概率极低，不做额外处理，记录在案。

## 4. 数据结构改动

### 4.1 消息新增字段（`lib/store.js` 无需改，消息是自由 JSON）

| 字段 | 类型 | 含义 |
| --- | --- | --- |
| `allowParallel` | boolean | 本条消息是否忽略工作区串行锁，来自 composer 开关 |
| `queueReason` | `'member'` \| `'workspace'` | 排队原因，决定气泡文案 |
| `queueBlockedBy` | string | 占用该目录的成员名（`queueReason === 'workspace'` 时有值） |
| `queueWorkspace` | string | 等待的工作区名或目录 basename |

`allowParallel` 存在 **userMessage** 上并透传给 job，这样历史回放时也能看出这条消息当初是并行发的。

### 4.2 服务端内存态

只新增 `runner.active` 里每个 run 的 `cwd` 字段。**不新增锁表、不新增持久化**。重启后占用自然清空，与现有 `interruptStaleRuns()`（running→stopped、queued→cancelled）一致。

## 5. UI 规格

### 5.1 composer 新增「允许并行」开关

位置：`public/index.html:106` 的 `＋ 工作区` 之后，沿用现有 `.tool-chip` 样式。

| 状态 | 外观 | 文案 |
| --- | --- | --- |
| 默认（关） | 与其他 tool-chip 一致的中性灰 | `允许并行` |
| 勾选（开） | **琥珀色警示底**（`--amber-soft` / `--amber`），`aria-pressed="true"` | `允许并行` |

- `title`：`本条消息忽略工作区串行锁。多个成员同时改同一目录可能互相覆盖文件。`
- 开启时 `composer-bar` 的 hint 区追加一句警示：`⚠ 本条消息将并行执行，可能互相覆盖文件`。
- **发送后自动复位为关**。理由：这是危险开关，粘住会让用户误以为后续消息一直并行。一次性逃生阀摩擦最小且不会误伤。
- 只 @ 一个成员时也可用（可能与另一条消息的 run 冲突）。

### 5.2 排队气泡区分原因

现状（`public/app.js:905`）只有一句 `排队中 · 队列第 N 位，前面的任务结束后自动开始`。改为按 `queueReason` 分支：

| queueReason | 气泡提示文案 |
| --- | --- |
| `member`（现状） | `排队中 · 队列第 N 位，前面的任务结束后自动开始` |
| `workspace`（新增） | `等待工作区「agentChat」· Claude Code 正在该目录执行` |

footer 保持现状：`队列第 N 位 · 已等待 12s` + `取消排队` 按钮。状态 chip 仍是 `排队中`，不新增状态值（避免影响 `statusChip`、`interruptStaleRuns`、历史回放）。

`queueReason` 变化时才广播 `message:update`，避免每次 drain 都刷全部排队气泡。

### 5.3 不做的事

- 不新增全局设置项、不新增成员级「只读」标记（决策 2 已选一次性消息级开关）。
- 不新增工作区占用面板 / 锁可视化。占用信息只在排队气泡上按需出现。
- 不做事后 git 快照比对（决策 4）。

## 6. 改动清单

| 文件 | 改动 |
| --- | --- |
| `lib/runner.js` | run 对象记 `cwd`；新增 `activeRuns()` 只读查询。约 10 行 |
| `server.js` | 抽 `resolveCwd()`；新增 `normPath()` / `findWorkspaceBlocker()`；`drainQueue(memberId)` → `drainQueues()`；`enqueueRun` 带 `allowParallel`；`/api/send` 读 `body.allowParallel`；`onEnd` 与 catch 分支改调全局 drain；排队原因写回与广播 |
| `public/index.html` | composer-tools 加一个 `#parallelBtn` |
| `public/app.js` | 开关状态与复位、发送时带 `allowParallel`、排队气泡按 `queueReason` 分支、警示 hint |
| `public/styles.css` | `.tool-chip.on` 琥珀警示态 + 排队提示的工作区图标样式。**注意：另一会话可能仍在编辑此文件，改前重读；若冲突则独立成 `workspace.css`** |
| `lib/store.js` | **不改**（消息是自由 JSON，新字段直接透传） |
| `README.md` | 「任务队列与群聊上下文」一节补工作区串行规则与「允许并行」开关；「数据与隐私」不涉及 |

## 7. 验证矩阵

必须覆盖「什么都不配置的新用户路径」——本缺陷的根因路径正是默认态（新成员 cwd 都是 ROOT）。

**默认态**
- 0 成员空态不受影响；添加两个成员（cwd 都默认 ROOT）→ @ 两个 → 第一个执行中、第二个 `等待工作区`，第一个结束后自动开始。
- 不勾任何开关，单成员单消息 → 行为与现状完全一致。

**显式**
- 选同一工作区 @ 两个成员 → 串行。
- 选两个不同工作区分别发消息 → 并行（互不阻塞）。
- 勾「允许并行」@ 两个成员 → 两个立即执行；此时再发一条串行消息 → 等两个都结束。
- 开关发送后自动复位；警示 hint 随开关出现/消失。

**边界**
- 父子目录（`E:\AI` 与 `E:\AI\agentChat`）→ 互相阻塞；`E:\AI` 与 `E:\AI2` → 不阻塞。
- 大小写 / 正反斜杠 / 尾斜杠差异的同一路径 → 视为同一目录。
- 排队期间工作区目录被删 → 沿用现有 `workspaceFallback` 回退，不报错。
- 队列满（20 条）→ 沿用现有系统消息提示。
- 取消排队 / 停止执行中任务 / 清空聊天 / 移除成员 → 占用正确释放，后续任务能启动，无幽灵锁。
- 10 分钟超时强杀 → 占用释放。
- 服务重启 → running→stopped、queued→cancelled，占用清空。

**其他对象**
- 轮询降级模式下排队原因与位置正确刷新。
- 刷新后历史回放：queued 气泡文案正确、`allowParallel` 消息可辨识。
- 深色主题下琥珀警示态与排队提示对比度正常。
- 用户蓝底气泡不受影响（排队提示只出现在 agent 气泡）。

验证方式：沿用第 4 项的做法——`tmp/mock-app-server.mjs` 提供脚本化假接口，跑**真实 app.js + 真实 server.js 调度逻辑**，避免触发真实 CLI 与污染真实数据；配合浏览器 DOM / 计算样式断言（此环境截图不可用）。服务端调度逻辑另用 node 脚本直接驱动 `drainQueues()` 做纯逻辑断言。

## 8. 设计稿自检

在 1440×1000 视口下对设计稿做了计算样式断言（此环境截图不可用），深浅色各一轮：

- 无横向溢出；5 个章节 / 8 个展台 / 13 个气泡全部有内容；两张对照表无溢出。
- 锁图标开合随开关正确切换（关=闭合可见、开=张开可见）。
- 「允许并行」chip、composer 边框、用户气泡「本条允许并行」标记、工作区排队提示在深浅色下都是琥珀警示色。
- 对比度（含半透明背景合成后计算）：工作区排队提示 5.02 / 10.11，琥珀 chip 4.84 / 9.13，排队状态 chip 4.57 / 8.95，执行中 chip 6.07 / 8.09，正文气泡 17.74 / 14.36。
- 修掉两处深色优先级覆盖：`:root[data-theme="dark"] .tool-chip` 与 `.composer.focus` 的特异性高于 `.tool-chip.on` / `.composer.parallel-on`，必须显式重申深色态。**实现时同样要注意这两处。**
- 沿用现状的 `.pending-hint`（`--faint`）浅色对比度 2.58，低于 AA。这是 app 既有样式，本方案不改它；新增的工作区提示用 `--amber`，达标。

## 9. 风险与取舍记录

- **默认态变慢**：这是决策 1 明确接受的成本。多成员同目录协作从「同时跑」变成「排队跑」，总耗时约等于各任务耗时之和。逃生阀是唯一的并行入口。
- **过度串行**：决策 3 的父子目录规则会让嵌套 cwd 配置互相阻塞。若实际使用中觉得太保守，最小改动是把 `conflict()` 退化为 `a === b`（一行）。
- **并行时踩文件无事后提示**：决策 4 明确不做检测。勾选逃生阀即表示接受该风险，UI 上用琥珀警示 + hint 文案把风险说清楚。
- **与另一会话的并发编辑**：队列/上下文治理是另一会话刚落的代码，本方案刻意复用而非重写其队列结构，把改动集中在 drain 的调度维度上。`styles.css` 若仍被占用则独立成 `workspace.css`。