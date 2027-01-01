// 子线程可能在主轮之后继续提问，不能把卡并入主轮结束时会清空的 th.asks。
export function childRequests(sid, pending) {
  const seen = new Set();
  const requests = [];
  for (const item of Array.isArray(pending) ? pending : []) {
    const id = item?.codex?.threadId;
    if (!sid || !id || id === sid || item.sessionId !== sid || !item.qid || seen.has(item.qid)) continue;
    if (item.type !== 'perm_request' && item.type !== 'question') continue;
    seen.add(item.qid);
    requests.push({ ...item, child: true, kind: item.type === 'perm_request' ? 'perm' : 'question',
      agent: item.codex.agentPath || item.agent || id });
  }
  return requests;
}

export function visibleRequest(thread, requests, selected) {
  const pending = requests.filter(a => a.sessionId === thread?.id);
  return pending.find(a => a.qid === selected) || thread?.ask || pending[0] || null;
}

// 一批子线程可能同一时刻发卡。合并重读，并丢弃作答前发出或切换线程后才到达的旧快照。
export function requestSource(sid, read, receive) {
  let dirty = false, closed = false, retry = false, flight = null;
  async function update() {
    do {
      dirty = false;
      try {
        const data = await read(sid);
        if (!closed && !dirty) receive(childRequests(sid, data?.pending));
        retry = false;
      } catch { retry = true; }
    } while (!closed && dirty);
    flight = null;
  }
  return {
    sid,
    get retry() { return retry; },
    refresh(invalidate = true) {
      if (closed) return;
      if (flight) dirty ||= invalidate;
      else flight = update();
      return flight;
    },
    close() { closed = true; },
  };
}
