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
  mimo: 'MiMo Code',
  custom: '自定义 CLI',
};

const MAX_UPLOAD = 50 * 1024 * 1024;
const PAINT_INTERVAL = 120;

// 回复气泡里不展示思考链与工具调用（含执行命令、改文件、更新任务清单）。
// 只影响前端渲染；activity 仍会入库，群进度 / MCP 读取不受影响。
const HIDDEN_ACTIVITY_KINDS = new Set(['think', 'tool', 'command', 'file', 'info']);

const state = {
  members: [],
  allMembers: [],
  rooms: [],
  activeRoomId: '',
  documents: [],
  messages: [],
  detected: [],
  presets: {},
  modelCatalog: {},
  modelOverrides: new Map(),
  workspaces: [],
  bulletin: [],
  tasks: [],
  roles: [],
  workspaceId: '',
  attachments: [],
  running: new Set(),
  selectedId: null,
  detailOpen: false,
  infoOpen: false,
  infoTab: 'notice',
  workdir: null,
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
    applyBootstrap(data);
    state.selectedId = state.members[0]?.id || null;
    renderRooms();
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
    if (message.roomId && message.roomId !== state.activeRoomId) return;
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
    if (message.roomId && message.roomId !== state.activeRoomId) return;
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
      state.allMembers = data.members;
    } else if (data.member?.id) {
      // CLI 回读模型、快速切换模型时只推送单个成员，别把整个列表置空。
      const index = state.allMembers.findIndex((m) => m.id === data.member.id);
      if (index >= 0) state.allMembers[index] = data.member;
      else state.allMembers.push(data.member);
    } else {
      return;
    }
    commitMembers();
    renderMembers();
    renderStacks();
    renderDetail();
    renderExamples();
  });
  source.addEventListener('rooms:update', (event) => {
    const data = JSON.parse(event.data);
    state.rooms = data.rooms || state.rooms;
    if (data.activeRoomId && data.activeRoomId !== state.activeRoomId) {
      state.activeRoomId = data.activeRoomId;
      syncFromServer();
      return;
    }
    commitMembers();
    renderRooms();
    renderMembers();
    renderStacks();
    renderDetail();
    renderExamples();
  });
  source.addEventListener('docs:update', (event) => {
    const data = JSON.parse(event.data);
    if (data.roomId && data.roomId !== state.activeRoomId) return;
    state.documents = data.docs || [];
    renderDocsCount();
    if (document.getElementById('docsModal')) renderDocsList();
    renderInfoDrawer();
  });
  source.addEventListener('model:catalog', (event) => {
    state.modelCatalog = JSON.parse(event.data).catalog || state.modelCatalog;
    refreshModelOptions();
    renderChips();
    renderDetail();
  });
  source.addEventListener('roles:update', (event) => {
    state.roles = JSON.parse(event.data).roles || state.roles;
    // 成员弹窗开着时同步刷新角色下拉，避免选到已删除的角色
    const select = document.getElementById('f-role');
    if (select) {
      const current = select.value;
      select.innerHTML = '';
      select.append(new Option('自定义 / 不使用预设', ''));
      for (const role of state.roles) {
        select.append(new Option(role.summary ? `${role.name} · ${role.summary}` : role.name, role.id));
      }
      select.value = state.roles.some((role) => role.id === current) ? current : '';
    }
  });
  source.addEventListener('chat:cleared', (event) => {
    const data = JSON.parse(event.data || '{}');
    if (data.roomId && data.roomId !== state.activeRoomId) return;
    state.messages = [];
    renderTimeline();
  });
  source.addEventListener('bulletin:update', (event) => {
    const data = JSON.parse(event.data);
    if (data.roomId && data.roomId !== state.activeRoomId) return;
    state.bulletin = data.bulletin || [];
    renderBulletin();
    renderInfoDrawer();
  });
  source.addEventListener('tasks:update', (event) => {
    const data = JSON.parse(event.data);
    if (data.roomId && data.roomId !== state.activeRoomId) return;
    state.tasks = data.tasks || [];
    renderBulletin();
    renderInfoDrawer();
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
      applyBootstrap(data);
      for (const message of data.messages) upsertMessage(message, true);
      if (data.messages.length < state.messages.length) renderTimeline();
      renderRooms();
      renderMembers();
      renderStacks();
      renderDetail();
      renderDocsCount();
      renderBulletin();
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
    applyBootstrap(data);
    renderRooms();
    renderWorkspaceSelect();
    renderAll();
    renderDocsCount();
    renderInfoDrawer();
  } catch {
    // 忽略，SSE 会自动重连
  }
}

function currentRoom() {
  return state.rooms.find((room) => room.id === state.activeRoomId) || null;
}

function applyBootstrap(data) {
  const previousRoomId = state.activeRoomId;
  state.allMembers = data.allMembers || data.members || [];
  state.rooms = data.rooms || [];
  state.activeRoomId = data.activeRoomId || state.rooms[0]?.id || '';
  if (previousRoomId && previousRoomId !== state.activeRoomId) {
    // 工作目录缓存跟着群走，切群必须丢弃上一个群的结果
    state.workdir = null;
  }
  state.messages = data.messages || [];
  state.detected = data.detected || state.detected;
  state.presets = data.presets || state.presets;
  state.modelCatalog = data.modelCatalog || state.modelCatalog;
  state.workspaces = data.workspaces || [];
  state.documents = data.documents || [];
  state.bulletin = data.bulletin || [];
  state.tasks = data.tasks || [];
  state.roles = data.roles || state.roles;
  // 工作区只是「这条消息」的临时覆盖，不从全局记忆恢复，否则会盖掉群自己的工作目录
  state.running = new Set(data.running || []);
  state.root = data.root || state.root;
  commitMembers();
}

function commitMembers() {
  // 成员池是全局的，当前群聊只展示被选进这个群的成员。
  const room = currentRoom();
  if (room) {
    const ids = new Set(room.memberIds || []);
    state.members = state.allMembers.filter((m) => ids.has(m.id));
  } else {
    state.members = state.allMembers.slice();
  }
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
  if (node) {
    node.classList.toggle('down', !ok);
    node.classList.toggle('pending', false);
    const label = node.querySelector('span');
    if (label) label.textContent = text;
  }
  const dot = $('#liveDot');
  if (dot) dot.classList.toggle('down', !ok);
}

/* ------------------------------------------------------------------ */
/* 渲染                                                                */
/* ------------------------------------------------------------------ */

function renderAll() {
  renderRooms();
  renderMembers();
  renderStacks();
  renderDetected();
  renderDetail();
  renderTimeline();
  renderBulletin();
  renderChips();
  renderExamples();
  renderDocsCount();
}

/* 置顶群聊存在浏览器本地，不占服务端配置 */
const PIN_KEY = 'agentchat-pinned-rooms';

function pinnedRoomIds() {
  try {
    const raw = JSON.parse(localStorage.getItem(PIN_KEY) || '[]');
    return Array.isArray(raw) ? raw.filter((id) => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

function togglePin(roomId) {
  const list = pinnedRoomIds();
  const next = list.includes(roomId) ? list.filter((id) => id !== roomId) : [...list, roomId];
  try { localStorage.setItem(PIN_KEY, JSON.stringify(next)); } catch { /* 隐私模式忽略 */ }
  renderRooms();
}

/** 某个群正在执行 / 排队的成员数，用于群列表角标 */
function roomLoad(room) {
  const ids = new Set(room.memberIds || []);
  const running = state.allMembers.filter((m) => ids.has(m.id) && m.running).length;
  const queued = state.allMembers.filter((m) => ids.has(m.id) && m.queued).length;
  return { running, queued };
}

function buildRoomRow(room) {
  const pinned = pinnedRoomIds().includes(room.id);
  const row = el('button', 'room-row' + (room.id === state.activeRoomId ? ' active' : ''));
  row.type = 'button';
  row.dataset.roomId = room.id;
  row.title = room.cwd || room.name;

  row.append(el('span', 'r-hash', '#'));

  const name = el('span', 'r-name', room.name);
  row.append(name);

  const load = roomLoad(room);
  if (load.running) {
    const badge = el('span', 'r-badge', String(load.running));
    badge.title = `${load.running} 个成员执行中`;
    row.append(badge);
  } else if (load.queued) {
    const badge = el('span', 'r-badge queue', String(load.queued));
    badge.title = `${load.queued} 个任务排队中`;
    row.append(badge);
  }

  const pin = el('button', `r-pin${pinned ? ' on' : ''}`, '★');
  pin.type = 'button';
  pin.title = pinned ? '取消置顶' : '置顶该群聊';
  pin.addEventListener('click', (event) => {
    event.stopPropagation();
    togglePin(room.id);
  });
  row.append(pin);

  row.addEventListener('click', () => activateRoom(room.id));
  return row;
}

/** 群聊列表 + 顶部标题；成员数、工作目录都跟着当前群走。 */
function renderRooms() {
  const keyword = ($('#roomSearch')?.value || '').trim().toLowerCase();
  const rooms = state.rooms.filter((room) => !keyword || String(room.name || '').toLowerCase().includes(keyword));
  const pinnedIds = pinnedRoomIds();
  const pinned = rooms.filter((room) => pinnedIds.includes(room.id));
  const rest = rooms.filter((room) => !pinnedIds.includes(room.id));

  const pinnedWrap = $('#pinnedRooms');
  const group = $('#pinnedGroup');
  if (pinnedWrap && group) {
    pinnedWrap.innerHTML = '';
    for (const room of pinned) pinnedWrap.append(buildRoomRow(room));
    group.hidden = !pinned.length;
  }

  const list = $('#roomList');
  if (list) {
    list.innerHTML = '';
    if (!rest.length) {
      list.append(el('div', 'room-empty', keyword ? '没有匹配的群聊' : '还没有群聊'));
    }
    for (const room of rest) list.append(buildRoomRow(room));
  }

  const room = currentRoom();
  const title = $('#roomTitle');
  if (title) title.textContent = room?.name || 'Agent 群聊';
  const sub = $('#roomSub');
  if (sub) {
    sub.textContent = room
      ? `${room.memberCount ?? (room.memberIds || []).length} 位成员 · ${room.cwd || state.root}`
      : '@ 成员派活 · 子进程实时执行 · 各自保留会话上下文';
  }

  const center = $('#cliCenter');
  if (center) {
    const installed = state.detected.filter((item) => item.available).length;
    center.textContent = `已安装 ${installed} 个 · 点击管理`;
  }
  renderRoomInfo();
}

/** 右侧「当前群聊」信息块 */
function renderRoomInfo() {
  const wrap = $('#roomInfoList');
  if (!wrap) return;
  const room = currentRoom();
  wrap.innerHTML = '';
  if (!room) {
    wrap.append(el('div', 'mp-empty', '还没有群聊'));
    return;
  }
  const rows = [
    ['群聊', room.name],
    ['工作目录', room.cwd || state.root || ''],
    ['成员', `${room.memberCount ?? (room.memberIds || []).length}`],
    ['群文档', `${(state.documents || []).length}`],
  ];
  for (const [k, v] of rows) {
    const row = el('div', 'ri-row');
    row.append(el('span', 'ri-k', k));
    const val = el('span', 'ri-v', String(v));
    val.title = String(v);
    row.append(val);
    wrap.append(row);
  }
}

async function activateRoom(id) {
  if (!id || id === state.activeRoomId) return;
  try {
    await api(`/api/rooms/${encodeURIComponent(id)}/activate`, { method: 'POST' });
    state.activeRoomId = id;
    state.workdir = null;
    // 临时工作区覆盖不跨群继承，回到新群自己的工作目录
    state.workspaceId = '';
    state.mentions.clear();
    state.modelOverrides.clear();
    state.attachments = [];
    renderChips();
    renderAttachmentChips();
    await syncFromServer();
    toast(`已切换到「${currentRoom()?.name || ''}」`, 'ok');
  } catch (err) {
    toast(err.message, 'err');
    renderRooms();
  }
}

function renderDocsCount() {
  const badge = $('#docsCount');
  if (!badge) return;
  const count = (state.documents || []).length;
  badge.textContent = String(count);
  badge.hidden = !count;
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
  if (count) {
    const memberCount = new Set(list.map((b) => b.memberId)).size;
    count.textContent = `${list.length} 条 / ${memberCount} 位`;
  }

  body.textContent = '';

  const stateLabel = { in_progress: '进行中', blocked: '阻塞', done: '完成', open: '待办' };
  const taskMeta = new Map((state.tasks || []).map((t) => [t.id, t]));

  // 按任务分组；没有任务归属的条目落到「未归类」
  const groups = new Map();
  const ensure = (key) => {
    if (!groups.has(key)) groups.set(key, { id: key === '__orphan__' ? '' : key, title: '', entries: [] });
    return groups.get(key);
  };
  for (const item of list) {
    const key = item.taskId || '__orphan__';
    const g = ensure(key);
    g.entries.push(item);
  }
  for (const [key, g] of groups) {
    const meta = key !== '__orphan__' ? taskMeta.get(key) : null;
    g.title = meta ? meta.title : (key === '__orphan__' ? '' : '');
    g.status = meta ? meta.status : '';
    // 任务名也可能直接写在公告 task 字段上（无 task 元数据时的兜底）
    if (!g.title) {
      const named = g.entries.find((e) => e.task);
      g.title = named ? named.task : (key === '__orphan__' ? '未归类' : '任务');
    }
    g.entries.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    g.lastAt = Math.max(...g.entries.map((e) => e.updatedAt || e.createdAt || 0));
    g.members = [...new Set(g.entries.map((e) => e.memberName).filter(Boolean))];
  }

  const ordered = [...groups.values()].sort((a, b) => {
    if (a.id === '' ) return 1;   // 未归类排最后
    if (b.id === '' ) return -1;
    return (b.lastAt || 0) - (a.lastAt || 0);
  });

  for (const group of ordered) {
    const wrap = el('div', 'b-group');
    const head = el('div', 'b-group-head');
    head.append(el('span', 'b-task-name', group.title));
    if (group.status) {
      const badge = el('span', `b-state b-state-${group.status}`);
      badge.textContent = stateLabel[group.status] || group.status;
      head.append(badge);
    }
    if (group.members.length) head.append(el('span', 'b-group-count', group.members.join('、')));
    wrap.append(head);

    for (const item of group.entries) {
      const row = el('div', 'bulletin-row');
      row.append(el('span', 'b-member', item.memberName || 'Agent'));

      const done = item.done || item.text || '';
      if (done) row.append(el('span', 'b-text', done));

      if (item.next) {
        const nextSpan = el('span', 'b-next');
        nextSpan.textContent = `→ ${item.next}`;
        row.append(nextSpan);
      }

      const stamp = new Date(item.updatedAt || item.createdAt || Date.now());
      row.append(el('span', 'b-time', stamp.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })));

      const actions = el('div', 'b-actions');
      const editBtn = el('button', 'b-btn', '改');
      editBtn.type = 'button';
      editBtn.title = '编辑这条公告';
      editBtn.dataset.bAction = 'edit';
      editBtn.dataset.id = item.id || '';

      const delBtn = el('button', 'b-btn danger', '删');
      delBtn.type = 'button';
      delBtn.title = '删除这条公告';
      delBtn.dataset.bAction = 'del';
      delBtn.dataset.id = item.id || '';

      actions.append(editBtn, delBtn);
      row.append(actions);
      wrap.append(row);
    }

    // 任务级操作：删除该任务及其全部公告
    if (group.id) {
      const foot = el('div', 'b-group-foot');
      const delTask = el('button', 'b-btn danger', '结束该任务');
      delTask.type = 'button';
      delTask.title = '删除该任务及其全部公告';
      delTask.dataset.bAction = 'del-task';
      delTask.dataset.id = group.id;
      foot.append(delTask);
      wrap.append(foot);
    }

    body.append(wrap);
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
  const stack = $('#headAvatars');
  if (stack) {
    stack.innerHTML = '';
    const list = state.members.slice(0, 4);
    for (const member of list) stack.append(createAvatar(member));
    if (state.members.length > list.length) {
      stack.append(el('span', 'stack-more', `+${state.members.length - list.length}`));
    }
  }

  const kinds = new Set(state.members.map((m) => m.kind));
  const installed = state.detected.filter((item) => item.available).length;

  const memberCount = $('#memberCount');
  if (memberCount) memberCount.textContent = String(state.members.length);
  const cliTag = $('#cliTag');
  if (cliTag) cliTag.textContent = `CLI ${kinds.size}`;
  const psCli = $('#psCliCount');
  if (psCli) psCli.textContent = state.members.length ? `${state.members.length} 个` : '';
  const railCli = $('#railCli');
  if (railCli) railCli.textContent = String(installed);
  const railUser = $('#railUser');
  if (railUser) railUser.title = `本地 CLI 中心 · 已安装 ${installed} 个`;

  const headCount = $('#headCount');
  if (headCount) headCount.textContent = state.members.length ? `${state.members.length} 位成员` : '';
}

/** 成员状态徽标：思考中 / 工作中 / 排队 / 空闲 */
function memberState(member) {
  if (member.queued) return { cls: 'queue', text: `排队 ${member.queued}` };
  if (!isMemberRunning(member)) return { cls: '', text: '空闲' };
  const current = state.messages.find((m) => m.role === 'agent' && m.memberId === member.id && m.status === 'running');
  const thinking = !current || !(current.text || '').trim();
  return thinking ? { cls: 'think', text: '思考中' } : { cls: 'work', text: '工作中' };
}

function renderMembers() {
  const list = $('#memberList');
  if (!list) return;
  list.innerHTML = '';
  if (!state.members.length) {
    const empty = el('div', 'mp-empty', '这个群还没有 CLI 成员，点下方「拉入本地 CLI」');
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
    // 执行目录以群工作目录为准，列表里就显示它，避免和成员各自目录对不上
    const sub = [KIND_LABEL[member.kind] || member.kind, basename(currentRoom()?.cwd || member.cwd)];
    const modelText = member.modelLabel || member.selectedModel || member.model;
    if (modelText) sub.push(shortModel(modelText, 20));
    const subNode = el('div', 'm-sub', sub.join(' · '));
    subNode.title = member.cwd || '';
    meta.append(subNode);
    row.append(meta);

    const stateInfo = memberState(member);
    row.append(el('span', `m-badge ${stateInfo.cls}`.trim(), stateInfo.text));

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
  const view = $('#detailView');
  const member = memberById(state.selectedId);

  if (!member || !state.detailOpen) {
    view?.classList.remove('open');
    return;
  }
  view.classList.add('open');
  body.innerHTML = '';

  const profile = el('div', 'profile');
  profile.append(createAvatar(member, { className: 'lg', status: isMemberRunning(member) ? 'running' : 'idle' }));
  profile.append(el('div', 'p-name', member.name));
  profile.append(el('div', 'p-kind', `${KIND_LABEL[member.kind] || member.kind} · ${member.command ? basename(member.command) : ''}`));
  const modelText = member.modelLabel || member.selectedModel || member.model;
  if (modelText) {
    const specified = member.selectedModel || '';
    const actual = member.model || '';
    const parts = [];
    if (specified) parts.push(`指定 ${shortModel(specified, 30)}`);
    if (actual && actual !== specified) parts.push(`CLI 实际 ${shortModel(actual, 30)}`);
    if (!specified && !actual && member.modelLabel) parts.push(`备注 ${shortModel(member.modelLabel, 30)}`);
    const differ = Boolean(specified && actual && specified !== actual);
    const line = el('div', `p-model${differ ? ' differ' : ''}`, '模型 ' + parts.join(' · '));
    if (differ) line.title = '指定的模型没有生效：该 CLI 用了自己的默认值，通常是模型 ID 不属于这个 CLI，换一个候选或清空改用 CLI 默认';
    profile.append(line);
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
    ['工作目录（本群）', currentRoom()?.cwd || member.cwd, 'mono'],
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

  const row = el('div', 'mp-line');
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
  const raw = Array.isArray(msg.activities) ? msg.activities : [];
  const list = raw.filter((act) => !HIDDEN_ACTIVITY_KINDS.has(act.kind)).slice(-24);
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
    if (msg.modelMismatch) {
      const warn = el('span', 'model-warn', '指定模型未生效');
      warn.title = `指定的是 ${msg.requestedModel || '—'}，但 CLI 实际用了 ${msg.model || '默认值'}；这个 ID 多半不属于该 CLI。`;
      entry.footEl.append(warn);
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
  state.detailOpen = true;
  renderMembers();
  renderDetail();
  if (window.matchMedia('(max-width: 1180px)').matches) {
    $('#detailPanel').classList.add('open');
  }
  if (window.matchMedia('(max-width: 880px)').matches) {
    closeSidebar();
  }
}

function closeDetail() {
  state.detailOpen = false;
  renderMembers();
  renderDetail();
}

async function addDetected(item) {
  try {
    const member = await api('/api/members', {
      method: 'POST',
      body: {
        name: item.label,
        kind: item.kind,
        command: item.command,
        cwd: currentRoom()?.cwd || state.root,
        permission: item.permission,
        avatar: item.avatar,
        color: item.color,
        roomId: state.activeRoomId,
      },
    });
    toast(`${item.label} 已加入群聊`, 'ok');
    state.selectedId = member.member.id;
    syncFromServer();
  } catch (err) {
    toast(err.message, 'err');
  }
}

async function deleteMember(member) {
  if (isMemberRunning(member)) return toast('成员正在执行任务，请先停止', 'err');
  const room = currentRoom();
  if (!window.confirm(`确定把「${member.name}」移出「${room?.name || '当前群聊'}」？历史消息会保留。`)) return;
  try {
    await api(`/api/members/${member.id}?roomId=${encodeURIComponent(state.activeRoomId)}`, { method: 'DELETE' });
    if (state.selectedId === member.id) state.selectedId = null;
    toast('已移出群聊', 'ok');
    syncFromServer();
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
    cwd: currentRoom()?.cwd || state.root,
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
            <div class="row-inline">
              <input id="f-cwd" value="${escapeHtml(initial.cwd)}" placeholder="Agent 执行任务时的工作目录">
              <button class="btn" id="f-cwd-pick" type="button" title="从电脑上选择文件夹">浏览…</button>
            </div>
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
          <div class="field full">
            <label>角色设定（可选）</label>
            <div class="role-pick-row">
              <select id="f-role" title="选择预设角色，会把角色 prompt 填入下方"></select>
              <button class="btn sm" id="roleManageBtn" type="button">管理角色</button>
            </div>
            <textarea id="f-persona" rows="4" placeholder="例如：你是团队里的产品经理，负责需求拆解与验收标准，回答要简短直接。">${escapeHtml(initial.persona || '')}</textarea>
            <div class="help" id="roleHelp">每次被 @ 时作为角色说明注入给这个 Agent；表内可继续手改。</div>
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

  /* 角色选择：选中预设即把 prompt 填进下方文本域，仍可继续手改 */
  const roleSelect = $('#f-role');
  const personaInput = $('#f-persona');
  const matchRoleId = (text) => state.roles.find((role) => (role.prompt || '').trim() === String(text || '').trim())?.id || '';
  const fillRoleOptions = (selectedId = '') => {
    if (!roleSelect) return;
    roleSelect.innerHTML = '';
    roleSelect.append(new Option('自定义 / 不使用预设', ''));
    for (const role of state.roles) {
      const label = role.summary ? `${role.name} · ${role.summary}` : role.name;
      roleSelect.append(new Option(label, role.id));
    }
    roleSelect.value = selectedId || '';
  };
  fillRoleOptions(matchRoleId(personaInput?.value));

  roleSelect?.addEventListener('change', () => {
    const role = state.roles.find((item) => item.id === roleSelect.value);
    if (!role) return;
    const current = personaInput.value.trim();
    if (current && current !== (role.prompt || '').trim()) {
      if (!window.confirm(`用「${role.name}」的角色设定覆盖当前内容？`)) {
        roleSelect.value = matchRoleId(current);
        return;
      }
    }
    personaInput.value = role.prompt || '';
    toast(`已填入角色「${role.name}」`, 'ok');
  });

  personaInput?.addEventListener('input', () => {
    roleSelect.value = matchRoleId(personaInput.value);
  });

  $('#roleManageBtn')?.addEventListener('click', () => {
    openRolesModal(() => fillRoleOptions(matchRoleId(personaInput.value)));
  });

  $('#f-cwd-pick')?.addEventListener('click', () => {
    openFolderPicker($('#f-cwd').value.trim() || initial.cwd, (picked) => {
      $('#f-cwd').value = picked;
    });
  });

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
/* 文件夹选择器                                                        */
/* ------------------------------------------------------------------ */

/**
 * 服务端只读列出目录，前端逐级浏览后回填绝对路径。
 * 用弹窗而不是系统对话框：远程（隧道）访问时也能选到主机上的文件夹。
 */
function openFolderPicker(startPath, onPick) {
  const root = $('#modalRoot');
  const scrim = el('div', 'modal-scrim modal-stack');
  scrim.id = 'folderScrim';
  scrim.innerHTML = `
    <div class="modal folder-modal" role="dialog" aria-modal="true">
      <div class="modal-head">
        <div>
          <h3>选择文件夹</h3>
          <p>逐级浏览本机目录，选好后会填回工作目录输入框。</p>
        </div>
        <button class="icon-btn" id="folderClose" title="关闭">×</button>
      </div>
      <div class="folder-body">
        <div class="folder-bar">
          <button class="icon-btn" id="folderUp" type="button" title="上一级">↑</button>
          <input id="folderPath" class="folder-path" spellcheck="false" placeholder="输入绝对路径后回车">
          <button class="btn sm" id="folderGo" type="button">前往</button>
        </div>
        <div class="folder-chips" id="folderRoots" hidden></div>
        <div class="folder-list" id="folderList"></div>
      </div>
      <div class="modal-error" id="folderError" hidden></div>
      <div class="modal-foot">
        <span class="help">只读取文件夹名称，不读取文件内容</span>
        <span class="spacer"></span>
        <button class="btn" id="folderCancel" type="button">取消</button>
        <button class="btn primary" id="folderPick" type="button">选择此文件夹</button>
      </div>
    </div>`;
  root.append(scrim);

  let currentPath = '';
  let parentPath = '';
  const errorBox = $('#folderError', scrim);
  const pathInput = $('#folderPath', scrim);
  const list = $('#folderList', scrim);
  const upBtn = $('#folderUp', scrim);
  const pickBtn = $('#folderPick', scrim);

  const close = () => {
    scrim.remove();
    document.removeEventListener('keydown', onKey, true);
  };

  const setError = (text) => {
    if (!text) {
      errorBox.hidden = true;
      return;
    }
    errorBox.textContent = text;
    errorBox.hidden = false;
  };

  const renderRoots = (dirs) => {
    const wrap = $('#folderRoots', scrim);
    wrap.innerHTML = '';
    wrap.hidden = false;
    for (const drive of dirs) {
      const chip = el('button', 'drive-chip', drive.name);
      chip.type = 'button';
      chip.addEventListener('click', () => load(drive.path));
      wrap.append(chip);
    }
  };

  const load = async (target) => {
    setError('');
    list.innerHTML = '';
    list.append(el('div', 'folder-empty', '读取中…'));
    try {
      const data = await api(`/api/fs/list?path=${encodeURIComponent(target || '')}`);
      currentPath = data.path || '';
      parentPath = data.parent || '';
      pathInput.value = currentPath;
      upBtn.disabled = !parentPath;
      pickBtn.disabled = !currentPath;
      $('#folderRoots', scrim).hidden = !data.roots;
      if (data.roots) renderRoots(data.dirs);
      list.innerHTML = '';
      if (!data.dirs.length) {
        list.append(el('div', 'folder-empty', '这个文件夹下没有子文件夹'));
        return;
      }
      for (const dir of data.dirs) {
        const row = el('button', 'folder-row');
        row.type = 'button';
        row.title = dir.path;
        const icon = el('span', 'folder-ico');
        icon.innerHTML = '<svg viewBox="0 0 24 24" fill="none" width="14" height="14"><path d="M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2V7z" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/></svg>';
        row.append(icon);
        row.append(el('span', 'folder-name', dir.name));
        row.append(el('span', 'folder-go', '›'));
        row.addEventListener('click', () => load(dir.path));
        list.append(row);
      }
      if (data.truncated) list.append(el('div', 'folder-empty', '目录过多，仅显示前 400 个'));
      list.scrollTop = 0;
    } catch (err) {
      list.innerHTML = '';
      list.append(el('div', 'folder-empty', '无法读取这个目录'));
      setError(err.message);
    }
  };

  const onKey = (event) => {
    if (event.key !== 'Escape') return;
    // 捕获阶段拦下，避免把下层的成员/群聊弹窗一起关掉
    event.stopPropagation();
    event.preventDefault();
    close();
  };

  $('#folderClose', scrim).addEventListener('click', close);
  $('#folderCancel', scrim).addEventListener('click', close);
  scrim.addEventListener('click', (event) => {
    if (event.target === scrim) close();
  });
  upBtn.addEventListener('click', () => {
    if (parentPath) load(parentPath);
  });
  $('#folderGo', scrim).addEventListener('click', () => load(pathInput.value.trim()));
  pathInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      load(pathInput.value.trim());
    }
  });
  pickBtn.addEventListener('click', () => {
    if (!currentPath) return;
    const picked = currentPath;
    close();
    if (typeof onPick === 'function') onPick(picked);
  });

  document.addEventListener('keydown', onKey, true);
  load(startPath || '');
}

/* ------------------------------------------------------------------ */
/* 角色管理                                                            */
/* ------------------------------------------------------------------ */

function openRolesModal(onClose) {
  const root = $('#modalRoot');
  const scrim = el('div', 'modal-scrim modal-stack');
  scrim.id = 'rolesScrim';
  scrim.innerHTML = `
    <div class="modal modal-lg roles-modal" role="dialog" aria-modal="true">
      <div class="modal-head">
        <div>
          <h3>角色管理</h3>
          <p>角色是一段注入给 CLI 的角色设定。保存后可在任意成员的角色下拉里选用，成员之间互不影响。</p>
        </div>
        <button class="icon-btn" id="rolesClose" title="关闭">×</button>
      </div>
      <div class="roles-body">
        <aside class="roles-side">
          <div class="roles-side-head">
            <span>角色库 <b id="rolesCount">0</b></span>
            <button class="mini-btn" id="roleNew" type="button">＋ 新建</button>
          </div>
          <div class="roles-list" id="rolesList"></div>
        </aside>
        <section class="role-form" id="roleForm"></section>
      </div>
      <div class="modal-error" id="roleError" hidden></div>
      <div class="modal-foot">
        <span class="help">角色只影响提示词，不改成员的命令与工作目录。</span>
        <span class="spacer"></span>
        <button class="btn primary" id="rolesDone" type="button">完成</button>
      </div>
    </div>`;
  root.append(scrim);

  let editingId = '';
  const errorBox = $('#roleError', scrim);

  const close = () => {
    scrim.remove();
    document.removeEventListener('keydown', onKey, true);
    if (typeof onClose === 'function') onClose();
  };
  const onKey = (event) => {
    if (event.key !== 'Escape') return;
    // 捕获阶段拦下，避免连带关闭下层弹窗
    event.stopPropagation();
    event.preventDefault();
    close();
  };

  const setError = (text) => {
    if (!text) {
      errorBox.hidden = true;
      return;
    }
    errorBox.textContent = text;
    errorBox.hidden = false;
  };

  const renderList = () => {
    const list = $('#rolesList', scrim);
    $('#rolesCount', scrim).textContent = String(state.roles.length);
    list.innerHTML = '';
    if (!state.roles.length) {
      list.append(el('div', 'id-empty', '还没有角色，点「新建」加一个。'));
      return;
    }
    for (const role of state.roles) {
      const row = el('button', `role-item${role.id === editingId ? ' active' : ''}`);
      row.type = 'button';
      const head = el('div', 'ri-top');
      head.append(el('span', 'ri-name', role.name));
      if (role.builtin) head.append(el('span', 'ri-tag', '预置'));
      row.append(head);
      row.append(el('div', 'ri-summary', role.summary || '（未填写说明）'));
      row.addEventListener('click', () => {
        editingId = role.id;
        renderList();
        renderForm();
      });
      list.append(row);
    }
  };

  const renderForm = () => {
    const form = $('#roleForm', scrim);
    form.innerHTML = '';
    const role = editingId ? state.roles.find((item) => item.id === editingId) : null;
    const isEdit = Boolean(role);

    const title = el('div', 'rf-head');
    title.append(el('b', '', isEdit ? `编辑角色 · ${role.name}` : '新建角色'));
    form.append(title);

    const nameField = el('div', 'field');
    nameField.append(el('label', '', '角色名称'));
    const nameInput = document.createElement('input');
    nameInput.id = 'roleName';
    nameInput.maxLength = 24;
    nameInput.placeholder = '例如 架构师';
    nameInput.value = role?.name || '';
    nameField.append(nameInput);
    form.append(nameField);

    const sumField = el('div', 'field');
    sumField.append(el('label', '', '一句话说明（显示在下拉里）'));
    const sumInput = document.createElement('input');
    sumInput.id = 'roleSummary';
    sumInput.maxLength = 60;
    sumInput.placeholder = '例如 系统设计、技术选型与取舍';
    sumInput.value = role?.summary || '';
    sumField.append(sumInput);
    form.append(sumField);

    const promptField = el('div', 'field grow-field');
    promptField.append(el('label', '', '角色设定（注入给 CLI 的 prompt）'));
    const promptInput = document.createElement('textarea');
    promptInput.id = 'rolePrompt';
    promptInput.rows = 9;
    promptInput.placeholder = '例如：你是团队里的架构师。先给整体结构与关键取舍……';
    promptInput.value = role?.prompt || '';
    promptField.append(promptInput);
    const count = el('div', 'help', `${promptInput.value.length} / 2000`);
    promptInput.addEventListener('input', () => {
      count.textContent = `${promptInput.value.length} / 2000`;
    });
    promptField.append(count);
    form.append(promptField);

    const actions = el('div', 'rf-actions');
    if (isEdit) {
      const del = el('button', 'btn danger sm', '删除');
      del.type = 'button';
      del.addEventListener('click', async () => {
        if (!window.confirm(`删除角色「${role.name}」？已使用它的成员不会被改动。`)) return;
        try {
          const data = await api(`/api/roles/${encodeURIComponent(role.id)}`, { method: 'DELETE' });
          state.roles = data.roles || [];
          editingId = '';
          setError('');
          renderList();
          renderForm();
          toast('角色已删除', 'ok');
        } catch (err) {
          setError(err.message);
        }
      });
      actions.append(del);
    }
    const save = el('button', 'btn primary sm', isEdit ? '保存修改' : '创建角色');
    save.type = 'button';
    save.addEventListener('click', async () => {
      const payload = {
        name: nameInput.value.trim(),
        summary: sumInput.value.trim(),
        prompt: promptInput.value.trim(),
      };
      if (!payload.name) return setError('请填写角色名称');
      if (!payload.prompt) return setError('请填写角色设定');
      save.disabled = true;
      try {
        const data = isEdit
          ? await api(`/api/roles/${encodeURIComponent(role.id)}`, { method: 'PATCH', body: payload })
          : await api('/api/roles', { method: 'POST', body: payload });
        state.roles = data.roles || state.roles;
        editingId = data.role?.id || '';
        setError('');
        renderList();
        renderForm();
        toast(isEdit ? '角色已更新' : '角色已创建', 'ok');
      } catch (err) {
        setError(err.message);
      } finally {
        save.disabled = false;
      }
    });
    actions.append(save);
    form.append(actions);
  };

  $('#rolesClose', scrim).addEventListener('click', close);
  $('#rolesDone', scrim).addEventListener('click', close);
  scrim.addEventListener('click', (event) => {
    if (event.target === scrim) close();
  });
  $('#roleNew', scrim).addEventListener('click', () => {
    editingId = '';
    setError('');
    renderList();
    renderForm();
    setTimeout(() => $('#roleName', scrim)?.focus(), 20);
  });

  renderList();
  editingId = state.roles[0]?.id || '';
  renderList();
  renderForm();
  document.addEventListener('keydown', onKey, true);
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
  const head = el('div', 'mp-head');
  head.append(el('span', '', '提及 CLI · 本地已安装'));
  head.append(el('span', 'mp-hint', '↑↓ 选择  ↵ 确认'));
  pop.append(head);
  if (!items.length) {
    pop.append(el('div', 'mp-empty', state.members.length ? '没有匹配的 CLI' : '这个群还没有 CLI 成员'));
  }
  items.forEach((member, index) => {
    const row = el('div', 'mp-row' + (index === state.mention.index ? ' active' : ''));
    row.append(createAvatar(member));
    const meta = el('div', 'meta');
    meta.append(el('div', 'p-name', member.name));
    meta.append(el('div', 'p-sub', `${CLI_DESC[member.kind] || KIND_LABEL[member.kind] || member.kind} · ${basename(currentRoom()?.cwd || member.cwd)}`));
    row.append(meta);
    const st = memberState(member);
    row.append(el('span', `p-state${st.cls === 'work' || st.cls === 'think' ? ' busy' : ''}`, st.text));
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
  const label = $('#wsLabel');
  if (!label) return;
  // 底部固定展示当前群的工作目录，不再提供临时切换工作区的下拉
  const room = currentRoom();
  const roomCwd = room?.cwd || state.root || '';
  label.textContent = roomCwd ? `群目录 · ${basename(roomCwd)}` : '群目录';
  const picker = label.closest('.ws-picker');
  if (picker) picker.title = roomCwd ? `本群工作目录：${roomCwd}` : '本群工作目录未设置';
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
/* 新建群聊                                                            */
/* ------------------------------------------------------------------ */

const CLI_DESC = {
  claude: '通用编码助手 · 支持读写文件与执行命令',
  codex: 'OpenAI 官方命令行 · 擅长重构与测试',
  gemini: 'Google Gemini 命令行 · 大上下文分析',
  qwen: '通义千问命令行 · 中文与代码兼顾',
  qoder: 'Qoder 编码助手 · 项目级理解',
  codebuddy: 'CodeBuddy 命令行 · 补全与审查',
  opencode: 'opencode 开源 CLI · 多模型可切换',
  deepseek: 'DeepSeek 命令行 · 推理与长文',
  mimo: '小米 MiMo 官方 CLI · 多模型编码助手',
  custom: '自定义命令 · 按你的参数运行',
};

function cliVersionOf(member) {
  const detected = state.detected.find((item) => item.kind === member.kind);
  return detected?.version || member.version || '';
}

function openRoomModal() {
  const root = $('#modalRoot');
  const room = currentRoom();
  const initialCwd = room?.cwd || state.root;
  const initialMembers = new Set(room ? room.memberIds : state.allMembers.map((m) => m.id));
  const wsOptions = (state.workspaces || [])
    .map((ws) => `<option value="${escapeHtml(ws.path)}">${escapeHtml(ws.name)}</option>`)
    .join('');
  const installed = state.allMembers.length;

  root.innerHTML = `
    <div class="modal-scrim" id="modalScrim">
      <div class="modal" role="dialog" aria-modal="true">
        <div class="modal-head">
          <div>
            <h3>创建群聊</h3>
            <p>命名群聊并邀请本地 CLI 工具加入。每个群有独立的工作目录、会话上下文与群文档。</p>
          </div>
          <button class="icon-btn" id="modalClose" title="关闭">×</button>
        </div>
        <div class="modal-body">
          <div class="field full">
            <label>群聊名称</label>
            <input id="r-name" maxlength="30" placeholder="例如 支付服务攻坚组" autocomplete="off">
            <div class="help" id="r-nameHelp" style="text-align:right">0 / 30</div>
          </div>
          <div class="field full">
            <label>工作目录</label>
            <div class="row-inline">
              <input id="r-cwd" value="${escapeHtml(initialCwd)}" list="roomCwdList" placeholder="Agent 在这个群里执行任务的默认目录">
              <button class="btn" id="r-cwd-pick" type="button" title="从电脑上选择文件夹">浏览…</button>
            </div>
            <datalist id="roomCwdList">${wsOptions}</datalist>
            <div class="help">目录必须已存在；群内 CLI 默认都在这里执行，发送消息时仍可临时切换工作区。</div>
          </div>
          <div class="field full">
            <div class="cli-pick-head">
              <label>选择本地 CLI</label>
              <span class="cp-sum" id="r-picked">已安装 ${installed} 个 · 已选 0 个</span>
            </div>
            <div class="cli-pick" id="r-members">
              ${state.allMembers.length ? state.allMembers.map((m) => {
                const ver = cliVersionOf(m);
                const stateText = m.running ? '运行中' : m.queued ? '排队中' : '空闲';
                const stateCls = m.running ? 'run' : m.queued ? '' : 'free';
                return `
                <label class="cli-card${initialMembers.has(m.id) ? ' on' : ''}" data-id="${m.id}">
                  <span class="cli-check">✓</span>
                  <span class="cli-ico" style="background:${escapeHtml(m.color || '#7c3aed')}">${escapeHtml((m.avatar || m.name.slice(0, 1)).slice(0, 2))}</span>
                  <span class="cli-body">
                    <span class="cli-name">${escapeHtml(m.name)}${ver ? `<span class="cli-ver">${escapeHtml(ver)}</span>` : ''}</span>
                    <span class="cli-desc">${escapeHtml(CLI_DESC[m.kind] || '本地命令行工具')}</span>
                  </span>
                  <span class="cli-state ${stateCls}">${stateText}</span>
                  <input type="checkbox" value="${m.id}" ${initialMembers.has(m.id) ? 'checked' : ''} hidden>
                </label>`;
              }).join('') : '<div class="cli-empty">成员池还是空的。先在右侧「本机检测」里把本机 CLI 加入，再回来建群。</div>'}
            </div>
            <div class="help">成员池是共用的，同一个 CLI 可以出现在多个群里，会话上下文按群隔离。</div>
          </div>
        </div>
        <div class="modal-error" id="modalError" hidden></div>
        <div class="modal-foot">
          <span class="cli-card-tip" id="r-foot">已选择 0 个 CLI，创建后可直接在群聊中 @ 协作</span>
          <span class="spacer"></span>
          <button class="btn" id="modalCancel" type="button">取消</button>
          <button class="btn primary" id="modalSave" type="button">＋ 创建群聊</button>
        </div>
      </div>
    </div>`;

  const close = () => { root.innerHTML = ''; };
  $('#modalClose').addEventListener('click', close);
  $('#modalCancel').addEventListener('click', close);
  $('#modalScrim').addEventListener('click', (event) => {
    if (event.target.id === 'modalScrim') close();
  });

  const cards = [...root.querySelectorAll('.cli-card')];
  $('#r-cwd-pick').addEventListener('click', () => {
    openFolderPicker($('#r-cwd').value.trim() || initialCwd, (picked) => {
      $('#r-cwd').value = picked;
    });
  });
  const boxes = cards.map((card) => card.querySelector('input[type=checkbox]'));
  const refreshPicked = () => {
    const picked = boxes.filter((box) => box.checked).length;
    $('#r-picked').textContent = `已安装 ${installed} 个 · 已选 ${picked} 个`;
    $('#r-foot').textContent = picked
      ? `已选择 ${picked} 个 CLI，创建后可直接在群聊中 @ 协作`
      : '还没有选择 CLI，创建后可在右侧随时拉入';
  };
  cards.forEach((card) => {
    card.addEventListener('click', (event) => {
      if (event.target.tagName === 'INPUT') return;
      event.preventDefault();
      const box = card.querySelector('input[type=checkbox]');
      box.checked = !box.checked;
      card.classList.toggle('on', box.checked);
      refreshPicked();
    });
  });
  boxes.forEach((box) => box.addEventListener('change', () => {
    box.closest('.cli-card')?.classList.toggle('on', box.checked);
    refreshPicked();
  }));
  refreshPicked();

  const nameInput = $('#r-name');
  const nameHelp = $('#r-nameHelp');
  nameInput.addEventListener('input', () => {
    nameHelp.textContent = `${nameInput.value.length} / 30`;
  });

  $('#modalSave').addEventListener('click', async () => {
    const errorBox = $('#modalError');
    errorBox.hidden = true;
    const name = nameInput.value.trim();
    if (!name) {
      errorBox.textContent = '请填写群聊名称';
      errorBox.hidden = false;
      return;
    }
    try {
      await api('/api/rooms', {
        method: 'POST',
        body: {
          name,
          cwd: $('#r-cwd').value.trim(),
          memberIds: boxes.filter((box) => box.checked).map((box) => box.value),
        },
      });
      close();
      toast(`群聊「${name}」已创建`, 'ok');
      await syncFromServer();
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
  setTimeout(() => nameInput.focus(), 30);
}

/* ------------------------------------------------------------------ */
/* 群文档                                                              */
/* ------------------------------------------------------------------ */

let docsSelectedId = '';

function fmtDocTime(ts) {
  if (!ts) return '';
  const date = new Date(ts);
  return `${date.getMonth() + 1}/${date.getDate()} ${date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}`;
}

function openDocsModal(docId = '') {
  const root = $('#modalRoot');
  docsSelectedId = docId || state.documents[0]?.id || '';
  root.innerHTML = `
    <div class="modal-scrim" id="modalScrim">
      <div class="modal modal-lg" role="dialog" aria-modal="true" id="docsModal">
        <div class="modal-head">
          <div>
            <h3>群文档 · ${escapeHtml(currentRoom()?.name || '')}</h3>
            <p>存放当前群协作的文档，成员执行任务时能看到这些文件，可以直接读取和修改。</p>
          </div>
          <button class="icon-btn" id="modalClose" title="关闭">×</button>
        </div>
        <div class="docs-body">
          <aside class="docs-side">
            <div class="docs-tools">
              <button class="btn primary sm" id="docNew" type="button">＋ 新建文档</button>
              <button class="btn sm" id="docUpload" type="button">上传文件</button>
              <input type="file" id="docFile" hidden>
            </div>
            <div class="docs-list" id="docsList"></div>
          </aside>
          <section class="docs-main" id="docsMain"></section>
        </div>
        <div class="modal-error" id="docError" hidden></div>
      </div>
    </div>`;

  const close = () => { root.innerHTML = ''; $('#docFile')?.remove(); };
  $('#modalClose').addEventListener('click', close);
  $('#modalScrim').addEventListener('click', (event) => {
    if (event.target.id === 'modalScrim') close();
  });

  $('#docNew').addEventListener('click', async () => {
    const name = window.prompt('文档名称（.md 自动作为协作文档）', '协作文档.md');
    if (name === null) return;
    const clean = name.trim();
    if (!clean) return;
    try {
      const result = await api('/api/docs', {
        method: 'POST',
        body: { roomId: state.activeRoomId, name: clean, content: `# ${clean.replace(/\.md$/i, '')}\n\n` },
      });
      state.documents = result.documents || state.documents;
      docsSelectedId = result.doc.id;
      renderDocsCount();
      renderDocsList();
      paintDocEditor();
    } catch (err) {
      showDocError(err.message);
    }
  });

  $('#docUpload').addEventListener('click', () => $('#docFile').click());
  $('#docFile').addEventListener('change', async (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    if (file.size > MAX_UPLOAD) {
      showDocError(`${file.name} 超过 50MB`);
      return;
    }
    try {
      const res = await fetch(`/api/docs/upload?roomId=${encodeURIComponent(state.activeRoomId)}&name=${encodeURIComponent(file.name)}`, {
        method: 'POST',
        headers: { 'Content-Type': file.type || 'application/octet-stream' },
        body: file,
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error(data?.error || `上传失败（${res.status}）`);
      state.documents = data.documents || state.documents;
      docsSelectedId = data.doc.id;
      renderDocsCount();
      renderDocsList();
      paintDocEditor();
      toast('已上传到群文档', 'ok');
    } catch (err) {
      showDocError(err.message);
    }
  });

  renderDocsList();
  paintDocEditor();

  const onKey = (event) => {
    if (event.key === 'Escape') {
      close();
      document.removeEventListener('keydown', onKey);
    }
  };
  document.addEventListener('keydown', onKey);
}

function showDocError(text) {
  const box = $('#docError');
  if (!box) return;
  box.textContent = text;
  box.hidden = false;
  setTimeout(() => { box.hidden = true; }, 3500);
}

function renderDocsList() {
  const list = $('#docsList');
  if (!list) return;
  list.innerHTML = '';
  const docs = state.documents || [];
  if (!docs.length) {
    list.append(el('div', 'docs-empty', '还没有文档。新建协作文档，或上传现有文件。'));
    return;
  }
  for (const doc of docs) {
    const row = el('button', 'docs-row' + (doc.id === docsSelectedId ? ' active' : ''));
    row.type = 'button';
    const icon = doc.kind === 'markdown' ? '📝' : '📎';
    row.append(el('span', 'docs-icon', icon));
    const meta = el('span', 'docs-row-meta');
    meta.append(el('span', 'docs-row-name', doc.name));
    meta.append(el('span', 'docs-row-sub', `${fmtDocTime(doc.updatedAt)} · ${fmtSize(doc.size)}`));
    row.append(meta);
    row.addEventListener('click', () => {
      docsSelectedId = doc.id;
      renderDocsList();
      paintDocEditor();
    });
    list.append(row);
  }
}

async function paintDocEditor() {
  const main = $('#docsMain');
  if (!main) return;
  const doc = (state.documents || []).find((item) => item.id === docsSelectedId);
  main.innerHTML = '';
  if (!doc) {
    main.append(el('div', 'docs-empty', '左侧选择一个文档开始查看或编辑。'));
    return;
  }

  const head = el('div', 'doc-head');
  const name = document.createElement('input');
  name.className = 'doc-name';
  name.value = doc.name;
  head.append(name);
  main.append(head);

  if (doc.kind !== 'markdown') {
    const info = el('div', 'doc-file-info');
    info.append(el('div', 'doc-file-name', doc.name));
    info.append(el('div', 'doc-file-sub', `${fmtSize(doc.size)} · ${fmtDocTime(doc.updatedAt)}`));
    const actions = el('div', 'doc-actions');
    const download = el('a', 'btn sm', '下载');
    download.href = `/api/docs/${encodeURIComponent(doc.id)}/download`;
    download.setAttribute('download', doc.name);
    const del = el('button', 'btn danger sm', '删除');
    del.addEventListener('click', () => deleteDoc(doc));
    actions.append(download, del);
    info.append(actions);
    main.append(info);
    return;
  }

  let content = '';
  try {
    const result = await api(`/api/docs/${encodeURIComponent(doc.id)}`);
    content = result.content || '';
  } catch (err) {
    showDocError(err.message);
  }

  const tabs = el('div', 'doc-tabs');
  const editTab = el('button', 'doc-tab active', '编辑');
  const previewTab = el('button', 'doc-tab', '预览');
  tabs.append(editTab, previewTab);
  main.append(tabs);

  const textarea = document.createElement('textarea');
  textarea.className = 'doc-editor';
  textarea.value = content;
  textarea.spellcheck = false;
  const preview = el('div', 'doc-preview markdown-body');
  preview.hidden = true;
  main.append(textarea, preview);

  editTab.addEventListener('click', () => {
    editTab.classList.add('active');
    previewTab.classList.remove('active');
    textarea.hidden = false;
    preview.hidden = true;
  });
  previewTab.addEventListener('click', () => {
    previewTab.classList.add('active');
    editTab.classList.remove('active');
    textarea.hidden = true;
    preview.hidden = false;
    preview.innerHTML = renderMarkdown(textarea.value);
  });

  const actions = el('div', 'doc-actions');
  const save = el('button', 'btn primary sm', '保存');
  save.addEventListener('click', async () => {
    save.disabled = true;
    try {
      const result = await api(`/api/docs/${encodeURIComponent(doc.id)}`, {
        method: 'PATCH',
        body: { name: name.value.trim() || doc.name, content: textarea.value },
      });
      Object.assign(doc, result.doc || {});
      state.documents = result.documents || state.documents;
      renderDocsList();
      renderDocsCount();
      toast('已保存到群文档', 'ok');
    } catch (err) {
      showDocError(err.message);
    } finally {
      save.disabled = false;
    }
  });
  const del = el('button', 'btn danger sm', '删除');
  del.addEventListener('click', () => deleteDoc(doc));
  actions.append(save, del);
  main.append(actions);
}

async function deleteDoc(doc) {
  if (!window.confirm(`删除文档「${doc.name}」？文件会移到本地回收目录，可手动找回。`)) return;
  try {
    const result = await api(`/api/docs/${encodeURIComponent(doc.id)}`, { method: 'DELETE' });
    state.documents = result.documents || [];
    docsSelectedId = state.documents[0]?.id || '';
    renderDocsCount();
    renderDocsList();
    paintDocEditor();
    toast('文档已移入回收目录', 'ok');
  } catch (err) {
    showDocError(err.message);
  }
}

/* ------------------------------------------------------------------ */
/* 群聊信息：公告 / 工作目录 / 群文件（都按当前群隔离）                  */
/* ------------------------------------------------------------------ */

function openInfoDrawer(tab = 'notice') {
  state.infoOpen = true;
  state.infoTab = tab;
  const drawer = $('#infoDrawer');
  if (!drawer) return;
  drawer.hidden = false;
  document.body.classList.add('info-open');
  renderInfoDrawer();
  if (tab === 'workdir') loadWorkdir();
}

function closeInfoDrawer() {
  state.infoOpen = false;
  const drawer = $('#infoDrawer');
  if (drawer) drawer.hidden = true;
  document.body.classList.remove('info-open');
}

function setInfoTab(tab) {
  state.infoTab = tab;
  if (tab === 'workdir') loadWorkdir();
  renderInfoDrawer();
}

function renderInfoDrawer() {
  if (!state.infoOpen) return;
  const room = currentRoom();
  const name = $('#infoRoomName');
  if (name) {
    name.textContent = room ? `${room.name} · ${room.cwd || state.root || ''}` : '';
    name.title = room?.cwd || '';
  }

  const noticeCount = $('#infoNoticeCount');
  if (noticeCount) noticeCount.textContent = String((state.bulletin || []).length);
  const fileCount = $('#infoFileCount');
  if (fileCount) fileCount.textContent = String((state.documents || []).length);

  for (const btn of document.querySelectorAll('.id-tab')) {
    btn.classList.toggle('active', btn.dataset.tab === state.infoTab);
  }
  const panels = { notice: $('#infoNotice'), workdir: $('#infoWorkdir'), files: $('#infoFiles') };
  for (const [key, node] of Object.entries(panels)) {
    if (node) node.hidden = key !== state.infoTab;
  }

  if (state.infoTab === 'notice') renderNoticePanel();
  if (state.infoTab === 'workdir') renderWorkdirPanel();
  if (state.infoTab === 'files') renderFilesPanel();
}

function fmtNoticeTime(ts) {
  if (!ts) return '';
  const date = new Date(ts);
  const now = new Date();
  const sameDay = date.toDateString() === now.toDateString();
  return sameDay
    ? `今天 ${date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}`
    : `${date.getMonth() + 1}/${date.getDate()} ${date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}`;
}

function renderNoticePanel() {
  const body = $('#infoNotice');
  if (!body) return;
  body.innerHTML = '';
  const list = [...(state.bulletin || [])].sort((a, b) => {
    if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
    return (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0);
  });

  if (!list.length) {
    body.append(el('div', 'id-empty', '这个群还没有公告。\nAgent 完成一轮任务后会自动写入进度，可在这里置顶或清理。'));
    return;
  }

  const stateLabel = { in_progress: '进行中', blocked: '阻塞', done: '完成', open: '待办' };
  for (const item of list) {
    const card = el('div', `notice-card${item.pinned ? ' pinned' : ''}`);
    const head = el('div', 'nc-head');
    if (item.pinned) head.append(el('span', 'nc-pin', '置顶'));
    head.append(el('span', 'nc-author', item.memberName || 'Agent'));
    head.append(el('span', 'nc-time', fmtNoticeTime(item.updatedAt || item.createdAt)));
    card.append(head);

    if (item.task) {
      const task = el('div', 'nc-task');
      task.textContent = `# ${item.task}`;
      card.append(task);
    }

    const text = item.done || item.text || '';
    if (text) card.append(el('div', 'nc-body', text));
    if (item.next) card.append(el('div', 'nc-next', `→ 下一步：${item.next}`));

    const foot = el('div', 'nc-foot');
    if (item.state && stateLabel[item.state]) {
      foot.append(el('span', `b-state b-state-${item.state}`, stateLabel[item.state]));
    }
    const actions = el('div', 'nc-actions');
    const pinBtn = el('button', 'nc-btn', item.pinned ? '取消置顶' : '置顶');
    pinBtn.type = 'button';
    pinBtn.dataset.act = 'pin';
    pinBtn.dataset.id = item.id || '';
    const delBtn = el('button', 'nc-btn danger', '删除');
    delBtn.type = 'button';
    delBtn.dataset.act = 'del';
    delBtn.dataset.id = item.id || '';
    actions.append(pinBtn, delBtn);
    foot.append(actions);
    card.append(foot);
    body.append(card);
  }
}

async function loadWorkdir(force = false) {
  const room = currentRoom();
  if (!room) return;
  if (!force && state.workdir?.roomId === room.id) {
    renderWorkdirPanel();
    return;
  }
  state.workdir = { roomId: room.id, loading: true };
  renderWorkdirPanel();
  try {
    const data = await api(`/api/rooms/${encodeURIComponent(room.id)}/workdir`);
    if (state.activeRoomId !== room.id) return;
    state.workdir = data;
  } catch (err) {
    state.workdir = { roomId: room.id, error: err.message, cwd: room.cwd || '' };
  }
  if (state.infoTab === 'workdir') renderWorkdirPanel();
}

function renderWorkdirPanel() {
  const body = $('#infoWorkdir');
  if (!body) return;
  body.innerHTML = '';
  const room = currentRoom();
  if (!room) return;
  const info = state.workdir?.roomId === room.id ? state.workdir : null;

  if (!info || info.loading) {
    body.append(el('div', 'id-empty', '正在读取工作目录…'));
    return;
  }

  const card = el('div', 'wd-card');
  const top = el('div', 'wd-top');
  const icon = el('div', 'wd-ico');
  icon.innerHTML = '<svg viewBox="0 0 24 24" fill="none" width="17" height="17"><path d="M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2V7z" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/></svg>';
  top.append(icon);

  const meta = el('div');
  meta.style.minWidth = '0';
  const pathNode = el('div', 'wd-path', info.cwd || room.cwd || state.root || '');
  pathNode.title = info.cwd || '';
  meta.append(pathNode);
  const ready = Number(info.ready || 0);
  meta.append(el('div', 'wd-sub', info.error ? `读取失败：${info.error}` : `${ready} 个 CLI 已在此目录就绪`));
  top.append(meta);
  card.append(top);

  const chips = el('div', 'wd-chips');
  const git = info.git;
  if (git?.isRepo) {
    chips.append(el('span', 'wd-chip', git.branch ? `⑂ ${git.branch}` : '⑂ git'));
    const changes = [
      git.modified ? `${git.modified} 修改` : '',
      git.added ? `${git.added} 新增` : '',
      git.deleted ? `${git.deleted} 删除` : '',
      git.untracked ? `${git.untracked} 未跟踪` : '',
    ].filter(Boolean);
    const dirty = changes.length > 0;
    if (dirty) chips.append(el('span', 'wd-chip warn', changes.join(' · ')));
    else if (git.ahead || git.behind) {
      chips.append(el('span', 'wd-chip warn', [git.ahead ? `领先 ${git.ahead}` : '', git.behind ? `落后 ${git.behind}` : ''].filter(Boolean).join(' · ')));
    }
    const synced = !dirty && !git.ahead && !git.behind;
    chips.append(el('span', `wd-chip${synced ? ' ok' : ''}`, synced ? '● 已同步' : '● 有改动'));
  } else if (info.exists === false) {
    chips.append(el('span', 'wd-chip warn', '目录不存在'));
  } else {
    chips.append(el('span', 'wd-chip', '非 git 目录'));
  }
  card.append(chips);

  const actions = el('div', 'wd-actions');
  const copyBtn = el('button', 'btn sm', '复制路径');
  copyBtn.type = 'button';
  copyBtn.dataset.act = 'copy';
  const editBtn = el('button', 'btn sm', '更改目录');
  editBtn.type = 'button';
  editBtn.dataset.act = 'edit';
  const refreshBtn = el('button', 'btn sm', '刷新');
  refreshBtn.type = 'button';
  refreshBtn.dataset.act = 'refresh';
  actions.append(copyBtn, editBtn, refreshBtn);
  card.append(actions);

  card.append(el('div', 'wd-note', '这个目录只属于当前群聊：群内 CLI 在这里执行任务，其他群聊的工作目录互不影响。'));

  const editor = el('div', 'wd-edit');
  editor.id = 'wdEditor';
  editor.hidden = true;
  const input = document.createElement('input');
  input.id = 'wdInput';
  input.value = info.cwd || '';
  input.spellcheck = false;
  input.placeholder = '例如 E:\\AI\\agentChat';
  const save = el('button', 'btn primary sm', '保存');
  save.type = 'button';
  save.dataset.act = 'save';
  const browse = el('button', 'btn sm', '浏览…');
  browse.type = 'button';
  browse.dataset.act = 'browse';
  const cancel = el('button', 'btn sm', '取消');
  cancel.type = 'button';
  cancel.dataset.act = 'cancel';
  editor.append(input, browse, save, cancel);
  card.append(editor);

  body.append(card);
}

function fileKindClass(doc) {
  const name = String(doc.name || '').toLowerCase();
  if (doc.kind === 'markdown' || name.endsWith('.md')) return 'md';
  if (name.endsWith('.log')) return 'log';
  if (/\.(js|ts|json|py|go|rs|java|patch|sh|css|html|yml|yaml)$/.test(name)) return 'code';
  return '';
}

function fileExtLabel(doc) {
  if (doc.kind === 'markdown') return 'MD';
  const ext = String(doc.name || '').split('.').pop();
  return (ext && ext.length <= 4 ? ext : 'FILE').toUpperCase();
}

function renderFilesPanel() {
  const body = $('#infoFiles');
  if (!body) return;
  body.innerHTML = '';
  const docs = state.documents || [];

  const head = el('div', 'files-head');
  head.append(el('span', 'files-title', `${docs.length} 个文件 · 仅当前群可见`));
  const upload = el('button', 'btn sm primary', '上传文件');
  upload.type = 'button';
  upload.dataset.act = 'upload';
  head.append(upload);
  body.append(head);

  if (!docs.length) {
    body.append(el('div', 'id-empty', '这个群还没有共享文件。\n上传的文档与附件都会归到当前群，其他群看不到。'));
    return;
  }

  const list = el('div', 'file-list');
  const sorted = [...docs].sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0));
  for (const doc of sorted) {
    const row = el('button', 'file-row');
    row.type = 'button';
    row.dataset.id = doc.id;
    row.title = doc.kind === 'markdown' ? '打开文档编辑' : '下载文件';
    row.append(el('span', `file-ico ${fileKindClass(doc)}`.trim(), fileExtLabel(doc)));

    const main = el('span', 'file-main');
    main.append(el('span', 'file-name', doc.name));
    const metaParts = [fmtSize(doc.size), doc.createdBy || '我', fmtDocTime(doc.updatedAt || doc.createdAt)];
    main.append(el('span', 'file-meta', metaParts.filter(Boolean).join(' · ')));
    row.append(main);

    const down = el('span', 'file-down', doc.kind === 'markdown' ? '打开' : '下载');
    row.append(down);

    row.addEventListener('click', () => {
      if (doc.kind === 'markdown') openDocsModal(doc.id);
      else window.open(`/api/docs/${encodeURIComponent(doc.id)}/download`, '_blank');
    });
    list.append(row);
  }
  body.append(list);
}

async function pinNotice(id, pinned) {
  try {
    const data = await api(`/api/bulletin/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: { pinned },
    });
    state.bulletin = data.bulletin || state.bulletin;
    renderNoticePanel();
    renderBulletin();
  } catch (err) {
    toast(err.message, 'err');
  }
}

async function deleteNotice(id) {
  if (!window.confirm('删除这条公告？')) return;
  try {
    const data = await api(`/api/bulletin/${encodeURIComponent(id)}`, { method: 'DELETE' });
    state.bulletin = data.bulletin || [];
    if (data.tasks) state.tasks = data.tasks;
    renderNoticePanel();
    renderBulletin();
  } catch (err) {
    toast(err.message, 'err');
  }
}

async function saveWorkdir(pathValue) {
  const room = currentRoom();
  if (!room) return;
  try {
    const result = await api(`/api/rooms/${encodeURIComponent(room.id)}`, {
      method: 'PATCH',
      body: { cwd: pathValue },
    });
    Object.assign(room, result.room || {});
    state.workdir = null;
    toast('工作目录已更新（仅当前群）', 'ok');
    renderRooms();
    await loadWorkdir(true);
  } catch (err) {
    toast(err.message, 'err');
  }
}

async function uploadRoomFiles(fileList) {
  const files = [...(fileList || [])];
  if (!files.length) return;
  const room = currentRoom();
  if (!room) return;
  for (const file of files) {
    if (file.size > MAX_UPLOAD) {
      toast(`${file.name} 超过 50 MB 限制`, 'err');
      continue;
    }
    try {
      const res = await fetch(
        `/api/docs/upload?roomId=${encodeURIComponent(room.id)}&name=${encodeURIComponent(file.name)}&createdBy=${encodeURIComponent('我')}`,
        {
          method: 'POST',
          headers: { 'Content-Type': file.type || 'application/octet-stream' },
          body: file,
        },
      );
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error(data?.error || `上传失败（${res.status}）`);
      if (data.documents) state.documents = data.documents;
    } catch (err) {
      toast(`${file.name}：${err.message}`, 'err');
    }
  }
  $('#infoFileInput').value = '';
  renderFilesPanel();
  renderDocsCount();
  toast('已上传到当前群文件', 'ok');
}

function bindInfoEvents() {
  $('#roomInfoBtn').addEventListener('click', () => {
    if (state.infoOpen) closeInfoDrawer();
    else openInfoDrawer('notice');
  });
  $('#infoClose').addEventListener('click', closeInfoDrawer);

  $('#infoTabs').addEventListener('click', (event) => {
    const tab = event.target.closest('.id-tab')?.dataset.tab;
    if (tab) setInfoTab(tab);
  });

  $('#infoNotice').addEventListener('click', (event) => {
    const btn = event.target.closest('[data-act]');
    if (!btn) return;
    const id = btn.dataset.id;
    if (btn.dataset.act === 'pin') {
      const item = (state.bulletin || []).find((b) => b.id === id);
      pinNotice(id, !item?.pinned);
    } else if (btn.dataset.act === 'del') {
      deleteNotice(id);
    }
  });

  $('#infoFiles').addEventListener('click', (event) => {
    if (event.target.closest('[data-act="upload"]')) $('#infoFileInput').click();
  });
  $('#infoFileInput').addEventListener('change', (event) => uploadRoomFiles(event.target.files));

  $('#infoWorkdir').addEventListener('click', async (event) => {
    const btn = event.target.closest('[data-act]');
    if (!btn) return;
    const act = btn.dataset.act;
    const editor = $('#wdEditor');
    if (act === 'copy') {
      const text = state.workdir?.cwd || currentRoom()?.cwd || '';
      try {
        await navigator.clipboard.writeText(text);
        toast('路径已复制', 'ok');
      } catch {
        showWarn(text);
      }
      return;
    }
    if (act === 'edit') {
      if (editor) {
        editor.hidden = false;
        $('#wdInput')?.focus();
      }
      return;
    }
    if (act === 'cancel') {
      if (editor) editor.hidden = true;
      return;
    }
    if (act === 'browse') {
      const input = $('#wdInput');
      openFolderPicker(input?.value.trim() || state.workdir?.cwd || '', (picked) => {
        if (input) input.value = picked;
      });
      return;
    }
    if (act === 'save') {
      const value = $('#wdInput')?.value.trim() || '';
      if (!value) return toast('请填写目录路径', 'err');
      btn.disabled = true;
      await saveWorkdir(value);
      btn.disabled = false;
      if (editor) editor.hidden = true;
      return;
    }
    if (act === 'refresh') {
      state.workdir = null;
      loadWorkdir(true);
    }
  });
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
        roomId: state.activeRoomId,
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
    const id = btn.dataset.id || '';
    try {
      if (action === 'edit') {
        const current = (state.bulletin || []).find((item) => item.id === id);
        const next = window.prompt('修改公告内容（留空则删除这条）', current?.text || '');
        if (next === null) return;
        const data = await api(`/api/bulletin/${encodeURIComponent(id)}`, {
          method: 'PATCH',
          body: { text: next },
        });
        state.bulletin = data.bulletin || [];
        if (data.tasks) state.tasks = data.tasks;
      } else if (action === 'del') {
        const data = await api(`/api/bulletin/${encodeURIComponent(id)}`, { method: 'DELETE' });
        state.bulletin = data.bulletin || [];
      } else if (action === 'del-task') {
        if (!window.confirm('删除该任务及其全部公告？')) return;
        const data = await api(`/api/tasks/${encodeURIComponent(id)}`, { method: 'DELETE' });
        state.bulletin = data.bulletin || [];
        state.tasks = data.tasks || [];
      } else if (action === 'del-member') {
        if (!window.confirm('删除该成员的全部公告？')) return;
        const data = await api(`/api/bulletin/${encodeURIComponent(id)}`, { method: 'DELETE' });
        state.bulletin = data.bulletin || [];
      } else if (action === 'clear') {
        if (!window.confirm('清空全部群公告？')) return;
        const data = await api('/api/bulletin', { method: 'DELETE' });
        state.bulletin = data.bulletin || [];
        state.tasks = [];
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
  $('#newRoomBtn').addEventListener('click', openRoomModal);
  $('#docsBtn').addEventListener('click', () => openDocsModal());
  $('#roomSearch').addEventListener('input', renderRooms);
  $('#railCliBtn').addEventListener('click', () => {
    $('#detailPanel').classList.add('open');
    closeDetail();
    $('#detectedList')?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  });
  $('#cliCenter')?.addEventListener('click', () => $('#railCliBtn')?.click());
  $('#rolesBtn')?.addEventListener('click', () => openRolesModal());
  bindInfoEvents();
  $('#peopleBack').addEventListener('click', closeDetail);
  $('#attachBtn').addEventListener('click', () => $('#fileInput').click());
  $('#fileInput').addEventListener('change', (event) => uploadFiles(event.target.files));
  $('#wsManageBtn').addEventListener('click', openWorkspaceModal);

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
    if (!window.confirm(`确定清空「${currentRoom()?.name || '当前群聊'}」的全部聊天记录？该群执行中的任务会被停止。`)) return;
    try {
      await api(`/api/clear?roomId=${encodeURIComponent(state.activeRoomId)}`, { method: 'POST' });
      toast('聊天记录已清空', 'ok');
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  $('#panelToggle').addEventListener('click', () => {
    const panel = $('#detailPanel');
    if (window.matchMedia('(max-width: 1180px)').matches) {
      panel.classList.toggle('open');
      return;
    }
    document.body.classList.toggle('no-people');
  });
  $('#detailClose').addEventListener('click', () => {
    if (state.detailOpen) {
      closeDetail();
      return;
    }
    $('#detailPanel').classList.remove('open');
    document.body.classList.add('no-people');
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
      if (state.infoOpen) closeInfoDrawer();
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
    if (meta) meta.setAttribute('content', theme === 'dark' ? '#0A0A0B' : '#f4f4f7');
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
