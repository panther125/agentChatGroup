/**
 * 成员模型选择：候选目录、ID 校验、CLI 参数构造、从本机 CLI 拉取可用模型。
 *
 * 本机 8 个 CLI 的 --help 实测结果（2026-11）：
 *   claude / codebuddy ...... --model <model>
 *   codex / gemini / qwen / qoder / opencode ... -m, --model <model>
 *   deepseek ................ 顶层 --model <MODEL>
 * 因此统一使用 `--model <id>`；个别 CLI 若参数不同，可在成员里用 modelArg 模板覆盖。
 */
import { spawn } from 'node:child_process';

export const DEFAULT_MODEL_FLAG = '--model';
const MAX_MODEL_ID = 120;
const MAX_LISTED_MODELS = 400;

/**
 * 静态候选。value 必须是 CLI 能接受的模型 ID；label 只是给人看的说明。
 * 允许在界面里自由输入任意 ID，这里只是把常见的先列出来。
 */
export const MODEL_CATALOG = {
  claude: {
    hint: '支持 sonnet / opus / haiku 等别名，也可以填完整模型名。',
    listable: false,
    options: [
      { value: 'sonnet', label: 'Sonnet（最新别名）' },
      { value: 'opus', label: 'Opus（最新别名）' },
      { value: 'haiku', label: 'Haiku（最新别名）' },
      { value: 'claude-sonnet-4-5-20250929', label: 'Claude Sonnet 4.5（完整 ID）' },
      { value: 'claude-opus-4-1-20250805', label: 'Claude Opus 4.1（完整 ID）' },
      { value: 'claude-haiku-4-5-20251001', label: 'Claude Haiku 4.5（完整 ID）' },
    ],
  },
  codex: {
    hint: 'Codex 用 -m / --model 指定模型，例如 gpt-5-codex、o3。',
    listable: false,
    options: [
      { value: 'gpt-5-codex', label: 'GPT-5 Codex' },
      { value: 'gpt-5', label: 'GPT-5' },
      { value: 'o3', label: 'o3' },
      { value: 'o4-mini', label: 'o4-mini' },
      { value: 'gpt-4.1', label: 'GPT-4.1' },
    ],
  },
  gemini: {
    hint: 'Gemini CLI 用 -m / --model 指定模型。',
    listable: false,
    options: [
      { value: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro' },
      { value: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash' },
      { value: 'gemini-2.5-flash-lite', label: 'Gemini 2.5 Flash Lite' },
      { value: 'gemini-3-pro-preview', label: 'Gemini 3 Pro Preview' },
    ],
  },
  qwen: {
    hint: 'Qwen Code 用 -m / --model 指定模型。',
    listable: false,
    options: [
      { value: 'qwen3-coder-plus', label: 'Qwen3 Coder Plus' },
      { value: 'qwen3-coder-flash', label: 'Qwen3 Coder Flash' },
      { value: 'qwen-plus', label: 'Qwen Plus' },
      { value: 'qwen-max', label: 'Qwen Max' },
      { value: 'qwen3-235b-a22b', label: 'Qwen3 235B' },
    ],
  },
  qoder: {
    hint: 'Qoder 的模型名来自 --list-models；点「从 CLI 获取」可拉取最新列表。',
    listable: true,
    listArgs: ['--list-models'],
    options: [
      { value: 'Auto', label: 'Auto（自动）' },
      { value: 'Ultimate', label: 'Ultimate' },
      { value: 'Fast', label: 'Fast' },
      { value: 'Efficient', label: 'Efficient' },
      { value: 'Qwen4-Max-Preview', label: 'Qwen4 Max Preview' },
      { value: 'GLM-5.3', label: 'GLM-5.3' },
      { value: 'DeepSeek-V4-Pro', label: 'DeepSeek V4 Pro' },
    ],
  },
  codebuddy: {
    hint: 'CodeBuddy 只接受 --model（不支持 -m）；下面的 ID 来自本机 CLI --help。',
    listable: false,
    options: [
      { value: 'fast-model', label: 'fast-model（快速）' },
      { value: 'balanced-model', label: 'balanced-model（均衡）' },
      { value: 'deep-model', label: 'deep-model（深度）' },
      { value: 'hy4free', label: 'hy4free（混元 4 免费）' },
      { value: 'hy4std', label: 'hy4std（混元 4 标准）' },
      { value: 'deepseek-v4.1-flash', label: 'deepseek-v4.1-flash' },
      { value: 'deepseek-v4-pro', label: 'deepseek-v4-pro' },
      { value: 'glm-5.3', label: 'glm-5.3' },
      { value: 'glm-5.3-flash', label: 'glm-5.3-flash' },
      { value: 'kimi-k3.1-pro', label: 'kimi-k3.1-pro' },
      { value: 'minimax-m3.1-flash', label: 'minimax-m3.1-flash' },
      { value: 'step-5-preview', label: 'step-5-preview' },
    ],
  },
  opencode: {
    hint: 'opencode 要求 provider/model 格式；点「从 CLI 获取」可拉取全部可用模型。',
    listable: true,
    listArgs: ['models'],
    options: [
      { value: 'opencode/beam-free', label: 'opencode/beam-free' },
      { value: 'opencode/big-pickle', label: 'opencode/big-pickle' },
      { value: 'opencode/minimax-m3.1-flash-free', label: 'opencode/minimax-m3.1-flash-free' },
      { value: 'anthropic/claude-sonnet-4-5', label: 'anthropic/claude-sonnet-4-5' },
      { value: 'openai/gpt-5', label: 'openai/gpt-5' },
    ],
  },
  deepseek: {
    hint: 'DeepSeek CLI 的 exec 子命令可能不接受模型参数；如不生效，请用「附加参数」手动指定。',
    listable: true,
    listArgs: ['model', 'list'],
    options: [
      { value: 'deepseek-v4-pro', label: 'deepseek-v4-pro' },
      { value: 'deepseek-v4-flash', label: 'deepseek-v4-flash' },
      { value: 'gpt-4.1', label: 'gpt-4.1（openai）' },
    ],
  },
  mimo: {
    hint: 'MiMo Code 要求 provider/model 格式；点「从 CLI 获取」拉取本机可用模型。',
    listable: true,
    listArgs: ['models'],
    options: [
      { value: 'opencode/claude-sonnet-5', label: 'opencode/claude-sonnet-5' },
      { value: 'opencode/claude-opus-4-7', label: 'opencode/claude-opus-4-7' },
      { value: 'opencode/gemini-3.5-flash', label: 'opencode/gemini-3.5-flash' },
      { value: 'opencode/deepseek-v4-pro', label: 'opencode/deepseek-v4-pro' },
    ],
  },
  custom: {
    // 自定义命令经常是 `node script.js`，盲目加 --model 会被解释器当成非法选项。
    hint: '自定义命令默认不追加模型参数；如需传给脚本，请在「模型参数模板」里填写，例如 {model} 或 --model {model}。',
    listable: false,
    autoFlag: false,
    options: [],
  },
};

/** 模型 ID 只允许安全字符，避免把聊天内容拼进命令行时被 cmd 解释。 */
export function isValidModelId(value) {
  const id = String(value ?? '').trim();
  if (!id || id.length > MAX_MODEL_ID) return false;
  return /^[A-Za-z0-9][A-Za-z0-9._:/@+\-]*$/.test(id);
}

export function normalizeModelId(value) {
  const id = String(value ?? '').trim();
  return isValidModelId(id) ? id : '';
}

/** 模型参数模板：默认 `--model {model}`，高级用户可写 `-m {model}`、`--model={model}` 等。 */
export function normalizeModelArg(value) {
  const template = String(value ?? '').trim().slice(0, 120);
  if (!template) return '';
  if (!template.includes('{model}')) return '';
  if (/[\r\n;&|^<>`$]/.test(template)) return '';
  return template;
}

export function tokenizeArgs(input) {
  const tokens = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let match;
  while ((match = re.exec(input || '')) !== null) {
    tokens.push(match[1] ?? match[2] ?? match[3]);
  }
  return tokens;
}

/**
 * 计算本次执行要追加的模型参数。
 * override 优先于成员固定模型；空字符串 = 跟随 CLI 默认配置，不追加任何参数。
 * extraArgs 里已经手写过模型参数时跳过自动注入，避免重复。
 */
export function modelArgsFor(member, overrideModel = undefined) {
  const model = normalizeModelId(overrideModel === undefined ? member?.selectedModel : overrideModel);
  if (!model) return [];
  // 只看独立的参数 token，不能拿整串做子串匹配：
  // 工作目录/脚本路径里出现 `-model`（例如 agentchat-model-qa）时会误判成已手写过模型参数。
  const extraTokens = tokenizeArgs(member?.extraArgs);
  if (extraTokens.some((token) => /^(?:--model(?:=|$)|-m$)/i.test(token))) return [];

  const catalog = MODEL_CATALOG[member?.kind || 'custom'] || MODEL_CATALOG.custom;
  const template = normalizeModelArg(member?.modelArg) ||
    (catalog.autoFlag === false ? '' : `${DEFAULT_MODEL_FLAG} {model}`);
  if (!template) return [];
  return tokenizeArgs(template.replaceAll('{model}', model));
}

/** 汇总某个 kind 的可选模型：静态候选 + 本机历史上真实用过的模型 + 动态拉取结果。 */
export function catalogFor(kind, known = [], detected = []) {
  const base = MODEL_CATALOG[kind] || MODEL_CATALOG.custom;
  const seen = new Set();
  const options = [];
  const push = (value, label, source) => {
    const id = normalizeModelId(value);
    if (!id || seen.has(id.toLowerCase())) return;
    seen.add(id.toLowerCase());
    options.push({ value: id, label: label || id, source });
  };

  for (const item of base.options) push(item.value, item.label, 'preset');
  for (const id of detected) push(id, id, 'cli');
  for (const id of known) push(id, id, 'used');

  return {
    kind,
    flag: DEFAULT_MODEL_FLAG,
    hint: base.hint,
    listable: Boolean(base.listable),
    options,
  };
}

/** 解析各家 CLI 的「列出模型」输出；只保留看起来像模型 ID 的 token。 */
export function parseModelList(kind, raw) {
  const lines = String(raw || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const skip = new Set(['model', 'models', 'available models', 'model id', 'modelid', 'name']);
  const found = [];
  for (const line of lines) {
    // deepseek: `model-id (provider)`；其余通常一行一个 ID（qoder 有 MODEL 表头）
    const token = line.split(/\s+/)[0].replace(/[,;]+$/, '');
    if (skip.has(token.toLowerCase())) continue;
    if (!isValidModelId(token)) continue;
    found.push(token);
    if (found.length >= MAX_LISTED_MODELS) break;
  }
  return [...new Set(found)];
}

/** 主动执行 CLI 的 list 命令，限时 12 秒；失败返回 error，不影响手动输入。 */
export function listModelsFromCli(kind, command) {
  return new Promise((resolve) => {
    const preset = MODEL_CATALOG[kind];
    if (!preset?.listable || !command) {
      resolve({ ok: false, models: [], error: '该 CLI 没有可用的模型列表命令，请手动输入模型 ID' });
      return;
    }

    const args = preset.listArgs || [];
    const quoted = /[\s"]/.test(command) ? `"${String(command).replace(/"/g, '\\"')}"` : `"${command}"`;
    let raw = '';
    let settled = false;
    let timer = null;
    const finish = (payload) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(payload);
    };

    let child;
    try {
      child = spawn(quoted, args, {
        shell: true,
        windowsHide: true,
        env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0', CI: '1', TERM: 'dumb' },
      });
    } catch (err) {
      finish({ ok: false, models: [], error: err.message });
      return;
    }

    timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      const models = parseModelList(kind, raw);
      finish(models.length
        ? { ok: true, models, truncated: true }
        : { ok: false, models: [], error: '拉取超时，请手动输入模型 ID' });
    }, 12_000);

    child.stdout?.on('data', (chunk) => { raw += String(chunk); });
    child.stderr?.on('data', (chunk) => { raw += String(chunk); });
    child.on('error', (err) => finish({ ok: false, models: [], error: err.message }));
    child.on('close', () => {
      const models = parseModelList(kind, raw);
      finish(models.length
        ? { ok: true, models, truncated: false }
        : { ok: false, models: [], error: '没有解析到模型，请手动输入模型 ID' });
    });
  });
}
