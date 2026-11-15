import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { Store, ROOT, DATA_DIR } from './lib/store.js';
import { detectAll, detectCommand, resolveCommand, PRESETS, readConfiguredModel } from './lib/detect.js';
import { Runner } from './lib/runner.js';

const PUBLIC_DIR = path.join(ROOT, 'public');
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
const MAX_UPLOAD = 50 * 1024 * 1024;
const PORT = Number(process.env.PORT) || 4319;
const HOST = process.env.HOST || '127.0.0.1';
// 设置后即开启访问口令：远程域名必须带 token 才能用，避免把本机 CLI 暴露给公网
const ACCESS_TOKEN = String(process.env.AGENTCHAT_TOKEN || '').trim();
const COOKIE_NAME = 'agentchat_auth';

fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const store = new Store();
store.load();

let detected = detectAll();
seedMembers();

// 没跑过任务的成员，先从 CLI 配置文件里猜一个默认模型出来
for (const member of store.members()) {
  if (member.model) continue;
  const hint = readConfiguredModel(member.kind);
  if (hint) {
    member.model = hint;
    store.setMemberModel(member.id, hint);
  }
}

const runner = new Runner();
const sseClients = new Set();

/* ------------------------------------------------------------------ */
/* 工具函数                                                            */
/* ------------------------------------------------------------------ */

function seedMembers() {
  if (!store.config.settings.seeded) {
    const wanted = ['claude', 'codex', 'gemini', 'qwen'];
    for (const item of detected) {
      if (!wanted.includes(item.kind) || !item.available) continue;
      store.addMember({
        name: item.label,
        kind: item.kind,
        command: item.command,
        cwd: ROOT,
        permission: item.permission,
        avatar: item.avatar,
        color: item.color,
      });
    }
    store.config.settings.seeded = true;
    store.saveConfig();
  }

  // 一次性迁移：把后来支持、且本机可用的 CLI 加入已有群
  const version = Number(store.config.settings.seedVersion) || 1;
  if (version < 2) {
    const extra = ['qoder', 'codebuddy', 'opencode', 'deepseek'];
    for (const item of detected) {
      if (!extra.includes(item.kind) || !item.available) continue;
      if (store.members().some((m) => m.kind === item.kind)) continue;
      store.addMember({
        name: item.label,
        kind: item.kind,
        command: item.command,
        cwd: ROOT,
        permission: item.permission,
        avatar: item.avatar,
        color: item.color,
      });
    }
    store.config.settings.seedVersion = 2;
    store.saveConfig();
  }
}

function json(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function sendEvent(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const client of sseClients) {
    try {
      client.write(payload);
    } catch {
      sseClients.delete(client);
    }
  }
}

function memberPublic(member) {
  return {
    ...member,
    running: runner.isBusy(member.id),
  };
}

function broadcastMembers() {
  sendEvent('member:update', { members: store.members().map(memberPublic) });
}

function systemMessage(text, level = 'info') {
  const message = {
    id: crypto.randomUUID(),
    role: 'system',
    text,
    level,
    createdAt: Date.now(),
  };
  store.addMessage(message);
  sendEvent('message:new', { message });
  return message;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 1_000_000) {
        reject(new Error('请求内容过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('JSON 格式错误'));
      }
    });
    req.on('error', reject);
  });
}

function validateCwd(cwd) {
  try {
    return fs.statSync(cwd).isDirectory();
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------ */
/* 访问口令                                                            */
/* ------------------------------------------------------------------ */

function safeEqual(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

function tokenMatches(value) {
  return Boolean(ACCESS_TOKEN) && safeEqual(value, ACCESS_TOKEN);
}

function hasAccess(req, url) {
  if (!ACCESS_TOKEN) return true;
  if (tokenMatches(url.searchParams.get('token'))) return true;
  if (tokenMatches(req.headers['x-agentchat-token'])) return true;
  const auth = String(req.headers.authorization || '');
  if (auth.startsWith('Bearer ') && tokenMatches(auth.slice(7).trim())) return true;
  return tokenMatches(parseCookies(req.headers.cookie)[COOKIE_NAME]);
}

function deny(res, isApi) {
  if (isApi) return json(res, 401, { error: '需要访问口令，请在 URL 后加 ?token=...' });
  const html = `<!doctype html><meta charset="utf-8"><title>需要访问口令</title>
<style>body{font:15px/1.7 system-ui,"Microsoft YaHei",sans-serif;background:#0f1115;color:#e6e8ee;display:flex;min-height:100vh;margin:0;align-items:center;justify-content:center}
.card{max-width:520px;padding:32px 36px;border:1px solid #262b36;border-radius:14px;background:#161a22}
h1{font-size:18px;margin:0 0 12px}p{margin:8px 0;color:#a8b0c0}code{background:#0f1115;padding:2px 6px;border-radius:5px;color:#7dd3a7}</style>
<div class="card"><h1>需要访问口令</h1>
<p>这个地址可以在这台电脑上执行命令，所以开启了口令保护。</p>
<p>请在链接后面加上 <code>?token=你的口令</code> 再访问，例如：</p>
<p><code>/ ?token=xxxxxx</code></p></div>`;
  res.writeHead(401, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(html);
}

function formatSize(bytes) {
  if (!Number.isFinite(bytes)) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function cleanFileName(name) {
  const base = path.basename(String(name || '')).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim();
  return base.slice(0, 120) || 'file';
}

function attachmentPublic(item) {
  return {
    id: item.id,
    name: item.name,
    size: item.size,
    mime: item.mime,
    path: item.path,
    url: `/api/files/${item.id}/${encodeURIComponent(item.name)}`,
  };
}

function resolveAttachment(input) {
  const id = String(input?.id || '');
  if (!/^[a-f0-9-]{36}$/i.test(id)) return null;
  const dir = path.join(UPLOAD_DIR, id);
  const name = cleanFileName(input?.name);
  const filePath = path.join(dir, name);
  if (!filePath.startsWith(dir + path.sep)) return null;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return null;
    return attachmentPublic({
      id,
      name,
      size: stat.size,
      mime: String(input?.mime || ''),
      path: filePath,
    });
  } catch {
    return null;
  }
}

function readRawBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error(`文件超过 ${formatSize(limit)} 限制`));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function normalizeMemberInput(body, existing = null) {
  const name = String(body.name ?? existing?.name ?? '').trim();
  const kind = String(body.kind ?? existing?.kind ?? 'custom');
  const commandInput = String(body.command ?? existing?.command ?? '').trim();
  const cwd = String(body.cwd ?? existing?.cwd ?? ROOT).trim();
  const permission = String(body.permission ?? existing?.permission ?? '');
  const extraArgs = String(body.extraArgs ?? existing?.extraArgs ?? '');
  const avatar = String(body.avatar ?? existing?.avatar ?? name.slice(0, 1)).trim().slice(0, 2) || 'A';
  const color = String(body.color ?? existing?.color ?? '#2563eb');
  const modelLabel = String(body.modelLabel ?? existing?.modelLabel ?? '').trim().slice(0, 60);
  const persona = String(body.persona ?? existing?.persona ?? '').trim().slice(0, 2000);

  if (!name) return { error: '请填写成员名称' };
  if (!commandInput) return { error: '请填写 CLI 命令' };
  if (!validateCwd(cwd)) return { error: `工作目录不存在：${cwd}` };

  const resolved = resolveCommand(commandInput) || (fs.existsSync(commandInput) ? commandInput : null);
  if (!resolved) return { error: `找不到可执行命令：${commandInput}` };
  if (/\.ps1$/i.test(resolved)) {
    return { error: '暂不支持直接调用 .ps1，请填写同目录下的 .cmd 路径（例如 gemini.cmd）' };
  }

  return {
    value: { name, kind, command: resolved, cwd, permission, extraArgs, avatar, color, modelLabel, persona },
  };
}

const HISTORY_LIMIT = 15;
const HISTORY_ITEM_CHARS = 400;

function clipText(value, limit) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

function formatHistoryLine(message, limit) {
  const time = new Date(message.createdAt).toLocaleTimeString('zh-CN', { hour12: false });

  if (message.role === 'user') {
    const tags = [];
    if (message.workspace) tags.push(`工作区 ${message.workspace.path}`);
    if (Array.isArray(message.attachments) && message.attachments.length) {
      tags.push(`附件 ${message.attachments.map((file) => file.name).join('、')}`);
    }
    const tag = tags.length ? `（${tags.join('；')}）` : '';
    return `[${time}] 用户${tag}：${clipText(message.text, limit)}`;
  }

  if (message.role === 'agent') {
    const statusMap = { done: '已完成', error: '执行失败', stopped: '已停止', running: '执行中' };
    const status = statusMap[message.status] || '执行中';
    const toolCount = (message.activities || []).filter((item) => item.type === 'tool').length;
    const toolNote = toolCount ? `，调用工具 ${toolCount} 次` : '';
    const body = clipText(message.text || message.error || '（无输出）', limit);
    return `[${time}] ${message.memberName}（${status}${toolNote}）：${body}`;
  }

  return '';
}

/**
 * 取本条用户消息之前的群聊动态，让成员知道别人做过什么。
 * includeSelf 为 true 时（该成员没有可续的会话）连自己的历史一起带上。
 */
function buildGroupContext(member, userMessage, includeSelf) {
  const all = store.messages();
  const index = all.findIndex((item) => item.id === userMessage.id);
  const before = index >= 0 ? all.slice(0, index) : all;

  return before
    .filter((item) => item.role === 'user' || item.role === 'agent')
    .filter((item) => includeSelf || item.memberId !== member.id)
    .slice(-HISTORY_LIMIT)
    .map((item) => formatHistoryLine(item, HISTORY_ITEM_CHARS))
    .filter(Boolean);
}

/**
 * 公告只收「完成的事」和「明确结论」，闲聊与过程叙述一律丢弃。
 */
function isMeaningfulBulletin(text) {
  const value = String(text || '').trim();
  if (value.length < 8) return false;

  // 纯寒暄或确认
  if (/^(你好|您好|收到|好的|明白了|ok)[。！!？?\s]*$/i.test(value)) return false;

  // 占位式自述：无实质产出 / 不写 / 略
  if (/^(无实质产出|无产出|无内容|不写|略过|略|跳过|none|n\/a)/i.test(value)) return false;

  // 开头就自述没干活：「本轮我仅…」「这次没有…」
  if (/^(本轮|这次)?[，,\s]*我?(仅|只是|只|没有|未|没)/.test(value)) return false;

  // 全文都在说没做事，且没有任何产出词
  const nothingDone = /(没有|未|没)(做|修改|改动|执行|调用|产生|产出|完成)/.test(value);
  const hasResult = /(完成|已改|已修|已新增|已删除|已创建|新增|修复|修改了|实现了|创建了|删除了|更新了|改为|结论|定位到|发现了|生成了|输出)/.test(value);
  if (nothingDone && !hasResult) return false;

  return true;
}

/**
 * 从回复里抽出「@公告 一句话总结」行，返回剥离后的正文和总结。
 */
function extractBulletin(text) {
  const raw = String(text || '');
  const pattern = /(?:^|\n)[ \t]*@公告[ \t:：]*([^\n]*)/g;
  const matches = [...raw.matchAll(pattern)];
  if (!matches.length) return { text: raw, bulletin: '' };

  const candidate = matches[matches.length - 1][1].trim().slice(0, 300);
  const cleaned = raw.replace(pattern, '').trim();
  return { text: cleaned, bulletin: isMeaningfulBulletin(candidate) ? candidate : '' };
}

function startAgentRun(member, text, userMessage) {
  const supportsSession = PRESETS[member.kind]?.supportsSession !== false;
  const message = {
    id: crypto.randomUUID(),
    role: 'agent',
    memberId: member.id,
    memberName: member.name,
    memberKind: member.kind,
    avatar: member.avatar,
    color: member.color,
    status: 'running',
    text: '',
    activities: [],
    model: '',
    turn: supportsSession ? (member.turns || 0) + 1 : 1,
    createdAt: Date.now(),
    startedAt: Date.now(),
    replyTo: userMessage.id,
  };
  store.addMessage(message);
  sendEvent('message:new', { message });

  const activeCwd = userMessage.workspace?.path || member.cwd || ROOT;
  const extras = [];

  const bulletin = store.bulletin();
  if (bulletin.length) {
    const lines = bulletin
      .map((item) => `- ${item.memberName}：${clipText(item.text, 220)}`)
      .join('\n');
    extras.push(`群公告（各成员最近一次的工作总结，开工前先看，别重复别人已经做完的事）：\n${lines}`);
  }

  extras.push(`当前工作目录：${activeCwd}`);
  if (userMessage.workspace) {
    extras.push(`当前工作区：${userMessage.workspace.name}（${userMessage.workspace.path}）`);
  }
  if (Array.isArray(userMessage.attachments) && userMessage.attachments.length) {
    const lines = userMessage.attachments
      .map((file) => `- ${file.name}（${formatSize(file.size)}）：${file.path}`)
      .join('\n');
    extras.push(`用户在本条消息中附带了以下文件，可直接读取绝对路径：\n${lines}`);
  }

  const history = buildGroupContext(member, userMessage, !member.sessionId);
  if (history.length) {
    extras.push(
      `群聊最近动态（按时间正序，包含其他成员和你的过往发言，供你了解协作背景；不要重复已完成的工作）：\n${history.join('\n')}`,
    );
  }

  extras.push(
    '收尾要求：只有当本轮真正完成了工作（改了文件、跑了命令、产出了结果）或得出了明确结论时，' +
      '才在回复最后单独起一行，用「@公告 」开头写一句话，不超过 100 字，只写「做了什么 + 结论/产物」，' +
      '例如「修复登录页 401：请求未带上 token，已改 public/app.js」。\n' +
      '禁止写入：过程叙述（先…然后…）、寒暄、闲聊、猜测、计划、待办，以及「本轮我只是回答/没有修改文件」这类无产出说明。\n' +
      '如果本轮只是聊天或问答、没有实质产出，就不要写这一行；也不要写「无产出」「不写」这类占位说明。',
  );

  const contextBlock = `\n\n[群聊上下文]\n${extras.join('\n\n')}`;
  const personaBlock = member.persona
    ? `[角色设定]\n${member.persona}\n\n始终按上述角色设定来思考、回答和做事。\n\n`
    : '';
  const prompt = member.sessionId
    ? `${personaBlock}${text}${contextBlock}`
    : `${personaBlock}你在一个本地 Agent 群聊中，你的群昵称是「${member.name}」，群里还有其他 Agent 同事。请结合下面的群聊上下文直接完成任务。\n\n用户消息：\n${text}${contextBlock}`;

  if (history.length) {
    const note = {
      kind: 'context',
      label: '同步群聊上下文',
      detail: `${history.length} 条历史消息`,
      at: Date.now(),
    };
    message.activities.push(note);
    sendEvent('message:activity', { id: message.id, activity: note });
  }

  try {
    runner.start({
      member,
      prompt,
      message,
      cwdOverride: userMessage.workspace?.path || '',
      hooks: {
        onText: (chunk) => {
          store.appendText(message.id, chunk);
          sendEvent('message:delta', { id: message.id, chunk });
        },
        onActivity: (activity) => {
          message.activities.push(activity);
          if (message.activities.length > 40) message.activities.shift();
          sendEvent('message:activity', { id: message.id, activity });
        },
        onSession: (sessionId) => {
          store.setSession(member.id, sessionId);
        },
        onMeta: (meta) => {
          if (!meta?.model) return;
          message.model = meta.model;
          if (member.model !== meta.model) {
            member.model = meta.model;
            store.setMemberModel(member.id, meta.model);
            sendEvent('member:update', { member });
          }
        },
        onError: (errorText) => {
          message.error = errorText;
        },
        onEnd: (result) => {
          message.status = result.status;
          message.error = result.error || '';
          message.endedAt = Date.now();
          message.duration = result.duration;
          if (result.sessionId) {
            message.sessionId = result.sessionId;
            member.sessionId = result.sessionId;
          }
          if (result.status === 'done') {
            if (supportsSession) store.bumpTurn(member.id);
            if (result.sessionId) store.setSession(member.id, result.sessionId);

            const { text: cleanText, bulletin } = extractBulletin(message.text);
            if (bulletin) {
              message.text = cleanText;
              message.bulletin = bulletin;
              store.setBulletin(member.id, member.name, bulletin);
              sendEvent('bulletin:update', { bulletin: store.bulletin() });
            }
          }
          if (result.stderr && result.status === 'error' && !message.error) {
            message.error = result.stderr.trim().slice(-1200);
          }
          store.saveConfig();
          sendEvent('message:update', { message });
          broadcastMembers();
        },
      },
    });
  } catch (err) {
    message.status = 'error';
    message.error = err.message;
    message.endedAt = Date.now();
    sendEvent('message:update', { message });
  }

  broadcastMembers();
  return message;
}

/* ------------------------------------------------------------------ */
/* 路由                                                                */
/* ------------------------------------------------------------------ */

async function handleApi(req, res, url) {
  const pathname = url.pathname;

  if (req.method === 'GET' && pathname === '/api/bootstrap') {
    return json(res, 200, {
      members: store.members().map(memberPublic),
      messages: store.messages(),
      detected,
      presets: PRESETS,
      running: [...runner.active.keys()],
      root: ROOT,
      workspaces: store.workspaces(),
      bulletin: store.bulletin(),
      settings: store.config.settings,
    });
  }

  if (req.method === 'GET' && pathname === '/api/detect') {
    if (url.searchParams.get('refresh') === '1') {
      detected = detectAll();
    }
    return json(res, 200, { detected });
  }

  if (req.method === 'POST' && pathname === '/api/detect-command') {
    const body = await readBody(req);
    if (!body.command) return json(res, 400, { error: '请提供命令' });
    return json(res, 200, detectCommand(String(body.command)));
  }

  if (req.method === 'POST' && pathname === '/api/uploads') {
    const name = cleanFileName(url.searchParams.get('name') || 'file');
    const buffer = await readRawBody(req, MAX_UPLOAD);
    if (!buffer.length) return json(res, 400, { error: '文件内容为空' });
    const id = crypto.randomUUID();
    const dir = path.join(UPLOAD_DIR, id);
    fs.mkdirSync(dir, { recursive: true });
    const filePath = path.join(dir, name);
    fs.writeFileSync(filePath, buffer);
    return json(res, 200, {
      file: attachmentPublic({
        id,
        name,
        size: buffer.length,
        mime: String(req.headers['content-type'] || ''),
        path: filePath,
      }),
    });
  }

  const fileMatch = pathname.match(/^\/api\/files\/([a-f0-9-]{36})\/(.+)$/);
  if (req.method === 'GET' && fileMatch) {
    const id = fileMatch[1];
    const name = cleanFileName(decodeURIComponent(fileMatch[2]));
    const dir = path.join(UPLOAD_DIR, id);
    const filePath = path.join(dir, name);
    if (!filePath.startsWith(dir + path.sep)) {
      return json(res, 403, { error: '无效的文件路径' });
    }
    fs.readFile(filePath, (err, data) => {
      if (err) return json(res, 404, { error: '文件不存在' });
      res.writeHead(200, {
        'Content-Type': FILE_MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
        'Cache-Control': 'no-cache',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "sandbox; default-src 'none'",
      });
      res.end(data);
    });
    return;
  }

  if (req.method === 'GET' && pathname === '/api/bulletin') {
    return json(res, 200, { bulletin: store.bulletin() });
  }

  if (req.method === 'DELETE' && pathname === '/api/bulletin') {
    const bulletin = store.clearBulletin();
    sendEvent('bulletin:update', { bulletin });
    return json(res, 200, { ok: true, bulletin });
  }

  const bulletinMatch = pathname.match(/^\/api\/bulletin\/([^/]+)$/);
  if (req.method === 'PATCH' && bulletinMatch) {
    const memberId = decodeURIComponent(bulletinMatch[1]);
    const current = store.bulletin().find((item) => item.memberId === memberId);
    if (!current) return json(res, 404, { error: '公告不存在' });

    let body = {};
    try {
      body = JSON.parse((await readRawBody(req, 64 * 1024)).toString('utf8') || '{}');
    } catch {
      return json(res, 400, { error: '请求格式错误' });
    }

    const text = String(body.text || '').trim().slice(0, 300);
    const bulletin = text
      ? store.setBulletin(memberId, current.memberName, text)
      : store.removeBulletin(memberId);
    sendEvent('bulletin:update', { bulletin });
    return json(res, 200, { ok: true, bulletin });
  }

  if (req.method === 'DELETE' && bulletinMatch) {
    const bulletin = store.removeBulletin(decodeURIComponent(bulletinMatch[1]));
    sendEvent('bulletin:update', { bulletin });
    return json(res, 200, { ok: true, bulletin });
  }

  if (req.method === 'GET' && pathname === '/api/workspaces') {
    return json(res, 200, { workspaces: store.workspaces() });
  }

  if (req.method === 'POST' && pathname === '/api/workspaces') {
    const body = await readBody(req);
    const name = String(body.name || '').trim();
    const workspacePath = path.resolve(String(body.path || '').trim());
    if (!name) return json(res, 400, { error: '请填写工作区名称' });
    if (!validateCwd(workspacePath)) return json(res, 400, { error: `目录不存在：${workspacePath}` });
    const workspace = store.addWorkspace({ name, path: workspacePath });
    return json(res, 200, { workspace });
  }

  const workspaceMatch = pathname.match(/^\/api\/workspaces\/([^/]+)$/);
  if (workspaceMatch) {
    const id = decodeURIComponent(workspaceMatch[1]);
    const existing = store.workspace(id);
    if (!existing) return json(res, 404, { error: '工作区不存在' });

    if (req.method === 'PATCH') {
      const body = await readBody(req);
      const patch = {};
      if (body.name !== undefined) {
        const name = String(body.name || '').trim();
        if (!name) return json(res, 400, { error: '请填写工作区名称' });
        patch.name = name;
      }
      if (body.path !== undefined) {
        const workspacePath = path.resolve(String(body.path || '').trim());
        if (!validateCwd(workspacePath)) return json(res, 400, { error: `目录不存在：${workspacePath}` });
        patch.path = workspacePath;
      }
      return json(res, 200, { workspace: store.updateWorkspace(id, patch) });
    }

    if (req.method === 'DELETE') {
      store.removeWorkspace(id);
      return json(res, 200, { ok: true });
    }
  }

  if (req.method === 'POST' && pathname === '/api/members') {
    const body = await readBody(req);
    const normalized = normalizeMemberInput(body);
    if (normalized.error) return json(res, 400, { error: normalized.error });
    const member = store.addMember(normalized.value);
    broadcastMembers();
    return json(res, 200, { member: memberPublic(member) });
  }

  const memberMatch = pathname.match(/^\/api\/members\/([^/]+)(\/reset-session)?$/);
  if (memberMatch) {
    const id = decodeURIComponent(memberMatch[1]);
    const member = store.member(id);
    if (!member) return json(res, 404, { error: '成员不存在' });

    if (req.method === 'PATCH' && !memberMatch[2]) {
      const body = await readBody(req);
      const normalized = normalizeMemberInput(body, member);
      if (normalized.error) return json(res, 400, { error: normalized.error });
      const updated = store.updateMember(id, normalized.value);
      broadcastMembers();
      return json(res, 200, { member: memberPublic(updated) });
    }

    if (req.method === 'DELETE' && !memberMatch[2]) {
      if (runner.isBusy(member.id)) {
        return json(res, 409, { error: '成员正在执行任务，请先停止' });
      }
      store.removeMember(id);
      broadcastMembers();
      return json(res, 200, { ok: true });
    }

    if (req.method === 'POST' && memberMatch[2]) {
      const updated = store.resetSession(id);
      broadcastMembers();
      return json(res, 200, { member: memberPublic(updated) });
    }
  }

  if (req.method === 'POST' && pathname === '/api/send') {
    const body = await readBody(req);
    const text = String(body.text || '').trim();
    const mentions = Array.isArray(body.mentions) ? [...new Set(body.mentions.map(String))] : [];
    if (!text) return json(res, 400, { error: '消息不能为空' });
    if (!mentions.length) return json(res, 400, { error: '请用 @ 指定至少一个成员' });

    const targets = mentions.map((id) => store.member(id)).filter(Boolean);
    if (!targets.length) return json(res, 400, { error: '指定的成员不存在' });

    const attachments = (Array.isArray(body.attachments) ? body.attachments : [])
      .slice(0, 20)
      .map(resolveAttachment)
      .filter(Boolean);

    let workspace = null;
    if (body.workspaceId) {
      workspace = store.workspace(String(body.workspaceId));
      if (!workspace) return json(res, 400, { error: '工作区不存在' });
      if (!validateCwd(workspace.path)) return json(res, 400, { error: `工作区目录不存在：${workspace.path}` });
    }

    const userMessage = {
      id: crypto.randomUUID(),
      role: 'user',
      text,
      mentions: targets.map((m) => ({ id: m.id, name: m.name })),
      attachments,
      workspace: workspace ? { id: workspace.id, name: workspace.name, path: workspace.path } : null,
      createdAt: Date.now(),
    };
    store.addMessage(userMessage);
    sendEvent('message:new', { message: userMessage });

    if (workspace) store.setSetting('lastWorkspaceId', workspace.id);

    const started = [];
    for (const member of targets) {
      if (runner.isBusy(member.id)) {
        systemMessage(`${member.name} 正在执行上一条任务，本次已跳过。`, 'warn');
        continue;
      }
      const message = startAgentRun(member, text, userMessage);
      started.push({ memberId: member.id, messageId: message.id });
    }

    return json(res, 200, { ok: true, userMessageId: userMessage.id, started });
  }

  const stopMatch = pathname.match(/^\/api\/runs\/([^/]+)\/stop$/);
  if (req.method === 'POST' && stopMatch) {
    const runId = decodeURIComponent(stopMatch[1]);
    const ok = runner.stop(runId);
    return json(res, ok ? 200 : 404, ok ? { ok: true } : { error: '该任务已结束' });
  }

  if (req.method === 'POST' && pathname === '/api/clear') {
    runner.stopAll();
    store.clearMessages();
    sendEvent('chat:cleared', {});
    return json(res, 200, { ok: true });
  }

  return json(res, 404, { error: '接口不存在' });
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.ico': 'image/x-icon',
};

const FILE_MIME = {
  ...MIME,
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.pdf': 'application/pdf',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.zip': 'application/zip',
};

function serveStatic(res, url) {
  const rel = url.pathname === '/' ? '/index.html' : url.pathname;
  const filePath = path.join(PUBLIC_DIR, path.normalize(decodeURIComponent(rel)));
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy':
        "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'",
    });
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || HOST}`);

  if (ACCESS_TOKEN) {
    const queryToken = url.searchParams.get('token');
    if (tokenMatches(queryToken)) {
      // 用链接里的口令换一个 cookie，之后页面与 SSE 都会自动带上
      url.searchParams.delete('token');
      const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
      res.writeHead(302, {
        'Set-Cookie': `${COOKIE_NAME}=${encodeURIComponent(ACCESS_TOKEN)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=604800${secure}`,
        'Cache-Control': 'no-store',
        Location: `${url.pathname}${url.search}`,
      });
      res.end();
      return;
    }
    if (!hasAccess(req, url)) {
      deny(res, url.pathname.startsWith('/api/'));
      return;
    }
  }

  if (url.pathname === '/api/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write('retry: 3000\n\n');
    // 反向代理（例如 Cloudflare 隧道）会缓冲很小的响应，先推一段填充让首包尽快到达
    res.write(`event: hello\ndata: ${JSON.stringify({ ts: Date.now() })}\n\n`);
    res.write(`: ${' '.repeat(2048)}\n\n`);
    sseClients.add(res);
    const heartbeat = setInterval(() => {
      try { res.write(`event: ping\ndata: ${JSON.stringify({ ts: Date.now() })}\n\n`); } catch { /* ignore */ }
    }, 10_000);
    req.on('close', () => {
      clearInterval(heartbeat);
      sseClients.delete(res);
    });
    return;
  }

  if (url.pathname.startsWith('/api/')) {
    try {
      await handleApi(req, res, url);
    } catch (err) {
      json(res, 500, { error: err.message || '服务器错误' });
    }
    return;
  }

  serveStaticSafe(res, url);
});

function serveStaticSafe(res, url) {
  try {
    serveStatic(res, url);
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Bad request');
  }
}

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`端口 ${PORT} 已被占用，请设置 PORT 环境变量后重试。`);
    process.exit(1);
  }
  throw err;
});

server.listen(PORT, HOST, () => {
  const addr = `http://${HOST}:${PORT}`;
  console.log(`\n  Agent 群聊已启动: ${addr}`);
  console.log(`  项目目录: ${ROOT}`);
  console.log(`  访问口令: ${ACCESS_TOKEN ? '已开启（远程访问需带 ?token=）' : '未开启（仅本机可访问）'}`);
  console.log(`  成员: ${store.members().map((m) => m.name).join(' / ') || '（暂无，请在界面添加）'}\n`);
  if (process.env.NO_OPEN !== '1') {
    try {
      spawn('cmd', ['/c', 'start', '', addr], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    } catch {
      // 打开浏览器失败不影响服务
    }
  }
});

function shutdown() {
  try { store.saveNow(); } catch { /* ignore */ }
  runner.stopAll();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
