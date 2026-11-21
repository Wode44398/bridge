#!/usr/bin/env node
// 主机侧远程操作 CLI——在 bridge 服务端所在的机器上直接驱动已登记的设备（桌面客户端）。
// 与 bridge 里 Claude 的 mcp__device__* 工具走同一条设备通道：bridge 的 /control/* + 主机密钥（本机直连）。
// 供不在 bridge 会话里的 agent（如桌面版 Claude Code）使用；截图落盘成文件再用 Read 看。
//
//   node rc.mjs devices
//   node rc.mjs revoke <设备名|id>             吊销（当场掐断设备通道）
//   node rc.mjs delete <设备名|id>             吊销并从列表删除
//   node rc.mjs <设备名|id> <op> ['{json参数}'] [--out 截图.jpg] [--timeout 毫秒]
//     op：sysinfo | shell | fs.read | fs.write | fs.list | fs.glob | fs.delete | desktop | browser
//     例：node rc.mjs MOONLIGHT shell '{"command":"Get-Process | select -first 5"}'
//         node rc.mjs MOONLIGHT desktop '{"action":"screenshot"}' --out shot.jpg
//   参数也可以用 @文件 传（避免 shell 引号）：node rc.mjs PC shell @cmd.json
//
// 环境变量：BRIDGE_CONFIG = bridge 的 config.json（读 remotePcSecret 与端口）；BRIDGE_LOCAL = 覆盖 bridge 地址。
// （原先这些接口在独立中继 8795 上；中继已并进 bridge，路径与语义不变。）

import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const BRIDGE_CONFIG = process.env.BRIDGE_CONFIG || 'C:\\Users\\you\\claude-bridge\\config.json';

function bridgeConfig() {
  return JSON.parse(readFileSync(BRIDGE_CONFIG, 'utf8').replace(/^\uFEFF/, ''));
}

function base() {
  if (process.env.BRIDGE_LOCAL) return process.env.BRIDGE_LOCAL.replace(/\/+$/, '');
  return 'http://127.0.0.1:' + Number(bridgeConfig().port || 8787);
}

function secret() {
  const cfg = bridgeConfig();
  if (!cfg.remotePcSecret) throw new Error('config.json 里没有 remotePcSecret（bridge 启动一次、开着设备通道就会生成）');
  return cfg.remotePcSecret;
}

async function call(pathname, body, timeoutMs = 30_000) {
  const res = await fetch(base() + pathname, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: 'Bearer ' + secret(), ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const j = await res.json().catch(() => ({ error: 'HTTP ' + res.status }));
  if (!res.ok) throw new Error(j.error || 'HTTP ' + res.status);
  return j;
}

async function devices() { return (await call('/control/devices')).devices || []; }

async function resolve(target) {
  const list = await devices();
  const hit = list.find((d) => d.id === target) || list.find((d) => d.name === target)
    || list.filter((d) => String(d.name).includes(target)).sort((a, b) => Number(!!b.online) - Number(!!a.online))[0];
  if (!hit) throw new Error('找不到设备：' + target + '（node rc.mjs devices 看列表）');
  return hit;
}

function parseArgs(raw) {
  if (!raw) return {};
  const text = raw.startsWith('@') ? readFileSync(raw.slice(1), 'utf8').replace(/^\uFEFF/, '') : raw;
  return JSON.parse(text);
}

async function main() {
  const argv = process.argv.slice(2);
  const flag = (name) => { const i = argv.indexOf(name); if (i < 0) return undefined; const v = argv[i + 1]; argv.splice(i, 2); return v; };
  const out = flag('--out');
  const timeout = Number(flag('--timeout')) || 0;
  const [cmd, a1, a2] = argv;

  if (!cmd || cmd === 'devices') {
    for (const d of await devices()) {
      const c = d.client || {};
      console.log(`${d.online ? '● 在线' : '○ 离线'}  ${d.name}  id=${d.id}  ${c.version || '版本未上报'}${c.desktop ? '  桌面可控' : ''}${c.os ? '  ' + c.os : ''}`);
    }
    return;
  }
  if (cmd === 'revoke' || cmd === 'delete') {
    const d = await resolve(a1 || '');
    console.log(JSON.stringify(await call('/control/device', { id: d.id, action: cmd })));
    return;
  }

  const d = await resolve(cmd);
  const op = a1;
  if (!op) throw new Error('缺 op');
  const args = parseArgs(a2);
  const slow = op === 'desktop' && ['screenshot', 'uia_tree', 'launch'].includes(args.action);
  const to = Math.min(300_000, timeout || (op === 'shell' ? Math.min(300_000, Number(args.timeoutMs) || 120_000) : slow ? 30_000 : 60_000));
  if (op === 'shell' && !args.timeoutMs) args.timeoutMs = to;
  const j = await call('/control/dispatch', { deviceId: d.id, op, args, timeoutMs: to }, to + 10_000);
  if (j.ok === false) { console.error('失败：' + j.error); process.exitCode = 1; return; }
  const r = j.result;
  if (r && r.image) {
    const file = path.resolve(out || `rc-shot-${Date.now()}.jpg`);
    writeFileSync(file, Buffer.from(r.image, 'base64'));
    delete r.image;
    const w = r.fw || r.w, h = r.fh || r.h;
    console.log(`截图已存 ${file}  ${w}×${h}（点击坐标用该图内像素）`);
    return;
  }
  if (op === 'shell') {
    console.log(`退出码 ${r.exitCode}${r.clipped ? '（输出已截断）' : ''}${r.timedOut ? '（超时）' : ''}  cwd=${r.cwd}`);
    if (r.stdout) console.log(r.stdout.replace(/\s+$/, ''));
    if (r.stderr) console.log('[stderr]\n' + r.stderr.replace(/\s+$/, ''));
    return;
  }
  console.log(JSON.stringify(r, null, 2));
}

main().catch((e) => { console.error('错误：' + (e && e.message || e)); process.exitCode = 1; });
