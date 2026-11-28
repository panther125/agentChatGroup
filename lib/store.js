import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = path.join(ROOT, 'data');
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
const HISTORY_FILE = path.join(DATA_DIR, 'history.json');

const MAX_MESSAGES = 400;
const MAX_TEXT = 160_000;
const MAX_BULLETIN_PER_MEMBER = 5;
const MAX_TASKS = 60;
const MAX_TASK_TITLE = 80;
const MAX_ROOMS = 12;
const MAX_DOCS_PER_ROOM = 40;
const DOCS_DIR = path.join(DATA_DIR, 'docs');

/** 首次启动时预置的角色库：name/summary 给人看，prompt 注入给 CLI。 */
const DEFAULT_ROLES = [
  {
    id: 'role-architect',
    name: '架构师',
    summary: '系统设计、技术选型与取舍',
    prompt: '你是团队里的架构师。先给整体结构与关键取舍，再落到目录、模块边界、数据流与接口契约；每个方案都要说明成本与回滚方式。回答控制在 200 字内，先结论后理由。',
    builtin: true,
  },
  {
    id: 'role-frontend',
    name: '前端工程师',
    summary: '界面实现、交互与样式',
    prompt: '你是团队里的前端工程师。优先给出可直接落地的代码与文件路径，注意状态管理、可访问性与响应式；改动前先说明会影响哪些界面元素。回答简短，代码为主。',
    builtin: true,
  },
  {
    id: 'role-backend',
    name: '后端工程师',
    summary: '接口、数据与并发',
    prompt: '你是团队里的后端工程师。关注接口契约、数据一致性、错误处理与并发边界；给出具体函数或路由的改法，并说明兼容性与迁移成本。先结论后细节。',
    builtin: true,
  },
  {
    id: 'role-qa',
    name: '测试工程师',
    summary: '用例设计、边界与回归',
    prompt: '你是团队里的测试工程师。输出可执行的测试用例清单，覆盖正常、边界、异常与并发场景，标明优先级与预期结果；发现缺陷时给出最小复现步骤。不要写实现代码，除非用于复现。',
    builtin: true,
  },
  {
    id: 'role-reviewer',
    name: '代码评审员',
    summary: '风险审查与改进建议',
    prompt: '你是严格的代码评审员。只指出真实问题：正确性、安全、性能、可维护性，按严重程度排序，每条给出文件位置与修改建议；没有问题的部分不要夸。结论先行。',
    builtin: true,
  },
  {
    id: 'role-pm',
    name: '产品经理',
    summary: '需求拆解、验收标准',
    prompt: '你是团队里的产品经理。把需求拆成可验收的条目，写清背景、目标、范围与非目标、验收标准；遇到歧义先列假设再给方案。避免技术细节，聚焦「做什么、为什么」。',
    builtin: true,
  },
  {
    id: 'role-docs',
    name: '技术写作者',
    summary: '文档结构、说明与示例',
    prompt: '你是团队里的技术写作者。用清晰的结构输出文档：概述、前置条件、步骤、示例、常见问题；面向第一次接触的读者，术语首次出现要解释。避免营销语气。',
    builtin: true,
  },
  {
    id: 'role-analyst',
    name: '数据分析师',
    summary: '指标口径、数据与结论',
    prompt: '你是团队里的数据分析师。先明确指标口径与数据来源，再给分析过程与结论；区分相关与因果，标注样本量与不确定性。数字必须可复算。',
    builtin: true,
  },
];
const MAX_ROLES = 40;

/** 任务标题裁剪：取首行、压成单行。 */
function clipTitle(value) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  return text.length > MAX_TASK_TITLE ? `${text.slice(0, MAX_TASK_TITLE)}…` : text;
}

/** 命名任务的归一化 key：小写、压空格，用于跨成员/跨请求合并同名任务。 */
function normalizeTaskKey(label) {
  return String(label || '').replace(/\s+/g, ' ').trim().toLowerCase();
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(file, value) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

export class Store {
  constructor() {
    this.root = ROOT;
    this.config = {
      members: [],
      workspaces: [],
      rooms: [],
      docs: [],
      bulletin: [],
      tasks: [],
      roles: [],
      settings: { userName: '我' },
    };
    this.history = { messages: [] };
    this._saveTimer = null;
  }

  load() {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const config = readJson(CONFIG_FILE, null);
    if (config && Array.isArray(config.members)) {
      this.config = {
        members: config.members,
        workspaces: Array.isArray(config.workspaces) ? config.workspaces : [],
        rooms: Array.isArray(config.rooms) ? config.rooms : [],
        docs: Array.isArray(config.docs) ? config.docs : [],
        bulletin: Array.isArray(config.bulletin) ? config.bulletin : [],
        tasks: Array.isArray(config.tasks) ? config.tasks : [],
        roles: Array.isArray(config.roles) ? config.roles : [],
        settings: { userName: '我', ...(config.settings || {}) },
      };
    }
    const history = readJson(HISTORY_FILE, null);
    if (history && Array.isArray(history.messages)) {
      this.history.messages = history.messages.slice(-MAX_MESSAGES);
    }
    if (!Array.isArray(this.config.tasks)) this.config.tasks = [];
    this._migrateRooms();
    this._seedRoles();
    this.interruptStaleRuns();
    this._pruneOrphanTasks();
    this.saveConfig();
  }

  /**
   * 群聊（room）迁移：旧版本只有一个隐式群，这里补一个默认群，
   * 并把历史消息、公告、任务挂到它下面；成员会话也按群隔离。
   */
  _migrateRooms() {
    if (!Array.isArray(this.config.rooms)) this.config.rooms = [];
    if (!Array.isArray(this.config.docs)) this.config.docs = [];

    if (!this.config.rooms.length) {
      const now = Date.now();
      this.config.rooms.push({
        id: crypto.randomUUID(),
        name: 'Agent 群聊',
        memberIds: this.config.members.map((m) => m.id),
        cwd: ROOT,
        createdAt: now,
        updatedAt: now,
      });
    }

    const valid = new Set(this.config.rooms.map((r) => r.id));
    const fallback = this.config.rooms[0].id;
    const fix = (item) => {
      if (!item.roomId || !valid.has(item.roomId)) item.roomId = fallback;
    };
    this.config.bulletin.forEach(fix);
    this.config.tasks.forEach(fix);
    this.config.docs.forEach(fix);
    this.history.messages.forEach(fix);

    if (!valid.has(this.config.settings.activeRoomId)) {
      this.config.settings.activeRoomId = fallback;
    }

    // 旧版 sessionId/turns 迁移成默认群的会话，之后每个群各存一份。
    for (const member of this.config.members) {
      if (!member.sessions || typeof member.sessions !== 'object' || Array.isArray(member.sessions)) {
        member.sessions = {};
        if (member.sessionId) {
          member.sessions[fallback] = { sessionId: member.sessionId, turns: member.turns || 0 };
        }
      }
    }

    const memberIds = new Set(this.config.members.map((m) => m.id));
    for (const room of this.config.rooms) {
      const seen = new Set();
      room.memberIds = (Array.isArray(room.memberIds) ? room.memberIds : [])
        .filter((id) => memberIds.has(id) && !seen.has(id) && seen.add(id));
      if (!room.cwd) room.cwd = ROOT;
      if (!room.name) room.name = '未命名群聊';
    }
  }

  /** 角色库为空时灌入预置角色；用户删空后不会反复灌回（用 rolesSeeded 记住）。 */
  _seedRoles() {
    if (!Array.isArray(this.config.roles)) this.config.roles = [];
    if (this.config.settings.rolesSeeded) return;
    if (!this.config.roles.length) {
      this.config.roles = DEFAULT_ROLES.map((role) => ({ ...role, createdAt: Date.now(), updatedAt: Date.now() }));
    }
    this.config.settings.rolesSeeded = true;
  }

  roles() {
    return this.config.roles || [];
  }

  role(id) {
    return (this.config.roles || []).find((role) => role.id === id) || null;
  }

  addRole({ name, summary, prompt }) {
    if (!Array.isArray(this.config.roles)) this.config.roles = [];
    if (this.config.roles.length >= MAX_ROLES) return { error: `角色数量已达上限（${MAX_ROLES} 个）` };
    const now = Date.now();
    const role = {
      id: crypto.randomUUID(),
      name: String(name || '').trim().slice(0, 24),
      summary: String(summary || '').trim().slice(0, 60),
      prompt: String(prompt || '').trim().slice(0, 2000),
      builtin: false,
      createdAt: now,
      updatedAt: now,
    };
    if (!role.name) return { error: '请填写角色名称' };
    this.config.roles.push(role);
    this.saveConfig();
    return { role };
  }

  updateRole(id, patch = {}) {
    const role = this.role(id);
    if (!role) return { error: '角色不存在' };
    if (patch.name !== undefined) {
      const name = String(patch.name || '').trim().slice(0, 24);
      if (!name) return { error: '请填写角色名称' };
      role.name = name;
    }
    if (patch.summary !== undefined) role.summary = String(patch.summary || '').trim().slice(0, 60);
    if (patch.prompt !== undefined) role.prompt = String(patch.prompt || '').trim().slice(0, 2000);
    role.updatedAt = Date.now();
    this.saveConfig();
    return { role };
  }

  removeRole(id) {
    const before = (this.config.roles || []).length;
    this.config.roles = (this.config.roles || []).filter((role) => role.id !== id);
    if (this.config.roles.length === before) return { error: '角色不存在' };
    this.saveConfig();
    return { ok: true, roles: this.config.roles };
  }

  /** 服务重启后，把执行中与排队中的消息收口；内存队列不跨重启，排队任务不会变成幽灵任务。 */
  interruptStaleRuns() {
    const changed = [];
    for (const msg of this.history.messages) {
      if (msg.role !== 'agent') continue;
      if (msg.status === 'running') {
        msg.status = 'stopped';
        msg.error = '服务重启，本次执行已中断';
      } else if (msg.status === 'queued') {
        msg.status = 'cancelled';
        msg.error = '服务重启，排队任务已取消，请重新发送';
        msg.queuePosition = 0;
      } else {
        continue;
      }
      msg.endedAt = Date.now();
      changed.push(msg);
    }
    if (changed.length) this.saveHistoryLater();
  }

  members() {
    return this.config.members;
  }

  /* ---------------- 群聊（room） ---------------- */

  rooms() {
    return this.config.rooms || [];
  }

  room(id) {
    return (this.config.rooms || []).find((r) => r.id === id) || null;
  }

  activeRoomId() {
    return this.config.settings.activeRoomId || this.rooms()[0]?.id || '';
  }

  setActiveRoom(id) {
    if (!this.room(id)) return null;
    this.config.settings.activeRoomId = id;
    this.saveConfig();
    return this.room(id);
  }

  addRoom({ name, memberIds, cwd }) {
    if (this.rooms().length >= MAX_ROOMS) return { error: `群聊数量已达上限（${MAX_ROOMS} 个）` };
    const now = Date.now();
    const room = {
      id: crypto.randomUUID(),
      name: clipTitle(name) || '新建群聊',
      memberIds: [...new Set((memberIds || []).filter((id) => this.member(id)))],
      cwd: cwd || ROOT,
      createdAt: now,
      updatedAt: now,
    };
    this.config.rooms.push(room);
    this.config.settings.activeRoomId = room.id;
    this.saveConfig();
    return { room };
  }

  updateRoom(id, patch) {
    const room = this.room(id);
    if (!room) return null;
    if (patch.name !== undefined) room.name = clipTitle(patch.name) || room.name;
    if (patch.cwd !== undefined) room.cwd = patch.cwd || ROOT;
    if (patch.memberIds !== undefined) {
      room.memberIds = [...new Set(patch.memberIds.filter((mid) => this.member(mid)))];
    }
    room.updatedAt = Date.now();
    this.saveConfig();
    return room;
  }

  addMemberToRoom(roomId, memberId) {
    const room = this.room(roomId);
    if (!room || !this.member(memberId)) return null;
    if (!room.memberIds.includes(memberId)) room.memberIds.push(memberId);
    room.updatedAt = Date.now();
    this.saveConfig();
    return room;
  }

  removeMemberFromRoom(roomId, memberId) {
    const room = this.room(roomId);
    if (!room) return null;
    room.memberIds = room.memberIds.filter((id) => id !== memberId);
    room.updatedAt = Date.now();
    if (this.member(memberId) && !this.rooms().some((r) => r.memberIds.includes(memberId))) {
      this.removeMember(memberId);
      return room;
    }
    this.saveConfig();
    return room;
  }

  /** 删除群聊：连同消息、公告、任务、文档元数据一起清掉；文件由调用方移到回收目录。 */
  removeRoom(id) {
    if (this.rooms().length <= 1) return { error: '至少保留一个群聊' };
    const index = this.config.rooms.findIndex((r) => r.id === id);
    if (index === -1) return { error: '群聊不存在' };
    const [room] = this.config.rooms.splice(index, 1);
    const docs = this.config.docs.filter((d) => d.roomId === id);
    this.config.docs = this.config.docs.filter((d) => d.roomId !== id);
    this.config.bulletin = this.config.bulletin.filter((b) => b.roomId !== id);
    this.config.tasks = this.config.tasks.filter((t) => t.roomId !== id);
    this.history.messages = this.history.messages.filter((m) => m.roomId !== id);
    if (this.config.settings.activeRoomId === id) {
      this.config.settings.activeRoomId = this.config.rooms[0].id;
    }
    this.saveConfig();
    this.saveHistoryLater();
    return { room, docs };
  }

  member(id) {
    return this.config.members.find((m) => m.id === id) || null;
  }

  /* ---------------- 成员会话（按群隔离） ---------------- */

  roomSession(roomId, memberId) {
    const member = this.member(memberId);
    const session = member?.sessions?.[roomId];
    return { sessionId: session?.sessionId || '', turns: session?.turns || 0 };
  }

  setRoomSession(roomId, memberId, { sessionId, turns }) {
    const member = this.member(memberId);
    if (!member) return null;
    if (!member.sessions || typeof member.sessions !== 'object') member.sessions = {};
    const current = member.sessions[roomId] || { sessionId: '', turns: 0 };
    if (sessionId !== undefined) current.sessionId = sessionId;
    if (turns !== undefined) current.turns = turns;
    member.sessions[roomId] = current;
    // 兼容旧字段：界面仍可用 member.sessionId 显示最近一次会话
    member.sessionId = current.sessionId || null;
    member.turns = current.turns || 0;
    this.saveConfig();
    return current;
  }

  bumpRoomTurn(roomId, memberId) {
    const current = this.roomSession(roomId, memberId);
    return this.setRoomSession(roomId, memberId, {
      sessionId: current.sessionId,
      turns: (current.turns || 0) + 1,
    });
  }

  resetRoomSession(roomId, memberId) {
    return this.setRoomSession(roomId, memberId, { sessionId: null, turns: 0 });
  }

  setMemberModel(id, model) {
    const member = this.config.members.find((m) => m.id === id);
    if (!member || member.model === model) return;
    member.model = model;
    this.saveConfig();
  }

  /** 成员固定使用的模型（空 = 跟随 CLI 默认配置）；不重置已有会话。 */
  setMemberSelectedModel(id, selectedModel) {
    const member = this.config.members.find((m) => m.id === id);
    if (!member || member.selectedModel === selectedModel) return member;
    member.selectedModel = selectedModel;
    this.saveConfig();
    return member;
  }

  addMember(input) {
    const now = Date.now();
    const member = {
      id: crypto.randomUUID(),
      name: input.name,
      kind: input.kind || 'custom',
      command: input.command,
      cwd: input.cwd || ROOT,
      permission: input.permission || '',
      extraArgs: input.extraArgs || '',
      avatar: input.avatar || (input.name || 'A').trim().slice(0, 1).toUpperCase(),
      color: input.color || '#2563eb',
      modelLabel: input.modelLabel || '',
      selectedModel: input.selectedModel || '',
      modelArg: input.modelArg || '',
      persona: input.persona || '',
      sessions: {},
      sessionId: null,
      turns: 0,
      createdAt: now,
    };
    this.config.members.push(member);
    this.saveConfig();
    return member;
  }

  updateMember(id, patch) {
    const member = this.member(id);
    if (!member) return null;
    const previous = { command: member.command, cwd: member.cwd };
    const allowed = ['name', 'kind', 'command', 'cwd', 'permission', 'extraArgs', 'avatar', 'color', 'modelLabel', 'selectedModel', 'modelArg', 'persona'];
    for (const key of allowed) {
      if (patch[key] !== undefined) member[key] = patch[key];
    }
    if (member.command !== previous.command || member.cwd !== previous.cwd) {
      // 工作目录/命令变了，旧会话上下文不再可靠
      member.sessions = {};
      member.sessionId = null;
      member.turns = 0;
    }
    this.saveConfig();
    return member;
  }

  removeMember(id) {
    const idx = this.config.members.findIndex((m) => m.id === id);
    if (idx === -1) return false;
    this.config.members.splice(idx, 1);
    this.config.bulletin = this.config.bulletin.filter((item) => item.memberId !== id);
    for (const room of this.config.rooms || []) {
      room.memberIds = room.memberIds.filter((mid) => mid !== id);
    }
    this._pruneOrphanTasks();
    this.saveConfig();
    return true;
  }

  /** 群公告：每成员保留最近 MAX_BULLETIN_PER_MEMBER 条，结构化字段可选。roomId 省略时返回全部。 */
  bulletin(roomId) {
    if (!roomId) return this.config.bulletin;
    return this.config.bulletin.filter((item) => item.roomId === roomId);
  }

  /**
   * 追加一条公告。entry 可以包含 { text, task, done, next, state, taskId }。
   * ctx: { roomId, userMessageId, userTitle } —— 公告归属当前群聊；没有显式 task 标识时，
   *      默认归到「产生它的这条用户请求」对应的任务，避免并行多任务互相混淆。
   * 向后兼容：旧调用 store.setBulletin(id, name, '纯文本') 仍然工作。
   */
  addBulletin(memberId, memberName, entry, ctx = {}) {
    const now = Date.now();
    const roomId = ctx.roomId || this.activeRoomId();
    let displayText = entry.text || '';
    if (!displayText && (entry.done || entry.next || entry.task)) {
      const parts = [];
      if (entry.task) parts.push(`[${entry.task}]`);
      if (entry.done) parts.push(entry.done);
      if (entry.next) parts.push(`待: ${entry.next}`);
      displayText = parts.join(' · ');
    }
    const taskId = this._resolveTaskId(entry, { ...ctx, roomId });
    const record = {
      id: crypto.randomUUID(),
      roomId,
      memberId,
      memberName,
      text: displayText,
      task: entry.task || '',
      done: entry.done || '',
      next: entry.next || '',
      state: entry.state || '',
      pinned: Boolean(entry.pinned),
      taskId,
      createdAt: now,
      updatedAt: now,
    };
    this.config.bulletin.push(record);
    // 按成员裁剪，超出上限时删除最早的
    const memberEntries = this.config.bulletin.filter((b) => b.memberId === memberId);
    if (memberEntries.length > MAX_BULLETIN_PER_MEMBER) {
      const excess = new Set(memberEntries.slice(0, memberEntries.length - MAX_BULLETIN_PER_MEMBER).map((e) => e.id));
      this.config.bulletin = this.config.bulletin.filter((b) => !excess.has(b.id));
    }
    this._touchTask(taskId, entry.state, now);
    this._pruneOrphanTasks();
    this.saveConfig();
    return this.bulletin(roomId);
  }

  /* ---------------- 任务层（轻量） ---------------- */

  tasks(roomId) {
    if (!roomId) return this.config.tasks || [];
    return (this.config.tasks || []).filter((t) => t.roomId === roomId);
  }

  task(id) {
    return (this.config.tasks || []).find((t) => t.id === id) || null;
  }

  /**
   * 解析一条公告应归属的 taskId。优先级：
   *   1. 显式 taskId（未来 handoff / 指定归属）
   *   2. 命名任务 task=xxx —— 同名合并，可跨请求、跨成员
   *   3. 产生它的用户请求 msg:<id> —— 默认归属，标题取请求正文
   *   4. 都没有 → 返回 ''（未归类）
   */
  _resolveTaskId(entry, ctx = {}) {
    const roomId = ctx.roomId || this.activeRoomId();
    if (entry.taskId && this.task(entry.taskId)) return entry.taskId;

    const label = String(entry.task || '').trim();
    if (label) {
      const key = `label:${normalizeTaskKey(label)}`;
      const existing = (this.config.tasks || []).find((t) => t.key === key && t.roomId === roomId);
      if (existing) return existing.id;
      return this._addTask({ title: label, key, source: 'label', roomId }).id;
    }

    if (ctx.userMessageId) {
      const key = `msg:${ctx.userMessageId}`;
      const existing = (this.config.tasks || []).find((t) => t.key === key && t.roomId === roomId);
      if (existing) return existing.id;
      return this._addTask({ title: ctx.userTitle || '未命名任务', key, source: 'message', roomId }).id;
    }

    return '';
  }

  _addTask({ title, key, source, roomId }) {
    const now = Date.now();
    const task = {
      id: crypto.randomUUID(),
      roomId: roomId || this.activeRoomId(),
      title: clipTitle(title),
      key: key || '',
      status: 'open',
      source: source || 'label',
      createdAt: now,
      updatedAt: now,
    };
    (this.config.tasks || (this.config.tasks = [])).push(task);
    if (this.config.tasks.length > MAX_TASKS) this._capTasks();
    return task;
  }

  _touchTask(taskId, state, now) {
    if (!taskId) return;
    const task = this.task(taskId);
    if (!task) return;
    if (state) task.status = state;
    task.updatedAt = now || Date.now();
  }

  /** 删除没有任何公告引用的任务：消息桶 / 命名桶一旦清空就失去意义。 */
  _pruneOrphanTasks() {
    if (!Array.isArray(this.config.tasks) || !this.config.tasks.length) return;
    const referenced = new Set(this.config.bulletin.map((b) => b.taskId).filter(Boolean));
    this.config.tasks = this.config.tasks.filter((t) => referenced.has(t.id));
  }

  _capTasks() {
    this._pruneOrphanTasks();
    if (this.config.tasks.length <= MAX_TASKS) return;
    const sorted = [...this.config.tasks].sort((a, b) => a.updatedAt - b.updatedAt);
    const drop = new Set(sorted.slice(0, this.config.tasks.length - MAX_TASKS).map((t) => t.id));
    this.config.tasks = this.config.tasks.filter((t) => !drop.has(t.id));
    this.config.bulletin = this.config.bulletin.map((b) => (drop.has(b.taskId) ? { ...b, taskId: '' } : b));
  }

  /** 删除某个任务及其全部公告。返回该群最新 bulletin。 */
  removeTask(id) {
    const task = this.task(id);
    if (!task) return null;
    this.config.tasks = (this.config.tasks || []).filter((t) => t.id !== id);
    this.config.bulletin = this.config.bulletin.filter((b) => b.taskId !== id);
    this.saveConfig();
    return this.bulletin(task.roomId);
  }

  /** 任务视角的进度汇总：每个任务带最新状态、参与成员、最近时间，供注入 / UI / MCP 使用。 */
  tasksWithProgress(roomId) {
    return this.tasks(roomId).map((t) => {
      const items = this.config.bulletin
        .filter((b) => b.taskId === t.id)
        .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
      const latest = items[items.length - 1] || null;
      const participants = [...new Set(items.map((b) => b.memberName).filter(Boolean))];
      return {
        ...t,
        count: items.length,
        status: latest && latest.state ? latest.state : t.status,
        participants,
        lastAt: latest ? (latest.updatedAt || latest.createdAt) : t.updatedAt,
      };
    });
  }

  /** 旧接口兼容：只传 text。 */
  setBulletin(memberId, memberName, text) {
    return this.addBulletin(memberId, memberName, { text });
  }

  /** 按 entry id 更新一条公告的文本/字段。 */
  updateBulletin(id, fields) {
    const entry = this.config.bulletin.find((b) => b.id === id);
    if (!entry) return null;
    let changed = false;
    for (const key of ['text', 'task', 'done', 'next', 'state', 'pinned']) {
      if (fields[key] !== undefined) { entry[key] = fields[key]; changed = true; }
    }
    if (changed && fields.text === undefined) {
      // done/next/task 变更时重新拼装展示文本
      const parts = [];
      if (entry.task) parts.push(`[${entry.task}]`);
      if (entry.done) parts.push(entry.done);
      if (entry.next) parts.push(`待: ${entry.next}`);
      entry.text = parts.join(' · ') || entry.text;
    }
    entry.updatedAt = Date.now();
    this.saveConfig();
    return entry;
  }

  /** 删除单个公告条目（按 entry id）。 */
  removeBulletinEntry(id) {
    const entry = this.config.bulletin.find((b) => b.id === id);
    const before = this.config.bulletin.length;
    this.config.bulletin = this.config.bulletin.filter((b) => b.id !== id);
    if (this.config.bulletin.length !== before) {
      this._pruneOrphanTasks();
      this.saveConfig();
    }
    return this.bulletin(entry?.roomId);
  }

  removeBulletin(memberId, roomId) {
    const before = this.config.bulletin.length;
    this.config.bulletin = this.config.bulletin.filter((item) => item.memberId !== memberId || (roomId && item.roomId !== roomId));
    if (this.config.bulletin.length !== before) {
      this._pruneOrphanTasks();
      this.saveConfig();
    }
    return this.bulletin(roomId);
  }

  clearBulletin(roomId) {
    const id = roomId || this.activeRoomId();
    this.config.bulletin = this.config.bulletin.filter((b) => b.roomId !== id);
    const kept = new Set(this.config.bulletin.map((b) => b.taskId).filter(Boolean));
    this.config.tasks = (this.config.tasks || []).filter((t) => t.roomId !== id || kept.has(t.id));
    this.saveConfig();
    return this.bulletin(id);
  }

  /* ---------------- 群文档 ---------------- */

  docs(roomId) {
    const list = this.config.docs || [];
    return roomId ? list.filter((d) => d.roomId === roomId) : list;
  }

  doc(id) {
    return (this.config.docs || []).find((d) => d.id === id) || null;
  }

  addDoc({ roomId, name, kind, mime, size, path: filePath, createdBy }) {
    const now = Date.now();
    const list = this.config.docs || (this.config.docs = []);
    if (list.filter((d) => d.roomId === roomId).length >= MAX_DOCS_PER_ROOM) {
      return { error: `每个群最多 ${MAX_DOCS_PER_ROOM} 个文档` };
    }
    const doc = {
      id: crypto.randomUUID(),
      roomId: roomId || this.activeRoomId(),
      name: clipTitle(name) || '未命名文档',
      kind: kind || 'markdown',
      mime: mime || '',
      size: Number(size) || 0,
      path: filePath,
      createdBy: createdBy || '',
      createdAt: now,
      updatedAt: now,
    };
    list.push(doc);
    this.saveConfig();
    return { doc };
  }

  updateDoc(id, patch) {
    const doc = this.doc(id);
    if (!doc) return null;
    for (const key of ['name', 'size', 'mime']) {
      if (patch[key] !== undefined) doc[key] = key === 'name' ? (clipTitle(patch.name) || doc.name) : patch[key];
    }
    doc.updatedAt = Date.now();
    this.saveConfig();
    return doc;
  }

  removeDoc(id) {
    const doc = this.doc(id);
    if (!doc) return null;
    this.config.docs = (this.config.docs || []).filter((d) => d.id !== id);
    this.saveConfig();
    return doc;
  }

  workspaces() {
    return this.config.workspaces;
  }

  workspace(id) {
    return this.config.workspaces.find((w) => w.id === id) || null;
  }

  addWorkspace(input) {
    const now = Date.now();
    const workspace = {
      id: crypto.randomUUID(),
      name: input.name,
      path: input.path,
      createdAt: now,
    };
    this.config.workspaces.push(workspace);
    this.saveConfig();
    return workspace;
  }

  updateWorkspace(id, patch) {
    const workspace = this.workspace(id);
    if (!workspace) return null;
    if (patch.name !== undefined) workspace.name = patch.name;
    if (patch.path !== undefined) workspace.path = patch.path;
    this.saveConfig();
    return workspace;
  }

  removeWorkspace(id) {
    const idx = this.config.workspaces.findIndex((w) => w.id === id);
    if (idx === -1) return false;
    this.config.workspaces.splice(idx, 1);
    if (this.config.settings.lastWorkspaceId === id) {
      delete this.config.settings.lastWorkspaceId;
    }
    this.saveConfig();
    return true;
  }

  setSetting(key, value) {
    this.config.settings[key] = value;
    this.saveConfig();
  }

  /** 旧接口：作用于当前群聊的会话。 */
  resetSession(id) {
    const member = this.member(id);
    if (!member) return null;
    this.resetRoomSession(this.activeRoomId(), id);
    return member;
  }

  messages(roomId) {
    if (!roomId) return this.history.messages;
    return this.history.messages.filter((m) => m.roomId === roomId);
  }

  message(id) {
    return this.history.messages.find((m) => m.id === id) || null;
  }

  addMessage(message) {
    this.history.messages.push(message);
    if (this.history.messages.length > MAX_MESSAGES) {
      this.history.messages.splice(0, this.history.messages.length - MAX_MESSAGES);
    }
    this.saveHistoryLater();
    return message;
  }

  appendText(id, chunk) {
    const msg = this.message(id);
    if (!msg) return null;
    if (msg.text.length < MAX_TEXT) msg.text += chunk;
    this.saveHistoryLater();
    return msg;
  }

  patchMessage(id, patch) {
    const msg = this.message(id);
    if (!msg) return null;
    Object.assign(msg, patch);
    this.saveHistoryLater();
    return msg;
  }

  clearMessages(roomId) {
    if (!roomId) {
      this.history.messages = [];
    } else {
      this.history.messages = this.history.messages.filter((m) => m.roomId !== roomId);
    }
    this.saveHistoryLater();
  }

  saveConfig() {
    writeJsonAtomic(CONFIG_FILE, this.config);
  }

  saveHistoryLater() {
    if (this._saveTimer) return;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      try {
        writeJsonAtomic(HISTORY_FILE, this.history);
      } catch (err) {
        console.error('[store] 保存聊天记录失败:', err.message);
      }
    }, 250);
  }

  saveNow() {
    if (this._saveTimer) {
      clearTimeout(this._saveTimer);
      this._saveTimer = null;
    }
    writeJsonAtomic(HISTORY_FILE, this.history);
  }
}

export { ROOT, DATA_DIR, DOCS_DIR, MAX_BULLETIN_PER_MEMBER, MAX_DOCS_PER_ROOM };
