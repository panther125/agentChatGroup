# 多群聊 · 设计文档

新增「新建群聊」并把「清空群聊」补完整。设计稿：[groups-mockup.html](./groups-mockup.html)（浏览器直接打开，右上角可切深浅色）。

状态：**待批准**。批准后再写实现代码。

## 1. 现状与问题

当前是**硬编码单群**：

- `lib/store.js:45` `config = { members, workspaces, bulletin, tasks, settings }` —— 全局一份。
- `lib/store.js:46` `history = { messages }` —— 全局一份，上限 400 条。
- `public/index.html:30` 群名硬编码「Agent 群聊」，侧栏没有群列表。
- 8 个 MCP 工具全部隐含「当前唯一群」。

**清空已存在但不完整**：`server.js:1345` 的 `/api/clear` 只做 `runner.stopAll()` + 清队列 + `store.clearMessages()`。**群公告、任务、成员会话上下文全部残留**——清空后下次派活，`buildGroupContext` 仍会把旧公告注入 prompt，Agent 也仍带着旧会话记忆。这是个现存缺陷，本次一并修掉。

因为「清空」已经存在，「新建群聊」要与它成为两件不同的事，就必须是**多群并存**。

## 2. 已确认决策

| # | 决策 | 选择 | 接受的成本 |
| --- | --- | --- | --- |
| 1 | 新建语义 | **多群并存可切换** | 数据层按群分片，store / server / app / MCP 全部要动，是本次最大改动面 |
| 2 | 成员归属 | **每群独立成员，新建时默认复制当前群配置** | 同一 CLI 在 N 个群有 N 份配置，改一处不会同步到其他群 |
| 3 | 隔离范围 | **工作区全局共享，公告 + 任务 + 历史按群隔离** | 删一个工作区会影响所有群的下拉框 |
| 4 | 清空范围 | **消息 + 公告 + 任务 + 会话上下文**（成员配置与工作区保留） | Agent 彻底失忆，长任务的上下文积累一次性归零 |

## 3. 数据模型

### 3.1 分片后的形状

```
data/config.json
{
  version: 2,
  groups: [
    { id, name, createdAt, updatedAt,
      members: [...],      // 每群独立，含各自的 sessionId / turns
      bulletin: [...],     // 每群独立
      tasks: [...] }       // 每群独立
  ],
  activeGroupId,
  workspaces: [...],       // 全局：本机目录簿，与话题无关
  settings: { userName }   // 全局
}

data/history/<groupId>.json
{ messages: [...] }        // 每群独立，各上限 400 条
```

**历史按群分文件**，而不是单文件里塞 N 个数组。理由：流式写入只触碰当前群的文件，不会每 250ms 重写所有群；删群 = 删一个文件；清空 = 重写一个文件。

`saveHistoryLater` 的单个 `_saveTimer` 改成 `Map<groupId, timer>`，各群独立防抖。

### 3.2 容量

每群 `MAX_MESSAGES = 400`、`MAX_TEXT = 160_000` 不变，新增 `MAX_GROUPS = 20`。磁盘占用随群数线性增长，README 要写清。群数达上限时新建按钮禁用并提示。

## 4. 迁移与备份

用户有真实数据（`data/config.json`、`data/history.json`），迁移**必须可回退**。

`load()` 检测到 v1（有 `members` 数组、无 `groups`）时：

1. 先写一次性备份：`data/config.v1.bak.json`、`data/history.v1.bak.json`（仅在备份不存在时写，避免二次启动覆盖）。
2. 建默认群 `{ name: 'Agent 群聊', members: 原 members, bulletin: 原 bulletin, tasks: 原 tasks }`，`activeGroupId` 指向它。
3. `workspaces` / `settings` 原样留在全局。
4. 原 `data/history.json` 的消息写入 `data/history/<默认群id>.json`，原文件重命名为 `data/history.v1.bak.json`。
5. 写 v2 config。

v2 已存在时直接按新结构加载，不重复迁移。备份文件落在 `data/`，已被 `.gitignore` 覆盖。

**验证迁移必须用真实数据的副本**，不能拿用户的活文件试。

## 5. Store 改造策略：ID 索引保住签名

群-scoped 的朴素做法是给每个方法加 `groupId` 参数，但那会波及上百个调用点，而且**有并发陷阱**：A 群的任务在你切到 B 群后结束，回写时若按「当前活动群」找消息就会写错地方。

所以分两类处理：

**① 按 ID 查找的方法 —— 签名完全不变**，内部经全局索引定位所属群：

```
_memberGroup: Map<memberId, groupId>
_msgGroup:    Map<messageId, groupId>
```

覆盖 `member / setMemberModel / setMemberSelectedModel / updateMember / removeMember / resetSession / setSession / bumpTurn / message / appendText / patchMessage`。这些是热路径（每个 delta 都调 `appendText`），索引避免遍历所有群。

公告与任务是冷路径，`task(id) / removeTask / updateBulletin / removeBulletinEntry` 直接扫 ≤20 个群即可，不建索引，少两份要维护的状态。

**② 集合类方法 —— 显式加 groupId**：

`members(gid) / messages(gid) / bulletin(gid) / tasks(gid) / tasksWithProgress(gid) / addMember(gid, input) / addMessage(gid, msg) / clearMessages(gid) / addBulletin(gid, ...) / setBulletin(gid, ...) / removeBulletin(gid, memberId) / clearBulletin(gid)`

**③ 全局方法 —— 不动**：`workspaces / workspace / addWorkspace / updateWorkspace / removeWorkspace / setSetting`。

**④ 新增群 CRUD**：

| 方法 | 行为 |
| --- | --- |
| `groups()` / `group(id)` / `activeGroupId()` / `setActiveGroup(id)` | 读与切换 |
| `createGroup({ name, copyFrom })` | 建群；`copyFrom` 给定时深拷贝成员配置，**新 UUID、`sessionId=null`、`turns=0`**；公告/任务/历史一律为空 |
| `renameGroup(id, name)` | 改名，`updatedAt` 刷新 |
| `removeGroup(id)` | 拒绝删最后一个；删配置分片 + 历史文件 + 索引条目 |
| `clearGroup(id)` | 清消息 + 公告 + 任务，并把该群所有成员 `sessionId=null / turns=0`；**成员配置保留** |
| `groupSummary(id)` | `{ id, name, memberCount, messageCount, bulletinCount, updatedAt }`，执行中/排队数由 server 补 |

索引在 `load()` 时重建，在 add / remove / clear / 迁移时同步维护。

## 6. 并发与调度

**核心决策：切换群不影响正在执行的任务。** 任务继续在原群跑完，结果写回原群；你切回去能看到完整进度。

- `memberQueues` 以 memberId 为键。复制成员时生成**新 UUID**，所以各群成员 ID 天然不冲突，**队列结构无需改动**，按群隔离是自动的。
- `drainQueue(memberId)` 保持按成员消费，不改。
- `runner` 的 run 对象新增 `groupId`；新增 `stopGroup(groupId)` 与 `activeRuns()`。`byMember` 仍以 memberId 为键，天然隔离。
- `/api/clear` 与删群必须用 `stopGroup`，**不能用 `stopAll`**——否则会误杀其他群正在跑的任务。服务进程退出时的 `stopAll` 保持全局。
- 上下文注入（`buildGroupContext` / 历史挑选 / 公告）全部按消息所属群取，不取活动群。

> 与待批准的「工作区串行锁」方案兼容：那个方案把占用表挂在 `runner.active` 的真实 cwd 上，与群无关。跨群同目录本来就该互斥，两个特性叠加语义正确。

## 7. SSE 按群过滤（本次最关键的正确性点）

现有前端处理器**无条件应用**服务端推送，多群下会直接串群：

- `app.js:283` `member:update` 带 `members` 数组时**整体替换** `state.members` → B 群的成员列表会覆盖 A 群。
- `app.js:276` `message:update` 对未知消息 `state.messages.push(message)` → 别群的消息会插进当前时间线。
- `app.js:305` `chat:cleared` 无条件清空 → 清 B 群会把 A 群界面也清掉。

改法：**所有事件带 `groupId`，前端每个处理器先比对 `state.groupId`，不符就丢弃。**

| 事件 | groupId 来源 | 非当前群时 |
| --- | --- | --- |
| `message:new` / `delta` / `activity` / `update` | 消息索引 | 丢弃 |
| `member:update` | 成员索引 | 丢弃 |
| `bulletin:update` / `tasks:update` | 公告/任务所属群 | 丢弃 |
| `chat:cleared` | 被清的群 | 丢弃 |
| `groups:update`（新增） | 无 | **总是应用**，刷新侧栏群列表与角标 |
| `group:activated`（新增） | 新活动群 | **总是应用**，重新 bootstrap 并切界面 |
| `hello` / `model:catalog` | 无（全局） | 总是应用 |

`groups:update` 只在**执行中/排队数量变化**时发（任务启动、结束、入队、出队），不是每个 delta 都发，避免流式期间刷屏。

**轮询降级**：`startPolling` 的 tick（`app.js:324`）现在只 upsert 不删除，切群后旧群消息会残留。改为 tick 里比对 `data.activeGroupId !== state.groupId` 时走完整重置。现有那句 `if (data.messages.length < state.messages.length) renderTimeline()` 的清空探测 hack 一并换成按群 ID 判断。

## 8. API 改动

大多数端点**不用改**——它们按 ID 操作，索引会自动定位到正确的群。需要动的：

| 端点 | 改动 |
| --- | --- |
| `GET /api/bootstrap` | 返回活动群的 members/messages/bulletin/tasks，外加 `groups[]` 摘要与 `activeGroupId` |
| `POST /api/send` | 接受 `groupId`（默认活动群），从**该群**成员解析 targets；**不改 activeGroupId** |
| `POST /api/members` | 接受 `groupId`（默认活动群） |
| 本机检测加入群 | 接受 `groupId` |
| `GET /api/bulletin`、`GET /api/tasks`、`DELETE /api/bulletin` | 接受 `groupId`（默认活动群） |
| `POST /api/clear` | 接受 `groupId`（默认活动群），改用 `stopGroup` + `clearGroup` |
| 成员 CRUD / 停止 / 取消排队 / 公告条目增删改 / 工作区全部 | **不变**（按 ID 或全局） |

新增：

```
GET    /api/groups                 群列表 + 摘要（含执行中/排队数）
POST   /api/groups                 { name, copyFrom } 建群
PATCH  /api/groups/:id             { name } 改名
DELETE /api/groups/:id             删群（最后一个拒绝）
POST   /api/groups/:id/activate    切换活动群，持久化
```

`groupId` 一律校验存在性，不存在返回 404 而不是静默落到活动群——避免 MCP 传错群名时把任务派到错误的群。

## 9. MCP 改动

新增 3 个工具：`agentchat_list_groups`、`agentchat_create_group`、`agentchat_switch_group`。

现有 8 个工具全部新增可选 `group` 参数（接受群 ID 或群名），省略时用活动群。

**关键区分**：`group` 参数只**限定本次操作的作用域**，不改 `activeGroupId`，不会把用户正在看的界面拽走。只有显式调 `agentchat_switch_group` 才切换 UI。

群名允许重复，所以按名字解析遇到歧义时**返回明确错误并列出候选 ID**，不猜。

## 10. UI 规格

### 10.1 侧栏

在 brand 与 group-overview 之间插入「群聊」块：

```
brand
群聊            ＋ 新建      ← 新增，列表 max-height 186px / min-height 124px 可滚
  ▸ 修 runner bug      ●2    ← 当前群：左侧 accent 竖条 + 浅底
    写博客素材         ⏳1    ← ●N 执行中 / ⏳N 排队中
    周报汇总
group-overview                 ← 群名改为动态，统计当前群
群成员（grow）
本机检测
side-foot：清空群聊 · 删除群聊 + privacy
```

- 群行 hover 出现改名 / 删除两个图标按钮，复用 `.member-row .m-actions` 的样式与交互。
- 当前群高亮复用 `.member-row.active` 的 `inset 3px 0 0 var(--accent)`。
- 角标：执行中用 accent 蓝点 + 数字，排队用琥珀。两者都为 0 时不显示。
- 群列表 `max-height:186px`（3 行整）/ `min-height:124px`（2 行），`.side-block.groups{flex:0 1 auto}` 允许收缩：空间够时 3 行，紧张时退到 2 行，把高度让给成员列表和页脚。两块各自滚动。
- **群行内部标记必须用块级**：`div.meta > div.m-name + div.m-sub`，与 `app.js:568-575` 一致。`.m-name`/`.m-sub` 的 `overflow:hidden + text-overflow:ellipsis` 对内联元素无效——写成 `span` 会导致窄行换行撑高、宽行溢出撑宽（实测行高 44/62.8 混杂 + 群列表横向滚动）。
- `side-foot` 的「清空聊天记录」改名「清空群聊」，旁边加「删除群聊」（红色 link-btn）。只剩一个群时删除按钮禁用并 title 说明。

### 10.2 聊天头

`<h1>` 从硬编码「Agent 群聊」改为当前群名，`GROUP` 标签保留。副标题不变。

### 10.3 三个弹窗（复用现有 `.modal-scrim` / `.modal` / `.field` / `.btn` 基建）

**新建群聊**：群名输入（默认「群聊 N」）+ 单选「复制当前群成员(N)」/「空白群，稍后自己添加」+ 选中复制时列出将复制的成员（头像、名称、模型）。明确标注「会话上下文清零，历史与公告不复制」。

**清空群聊**：替换现在的原生 `window.confirm`。列出**将被删除的具体数量**——N 条聊天记录、N 条群公告 / N 个任务、N 个成员的会话上下文；提示执行中的 N 个任务会被停止；写明「成员配置与工作区保留」「此操作不可恢复」。危险操作用红色实心主按钮 **`.btn.danger-solid`（新增类）**。

> 不要重定义现有的 `.btn.danger`——`styles.css:546` 那是红字描边样式（`color:var(--red); border-color:#f0d3d3`），改成红底白字会波及 app 里所有既有危险按钮（如移除成员）。实心渐变用 `#dc2626 → #b91c1c`，白字对比度 4.83 / 6.47；起点若用 `#ef4444` 只有 3.76，不达 AA。

**删除群聊**：列出该群成员数、消息数，写明「成员配置一并删除」「不可恢复」，红色主按钮。

### 10.4 空态分支（默认路径）

新建空白群时 `members.length === 0`，现有空态文案「在下方输入框用 @ 点名成员」是错的——根本没人可点。改为「这个群还没有成员」+ 引导按钮「从本机检测添加」/「手动添加成员」，示例 chips 隐藏。发送时若 mentions 为空且群无成员，给明确提示而不是静默失败。

### 10.5 切群时的前端重置

`state.messages = []`、`refs.clear()`、清所有 paint 定时器（复用 `renderTimeline` 里已有的清理逻辑）、`state.selectedId = null`。

- **mentions 自动清理**：`commitMembers()`（`app.js:375`）已经会剔除不存在的成员 ID，而各群成员 UUID 不同，所以切群后旧提及自动失效，无需额外代码。
- 输入框草稿、附件、工作区选择**保留**（附件在 `data/uploads/`，与群无关；工作区是全局的）。

## 11. 改动清单

| 文件 | 改动 | 量级 |
| --- | --- | --- |
| `lib/store.js` | 分片数据模型、ID 索引、群 CRUD、`clearGroup`、按群历史文件与防抖、v1 迁移 + 备份 | **大**，核心重写 |
| `server.js` | 所有 sendEvent 带 groupId、`broadcastMembers(gid)`、`stopGroup` 接入 clear/删群、bootstrap 扩展、5 个群端点、send/members/bulletin/tasks 的 groupId、上下文注入按群 | **大** |
| `lib/runner.js` | run 记 `groupId`、`stopGroup()`、`activeRuns()` | 小，约 25 行 |
| `public/app.js` | state 加 groups/groupId、SSE 全量按群过滤、群列表渲染、切群重置、三个弹窗、空态分支、轮询 tick 修正 | **大** |
| `public/index.html` | 侧栏群聊块、chat-head 群名动态、side-foot 两个按钮 | 小 |
| `public/styles.css` | 群列表 / 群行 / 角标 / 危险 link-btn / 弹窗内成员预览 | 中 |
| `lib/mcp-server.js` | 3 个新工具、8 个现有工具加 `group` 参数、群名歧义处理 | 中 |
| `README.md` | 多群说明、清空范围、数据目录结构（`data/history/`）、迁移与备份、群上限 | 中 |

`public/markdown.js` / `markdown.css` / `vendor/` **不动**。

## 12. 验证矩阵

必须覆盖「什么都不配置的新用户」与「有真实数据的老用户」两条默认路径。

**迁移与默认路径**
- 全新用户（无 `data/`）→ 自动建默认群「Agent 群聊」，探测到的 CLI 加进该群，行为与现状完全一致。
- 老用户 v1 数据（**用真实数据的副本**）→ 迁移后默认群含全部原成员/历史/公告/任务，workspaces 与 settings 保留，两个 `.v1.bak` 生成，原 history.json 不再被读。
- 二次启动不重复迁移、不覆盖备份。
- 迁移后成员 `sessionId` 保留（不能因为迁移让 Agent 失忆）。

**建群 / 切群**
- 新建空白群 → 空态引导添加成员，@ 列表为空，示例 chips 隐藏，发送有明确提示。
- 新建复制群 → 成员配置逐项一致但 UUID 不同、`sessionId=null`、`turns=0`；历史/公告/任务为空。
- 切群 → 时间线、成员列表、公告、任务、头像堆、群名全部换；旧 mentions 自动清理；草稿/附件/工作区选择保留。
- 群名改名 → 侧栏、chat-head、群列表同步；重名允许。
- 群数达 20 → 新建禁用并提示。

**跨群并发（最容易出错）**
- A 群执行中切到 B → A 的 delta / activity / member:update **不污染** B 的时间线与成员列表。
- 群列表角标随 A 群任务启动/结束正确变化，且流式期间不刷屏。
- 切回 A → 进度连续，已产出文本完整。
- A、B 两群同时各跑一个任务 → 互不干扰，各自回写正确的群。
- 清空 B 群 → **A 群正在执行的任务不被停止**，A 群历史/公告/成员完好。
- 删除 B 群 → 同上，且 `activeGroupId` 落到相邻群。

**清空 / 删除**
- 清空后：消息、公告、任务全空，所有成员 `sessionId=null / turns=0`，成员配置与工作区保留。
- 清空后再派活 → prompt 里**不含**任何旧公告（现存缺陷的修复验证）。
- 删最后一个群 → 拒绝并提示。
- 删群后历史文件确实移除，索引无残留（再发同 ID 请求返回 404）。

**其他对象**
- 轮询降级模式：切群后 tick 不残留旧群消息；跨群事件不串。
- 服务重启：每个群各自 `interruptStaleRuns`，running→stopped、queued→cancelled。
- MCP：`group` 参数不改 UI 活动群；`switch_group` 改；群名歧义返回候选 ID；传不存在的群返回明确错误。
- 深色主题：群行高亮、角标、危险按钮、三个弹窗对比度达标。
- 移动端：侧栏抽屉里群列表可滚、可点、可新建。

验证方式沿用第 4 项：`tmp/mock-app-server.mjs` 提供脚本化假接口跑**真实 app.js**，配合浏览器 DOM / 计算样式断言（此环境截图不可用）；store 分片与迁移另用 node 脚本对**真实数据副本**做纯逻辑断言；跨群并发用两个真实 CLI 成员在两个群同时派活做端到端确认。

## 13. 设计稿自检

`design/groups-mockup.html`，6 节 / 11 个 stage / 4 个弹窗 / 2 张规则表。在 1440×1000 的 iframe 里用 `evaluate_script` + `getComputedStyle` 实测（不靠截图），改文件后必须 `location.reload()` 再量，否则读到的是旧文档。

### 13.1 侧栏高度预算（本次修掉的真 bug）

初版在 660px 外壳下把成员列表挤到 **5px**。预算核算：32 padding + 70 gap + 42 brand + 201 群聊 + 92 overview + 148 检测 + 50 页脚 = 635，可用 658，留给成员块 23px——而它的标题本身就 28px。

修法：`.sidebar{overflow-y:auto}`、固定块 `flex:none`、`.side-block.grow{flex:1 1 auto;min-height:154px}`、`.detected-list{max-height:96px}`、群列表可收缩（见 10.1）。

修后实测（群行 / 成员行完整可见数）：

| 外壳高 | 群列表 | 群行 | 成员列表 | 成员行 | 页脚可达 | composer 在外壳内 | 侧栏滚动 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 520 | 124 | 2 | 119 | 1 | 否（滚动可达） | 是 | 是 |
| 560 | 124 | 2 | 119 | 1 | 否（滚动可达） | 是 | 是 |
| 600 / 660 / 720 | 124 | 2 | 119 | 1 | 是 | 是 | 否 |
| 768 | 138 | 2 | 138 | 2 | 是 | 是 | 否 |
| 800 | 154 | 2 | 154 | 2 | 是 | 是 | 否 |
| 900 / 1000 / 1200 | 186 | 3 | 186 | 3 | 是 | 是 | 否 |

全程 `crushed:false`、无横向溢出、页面 `scrollWidth 1425 ≤ 1440`、零尺寸元素 0 个。

**取舍**：群列表从固定 150px 改成 186/124 可收缩，是因为固定 186px 会把「无需滚动」的门槛从 768 推到 900——768 是最常见的笔记本高度，那时页脚（清空入口）反而要滚动才够得到。现在 768 上页脚直接可达，代价是群列表只显示 2 行。

### 13.2 另外三个实测修掉的缺陷

1. **`.m-name`/`.m-sub` 写成了 `span`**：内联元素不吃 `overflow:hidden`/ellipsis，导致行高 44 与 62.8 混杂、群列表 `scrollWidth 232 > clientWidth 220` 出现横向滚动条并吃掉 15px 高度。改成 `div`（与 `app.js:568-575` 一致）后行高统一 **58.2px**，横向溢出消失。注意 58.2 才是真实 app 的行高，之前的 44 是假象。
2. **`.chat` 漏了 `min-height:0`**：`.app-shell` 是 grid 且未设 `grid-template-rows`，隐式行按内容撑高；grid item 的 `min-height:auto` 会施加内容最小尺寸，于是 560px 时 chat 高 581 > 外壳 560，composer 被 `overflow:hidden` 裁掉。真实 app 的 `styles.css:192` 本来就有 `min-height:0`，是设计稿漏抄。补上后 520–1200 全部 `composerInside:true`。
3. **`.btn.danger` 被重定义**：见 10.3 的说明，改为新增 `.btn.danger-solid`。

### 13.3 对比度（AA 4.5:1）

测量脚本必须做**祖先 alpha 合成**：`getComputedStyle` 对带透明度的底色返回 `rgba()`，直接拿它算对比度会得到 1.16 这种假值。另外必须同时解析 `rgb()/rgba()` 与 **`color(srgb r g b / a)`**——`color-mix()` 计算后是后者，按 0–255 解析会把 0.99 当成近黑，得出 `subIdle 3.15` 的假读数（真值 4.91）。渐变底色元素（`.btn.primary`/`.btn.danger-solid`/用户气泡）的 `backgroundColor` 是 transparent，要取色标单独算。

新增组件实测（浅 / 深）：

| 元素 | 浅色 | 深色 |
| --- | --- | --- |
| 群行副标题（非当前群） | 4.91 | 7.07 |
| 群行副标题（当前群） | 4.55 | 5.77 |
| `.g-icon` | 4.68 | 5.14 |
| 执行中角标 | 6.07 | 8.09 |
| 排队中角标 | 4.57 | 9.89 |
| `.rc-desc`（复制/空白说明） | 4.51 | 5.77 |
| `.cr-model`（复制预览模型） | 4.97 | 7.00 |
| `.wipe-row .wr-note` | 4.55 | 6.48 |
| `.irreversible` | 4.83 | 6.10 |
| `.keep-line` | 16.82 | 12.84 |
| `.tree .cm` | 4.97 | 7.00 |
| `.btn.danger-solid` 白字 | 4.83 → 6.47 | 同（渐变不随主题变） |

初版 `.rc-desc`/`.cr-model`/`.tree .cm`/`.g-icon` 用了 `--faint`，实测 2.33 / 2.54 / 2.58 / 2.54，全部不达 AA——这四个是**本次新增**的组件且承载决策信息（复制还是空白、复制哪些模型、数据归属），已改 `--muted`。

**故意不动的**：`.brand-sub`、`.side-head`、`.privacy`、`.hint`、`.field .help`、`.modal-head p`、`.member-row .m-sub`、`.pending-hint`、`.bubble-foot`、`.d-ver` 沿用 app 既有 `--faint`（浅色 2.3–2.6）。它们是既有全局样式，改一处会波及整个 app；本次只保证新增组件达标，既有低对比度作为已知问题记录，不在本设计范围内修。

### 13.4 深色态优先级陷阱（第二次踩）

`:root[data-theme="dark"] .x` 是 (0,2,1)，压过 `.x.y` 的 (0,2,0)。新增状态类必须显式写深色覆盖，否则深色态静默退回基础色。本次已覆盖：`.group-row:hover`/`.active`、`.g-badge.run`/`.queue`、`.radio-card.on`。工作区锁设计稿里的 `.tool-chip.on` 与 `.composer.parallel-on` 是同一个坑。

### 13.5 交互实测

单选卡片：点「空白群」→ 该项选中、复制项取消、成员预览 `display:none`；点回「复制当前群成员」→ 预览恢复 `flex`。两组卡片互不干扰。

## 14. 风险与取舍记录

- **改动面大**：决策 1 的必然成本。store 是核心重写，server/app 大面积调整。缓解：ID 索引保住上百个调用点的签名，把改动集中在集合类方法与事件过滤上。
- **配置不同步**：决策 2 的成本。在 A 群改了 Claude 的模型，B 群不变。这是「每群独立」的定义本身，不做同步机制。
- **工作区互相影响**：决策 3 的成本。删工作区会影响所有群。缓解：删除工作区的确认弹窗里说明它是全局的。
- **清空即失忆**：决策 4 的成本。长任务积累一次性归零，弹窗里用具体数量让用户看清代价。
- **串群是本次最大技术风险**：现有 SSE 处理器无条件应用推送，漏过滤任何一处就会串群。第 7 节逐事件列了处置方式，验证矩阵里跨群并发是重点。
- **迁移不可逆风险**：用户有真实聊天记录。强制一次性备份 + 用副本验证，是唯一可接受的做法。
- **磁盘增长**：每群 400 条上限，20 群理论上限很大。README 写清，不做自动清理旧群。