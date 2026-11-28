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

/** 取某个群聊的数据；不传 room 时用当前激活群聊。 */
async function roomData(roomArg) {
  const boot = await api('GET', '/api/bootstrap');
  const rooms = boot.rooms || [];
  const key = lower(roomArg || '');
  const room = key
    ? rooms.find((r) => r.id === roomArg) ||
      rooms.find((r) => lower(r.name) === key) ||
      rooms.find((r) => lower(r.name).startsWith(key))
    : rooms.find((r) => r.id === boot.activeRoomId);
  if (key && !room) {
    throw new Error(`没有找到群聊「${roomArg}」。可用群聊：${rooms.map((r) => `${r.name}（${r.id}）`).join('、') || '（无）'}`);
  }
  if (!room || room.id === boot.activeRoomId) return { ...boot, room };
  const ctx = await api('GET', `/api/rooms/${encodeURIComponent(room.id)}/context`);
  return {
    ...ctx,
    room,
    allMembers: boot.allMembers,
    workspaces: boot.workspaces,
    root: boot.root,
    settings: boot.settings,
    activeRoomId: boot.activeRoomId,
    rooms,
  };
}

async function toolListRooms() {
  const boot = await api('GET', '/api/bootstrap');
  const rooms = boot.rooms || [];
  if (!rooms.length) return '还没有群聊。';
  const lines = rooms.map((room) => {
    const active = room.id === boot.activeRoomId ? ' · 当前' : '';
    return `- ${room.name}（id: ${room.id}，${room.memberCount} 位成员，${room.docCount ?? 0} 个群文档，目录: ${room.cwd}）${active}`;
  });
  return `共 ${rooms.length} 个群聊：\n${lines.join('\n')}`;
}

async function toolListMembers(args) {
  const boot = await roomData(args.room);
  const members = boot.members || [];
  if (!members.length) {
    return `群聊「${boot.room?.name || ''}」里还没有成员。请在 Agent 群聊界面「本机检测」里添加。`;
  }
  const lines = members.map((m) => {
    const state = m.running ? '执行中' : '空闲';
    const turn = m.turns ? `，已走过 ${m.turns} 轮上下文` : '';
    const model = m.selectedModel ? `，指定模型: ${m.selectedModel}` : m.model ? `，实际模型: ${m.model}` : '';
    return `- ${m.name}（id: ${m.id}，类型: ${m.kind}，${state}${turn}${model}，目录: ${m.cwd}）`;
  });
  return `群聊「${boot.room?.name || ''}」成员共 ${members.length} 位：\n${lines.join('\n')}`;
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

async function toolProgress(args = {}) {
  const boot = await roomData(args.room);
  const bulletin = boot.bulletin || [];
  if (!bulletin.length) return `群聊「${boot.room?.name || ''}」暂无进度记录。`;

  const fmtTime = (e) => new Date(e.updatedAt || e.createdAt || Date.now())
    .toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
  const stateMap = { in_progress: '进行中', blocked: '阻塞', done: '完成', open: '待办' };
  const renderEntry = (e) => {
    const state = e.state ? ` [${stateMap[e.state] || e.state}]` : '';
    const done = e.done || e.text || '';
    const next = e.next ? `\n    → 下一步: ${e.next}` : '';
    return `  - ${e.memberName || 'Agent'} ${fmtTime(e)}${state} ${done}${next}`;
  };

  // 优先按任务聚合：用 tasks 元数据 + bulletin.taskId
  const tasks = boot.tasks || [];
  const taskMeta = new Map(tasks.map((t) => [t.id, t]));
  const groups = new Map();
  for (const e of bulletin) {
    const key = e.taskId || '__orphan__';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(e);
  }

  const sorted = [...groups.entries()].sort((a, b) => {
    if (a[0] === '__orphan__') return 1;
    if (b[0] === '__orphan__') return -1;
    const ta = taskMeta.get(a[0]); const tb = taskMeta.get(b[0]);
    return (tb?.lastAt || 0) - (ta?.lastAt || 0);
  });

  const lines = [];
  for (const [key, entries] of sorted) {
    const meta = key !== '__orphan__' ? taskMeta.get(key) : null;
    entries.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    let title = meta ? meta.title : (key === '__orphan__' ? '未归类' : '任务');
    if (!meta) {
      const named = entries.find((e) => e.task);
      if (named) title = named.task;
    }
    const status = meta ? (stateMap[meta.status] || meta.status || '') : '';
    const members = [...new Set(entries.map((e) => e.memberName).filter(Boolean))].join('、');
    const head = `### ${title}${status ? `（${status}）` : ''}${members ? ` · ${members}` : ''}`;
    lines.push(head, ...entries.map(renderEntry), '');
  }

  return lines.join('\n').trim();
}

async function toolRecentMessages(args = {}) {
  const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 100);
  const boot = await roomData(args.room);
  const messages = (boot.messages || []).slice(-limit);
  if (!messages.length) return `群聊「${boot.room?.name || ''}」里还没有消息。`;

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
      const bulletinTag = m.bulletin
        ? ` [公告${typeof m.bulletin === 'object' && m.bulletin.state ? `:${m.bulletin.state}` : ''}]`
        : '';
      const body = m.text ? oneLine(m.text) : m.error ? oneLine(m.error) : '（无输出）';
      return `[${time}] ${m.memberName}（${state}）${bulletinTag}：${body}`;
    }
    return `[${time}] 系统：${oneLine(m.text)}`;
  });
  return lines.join('\n');
}

function oneLine(text) {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

/** 群文档：list / read / write，按当前群聊或指定群聊。 */
async function toolDocs(args = {}) {
  const action = String(args.action || 'list').toLowerCase();
  const boot = await roomData(args.room);
  const room = boot.room;
  if (!room) throw new Error('没有可用的群聊');
  const docs = boot.documents || [];

  if (action === 'list') {
    if (!docs.length) return `群聊「${room.name}」还没有群文档。可以用 action=write 新建。`;
    const lines = docs.map((doc) => {
      const kind = doc.kind === 'markdown' ? '协作文档' : '文件';
      return `- ${doc.name}（id: ${doc.id}，${kind}，${doc.size} 字节）：${doc.path}`;
    });
    return `群聊「${room.name}」的群文档共 ${docs.length} 个：\n${lines.join('\n')}`;
  }

  const key = lower(args.doc || args.name || '');
  const doc = docs.find((d) => d.id === (args.doc || args.name)) ||
    docs.find((d) => lower(d.name) === key) ||
    docs.find((d) => lower(d.name).startsWith(key));

  if (action === 'read') {
    if (!doc) throw new Error(`没有找到文档「${args.doc || args.name}」。可用：${docs.map((d) => d.name).join('、') || '（无）'}`);
    if (doc.kind !== 'markdown') throw new Error(`「${doc.name}」是文件类型，请直接读取路径：${doc.path}`);
    const { content } = await api('GET', `/api/docs/${encodeURIComponent(doc.id)}`);
    return `# ${doc.name}\n\n${content}`;
  }

  if (action === 'write') {
    const content = String(args.content ?? '');
    if (!content) throw new Error('content 不能为空');
    if (doc) {
      if (doc.kind !== 'markdown') throw new Error(`「${doc.name}」是文件类型，不支持直接写入`);
      await api('PATCH', `/api/docs/${encodeURIComponent(doc.id)}`, { content });
      return `已写入群文档「${doc.name}」（${Buffer.byteLength(content)} 字节）。文件路径：${doc.path}`;
    }
    const name = String(args.name || args.doc || '协作文档.md');
    const result = await api('POST', '/api/docs', { roomId: room.id, name, content });
    return `已在群聊「${room.name}」新建文档「${result.doc.name}」。文件路径：${result.doc.path}`;
  }

  throw new Error('action 只支持 list / read / write');
}

/** 按 id / 名称 / 类型定位单个成员，模型相关工具共用。 */
async function findMember(key) {
  const boot = await api('GET', '/api/bootstrap');
  const members = boot.allMembers || boot.members || [];
  const k = lower(key);
  const member = members.find((m) => m.id === key) ||
    members.find((m) => lower(m.name) === k) ||
    members.find((m) => lower(m.name).startsWith(k)) ||
    members.find((m) => lower(m.kind) === k);
  if (!member) {
    throw new Error(`没有找到成员「${key}」。可用成员：${members.map((m) => m.name).join('、') || '（无）'}`);
  }
  return member;
}

async function toolListModels(args) {
  const member = args.member ? await findMember(args.member) : null;
  const kind = String(args.kind || member?.kind || '').trim();
  if (!kind) throw new Error('请提供 kind（CLI 类型）或 member（成员名称）');

  const result = args.refresh
    ? await api('POST', '/api/models/detect', { kind, command: member?.command || '', memberId: member?.id || '' })
    : await api('GET', `/api/models?kind=${encodeURIComponent(kind)}`);

  const catalog = result.catalog || { options: [], hint: '' };
  const options = catalog.options || [];
  if (!options.length) return `${kind} 暂时没有预置模型，可以直接用 agentchat_set_model 或 agentchat_send 的 model 参数填任意模型 ID。`;
  const lines = options.slice(0, 80).map((o) => `- ${o.value}${o.label && o.label !== o.value ? ` — ${o.label}` : ''} [${o.source || 'preset'}]`);
  const tail = options.length > 80 ? `\n…还有 ${options.length - 80} 个，未全部列出。` : '';
  return [
    `${kind} 可用模型（共 ${options.length} 个，参数：--model <ID>）：`,
    catalog.hint || '',
    args.refresh && !result.ok ? `拉取失败：${result.error}` : '',
    ...lines,
    tail,
    '\n也可以直接使用任意模型 ID，不局限于这个列表。',
  ].filter(Boolean).join('\n');
}

async function toolSetModel(args) {
  const member = await findMember(String(args.member || '').trim());
  const model = String(args.model || '').trim();
  const result = await api('PATCH', `/api/members/${encodeURIComponent(member.id)}/model`, { model });
  const applied = result.member?.selectedModel || '';
  return applied
    ? `已把成员「${member.name}」(${member.kind}) 的执行模型固定为 ${applied}。下一条任务生效，正在执行的任务不受影响。`
    : `已恢复成员「${member.name}」的默认模型（由 CLI 自身配置决定）。`;
}

async function toolSend(args) {
  const text = String(args.text || '').trim();
  if (!text) throw new Error('text 不能为空');

  const boot = await api('GET', '/api/bootstrap');
  const rooms = boot.rooms || [];
  const roomKey = lower(args.room || '');
  const room = roomKey
    ? rooms.find((r) => r.id === args.room) ||
      rooms.find((r) => lower(r.name) === roomKey) ||
      rooms.find((r) => lower(r.name).startsWith(roomKey))
    : rooms.find((r) => r.id === boot.activeRoomId) || null;
  if (roomKey && !room) {
    throw new Error(`没有找到群聊「${args.room}」。可用群聊：${rooms.map((r) => r.name).join('、') || '（无）'}`);
  }
  const pool = boot.allMembers || boot.members || [];
  const memberIds = new Set(room?.memberIds || []);
  const members = room ? pool.filter((m) => memberIds.has(m.id)) : pool;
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

  // model: 本次所有成员统一换模型；models: {成员名: 模型ID} 逐个指定，优先级更高。
  const modelOverrides = {};
  const singleModel = String(args.model || '').trim();
  if (singleModel) {
    for (const member of targets) modelOverrides[member.id] = singleModel;
  }
  if (args.models && typeof args.models === 'object' && !Array.isArray(args.models)) {
    for (const [key, value] of Object.entries(args.models)) {
      const model = String(value || '').trim();
      if (!model) continue;
      const k = lower(key);
      const target = targets.find((m) => m.id === key || lower(m.name) === k || lower(m.kind) === k);
      if (!target) throw new Error(`models 里的「${key}」不是本次接收成员`);
      modelOverrides[target.id] = model;
    }
  }

  const { userMessageId, started } = await api('POST', '/api/send', {
    text,
    mentions: targets.map((m) => m.id),
    attachments: attachments.map((f) => ({ id: f.id, name: f.name, mime: f.mime })),
    roomId: room?.id || '',
    workspaceId: workspace ? workspace.id : '',
    modelOverrides,
  });

  const head = [
    `已发送到群聊「${room?.name || '当前群聊'}」${workspace ? `（工作区：${workspace.name}）` : ''}。`,
    `接收成员：${targets.map((m) => m.name).join('、')}`,
    Object.keys(modelOverrides).length
      ? `本次模型覆盖：${targets.filter((m) => modelOverrides[m.id]).map((m) => `${m.name} → ${modelOverrides[m.id]}`).join('、')}`
      : '',
    attachments.length ? `附件：${attachments.map((f) => f.name).join('、')}` : '',
    started.some((s) => s.queued)
      ? `其中 ${started.filter((s) => s.queued).length} 个任务已排队，成员空闲后自动执行`
      : '',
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
    const snapshot = room && room.id !== boot.activeRoomId
      ? await api('GET', `/api/rooms/${encodeURIComponent(room.id)}/context`)
      : await api('GET', '/api/bootstrap');
    for (const message of snapshot.messages || []) {
      if (!pending.has(message.id)) continue;
      if (message.status === 'running' || message.status === 'queued') continue;
      finished.set(message.id, message);
      pending.delete(message.id);
    }
  }

  const blocks = [];
  for (const [messageId, name] of pending) {
    blocks.push(`### ${name}\n仍在执行或排队（超过 ${Math.round(timeoutMs / 1000)} 秒未完成），可在群聊界面查看或取消排队。`);
    void messageId;
  }
  for (const message of finished.values()) {
    const label = message.status === 'done' ? '已完成'
      : message.status === 'error' ? '执行失败'
        : message.status === 'cancelled' ? '排队已取消' : '已停止';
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
    name: 'agentchat_list_rooms',
    description: '列出本地 Agent 群聊的所有群聊（名称、id、成员数、群文档数、工作目录），并标出当前激活的群聊。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'agentchat_list_members',
    description: '列出某个群聊里的成员（名称、id、类型、运行状态、模型、工作目录）。不传 room 时用当前群聊。发消息前可先调用它确认 @ 谁。',
    inputSchema: {
      type: 'object',
      properties: { room: { type: 'string', description: '群聊名称或 id，省略则用当前群聊。' } },
      additionalProperties: false,
    },
  },
  {
    name: 'agentchat_send',
    description:
      '向本地 Agent 群聊发一条消息，并默认等待被 @ 的成员用真实 CLI 执行完成，返回各自的回复。' +
      '成员名或 @名称 都可以；支持一次派给多个成员并行执行；支持附带本机文件绝对路径作为附件。' +
      '不传 room 时发到当前激活的群聊。',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '消息内容；也可以直接写「@Qoder 帮我看看…」' },
        room: { type: 'string', description: '可选：发到哪个群聊（名称或 id），省略则用当前激活的群聊。' },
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
        model: {
          type: 'string',
          description: '可选：仅对这一条消息临时换模型，对所有接收成员生效，例如 "sonnet"、"opencode/beam-free"。可以填任意模型 ID。',
        },
        models: {
          type: 'object',
          additionalProperties: { type: 'string' },
          description: '可选：逐成员临时指定模型，例如 {"Qoder":"Fast","opencode":"opencode/beam-free"}；优先于 model。',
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
    description: '读取某个群聊最近的消息时间线（用户/成员/系统），用于查看上下文或跟踪执行进度。',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: '条数，默认 20，上限 100。' },
        room: { type: 'string', description: '群聊名称或 id，省略则用当前群聊。' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'agentchat_docs',
    description:
      '读写群聊的群文档（每个群独立的协作文档区）。action=list 列出文档；action=read 读取协作文档正文；' +
      'action=write 写入已有协作文档，或按 name 新建一个 markdown 协作文档。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'read', 'write'], description: '默认 list。' },
        room: { type: 'string', description: '群聊名称或 id，省略则用当前群聊。' },
        doc: { type: 'string', description: '文档名称或 id（read / write 时使用）。' },
        name: { type: 'string', description: '新建文档时的名称，例如 接口设计.md。' },
        content: { type: 'string', description: 'write 时的完整正文（markdown）。' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'agentchat_list_models',
    description:
      '查询某个 CLI 类型/成员可选的模型 ID。返回预置候选、群里实际用过的模型，以及从本机 CLI 拉取过的模型。' +
      'refresh=true 时会执行本机 CLI 的列表命令（仅 Qoder / opencode / DeepSeek 支持）。',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', description: 'CLI 类型，例如 claude / codex / qoder / codebuddy / opencode。传 member 时可省略。' },
        member: { type: 'string', description: '成员名称或 id；传了就按它的 CLI 类型查询。' },
        refresh: { type: 'boolean', description: '是否从本机 CLI 重新拉取可用模型，默认 false。' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'agentchat_set_model',
    description:
      '给某个成员固定执行模型（下一条任务起生效），或清空 model 恢复 CLI 默认配置。' +
      '想只对一条消息临时换模型，用 agentchat_send 的 model / models 参数。',
    inputSchema: {
      type: 'object',
      properties: {
        member: { type: 'string', description: '成员名称、id 或 CLI 类型。' },
        model: { type: 'string', description: '模型 ID，例如 sonnet、GLM-5.3、opencode/beam-free；留空恢复 CLI 默认。' },
      },
      required: ['member'],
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
  {
    name: 'agentchat_progress',
    description:
      '查看群聊进度公告，按「任务」聚合：每个任务显示当前状态（进行中/阻塞/完成）、参与成员、以及各成员完成了什么、下一步该做什么。' +
      '多任务并行时，这是判断每件事推进到什么阶段、是否需要接手或协调的首选视图，比 agentchat_recent_messages 更精炼。',
    inputSchema: {
      type: 'object',
      properties: { room: { type: 'string', description: '群聊名称或 id，省略则用当前群聊。' } },
      additionalProperties: false,
    },
  },
];

const HANDLERS = {
  agentchat_list_rooms: toolListRooms,
  agentchat_list_members: toolListMembers,
  agentchat_send: toolSend,
  agentchat_recent_messages: toolRecentMessages,
  agentchat_docs: toolDocs,
  agentchat_list_models: toolListModels,
  agentchat_set_model: toolSetModel,
  agentchat_list_workspaces: toolListWorkspaces,
  agentchat_add_workspace: toolAddWorkspace,
  agentchat_progress: toolProgress,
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
        '它们的真实执行过程会流式显示在群聊界面。发任务用 agentchat_send，默认会等到执行结束并返回结果。' +
        '用 agentchat_list_rooms 查看群聊，用 agentchat_docs 查看或读写当前群的群文档。' +
        '用 agentchat_progress 查看各成员结构化进度（完成了什么、下一步做什么、当前状态）。' +
        '可以用 agentchat_list_models 查可用模型，用 agentchat_set_model 固定成员模型，或在 agentchat_send 里用 model / models 临时指定。',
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
