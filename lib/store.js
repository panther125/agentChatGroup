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
    this.config = { members: [], workspaces: [], bulletin: [], settings: { userName: '我' } };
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
        bulletin: Array.isArray(config.bulletin) ? config.bulletin : [],
        settings: { userName: '我', ...(config.settings || {}) },
      };
    }
    const history = readJson(HISTORY_FILE, null);
    if (history && Array.isArray(history.messages)) {
      this.history.messages = history.messages.slice(-MAX_MESSAGES);
    }
    this.interruptStaleRuns();
    this.saveConfig();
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

  member(id) {
    return this.config.members.find((m) => m.id === id) || null;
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
    this.saveConfig();
    return true;
  }

  /** 群公告：每个成员一条最新总结，天然不会无限增长 */
  bulletin() {
    return this.config.bulletin;
  }

  setBulletin(memberId, memberName, text) {
    const now = Date.now();
    const existing = this.config.bulletin.find((item) => item.memberId === memberId);
    if (existing) {
      existing.text = text;
      existing.memberName = memberName;
      existing.updatedAt = now;
    } else {
      this.config.bulletin.push({
        id: crypto.randomUUID(),
        memberId,
        memberName,
        text,
        createdAt: now,
        updatedAt: now,
      });
    }
    this.saveConfig();
    return this.config.bulletin;
  }

  removeBulletin(memberId) {
    const before = this.config.bulletin.length;
    this.config.bulletin = this.config.bulletin.filter((item) => item.memberId !== memberId);
    if (this.config.bulletin.length !== before) this.saveConfig();
    return this.config.bulletin;
  }

  clearBulletin() {
    this.config.bulletin = [];
    this.saveConfig();
    return this.config.bulletin;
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

  resetSession(id) {
    const member = this.member(id);
    if (!member) return null;
    member.sessionId = null;
    member.turns = 0;
    this.saveConfig();
    return member;
  }

  setSession(id, sessionId) {
    const member = this.member(id);
    if (!member || !sessionId) return;
    if (member.sessionId !== sessionId) {
      member.sessionId = sessionId;
      this.saveConfig();
    }
  }

  bumpTurn(id) {
    const member = this.member(id);
    if (!member) return;
    member.turns = (member.turns || 0) + 1;
    this.saveConfig();
  }

  messages() {
    return this.history.messages;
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

  clearMessages() {
    this.history.messages = [];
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

export { ROOT, DATA_DIR };
