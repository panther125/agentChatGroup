import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

export const PRESETS = {
  claude: {
    kind: 'claude',
    label: 'Claude Code',
    avatar: 'C',
    color: '#d97757',
    commands: ['claude'],
    permission: 'acceptEdits',
    permissions: [
      { value: 'acceptEdits', label: '自动接受文件编辑（推荐）' },
      { value: 'plan', label: '只读规划' },
      { value: 'bypassPermissions', label: '完全放行（危险）' },
    ],
  },
  codex: {
    kind: 'codex',
    label: 'Codex',
    avatar: 'X',
    color: '#10a37f',
    commands: ['codex'],
    permission: 'workspace-write',
    permissions: [
      { value: 'workspace-write', label: '可写当前工作目录（推荐）' },
      { value: 'read-only', label: '只读' },
      { value: 'danger-full-access', label: '完全放行（危险）' },
    ],
  },
  gemini: {
    kind: 'gemini',
    label: 'Gemini CLI',
    avatar: 'G',
    color: '#4285f4',
    commands: ['gemini'],
    permission: 'auto_edit',
    permissions: [
      { value: 'auto_edit', label: '自动接受编辑（推荐）' },
      { value: 'plan', label: '只读规划' },
      { value: 'default', label: '每次询问（非交互下可能失败）' },
      { value: 'yolo', label: '完全放行（危险）' },
    ],
  },
  qwen: {
    kind: 'qwen',
    label: 'Qwen Code',
    avatar: 'Q',
    color: '#7c3aed',
    commands: ['qwen'],
    permission: 'auto-edit',
    permissions: [
      { value: 'auto-edit', label: '自动接受编辑（推荐）' },
      { value: 'plan', label: '只读规划' },
      { value: 'default', label: '每次询问（非交互下可能失败）' },
      { value: 'auto', label: '安全操作自动放行' },
      { value: 'yolo', label: '完全放行（危险）' },
    ],
  },
  qoder: {
    kind: 'qoder',
    label: 'Qoder',
    avatar: 'Qd',
    color: '#0f766e',
    commands: ['qodercli', 'qoder'],
    permission: 'accept_edits',
    permissions: [
      { value: 'accept_edits', label: '自动接受编辑（推荐）' },
      { value: 'default', label: '每次询问' },
      { value: 'dont_ask', label: '不询问（拒绝未授权操作）' },
      { value: 'auto', label: '自动模式' },
      { value: 'bypass_permissions', label: '完全放行（危险）' },
    ],
  },
  codebuddy: {
    kind: 'codebuddy',
    label: 'CodeBuddy（WorkBuddy）',
    avatar: 'CB',
    color: '#0052d9',
    commands: ['codebuddy', 'cbc', 'codebuddy-code'],
    permission: 'acceptEdits',
    permissions: [
      { value: 'acceptEdits', label: '自动接受编辑（推荐）' },
      { value: 'default', label: '每次询问' },
      { value: 'plan', label: '只读规划' },
      { value: 'auto', label: '自动模式' },
      { value: 'dontAsk', label: '不询问（拒绝未授权操作）' },
      { value: 'bypassPermissions', label: '完全放行（危险）' },
    ],
  },
  opencode: {
    kind: 'opencode',
    label: 'opencode',
    avatar: 'OC',
    color: '#f59e0b',
    commands: ['opencode'],
    permission: 'auto',
    permissions: [
      { value: 'auto', label: '自动放行非显式拒绝的操作（推荐）' },
      { value: '', label: '默认（非交互下可能等待权限）' },
    ],
  },
  deepseek: {
    kind: 'deepseek',
    label: 'DeepSeek',
    avatar: 'DS',
    color: '#4d6bfe',
    commands: ['deepseek'],
    permission: '',
    supportsSession: false,
    permissions: [
      { value: '', label: '单次执行（该 CLI 不支持续聊）' },
    ],
  },
  mimo: {
    kind: 'mimo',
    label: 'MiMo Code',
    avatar: 'MM',
    color: '#e2564b',
    commands: ['mimo'],
    // mimo run 没有权限开关，权限完全跟随它自己的配置
    permission: '',
    permissions: [
      { value: '', label: '默认（由 MiMo 自身配置决定）' },
    ],
  },
};

const WIN_EXT = ['.cmd', '.exe', '.bat', '.ps1'];
const versionCache = new Map();

export function resolveCommand(name) {
  if (!name) return null;
  if (/[\\/]/.test(name)) {
    return fs.existsSync(name) ? name : null;
  }
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const extra = [
    path.join(process.env.USERPROFILE || '', '.local', 'bin'),
    path.join(process.env.APPDATA || '', 'npm'),
  ].filter(Boolean);
  for (const dir of [...dirs, ...extra]) {
    for (const ext of WIN_EXT) {
      const candidate = path.join(dir, name + ext);
      if (fs.existsSync(candidate)) return candidate;
    }
    const bare = path.join(dir, name);
    if (fs.existsSync(bare) && fs.statSync(bare).isFile()) return bare;
  }
  return null;
}

export function getVersion(command) {
  if (!command) return '';
  const cached = versionCache.get(command);
  if (cached && Date.now() - cached.at < 5 * 60_000) return cached.version;
  const result = spawnSync(`"${command}"`, ['--version'], {
    shell: true,
    windowsHide: true,
    timeout: 20_000,
    encoding: 'utf8',
    env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' },
  });
  const raw = `${result.stdout || ''}\n${result.stderr || ''}`.trim();
  const version = raw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0] || '';
  versionCache.set(command, { version, at: Date.now() });
  return version;
}

export function detectAll() {
  return Object.values(PRESETS).map((preset) => {
    let command = null;
    for (const name of preset.commands) {
      command = resolveCommand(name);
      if (command) break;
    }
    return {
      kind: preset.kind,
      label: preset.label,
      avatar: preset.avatar,
      color: preset.color,
      command: command || '',
      version: command ? getVersion(command) : '',
      available: Boolean(command),
      permission: preset.permission,
      permissions: preset.permissions,
    };
  });
}

export function detectCommand(command) {
  const resolved = resolveCommand(command);
  if (!resolved) {
    return { ok: false, error: `未找到命令：${command}` };
  }
  const version = getVersion(resolved);
  return { ok: true, command: resolved, version };
}

/**
 * 在成员还没跑过任务时，从各家 CLI 的配置文件里猜一下默认模型。
 * 只读文件，不启动进程；猜不到就返回空字符串。
 */
const MODEL_FILES = {
  claude: ['.claude.json', '.claude/settings.json'],
  codex: ['.codex/config.toml'],
  gemini: ['.gemini/settings.json'],
  qwen: ['.qwen/settings.json'],
  qoder: ['.qoder/settings.json', '.qoder/config.json'],
  codebuddy: ['.codebuddy/settings.json'],
  opencode: ['.config/opencode/opencode.json', '.local/share/opencode/config.json'],
};

export function readConfiguredModel(kind) {
  const home = process.env.USERPROFILE || process.env.HOME || '';
  if (!home) return '';

  for (const rel of MODEL_FILES[kind] || []) {
    const file = path.join(home, rel);
    let raw = '';
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const json = raw.match(/"(?:model|modelName|defaultModel|modelId)"\s*:\s*"([^"]+)"/i);
    if (json) return json[1];
    const toml = raw.match(/^\s*model\s*=\s*"([^"]+)"/im);
    if (toml) return toml[1];
  }
  return '';
}
