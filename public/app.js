import { renderMarkdown } from './markdown.js';

const $ = (sel, root = document) => root.querySelector(sel);

const KIND_LABEL = {
  claude: 'Claude Code',
  codex: 'Codex',
  gemini: 'Gemini CLI',
  qwen: 'Qwen Code',
  qoder: 'Qoder',
  codebuddy: 'CodeBuddy',
  opencode: 'opencode',
  deepseek: 'DeepSeek',
  custom: '自定义 CLI',
};

const MAX_UPLOAD = 50 * 1024 * 1024;
const PAINT_INTERVAL = 120;

const state = {
  members: [],
  messages: [],
  detected: [],
  presets: {},
  modelCatalog: {},
  modelOverrides: new Map(),
  workspaces: [],
  bulletin: [],
  workspaceId: '',
  attachments: [],
  running: new Set(),
  selectedId: null,
  mentions: new Set(),
  mention: { open: false, query: '', start: -1, index: 0, items: [] },
  sending: false,
  root: '',
  live: false,
  connectedOnce: false,
};

const refs = new Map();
const paintAt = new Map();
const paintTimer = new Map();
let emptyHtml = '';

/* ------------------------------------------------------------------ */
/* 基础工具                                                            */
/* ------------------------------------------------------------------ */

async function api(path, options = {}) {
  const init = { method: options.method || 'GET', headers: {} };
  if (options.body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(options.body);
  }
  const res = await fetch(path, init);
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (!res.ok) {
    throw new Error(data?.error || `请求失败（${res.status}）`);
  }
  return data;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function memberById(id) {
  return state.members.find((m) => m.id === id) || null;
}

function messageById(id) {
  return state.messages.find((m) => m.id === id) || null;
}

function isMemberRunning(member) {
  if (!member) return false;
  return Boolean(member.running) || state.running.has(member.id);
}

/* ---- 模型选择：候选目录（服务端按 CLI 类型下发） ---- */

function modelCatalogOf(kind) {
  return state.modelCatalog[kind] || state.modelCatalog.custom || { options: [], hint: '', listable: false };
}

function modelOptionsOf(kind) {
  const list = modelCatalogOf(kind).options;
  return Array.isArray(list) ? list : [];
}

function shortModel(value, limit = 26) {
  const text = String(value || '');
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

function fillModelDatalist(list, kind) {
  if (!list) return;
  list.dataset.modelKind = kind;
  list.innerHTML = modelOptionsOf(kind)
    .map((option) => `<option value="${escapeHtml(option.value)}">${escapeHtml(option.label || option.value)}</option>`)
    .join('');
}

function refreshModelOptions() {
  for (const list of document.querySelectorAll('datalist[data-model-kind]')) {
    fillModelDatalist(list, list.dataset.modelKind);
  }
}

async function fetchModelsFromCli(kind, command = '', memberId = '') {
  const result = await api('/api/models/detect', {
    method: 'POST',
    body: { kind, command, memberId },
  });
  if (result.catalog) state.modelCatalog[kind] = result.catalog;
  refreshModelOptions();
  renderChips();
  if (!result.ok) throw new Error(result.error || '未能拉取模型列表');
  return result;
}

function fmtTime(ts) {
  if (!ts) return '';
  return new Date(ts).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
}

function fmtDuration(ms) {
  if (!ms || ms < 0) return '0s';
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const min = Math.floor(seconds / 60);
  const rest = Math.round(seconds % 60);
  return `${min}m ${rest}s`;
}

function basename(p) {
  if (!p) return '';
  return p.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || p;
}

function fmtSize(bytes) {
  if (!Number.isFinite(bytes)) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function toast(text, type = '') {
  const root = $('#toastRoot');
  const node = el('div', `toast ${type}`, text);
  root.append(node);
  setTimeout(() => {
    node.style.opacity = '0';
    node.style.transition = 'opacity .25s ease';
    setTimeout(() => node.remove(), 260);
  }, 2600);
}

function showWarn(text) {
  const bar = $('#warnBar');
  bar.textContent = text;
  bar.hidden = false;
  clearTimeout(showWarn.timer);
  showWarn.timer = setTimeout(() => { bar.hidden = true; }, 3200);
}

/* ------------------------------------------------------------------ */
/* 启动                                                                */
/* ------------------------------------------------------------------ */

async function boot() {
  emptyHtml = $('#emptyState').outerHTML;
  bindEvents();

  try {
    const data = await api('/api/bootstrap');
    state.members = data.members;
    state.messages = data.messages;
    state.detected = data.detected;
    state.presets = data.presets;
    state.modelCatalog = data.modelCatalog || {};
    state.workspaces = data.workspaces || [];
    state.bulletin = data.bulletin || [];
    state.workspaceId = data.settings?.lastWorkspaceId || '';
    state.running = new Set(data.running || []);
    state.root = data.root;
    state.selectedId = state.members[0]?.id || null;
    commitMembers();
    renderWorkspaceSelect();
    renderAll();
    connectEvents();
  } catch (err) {
    setLive(false, '服务未连接');
    toast(`无法连接本地服务：${err.message}`, 'err');
  }

  setInterval(tick, 300);
}

function connectEvents() {
  const source = new EventSource('/api/events');
  let alive = false;

  // 反向代理（例如 Cloudflare 隧道）可能把 SSE 整个缓冲住：
  // 收不到首包就降级成轮询，保证远程也能看到执行过程。
  const fallback = setTimeout(() => {
    if (alive) return;
    try { source.close(); } catch { /* ignore */ }
    startPolling();
  }, 6000);

  source.addEventListener('hello', () => {
    alive = true;
    clearTimeout(fallback);
  });

  source.onopen = () => {
    setLive(true, '在线');
    if (state.connectedOnce) syncFromServer();
    state.connectedOnce = true;
  };
  source.onerror = () => {
    setLive(false, '连接中断');
  };

  source.addEventListener('message:new', (event) => {
    const { message } = JSON.parse(event.data);
    upsertMessage(message, true);
  });
  source.addEventListener('message:delta', (event) => {
    const { id, chunk } = JSON.parse(event.data);
    const msg = messageById(id);
    if (!msg) return;
    const stick = isNearBottom();
    msg.text = (msg.text || '') + chunk;
    schedulePaint(id);
    if (stick) scrollToBottom();
  });
  source.addEventListener('message:activity', (event) => {
    const { id, activity } = JSON.parse(event.data);
    const msg = messageById(id);
    if (!msg) return;
    if (!Array.isArray(msg.activities)) msg.activities = [];
    msg.activities.push(activity);
    paintActivities(msg);
  });
  source.addEventListener('message:update', (event) => {
    const { message } = JSON.parse(event.data);
    const stick = isNearBottom();
    const existing = messageById(message.id);
    if (existing) Object.assign(existing, message);
    else state.messages.push(message);
    if (existing) paintMessage(existing);
    else upsertMessage(message, true);
    if (stick) scrollToBottom();
  });
  source.addEventListener('member:update', (event) => {
    const data = JSON.parse(event.data);
    if (Array.isArray(data.members)) {
      state.members = data.members;
    } else if (data.member?.id) {
      // CLI 回读模型、快速切换模型时只推送单个成员，别把整个列表置空。
      const index = state.members.findIndex((m) => m.id === data.member.id);
      if (index >= 0) state.members[index] = data.member;
      else state.members.push(data.member);
    } else {
      return;
    }
    commitMembers();
    renderMembers();
    renderStacks();
    renderDetail();
    renderExamples();
  });
  source.addEventListener('model:catalog', (event) => {
    state.modelCatalog = JSON.parse(event.data).catalog || state.modelCatalog;
    refreshModelOptions();
    renderChips();
    renderDetail();
  });
  source.addEventListener('chat:cleared', () => {
    state.messages = [];
    renderTimeline();
  });
  source.addEventListener('bulletin:update', (event) => {
    state.bulletin = JSON.parse(event.data).bulletin || [];
    renderBulletin();
  });
}

function startPolling() {
  if (connectEvents.pollTimer) return;
  setLive(true, '轮询模式');
  showWarn('当前网络不支持实时推送，已切换为轮询（约 2 秒延迟）');

  const tick = async () => {
    try {
      const data = await api('/api/bootstrap');
      const stick = isNearBottom();
      state.members = data.members;
      state.running = new Set(data.running || []);
      state.modelCatalog = data.modelCatalog || state.modelCatalog;
      state.workspaces = data.workspaces || [];
      state.bulletin = data.bulletin || [];
      commitMembers();
      for (const message of data.messages) upsertMessage(message, true);
      if (data.messages.length < state.messages.length) renderTimeline();
      renderMembers();
      renderDetail();
      setLive(true, '轮询模式');
      if (stick) scrollToBottom();
    } catch {
      setLive(false, '连接中断');
    }
  };

  tick();
  connectEvents.pollTimer = setInterval(tick, 2000);
}

async function syncFromServer() {
  try {
    const data = await api('/api/bootstrap');
    state.members = data.members;
    state.messages = data.messages;
    state.detected = data.detected;
    state.presets = data.presets || state.presets;
    state.modelCatalog = data.modelCatalog || state.modelCatalog;
    state.workspaces = data.workspaces || [];
    state.bulletin = data.bulletin || [];
    state.running = new Set(data.running || []);
    commitMembers();
    renderWorkspaceSelect();
    renderAll();
  } catch {
    // 忽略，SSE 会自动重连
  }
}

function commitMembers() {
  state.running = new Set(state.members.filter((m) => m.running).map((m) => m.id));
  if (!memberById(state.selectedId)) {
    state.selectedId = state.members[0]?.id || null;
  }
  for (const id of [...state.mentions]) {
    if (!memberById(id)) state.mentions.delete(id);
  }
}

function setLive(ok, text) {
  state.live = ok;
  const node = $('#liveState');
  node.classList.toggle('down', !ok);
  node.classList.toggle('pending', false);
  node.querySelector('span').textContent = text;
}

/* ------------------------------------------------------------------ */
/* 渲染                                                                */
/* ------------------------------------------------------------------ */

function renderAll() {
  renderMembers();
  renderStacks();
  renderDetected();
  renderDetail();
  renderTimeline();
  renderBulletin();
  renderChips();
  renderExamples();
}

function renderBulletin() {
  const bar = document.getElementById('bulletinBar');
  const body = document.getElementById('bulletinBody');
  if (!bar || !body) return;

  const list = state.bulletin || [];
  if (!list.length) {
    bar.hidden = true;
    return;
  }

  bar.hidden = false;
  const count = document.getElementById('bulletinCount');
  if (count) count.textContent = `${list.length} 条`;

  body.textContent = '';
  for (const item of list) {
    const row = el('div', 'bulletin-row');
    row.append(el('span', 'b-name', item.memberName || '成员'));
    row.append(el('span', 'b-text', item.text || ''));

    const stamp = new Date(item.updatedAt || item.createdAt || Date.now());
    row.append(el('span', 'b-time', stamp.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })));

    const actions = el('div', 'b-actions');
    const editBtn = el('button', 'b-btn', '改');
    editBtn.type = 'button';
    editBtn.title = '编辑这条公告';
    editBtn.dataset.bAction = 'edit';
    editBtn.dataset.id = item.memberId || '';

    const delBtn = el('button', 'b-btn danger', '删');
    delBtn.type = 'button';
    delBtn.title = '删除这条公告';
    delBtn.dataset.bAction = 'del';
    delBtn.dataset.id = item.memberId || '';

    actions.append(editBtn, delBtn);
    row.append(actions);
    body.append(row);
  }

  const foot = el('div', 'bulletin-foot');
  const clearBtn = el('button', 'b-clear', '清空全部');
  clearBtn.type = 'button';
  clearBtn.dataset.bAction = 'clear';
  foot.append(clearBtn);
  body.append(foot);
}

function createAvatar(info, options = {}) {
  const node = el('div', 'avatar' + (options.className ? ` ${options.className}` : ''));
  node.style.setProperty('--mc', info.color || '#2563eb');
  node.textContent = info.avatar || (info.name || 'A').slice(0, 1).toUpperCase();
  if (options.status) {
    const dot = el('span', `status-dot ${options.status}`);
    node.append(dot);
  }
  return node;
}

function renderStacks() {
  for (const target of [$('#avatarStack'), $('#headAvatars')]) {
    if (!target) continue;
    target.innerHTML = '';
    const list = state.members.slice(0, 5);
    for (const member of list) {
      target.append(createAvatar(member));
    }
    if (state.members.length > list.length) {
      target.append(el('span', 'stack-more', `+${state.members.length - list.length}`));
    }
  }
  $('#memberCount').textContent = `${state.members.length} 位成员`;
  $('#msgCount').textContent = `${state.messages.filter((m) => m.role !== 'system').length} 条消息`;
  $('#headCount').textContent = state.members.length ? `${state.members.length} 位` : '暂无成员';
}

function renderMembers() {
  const list = $('#memberList');
  list.innerHTML = '';
  if (!state.members.length) {
    const empty = el('div', 'mp-empty', '还没有成员，点右上角「添加」');
    list.append(empty);
    return;
  }
  for (const member of state.members) {
    const row = el('div', 'member-row' + (member.id === state.selectedId ? ' active' : ''));
    row.dataset.id = member.id;
    const running = isMemberRunning(member);
    row.append(createAvatar(member, { status: running ? 'running' : 'idle' }));

    const meta = el('div', 'meta');
    meta.append(el('div', 'm-name', member.name));
    const sub = [KIND_LABEL[member.kind] || member.kind, basename(member.cwd)];
    const modelText = member.modelLabel || member.selectedModel || member.model;
    if (modelText) sub.push(`模型 ${shortModel(modelText, 22)}`);
    if (running) sub.push('执行中');
    if (member.queued) sub.push(`排队 ${member.queued}`);
    meta.append(el('div', 'm-sub', sub.join(' · ')));
    row.append(meta);

    const actions = el('div', 'm-actions');
    actions.innerHTML = `
      <button data-action="edit" title="编辑成员">
        <svg viewBox="0 0 24 24" fill="none"><path d="M4 20h4l10-10-4-4L4 16v4zM14 6l4 4" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/></svg>
      </button>
      <button data-action="delete" title="移出群聊">
        <svg viewBox="0 0 24 24" fill="none"><path d="M5 7h14M9 7V5h6v2M8 7l1 13h6l1-13" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/></svg>
      </button>`;
    row.append(actions);

    row.addEventListener('click', (event) => {
      const action = event.target.closest('button')?.dataset.action;
      if (action === 'edit') {
        event.stopPropagation();
        if (running) return toast('成员正在执行，暂时不能编辑', 'err');
        openMemberModal(member);
        return;
      }
      if (action === 'delete') {
        event.stopPropagation();
        deleteMember(member);
        return;
      }
      selectMember(member.id);
    });

    list.append(row);
  }
}

function renderDetected() {
  const list = $('#detectedList');
  list.innerHTML = '';
  if (!state.detected.length) {
    list.append(el('div', 'mp-empty', '未检测到 CLI'));
    return;
  }
  for (const item of state.detected) {
    const row = el('div', 'detected-row' + (item.available ? '' : ' unavailable'));
    const av = el('div', 'av', item.avatar || item.label.slice(0, 1));
    av.style.background = item.color || '#64748b';
    row.append(av);

    const meta = el('div', 'meta');
    meta.append(el('div', 'd-name', item.label));
    meta.append(el('div', 'd-ver', item.available ? (item.version || '已安装') : '未安装'));
    row.append(meta);

    const added = state.members.some((m) => m.kind === item.kind);
    const btn = el('button', 'd-add', added ? '已在群' : '加入');
    btn.disabled = added || !item.available;
    btn.addEventListener('click', () => addDetected(item));
    row.append(btn);
    list.append(row);
  }
}

function renderDetail() {
  const body = $('#detailBody');
  if (!body) return;
  body.innerHTML = '';
  const member = memberById(state.selectedId);

  if (!member) {
    body.append(renderGroupOverview());
    return;
  }

  const profile = el('div', 'profile');
  profile.append(createAvatar(member, { className: 'lg', status: isMemberRunning(member) ? 'running' : 'idle' }));
  profile.append(el('div', 'p-name', member.name));
  profile.append(el('div', 'p-kind', `${KIND_LABEL[member.kind] || member.kind} · ${member.command ? basename(member.command) : ''}`));
  const modelText = member.modelLabel || member.selectedModel || member.model;
  if (modelText) {
    const origin = member.selectedModel ? '（已指定）' : member.modelLabel ? '（备注）' : '（CLI 回读）';
    profile.append(el('div', 'p-model', `当前模型：${shortModel(modelText, 40)}${origin}`));
  }
  if (member.persona) {
    profile.append(el('div', 'p-persona', member.persona));
  }
  const statusWrap = el('div', 'p-status');
  statusWrap.innerHTML = statusChip(isMemberRunning(member) ? 'running' : 'idle');
  profile.append(statusWrap);
  body.append(profile);
  body.append(renderModelPicker(member));

  const info = el('div', 'info-list');
  const rows = [
    ['工作目录', member.cwd, 'mono'],
    ['CLI 命令', member.command, 'mono'],
    ['权限模式', permissionLabel(member), ''],
    ['会话上下文', member.sessionId ? `已建立 · 第 ${member.turns || 1} 轮` : '新会话（首次执行时建立）', ''],
  ];
  for (const [label, value, cls] of rows) {
    const row = el('div', 'info-row');
    row.append(el('div', 'info-label', label));
    const val = el('div', `info-value ${cls}`.trim());
    if (value) val.textContent = value;
    else val.append(el('span', 'empty-val', '未设置'));
    row.append(val);
    info.append(row);
  }
  body.append(info);

  const actions = el('div', 'detail-actions');
  const editBtn = el('button', 'btn primary', '编辑成员资料');
  editBtn.addEventListener('click', () => {
    if (isMemberRunning(member)) return toast('成员正在执行，暂时不能编辑', 'err');
    openMemberModal(member);
  });
  actions.append(editBtn);

  const resetBtn = el('button', 'btn', '重置会话上下文');
  resetBtn.disabled = isMemberRunning(member);
  resetBtn.addEventListener('click', async () => {
    try {
      await api(`/api/members/${member.id}/reset-session`, { method: 'POST' });
      toast('已重置上下文，下次执行将开启新会话', 'ok');
    } catch (err) {
      toast(err.message, 'err');
    }
  });
  actions.append(resetBtn);

  const removeBtn = el('button', 'btn danger', '从群里移除');
  removeBtn.disabled = isMemberRunning(member);
  removeBtn.addEventListener('click', () => deleteMember(member));
  actions.append(removeBtn);
  body.append(actions);

  const title = el('div', 'detail-section-title', '工作方式');
  body.append(title);
  const rules = el('div', 'rules');
  const lines = [
    '被 @ 时，以子进程真实执行 CLI，并实时回显过程。',
    '每个成员单独保存会话 ID，多轮任务会延续上下文。',
    '聊天内容通过 stdin 传入，避免命令行注入与编码问题。',
  ];
  for (const line of lines) {
    const rule = el('div', 'rule');
    rule.append(el('span', 'r-dot'), el('span', '', line));
    rules.append(rule);
  }
  body.append(rules);
}

function renderGroupOverview() {
  const wrap = el('div');
  const profile = el('div', 'profile');
  const mark = el('div', 'empty-mark');
  mark.innerHTML = '<svg viewBox="0 0 24 24" fill="none"><path d="M12 3.2l1.9 5.1 5.2 1.8-5.2 1.9L12 17.2l-1.9-5.2L5 10.1l5.1-1.8L12 3.2z" fill="currentColor"/></svg>';
  profile.append(mark);
  profile.append(el('div', 'p-name', 'Agent 群聊'));
  profile.append(el('div', 'p-kind', '选一个成员查看详情'));
  wrap.append(profile);

  const stats = el('div', 'group-stats');
  const items = [
    [state.members.length, '成员'],
    [state.messages.filter((m) => m.role !== 'system').length, '消息'],
    [state.members.filter(isMemberRunning).length, '执行中'],
  ];
  for (const [value, label] of items) {
    const stat = el('div', 'stat');
    stat.append(el('b', '', String(value)), el('span', '', label));
    stats.append(stat);
  }
  wrap.append(stats);

  const add = el('button', 'btn primary', '添加成员');
  add.style.marginTop = '14px';
  add.addEventListener('click', () => openMemberModal(null));
  wrap.append(add);
  return wrap;
}

function statusChip(status) {
  if (status === 'running') {
    return '<span class="bubble-status running"><span class="dots"><i></i><i></i><i></i></span>执行中</span>';
  }
  if (status === 'done') {
    return '<span class="bubble-status done"><svg width="9" height="9" viewBox="0 0 24 24" fill="none"><path d="M5 12l4 4L19 6" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/></svg>已完成</span>';
  }
  if (status === 'error') {
    return '<span class="bubble-status error">执行失败</span>';
  }
  if (status === 'queued') {
    return '<span class="bubble-status queued">排队中</span>';
  }
  if (status === 'cancelled') {
    return '<span class="bubble-status cancelled">已取消</span>';
  }
  if (status === 'idle') {
    return '<span class="bubble-status done">空闲</span>';
  }
  return '<span class="bubble-status stopped">已停止</span>';
}

/** 详情面板里的模型快捷选择：可下拉，也可自由输入任意模型 ID。 */
function renderModelPicker(member) {
  const wrap = el('div', 'model-picker');
  const catalog = modelCatalogOf(member.kind);

  const title = el('div', 'mp-title', '执行模型');
  title.append(el('span', 'mp-badge', member.selectedModel ? '已指定' : 'CLI 默认'));
  wrap.append(title);

  const row = el('div', 'mp-row');
  const input = el('input');
  input.id = 'detailModelInput';
  input.setAttribute('list', 'detailModelList');
  input.setAttribute('placeholder', '输入或选择模型 ID');
  input.spellcheck = false;
  input.value = member.selectedModel || '';
  const list = document.createElement('datalist');
  list.id = 'detailModelList';
  fillModelDatalist(list, member.kind);

  const apply = el('button', 'btn', '应用');
  apply.addEventListener('click', async () => {
    const model = input.value.trim();
    apply.disabled = true;
    try {
      const result = await api(`/api/members/${encodeURIComponent(member.id)}/model`, {
        method: 'PATCH',
        body: { model },
      });
      Object.assign(member, result.member);
      toast(model ? `已为 ${member.name} 指定模型 ${model}` : `已恢复 ${member.name} 的 CLI 默认模型`, 'ok');
      renderMembers();
      renderDetail();
    } catch (err) {
      toast(err.message, 'err');
    } finally {
      apply.disabled = false;
    }
  });
  row.append(input, list, apply);
  wrap.append(row);

  const foot = el('div', 'mp-foot');
  foot.append(el('span', '', catalog.hint || '留空则使用 CLI 自身配置的模型'));
  if (catalog.listable) {
    const fetchBtn = el('button', 'link-btn', '从 CLI 获取可用模型');
    fetchBtn.addEventListener('click', async () => {
      fetchBtn.disabled = true;
      fetchBtn.textContent = '拉取中…';
      try {
        const result = await fetchModelsFromCli(member.kind, member.command, member.id);
        toast(`已获取 ${result.models.length} 个可用模型`, 'ok');
        renderDetail();
      } catch (err) {
        toast(err.message, 'err');
        fetchBtn.disabled = false;
        fetchBtn.textContent = '从 CLI 获取可用模型';
        return;
      }
      fetchBtn.disabled = false;
      fetchBtn.textContent = '从 CLI 获取可用模型';
    });
    foot.append(fetchBtn);
  }
  wrap.append(foot);
  return wrap;
}

function permissionLabel(member) {
  const preset = state.presets[member.kind];
  const found = preset?.permissions?.find((p) => p.value === member.permission);
  return found ? `${found.label}（${member.permission}）` : member.permission || '由 CLI 默认配置决定';
}

/* ------------------------------------------------------------------ */
/* 时间线                                                              */
/* ------------------------------------------------------------------ */

function renderTimeline() {
  const timeline = $('#timeline');
  timeline.innerHTML = '';
  refs.clear();
  for (const timer of paintTimer.values()) clearTimeout(timer);
  paintTimer.clear();
  paintAt.clear();

  if (!state.messages.length) {
    timeline.innerHTML = emptyHtml;
    renderExamples();
    return;
  }

  for (const msg of state.messages) {
    timeline.append(buildMessage(msg));
  }
  scrollToBottom(true);
}

function buildMessage(msg) {
  if (msg.role === 'system') {
    const row = el('div', 'msg system');
    const pill = el('div', `system-pill${msg.level === 'warn' ? ' warn' : ''}`, msg.text);
    row.append(pill);
    return row;
  }

  const isUser = msg.role === 'user';
  const row = el('div', `msg ${isUser ? 'user' : 'agent'}`);

  const avatarInfo = isUser
    ? { avatar: '我', color: '#64748b', name: '我' }
    : { avatar: msg.avatar || msg.memberName, color: msg.color || '#2563eb', name: msg.memberName };
  const avatar = createAvatar(avatarInfo, { className: isUser ? 'me' : '' });
  row.append(avatar);

  const main = el('div', 'msg-main');
  const head = el('div', 'msg-head');
  head.append(el('span', 'm-name', isUser ? '你' : (msg.memberName || 'Agent')));
  head.append(el('span', `tag${isUser ? '' : ' agent-tag'}`, isUser ? 'HUMAN' : 'AGENT'));
  const kindLabel = KIND_LABEL[msg.memberKind] || 'CLI';
  if (!isUser && kindLabel.toLowerCase() !== String(msg.memberName || '').toLowerCase()) {
    head.append(el('span', 'tag', kindLabel));
  }
  const owner = isUser ? null : state.members.find((item) => item.id === msg.memberId);
  const modelText = owner?.modelLabel || msg.model;
  if (!isUser && modelText) {
    head.append(el('span', 'tag model-tag', modelText));
  }
  head.append(el('time', '', fmtTime(msg.createdAt)));

  let statusEl = null;
  if (!isUser) {
    statusEl = el('span');
    statusEl.innerHTML = statusChip(msg.status);
    statusEl.style.marginLeft = 'auto';
    head.append(statusEl);
  }
  main.append(head);

  const bubble = el('div', 'bubble');
  if (isUser) bubble.classList.add('user-bubble');
  const textEl = el('div', 'bubble-text');

  const actsEl = el('div', 'activities');
  const errorEl = el('div', 'bubble-error');
  const footEl = el('div', 'bubble-foot');

  bubble.append(textEl, actsEl, errorEl);
  if (!isUser) bubble.append(footEl);
  main.append(bubble);

  if (isUser && Array.isArray(msg.mentions) && msg.mentions.length) {
    const refsWrap = el('div', 'mention-refs');
    for (const mention of msg.mentions) {
      refsWrap.append(el('span', 'mention-ref', `@${mention.name}`));
    }
    bubble.append(refsWrap);
  }

  if (isUser && msg.workspace) {
    const ws = el('div', 'msg-workspace');
    ws.title = msg.workspace.path;
    ws.innerHTML = '<svg viewBox="0 0 24 24" fill="none" width="12" height="12"><path d="M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2V7z" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/></svg>';
    ws.append(el('span', '', `工作区 · ${msg.workspace.name}`));
    bubble.append(ws);
  }

  if (isUser && Array.isArray(msg.attachments) && msg.attachments.length) {
    const wrap = el('div', 'msg-attachments');
    for (const file of msg.attachments) {
      const link = document.createElement('a');
      link.className = 'msg-file';
      link.href = file.url || '#';
      link.target = '_blank';
      link.rel = 'noreferrer';
      link.title = file.path || file.name;
      link.innerHTML = '<svg viewBox="0 0 24 24" fill="none" width="13" height="13"><path d="M14 3v5h5M6 3h8l5 5v13H6V3z" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/></svg>';
      link.append(el('span', 'mf-name', file.name));
      if (file.size) link.append(el('span', 'mf-size', fmtSize(file.size)));
      wrap.append(link);
    }
    bubble.append(wrap);
  }

  row.append(main);

  const entry = { row, bubble, textEl, actsEl, errorEl, footEl, statusEl };
  refs.set(msg.id, entry);

  paintText(msg);
  paintActivities(msg);
  paintError(msg);
  if (!isUser) paintFoot(msg);
  return row;
}

function paintText(msg) {
  const entry = refs.get(msg.id);
  if (!entry) return;
  const hasText = Boolean((msg.text || '').trim());
  entry.bubble.classList.toggle('streaming', msg.status === 'running');

  if (!hasText) {
    entry.textEl.innerHTML = '';
    entry.textEl.classList.remove('md');
    if (msg.role === 'agent' && msg.status === 'running') {
      const hint = el('span', 'pending-hint');
      hint.innerHTML = '<span class="dots"><i></i><i></i><i></i></span>正在执行…';
      entry.textEl.append(hint);
    }
    if (msg.role === 'agent' && msg.status === 'queued') {
      const hint = el('span', 'pending-hint');
      hint.append(document.createTextNode(`排队中 · 队列第 ${msg.queuePosition || 1} 位，前面的任务结束后自动开始`));
      entry.textEl.append(hint);
    }
    if (msg.role === 'agent' && msg.status === 'cancelled') {
      entry.textEl.append(el('span', 'pending-hint', msg.error || '排队已取消，本条任务没有执行'));
    }
    return;
  }
  renderMarkdown(entry.textEl, msg.text, { streaming: msg.status === 'running' });
}

function paintNow(id) {
  paintAt.set(id, performance.now());
  const msg = messageById(id);
  if (msg) paintText(msg);
}

function cancelPaint(id) {
  const timer = paintTimer.get(id);
  if (timer === undefined) return;
  clearTimeout(timer);
  paintTimer.delete(id);
}

function schedulePaint(id) {
  const msg = messageById(id);
  if (!msg) return;
  if (msg.status !== 'running') {
    cancelPaint(id);
    paintNow(id);
    return;
  }
  const wait = PAINT_INTERVAL - (performance.now() - (paintAt.get(id) || 0));
  if (wait <= 0) {
    cancelPaint(id);
    paintNow(id);
    return;
  }
  if (paintTimer.has(id)) return;
  paintTimer.set(id, setTimeout(() => {
    paintTimer.delete(id);
    paintNow(id);
  }, wait));
}

function paintActivities(msg) {
  const entry = refs.get(msg.id);
  if (!entry) return;
  entry.actsEl.innerHTML = '';
  const list = Array.isArray(msg.activities) ? msg.activities.slice(-24) : [];
  if (!list.length) {
    entry.actsEl.style.display = 'none';
    return;
  }
  entry.actsEl.style.display = '';
  for (const act of list) {
    const row = el('div', `activity ${act.kind || 'info'}`);
    const icon = el('span', 'a-ico');
    icon.innerHTML = activityIcon(act.kind);
    const body = el('span', 'a-body');
    body.append(el('span', 'a-label', act.label || ''));
    if (act.detail) body.append(el('span', 'a-detail', act.detail));
    row.append(icon, body);
    entry.actsEl.append(row);
  }
  entry.actsEl.scrollTop = entry.actsEl.scrollHeight;
}

function activityIcon(kind) {
  if (kind === 'command') {
    return '<svg viewBox="0 0 24 24" fill="none"><rect x="3" y="4" width="18" height="16" rx="3" stroke="currentColor" stroke-width="1.8"/><path d="M7 9l3 3-3 3M12.5 15H17" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  }
  if (kind === 'think') {
    return '<svg viewBox="0 0 24 24" fill="none"><path d="M9 18h6M10 21h4M12 3a6 6 0 00-3.5 10.9c.3.2.5.6.5 1V16h6v-1.1c0-.4.2-.8.5-1A6 6 0 0012 3z" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  }
  if (kind === 'file') {
    return '<svg viewBox="0 0 24 24" fill="none"><path d="M6 3h8l4 4v14H6V3z" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/><path d="M14 3v4h4" stroke="currentColor" stroke-width="1.7"/></svg>';
  }
  if (kind === 'tool') {
    return '<svg viewBox="0 0 24 24" fill="none"><path d="M14.5 6.5a4 4 0 00-5.3 5L4 16.7 7.3 20l5.2-5.2a4 4 0 005-5.3l-2.4 2.4-2.9-2.9 2.3-2.5z" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/></svg>';
  }
  return '<svg viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="3" fill="currentColor"/></svg>';
}

function paintError(msg) {
  const entry = refs.get(msg.id);
  if (!entry) return;
  const error = (msg.status === 'stopped' || msg.status === 'cancelled')
    ? ''
    : (msg.error && msg.error !== msg.text ? msg.error : '');
  if (!error) {
    entry.errorEl.hidden = true;
    entry.errorEl.textContent = '';
    entry.bubble.classList.remove('has-error');
    return;
  }
  entry.errorEl.hidden = false;
  entry.errorEl.textContent = error;
  entry.bubble.classList.add('has-error');
}

function paintFoot(msg) {
  const entry = refs.get(msg.id);
  if (!entry) return;
  entry.footEl.innerHTML = '';
  const status = msg.status;

  if (status === 'queued') {
    const span = el('span');
    span.append(document.createTextNode(`队列第 ${msg.queuePosition || 1} 位 · 已等待 `));
    const elapsed = el('b', 'elapsed');
    elapsed.dataset.start = String(msg.queuedAt || Date.now());
    elapsed.textContent = fmtDuration(Date.now() - (msg.queuedAt || Date.now()));
    span.append(elapsed);
    entry.footEl.append(span);

    const cancel = el('button', 'stop-btn cancel-queue-btn', '取消排队');
    cancel.addEventListener('click', async () => {
      cancel.disabled = true;
      cancel.textContent = '取消中…';
      try {
        await api(`/api/queue/${encodeURIComponent(msg.id)}/cancel`, { method: 'POST' });
      } catch (err) {
        toast(err.message, 'err');
        cancel.disabled = false;
        cancel.textContent = '取消排队';
      }
    });
    entry.footEl.append(cancel);
    return;
  }

  if (status === 'cancelled') {
    entry.footEl.append(el('span', '', '已取消排队 · 任务未执行'));
    return;
  }

  if (status === 'running') {
    const span = el('span');
    span.append(document.createTextNode('已运行 '));
    const elapsed = el('b', 'elapsed');
    elapsed.dataset.start = String(msg.startedAt || Date.now());
    elapsed.textContent = fmtDuration(Date.now() - (msg.startedAt || Date.now()));
    span.append(elapsed);
    entry.footEl.append(span);

    const stop = el('button', 'stop-btn', '停止');
    stop.addEventListener('click', async () => {
      stop.disabled = true;
      stop.textContent = '停止中…';
      try {
        await api(`/api/runs/${msg.id}/stop`, { method: 'POST' });
      } catch (err) {
        toast(err.message, 'err');
        stop.disabled = false;
        stop.textContent = '停止';
      }
    });
    entry.footEl.append(stop);
    return;
  }

  if (status === 'done') {
    entry.footEl.append(el('span', '', `用时 ${fmtDuration(msg.duration)}`));
    entry.footEl.append(el('span', 'sep', '/'));
    entry.footEl.append(el('span', '', `上下文 第 ${msg.turn || 1} 轮`));
    if (msg.model) {
      entry.footEl.append(el('span', 'sep', '/'));
      entry.footEl.append(el('span', '', msg.model));
    }
    return;
  }

  if (status === 'error') {
    entry.footEl.append(el('span', '', `用时 ${fmtDuration(msg.duration)}`));
    entry.footEl.append(el('span', 'sep', '/'));
    entry.footEl.append(el('span', '', '可编辑成员或重置上下文后重试'));
    return;
  }

  entry.footEl.append(el('span', '', `已停止 · 用时 ${fmtDuration(msg.duration)}`));
}

function paintMessage(msg) {
  const entry = refs.get(msg.id);
  if (!entry) return;
  if (msg.role === 'system') return;
  if (entry.statusEl) entry.statusEl.innerHTML = statusChip(msg.status);
  paintText(msg);
  paintActivities(msg);
  paintError(msg);
  if (msg.role === 'agent') paintFoot(msg);
}

function upsertMessage(msg, append) {
  const existing = messageById(msg.id);
  if (existing) {
    Object.assign(existing, msg);
    paintMessage(existing);
    return;
  }
  const stick = isNearBottom();
  state.messages.push(msg);
  const timeline = $('#timeline');
  const empty = $('#emptyState');
  if (empty) timeline.innerHTML = '';
  timeline.append(buildMessage(msg));
  renderStacks();
  if (append && stick) scrollToBottom();
  if (!state.messages.filter((m) => m.role !== 'system').length) renderStacks();
}

function isNearBottom() {
  const timeline = $('#timeline');
  return timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight < 110;
}

function scrollToBottom(force = false) {
  const timeline = $('#timeline');
  if (force || isNearBottom()) {
    requestAnimationFrame(() => {
      timeline.scrollTop = timeline.scrollHeight;
    });
  }
}

function tick() {
  const now = Date.now();
  const running = [];
  let queued = 0;
  for (const msg of state.messages) {
    const node = refs.get(msg.id)?.footEl?.querySelector('.elapsed');
    if (msg.status === 'running') {
      running.push(msg);
      if (node) node.textContent = fmtDuration(now - (Number(node.dataset.start) || msg.startedAt || now));
    } else if (msg.status === 'queued') {
      queued += 1;
      if (node) node.textContent = fmtDuration(now - (Number(node.dataset.start) || msg.queuedAt || now));
    }
  }
  const hint = $('#typingHint');
  if (running.length || queued) {
    const names = [...new Set(running.map((m) => m.memberName).filter(Boolean))];
    const parts = [];
    if (running.length) {
      parts.push(names.length === 1 ? `${escapeHtml(names[0])} 正在执行…` : `${running.length} 个成员正在执行…`);
    }
    if (queued) parts.push(`${queued} 个任务排队中`);
    hint.innerHTML = `<span class="dots"><i></i><i></i><i></i></span>${parts.join(' · ')}`;
  } else {
    hint.textContent = '';
  }
  document.title = running.length
    ? '● 执行中 · Agent 群聊'
    : queued ? `● ${queued} 个任务排队中 · Agent 群聊` : 'Agent 群聊';
}

/* ------------------------------------------------------------------ */
/* 空状态示例                                                          */
/* ------------------------------------------------------------------ */

function renderExamples() {
  const wrap = $('#exampleChips');
  if (!wrap) return;
  wrap.innerHTML = '';
  const picked = state.members.slice(0, 3);
  if (!picked.length) {
    wrap.append(el('span', 'example-chip', '先在左侧添加一个 Agent 成员'));
    return;
  }
  const templates = [
    '用三点说明你能在这个目录里帮我做什么',
    '看一下当前目录，告诉我项目结构',
    '写一个最小可运行的示例，并解释关键代码',
  ];
  picked.forEach((member, index) => {
    const chip = el('button', 'example-chip');
    chip.innerHTML = `<b>@${escapeHtml(member.name)}</b> ${templates[index % templates.length]}`;
    chip.addEventListener('click', () => {
      const input = $('#input');
      input.value = `@${member.name} ${templates[index % templates.length]}`;
      state.mentions.add(member.id);
      renderChips();
      autoResize();
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
    });
    wrap.append(chip);
  });
}

/* ------------------------------------------------------------------ */
/* 成员选择 / 增删改                                                    */
/* ------------------------------------------------------------------ */

function selectMember(id) {
  state.selectedId = id;
  renderMembers();
  renderDetail();
  if (window.matchMedia('(max-width: 1220px)').matches) {
    $('#detailPanel').classList.add('open');
  }
  if (window.matchMedia('(max-width: 880px)').matches) {
    closeSidebar();
  }
}

async function addDetected(item) {
  try {
    const member = await api('/api/members', {
      method: 'POST',
      body: {
        name: item.label,
        kind: item.kind,
        command: item.command,
        cwd: state.root,
        permission: item.permission,
        avatar: item.avatar,
        color: item.color,
      },
    });
    toast(`${item.label} 已加入群聊`, 'ok');
    state.selectedId = member.member.id;
  } catch (err) {
    toast(err.message, 'err');
  }
}

async function deleteMember(member) {
  if (isMemberRunning(member)) return toast('成员正在执行任务，请先停止', 'err');
  if (!window.confirm(`确定把「${member.name}」移出群聊？历史消息会保留。`)) return;
  try {
    await api(`/api/members/${member.id}`, { method: 'DELETE' });
    if (state.selectedId === member.id) state.selectedId = null;
    toast('已移出群聊', 'ok');
  } catch (err) {
    toast(err.message, 'err');
  }
}

function openMemberModal(member = null) {
  const isEdit = Boolean(member);
  const kinds = Object.values(state.presets || {});
  const preferredKind = member?.kind || kinds[0]?.kind || 'custom';
  const initialKind = preferredKind === 'custom' || state.presets[preferredKind] ? preferredKind : 'custom';
  const initial = member || {
    name: '',
    kind: initialKind,
    command: '',
    cwd: state.root,
    permission: state.presets[initialKind]?.permission || '',
    extraArgs: '',
    modelLabel: '',
    selectedModel: '',
    modelArg: '',
    persona: '',
    avatar: state.presets[initialKind]?.avatar || '',
    color: state.presets[initialKind]?.color || '#2563eb',
  };

  const root = $('#modalRoot');
  root.innerHTML = `
    <div class="modal-scrim" id="modalScrim">
      <div class="modal" role="dialog" aria-modal="true">
        <div class="modal-head">
          <div>
            <h3>${isEdit ? '编辑成员' : '添加 Agent 成员'}</h3>
            <p>成员 = 本机已安装的 CLI。命令与工作目录会直接用于启动子进程。</p>
          </div>
          <button class="icon-btn" id="modalClose" title="关闭">×</button>
        </div>
        <div class="modal-body">
          <div class="field">
            <label>成员名称</label>
            <input id="f-name" value="${escapeHtml(initial.name)}" placeholder="例如 Claude Code">
          </div>
          <div class="field">
            <label>CLI 类型</label>
            <select id="f-kind">
              ${kinds.map((k) => `<option value="${k.kind}" ${k.kind === initialKind ? 'selected' : ''}>${escapeHtml(k.label)}</option>`).join('')}
              <option value="custom" ${initialKind === 'custom' ? 'selected' : ''}>自定义命令</option>
            </select>
          </div>
          <div class="field full">
            <label>可执行命令</label>
            <div class="row-inline">
              <input id="f-command" value="${escapeHtml(initial.command)}" placeholder="完整路径，例如 C:\\Users\\you\\.local\\bin\\claude.cmd">
              <button class="btn" id="testCommand" type="button">检测</button>
            </div>
            <div class="help" id="verLine">支持 .cmd / .exe；.ps1 请改用同目录 .cmd</div>
          </div>
          <div class="field full">
            <label>工作目录</label>
            <input id="f-cwd" value="${escapeHtml(initial.cwd)}" placeholder="Agent 执行任务时的工作目录">
            <div class="help">每个成员可指向不同项目目录，会话上下文相互独立</div>
          </div>
          <div class="field">
            <label>权限模式</label>
            <select id="f-permission"></select>
          </div>
          <div class="field">
            <label>头像字母</label>
            <input id="f-avatar" maxlength="2" value="${escapeHtml(initial.avatar)}" placeholder="C">
          </div>
          <div class="field">
            <label>标签颜色</label>
            <input id="f-color" type="color" value="${escapeHtml(initial.color || '#2563eb')}">
          </div>
          <div class="field full model-field">
            <label>执行模型（留空 = 跟随 CLI 默认配置）</label>
            <div class="row-inline">
              <input id="f-selected-model" list="memberModelList" value="${escapeHtml(initial.selectedModel || '')}" placeholder="输入或下拉选择模型 ID，例如 sonnet / opencode/beam-free">
              <button class="btn" id="fetchModels" type="button">从 CLI 获取</button>
            </div>
            <datalist id="memberModelList" data-model-kind="${escapeHtml(initialKind)}"></datalist>
            <div class="help" id="modelHelp"></div>
          </div>
          <div class="field">
            <label>模型参数模板（高级，可选）</label>
            <input id="f-model-arg" value="${escapeHtml(initial.modelArg || '')}" placeholder="留空即用 --model {model}">
            <div class="help">少数 CLI 参数不同时可填 -m {model} 或 --model={model}</div>
          </div>
          <div class="field">
            <label>模型备注（可选）</label>
            <input id="f-model" value="${escapeHtml(initial.modelLabel || '')}" placeholder="例如 deepseek-chat">
            <div class="help">仅影响界面显示，不会传给 CLI</div>
          </div>
          <div class="field">
            <label>角色设定（可选）</label>
            <textarea id="f-persona" rows="4" placeholder="例如：你是团队里的产品经理，负责需求拆解与验收标准，回答要简短直接。">${escapeHtml(initial.persona || '')}</textarea>
            <div class="help">每次被 @ 时会作为角色说明注入给这个 Agent</div>
          </div>
          <div class="field">
            <label>附加参数（可选）</label>
            <input id="f-extra" value="${escapeHtml(initial.extraArgs || '')}" placeholder="例如 --model sonnet">
          </div>
        </div>
        <div class="modal-error" id="modalError" hidden></div>
        <div class="modal-foot">
          ${isEdit ? '<button class="btn danger" id="modalDelete" type="button">移出群聊</button>' : ''}
          <span class="spacer"></span>
          <button class="btn" id="modalCancel" type="button">取消</button>
          <button class="btn primary" id="modalSave" type="button">${isEdit ? '保存修改' : '加入群聊'}</button>
        </div>
      </div>
    </div>`;

  const close = () => { root.innerHTML = ''; };
  $('#modalClose').addEventListener('click', close);
  $('#modalCancel').addEventListener('click', close);
  $('#modalScrim').addEventListener('click', (event) => {
    if (event.target.id === 'modalScrim') close();
  });

  const kindSelect = $('#f-kind');
  const permSelect = $('#f-permission');
  const modelList = $('#memberModelList');
  const modelHelp = $('#modelHelp');
  const fetchBtn = $('#fetchModels');

  const syncModelField = (kind) => {
    fillModelDatalist(modelList, kind);
    const catalog = modelCatalogOf(kind);
    const count = (catalog.options || []).length;
    modelHelp.textContent = `${catalog.hint || '留空则使用 CLI 自身配置的模型'}` +
      (count ? ` · ${count} 个候选` : '') + ' · 下一条任务生效，正在跑的任务不受影响';
    fetchBtn.disabled = !catalog.listable;
    fetchBtn.title = catalog.listable
      ? '执行本机 CLI 的模型列表命令，拉取可用模型'
      : '该 CLI 没有列出模型的命令，可直接手动输入模型 ID';
  };
  syncModelField(initialKind);

  const fillPermissions = (kind) => {
    const preset = state.presets[kind];
    permSelect.innerHTML = '';
    if (!preset) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = '由命令行参数决定';
      permSelect.append(opt);
      return;
    }
    for (const item of preset.permissions || []) {
      const opt = document.createElement('option');
      opt.value = item.value;
      opt.textContent = item.label;
      permSelect.append(opt);
    }
    permSelect.value = member?.permission || preset.permission || '';
  };
  fillPermissions(initialKind);

  kindSelect.addEventListener('change', () => {
    const kind = kindSelect.value;
    const preset = state.presets[kind];
    fillPermissions(kind);
    syncModelField(kind);
    if (preset) {
      const detected = state.detected.find((d) => d.kind === kind);
      if (!isEdit) $('#f-name').value = preset.label;
      if (detected?.command) $('#f-command').value = detected.command;
      if (!isEdit || !member?.avatar) $('#f-avatar').value = preset.avatar;
      $('#f-color').value = preset.color;
    }
    $('#verLine').textContent = '支持 .cmd / .exe；.ps1 请改用同目录 .cmd';
    $('#verLine').className = 'help';
  });

  fetchBtn.addEventListener('click', async () => {
    const kind = kindSelect.value;
    fetchBtn.disabled = true;
    fetchBtn.textContent = '拉取中…';
    try {
      const result = await fetchModelsFromCli(kind, $('#f-command').value.trim(), member?.id || '');
      toast(`已获取 ${result.models.length} 个可用模型，可在下拉里选择`, 'ok');
    } catch (err) {
      toast(err.message, 'err');
    } finally {
      fetchBtn.textContent = '从 CLI 获取';
      syncModelField(kind);
    }
  });

  $('#testCommand').addEventListener('click', async () => {
    const line = $('#verLine');
    line.className = 'help';
    line.textContent = '检测中…';
    try {
      const result = await api('/api/detect-command', {
        method: 'POST',
        body: { command: $('#f-command').value.trim() },
      });
      if (result.ok) {
        line.className = 'ver-line';
        line.textContent = `可用 · ${result.version || '已找到命令'} · ${result.command}`;
        $('#f-command').value = result.command;
      } else {
        line.className = 'ver-line err';
        line.textContent = result.error;
      }
    } catch (err) {
      line.className = 'ver-line err';
      line.textContent = err.message;
    }
  });

  $('#modalSave').addEventListener('click', async () => {
    const errorBox = $('#modalError');
    errorBox.hidden = true;
    const payload = {
      name: $('#f-name').value.trim(),
      kind: kindSelect.value,
      command: $('#f-command').value.trim(),
      cwd: $('#f-cwd').value.trim(),
      permission: permSelect.value,
      extraArgs: $('#f-extra').value.trim(),
      avatar: $('#f-avatar').value.trim().toUpperCase(),
      color: $('#f-color').value,
      modelLabel: $('#f-model').value.trim(),
      selectedModel: $('#f-selected-model').value.trim(),
      modelArg: $('#f-model-arg').value.trim(),
      persona: $('#f-persona').value.trim(),
    };
    try {
      const result = isEdit
        ? await api(`/api/members/${member.id}`, { method: 'PATCH', body: payload })
        : await api('/api/members', { method: 'POST', body: payload });
      toast(isEdit ? '成员已更新' : '成员已加入群聊', 'ok');
      state.selectedId = result.member.id;
      close();
    } catch (err) {
      errorBox.textContent = err.message;
      errorBox.hidden = false;
    }
  });

  $('#modalDelete')?.addEventListener('click', () => {
    close();
    deleteMember(member);
  });

  const onKey = (event) => {
    if (event.key === 'Escape') {
      close();
      document.removeEventListener('keydown', onKey);
    }
  };
  document.addEventListener('keydown', onKey);
  setTimeout(() => $('#f-name').focus(), 30);
}

/* ------------------------------------------------------------------ */
/* @ 提及                                                              */
/* ------------------------------------------------------------------ */

function renderChips() {
  const wrap = $('#mentionChips');
  wrap.innerHTML = '';
  for (const key of [...state.modelOverrides.keys()]) {
    if (!state.mentions.has(key)) state.modelOverrides.delete(key);
  }
  for (const id of state.mentions) {
    const member = memberById(id);
    if (!member) continue;
    const chip = el('span', 'mention-chip');
    chip.style.setProperty('--mc', member.color || '#2563eb');
    const dot = el('span', 'mc-dot');
    dot.style.background = member.color || '#2563eb';
    chip.append(dot, document.createTextNode(member.name));

    // 只针对这一条消息临时换模型；想长期固定请在成员资料里设置。
    const current = state.modelOverrides.get(id) || '';
    const options = modelOptionsOf(member.kind);
    const select = el('select', 'mc-model');
    select.title = '仅对本次消息临时指定模型（长期设置请到成员资料）';
    select.append(new Option(
      member.selectedModel ? `默认 · ${shortModel(member.selectedModel, 14)}` : '默认 · CLI 配置',
      '',
    ));
    if (current && !options.some((option) => option.value === current)) {
      select.append(new Option(current, current));
    }
    for (const option of options.slice(0, 80)) {
      select.append(new Option(shortModel(option.value, 30), option.value));
    }
    select.value = current;
    select.addEventListener('change', () => {
      const model = select.value.trim();
      if (model) state.modelOverrides.set(id, model);
      else state.modelOverrides.delete(id);
      toast(model
        ? `本次消息为 ${member.name} 临时指定 ${shortModel(model, 30)}`
        : `已恢复 ${member.name} 的默认模型`, 'ok');
    });
    chip.append(select);

    const remove = el('button', '', '×');
    remove.title = '取消提及';
    remove.addEventListener('click', () => {
      state.mentions.delete(id);
      renderChips();
    });
    chip.append(remove);
    wrap.append(chip);
  }
}

function mentionMatches(query) {
  const q = query.trim().toLowerCase();
  return state.members.filter((m) => {
    if (!q) return true;
    return m.name.toLowerCase().includes(q) || (KIND_LABEL[m.kind] || '').toLowerCase().includes(q);
  });
}

function openMentionPop(query) {
  const pop = $('#mentionPop');
  const items = mentionMatches(query);
  state.mention.open = true;
  state.mention.query = query;
  state.mention.items = items;
  if (state.mention.index >= items.length) state.mention.index = 0;

  pop.innerHTML = '';
  const head = el('div', 'mp-head', '选择要 @ 的成员');
  pop.append(head);
  if (!items.length) {
    pop.append(el('div', 'mp-empty', '没有匹配的成员'));
  }
  items.forEach((member, index) => {
    const row = el('div', 'mp-row' + (index === state.mention.index ? ' active' : ''));
    row.append(createAvatar(member));
    const meta = el('div', 'meta');
    meta.append(el('div', 'p-name', member.name));
    meta.append(el('div', 'p-sub', `${KIND_LABEL[member.kind] || member.kind} · ${basename(member.cwd)}`));
    row.append(meta);
    row.append(el('span', `p-state${isMemberRunning(member) ? ' busy' : ''}`, isMemberRunning(member) ? '执行中' : '空闲'));
    row.addEventListener('mousedown', (event) => {
      event.preventDefault();
      applyMention(member);
    });
    pop.append(row);
  });
  pop.hidden = false;
}

function closeMentionPop() {
  state.mention.open = false;
  state.mention.start = -1;
  state.mention.index = 0;
  const pop = $('#mentionPop');
  pop.hidden = true;
  pop.innerHTML = '';
}

function moveMention(delta) {
  if (!state.mention.open) return;
  const count = state.mention.items.length;
  if (!count) return;
  state.mention.index = (state.mention.index + delta + count) % count;
  [...$('#mentionPop').querySelectorAll('.mp-row')].forEach((row, index) => {
    row.classList.toggle('active', index === state.mention.index);
  });
  $('#mentionPop').querySelector('.mp-row.active')?.scrollIntoView({ block: 'nearest' });
}

function applyMention(member) {
  const input = $('#input');
  const value = input.value;
  const caret = input.selectionStart ?? value.length;
  const start = state.mention.start >= 0 ? state.mention.start : caret;
  const before = value.slice(0, start);
  const after = value.slice(caret);
  const inserted = `@${member.name} `;
  input.value = before + inserted + after;
  const pos = (before + inserted).length;
  input.setSelectionRange(pos, pos);
  state.mentions.add(member.id);
  renderChips();
  closeMentionPop();
  autoResize();
  input.focus();
}

function handleInputChange() {
  autoResize();
  const input = $('#input');
  const value = input.value;
  const caret = input.selectionStart ?? value.length;
  const upto = value.slice(0, caret);
  const at = upto.lastIndexOf('@');
  if (at >= 0 && !/[\s@]/.test(upto.slice(at + 1))) {
    state.mention.start = at;
    openMentionPop(upto.slice(at + 1));
  } else if (state.mention.open) {
    closeMentionPop();
  }
}

function collectMentionIds(text) {
  const ids = new Set(state.mentions);
  const sorted = [...state.members].sort((a, b) => b.name.length - a.name.length);
  for (const member of sorted) {
    const pattern = new RegExp(`@${escapeRegExp(member.name)}(?=\\s|$|[，。！？、,.!?:：])`);
    if (pattern.test(text)) ids.add(member.id);
  }
  return [...ids].filter((id) => memberById(id));
}

/* ------------------------------------------------------------------ */
/* 附件与工作区                                                        */
/* ------------------------------------------------------------------ */

function renderWorkspaceSelect() {
  const select = $('#wsSelect');
  if (!select) return;
  select.innerHTML = '';
  const def = document.createElement('option');
  def.value = '';
  def.textContent = '成员默认目录';
  select.append(def);
  for (const ws of state.workspaces) {
    const opt = document.createElement('option');
    opt.value = ws.id;
    opt.textContent = `${ws.name} · ${ws.path}`;
    opt.title = ws.path;
    select.append(opt);
  }
  const valid = state.workspaces.some((w) => w.id === state.workspaceId);
  select.value = valid ? state.workspaceId : '';
  state.workspaceId = select.value;
}

function renderAttachmentChips() {
  const wrap = $('#attachChips');
  if (!wrap) return;
  wrap.innerHTML = '';
  wrap.hidden = !state.attachments.length;
  for (const file of state.attachments) {
    const chip = el('span', `attach-chip${file.uploading ? ' uploading' : ''}`);
    chip.append(el('span', 'ac-name', file.name));
    chip.append(el('span', 'ac-size', file.uploading ? '上传中…' : fmtSize(file.size)));
    const remove = el('button', 'ac-remove', '×');
    remove.title = '移除附件';
    remove.type = 'button';
    remove.addEventListener('click', () => {
      state.attachments = state.attachments.filter((f) => f !== file);
      renderAttachmentChips();
    });
    chip.append(remove);
    wrap.append(chip);
  }
}

async function uploadFiles(fileList) {
  const files = [...(fileList || [])];
  if (!files.length) return;
  $('#attachBtn').disabled = true;
  for (const file of files) {
    if (file.size > MAX_UPLOAD) {
      toast(`${file.name} 超过 50 MB 限制`, 'err');
      continue;
    }
    const pending = { name: file.name, size: file.size, uploading: true };
    state.attachments.push(pending);
    renderAttachmentChips();
    try {
      const res = await fetch(`/api/uploads?name=${encodeURIComponent(file.name)}`, {
        method: 'POST',
        headers: { 'Content-Type': file.type || 'application/octet-stream' },
        body: file,
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error(data?.error || `上传失败（${res.status}）`);
      Object.assign(pending, data.file, { uploading: false });
      pending.mime = file.type || pending.mime || '';
    } catch (err) {
      state.attachments = state.attachments.filter((f) => f !== pending);
      toast(`${file.name}：${err.message}`, 'err');
    }
    renderAttachmentChips();
  }
  $('#attachBtn').disabled = false;
  $('#fileInput').value = '';
}

function openWorkspaceModal() {
  const root = $('#modalRoot');
  root.innerHTML = `
    <div class="modal-scrim" id="modalScrim">
      <div class="modal" role="dialog" aria-modal="true">
        <div class="modal-head">
          <div>
            <h3>工作区</h3>
            <p>选择工作区后，本条消息中所有被 @ 的 Agent 都会在该目录下执行任务。</p>
          </div>
          <button class="icon-btn" id="modalClose" title="关闭">×</button>
        </div>
        <div class="modal-body">
          <div class="ws-list" id="wsList"></div>
          <div class="field full">
            <label>工作区名称</label>
            <input id="wsName" placeholder="例如 agentChat">
          </div>
          <div class="field full">
            <label>目录绝对路径</label>
            <input id="wsPath" value="${escapeHtml(state.root)}" placeholder="例如 E:\\AI\\agentChat">
            <div class="help">目录必须已存在；Agent 会在该目录下读取与修改文件</div>
          </div>
        </div>
        <div class="modal-error" id="wsError" hidden></div>
        <div class="modal-foot">
          <span class="spacer"></span>
          <button class="btn" id="wsCancel" type="button">关闭</button>
          <button class="btn primary" id="wsAdd" type="button">添加工作区</button>
        </div>
      </div>
    </div>`;

  const close = () => { root.innerHTML = ''; };
  const list = $('#wsList');

  const paintList = () => {
    list.innerHTML = '';
    if (!state.workspaces.length) {
      list.append(el('div', 'ws-empty', '还没有工作区。添加一个目录后，发消息时可以选择它。'));
      return;
    }
    for (const ws of state.workspaces) {
      const row = el('div', 'ws-row');
      const meta = el('div', 'ws-meta');
      meta.append(el('div', 'ws-name', ws.name));
      meta.append(el('div', 'ws-path', ws.path));
      row.append(meta);
      const use = el('button', `btn${state.workspaceId === ws.id ? ' primary' : ''}`, state.workspaceId === ws.id ? '使用中' : '使用');
      use.addEventListener('click', () => {
        state.workspaceId = ws.id;
        renderWorkspaceSelect();
        close();
        toast(`已切换到工作区「${ws.name}」`, 'ok');
      });
      const del = el('button', 'btn danger', '删除');
      del.addEventListener('click', async () => {
        if (!window.confirm(`删除工作区「${ws.name}」？（不会删除目录内容）`)) return;
        try {
          await api(`/api/workspaces/${ws.id}`, { method: 'DELETE' });
          state.workspaces = state.workspaces.filter((w) => w.id !== ws.id);
          if (state.workspaceId === ws.id) state.workspaceId = '';
          renderWorkspaceSelect();
          paintList();
          toast('工作区已删除', 'ok');
        } catch (err) {
          toast(err.message, 'err');
        }
      });
      row.append(use, del);
      list.append(row);
    }
  };

  paintList();

  $('#modalClose').addEventListener('click', close);
  $('#wsCancel').addEventListener('click', close);
  $('#modalScrim').addEventListener('click', (event) => {
    if (event.target.id === 'modalScrim') close();
  });
  $('#wsAdd').addEventListener('click', async () => {
    const errorBox = $('#wsError');
    errorBox.hidden = true;
    try {
      const result = await api('/api/workspaces', {
        method: 'POST',
        body: { name: $('#wsName').value.trim(), path: $('#wsPath').value.trim() },
      });
      state.workspaces.push(result.workspace);
      state.workspaceId = result.workspace.id;
      renderWorkspaceSelect();
      $('#wsName').value = '';
      paintList();
      toast(`已添加工作区「${result.workspace.name}」`, 'ok');
    } catch (err) {
      errorBox.textContent = err.message;
      errorBox.hidden = false;
    }
  });

  const onKey = (event) => {
    if (event.key === 'Escape') {
      close();
      document.removeEventListener('keydown', onKey);
    }
  };
  document.addEventListener('keydown', onKey);
  setTimeout(() => $('#wsName').focus(), 30);
}

/* ------------------------------------------------------------------ */
/* 发送                                                                */
/* ------------------------------------------------------------------ */

function autoResize() {
  const input = $('#input');
  input.style.height = 'auto';
  input.style.height = `${Math.min(input.scrollHeight, 180)}px`;
}

async function sendMessage() {
  if (state.sending) return;
  const input = $('#input');
  const text = input.value.trim();
  if (!text) return;

  const mentions = collectMentionIds(text);
  if (!mentions.length) {
    showWarn('请用 @ 指定至少一个成员，例如 @Claude Code');
    input.focus();
    return;
  }

  if (state.attachments.some((file) => file.uploading)) {
    showWarn('附件还在上传中，请稍等');
    return;
  }

  state.sending = true;
  $('#sendBtn').disabled = true;
  try {
    const attachments = state.attachments.map((file) => ({
      id: file.id,
      name: file.name,
      mime: file.mime,
    }));
    await api('/api/send', {
      method: 'POST',
      body: {
        text,
        mentions,
        attachments,
        workspaceId: state.workspaceId || '',
        modelOverrides: Object.fromEntries(state.modelOverrides),
      },
    });
    input.value = '';
    state.mentions.clear();
    state.modelOverrides.clear();
    state.attachments = [];
    renderChips();
    renderAttachmentChips();
    autoResize();
    input.focus();
    scrollToBottom(true);
  } catch (err) {
    toast(err.message, 'err');
  } finally {
    state.sending = false;
    $('#sendBtn').disabled = false;
  }
}

/* ------------------------------------------------------------------ */
/* 事件绑定                                                            */
/* ------------------------------------------------------------------ */

function bindEvents() {
  const bulletinToggle = document.getElementById('bulletinToggle');
  if (bulletinToggle) {
    bulletinToggle.addEventListener('click', () => {
      document.getElementById('bulletinBar')?.classList.toggle('collapsed');
    });
  }

  document.getElementById('bulletinBody')?.addEventListener('click', async (event) => {
    const btn = event.target.closest('[data-b-action]');
    if (!btn) return;
    const action = btn.dataset.bAction;
    const memberId = btn.dataset.id || '';
    try {
      if (action === 'edit') {
        const current = (state.bulletin || []).find((item) => item.memberId === memberId);
        const next = window.prompt('修改公告内容（留空则删除这条）', current?.text || '');
        if (next === null) return;
        const data = await api(`/api/bulletin/${encodeURIComponent(memberId)}`, {
          method: 'PATCH',
          body: { text: next },
        });
        state.bulletin = data.bulletin || [];
      } else if (action === 'del') {
        const data = await api(`/api/bulletin/${encodeURIComponent(memberId)}`, { method: 'DELETE' });
        state.bulletin = data.bulletin || [];
      } else if (action === 'clear') {
        if (!window.confirm('清空全部群公告？')) return;
        const data = await api('/api/bulletin', { method: 'DELETE' });
        state.bulletin = data.bulletin || [];
      }
      renderBulletin();
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  $('#input').addEventListener('input', handleInputChange);
  $('#input').addEventListener('keydown', (event) => {
    if (event.isComposing) return;
    if (state.mention.open) {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        moveMention(1);
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        moveMention(-1);
        return;
      }
      if (event.key === 'Enter') {
        event.preventDefault();
        const member = state.mention.items[state.mention.index];
        if (member) applyMention(member);
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        closeMentionPop();
        return;
      }
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      sendMessage();
      return;
    }
    if (event.key === 'Backspace' && !$('#input').value && state.mentions.size) {
      const last = [...state.mentions].pop();
      state.mentions.delete(last);
      renderChips();
    }
  });

  $('#sendBtn').addEventListener('click', sendMessage);
  $('#atBtn').addEventListener('click', () => {
    const input = $('#input');
    const caret = input.selectionStart ?? input.value.length;
    const before = input.value.slice(0, caret);
    const after = input.value.slice(caret);
    const needsSpace = before && !/\s$/.test(before);
    const inserted = `${needsSpace ? ' ' : ''}@`;
    input.value = before + inserted + after;
    const pos = (before + inserted).length;
    input.setSelectionRange(pos, pos);
    state.mention.start = pos - 1;
    input.focus();
    openMentionPop('');
    autoResize();
  });

  $('#addMemberBtn').addEventListener('click', () => openMemberModal(null));
  $('#attachBtn').addEventListener('click', () => $('#fileInput').click());
  $('#fileInput').addEventListener('change', (event) => uploadFiles(event.target.files));
  $('#wsManageBtn').addEventListener('click', openWorkspaceModal);
  $('#wsSelect').addEventListener('change', (event) => {
    state.workspaceId = event.target.value;
  });

  const composer = $('#composer');
  composer.addEventListener('dragover', (event) => {
    if (!event.dataTransfer?.types?.includes('Files')) return;
    event.preventDefault();
    composer.classList.add('dragging');
  });
  composer.addEventListener('dragleave', (event) => {
    if (event.target === composer) composer.classList.remove('dragging');
  });
  composer.addEventListener('drop', (event) => {
    if (!event.dataTransfer?.files?.length) return;
    event.preventDefault();
    composer.classList.remove('dragging');
    uploadFiles(event.dataTransfer.files);
  });

  $('#refreshDetectBtn').addEventListener('click', async () => {
    try {
      const result = await api('/api/detect?refresh=1');
      state.detected = result.detected;
      renderDetected();
      toast('已重新检测本机 CLI', 'ok');
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  $('#clearChatBtn').addEventListener('click', async () => {
    if (!window.confirm('确定清空全部聊天记录？执行中的任务会被停止。')) return;
    try {
      await api('/api/clear', { method: 'POST' });
      toast('聊天记录已清空', 'ok');
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  $('#panelToggle').addEventListener('click', () => {
    const panel = $('#detailPanel');
    panel.classList.toggle('open');
  });
  $('#detailClose').addEventListener('click', () => {
    $('#detailPanel').classList.remove('open');
  });

  $('#sidebarToggle').addEventListener('click', () => {
    $('#sidebar').classList.add('open');
    $('#sidebarScrim').classList.add('show');
  });
  $('#sidebarScrim').addEventListener('click', closeSidebar);

  document.addEventListener('mousedown', (event) => {
    if (!state.mention.open) return;
    if (event.target.closest('#mentionPop, #input, #atBtn')) return;
    closeMentionPop();
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      closeMentionPop();
      $('#detailPanel').classList.remove('open');
    }
  });

  // 示例 chip 由 renderExamples 动态绑定
  $('#timeline').addEventListener('click', (event) => {
    const chip = event.target.closest('.example-chip');
    if (!chip || !state.members.length) return;
  });
}

function closeSidebar() {
  $('#sidebar').classList.remove('open');
  $('#sidebarScrim').classList.remove('show');
}

boot();

/* ------------------------------------------------------------------ */
/* 主题：跟随系统偏好，支持手动切换并持久化                              */
/* ------------------------------------------------------------------ */
(function setupTheme() {
  const btn = document.getElementById('themeToggle');
  const meta = document.getElementById('themeColor');
  const system = window.matchMedia('(prefers-color-scheme: dark)');
  const current = () => (document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light');

  function stored() {
    try { return localStorage.getItem('agentchat-theme'); } catch (_) { return null; }
  }
  function apply(theme, persist) {
    document.documentElement.dataset.theme = theme;
    if (meta) meta.setAttribute('content', theme === 'dark' ? '#0e1420' : '#f3f5f9');
    if (btn) {
      const next = theme === 'dark' ? '浅色' : '深色';
      btn.setAttribute('title', `切换${next}模式`);
      btn.setAttribute('aria-label', `切换${next}模式`);
      btn.setAttribute('aria-pressed', String(theme === 'dark'));
    }
    if (persist) {
      try { localStorage.setItem('agentchat-theme', theme); } catch (_) { /* 隐私模式下忽略 */ }
    }
  }

  // 兜底：即使预置脚本被浏览器扩展/代理拦截，也按已保存的偏好或系统偏好恢复
  const saved = stored();
  const preset = document.documentElement.dataset.theme;
  const initial = (saved === 'dark' || saved === 'light')
    ? saved
    : (preset || (system.matches ? 'dark' : 'light'));
  apply(initial, false);
  btn?.addEventListener('click', () => apply(current() === 'dark' ? 'light' : 'dark', true));

  // 用户没手动选过时，跟随系统主题变化
  const onSystemChange = (event) => {
    if (!stored()) apply(event.matches ? 'dark' : 'light', false);
  };
  if (system.addEventListener) system.addEventListener('change', onSystemChange);
  else if (system.addListener) system.addListener(onSystemChange);
})();
