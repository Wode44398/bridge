// Codex CLI sidecar endpoints — conversation list / get / delete, scoped to the
// caller's own codex-history dir. The runChat path lives in agents/codex.mjs.

import { readBody } from '@bridge/core/runtime/body.mjs';
import * as codexHist from '../codex-history.mjs';
import * as codexProjects from '../codex-projects.mjs';
import { requireCtx } from '@bridge/core/runtime/identity.mjs';
import { writeSseHeaders } from '@bridge/core/runtime/sse.mjs';
import { getCurrentGen, genWrite, genSubscribe } from '@bridge/core/runtime/gen.mjs';
import { realpathSync, statSync } from 'node:fs';
import { isPathInside, streamFile } from '@bridge/core/runtime/http-file.mjs';
import { isHtmlFile, respondHtmlSite } from '@bridge/core/runtime/html-site.mjs';
import os from 'node:os';
import path from 'node:path';

function streamArtifact(req, res, file, downloadName, download) {
  const st = statSync(file);
  if (!st.isFile()) throw Object.assign(new Error('not found'), { status: 404 });
  streamFile(req, res, file, {
    stat: st,
    name: downloadName || file,
    safeMime: true,
    cacheControl: 'private, max-age=3600',
    downloadName: downloadName || path.basename(file),
    download,
  });
}

export function registerCodexHistoryRoutes(router, { authOk, identify }) {
  const codexCtx = (req, res) => {
    const ctx = requireCtx(identify, req, res);
    if (!ctx) return null;
    if (!ctx.allowCodex) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Codex 仅对 Pro 用户开放' }));
      return null;
    }
    return ctx;
  };
  const migrateLegacySessions = (ctx) => {
    const hasLoose = codexHist.listConversations(ctx.codexHist).some((session) => !session.projectId);
    if (!hasLoose) return;
    const workspaceProject = codexProjects.createProject(ctx.codexProjects, ctx, { path: ctx.cwd });
    codexHist.assignUnassignedProject(ctx.codexHist, workspaceProject);
  };

  const liveGen = (ctx) => getCurrentGen(`codex:${ctx.key}`);

  router.on('GET', '/api/codex/usage', async (req, res) => {
    const ctx = codexCtx(req, res); if (!ctx) return;
    const { readUsage } = await import('../codex.mjs');
    const usage = await readUsage();
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(usage));
  });

  router.on('GET', '/api/codex/active', (req, res) => {
    const ctx = codexCtx(req, res); if (!ctx) return;
    const gen = liveGen(ctx);
    const active = !!(gen && !gen.done);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      active,
      sessionId: active ? (gen.sessionId || null) : null,
      projectId: active ? (gen.projectId || null) : null,
      userText: active ? (gen.userText || '') : '',
      startedAt: active ? (gen.startedAt || 0) : 0,
    }));
  });

  router.on(['GET', 'POST'], '/api/codex/attach', (req, res) => {
    const ctx = codexCtx(req, res); if (!ctx) return;
    const gen = liveGen(ctx);
    if (!gen) { res.writeHead(204); res.end(); return; }
    writeSseHeaders(res);
    genWrite(res, {
      type: 'attach', agent: 'codex', userText: gen.userText || '',
      sessionId: gen.sessionId || null, projectId: gen.projectId || null,
      done: !!gen.done, elapsedMs: Math.max(0, Date.now() - (gen.startedAt || Date.now())),
    });
    for (const event of gen.events) genWrite(res, event);
    if (gen.done) { res.end(); return; }
    genSubscribe(gen, res);
  });

  router.on('POST', '/api/codex/stop', (req, res) => {
    const ctx = codexCtx(req, res); if (!ctx) return;
    const gen = liveGen(ctx);
    if (gen && !gen.done) { try { gen.abort.abort(); } catch {} }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });

  router.on('GET', '/api/codex/sessions', (req, res) => {
    const ctx = codexCtx(req, res); if (!ctx) return;
    migrateLegacySessions(ctx);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ sessions: codexHist.listConversations(ctx.codexHist) }));
  });

  router.on('GET', '/api/codex/projects', (req, res) => {
    const ctx = codexCtx(req, res); if (!ctx) return;
    migrateLegacySessions(ctx);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ projects: codexProjects.listProjects(ctx.codexProjects) }));
  });

  router.on('POST', '/api/codex/project/create', async (req, res) => {
    const ctx = codexCtx(req, res); if (!ctx) return;
    let body; try { body = JSON.parse(await readBody(req)); } catch { res.writeHead(400); res.end('bad json'); return; }
    try {
      const project = codexProjects.createProject(ctx.codexProjects, ctx, body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, project }));
    } catch (e) {
      res.writeHead(e?.status || 400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e?.message || '无法创建项目' }));
    }
  });

  router.on('GET', '/api/codex/session', (req, res, url) => {
    const ctx = codexCtx(req, res); if (!ctx) return;
    migrateLegacySessions(ctx);
    const data = codexHist.loadConversation(url.searchParams.get('id') || '', ctx.codexHist);
    if (!data) { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('not found'); return; }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(data));
  });

  router.on('GET', '/api/codex/artifact', (req, res, url) => {
    const ctx = codexCtx(req, res); if (!ctx) return;
    const id = String(url.searchParams.get('id') || '');
    const requested = String(url.searchParams.get('path') || '');
    if (!requested) { res.writeHead(400, { 'Content-Type': 'text/plain' }); res.end('missing path'); return; }
    try {
      const file = realpathSync(requested);
      const roots = [ctx.uploads];
      if (id) {
        const conversation = codexHist.loadConversation(id, ctx.codexHist);
        if (!conversation) throw Object.assign(new Error('not found'), { status: 404 });
        roots.push(path.join(os.homedir(), '.codex', 'generated_images', id));
        if (conversation.projectId) {
          const project = codexProjects.getProject(ctx.codexProjects, conversation.projectId);
          if (project) roots.push(codexProjects.authorizeProjectPath(ctx, project.path));
        }
      }
      if (!roots.some((root) => isPathInside(file, root))) throw Object.assign(new Error('forbidden'), { status: 403 });
      if (url.searchParams.get('site') === '1' && isHtmlFile(file)) return respondHtmlSite(res, file, roots.filter((root) => isPathInside(file, root)));
      streamArtifact(req, res, file, url.searchParams.get('name') || path.basename(file), url.searchParams.get('dl') === '1');
    } catch (error) {
      if (res.headersSent) { try { res.destroy(error); } catch {} return; }
      res.writeHead(error?.status || 404, { 'Content-Type': 'text/plain' });
      res.end(error?.status === 403 ? 'forbidden' : 'not found');
    }
  });

  router.on('POST', '/api/codex/session/delete', async (req, res) => {
    const ctx = codexCtx(req, res); if (!ctx) return;
    let body; try { body = JSON.parse(await readBody(req)); } catch { res.writeHead(400); res.end('bad json'); return; }
    const id = String(body.id || '');
    const ok = codexHist.removeConversation(id, ctx.codexHist);
    let codexDeleted = false;
    if (ok) {
      try {
        const codex = await import('../codex.mjs');
        codexDeleted = await codex.deleteThread(id);
      } catch {}
    }
    res.writeHead(ok ? 200 : 400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok, codexDeleted }));
  });
}
