#!/usr/bin/env node
/**
 * 用 Cloudflare 临时隧道把本机群聊映射成一个公网 https 域名。
 *
 * 用法：
 *   1. 先带口令启动服务：set AGENTCHAT_TOKEN=xxx && npm start
 *   2. 再运行：npm run tunnel
 *
 * 隧道只转发到 127.0.0.1，服务本身不对外监听；口令是唯一入口凭证。
 */
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PORT) || 4319;
const LOCAL = `http://127.0.0.1:${PORT}`;
const BIN = path.join(ROOT, 'data', 'bin', 'cloudflared.exe');
const TOKEN = String(process.env.AGENTCHAT_TOKEN || '').trim();

function die(message) {
  console.error(`\n  ${message}\n`);
  process.exit(1);
}

if (!TOKEN) {
  die(
    '请先设置访问口令再启动（口令是远程访问的唯一凭证）：\n' +
      '  set AGENTCHAT_TOKEN=自己定一个长口令 && npm start\n' +
      '  然后另开一个终端：set AGENTCHAT_TOKEN=同一个口令 && npm run tunnel',
  );
}

if (!fs.existsSync(BIN)) {
  die(`找不到 cloudflared：${BIN}\n请先把它下载到该路径。`);
}

async function checkLocal() {
  let res;
  try {
    res = await fetch(`${LOCAL}/api/bootstrap?token=${encodeURIComponent(TOKEN)}`, { redirect: 'manual' });
  } catch {
    die(`连不上本地服务 ${LOCAL}，请先在另一个终端运行 npm start`);
  }
  if (res.status === 401) {
    die('本地服务没有开启口令保护，请用同样的 AGENTCHAT_TOKEN 重启服务：\n  set AGENTCHAT_TOKEN=' + TOKEN + ' && npm start');
  }
}

await checkLocal();
console.log(`\n  本地服务: ${LOCAL}`);
console.log('  正在建立 Cloudflare 临时隧道…\n');

const child = spawn(BIN, ['tunnel', '--url', LOCAL, '--no-autoupdate'], {
  windowsHide: true,
  stdio: ['ignore', 'pipe', 'pipe'],
});

let announced = false;

function scan(text) {
  const match = text.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
  if (!match || announced) return;
  announced = true;
  const base = match[0];
  console.log('\n  ============================================================');
  console.log('   远程地址已就绪（把这个链接发给自己就能远程打开）：');
  console.log(`\n   ${base}/?token=${encodeURIComponent(TOKEN)}\n`);
  console.log(`   不带口令的访问会返回 401；换一次隧道域名就会变。`);
  console.log('   按 Ctrl+C 关闭隧道。');
  console.log('  ============================================================\n');
}

child.stdout.setEncoding('utf8');
child.stdout.on('data', (chunk) => scan(chunk));
child.stderr.setEncoding('utf8');
child.stderr.on('data', (chunk) => {
  scan(chunk);
  if (process.env.TUNNEL_DEBUG === '1') process.stderr.write(chunk);
});

child.on('exit', (code) => {
  if (!announced) {
    die(`cloudflared 已退出（code ${code}），可能是网络无法访问 Cloudflare。设置 TUNNEL_DEBUG=1 查看详细日志。`);
  }
  process.exit(code ?? 0);
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    try { child.kill(); } catch { /* ignore */ }
    process.exit(0);
  });
}
