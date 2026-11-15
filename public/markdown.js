import { Marked } from './vendor/marked.esm.js';
import DOMPurify from './vendor/purify.es.js';
import hljs from './vendor/highlight/core.min.js';
import typescript from './vendor/highlight/languages/typescript.min.js';
import javascript from './vendor/highlight/languages/javascript.min.js';
import python from './vendor/highlight/languages/python.min.js';
import java from './vendor/highlight/languages/java.min.js';
import bash from './vendor/highlight/languages/bash.min.js';
import json from './vendor/highlight/languages/json.min.js';
import sql from './vendor/highlight/languages/sql.min.js';

// typescript 先注册：它继承了 js 别名，后注册的 javascript 才能把 "js" 抢回来
hljs.registerLanguage('typescript', typescript);
hljs.registerLanguage('javascript', javascript);
hljs.registerLanguage('python', python);
hljs.registerLanguage('java', java);
hljs.registerLanguage('bash', bash);
hljs.registerLanguage('json', json);
hljs.registerLanguage('sql', sql);

const FOLD_LINES = 24;
const MAX_HIGHLIGHT_LINES = 2000;
const MAX_CACHE_BLOCKS = 4000;
const SAFE_LINK = /^(?:https?:|mailto:)/i;
const SAFE_IMG = /^https?:/i;

const COPY_SVG = '<svg viewBox="0 0 24 24" fill="none"><rect x="9" y="9" width="11" height="11" rx="2" stroke="currentColor" stroke-width="2"/><path d="M5 15V5a2 2 0 012-2h8" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>';
const CHECK_SVG = '<svg viewBox="0 0 24 24" fill="none"><path d="M4 12.5l5 5L20 6.5" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const TASK_SVG = '<svg viewBox="0 0 12 12" fill="none"><path d="M2.5 6.2l2.4 2.4 4.6-5" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';

const PURIFY = {
  ALLOWED_TAGS: [
    'p', 'br', 'hr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
    'strong', 'em', 'del', 'code', 'pre',
    'ul', 'ol', 'li', 'blockquote',
    'table', 'thead', 'tbody', 'tr', 'th', 'td',
    'a', 'img', 'input',
  ],
  ALLOWED_ATTR: ['href', 'src', 'alt', 'title', 'class', 'align', 'type', 'checked', 'disabled', 'start'],
  ALLOWED_URI_REGEXP: SAFE_LINK,
  // ALLOWED_URI_REGEXP 会校验所有属性值，这三个非 URI 属性必须豁免，否则 align/type/start 会被静默删除
  ADD_URI_SAFE_ATTR: ['align', 'type', 'start'],
  ALLOW_DATA_ATTR: false,
};

const HIGHLIGHT_PURIFY = { ALLOWED_TAGS: ['span'], ALLOWED_ATTR: ['class'] };

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const md = new Marked({ gfm: true, breaks: true, async: false });
// Agent 会回显网页/文件内容，原始 HTML 一律转义成可见文本，而不是交给浏览器执行
md.use({
  renderer: {
    html(token) {
      return escapeHtml(token.raw ?? token.text ?? '');
    },
  },
});

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function selectAll(root, selector) {
  const list = [...root.querySelectorAll(selector)];
  if (root.matches?.(selector)) list.unshift(root);
  return list;
}

/* ---------------- 代码块 ---------------- */

const GENERIC_TOKEN = /(\/\*[\s\S]*?\*\/|\/\/[^\n]*|#[^\n]*|--[^\n]*)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|(\b\d+(?:\.\d+)?\b)/g;

function genericHighlight(text) {
  let out = '';
  let last = 0;
  for (const match of text.matchAll(GENERIC_TOKEN)) {
    out += escapeHtml(text.slice(last, match.index));
    const cls = match[1] ? 'tk-com' : match[2] ? 'tk-str' : 'tk-num';
    out += `<span class="${cls}">${escapeHtml(match[0])}</span>`;
    last = match.index + match[0].length;
  }
  return out + escapeHtml(text.slice(last));
}

function highlight(code, lang) {
  const lines = code ? code.split('\n').length : 0;
  if (!code || lines > MAX_HIGHLIGHT_LINES) return escapeHtml(code);
  if (lang && hljs.getLanguage(lang)) {
    try {
      const result = hljs.highlight(code, { language: lang, ignoreIllegals: true });
      return DOMPurify.sanitize(result.value, HIGHLIGHT_PURIFY);
    } catch {
      // 语法定义偶发抛错时退回通用上色，不能让整条消息渲染失败
    }
  }
  return genericHighlight(code);
}

function decorateCode(root, streaming) {
  for (const codeEl of selectAll(root, 'pre > code')) {
    const preEl = codeEl.parentElement;
    const langClass = [...codeEl.classList].find((name) => name.startsWith('language-'));
    const lang = langClass ? langClass.slice('language-'.length) : '';
    const code = codeEl.textContent.replace(/\n$/, '');
    const lines = code ? code.split('\n').length : 0;

    if (!streaming) codeEl.innerHTML = highlight(code, lang);

    const wrap = el('div', 'md-code');
    const head = el('div', 'md-code-head');
    head.append(el('span', 'md-code-lang', lang || 'text'));
    head.append(el('span', 'md-code-meta', `${lines} 行`));

    if (streaming) {
      const badge = el('span', 'md-code-stream');
      badge.append(el('i'), document.createTextNode('生成中'));
      head.append(badge);
    }

    const copy = el('button', 'md-code-copy');
    copy.type = 'button';
    copy.dataset.mdCopy = '1';
    copy.disabled = streaming;
    copy.innerHTML = `${COPY_SVG}<span>复制</span>`;
    head.append(copy);
    wrap.append(head);

    const parent = preEl.parentNode;
    const anchor = preEl.nextSibling;
    const fold = el('div', 'md-code-fold');
    fold.append(preEl);
    wrap.append(fold);

    if (!streaming && lines > FOLD_LINES) {
      wrap.classList.add('collapsed');
      const toggle = el('button', 'md-code-toggle', `展开全部（${lines} 行）`);
      toggle.type = 'button';
      toggle.dataset.mdFold = '1';
      toggle.dataset.lines = String(lines);
      wrap.append(toggle);
    }

    parent.insertBefore(wrap, anchor);
  }
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const area = el('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.cssText = 'position:fixed;left:-9999px;top:0';
    document.body.append(area);
    area.select();
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch {
      ok = false;
    }
    area.remove();
    return ok;
  }
}

function onCopy(event) {
  const button = event.currentTarget;
  const code = button.closest('.md-code')?.querySelector('pre code');
  if (!code) return;
  const text = code.textContent.replace(/\n$/, '');
  copyText(text).then((ok) => {
    button.classList.toggle('ok', ok);
    button.innerHTML = ok ? `${CHECK_SVG}<span>已复制</span>` : `${COPY_SVG}<span>复制失败</span>`;
    setTimeout(() => {
      button.classList.remove('ok');
      button.innerHTML = `${COPY_SVG}<span>复制</span>`;
    }, 1500);
  });
}

function onFold(event) {
  const button = event.currentTarget;
  const wrap = button.closest('.md-code');
  if (!wrap) return;
  const collapsed = wrap.classList.toggle('collapsed');
  button.textContent = collapsed ? `展开全部（${button.dataset.lines} 行）` : '收起';
}

/* ---------------- 表格 / 任务列表 / 链接 / 图片 ---------------- */

function decorateTables(root) {
  for (const table of selectAll(root, 'table')) {
    const wrap = el('div', 'md-table-wrap');
    table.replaceWith(wrap);
    wrap.append(table);
  }
}

function decorateTasks(root) {
  for (const input of selectAll(root, 'li > input[type="checkbox"]')) {
    const item = input.parentElement;
    const list = item.parentElement;
    const done = input.hasAttribute('checked');
    list?.classList.add('md-task');
    item.classList.add('md-task-item');
    if (done) item.classList.add('done');

    const box = el('span', 'md-task-box');
    if (done) box.innerHTML = TASK_SVG;
    input.replaceWith(box);

    const body = el('div', 'md-task-text');
    while (box.nextSibling) body.append(box.nextSibling);
    item.append(body);
  }
}

function decorateLinks(root) {
  for (const link of selectAll(root, 'a')) {
    const href = link.getAttribute('href') || '';
    if (SAFE_LINK.test(href)) {
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      continue;
    }
    const blocked = el('span', 'md-link-blocked', link.textContent || href || '链接');
    blocked.title = '已阻止：仅支持 http / https / mailto';
    link.replaceWith(blocked);
  }
}

function imageFallback(image, broken) {
  const alt = image.getAttribute('alt') || '';
  const src = image.getAttribute('src') || '';
  const label = `图片：${alt || '无说明'}${broken ? '（加载失败，点击打开）' : ''}`;
  if (broken && SAFE_IMG.test(src)) {
    const link = el('a', 'md-img-fallback', label);
    link.href = src;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    return link;
  }
  return el('span', 'md-img-fallback', label);
}

function decorateImages(root) {
  for (const image of selectAll(root, 'img')) {
    const src = image.getAttribute('src') || '';
    if (!SAFE_IMG.test(src)) {
      image.replaceWith(imageFallback(image, false));
      continue;
    }
    image.loading = 'lazy';
    image.decoding = 'async';
    image.referrerPolicy = 'no-referrer';
    image.dataset.mdImg = '1';
  }
}

function onImageError(event) {
  const image = event.currentTarget;
  image.replaceWith(imageFallback(image, true));
}

// 被转义的原始 HTML 会成为顶层裸文本，包一层段落才能拿到统一的块间距
function decorateBareText(root) {
  let paragraph = null;
  for (const node of [...root.childNodes]) {
    if (node.nodeType === Node.TEXT_NODE && node.textContent.trim()) {
      if (!paragraph) {
        paragraph = el('p', 'md-raw');
        root.insertBefore(paragraph, node);
      }
      paragraph.append(node);
    } else {
      paragraph = null;
    }
  }
}

function decorate(root, streaming) {
  decorateCode(root, streaming);
  decorateTables(root);
  decorateTasks(root);
  decorateLinks(root);
  decorateImages(root);
  decorateBareText(root);
}

function bindBlock(root) {
  if (!(root instanceof Element)) return;
  for (const button of selectAll(root, '[data-md-copy]')) button.addEventListener('click', onCopy);
  for (const button of selectAll(root, '[data-md-fold]')) button.addEventListener('click', onFold);
  for (const image of selectAll(root, 'img[data-md-img]')) {
    image.addEventListener('error', onImageError, { once: true });
  }
}

/* ---------------- 块级缓存与渲染 ---------------- */

const caches = new WeakMap();

function cacheFor(container) {
  let cache = caches.get(container);
  if (!cache) {
    cache = new Map();
    caches.set(container, cache);
  }
  return cache;
}

function blockKey(token) {
  return `${token.type}|${token.start ?? ''}|${token.loose ? 1 : 0}|${token.raw}`;
}

function buildBlockHtml(token, streaming) {
  const html = md.parser([token]);
  const safe = DOMPurify.sanitize(html, PURIFY);
  const template = el('template');
  template.innerHTML = safe;
  decorate(template.content, streaming);
  return template.innerHTML;
}

function nodesFromHtml(html) {
  const template = el('template');
  template.innerHTML = html;
  const nodes = [...template.content.childNodes];
  nodes.forEach(bindBlock);
  return nodes;
}

/**
 * 把 Markdown 渲染进 container。
 * streaming 为 true 时尾块不缓存、不高亮，按「生成中」处理。
 */
export function renderMarkdown(container, text, options = {}) {
  const streaming = Boolean(options.streaming);
  const source = String(text ?? '');
  container.classList.add('md');

  if (!source.trim()) {
    container.replaceChildren();
    return;
  }

  const cache = cacheFor(container);
  if (cache.size > MAX_CACHE_BLOCKS) cache.clear();

  const tokens = md.lexer(source);
  const fragment = document.createDocumentFragment();
  const used = new Set();

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.type === 'space') continue;

    const transient = streaming && index === tokens.length - 1;
    const key = blockKey(token);
    let entry = transient ? null : cache.get(key);
    if (!entry) {
      entry = { html: buildBlockHtml(token, transient), nodes: null };
      if (!transient) cache.set(key, entry);
    }

    let nodes;
    if (entry.nodes && !used.has(key)) {
      nodes = entry.nodes;
    } else {
      nodes = nodesFromHtml(entry.html);
      if (!entry.nodes) entry.nodes = nodes;
    }
    used.add(key);
    for (const node of nodes) fragment.append(node);
  }

  container.replaceChildren(fragment);
}