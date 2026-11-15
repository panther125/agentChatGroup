#!/usr/bin/env node
/**
 * Agent 群聊 MCP 桥（stdio）
 *
 * 让支持 MCP 的 IDE / 客户端（Trae、VS Code、Cursor、Claude Desktop…）
 * 里的 Agent 直接读写本地 Agent 群聊：列成员、发消息并等待真实 CLI 回复、
 * 看时间线、管理工作区。
 *
 * 只做协议转接，不直接启动 CLI；真正的执行仍由本地服务（server.js）负责。
 * 协议输出走 stdout，日志一律走 stderr，避免污染 JSON-RPC。
 */
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const BASE = (process.env.AGENTCHAT_URL || 'http://127.0.0.1:4319').replace(/\/+$/, '');
const SERVER_INFO = { name: 'agentchat', version: '1.0.0' };
const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const MAX_UPLOAD = 50 * 1024 * 1024;
const MAX_REPLY_CHARS = 6000;

function log(...args) {
  console.error('[agentchat-mcp]', ...args);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function api(method, pathname, body, headers = {}) {
  const init = { method, headers: { ...headers } };
  if (body !== undefined && body !== null) {
    if (Buffer.isBuffer(body)) {
      init.body = body;
      if (!init.headers['Content-Type']) init.headers['Content-Type'] = 'application/octet-stream';
    } else {
      init.headers['Content-Type'] = 'application/json; charset=utf-8';
      init.body = JSON.stringify(body);
    }
  }

  let res;
  try {
    res = await fetch(`${BASE}${pathname}`, init);
  } catch (err) {
    throw new Error(
      `无法连接 Agent 群聊服务 ${BASE}（${err.message}）。请先启动：cd /d E:\\AI\\agentChat && npm start`,
    );
  }

  const raw = await res.text();
  let data;
  try {
    data = raw ? JSON.parse(raw) : {};
  } catch {
    data = { raw };
  }
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

/* ------------------------------------------------------------------ */
/* 参数解析                                                            */
/* ------------------------------------------------------------------ */

const bare = (value) => String(value || '').replace(/^@/, '').trim();
const lower = (value) => bare(value).toLowerCase();

function resolveMembers(args, members) {
  const picked = [];
  const push = (member) => {
    if (member && !picked.some((m) => m.id === member.id)) picked.push(member);
  };

  const wanted = Array.isArray(args.members) ? args.members : args.member ? [args.member] : [];
  for (const item of wanted) {
    const key = lower(item);
    if (!key) continue;
    push(members.find((m) => m.id === item));
    push(members.find((m) => lower(m.name) === key));
    push(members.find((m) => lower(m.name).startsWith(key)));
    push(members.find((m) => lower(m.kind) === key));
  }

  if (!picked.length) {
    const text = String(args.text || '');
    const sorted = [...members].sort((a, b) => b.name.length - a.name.length);
    for (const member of sorted) {
      if (text.includes(`@${member.name}`)) push(member);
    }
  }

  return picked;
}

function resolveWorkspace(args, workspaces) {
  if (!args.workspace) return null;
  const key = lower(args.workspace);
  return (
    workspaces.find((w) => w.id === args.workspace) ||
    workspaces.find((w) => lower(w.name) === key) ||
    workspaces.find((w) => lower(w.path) === key) ||
    null
  );
}

async function uploadFile(filePath) {
  const abs = path.resolve(String(filePath));
  let stat;
  try {
    stat = fs.statSync(abs);
  } catch {
    throw new Error(`文件不存在：${abs}`);
  }
  if (!stat.isFile()) throw new Error(`不是文件：${abs}`);
  if (stat.size > MAX_UPLOAD) throw new Error(`文件超过 50MB：${abs}`);

  const { file } = await api(
    'POST',
    `/api/uploads?name=${encodeURIComponent(path.basename(abs))}`,
    fs.readFileSync(abs),
  );
  return file;
}

/* ------------------------------------------------------------------ */
/* 工具实现                                                            */
/* ------------------------------------------------------------------ */

async function toolListMembers() {
  const boot = await api('GET', '/api/bootstrap');
  const members = boot.members || [];
  if (!members.length) {
    return '群里还没有成员。请在 Agent 群聊界面右侧「本机检测」里添加。';
  }
  const lines = members.map((m) => {
    const state = m.running ? '执行中' : '空闲';
    const turn = m.turns ? `，已走过 ${m.turns} 轮上下文` : '';
    return `- ${m.name}（id: ${m.id}，类型: ${m.kind}，${state}${turn}，目录: ${m.cwd}）`;
  });
  return `群成员共 ${members.length} 位：\n${lines.join('\n')}`;
}

async function toolListWorkspaces() {
  const { workspaces } = await api('GET', '/api/workspaces');
  if (!workspaces.length) return '还没有工作区。可用 agentchat_add_workspace 新建。';
  const lines = workspaces.map((w) => `- ${w.name}（id: ${w.id}）：${w.path}`);
  return `工作区共 ${workspaces.length} 个：\n${lines.join('\n')}`;
}

async function toolAddWorkspace(args) {
  const name = String(args.name || '').trim();
  const dir = String(args.path || '').trim();
  if (!name) throw new Error('name 不能为空');
  if (!dir) throw new Error('path 不能为空');
  const { workspace } = await api('POST', '/api/workspaces', { name, path: dir });
  return `已添加工作区「${workspace.name}」：${workspace.path}（id: ${workspace.id}）`;
}

async function toolRecentMessages(args) {
  const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 100);
  const boot = await api('GET', '/api/bootstrap');
  const messages = (boot.messages || []).slice(-limit);
  if (!messages.length) return '群聊里还没有消息。';

  const lines = messages.map((m) => {
    const time = new Date(m.createdAt).toLocaleTimeString('zh-CN', { hour12: false });
    if (m.role === 'user') {
      const who = m.mentions?.length ? `@${m.mentions.map((x) => x.name).join(' @')}` : '';
      const files = m.attachments?.length ? ` [附件: ${m.attachments.map((f) => f.name).join('、')}]` : '';
      const ws = m.workspace ? ` [工作区: ${m.workspace.name}]` : '';
      return `[${time}] 我 ${who}${ws}${files}：${oneLine(m.text)}`;
    }
    if (m.role === 'agent') {
      const state = m.status === 'running' ? '执行中' : m.status === 'done' ? '已完成' : m.status === 'error' ? '执行失败' : '已停止';
      const body = m.text ? oneLine(m.text) : m.error ? oneLine(m.error) : '（无输出）';
      return `[${time}] ${m.memberName}（${state}）：${body}`;
    }
    return `[${time}] 系统：${oneLine(m.text)}`;
  });
  return lines.join('\n');
}

function oneLine(text) {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

async function toolSend(args) {
  const text = String(args.text || '').trim();
  if (!text) throw new Error('text 不能为空');

  const boot = await api('GET', '/api/bootstrap');
  const members = boot.members || [];
  const targets = resolveMembers(args, members);
  if (!targets.length) {
    throw new Error(
      `没有匹配到成员。可用成员：${members.map((m) => m.name).join('、') || '（无）'}。` +
        '可以传 members: ["Qoder"]，或在 text 里写 @成员名。',
    );
  }

  const workspace = resolveWorkspace(args, boot.workspaces || []);
  if (args.workspace && !workspace) {
    throw new Error(`没有匹配到工作区「${args.workspace}」，可用：${(boot.workspaces || []).map((w) => w.name).join('、') || '（无）'}`);
  }

  const files = Array.isArray(args.files) ? args.files : args.files ? [args.files] : [];
  const attachments = [];
  for (const file of files) {
    attachments.push(await uploadFile(file));
  }

  const { userMessageId, started } = await api('POST', '/api/send', {
    text,
    mentions: targets.map((m) => m.id),
    attachments: attachments.map((f) => ({ id: f.id, name: f.name, mime: f.mime })),
    workspaceId: workspace ? workspace.id : '',
  });

  const head = [
    `已发送到 Agent 群聊${workspace ? `（工作区：${workspace.name}）` : ''}。`,
    `接收成员：${targets.map((m) => m.name).join('、')}`,
    attachments.length ? `附件：${attachments.map((f) => f.name).join('、')}` : '',
    `消息 id：${userMessageId}`,
  ]
    .filter(Boolean)
    .join('\n');

  const wait = args.wait !== false;
  if (!wait || !started.length) {
    return `${head}\n已派出 ${started.length} 个任务，未等待结果。可用 agentchat_recent_messages 查看进展。`;
  }

  const timeoutMs = Math.min(Math.max(Number(args.timeout_seconds) || 300, 10), 1800) * 1000;
  const pending = new Map(started.map((s) => [s.messageId, targets.find((m) => m.id === s.memberId)?.name || s.memberId]));
  const finished = new Map();
  const deadline = Date.now() + timeoutMs;

  while (pending.size && Date.now() < deadline) {
    await sleep(800);
    const snapshot = await api('GET', '/api/bootstrap');
    for (const message of snapshot.messages || []) {
      if (!pending.has(message.id)) continue;
      if (message.status === 'running') continue;
      finished.set(message.id, message);
      pending.delete(message.id);
    }
  }

  const blocks = [];
  for (const [messageId, name] of pending) {
    blocks.push(`### ${name}\n仍在执行（超过 ${Math.round(timeoutMs / 1000)} 秒未完成），可在群聊界面查看或停止。`);
    void messageId;
  }
  for (const message of finished.values()) {
    const label = message.status === 'done' ? '已完成' : message.status === 'error' ? '执行失败' : '已停止';
    const seconds = message.duration ? `，用时 ${(message.duration / 1000).toFixed(1)}s` : '';
    let body = message.text || message.error || '（无输出）';
    if (body.length > MAX_REPLY_CHARS) {
      body = `${body.slice(0, MAX_REPLY_CHARS)}\n…（已截断，完整内容见群聊界面）`;
    }
    blocks.push(`### ${message.memberName}（${label}${seconds}）\n${body}`);
  }

  return `${head}\n\n${blocks.join('\n\n')}`.trim();
}

/* ------------------------------------------------------------------ */
/* MCP 定义                                                            */
/* ------------------------------------------------------------------ */

const TOOLS = [
  {
    name: 'agentchat_list_members',
    description: '列出本地 Agent 群聊里的成员（名称、id、类型、运行状态、工作目录）。发消息前可以先调用它确认 @ 谁。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'agentchat_send',
    description:
      '向本地 Agent 群聊发一条消息，并默认等待被 @ 的成员用真实 CLI 执行完成，返回各自的回复。' +
      '成员名或 @名称 都可以；支持一次派给多个成员并行执行；支持附带本机文件绝对路径作为附件。',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '消息内容；也可以直接写「@Qoder 帮我看看…」' },
        members: {
          type: 'array',
          items: { type: 'string' },
          description: '要 @ 的成员，名称/id/类型均可，例如 ["Qoder","opencode"]。省略时从 text 里的 @ 解析。',
        },
        workspace: { type: 'string', description: '可选：工作区名称/id/路径，本条消息中所有成员都会在该目录执行。' },
        files: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：本机文件的绝对路径，作为附件随消息发出，成员可直接读取。',
        },
        wait: { type: 'boolean', description: '是否等待执行完成，默认 true。' },
        timeout_seconds: { type: 'number', description: '等待上限，默认 300 秒，最大 1800 秒。' },
      },
      required: ['text'],
      additionalProperties: false,
    },
  },
  {
    name: 'agentchat_recent_messages',
    description: '读取 Agent 群聊最近的消息时间线（用户/成员/系统），用于查看上下文或跟踪执行进度。',
    inputSchema: {
      type: 'object',
      properties: { limit: { type: 'number', description: '条数，默认 20，上限 100。' } },
      additionalProperties: false,
    },
  },
  {
    name: 'agentchat_list_workspaces',
    description: '列出已配置的群聊工作区（名称、id、目录路径）。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'agentchat_add_workspace',
    description: '新增一个群聊工作区（必须是本机已存在的目录）。',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '工作区名称，例如我的项目' },
        path: { type: 'string', description: '本机目录绝对路径，例如 E:\\work\\demo' },
      },
      required: ['name', 'path'],
      additionalProperties: false,
    },
  },
];

const HANDLERS = {
  agentchat_list_members: toolListMembers,
  agentchat_send: toolSend,
  agentchat_recent_messages: toolRecentMessages,
  agentchat_list_workspaces: toolListWorkspaces,
  agentchat_add_workspace: toolAddWorkspace,
};

/* ------------------------------------------------------------------ */
/* JSON-RPC over stdio                                                 */
/* ------------------------------------------------------------------ */

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function reply(id, result) {
  send({ jsonrpc: '2.0', id, result });
}

function fail(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } });
}

async function handle(msg) {
  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;

  if (method === 'initialize') {
    const requested = params?.protocolVersion;
    reply(id, {
      protocolVersion: PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSIONS[0],
      capabilities: { tools: { listChanged: false } },
      serverInfo: SERVER_INFO,
      instructions:
        '这是本地 Agent 群聊（AgentChat）的 MCP 桥。用它把任务派给本机已登录的 CLI Agent（例如 Qoder、Claude Code、Codex、opencode），' +
        '它们的真实执行过程会流式显示在群聊界面。发任务用 agentchat_send，默认会等到执行结束并返回结果。',
    });
    return;
  }

  if (isNotification) return; // notifications/initialized 等无需响应

  if (method === 'ping') {
    reply(id, {});
    return;
  }

  if (method === 'tools/list') {
    reply(id, { tools: TOOLS });
    return;
  }

  if (method === 'tools/call') {
    const name = params?.name;
    const handler = HANDLERS[name];
    if (!handler) {
      fail(id, -32602, `未知工具：${name}`);
      return;
    }
    try {
      const text = await handler(params?.arguments || {});
      reply(id, { content: [{ type: 'text', text: String(text) }], isError: false });
    } catch (err) {
      reply(id, { content: [{ type: 'text', text: err.message || '执行失败' }], isError: true });
    }
    return;
  }

  fail(id, -32601, `不支持的方法：${method}`);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let queue = Promise.resolve();

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    log('收到非 JSON 行，已忽略');
    return;
  }
  queue = queue
    .then(() => handle(msg))
    .catch((err) => {
      log('处理失败：', err.message);
      if (msg && msg.id !== undefined) fail(msg.id, -32603, err.message || '内部错误');
    });
});

rl.on('close', () => {
  queue.finally(() => process.exit(0));
});

process.on('uncaughtException', (err) => log('未捕获异常：', err.message));
process.on('unhandledRejection', (err) => log('未处理的 Promise 拒绝：', err && err.message));
