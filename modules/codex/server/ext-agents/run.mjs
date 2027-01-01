// 在独立线程中执行，不改父线程的速度或推理强度。模型中心和官方账号共用生命周期、权限与审批。
export { NOT_FOR_AGENTS, pickModel, whyNoExternal } from './route.mjs';
import { workerRoute } from './route.mjs';
import { withSlot } from './scheduler.mjs';
import { AGENTS_GROUP } from '../tools/groups/agents.mjs';
import { genEmit } from '@bridge/core/runtime/gen.mjs';
import { codexSearchPolicy } from '@bridge/core/runtime/model-hub/search/index.mjs';
import * as approvals from '../approvals/index.mjs';
import { behaviorThreadParams, reasoningSummaryOf } from '../settings.mjs';
import { memoryConfig } from '../settings/host-memory.mjs';
import { compactLimitFor } from '../compact.mjs';
import { codexMemoryRoots, codexMemorySection } from '../collab-memory.mjs';
import { touch } from '../pool/hosts.mjs';
import { callHandler, namespaceSpec } from '../tools/hub.mjs';
import { SEARCH_GROUP } from '../tools/groups/basic.mjs';
import { PROJECTLESS } from '../projectless.mjs';
import { agentEnded, agentPath, agentStarted, extAgent, extAgentsOf, noteAgentTurn } from './ledger.mjs';

const SEARCH_NS = 'bridge_search';

// 取了名、线程还没开出来的：并行派的几个不能撞名
const naming = new Set();
/** 名字在同一个会话里不重复，用户靠它分清谁是谁。 */
function nameFor(ctx, parent, want) {
  const base = String(want || '').trim().replace(/[\s/\\]+/g, '_').slice(0, 40) || 'agent';
  const used = new Set(extAgentsOf(ctx, parent).map((a) => a.name));
  let name = base;
  for (let i = 2; used.has(name) || naming.has(parent + '/' + name); i++) name = `${base}_${i}`;
  return name;
}

const BRIEF = (name) => `你是主智能体派出的子智能体「${name}」。只完成收到的任务；你看不到主对话，缺信息时写明缺什么，不向用户提问。最后一条回复就是交给主智能体的全部结果：写清结论、依据和改过的文件。`;

// 逐轮附带，说过的会留在它的历史里：离开计划模式后接着用同一个，要说一句撤回
const PLANNING = '主对话正处于计划模式：只调查和分析，不改任何文件，不执行会改变状态的操作。';
const PLANNED = '计划模式已结束，先前「只调查、不改文件」的限制取消，按收到的任务执行。';

async function threadOf(ctx, { cwd, name, turnModel, home, projectless, viaHub, ultra }) {
  const b = behaviorThreadParams(), sp = codexSearchPolicy({ viaHub, callerKind: ctx.kind });
  const search = sp.active && sp.mode === 'dynamic' ? await namespaceSpec(SEARCH_GROUP, ctx, cwd) : null;
  const tools = [search, ultra && await namespaceSpec(AGENTS_GROUP, ctx, cwd)].filter(Boolean);
  const limit = compactLimitFor(b.compactFrac, turnModel, { home });
  const instructions = [
    BRIEF(name),
    search && `联网查询用 ${SEARCH_NS}.web_search。`,
    b.instructions && '## 用户的自定义指令\n' + b.instructions,
    !projectless && codexMemorySection(ctx, cwd),
  ].filter(Boolean).join('\n\n');
  return { params: {
    developerInstructions: instructions,
    ...(tools.length ? { dynamicTools: tools } : {}),
    config: {
      ...b.config, ...memoryConfig({ generate: false, allowTools: true }),
      ...(search ? { web_search: 'disabled' } : {}), ...(limit ? { model_auto_compact_token_limit: limit } : {}),
      suppress_unstable_features_warning: true,
      agents: { enabled: false },   // Ultra 仅开放共享预算的 Bridge 工具，不再另开一组原生名额
      features: { ...approvals.homeFeatures({ userInputInDefaultMode: false }), memories: false },
    },
  } };
}

const ENDS = { completed: 'done', interrupted: 'stopped' };
const RESULT_MAX = 100_000;

/**
 * 跑一个外部子智能体，等它答完。
 * @param {object} args { task_name?, message, model?, reasoning_effort?, agent_id? }：给了 agent_id 就接着用那一个（带着它自己的上下文）
 * @param {{ callId?: string, signals?: (AbortSignal|null)[] }} o  callId = 这次工具调用的条目号，对话里那一行的 id；signals = 用户停止之外还要跟着停的
 * @returns {Promise<{ text: string, isError: boolean }>} 第一行是「agent_id=…」，主线程接着用同一个时填它
 */
const claimed = new Set();
export async function runExtAgent(ctx, caller, args, { callId = '', signals = [], index = null } = {}) {
  if (ctx.kind !== 'admin' || !caller?.sessionId || caller.done) throw new Error('子任务需要正在执行的管理员会话。');
  const gen = caller.workerParent || caller;
  const signal = AbortSignal.any([caller.abort.signal, gen.abort.signal, ...signals.filter(Boolean)]);
  const claim = args.agent_id;
  if (claim && claimed.has(claim)) throw new Error('该子任务已在执行。');
  if (claim) claimed.add(claim);
  try {
    return await withSlot(ctx, gen, signal, throttle => execute(ctx, gen, args, {
      callId: caller.workerCallId || callId, signal, index, throttle, nested: caller !== gen,
    }), caller !== gen);
  } finally { if (claim) claimed.delete(claim); }
}

async function execute(ctx, gen, args, { callId, signal, index, throttle, nested }) {
  const message = String(args.message || '').trim();
  if (!message) throw new Error('message 不能为空');
  const old = args.agent_id ? extAgent(ctx, args.agent_id) : null;
  if (args.agent_id && old?.parent !== gen.sessionId) throw new Error('这个对话没有派过这个子智能体，去掉 agent_id 另派一个。');
  if (old?.status === 'running') throw new Error('这个子智能体还在跑，等它答完再发。');
  if (nested && old) throw new Error('下级任务只能启动新任务。');
  const { route, model, effort, turnModel, speed, requested, accountId, ultra } = await workerRoute(ctx, gen, args, old, nested);
  const { server } = route;
  signal.throwIfAborted();
  const name = old?.name || nameFor(ctx, gen.sessionId, args.task_name);
  const slot = gen.sessionId + '/' + name, projectless = gen.projectId === PROJECTLESS;
  const plan = gen.planMode ? PLANNING : old?.planned ? PLANNED : '';
  const controller = new AbortController();
  const stop = AbortSignal.any([controller.signal, signal]);
  const send = (ev) => genEmit(gen, ev);
  const approve = approvals.approvalHandler(ctx, { getGen: () => gen, send: (ev) => send(ev?.type === 'perm_request' ? { ...ev, agent: name } : ev), signal: stop, interrupt: () => controller.abort() });
  // 子轮用自己的线程号核验调用；只开放搜索和显式启用的单层再委派。
  const own = { workerParent: gen, workerCallId: callId, accountId: route.accountId, agent: 'codex', sessionId: '', turnId: '', ctxKey: gen.ctxKey, cwd: gen.cwd, approvalPolicy: gen.approvalPolicy, sandbox: gen.sandbox, abort: { signal: stop }, events: [], subscribers: new Set(), done: false };
  const workerTools = callHandler(ctx, () => own);

  let id = '', status = 'error';
  naming.add(slot);
  try {
    const thread = await threadOf(ctx, { cwd: gen.cwd, name, turnModel, home: route.home, projectless, viaHub: !accountId, ultra });
    const context = {};
    if (plan) context['bridge.plan'] = { kind: 'application', value: plan };
    if (ultra || old?.ultra) context['bridge.ultra'] = { kind: 'application', value: ultra
      ? '用户已开启独立 Ultra。可主动使用 bridge_agents.run_batch 并行处理独立子任务；本层最多再派一层，名额不足自行完成。'
      : '已关闭独立 Ultra，不得继续派发。' };
    stop.throwIfAborted();
    const r = await server.runTurn({
      message, threadId: old?.id || null, model: turnModel, effort, serviceTier: accountId ? speed : null, cwd: gen.cwd, sandbox: gen.sandbox, approvalPolicy: gen.approvalPolicy,
      thread, writableRoots: projectless ? [] : codexMemoryRoots(ctx, gen.cwd), signal: stop,
      turn: { summary: reasoningSummaryOf(), ...(Object.keys(context).length ? { additionalContext: context } : {}) },
      onServerRequest: [(req, client) => (req?.params?.namespace === SEARCH_NS || (ultra && req?.params?.namespace === 'bridge_agents') ? workerTools(req, client) : undefined), approve],
      onSession: (tid) => {
        id = own.sessionId = tid;
        agentStarted(tid, { owner: ctx.key, parent: gen.sessionId, name, model, effort, speed, requested, accountId, ultra: !!ultra, ultraCapable: !!(old?.ultraCapable || ultra), planned: !!gen.planMode }, callId, controller, nested ? null : index);
        naming.delete(slot);
        send({ type: 'tool', tool: { kind: 'subagent', id: index != null || nested ? callId + ':' + tid : callId || tid,
          ...(index != null && !nested ? { batchCall: callId, batchIndex: index } : {}), activity: old ? 'interacted' : 'started', agentThreadId: tid, agentPath: agentPath(name) } });
      },
      onTurnStarted: (turnId) => { own.turnId = turnId; noteAgentTurn(id, controller, turnId); },
      // 名册的「正在做什么」与实时转录：bridge 自己接着的轮不进 agentLive，要另喂一份
      onNotification: (method, params) => { approve.onNotification(method, params); server.agentLive.note(method, params); },
    });
    status = controller.signal.aborted ? 'stopped' : ENDS[r.status] || 'error';
    if (/429|rate.limit|too many requests|限流/i.test(r.errorMsg || '')) throttle();
    const text = String(r.text || '').slice(0, RESULT_MAX), bad = status !== 'done';
    const reason = controller.signal.aborted ? '已单独停止此子智能体，收到新的续跑指令前请勿重试。' : r.errorMsg || (status === 'stopped' ? '被停止' : '未知错误');
    return { id, name, speed, model, effort, ultra, status, isError: bad, text: [`agent_id=${id} name=${name}` + (requested !== 'standard' ? ` speed=${speed}${requested !== speed ? ' requested=' + requested : ''}` : ''), bad && `没有完成：${reason}`, text].filter(Boolean).join('\n\n') };
  } finally {
    own.done = true;
    naming.delete(slot);
    if (id) {
      if (accountId && server.ready && !stop.aborted) await server.unloadIdleThread(id).catch(() => {});
      agentEnded(id, status);
    }
    touch(route.key);   // 长任务刚跑完别被空闲回收
  }
}
