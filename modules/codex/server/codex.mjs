// Drive Codex through one long-lived `codex app-server` process.
//
// The old bridge spawned `codex exec --json` for every turn. That preserved
// Codex threads, but paid process/bootstrap/MCP discovery cost on every message.
// App Server is the protocol used by rich Codex clients: one resident process
// owns many threads and emits structured JSON-RPC notifications for each turn.
//
// Protocol verified against the installed Codex 0.153.3 generated schema:
//   initialize -> initialized
//   thread/start | thread/resume
//   turn/start -> item/* deltas -> turn/completed
//   turn/interrupt for cancellation

import { spawn } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import { PORT } from '@bridge/core/config/index.mjs';
import { normalizeContextUsage, normalizeRateLimits } from './codex-usage.mjs';
import { mintBrowserCap, bindBrowserCap, revokeBrowserCap } from './runtime/codex-browser-caps.mjs';
import { devicesEnabled } from '@bridge/core/runtime/devices.mjs';
import { ensureHostSecret } from '@bridge/core/runtime/host-secret.mjs';
import { whichSync } from '@bridge/core/runtime/which.mjs';
import { CORE_REGISTER_URL } from '@bridge/core/modules/core-resolve.mjs';

const CODEX_BROWSER_SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'mcp', 'codex-browser-server.mjs');
const CODEX_LOCAL_PC_SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'mcp', 'codex-local-pc-server.mjs');

// ── Binary resolution ──────────────────────────────────────────────────────
// On Windows, prefer a native executable. The desktop app updates into hashed
// directories, so select the newest executable rather than caching a stale hash
// from config. CODEX_BIN always wins.
let _resolved = null;

function findExeIn(dir, depth = 3) {
  if (depth < 0) return null;
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return null; }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isFile() && /^codex.*\.exe$/i.test(entry.name)) return full;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const hit = findExeIn(path.join(dir, entry.name), depth - 1);
    if (hit) return hit;
  }
  return null;
}

function findNewestExeIn(dir, depth = 3) {
  const hits = [];
  const walk = (at, left) => {
    if (left < 0) return;
    let entries;
    try { entries = readdirSync(at, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = path.join(at, entry.name);
      if (entry.isFile() && /^codex\.exe$/i.test(entry.name)) {
        try { hits.push({ full, mtime: statSync(full).mtimeMs }); } catch {}
      }
    }
    for (const entry of entries) {
      if (entry.isDirectory()) walk(path.join(at, entry.name), left - 1);
    }
  };
  walk(dir, depth);
  hits.sort((a, b) => b.mtime - a.mtime);
  return hits[0]?.full || null;
}

function resolveCodex() {
  if (!_resolved) _resolved = locateCodex();
  return _resolved;
}

// 离线扩展包自带的 Codex（<扩展目录>/bin/codex.exe 及其辅助程序、rg.exe）——客户端机器上没装 Codex 也能跑。
export const BUNDLED_CODEX_DIR = fileURLToPath(new URL('../bin/', import.meta.url));
const bundledCodex = () => {
  const f = path.join(BUNDLED_CODEX_DIR, process.platform === 'win32' ? 'codex.exe' : 'codex');
  return existsSync(f) ? f : null;
};

// 纯查找、不缓存：resolveCodex 的本体，也给「装没装」探测用（codexInstalled）。
// 顺序：CODEX_BIN（显式指定）> 扩展包自带 > 本机装的 Codex 桌面版 / 插件 / npm 全局。
function locateCodex() {
  const override = process.env.CODEX_BIN;
  if (override && existsSync(override)) return { file: override, viaShell: /\.(cmd|bat)$/i.test(override) };
  const bundled = bundledCodex();
  if (bundled) return { file: bundled, viaShell: false };
  if (process.platform !== 'win32') return { file: 'codex', viaShell: false };

  const localapp = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  let exe = findNewestExeIn(path.join(localapp, 'OpenAI', 'Codex', 'bin'), 2)
    || findNewestExeIn(path.join(os.homedir(), '.codex', 'plugins', '.plugin-appserver'), 1);
  if (exe) return { file: exe, viaShell: false };

  const appdata = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  const scope = path.join(appdata, 'npm', 'node_modules', '@openai');
  try {
    for (const entry of readdirSync(scope, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      exe = findExeIn(path.join(scope, entry.name));
      if (exe) break;
    }
  } catch {}
  if (exe) return { file: exe, viaShell: false };

  const cmd = path.join(appdata, 'npm', 'codex.cmd');
  if (existsSync(cmd)) return { file: cmd, viaShell: true };
  return { file: 'codex', viaShell: true };
}

// 这台机器装没装 Codex CLI（agent 开关的「能跑」判据）。不 spawn；解析出绝对路径就看文件在不在，
// 裸名（靠 PATH）就去 PATH 里找。不缓存——装上之后下一次探测就看得到。
export function codexInstalled() {
  const { file } = locateCodex();
  return path.isAbsolute(file) ? existsSync(file) : !!whichSync(file);
}

// CommandLineToArgvW quoting for the win32 .cmd fallback.
function winQuote(value) {
  const s = String(value);
  if (s === '') return '""';
  if (!/[ \t"&|<>^()%!]/.test(s)) return s;
  let quoted = '"';
  let slashes = 0;
  for (const ch of s) {
    if (ch === '\\') { slashes++; continue; }
    if (ch === '"') {
      quoted += '\\'.repeat(slashes * 2 + 1) + '"';
      slashes = 0;
      continue;
    }
    if (slashes) {
      quoted += '\\'.repeat(slashes);
      slashes = 0;
    }
    quoted += ch;
  }
  return quoted + '\\'.repeat(slashes * 2) + '"';
}

function spawnCodex(args, opts) {
  const { file, viaShell } = resolveCodex();
  if (!viaShell) return spawn(file, args, { ...opts, shell: false });
  const line = [winQuote(file), ...args.map(winQuote)].join(' ');
  return spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', line], {
    ...opts,
    shell: false,
    windowsVerbatimArguments: true,
  });
}

function messageOf(error, fallback = 'Codex App Server 错误') {
  if (typeof error === 'string' && error) return error;
  return error?.message || error?.error?.message || fallback;
}

function effortValue(value) {
  return ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(value) ? value : undefined;
}

function toolEvent(item) {
  if (!item || typeof item !== 'object') return null;
  switch (item.type) {
    case 'commandExecution':
      return {
        kind: 'command', id: item.id, status: item.status, command: item.command,
        output: item.aggregatedOutput, exitCode: item.exitCode,
      };
    case 'fileChange':
      return { kind: 'file_change', id: item.id, status: item.status, changes: item.changes };
    case 'dynamicToolCall':
      return {
        kind: 'dynamic_tool', id: item.id, status: item.status,
        tool: item.tool, namespace: item.namespace, success: item.success,
        contentItems: Array.isArray(item.contentItems) ? item.contentItems : [],
      };
    case 'mcpToolCall':
      return {
        kind: 'mcp', id: item.id, status: item.status, server: item.server,
        tool: item.tool, arguments: item.arguments, result: item.result, error: item.error,
      };
    case 'webSearch':
      return { kind: 'web_search', id: item.id, query: item.query, action: item.action };
    case 'plan':
      return { kind: 'todo', id: item.id, text: item.text };
    default:
      return null;
  }
}

export class CodexAppServer {
  constructor() {
    this.proc = null;
    this.reader = null;
    this.ready = false;
    this.starting = null;
    this.nextId = 1;
    this.pending = new Map();
    this.turns = new Map(); // threadId -> active bridge turn
    this.loadedThreads = new Set();
    this.browserCaps = new Map();
    this.stderrTail = [];
  }

  async ensureStarted() {
    if (this.ready && this.proc) return;
    if (this.starting) return this.starting;
    this.starting = this._spawnAndInitialize().finally(() => { this.starting = null; });
    return this.starting;
  }

  async _spawnAndInitialize() {
    let proc;
    try {
      proc = spawnCodex(['app-server'], {
        cwd: os.homedir(),
        // 用扩展包自带的 Codex 时把 bin/ 放进 PATH 最前：rg.exe 等随包工具从这里找
        env: bundledCodex() ? { ...process.env, PATH: BUNDLED_CODEX_DIR + path.delimiter + (process.env.PATH || process.env.Path || '') } : process.env,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (error) {
      _resolved = null;
      throw new Error('Codex App Server 启动失败：' + messageOf(error));
    }

    this.proc = proc;
    this.ready = false;
    this.stderrTail = [];
    this.loadedThreads.clear();
    this.reader = createInterface({ input: proc.stdout });
    this.reader.on('line', (line) => this._handleLine(line));
    proc.stdin?.once('error', (error) => this._handleExit(proc, 'Codex App Server stdin 错误：' + messageOf(error)));
    proc.stderr?.on('data', (data) => {
      this.stderrTail.push(String(data));
      if (this.stderrTail.length > 40) this.stderrTail.shift();
    });
    proc.once('error', (error) => this._handleExit(proc, 'Codex App Server 进程错误：' + messageOf(error)));
    proc.once('close', (code) => {
      const tail = this.stderrTail.join('').trim().slice(-700);
      const suffix = tail ? '：' + tail : '';
      this._handleExit(proc, `Codex App Server 已退出${code == null ? '' : `（${code}）`}${suffix}`);
    });

    try {
      await this._requestRaw('initialize', {
        clientInfo: { name: 'claude_bridge', title: 'Bridge', version: '1.0.0' },
      }, 20_000);
      this._notify('initialized', {});
      this.ready = true;
    } catch (error) {
      try { proc.kill(); } catch {}
      throw new Error('Codex App Server 初始化失败：' + messageOf(error));
    }
  }

  _handleExit(proc, reason) {
    if (this.proc !== proc) return;
    this.proc = null;
    this.ready = false;
    this.loadedThreads.clear();
    for (const cap of this.browserCaps.values()) revokeBrowserCap(cap);
    this.browserCaps.clear();
    _resolved = null; // a desktop update may have moved the executable
    try { this.reader?.close(); } catch {}
    this.reader = null;

    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(new Error(reason));
    }
    this.pending.clear();
    for (const turn of [...this.turns.values()]) turn.finish('failed', reason);
    this.turns.clear();
  }

  _handleLine(line) {
    const raw = String(line || '').trim();
    if (!raw) return;
    let message;
    try { message = JSON.parse(raw); } catch { return; }

    if (message.id != null && (Object.hasOwn(message, 'result') || Object.hasOwn(message, 'error'))) {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error) pending.reject(new Error(message.error.message || JSON.stringify(message.error)));
      else pending.resolve(message.result);
      return;
    }

    if (message.id != null && message.method) {
      // approvalPolicy=never prevents interactive requests in normal operation.
      // Reject any unexpected server request instead of leaving the agent blocked.
      this._send({ id: message.id, error: { code: -32601, message: 'Bridge does not support interactive requests' } });
      return;
    }
    if (message.method) this._handleNotification(message.method, message.params || {});
  }

  _handleNotification(method, params) {
    const turn = params.threadId ? this.turns.get(params.threadId) : null;
    if (!turn) return;
    if (turn.turnId && params.turnId && turn.turnId !== params.turnId) return;

    switch (method) {
      case 'item/agentMessage/delta':
        turn.emitMessage(params.itemId, params.delta || '');
        break;
      case 'item/reasoning/summaryTextDelta':
        turn.emitReasoning(params.itemId, params.summaryIndex, params.delta || '');
        break;
      case 'item/started':
      case 'item/completed': {
        const item = params.item || {};
        if (item.type === 'agentMessage') turn.registerMessage(item.id, item.phase);
        if (method === 'item/completed' && item.type === 'agentMessage') {
          turn.emitCompletedMessage(item.id, item.text || '', item.phase);
        } else if (method === 'item/completed' && item.type === 'reasoning') {
          const parts = Array.isArray(item.summary) ? item.summary : [];
          parts.forEach((part, index) => turn.emitCompletedReasoning(item.id, index, part || ''));
        }
        const event = toolEvent(item);
        if (event && turn.onTool) {
          try { turn.onTool(event); } catch {}
        }
        break;
      }
      case 'thread/tokenUsage/updated': {
        turn.contextUsage = normalizeContextUsage(params.tokenUsage);
        if (turn.contextUsage) { try { turn.onUsage?.(turn.contextUsage); } catch {} }
        const usage = params.tokenUsage?.last;
        if (usage) {
          turn.usage = {
            input_tokens: usage.inputTokens,
            cached_input_tokens: usage.cachedInputTokens,
            output_tokens: usage.outputTokens,
            reasoning_output_tokens: usage.reasoningOutputTokens,
            total_tokens: usage.totalTokens,
          };
        }
        break;
      }
      case 'error':
        if (!params.willRetry) turn.errorMsg = messageOf(params.error);
        break;
      case 'turn/completed': {
        const status = params.turn?.status;
        const error = params.turn?.error?.message
          || (status === 'failed' ? 'Codex turn failed' : '')
          || (status === 'interrupted' && !turn.aborted ? 'Codex 已中断' : '');
        turn.finish(status === 'interrupted' ? 'interrupted' : (status === 'failed' ? 'failed' : 'completed'), error || turn.errorMsg);
        break;
      }
    }
  }

  _send(message) {
    if (!this.proc?.stdin?.writable) throw new Error('Codex App Server 未运行');
    this.proc.stdin.write(JSON.stringify(message) + '\n', 'utf8');
  }

  _notify(method, params) {
    this._send({ method, params });
  }

  _requestRaw(method, params, timeoutMs = 30_000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} 请求超时`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      try {
        this._send({ method, id, params });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  async request(method, params, timeoutMs) {
    await this.ensureStarted();
    return this._requestRaw(method, params, timeoutMs);
  }

  async runTurn({
    message, threadId, model, effort, serviceTier = null, images, cwd, sandbox = 'workspace-write', ephemeral = false,
    browserEnabled = false, extensions = false, onText, onCommentary, onThinking, onTool, onSession, onUsage, signal, timeoutMs = 0,
  } = {}) {
    if (signal?.aborted) {
      return { text: '', threadId: threadId || null, status: 'interrupted', isError: false, errorMsg: '', usage: null };
    }

    await this.ensureStarted();
    let workDir = cwd || os.homedir();
    if (!existsSync(workDir)) workDir = os.homedir();

    const threadParams = {
      cwd: workDir,
      sandbox,
      approvalPolicy: 'never',
      ...(model ? { model } : {}),
    };
    let foundId = threadId || null;
    if (!foundId || !this.loadedThreads.has(foundId)) {
      let browserCap = null;
      const instructions = [];
      const mcpServers = {};
      if (browserEnabled) {
        browserCap = mintBrowserCap(workDir);
        instructions.push('This Bridge client provides an MCP server named bridge_browser with a browser tool. For browser navigation, page inspection, screenshots, and interactive web testing, use bridge_browser/browser directly. It shares one live browser instance with the user-visible Browser workspace panel.');
        mcpServers.bridge_browser = {
          command: process.execPath,
          args: ['--import', CORE_REGISTER_URL, CODEX_BROWSER_SERVER],
          env: {
            BRIDGE_BROWSER_URL: `http://127.0.0.1:${PORT}/api/internal/codex-browser`,
            BRIDGE_BROWSER_CAP: browserCap,
          },
        };
      }
      // 用户登记的电脑（设备）：bridge_local_pc 经 bridge 的内部接口（主机密钥 + 本机直连）操作【管理员名下】
      // 的设备，所以只挂给管理员会话——extensions 就是「管理员会话」（调用方按 ctx.kind === 'admin' 置位），
      // 主机密钥也不进别人的会话。设备通道开着就挂，不看此刻有没有设备在线：用户之后再开客户端、切权限档，
      // 同一个 Codex thread 无需重建；在线与权限每次调用由 bridge 与设备现查硬拦。
      if (extensions && devicesEnabled()) {
        instructions.push('The bridge_local_pc MCP tools operate the user\'s registered computers (devices: PCs running the Bridge desktop client). Your shell and file tools run on the Bridge server, not on those computers, unless status marks a device as the same machine as Bridge. Call status first to see which devices are online and their permission level (observe = look only, control = may operate); pass device=<id or name> when more than one is online. Prefer inspect(uia_tree) and its refs (act uia_action, or click with ref); use screenshots and pixel coordinates only as a fallback. The browser tool drives a browser on that computer: without the browser parameter it is the Bridge desktop client\'s built-in browser (no user logins); to use the user\'s own logged-in Edge / Chrome (Web Bridge extension), first call browser(action:"browsers") or status to see which browsers are connected, then pass browser=<id, name or e-mail> on every call. Each device enforces its permission level on every call. This is the user\'s real computer: do only what was asked, and before sending messages, deleting, purchasing, changing security settings, or closing unsaved work, ask the user to confirm. The user can emergency-stop at any time (banner, tray, or Ctrl+Alt+Shift+F11); calls then fail with a disconnected error.');
        mcpServers.bridge_local_pc = {
          command: process.execPath,
          args: ['--import', CORE_REGISTER_URL, CODEX_LOCAL_PC_SERVER],
          env: { BRIDGE_DEVICE_API: `http://127.0.0.1:${PORT}`, BRIDGE_DEVICE_SECRET: ensureHostSecret() },
        };
      }
      // 扩展中心（仅 admin 会话，调用方判身份）：托管技能=渐进披露指引；stdio 连接器=mcp_servers。
      // 与 local_pc 同一取舍的反面：这些参数只在 thread 首建时下发，改扩展后【新会话】才生效。
      if (extensions) {
        try {
          const { codexExtensionParams } = await import('@bridge/core/extensions.mjs');
          const ext = codexExtensionParams();
          if (ext.instructions) instructions.push(ext.instructions);
          for (const [key, server] of Object.entries(ext.mcpServers)) {
            if (!(key in mcpServers)) mcpServers[key] = server;
          }
        } catch (error) {
          console.warn('[codex] 扩展注入失败（跳过）：', error?.message || error);
        }
      }
      if (instructions.length) threadParams.developerInstructions = instructions.join('\n\n');
      if (Object.keys(mcpServers).length) threadParams.config = { mcp_servers: mcpServers };
      let response;
      try {
        response = foundId
          ? await this.request('thread/resume', { threadId: foundId, ...threadParams })
          : await this.request('thread/start', { ...threadParams, ...(ephemeral ? { ephemeral: true } : {}) });
      } catch (err) {
        if (browserCap) revokeBrowserCap(browserCap);
        throw err;
      }
      foundId = response?.thread?.id || foundId;
      if (browserCap && foundId) {
        bindBrowserCap(browserCap, foundId);
        const old = this.browserCaps.get(foundId);
        if (old && old !== browserCap) revokeBrowserCap(old);
        this.browserCaps.set(foundId, browserCap);
      } else if (browserCap) revokeBrowserCap(browserCap);
      if (!foundId) throw new Error('Codex App Server 未返回 thread id');
      this.loadedThreads.add(foundId);
    }
    if (this.turns.has(foundId)) throw new Error('该 Codex 会话已有任务正在执行');
    if (onSession) {
      try { onSession(foundId); } catch {}
    }
    if (signal?.aborted) {
      return { text: '', threadId: foundId, status: 'interrupted', isError: false, errorMsg: '', usage: null };
    }

    const input = [{ type: 'text', text: String(message ?? '') }];
    for (const image of (Array.isArray(images) ? images : [])) {
      if (typeof image === 'string' && existsSync(image)) input.push({ type: 'localImage', path: image });
    }

    let resolveTurn;
    const resultPromise = new Promise((resolve) => { resolveTurn = resolve; });
    const turn = {
      threadId: foundId,
      turnId: null,
      finalText: '',
      usage: null,
      errorMsg: '',
      done: false,
      aborted: false,
      messageByItem: new Map(),
      messagePhaseByItem: new Map(),
      reasoningByPart: new Map(),
      onText,
      onCommentary,
      onThinking,
      onTool,
      onUsage,
      contextUsage: null,
      registerMessage: (itemId, phase) => {
        if (!itemId) return;
        if (phase === 'commentary' || phase === 'final_answer') turn.messagePhaseByItem.set(itemId, phase);
      },
      emitMessage: (itemId, delta, phase) => {
        if (!delta) return;
        turn.registerMessage(itemId, phase);
        const previous = turn.messageByItem.get(itemId) || '';
        turn.messageByItem.set(itemId, previous + delta);
        const messagePhase = turn.messagePhaseByItem.get(itemId) || 'final_answer';
        if (messagePhase === 'commentary') {
          if (turn.onCommentary) { try { turn.onCommentary(delta, { itemId, phase: messagePhase }); } catch {} }
        } else {
          turn.finalText += delta;
          if (turn.onText) { try { turn.onText(delta, { itemId, phase: messagePhase }); } catch {} }
        }
      },
      emitCompletedMessage: (itemId, full, phase) => {
        if (!full) return;
        turn.registerMessage(itemId, phase);
        const previous = turn.messageByItem.get(itemId) || '';
        if (!previous) turn.emitMessage(itemId, full, phase);
        else if (full.startsWith(previous)) turn.emitMessage(itemId, full.slice(previous.length), phase);
      },
      emitReasoning: (itemId, summaryIndex, delta) => {
        if (!delta) return;
        const index = Number.isInteger(summaryIndex) ? summaryIndex : 0;
        const key = `${itemId || 'reasoning'}:${index}`;
        const previous = turn.reasoningByPart.get(key) || '';
        turn.reasoningByPart.set(key, previous + delta);
        if (turn.onThinking) { try { turn.onThinking(delta, { itemId, summaryIndex: index }); } catch {} }
      },
      emitCompletedReasoning: (itemId, summaryIndex, full) => {
        if (!full) return;
        const index = Number.isInteger(summaryIndex) ? summaryIndex : 0;
        const key = `${itemId || 'reasoning'}:${index}`;
        const previous = turn.reasoningByPart.get(key) || '';
        if (!previous) turn.emitReasoning(itemId, index, full);
        else if (full.startsWith(previous)) turn.emitReasoning(itemId, index, full.slice(previous.length));
      },
      finish: (status = 'completed', extraError = '') => {
        if (turn.done) return;
        turn.done = true;
        clearTimeout(turn.killTimer);
        clearTimeout(turn.interruptTimer);
        if (signal) signal.removeEventListener?.('abort', turn.abort);
        if (this.turns.get(foundId) === turn) this.turns.delete(foundId);
        const error = extraError || turn.errorMsg;
        resolveTurn({
          text: turn.finalText,
          threadId: foundId,
          status,
          isError: status === 'failed' || status === 'timed_out',
          errorMsg: error || (status === 'completed' && !turn.finalText.trim() ? 'Codex 无输出' : ''),
          usage: turn.usage,
          contextUsage: turn.contextUsage,
        });
      },
      abort: () => {
        if (turn.done || turn.aborted) return;
        turn.aborted = true;
        if (turn.turnId) {
          this._requestRaw('turn/interrupt', { threadId: foundId, turnId: turn.turnId }, 10_000).catch(() => {});
        }
        // App Server owns the authoritative terminal status. Wait for its
        // turn/completed(interrupted) notification; only use this grace timer if
        // a broken transport never delivers that notification.
        turn.interruptTimer = setTimeout(() => turn.finish('interrupted', ''), 15_000);
        turn.interruptTimer.unref?.();
      },
      killTimer: null,
      interruptTimer: null,
    };

    this.turns.set(foundId, turn);
    if (signal) signal.addEventListener('abort', turn.abort, { once: true });
    if (signal?.aborted) {
      turn.abort();
      return resultPromise;
    }
    // Interactive Codex turns intentionally have no wall-clock deadline. A caller
    // may opt into a watchdog for tests/batch use, but the bridge UI leaves it at 0
    // so a healthy, eventful agent can work for as long as required.
    if (timeoutMs > 0) {
      turn.killTimer = setTimeout(() => {
        if (turn.turnId) {
          this._requestRaw('turn/interrupt', { threadId: foundId, turnId: turn.turnId }, 10_000).catch(() => {});
        }
        turn.finish('timed_out', 'Codex 超时（' + Math.round(timeoutMs / 1000) + 's）');
      }, timeoutMs);
      turn.killTimer.unref?.();
    }

    try {
      const response = await this.request('turn/start', {
        threadId: foundId,
        input,
        cwd: workDir,
        approvalPolicy: 'never',
        ...(model ? { model } : {}),
        ...(effortValue(effort) ? { effort: effortValue(effort) } : {}),
        // Null inherits the thread/config tier; "default" explicitly turns Fast off.
        serviceTierForTurn: serviceTier === 'priority' ? 'priority' : 'default',
      });
      turn.turnId = response?.turn?.id || null;
      if (!turn.turnId) turn.finish('failed', 'Codex App Server 未返回 turn id');
      else if (turn.aborted) {
        this._requestRaw('turn/interrupt', { threadId: foundId, turnId: turn.turnId }, 10_000).catch(() => {});
      }
    } catch (error) {
      turn.finish('failed', messageOf(error));
    }

    return resultPromise;
  }

  async deleteThread(threadId) {
    const id = String(threadId || '');
    if (!id) return false;
    if (this.turns.has(id)) throw new Error('该 Codex 会话仍在执行');
    await this.request('thread/delete', { threadId: id });
    this.loadedThreads.delete(id);
    const cap = this.browserCaps.get(id);
    if (cap) { revokeBrowserCap(cap); this.browserCaps.delete(id); }
    return true;
  }

  shutdown() {
    const proc = this.proc;
    if (!proc) return;
    this._handleExit(proc, 'Codex App Server 已关闭');
    try { proc?.stdin?.end(); } catch {}
    try { proc?.kill(); } catch {}
  }
}

const appServer = new CodexAppServer();

let usageSnapshot = null;
let usagePending = null;
export async function readUsage() {
  if (usageSnapshot && Date.now() - usageSnapshot.updatedAt < 60_000) return usageSnapshot;
  if (!usagePending) usagePending = appServer.request('account/rateLimits/read', {}, 15_000)
    .then((data) => (usageSnapshot = normalizeRateLimits(data)))
    .catch(() => ({ ...(usageSnapshot || { available: false, buckets: [], updatedAt: null }), stale: true }))
    .finally(() => { usagePending = null; });
  return usagePending;
}

/** Start and initialize the resident App Server before the first user message. */
export async function warmup() {
  await appServer.ensureStarted();
  return { pid: appServer.proc?.pid || null };
}

/** Used by bridge shutdown and focused integration tests. */
export function shutdown() {
  appServer.shutdown();
}

/** Delete the persisted Codex rollout when the bridge conversation is deleted. */
export async function deleteThread(threadId) {
  return appServer.deleteThread(threadId);
}

/**
 * Run one Codex turn on the resident App Server.
 * @returns {Promise<{ text:string, threadId:string|null, isError:boolean, errorMsg?:string, usage?:object }>}
 */
export async function runTurn(options = {}) {
  try {
    return await appServer.runTurn(options);
  } catch (error) {
    return {
      text: '',
      threadId: options.threadId || null,
      status: 'failed',
      isError: true,
      errorMsg: messageOf(error, 'Codex App Server 调用失败'),
      usage: null,
    };
  }
}

process.once('exit', () => appServer.shutdown());
