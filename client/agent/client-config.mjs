// 桌面客户端的目录约定：配置在 %LOCALAPPDATA%\bridge-client\config，可变数据在 ...\data。
//
// 刻意跟**程序目录分开**：升级安装包时程序目录整个替换，配置和数据得活下来。
// 便携模式（U 盘绿色版）在 exe 同级放一个 `portable.flag`，所有路径就改到 exe 旁边。
// 算法与桌面壳 main.cjs 的 CLIENT_HOME 一致——两边算岔了，本机服务端的数据就对不上。
//
// （以前这里还有「成为客户端」形态的中继配对、AI 上游、反向控制开关；那条形态已经取消：
// Claude 现在跑在服务端，这台电脑经桌面壳里的设备服务接入，见 desktop/device-agent.cjs。）

import { existsSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import os from 'node:os';

// agent/ 的上一级 = 安装根
export const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function baseDir() {
  if (process.env.BRIDGE_CLIENT_HOME) return path.resolve(process.env.BRIDGE_CLIENT_HOME);
  // 便携模式：数据跟着 exe 走，插哪台电脑都是同一份。
  if (existsSync(path.join(APP_ROOT, 'portable.flag'))) return path.join(APP_ROOT, 'data');
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  return path.join(local, 'bridge-client');
}

export const HOME = baseDir();
export const CONFIG_DIR = path.join(HOME, 'config');
export const DATA_DIR = path.join(HOME, 'data');

/** 本机服务端组件的程序目录（安装包里的 app\；开发时用 BRIDGE_APP_DIR 指向组装好的目录）。 */
export function appDir() {
  return process.env.BRIDGE_APP_DIR || path.join(APP_ROOT, 'app');
}

// 有人用记事本改过 JSON 会带 BOM：JSON.parse 见了 BOM 直接抛，而文件内容看着完全正常。读的时候统一剥掉。
export function parseJsonLoose(text) {
  return JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
}

export function ensureDirs() {
  for (const d of [CONFIG_DIR, DATA_DIR]) mkdirSync(d, { recursive: true });
}
