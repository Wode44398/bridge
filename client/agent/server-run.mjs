// 本机服务端启动（安装时勾了「同时在本机装服务端」）：这台电脑就是 bridge 服务端——起一套**完整**的 bridge。
//
//   node agent/server-run.mjs              起服务（没初始化过就按默认值初始化：工作空间 ~\bridge-vault、允许局域网）
//   node agent/server-run.mjs --no-open    桌面壳拉起时用：没初始化过不替用户做主，退出码 2，由壳打开设置向导
//   node agent/server-run.mjs --check      只自检，不起服务
//
// routines、多用户、分享链接、手机接入、公网访问、设备……全部是 bridge 原生行为，由 data\config.json 说了算。
// 这里只做三件事：
//   1. 把可变数据导出程序树（BRIDGE_DATA_ROOT / usersRoot；老安装的 dimensio\.env 还在就交给 bridge）
//   2. 把 config.json 的 bindHost 翻译成 BRIDGE_HOST（局域网开关），anthropicApiKey 翻译成 ANTHROPIC_API_KEY
//   3. 端口上已经有服务时分清是不是自己（S5），然后监管 bridge 子进程
//
// 退出码：0 正常（含「端口上就是这份配置起的 bridge，沿用它」）/ 2 还没初始化（--no-open）/ 3 端口被别的服务占着 /
// 其余 = bridge 自己的退出码（75 = 服务端请求重启，壳立刻拉起）。

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { DATA_DIR, appDir } from './client-config.mjs';
import {
  SERVER_CONFIG_PATH, HARNESS_ENV_PATH, DEFAULT_PORT,
  loadServerConfig, isServerInitialized, initServer, lanAddresses, probePort,
} from './server-setup.mjs';

const arg = (name) => process.argv.includes('--' + name);

/** 服务端 bridge 的环境：只导路径、监听方式与 Claude 的按量 key。 */
export function serverEnv(cfg = loadServerConfig()) {
  const env = { ...process.env };
  // 父进程环境里的 Claude 凭据一律不往下传（老「成为客户端」形态的中继变量、用户自己机器上给别的工具设的 key）：
  // 本机服务端的 Claude 认证只认 config.json——号池（claudeAccounts）或向导里填的 anthropicApiKey。
  for (const k of ['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN']) delete env[k];

  Object.assign(env, {
    BRIDGE_DATA_ROOT: DATA_DIR,
    BRIDGE_HOST: cfg?.bindHost === '127.0.0.1' ? '127.0.0.1' : '0.0.0.0',
    HARNESS_PORT: String(Number(process.env.BRIDGE_SERVER_HARNESS_PORT || 8799)),
    // SDK 内置 claude.exe 的自更新历史上把 binary 改名致全线故障，服务端同样禁。
    DISABLE_AUTOUPDATER: '1',
  });
  // dimensio 扩展默认就读 <数据根>\dimensio\.env；老向导写的那份在，就显式指过去（与以前一致）
  if (existsSync(HARNESS_ENV_PATH)) env.HARNESS_ENV_FILE = HARNESS_ENV_PATH;
  const apiKey = String(cfg?.anthropicApiKey || '').trim();
  if (apiKey) env.ANTHROPIC_API_KEY = apiKey;
  if (process.env.BRIDGE_SERVER_PORT) env.PORT = String(Number(process.env.BRIDGE_SERVER_PORT));
  return env;
}

async function main() {
  if (arg('banner')) {
    console.log('');
    console.log('  bridge 服务端控制台模式（Ctrl+C 停止）');
    console.log('');
  }

  const app = appDir();
  if (!existsSync(path.join(app, 'src', 'server.mjs'))) {
    console.error('\n  ✗ 找不到 bridge 程序目录：' + app);
    console.error('    开发时用 BRIDGE_APP_DIR 指向组装好的程序目录。\n');
    process.exitCode = 1;
    return;
  }

  if (!isServerInitialized()) {
    // 桌面壳拉起（--no-open）却还没初始化：多半是设置向导里写配置失败后点了「重试」。以前这里会按默认值悄悄初始化，
    // 把用户在向导里填的工作空间、端口全丢掉（S7）。现在退出码 2，壳据此回到设置向导。
    if (arg('no-open')) {
      console.error('\n  ✗ 本机服务端还没完成设置（' + SERVER_CONFIG_PATH + '）：请在设置向导里完成。\n');
      process.exitCode = 2;
      return;
    }
    // 纯命令行 / 无人值守：按默认值初始化——工作空间 ~\bridge-vault、允许局域网、令牌自动生成。
    console.log('\n  首次启动：按默认值初始化服务端（改配置： ' + SERVER_CONFIG_PATH + '）');
    try { initServer({}); } catch (error) {
      console.error('\n  ✗ 初始化失败：' + (error?.message || error) + '\n');
      process.exitCode = 1;
      return;
    }
  }
  const cfg = loadServerConfig();
  const port = Number(process.env.BRIDGE_SERVER_PORT || cfg.port || DEFAULT_PORT);
  const url = `http://127.0.0.1:${port}/`;

  if (arg('check')) {
    console.log('\n  自检通过：程序目录与配置就绪');
    console.log('    配置  ' + SERVER_CONFIG_PATH);
    console.log('    监听  ' + (cfg.bindHost === '127.0.0.1' ? '仅本机' : '0.0.0.0（局域网可达）'));
    return;
  }

  // 端口上已经有服务：是这份配置起的 bridge（上一个壳留下的实例）就沿用，别再起第二个抢同一份数据目录；
  // 是别的 bridge / 别的程序就明说，别把别人的服务当成自己（S5）。
  const owner = await probePort({ port, token: String(cfg.token || ''), host: cfg.bindHost === '127.0.0.1' ? '127.0.0.1' : '0.0.0.0' });
  if (owner.status === 'self') {
    console.log('\n  bridge 服务端已在运行：' + url + '\n');
    return;
  }
  if (owner.status !== 'free') {
    console.error('\n  ✗ 端口 ' + port + ' 已被' + (owner.status === 'bridge' ? '另一套 bridge ' : '别的程序') + '占用'
      + '：在设置向导里换个端口（或改 ' + SERVER_CONFIG_PATH + ' 的 port）。\n');
    process.exitCode = 3;
    return;
  }

  const child = spawn(process.execPath, [path.join('src', 'server.mjs')], {
    cwd: app,
    env: serverEnv(cfg),
    stdio: ['ignore', 'inherit', 'inherit'],
    windowsHide: true,
  });

  console.log('\n  bridge 服务端起来了');
  console.log('    本机    ' + url);
  if (cfg.bindHost !== '127.0.0.1') for (const ip of lanAddresses()) console.log('    局域网  http://' + ip.address + ':' + port + '/');
  // 完整令牌不进日志（壳把这里的输出写进 desktop.log）：只给前 4 位对号，完整值看配置文件
  console.log('    令牌    ' + String(cfg.token || '').slice(0, 4) + '…（完整值见配置文件）');
  console.log('    配置    ' + SERVER_CONFIG_PATH + '\n');

  const stop = () => { try { child.kill(); } catch {} };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  child.on('exit', (code) => {
    console.log('\n  bridge 退出，代码 ' + code);
    process.exitCode = code ?? 0;
  });
}

// 顶层直跑（桌面壳 spawn 它）。只 import 函数不启动的需求请用 server-setup.mjs，别 import 这个入口文件。
await main();
