# Markdown 渲染升级 · 设计文档

对应「可完善功能」清单第 4 项。设计稿：[markdown-mockup.html](./markdown-mockup.html)（浏览器直接打开，右上角可切深浅色）。

状态：已全部落地并通过验证（渲染器矩阵 34/34 + 真实 app.js 端到端）。

## 1. 问题

`public/app.js` 的 `renderRich()` 只做两件事：按 ``` 切代码块、把反引号片段变成 `<code>`。其余全部按纯文本输出，导致 Agent 回复里最常见的结构全部失效：

| 内容 | 现状显示 |
| --- | --- |
| `## 结论` | 字面量 `## 结论` |
| GFM 表格 | 一堆 `\| --- \|` 竖线 |
| `- [x] 已完成` | 字面量方括号 |
| `> 注意` | 字面量 `>` |
| `[文档](https://…)` | 字面量方括号 + 圆括号，不可点击 |
| `**加粗**` | 字面量星号 |

代码块虽然是深色块，但没有语言标签、没有复制按钮、没有高亮，长代码只能在一个 340px 的小窗口里滚。

## 2. 目标与约束

- **零安装依赖、无构建**：不引入 `package.json`、不需要 `npm install`、没有打包步骤。第三方库以**本地 vendor 文件**形式随仓库分发（见 §10 决策 1）。README 里「零依赖」的措辞需要相应改为「零安装依赖」，避免误导。
- **流式不卡顿**：现状每个 SSE delta 都在 rAF 里重绘整条消息，单条上限 160k 字符（`lib/store.js`）。新渲染器必须比现状更省，而不是更贵。
- **输出不可信**：CLI 会回显网页、文件、报错内容，可能含 `<img onerror>`、`javascript:` 链接。所有 HTML 经 DOMPurify 净化，原始 HTML 一律转义为可见文本。
- **双主题 + 用户蓝底气泡**都要正确反色。
- **不改服务端**：消息结构、SSE 事件、存储格式全部不变，纯前端渲染层替换。
- **并发改动隔离**：另一会话正在改 `app.js` / `server.js` / `styles.css` / `store.js`。因此样式独立成 `markdown.css`，`styles.css` 一行不动；`app.js` 放到最后改，改前重读。

## 3. 支持范围

解析交给 marked（`gfm: true`、`breaks: true`、`async: false`），因此支持范围就是 CommonMark + GFM：

**块级**：ATX 标题 `#`–`######`、setext 标题（`===` / `---` 下划线）、段落、无序/有序列表（含嵌套与 `start` 起始编号）、任务列表 `- [ ] / - [x]`、引用 `>`、围栏代码块 ``` ```lang ```、缩进式代码块、GFM 管道表格（含 `:---:` 对齐）、分隔线。

**行内**：`code`、`**bold**`、`*italic*`、`~~del~~`、`[text](url)`、参考式链接 `[a][1]`、`<https://…>` 自动链接、裸 URL 自动链接（GFM）、单换行即断行（`breaks: true`，聊天场景比标准 Markdown 的「两空格换行」更符合直觉）。

**明确不支持**：原始 HTML 透传（转义为可见文本）、脚注、数学公式。前两者 marked 本身不支持，后者是刻意的安全边界。

### 已知语义限制：反斜杠转义

CommonMark 规定 `\` + ASCII 标点构成转义。因此裸文本里的 Windows 路径 `C:\Users\panther\.qoder` 会显示成 `C:\Users\panther.qoder`（`\.` 被吃掉）；而 `\A`、`\U`、`\p` 后面不是标点，原样保留。

这是所有 Markdown 渲染器（GitHub、VS Code）的一致行为，不做特殊处理——改它会破坏 `\*`、`\_` 等正常转义。**用反引号包住路径即可逐字保留**，已验证 `` `E:\AI\agentChat\public\app.js` `` 与 `` `C:\Users\panther\.qoder` `` 输出完全一致。

## 4. 视觉规格

沿用现有 CSS 变量，不新增色板（高亮 token 除外）。

| 元素 | 规格 |
| --- | --- |
| 正文 | 14px / 1.72（与现有一致） |
| h1 / h2 / h3 / h4 | 17 / 15.5 / 14 / 13px，700；h2 带 1px 下边框；块间距 14px |
| 列表 | 缩进 21px，`::marker` 用 `--faint`；任务列表用 14px 圆角方框，完成态填 `--green` + 白勾，文字转 `--muted`（不加删除线，避免和 `~~del~~` 混淆） |
| 引用 | 左侧 3px `--accent-2` 竖线 + `--accent-soft` 底，右圆角 9px |
| 表格 | 12.8px，1px `--line` 全边框，表头 `--panel-soft` 底 + `--muted` 字；外层 `overflow-x:auto`，窄屏横向滚动而不撑破气泡 |
| 链接 | `--accent`，下边框 35% 透明度，hover 变实色；`target=_blank rel=noopener noreferrer` |
| 代码块 | 背景用已有的 `--code-bg`（浅 `#0f172a` / 深 `#0a101d`），圆角 10px，1px 边框 |
| 图片 | `max-width:100%`，圆角 8px，`loading=lazy`、`decoding=async`、`referrerpolicy=no-referrer` |

**高亮 token 配色**（深底固定，两主题共用）：关键字 `#c4b5fd`、字符串 `#86efac`、数字 `#fbbf24`、注释 `#64748b` 斜体、函数 `#93c5fd`、属性 `#7dd3fc`、标点 `#94a3b8`。

## 5. 代码块交互

头部条：`语言标签` + `N 行` + 右侧 `复制` 按钮。

- **复制**：`navigator.clipboard.writeText`，失败降级 `document.execCommand('copy')`。成功后按钮变绿勾「已复制」，1.5s 复原；失败显示「复制失败」。
- **流式中（围栏未闭合）**：头部显示「生成中」+ 呼吸点，复制按钮 `disabled`，不做高亮、不折叠，只做等宽排版。闭合后再高亮，避免每帧重新 tokenize。
- **超长折叠**：> 24 行默认折叠到 168px，底部渐隐 + 「展开全部（N 行）」按钮；展开后按钮变「收起」，上限回到 340px 滚动。≤ 24 行不折叠。
- **高亮范围**：highlight.js 注册 js/ts、python、java、bash、json、sql 六类；其余语言走自研通用兜底（字符串 / 注释 / 数字三类 token）。> 2000 行跳过高亮，直接转义输出。
- **注册顺序有坑**：`typescript` 语言定义继承了 `js` 别名，必须先注册 typescript 再注册 javascript，否则 ```` ```js ```` 会被 TypeScript 语法接管。

## 6. 流式性能策略

1. **块级缓存**：`md.lexer()` 切出块级 token，每块单独 `md.parser([token])` → 净化 → 装饰，缓存 `{ html, nodes }`，key = `type|start|loose|raw`。delta 到来时只有尾块需要重建，前面 N 块直接复用 DOM 节点。缓存挂在 `WeakMap<container>` 上，消息节点被回收即自动释放。
2. **尾块不缓存**：`streaming: true` 时最后一个 token 视为未闭合，每次都重建，且不进入缓存（避免把半截代码块固化）。
3. **重复块防搬运**：同一条消息里出现两个完全相同的块时，第二次从缓存的 HTML 重建节点，而不是把第一份节点搬走（否则第一处会变空）。用每次渲染独立的 `used` Set 判定。
4. **节流**：`status === 'running'` 时 120ms 重绘一次（现状每帧 ≈ 16ms），结束后立即完整重绘一次。已在 `app.js` 落地：`paintAt` 记录上次重绘时刻，`paintTimer` 保存尾部重绘定时器；非 running 状态取消定时器并立即重绘。leading 分支也必须取消已排队的定时器，否则主线程繁忙导致定时器延迟时会多画一次（实测出现过 63ms 间隔）。`renderTimeline()` 里统一清理定时器，避免切换工作区后打到旧状态。
5. **光标**：接管现有 `.streaming` 的 `▍`，挂在最后一个块尾部；容器自身的旧光标用 `content: none` 关掉，代码块结尾时不显示（避免落在深色块外）。

### 实测（1440×1000，Chrome）

| 文本量 | 块数 | 冷渲染 | 流式增量（每次追加一行） |
| --- | --- | --- | --- |
| 4 KB | 133 | 11 ms | 5–10 ms |
| 16 KB | 529 | 29–41 ms | 32–75 ms |
| 40 KB | 1313 | 95–101 ms | 44–54 ms |
| 160 KB | 5249 | 168–564 ms | 170–255 ms |

缓存上限定为 **4000 块**。原设 1200 时，40 KB 回复（1313 块）每次渲染都会触发整体清空，增量退化到冷渲染水平（~150 ms）；提到 4000 后降到 ~50 ms。超过上限仍会清空重建，这是病态长文的兜底，160 KB 下约 200 ms，由 120 ms 节流吸收。

## 7. 安全边界

| 输入 | 处理 |
| --- | --- |
| `<script>` / `<img onerror=…>` / 行内 `<b onclick=…>` | `renderer.html` 覆盖为转义输出，变成可见文本，不创建元素 |
| `[x](javascript:…)`、`data:`、`file:`、相对路径、`#锚点` | DOMPurify 先剥掉危险协议，装饰阶段再把非白名单链接降级为不可点击的灰色文本 |
| `[x](https://…)` / `mailto:` | 正常链接，`target=_blank rel=noopener noreferrer` |
| `![alt](https://…)` | **加载远程图片**（见下方隐私说明），失败降级为「图片：alt（加载失败，点击打开）」链接 |
| `![alt](data:…)` 等非 http(s) | 不创建 `img`，直接渲染为占位链接 |
| 代码块 / 行内代码里的 HTML | 保持原样转义，不被解析 |
| 高亮产生的 `<span class>` | 单独用只允许 `span` + `class` 的 DOMPurify 配置净化 |

**DOMPurify 配置**：`ALLOWED_TAGS` 27 个 Markdown 标签；`ALLOWED_ATTR` 为 `href/src/alt/title/class/align/type/checked/disabled/start`；`ALLOWED_URI_REGEXP` 收紧到 `^(?:https?:|mailto:)`；`ALLOW_DATA_ATTR: false`。

> **踩坑记录**：`ALLOWED_URI_REGEXP` 会校验**所有**属性值，不只是 `href`/`src`。收紧后 `align="center"`、`type="checkbox"`、`start="5"` 因为「不像 URI」被静默删除，导致表格对齐、任务列表、有序列表起始编号全部失效。修复方式是加 `ADD_URI_SAFE_ATTR: ['align', 'type', 'start']` 豁免这三个非 URI 属性。`class`/`alt`/`title` 本来就在 DOMPurify 默认的 URI-safe 名单里，所以没受影响——这也是问题难发现的原因。

### 远程图片：明确的隐私边界变更

原设计默认不加载远程图片，**用户已明确选择允许加载 http(s) 图片**。后果必须记录在案：

- 加载即向第三方发起请求，会泄露**本机公网 IP**、**访问时间**、**Referer 以外的请求元数据**；第三方可以据此判断「这台机器上有人在跑某个 Agent 任务」。
- 图片 URL 由 Agent 输出决定，属于不可信输入。恶意输出可以插入追踪像素（1×1 图）来确认消息被阅读。
- 这与「消息仅存本机」的定位存在张力：消息文本仍只存本机，但**渲染行为会产生外联**。

补偿控制（已实现）：

1. 协议白名单只允许 `http:` / `https:`，`data:` / `file:` / `blob:` 一律降级为占位链接。
2. `referrerpolicy="no-referrer"`——不泄露当前页面 URL（带 token 的远程隧道 URL 尤其敏感）。
3. `loading="lazy"` + `decoding="async"`——只加载进入视口的图片，减少无谓外联。
4. 加载失败自动降级为可点击链接，不留下破图。

**未做**：图片代理、点击才加载、全局开关。如果后续要收紧，最小改动是在 `decorateImages()` 里把 `img` 换成占位链接（一行分支），不需要动解析层。

## 8. 改动清单

| 文件 | 改动 | 状态 |
| --- | --- | --- |
| `public/vendor/` | **新增**：marked 18.2.0、DOMPurify 3.4.18、highlight.js 11.12.0（core + 6 语言），含 4 份许可证与 README | 已完成 |
| `public/markdown.js` | **新增** 391 行：marked 配置 + 净化 + 高亮 + 代码块交互 + 块级缓存，导出 `renderMarkdown(container, text, { streaming })` | 已完成 |
| `public/markdown.css` | **新增** 191 行：独立样式表，含高亮配色、深色覆盖、用户气泡反色、流式光标接管 | 已完成 |
| `public/index.html` | 加一行 `<link rel="stylesheet" href="/markdown.css">`，必须在 `styles.css` **之后** | 已完成 |
| `public/app.js` | 删除 `renderRich()`，`paintText()` 改调 `renderMarkdown(..., { streaming: msg.status === 'running' })`；`schedulePaint()` 换成 120ms 节流；空文本分支移除 `.md` 类，避免光标挂在「正在执行…」提示后 | 已完成 |
| `public/styles.css` | **不改**（另一会话正在编辑）。遗留 `.text-part` 相关规则已失效，待该文件空闲时清理 | — |
| `server.js` / `lib/*` | **不改** | — |
| `README.md` | 「零 npm 依赖」补充 vendor 说明；「使用」补 Markdown 渲染与不可信输出处理；「数据与隐私」补远程图片外联后果与收敛手段；目录结构补三个新条目 | 已完成 |

### vendor 体积

| 文件 | 字节 |
| --- | --- |
| `marked.esm.js` | 50,470 |
| `purify.es.js` | 81,536 |
| `highlight/core.min.js` | 20,501 |
| `highlight/languages/*.min.js`（6 个） | 31,388 |
| **JS 小计** | **183,895（≈180 KB）** |
| 含许可证与 README 的 `vendor/` 总计 | 219,103 |

全部为未压缩体积，无 gzip 时首屏多下载约 180 KB；本机回环传输，实测冷渲染仍在百毫秒级。

### vendor 落地时的三个坑

1. **highlight.js 必须用浏览器 ESM 构建**。npm `highlight.js/es/core.js` 只有 202 字节，是对 CJS `lib/core.js` 的再导出，浏览器里直接报错。改用 `@highlightjs/cdn-assets` 的 `es/core.min.js` + `es/languages/*.min.js`，它们是自包含 ESM。
2. **`server.js` 的 MIME 表没有 `.mjs`**。DOMPurify 原文件 `purify.es.mjs` 会被当成未知类型，改名为 `purify.es.js`（模块类型由引入方决定，改名安全）。
3. **`sourceMappingURL` 404 噪音**。marked 与 DOMPurify 末尾的 sourcemap 注释已删除（map 文件未 vendor），避免控制台报错。

## 9. 验证矩阵

渲染器层用 `tmp/md-test.html`（34 项断言）+ `tmp/md-layout.html`（布局样本），经 `tmp/static-server.mjs` 在 **4399** 端口提供，避开另一会话占用的 4319。此环境截图不可用，全部用 DOM + `getComputedStyle` 断言；布局测量放在显式 1440×1000 的 iframe 里，避免浏览器视口过窄导致断言失真。

**结果：34 / 34 通过。**

- **默认态**：纯文本单段落、`2 * 3 * 4` 不当斜体、`a - b` 不当列表、单换行断行、Windows 路径反斜杠语义（含反引号逐字保留）。
- **显式**：标题层级与下边框、表格三向对齐、任务列表嵌套与完成态、有序列表 `start=5`、引用块、行内元素全集、分隔线。
- **代码块**：六语言高亮与头部标签、复制按钮生效、30 行折叠/展开/再折叠、短代码不折叠、未注册语言走通用上色、无语言标签回落 `text`。
- **流式**：未闭合围栏显示「生成中」且禁用复制、前缀块节点复用（同一 DOM 节点未被重建）、结束后转完整渲染、非流式节点复用、重复块不被搬走、空文本清空容器。
- **安全**：危险链接降级 3 条 / 放行 2 条、原始 HTML 转义为文本、`<script>` 不执行、远程图片属性正确、`data:` 图片降级、加载失败降级为链接。
- **其他对象**：用户蓝底气泡反色（链接白字、引用半透明白底、表头浅蓝字、完成态白方框、行内代码半透明白底）、深色主题（代码块 `#0a101d`、`pre`/`code` 背景不泄漏、token 配色不变）、流式光标不重复。
- **布局**：1440×1000 下页面无横向溢出，表格 `overflow-x:auto`，折叠代码块 `max-height:168px`（内容 723px），头部条 33px。

### 端到端（真实 app.js）

为了不干扰另一会话正在用的真实服务（4319）与真实数据，另建 `tmp/mock-app-server.mjs`（**4398** 端口）：静态文件仍取自 `public/`，但 `/api/bootstrap`、`/api/send`、`/api/events` 是脚本化的假接口。跑的是**真实 app.js + 真实 markdown.js**，只是数据源换成 mock。

| 场景 | 结果 |
| --- | --- |
| 真实服务 4319 只读加载 | 69 条历史消息、66 条经新渲染器回放；12 个 vendor/样式请求全部 200，无失败；控制台零 error / warn |
| 默认新用户路径（0 成员 0 消息） | 空态正常、`在线`、无报错 |
| SSE 流式（24 个 delta，40ms 间隔） | 24 delta → **17 次重绘**，间隔 106–174ms；围栏未闭合期间「生成中」徽标出现、复制按钮 disabled；闭合后徽标消失、150 个 hljs span、30 行代码块折叠并带「展开全部（30 行）」；`javascript:` 链接降级、`<img onerror>` 转义为可见文本、`window.__mockXss` 未定义；图片失败降级为链接；结束后状态「已完成」、光标消失 |
| 轮询降级（SSE 不发 hello） | 6s 后切「轮询模式」，每 2s 拉一次，文本 15→122→422→702→942→1464 渐进增长；最终表格/任务/代码块/高亮全部正确；消息行数稳定为 2、`.bubble-text` 节点跨轮询保持同一引用（块级缓存未被丢弃）；控制台零报错 |

节流计数用 `Element.prototype.replaceChildren` 包装精确统计（MutationObserver 会把同一次重绘记成多条，不能直接用来数重绘次数）。

集成后已确认另一会话的改动完好：`app.js` 中队列相关 17 处、`server.js` 中上下文治理相关 13 处均在。

## 10. 已确认决策

| # | 决策 | 选择 | 影响 |
| --- | --- | --- | --- |
| 1 | 实现方式 | **本地 vendor 第三方库** | 功能覆盖完整 CommonMark + GFM，代价是仓库多 180 KB JS，「零依赖」卖点需改口径为「零安装依赖」 |
| 2 | 高亮范围 | **六语言轻量高亮** | js/ts、python、java、bash、json、sql 用 highlight.js；其余语言通用字符串/注释/数字上色 |
| 3 | 远程图片 | **允许加载 http(s)** | 明确的隐私边界变更，后果与补偿控制见 §7 |
| 4 | 并行冲突 | **先做无冲突部分，`app.js` 最后改** | 样式独立成 `markdown.css`，`styles.css` 不动；集成前重读 `app.js` |