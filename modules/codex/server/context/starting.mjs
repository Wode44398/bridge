// thread/compact/start 的成功回包可能先于 turn/started。两者之间还没有活跃轮，不能让换号、发言或另一次压缩抢走线程。
const pending = new Map();
export const compactStarting = id => pending.has(id);

export function beginCompact(server, id) {
  if (pending.has(id)) throw Object.assign(new Error('正在压缩上下文'), { status: 409 });
  let timer;
  const release = () => {
    if (pending.get(id) !== release) return;
    pending.delete(id);
    clearTimeout(timer);
    off?.();
  };
  const off = server.subscribeThread?.(id, method => {
    if (method === 'turn/started' || method === 'thread/closed' || method === 'thread/deleted') release();
  });
  pending.set(id, release);
  return { release, accepted() {
    if (pending.get(id) !== release) return;
    timer = setTimeout(release, 30_000);
    timer.unref?.();
  } };
}
