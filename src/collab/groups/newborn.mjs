// 用户在工作组里直接新建的会话：侧栏组菜单「新建组内会话」开一个空白对话，第一条消息的请求体带 collabGroup = 组 id，
// 服务端在会话 id 定下来的那一刻替它入组（不靠前端再补一次请求：发完就切走、关掉页面也照样入组）。dimensio 的会话不经 /api/chat，
// 由它的页面拿到 id 后调 POST /api/collab/group/member { fresh: true }。
//   wantedGroup(parsed, sessionId)          请求里要进的组；续聊、写法不对 ''
//   joinNewborn(ctx, gid, agent, sid, { cwd })  入组。不抛：会话已经在跑了，进不了组就按普通会话留着，经总线告诉用户原因
//   dropUnborn(ctx, gid, agent, sid)        这一轮收了：会话根本没建起来的，把提前登记的摘掉（Claude 的 id 是事先定的，入组在开跑之前）
//   refuseNewborn(ctx, gid, agent, reason)  这种会话进不了组：只告诉用户
//   stillIn(ctx, gid, agent, sid)           它现在还在那个组里吗（退过组、当时没入成的回 ''）：说明里那一句据此带不带
//   newbornLine(gid)                        给模型的一句：它是这个组的组员、看板在哪看。只含组号——进系统提示，不能随目标、阶段变
import { busPublish } from '../../runtime/bus.mjs';
import { GROUP_RE } from './store.mjs';
import { groupRaw, groupOfSession } from './derive.mjs';
import { getDriver } from '../drivers.mjs';
import { joinGroup, leaveGroup } from './control.mjs';
import { noteGroupsChanged } from './push.mjs';

export function wantedGroup(parsed, sessionId) {
  const g = !sessionId && parsed && typeof parsed.collabGroup === 'string' ? parsed.collabGroup : '';
  return GROUP_RE.test(g) ? g : '';
}

export async function joinNewborn(ctx, gid, agent, sid, { cwd = '' } = {}) {
  try {
    await joinGroup(ctx, gid, `${agent}:${sid}`, { fresh: { cwd } });
    const planner = groupRaw(ctx, gid)?.planner;
    // 各页据此重取父子关系与会话列表（同派出子会话）
    busPublish(ctx.key, { type: 'family', sessionId: planner?.sid || '', child: sid, title: '', ...(agent !== 'claude' ? { agent } : {}) });
    noteGroupsChanged(ctx);
    return true;
  } catch (e) {
    console.warn('[collab] 新建的会话没能入组：', e?.message || e);
    busPublish(ctx.key, { type: 'collab.joinFailed', group: gid, agent, sessionId: sid, reason: String(e?.message || e).slice(0, 200) });
    return false;
  }
}

export function dropUnborn(ctx, gid, agent, sid) {
  try {
    // 查不出来（目录读不了）就当它在：宁可多留一条，不把好好的会话踢出组
    if (getDriver(agent)?.traces?.(ctx, sid) !== false) return;
    leaveGroup(ctx, gid, `${agent}:${sid}`);
    noteGroupsChanged(ctx);
    // 开跑时已按这个 id 广播过，侧栏可能插了一行
    busPublish(ctx.key, { type: 'session.gone', sessionId: sid });
  } catch {}
}

export function refuseNewborn(ctx, gid, agent, reason) {
  busPublish(ctx.key, { type: 'collab.joinFailed', group: gid, agent, sessionId: '', reason });
}

export function stillIn(ctx, gid, agent, sid) {
  if (!gid || !sid) return '';
  try { return groupOfSession(ctx, agent, sid, { sync: true })?.id === gid ? gid : ''; } catch { return ''; }
}

export const newbornLine = (gid) => (GROUP_RE.test(String(gid || ''))
  ? `【工作组】用户在工作组 ${gid} 里直接新建了这个会话，你是这个组的组员，任务由用户在这里直接交代。开工前先用 bridge 操作 collab.board 看目标、当前阶段和计划；对计划有意见用 collab.board_set 的 suggest 提，不要自己改计划。`
  : '');
