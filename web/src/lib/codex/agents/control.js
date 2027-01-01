export const canStopAgent = a => !!(a?.id && a.turnId && a.canStop === true && (a.status === 'running' || a.status === 'waiting'));
export const canResumeAgent = a => !!(a?.id && a.canResume === true && (a.status === 'stopped' || a.status === 'error'));

// 父对话按原批次接续。列表筛选和分页都不能把第 65 个任务变成第 1 个。
export function resumePlan(list) {
  const agents = [], targets = [];
  for (const a of list) {
    const target = canResumeAgent(a);
    if (!a?.id || (!target && !['done', 'running', 'waiting'].includes(a.status))) continue;
    agents.push({ id: a.id, turnId: a.turnId || '', status: a.status, no: a.no || agents.length + 1 });
    if (target) targets.push(a);
  }
  return { agents, targets };
}

// 确认框打开后，某个子线程可能已经接到下一轮。只提交亲眼确认过的任务。
export function stillCurrent(index, targets, stop) {
  return !!targets.length && targets.every(a => {
    const now = index?.get(a.id);
    return (stop ? canStopAgent(now) : canResumeAgent(now)) &&
      (a.turnId || '') === (now.turnId || '') && (stop || a.status === now.status);
  });
}
