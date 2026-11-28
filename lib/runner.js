import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { modelArgsFor } from './models.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_TIMEOUT = 10 * 60_000;

/** 把参数安全地交给 cmd.exe（只用于本地配置里的固定参数，聊天内容一律走 stdin） */
function quoteArg(value) {
  const str = String(value ?? '');
  if (str === '' || /[\s"]/.test(str)) {
    return `"${str.replace(/"/g, '\\"')}"`;
  }
  return str;
}

function quoteCommand(command) {
  return /[\s"]/.test(command) ? `"${command.replace(/"/g, '\\"')}"` : `"${command}"`;
}

function tokenizeArgs(input) {
  const tokens = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let match;
  while ((match = re.exec(input || '')) !== null) {
    tokens.push(match[1] ?? match[2] ?? match[3]);
  }
  return tokens;
}

function truncate(text, max = 260) {
  const str = String(text ?? '').replace(/\s+/g, ' ').trim();
  return str.length > max ? `${str.slice(0, max)}…` : str;
}

function summarizeInput(input) {
  if (!input) return '';
  if (typeof input === 'string') return truncate(input);
  const keys = ['command', 'file_path', 'path', 'pattern', 'query', 'url', 'description', 'prompt'];
  for (const key of keys) {
    if (typeof input[key] === 'string' && input[key].trim()) return truncate(input[key]);
  }
  try {
    return truncate(JSON.stringify(input));
  } catch {
    return '';
  }
}

function buildInvocation(member, prompt, cwdOverride) {
  const kind = member.kind || 'custom';
  const requestedCwd = cwdOverride && fs.existsSync(cwdOverride) ? cwdOverride : member.cwd;
  const cwd = requestedCwd && fs.existsSync(requestedCwd) ? requestedCwd : ROOT;
  const args = [];
  const permission = member.permission || '';
  let stdinText = prompt;

  if (kind === 'claude') {
    args.push(
      '-p',
      '--output-format', 'stream-json',
      '--verbose',
      '--include-partial-messages',
    );
    if (permission) args.push('--permission-mode', permission);
    if (member.sessionId) {
      args.push('--resume', member.sessionId);
    } else {
      args.push('--session-id', crypto.randomUUID());
    }
  } else if (kind === 'codex') {
    if (member.sessionId) {
      args.push('exec', 'resume', member.sessionId, '-', '--json', '--skip-git-repo-check');
    } else {
      args.push('exec', '--json', '--skip-git-repo-check', '-C', cwd);
    }
    if (permission) args.push('-s', permission);
  } else if (kind === 'gemini') {
    // -p 需要一个非空占位值，真正的任务内容通过 stdin 追加进去
    args.push('-p', 'Follow the user request from stdin.', '--output-format', 'stream-json', '--skip-trust');
    if (permission) args.push('--approval-mode', permission);
    if (member.sessionId) args.push('--resume', member.sessionId);
    else args.push('--session-id', crypto.randomUUID());
  } else if (kind === 'qwen') {
    args.push('-p', 'Follow the user request from stdin.', '--output-format', 'stream-json', '--include-partial-messages');
    if (permission) args.push('--approval-mode', permission);
    if (member.sessionId) args.push('-r', member.sessionId);
    else args.push('--session-id', crypto.randomUUID());
  } else if (kind === 'qoder') {
    args.push('-p', '-o', 'stream-json');
    if (permission) args.push('--permission-mode', permission);
    if (member.sessionId) args.push('-r', member.sessionId);
    else args.push('--session-id', crypto.randomUUID());
  } else if (kind === 'codebuddy') {
    args.push('-p', '--output-format', 'stream-json', '--include-partial-messages');
    if (permission) args.push('--permission-mode', permission);
    if (member.sessionId) args.push('--resume', member.sessionId);
    else args.push('--session-id', crypto.randomUUID());
  } else if (kind === 'opencode') {
    args.push('run', '--format', 'json', '--dir', cwd);
    if (permission === 'auto') args.push('--auto');
    if (member.sessionId) args.push('-s', member.sessionId);
  } else if (kind === 'mimo') {
    // MiMo Code 与 opencode 同族，但 run 子命令没有 --dir / --auto，目录靠 spawn 的 cwd 继承
    args.push('run', '--format', 'json');
    if (member.sessionId) args.push('-s', member.sessionId);
  } else if (kind === 'deepseek') {
    // deepseek exec 只接受命令行参数，且 cmd 会把换行截断为多个参数，这里压成单行
    args.push('exec', prompt.replace(/\s*\r?\n\s*/g, ' ').slice(0, 7000));
    stdinText = '';
  }

  // 成员可固定一个模型，也可由 /api/send 的 modelOverrides 单次指定（传入的是浅拷贝 member）。
  // 各家 CLI 都用 --model <id>；deepseek 的 prompt 是位置参数，模型参数要插到 exec 之后。
  const modelArgs = modelArgsFor(member);
  let modelTail = [];
  if (modelArgs.length) {
    if (kind === 'deepseek' && args[0] === 'exec') args.splice(1, 0, ...modelArgs);
    else if (kind === 'custom') modelTail = modelArgs;  // 自定义命令要放在脚本路径之后
    else args.push(...modelArgs);
  }

  args.push(...tokenizeArgs(member.extraArgs));
  if (modelTail.length) args.push(...modelTail);

  const env = {
    ...process.env,
    NO_COLOR: '1',
    FORCE_COLOR: '0',
    TERM: 'dumb',
    CI: '1',
    PYTHONIOENCODING: 'utf-8',
    PYTHONUTF8: '1',
  };
  // 避免在 Claude Code 里再嵌套启动 Claude Code 时被拒绝
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_ENTRYPOINT;
  delete env.CLAUDE_CODE_SSE_PORT;

  return {
    command: quoteCommand(member.command),
    args: args.map(quoteArg),
    cwd,
    env,
    stdinText,
  };
}

function createParser(kind, api) {
  let emittedText = false;
  const text = (chunk) => {
    if (!chunk) return;
    emittedText = true;
    api.text(String(chunk));
  };
  const activity = (kindName, label, detail = '') => {
    api.activity({ kind: kindName, label, detail, at: Date.now() });
  };

  if (kind === 'claude' || kind === 'qwen' || kind === 'qoder' || kind === 'codebuddy') {
    return (line) => {
      let ev;
      try { ev = JSON.parse(line); } catch { return; }
      if (ev.session_id) api.session(ev.session_id);
      if (ev.type === 'system') {
        if (ev.model) api.meta({ model: ev.model });
        return;
      }
      if (ev.type === 'stream_event') {
        const e = ev.event || {};
        if (e.type === 'content_block_start' && e.content_block?.type === 'thinking') {
          activity('think', '思考中…');
        }
        if (e.type === 'content_block_delta' && e.delta?.type === 'text_delta') {
          text(e.delta.text);
        }
        return;
      }
      if (ev.type === 'assistant' && Array.isArray(ev.message?.content)) {
        for (const block of ev.message.content) {
          if (block.type === 'text' && !emittedText) text(block.text);
          if (block.type === 'tool_use') {
            activity('tool', `调用工具 ${block.name || ''}`, summarizeInput(block.input));
          }
        }
        if (ev.message?.model) api.meta({ model: ev.message.model });
        return;
      }
      if (ev.type === 'result') {
        if (ev.session_id) api.session(ev.session_id);
        if (ev.is_error) {
          const message = ev.result || ev.api_error || '执行失败';
          text(message);
          api.error(message);
        } else if (!emittedText && ev.result) {
          text(ev.result);
        }
        return;
      }
    };
  }

  if (kind === 'codex') {
    let firstMessage = true;
    return (line) => {
      let ev;
      try { ev = JSON.parse(line); } catch { return; }
      if (ev.type === 'thread.started' && ev.thread_id) api.session(ev.thread_id);
      if (ev.type === 'error') {
        api.error(ev.message || 'Codex 返回错误');
        return;
      }
      if (ev.type === 'turn.failed') {
        api.error(ev.error?.message || 'Codex 执行失败');
        return;
      }
      if ((ev.type === 'item.started' || ev.type === 'item.completed') && ev.item) {
        const item = ev.item;
        if (item.type === 'agent_message' && ev.type === 'item.completed' && item.text) {
          if (!firstMessage) text('\n\n');
          firstMessage = false;
          text(item.text);
        }
        if (item.type === 'reasoning' && ev.type === 'item.completed' && item.text) {
          activity('think', '思考', truncate(item.text, 160));
        }
        if (item.type === 'command_execution') {
          if (ev.type === 'item.started') {
            activity('command', '执行命令', truncate(item.command, 200));
          } else {
            activity('command', `命令完成（exit ${item.exit_code ?? '?'}）`, truncate(item.aggregated_output, 220));
          }
        }
        if (item.type === 'file_change' && ev.type === 'item.completed') {
          const files = (item.changes || []).map((c) => c.path).filter(Boolean).join(', ');
          activity('file', '修改文件', truncate(files || item.path || '', 200));
        }
        if (item.type === 'mcp_tool_call') {
          activity('tool', `MCP ${item.server || ''}${item.tool ? '/' + item.tool : ''}`, '');
        }
        if (item.type === 'web_search') {
          activity('tool', '联网搜索', truncate(item.query, 160));
        }
        if (item.type === 'todo_list' && ev.type === 'item.completed') {
          activity('info', '更新任务清单', '');
        }
        return;
      }
    };
  }

  if (kind === 'gemini') {
    return (line) => {
      let ev;
      try { ev = JSON.parse(line); } catch { return; }
      if (ev.type === 'init') {
        if (ev.session_id) api.session(ev.session_id);
        if (ev.model) api.meta({ model: ev.model });
        return;
      }
      if (ev.type === 'message') {
        const role = ev.role || '';
        if (role === 'user' || role === 'tool') return;
        const content = ev.content;
        if (typeof content === 'string') {
          text(content);
        } else if (Array.isArray(content)) {
          for (const part of content) {
            if (typeof part === 'string') text(part);
            else if (part?.text) text(part.text);
          }
        } else if (content?.text) {
          text(content.text);
        }
        return;
      }
      if (ev.type === 'tool_use') {
        activity('tool', `调用工具 ${ev.tool_name || ev.name || ''}`, summarizeInput(ev.parameters || ev.args));
        return;
      }
      if (ev.type === 'tool_result') {
        activity('tool', `工具完成（${ev.status || 'ok'}）`, truncate(ev.output, 180));
        return;
      }
      if (ev.type === 'error') {
        api.error(ev.message || '执行失败');
        return;
      }
      if (ev.type === 'result') {
        if (ev.error) api.error(typeof ev.error === 'string' ? ev.error : ev.error.message || '执行失败');
        else if (!emittedText && typeof ev.response === 'string') text(ev.response);
        return;
      }
    };
  }

  if (kind === 'opencode' || kind === 'mimo') {
    return (line) => {
      let ev;
      try { ev = JSON.parse(line); } catch { return; }
      if (ev.sessionID) api.session(ev.sessionID);
      const modelId = ev.properties?.info?.modelID || ev.modelID || ev.part?.modelID;
      if (modelId) api.meta({ model: modelId });
      const part = ev.part || {};
      if (ev.type === 'text' && typeof part.text === 'string') {
        text(part.text);
        return;
      }
      if (ev.type === 'reasoning' && typeof part.text === 'string') {
        activity('think', '思考', truncate(part.text, 160));
        return;
      }
      if (ev.type === 'tool') {
        const state = part.state || {};
        const name = part.tool || part.title || '工具';
        if (state.status === 'running') activity('tool', `调用工具 ${name}`, summarizeInput(state.input));
        else if (state.status === 'completed') activity('tool', `工具完成 ${name}`, truncate(state.output, 180));
        return;
      }
      if (ev.type === 'error') {
        api.error(ev.error?.data?.message || ev.error?.message || '执行失败');
      }
    };
  }

  // 自定义命令：把 stdout 当纯文本
  return (line) => {
    text(line + '\n');
  };
}

export class Runner {
  constructor() {
    this.active = new Map();
    this.byMember = new Map();
  }

  isBusy(memberId) {
    return this.byMember.has(memberId);
  }

  isRunning(runId) {
    return this.active.has(runId);
  }

  start({ member, prompt, message, cwdOverride, hooks = {} }) {
    if (this.byMember.has(member.id)) {
      throw new Error(`${member.name} 正在执行中`);
    }
    const invocation = buildInvocation(member, prompt, cwdOverride);
    const run = {
      id: message.id,
      member,
      message,
      startedAt: Date.now(),
      finished: false,
      killed: false,
      timedOut: false,
      text: '',
      stderr: '',
      errorText: '',
      sessionId: member.sessionId || '',
      hooks,
      child: null,
      decoder: new TextDecoder('utf-8'),
      buffer: '',
      invocation: { command: invocation.command, args: invocation.args },
    };

    const api = {
      text: (chunk) => {
        run.text += chunk;
        hooks.onText?.(chunk);
      },
      activity: (activity) => hooks.onActivity?.(activity),
      session: (sessionId) => {
        if (!sessionId || sessionId === run.sessionId) return;
        run.sessionId = sessionId;
        hooks.onSession?.(sessionId);
      },
      meta: (meta) => hooks.onMeta?.(meta),
      error: (message) => {
        run.errorText = message;
        hooks.onError?.(message);
      },
    };
    run.parser = createParser(member.kind || 'custom', api);

    this.active.set(run.id, run);
    this.byMember.set(member.id, run.id);

    if (member.selectedModel) {
      api.activity({
        kind: 'model',
        label: member.modelOverride ? '本次指定模型' : '使用指定模型',
        detail: member.selectedModel,
        at: Date.now(),
      });
    }

    let child;
    try {
      child = spawn(invocation.command, invocation.args, {
        cwd: invocation.cwd,
        shell: true,
        windowsHide: true,
        env: invocation.env,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      this.finish(run, -1, null, err.message);
      return run.id;
    }
    run.child = child;

    child.stdout.on('data', (data) => this.onStdout(run, data));
    child.stderr.on('data', (data) => {
      const chunk = data.toString('utf8');
      run.stderr = (run.stderr + chunk).slice(-12_000);
    });
    child.on('error', (err) => {
      this.finish(run, -1, null, err.message);
    });
    child.on('close', (code) => {
      this.finish(run, code);
    });

    run.timeout = setTimeout(() => {
      run.timedOut = true;
      this.killTree(run);
    }, member.timeoutMs || DEFAULT_TIMEOUT);

    try {
      child.stdin.write(invocation.stdinText, 'utf8');
      child.stdin.end();
    } catch {
      // 进程可能秒退，close 事件会收口
    }

    return run.id;
  }

  onStdout(run, data) {
    run.buffer += run.decoder.decode(data, { stream: true });
    let index;
    while ((index = run.buffer.indexOf('\n')) >= 0) {
      const line = run.buffer.slice(0, index).replace(/\r$/, '').trim();
      run.buffer = run.buffer.slice(index + 1);
      if (line) this.consumeLine(run, line);
    }
  }

  consumeLine(run, line) {
    const plainKinds = new Set(['custom', 'deepseek']);
    if (!line.startsWith('{') && !plainKinds.has(run.member.kind)) {
      // 非 JSON 的进度输出偶尔出现，忽略避免污染回答
      return;
    }
    try {
      run.parser(line);
    } catch (err) {
      run.stderr = (run.stderr + `\n[parse] ${err.message}`).slice(-12_000);
    }
  }

  stop(runId) {
    const run = this.active.get(runId);
    if (!run) return false;
    run.killed = true;
    this.killTree(run);
    return true;
  }

  stopAll() {
    for (const id of [...this.active.keys()]) this.stop(id);
  }

  killTree(run) {
    const child = run.child;
    if (!child || !child.pid) return;
    try {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
    } catch {
      try { child.kill(); } catch { /* ignore */ }
    }
    if (!run.forceTimer) {
      run.forceTimer = setTimeout(() => {
        if (!run.finished) this.finish(run, -1, null, '进程未响应，已强制结束');
      }, 6000);
    }
  }

  finish(run, code, signal, spawnError) {
    if (run.finished) return;
    run.finished = true;
    clearTimeout(run.timeout);
    clearTimeout(run.forceTimer);
    this.active.delete(run.id);
    this.byMember.delete(run.member.id);

    let status = 'done';
    let error = run.errorText || '';
    if (run.killed) {
      status = 'stopped';
      error = error || '已被手动停止';
    } else if (run.timedOut) {
      status = 'error';
      error = '执行超时（10 分钟），已结束进程';
    } else if (spawnError) {
      status = 'error';
      error = spawnError;
    } else if (code !== 0 && !run.text) {
      status = 'error';
      error = error || run.stderr.trim() || `进程退出码 ${code}`;
    } else if (run.errorText && !run.text) {
      status = 'error';
    } else if (run.errorText) {
      status = 'error';
    }

    run.hooks.onEnd?.({
      status,
      error,
      code,
      signal,
      duration: Date.now() - run.startedAt,
      sessionId: run.sessionId,
      stderr: run.stderr,
      text: run.text,
    });
  }
}
