// 「新建组内会话」：各分页眼下那个空白对话要进哪个工作组。只是草稿——发出第一条消息时组号随请求带走（collabGroup），
// 入组由服务端在会话 id 定下来时做（src/collab/groups/newborn.mjs）。
// 各页开新的空白对话时先清掉（clearNewborn），组菜单开的再标上；已有会话不看它（页面按「还没有会话 id」取）。
const draft = $state({});   // agent → 组 id

export const newbornOf = (agent) => draft[agent] || '';
export function markNewborn(agent, gid) { draft[agent] = gid || ''; }
export function clearNewborn(agent) { if (draft[agent]) draft[agent] = ''; }
