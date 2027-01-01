// /api/codex/subagents*：子智能体名册、转录、审批与按轮控制。

import { assistantCaller } from '@bridge/core/runtime/user-only.mjs';
import { codexCtxOf, readJsonBody, replyError, replyJson } from './common.mjs';
import * as subagents from '../subagents/index.mjs';
import { agentPending } from '../subagents/approvals.mjs';
import { resumeAgents, stopAgent } from '../subagents/control.mjs';

export function registerCodexSubagentRoutes(router, { identify }) {
  const codexCtx = codexCtxOf(identify);
  const params = (url) => ({ session: url.searchParams.get('session'), agent: url.searchParams.get('agent'), cursor: url.searchParams.get('cursor') });

  for (const [name, fn] of [['stop', stopAgent], ['resume', resumeAgents]]) {
    router.on('POST', `/api/codex/subagents/${name}`, async (req, res) => {
      const ctx = codexCtx(req, res); if (!ctx) return;
      const body = await readJsonBody(req, res);
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        if (!res.headersSent) replyJson(res, 400, { error: '请求参数无效' });
        return;
      }
      try { replyJson(res, 200, await fn(ctx, body, { human: !assistantCaller(req) })); }
      catch (e) { replyError(res, e, 502); }
    });
  }

  router.on('GET', '/api/codex/subagents/pending', (req, res, url) => {
    const ctx = codexCtx(req, res); if (!ctx) return;
    try { replyJson(res, 200, agentPending(ctx, params(url), req)); }
    catch (e) { replyError(res, e, 502); }
  });

  router.on('GET', '/api/codex/subagents', async (req, res, url) => {
    const ctx = codexCtx(req, res); if (!ctx) return;
    try { replyJson(res, 200, await subagents.listAgents(ctx, params(url))); }
    catch (e) { replyError(res, e, 502); }
  });

  router.on('GET', '/api/codex/subagents/turns', async (req, res, url) => {
    const ctx = codexCtx(req, res); if (!ctx) return;
    try { replyJson(res, 200, await subagents.agentTurns(ctx, params(url))); }
    catch (e) { replyError(res, e, 502); }
  });

  router.on('GET', '/api/codex/subagents/stream', async (req, res, url) => {
    const ctx = codexCtx(req, res); if (!ctx) return;
    try { await subagents.streamAgent(ctx, params(url), res); }
    catch (e) { if (res.headersSent) res.end(); else replyError(res, e, 502); }
  });
}
