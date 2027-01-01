// Codex 会同时跟随多条会话。工作台属于正在看的那条，手机命令和草稿请求则属于发起端，
// 用户切到文件页、切线程或手机退到后台，都不该让另一端替他答。
import { api } from '../../api.js';
import { codexHost } from '../../dock.svelte.js';
import { runPhoneCmd } from '../../phonecmd.js';
import { ui } from '../../state.svelte.js';
import { handleWsx, uiClientId } from '../../uiReport.js';

function seen(run, key) {
  if (!key) return false;
  const ids = run.workbenchIds ||= new Set();
  if (ids.has(key)) return true;
  ids.add(key);
  return false;
}

async function phone(run, ev) {
  if (!ev.cmdId || !run.canRunPhone?.() || typeof window === 'undefined' || typeof window.AndroidStore?.localList !== 'function') return;
  if (!ev.claim) {
    // 旧服务端未绑定设备，只接受本窗口原始发送连接的直播帧。
    if (!run.local || run.attached || ev.replay || seen(run, 'phone:' + ev.cmdId)) return;
    return runPhoneCmd(ev);
  }
  // WebView 和胶囊共用 DeviceIdentity。旧 App 只有机型，服务端还要核对发起窗口。
  if (ev.deviceId?.startsWith('d:')) {
    const id = globalThis.navigator?.userAgent?.match(/\bBridgeDevice\/([A-Za-z0-9_-]{6,64})\b/)?.[1];
    if (!id || ev.deviceId !== 'd:' + id) return;
  }
  // 冷启动后重放的可能是尚未收到过的命令。只有仍在等待、且首次认领成功才允许触碰 SAF。
  const { cmdId } = ev;
  const since = Date.now();
  const result = await api.post('/api/phone-result', { cmdId, claim: true, client: uiClientId });
  // 切后台时 WebView 可能暂停数分钟。以本机请求耗时扣减服务端剩余时间，避免依赖两台机器的时钟同步。
  const elapsed = Date.now() - since;
  if (!run.canRunPhone() || !result?.command || !Number.isFinite(result.remainingMs) || elapsed < 0 || elapsed >= result.remainingMs) return;
  await runPhoneCmd({ cmdId, ...result.command }, uiClientId);
}

function workspace(run, ev, active) {
  if (ev.client && ev.client !== uiClientId) return;
  if (ev.op === 'fs') return handleWsx(ev);
  if (ev.replay || (ev.at && Math.abs(Date.now() - ev.at) > 60_000)) return;
  if (ev.op === 'capture' || ev.op === 'draft') {
    if (ev.client || run.local || (active && document.hasFocus?.())) handleWsx(ev);
    return;
  }
  if (ev.op !== 'goto' && ev.op !== 'preview') return;
  const atFiles = () => ui.screen === 'files' && run.selected() && !ui.settingsOpen && !run.stopping;
  if (!active && !(atFiles() && (run.local || ev.client))) return;
  const ws = ev.ws || codexHost.state.ws;
  if (seen(run, ev.id || [ev.op, ws, ev.rel, ev.at].join(':'))) return;
  if (ui.screen === 'files') return handleWsx({ ...ev, ws }, atFiles);
  // 文件卡以工作空间为根，open 只接文件名。避免弹出 App 全屏查看器盖住对话。
  const rel = String(ev.rel || '').replace(/\\/g, '/').split('/').filter(p => p && p !== '.');
  if (rel.includes('..')) return;
  const open = ev.op === 'preview' ? rel.pop() : '';
  if (open !== undefined) codexHost.openFiles({ ws, rel: rel.join('/'), open });
}

/** 返回 true 表示不进入对话时间线。旧版 MCP 的工具行仍照常显示。 */
export function handleWorkbenchEvent(run, ev, active) {
  switch (ev?.type) {
    case 'phone_cmd':
      phone(run, ev).catch(() => {});
      return true;
    case 'wsx':
      workspace(run, ev, active);
      return true;
    case 'term':
    case 'browser':
      if (!active || ev.replay || (ev.at && Math.abs(Date.now() - ev.at) > 60_000)) return true;
      if (seen(run, ev.id || (ev.at && [ev.type, ev.action, ev.url, ev.at].join(':')))) return true;
      if (ev.type === 'term') codexHost.noteTerm();
      else codexHost.noteBrowser(ev.url || 'about:blank');
      return true;
    case 'tool':
      // 新版工具中枢有独立 browser 帧。旧会话的 MCP 没有，需要从工具行补一次提示。
      if (active && !ev.replay && ev.tool?.kind === 'mcp' && /bridge[_-]browser/i.test(ev.tool.server)
          && !seen(run, 'mcp:' + ev.tool.id)) codexHost.noteBrowser(ev.tool.url || 'about:blank');
      break;
  }
  return false;
}
