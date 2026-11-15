# public/vendor · 第三方前端库

Markdown 渲染（`public/markdown.js`）依赖的三个库，**本地文件、随仓库分发**。
项目仍然不需要 `npm install`，也没有构建步骤；这里只是把浏览器可直接 import 的 ESM 构建产物放进来。

| 库 | 版本 | 许可证 | 文件 | 用途 |
| --- | --- | --- | --- | --- |
| marked | 18.2.0 | MIT | `marked.esm.js` (49 KB) | Markdown → HTML |
| DOMPurify | 3.4.18 | MPL-2.0 OR Apache-2.0 | `purify.es.js` (80 KB) | 净化 HTML，Agent 输出按不可信内容处理 |
| highlight.js | 11.12.0 | BSD-3-Clause | `highlight/core.min.js` (20 KB) + `highlight/languages/*.min.js` (31 KB) | 代码高亮 |

合计约 180 KB（不含许可证文本）。

## 为什么只带六种语言

`highlight/languages/` 只保留 **js/ts、python、java、bash、json、sql** 七个语法文件（js 与 ts 分开）。
这是设计决策：覆盖 Agent 回复里绝大多数代码块，同时把体积控制在 31 KB。
未注册的语言不会报错，`markdown.js` 会退回自带的通用上色（字符串 / 注释 / 数字）。

`typescript` 必须先于 `javascript` 注册：ts 语法继承了 js 的别名（js/jsx/mjs/cjs），
后注册的 javascript 才能把 `js` 这个别名指回 JavaScript。

## 来源与校验

全部来自 npm registry 官方 tarball，未做任何代码修改，仅两处无害处理：

1. `purify.es.mjs` 重命名为 `purify.es.js` —— `server.js` 的 MIME 表没有 `.mjs`，
   而浏览器对 module 脚本强制校验 MIME 类型。
2. 删掉 `marked.esm.js` / `purify.es.js` 末尾的 `//# sourceMappingURL=` 注释 ——
   对应的 `.map` 文件没有一起分发，留着会在 DevTools 里产生 404 噪音。

highlight.js 用的是官方浏览器构建包 `@highlightjs/cdn-assets@11.12.0` 的 `es/` 目录。
注意 **不要**改用 `highlight.js` npm 包里的 `es/core.js`：它 `import` 了 CJS 的 `../lib/core.js`，
在浏览器里会直接报错（Node 下才有 CJS 互操作）。

## 更新方式

```bash
npm pack marked dompurify @highlightjs/cdn-assets   # 只下载 tarball，不写 package.json
tar -xzf marked-*.tgz
cp package/lib/marked.esm.js public/vendor/marked.esm.js
# DOMPurify: package/dist/purify.es.mjs → public/vendor/purify.es.js
# highlight.js: package/es/core.min.js 与 package/es/languages/<六种>.min.js
```

更新后请同步本文件的版本号，并保留 `LICENSES/` 下对应的许可证文本。

## 许可证

见 `LICENSES/`：`marked.MIT.txt`、`dompurify.Apache-2.0.txt`、`dompurify.MPL-2.0.txt`、
`highlight.js.BSD-3-Clause.txt`。DOMPurify 为双许可，本项目按 Apache-2.0 使用。