// Codex 功能扩展入口：ChatGPT · Codex 分页（常驻 codex app-server）。
// 钩子约定见核心 src/modules/registry.mjs 顶部。

import path from 'node:path';
import { codexInstalled, warmup as warmCodexAppServer } from './codex.mjs';
import { runCodexChat } from './agents/codex.mjs';
import * as codexProjects from './codex-projects.mjs';
import * as codexHist from './codex-history.mjs';
import { registerCodexHistoryRoutes } from './routes/codex.mjs';
import { registerCodexBrowserRoutes } from './routes/codex-browser.mjs';
import { agentEnabled } from '@bridge/core/runtime/agent-status.mjs';
import {
  CODEX_MODELS, CODEX_MODEL_DEFAULT, CODEX_EFFORT_DEFAULT, codexEffortAllowed, codexServiceTierAllowed,
} from '@bridge/core/config/capabilities.mjs';

// 要找到 Codex CLI（CODEX_BIN / 本机已装的 Codex）。
export function runnable() { return codexInstalled(); }

export function register(router, { authOk, identify }) {
  registerCodexBrowserRoutes(router);                          // loopback-only Codex MCP → shared workspace browser
  registerCodexHistoryRoutes(router, { authOk, identify });    // /api/codex/sessions, /api/codex/session, /api/codex/session/delete
}

// Codex rich clients use one resident App Server for all threads. Start it while
// bridge routes initialize so the first ChatGPT message does not pay CLI startup,
// config loading, skill discovery and MCP bootstrap latency.
// 只在 Codex 这个 agent 开着（装了 CLI、设置里没关）时预热——关着就别白起一个常驻进程。
export function startup() {
  if (agentEnabled('codex')) {
    warmCodexAppServer().catch((error) => {
      const m = String(error?.message || error);
      if (/ENOENT/.test(m)) console.log('[codex] 未找到 Codex CLI，ChatGPT / Codex 分页不可用（需要时见 README「可选功能」）');
      else console.warn('[codex] app-server warmup failed; the next turn will retry:', m);
    });
  } else {
    console.log('[codex] ChatGPT / Codex 未启用（没装 Codex CLI，或设置里关掉了），不预热');
  }
}

const replyJson = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };

// POST /api/chat agent:'codex'。模型与 effort 都由服务端按 capabilities 白名单夹紧，避免前端
// 随意透传 `-m` / `-c`。Luna 不支持 ultra，非法组合回落到 medium。项目制：会话绑定项目，
// 项目 = 本机目录 = 这一轮的 cwd（原在 routes/chat.mjs，原样搬来）。
export const chat = {
  codex: (req, res, { parsed, message, sessionId, ctx, attachments }) => {
    const codexModel = CODEX_MODELS.has(parsed.codexModel) ? parsed.codexModel : CODEX_MODEL_DEFAULT;
    const codexEffort = codexEffortAllowed(codexModel, parsed.codexEffort)
      ? parsed.codexEffort : CODEX_EFFORT_DEFAULT;
    const codexServiceTier = codexServiceTierAllowed(codexModel, parsed.codexServiceTier)
      ? parsed.codexServiceTier : null;
    let codexProject = null;
    let codexProjectId = parsed.codexProjectId ? String(parsed.codexProjectId) : '';
    if (sessionId) {
      let previous = codexHist.loadConversation(sessionId, ctx.codexHist);
      if (previous && !previous.projectId) {
        const workspaceProject = codexProjects.createProject(ctx.codexProjects, ctx, { path: ctx.cwd });
        codexHist.assignProject(sessionId, ctx.codexHist, workspaceProject);
        previous = codexHist.loadConversation(sessionId, ctx.codexHist);
      }
      if (previous?.projectId) {
        if (codexProjectId && codexProjectId !== previous.projectId) return replyJson(res, 400, { error: '不能把已有会话切换到另一个项目' });
        codexProjectId = previous.projectId;
      }
    }
    if (!codexProjectId) return replyJson(res, 400, { error: '请先选择或创建项目' });
    codexProject = codexProjects.getProject(ctx.codexProjects, codexProjectId);
    if (!codexProject) return replyJson(res, 400, { error: '项目不存在或无权访问' });
    try { codexProject = { ...codexProject, path: codexProjects.authorizeProjectPath(ctx, codexProject.path) }; }
    catch (e) { return replyJson(res, e?.status || 400, { error: e?.message || '项目路径不可用' }); }

    const files = attachments([codexProject.path]);
    const attachmentSet = new Set(files.map((p) => path.resolve(p)));
    const attachmentMeta = (Array.isArray(parsed.codexAttachmentMeta) ? parsed.codexAttachmentMeta : [])
      .filter((item) => item && typeof item.path === 'string' && attachmentSet.has(path.resolve(item.path)))
      .map((item) => ({
        path: path.resolve(item.path),
        name: String(item.name || path.basename(item.path)).slice(0, 260),
        kind: String(item.kind || '').slice(0, 20),
        mime: String(item.mime || '').slice(0, 120),
        size: Math.max(0, Number(item.size) || 0),
      }));
    if (!message && !files.length) { res.writeHead(400, { 'Content-Type': 'text/plain' }); res.end('empty message'); return; }
    return runCodexChat(req, res, { message, sessionId, codexModel, codexEffort, codexServiceTier, codexProject, attachments: files, attachmentMeta, ctx });
  },
};
