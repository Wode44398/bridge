// Codex 的 bridge 工具：编排入口。
//   线程参数（threadTooling）：扩展中心连接器与技能 + bridge 工具——新会话走工具中枢（动态工具，hub.mjs），
//   老会话（sidecar 没有 tooling 标记）照旧挂两个 stdio MCP（legacy-mcp.mjs）。
//   服务端请求（toolCallHandler）：item/tool/call → 工具中枢。
//   逐轮上下文（turnContext）：turn/start 的 additionalContext（只给中枢的线程：老线程没有那些工具，说了反而误导）。
//   一轮开跑 / 收尾（turnStarted / turnEnded）：会话协作、拉取请求、电脑连接这几组要在轮边界上做的事。

import { boxed } from '@bridge/core/runtime/member-box.mjs';
import { behaviorSettings } from '../settings.mjs';
import { styleContext } from '../settings/style.mjs';
import { legacyBridgeMcp } from './legacy-mcp.mjs';
import { extensionParams } from './extensions.mjs';
import * as hub from './hub.mjs';
import { codexMemoryTurnNote } from '../collab-memory.mjs';
import { renderBlocks } from '../prompt/sections.mjs';
import { localHome } from '../pool/homes.mjs';
import { compareTools, withToolUpdates } from './updates.mjs';
import { toolRollout } from './rollout.mjs';
import { dynamicToolTokens } from '../context/parts.mjs';
import { HUB_ID } from '../hub/provider.mjs';
import { PROJECTLESS } from '../projectless.mjs';
import { LOCAL_ID, serverForThread } from '../pool/index.mjs';
import { ownsThread, threadAccount } from '../ownership.mjs';

/**
 * 这次起 / 恢复线程要带的参数。
 * @param {object} ctx 身份
 * @param {{ cwd:string, server:any, tooling?:string|null, resume:boolean, viaHub?:boolean, threadId?:string|null }} o
 *   tooling：会话 sidecar 里记的工具形态（新会话不给）；resume：有没有已存在的线程 id
 * @returns {Promise<{ params:object, blocks:[string,string][][], tooling:string|null, onBound:(id:string)=>void, onFailed:()=>void }>}
 *   blocks：说明原文，一块是几行 [段名, 文字]（系统提示词预设按段名开关）；params.developerInstructions 是它们拼好的样子
 *   tooling：这个线程的工具形态，新会话要写进 sidecar（以后 resume 据此判断还要不要挂旧 MCP）
 */
export async function threadTooling(ctx, { cwd, server, tooling = null, resume = false, viaHub = false, threadId = null }) {
  const admin = ctx?.kind === 'admin';
  const ext = await extensionParams({ admin });
  const blocks = ext.instructions.map((text) => [['extensions', text]]);
  const mcpServers = { ...ext.mcpServers };
  const params = {};
  let legacy = null;
  let form = tooling || null;
  let updates = null, incomplete = false, frozenToolTokens;

  const useHub = resume ? hub.isHub(form) : hub.enabledFor(ctx);
  if (useHub && !hub.enabledFor(ctx)) {
    // 已有动态工具的会话被停用时，也不额外挂上需要本机凭据的早期 MCP。
    form = null;
  } else if (useHub) {
    if (!resume || threadId) {
      const built = await hub.threadSpec(ctx, { cwd, viaHub });
      incomplete = built.incomplete;
      if (!resume) {
        form = built.tooling;
        if (built.dynamicTools.length) params.dynamicTools = built.dynamicTools;
      } else if (!incomplete) {
        const home = server?.home || (server?.id === 'local' ? localHome() : null);
        // 刚预热的空线程还没有记录；历史暂时读不到时仍按原清单续聊。
        const source = await toolRollout(home, threadId).catch(() => null);
        if (source) {
          frozenToolTokens = dynamicToolTokens(source.tools);
          updates = compareTools(source.tools, built.dynamicTools);
          if (updates.canCall) form = built.tooling;
        }
      }
      blocks.unshift(built.parts);
    } else {
      // 动态工具随线程冻结，resume 不重给；指令照样带上（进程重启后首次 resume 时与旧逻辑同口径）
      blocks.unshift(hub.threadInstructionParts(ctx, { cwd }));
    }
  } else {
    form = null;
    // 老形态的工具是另起的本机进程、回头连服务端的端口：成员沙箱里连不到，不挂
    legacy = await legacyBridgeMcp({ workDir: cwd, browserEnabled: !!ctx?.shell && !boxed(ctx), admin });
    blocks.unshift(...legacy.instructions.map((text) => [['legacy', text]]));
    for (const [key, server0] of Object.entries(legacy.mcpServers)) if (!(key in mcpServers)) mcpServers[key] = server0;
  }

  const instructions = renderBlocks(blocks);
  if (instructions) params.developerInstructions = instructions;
  if (Object.keys(mcpServers).length) params.config = { mcp_servers: mcpServers };
  return {
    params,
    blocks,
    tooling: form, updates, incomplete, frozenToolTokens,
    onBound: (threadId) => { legacy?.bind(server, threadId); },
    onFailed: () => { legacy?.release(); },
  };
}

/** item/tool/call 的处理器（挂在这一轮的线程上）。getGen：这一轮的 gen。 */
export function toolCallHandler(ctx, getGen) {
  return hub.callHandler(ctx, getGen, async (gen, client) => {
    const id = gen.sessionId;
    if (gen.source !== 'codex' || !ownsThread(ctx, id)) return null;
    const accountId = threadAccount(id) || LOCAL_ID;
    const route = serverForThread(ctx, { accountId });
    if (!route || route.server !== client || gen.accountId !== accountId) return null;
    const source = await toolRollout(route.home, id);
    const identity = gen.projectId === PROJECTLESS ? { ...ctx, projectless: true } : ctx;
    const spec = await hub.threadSpec(identity, { cwd: gen.cwd, viaHub: accountId === HUB_ID });
    return spec.incomplete ? null : compareTools(source.tools, spec.dynamicTools);
  });
}

/** 子智能体续跑也能使用旧线程补入的外部委派工具，但仍受当前账号和身份限制。 */
export async function canDispatchExternal(ctx, t) {
  if (!hub.enabledFor(ctx) || t.accountId === HUB_ID || !hub.isHub(t.meta?.tooling)
    || !hub.enabledGroups(ctx).some(g => g.key === 'agents')) return false;
  if (hub.hasExtAgents(t.meta.tooling)) return true;
  const source = await toolRollout(t.home, t.sessionId).catch(() => null);
  if (!source) return false;
  const spec = await hub.threadSpec(ctx, { cwd: t.cwd });
  const delta = compareTools(source.tools, spec.dynamicTools);
  return !spec.incomplete && hub.hasExtAgents(spec.tooling) && (delta.canCall || !delta.changes.has('bridge_agents.run_agent'));
}

/** 这一轮的 additionalContext（没有就 null）。tooling：threadTooling 返回的这个线程的工具形态。 */
// 老形态的线程（没有中枢工具）只给共用记忆那一片：它不涉及工具，协作空间外是空的（照旧 null）
export function turnContext(ctx, gen, tooling = null, updates = null) {
  return withToolUpdates(styleContext(toolContext(ctx, gen, tooling), behaviorSettings()), gen, updates);
}

function toolContext(ctx, gen, tooling) {
  if (hub.isHub(tooling)) return hub.turnContext(ctx, gen);
  const mem = gen?.promptOff?.has('memory') ? '' : codexMemoryTurnNote(ctx, gen);
  return mem ? { 'bridge.memory': { kind: 'application', value: mem } } : null;
}

/** 这个线程有没有派外部子智能体的工具。 */
export const hasExtAgents = hub.hasExtAgents;

/** 一轮开跑（gen 上的这一轮上下文已就绪；新会话此时还没有 sessionId）。 */
export function turnStarted(ctx, gen) {
  hub.turnStarted(ctx, gen);
}

/** 认领的轮开工后才认出是用户在 Codex 里排队的那条（D9）：补一次「真人发话」。 */
export function userTurn(ctx, gen) {
  hub.userTurn(ctx, gen);
}

/** 一轮收尾。info：{ text（最终回复）, status } */
export function turnEnded(ctx, gen, info) {
  hub.turnEnded(ctx, gen, info);
}
