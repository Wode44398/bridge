import { ownerKey } from './principal.mjs';

// 订阅只绑定到登录与账号，不依赖设备在线表。撤销一张登录不能连带断开同账号其他设备。
// 首次发送的响应与重连的响应都订阅同一轮，关闭连接不取消正在执行的任务。
const subscriptions = new Set([
  '/api/stream', '/api/chat', '/api/attach', '/api/claude/term/stream', '/api/claude/browser/stream',
  '/api/codex/attach', '/api/codex/subagents/stream', '/api/agy/attach',
]);

export function registerLoginStreams(router, { identify, adminCredential, sessionInfo, sessionEvents, accountEvents }) {
  const live = new Set();
  function closeWhere(predicate) {
    for (const entry of live) {
      if (!predicate(entry)) continue;
      live.delete(entry);
      const { res } = entry;
      if (res.destroyed || res.writableEnded) continue;
      // 总线结束前给在线客户端一次刷新登录状态的机会，保留停用账号时的界面提示。
      if (entry.bus && res.headersSent && typeof res.end === 'function') {
        try { res.end('data: {"type":"me.changed"}\n\n'); continue; } catch {}
      }
      res.destroy();
    }
  }
  sessionEvents.on('ended', sids => {
    const ended = new Set(sids);
    closeWhere(entry => entry.sid && ended.has(entry.sid));
  });
  accountEvents.on('ended', ({ key }) => closeWhere(entry => entry.key === key));

  router.use((req, res, url) => {
    if (!subscriptions.has(url.pathname) || res.destroyed || res.writableEnded || res.writableFinished
        || typeof res.destroy !== 'function' || !res.once) return;
    const id = identify(req);
    let entry;
    if (id?.kind === 'user') {
      entry = { res, key: ownerKey('user', id.user), sid: id.sid };
    } else if (id?.kind === 'admin') {
      const cred = adminCredential(req);
      if (cred?.via !== 'session') return;
      const sid = sessionInfo(cred.token)?.sid;
      if (sid) entry = { res, key: ownerKey('admin'), sid };
    }
    if (!entry) return;
    entry.bus = url.pathname === '/api/stream';
    live.add(entry);
    const done = () => live.delete(entry);
    res.once('close', done);
    res.once('finish', done);
  });
}
