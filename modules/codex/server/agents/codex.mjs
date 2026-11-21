// Codex chat branch. Drives the resident `codex app-server` (../codex.mjs) and
// maps its JSON-RPC event stream onto the bridge's shared SSE shape. Codex owns the
// real thread under CODEX_HOME, so unlike Vertex we don't replay history — we hand
// back the thread_id to resume. The sidecar (codex-history.mjs) is only for the
// phone's session list and for gating resume to threads the caller owns.

import * as codexHist from '../codex-history.mjs';
import { writeSseHeaders, startMultiHeartbeat } from '@bridge/core/runtime/sse.mjs';
import {
  getCurrentGen, setCurrentGen, clearCurrentGenIfMatches,
  genEmit, genSubscribe, genFinish,
} from '@bridge/core/runtime/gen.mjs';
import { readdirSync, realpathSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import { fileExtension, isPathInside, mimeType } from '@bridge/core/runtime/http-file.mjs';

const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'heic', 'heif', 'avif']);
const VIDEO_EXT = new Set(['mp4', 'webm', 'mov', 'm4v', 'avi', 'mkv']);
const AUDIO_EXT = new Set(['mp3', 'wav', 'm4a', 'aac', 'ogg', 'flac', 'opus']);
const ARTIFACT_EXT = 'png|jpe?g|gif|webp|bmp|heic|heif|avif|svg|pdf|md|txt|json|csv|tsv|html?|mp4|webm|mov|m4v|avi|mkv|mp3|wav|m4a|aac|ogg|flac|opus|docx?|xlsx?|pptx?|zip|tar|gz';

function kindOf(name = '') {
  const ext = fileExtension(name);
  if (IMAGE_EXT.has(ext) || ext === 'svg') return 'image';
  if (VIDEO_EXT.has(ext)) return 'video';
  if (AUDIO_EXT.has(ext)) return 'audio';
  if (ext === 'pdf') return 'pdf';
  if (['md', 'txt', 'json', 'csv', 'tsv', 'html', 'htm', 'js', 'mjs', 'ts', 'tsx', 'jsx', 'css', 'py', 'ps1', 'sh', 'yaml', 'yml', 'xml', 'log'].includes(ext)) return 'text';
  if (['doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx'].includes(ext)) return 'office';
  return 'file';
}
function artifactFor(file, source = 'generated') {
  try {
    const real = realpathSync(file);
    const st = statSync(real);
    if (!st.isFile()) return null;
    return { name: path.basename(real), path: real, kind: kindOf(real), size: st.size, mime: mimeType(real, { fallback: '' }), source };
  } catch { return null; }
}
function generatedFiles(threadId) {
  if (!threadId) return [];
  const dir = path.join(os.homedir(), '.codex', 'generated_images', threadId);
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => path.join(dir, entry.name));
  } catch { return []; }
}
function isInside(file, root) {
  return isPathInside(file, root);
}
export function pathsFromText(value, cwd, source) {
  const text = String(value || '');
  const out = [];
  // A bare path mentioned while explaining work is not a deliverable. Requiring
  // an actual Markdown link makes the author's intent explicit and avoids turning
  // every README/source path in a status report into an attachment card.
  const linked = new RegExp('\\]\\(([^)\\r\\n]+?\\.(?:' + ARTIFACT_EXT + '))\\)', 'gi');
  let match;
  while ((match = linked.exec(text))) {
    const raw = match[1].trim();
    if (!raw || /^(?:https?|data):/i.test(raw)) continue;
    out.push({ path: path.isAbsolute(raw) ? raw : path.resolve(cwd, raw), source });
  }
  return out;
}
export function pathsFromTool(tool, cwd) {
  const out = [];
  // Tool stdout and generic file-change lists are diagnostic evidence, not user
  // deliverables. Only an explicit image content item is safe to surface here;
  // other files must be linked from the final answer or come from generated_images.
  if (tool?.kind === 'dynamic_tool' && tool.status === 'completed') {
    for (const item of (tool.contentItems || [])) {
      if (item?.type === 'inputImage' && /^file:/i.test(item.imageUrl || '')) {
        try { out.push({ path: fileURLToPath(item.imageUrl), source: 'dynamic_tool' }); } catch {}
      }
    }
  }
  return out;
}

export function codexGenKey(key = 'admin') { return `codex:${key}`; }

export async function runCodexChat(req, res, { message, sessionId, codexModel, codexEffort, codexServiceTier = null, codexProject, attachments, attachmentMeta, ctx }) {
  const histDir = (ctx && ctx.codexHist) || undefined; // undefined -> default HIST (admin)
  const genKey = codexGenKey(ctx?.key || 'admin');
  const previous = getCurrentGen(genKey);
  if (previous && !previous.done) {
    res.writeHead(409, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: '已有 Codex 任务正在执行，请等待完成或先停止当前任务' }));
    return;
  }
  writeSseHeaders(res);
  const abort = new AbortController();
  let settleGen;
  const gen = {
    agent: 'codex',
    sessionId: sessionId || null,
    projectId: codexProject?.id || null,
    userText: message,
    events: [],
    subscribers: new Set(),
    abort,
    done: false,
    startedAt: Date.now(),
    settled: new Promise((resolve) => { settleGen = resolve; }),
  };
  setCurrentGen(genKey, gen);
  genSubscribe(gen, res);
  const send = (obj) => genEmit(gen, obj);
  const hb = startMultiHeartbeat(gen.subscribers);

  // Resume only a thread this caller owns (id present in their sidecar). A stale /
  // unknown / cross-user id silently starts a fresh thread instead of leaking access.
  const resumeId = (sessionId && codexHist.owns(sessionId, histDir)) ? sessionId : undefined;

  // Image files use App Server's native localImage input; other files are passed as
  // guarded absolute paths in the prompt so Codex can inspect them with its tools.
  // The route has already proved every path belongs to this caller's uploads/cwd.
  const imageExt = /\.(?:png|jpe?g|webp|gif)$/i;
  const images = (attachments || []).filter((p) => imageExt.test(p));
  const metaByPath = new Map((attachmentMeta || []).map((item) => [path.resolve(item.path), item]));
  const userAttachments = (attachments || []).map((file) => {
    const meta = metaByPath.get(path.resolve(file)) || {};
    let size = Number(meta.size) || 0;
    if (!size) { try { size = statSync(file).size; } catch {} }
    return {
      name: String(meta.name || path.basename(file)), path: file,
      kind: kindOf(meta.name || file), size, mime: String(meta.mime || mimeType(meta.name || file, { fallback: '' })), source: 'upload',
    };
  });
  const attNote = (attachments && attachments.length)
    ? '本轮附件（只处理这些已授权路径）：\n' + attachments.map((p) => '- ' + p).join('\n') + '\n\n' : '';
  const userText = attNote + message;

  // admin keeps full power (matches its shell access); sandboxed users are confined
  // to workspace writes within their own folder.
  const sandbox = ctx && ctx.kind === 'admin' ? 'danger-full-access' : 'workspace-write';

  let sessionSent = false;
  let acc = ''; // streamed assistant text — keep so a mid-stream cut still lands in history
  const artifactCandidates = new Map();
  const cwd = codexProject?.path || (ctx ? ctx.cwd : process.cwd());
  const generatedBefore = new Set(generatedFiles(resumeId).map((file) => path.resolve(file)));

  try {
    const codex = await import('../codex.mjs');
    const r = await codex.runTurn({
      message: userText,
      threadId: resumeId,
      model: codexModel,
      effort: codexEffort,
      serviceTier: codexServiceTier,
      images,
      cwd,
      sandbox,
      browserEnabled: !!ctx?.shell,
      // 扩展中心注入仅 admin（连接器可能携带主机凭据，Pro/沙箱不吃）。
      extensions: !!(ctx && ctx.kind === 'admin'),
      signal: abort.signal,
      onSession: (tid) => {
        sessionSent = true;
        gen.sessionId = tid;
        send({ type: 'session', sessionId: tid, model: codexModel, effort: codexEffort, serviceTier: codexServiceTier });
      },
      onText: (d) => { acc += d; send({ type: 'text', text: d }); },
      onUsage: (contextUsage) => send({ type: 'context-usage', sessionId: gen.sessionId, contextUsage }),
      onCommentary: (d, meta = {}) => send({ type: 'commentary', itemId: meta.itemId || '', text: d }),
      onThinking: (d, meta = {}) => send({
        type: 'reasoning', itemId: meta.itemId || '', summaryIndex: meta.summaryIndex ?? 0, text: d,
      }),
      onTool: (t) => {
        for (const candidate of pathsFromTool(t, cwd)) artifactCandidates.set(path.resolve(candidate.path), candidate.source);
        const publicTool = t?.kind === 'dynamic_tool' ? { ...t, contentItems: undefined } : t;
        send({ type: 'tool', tool: publicTool });
        // 文件改动落盘（apply_patch 完成）→ 推 fs 事件：打开中的文档预览实时跟盘
        //（与 Claude 分页同一事件形状，前端 fsSync 共用）。
        if (t?.kind === 'file_change' && t.status === 'completed') {
          for (const ch of (Array.isArray(t.changes) ? t.changes : [])) {
            const p = ch && ch.path ? String(ch.path) : '';
            if (p) send({ type: 'fs', path: path.isAbsolute(p) ? p : path.resolve(cwd, p) });
          }
        }
      },
    });

    const convId = r.threadId || resumeId || null;
    if (!sessionSent && convId) send({ type: 'session', sessionId: convId, model: codexModel, effort: codexEffort, serviceTier: codexServiceTier });
    for (const file of generatedFiles(convId)) {
      if (!generatedBefore.has(path.resolve(file))) artifactCandidates.set(path.resolve(file), 'generated');
    }
    for (const candidate of pathsFromText(r.text, cwd, 'assistant_link')) {
      artifactCandidates.set(path.resolve(candidate.path), candidate.source);
    }
    const assistantAttachments = [];
    const artifactRoots = [cwd, ctx?.uploads, convId ? path.join(os.homedir(), '.codex', 'generated_images', convId) : ''].filter(Boolean);
    for (const [file, source] of artifactCandidates) {
      const artifact = artifactFor(file, source);
      if (!artifact) continue;
      if (!artifactRoots.some((root) => isInside(artifact.path, root))) continue;
      assistantAttachments.push(artifact);
      if (assistantAttachments.length >= 12) break;
    }

    const commonMeta = {
      contextUsage: r.contextUsage,
      projectId: codexProject?.id,
      projectName: codexProject?.name,
      titleHint: message || userAttachments.map((a) => a.name).join('、'),
      userAttachments,
      assistantAttachments,
    };
    if (r.status === 'completed' && !r.isError && String(r.text || '').trim()) {
      if (convId) { try { codexHist.appendTurn(convId, message, r.text || '', histDir, commonMeta); } catch {} }
      send({ type: 'done', result: r.text || '', status: 'completed', isError: false, cost: 0, sessionId: convId, usage: r.usage || undefined, attachments: assistantAttachments });
    } else if (r.status === 'interrupted') {
      const stored = String(r.text || '').trim()
        ? `${r.text}\n\n*（任务已停止）*`
        : '*（任务已停止，尚未生成最终答复）*';
      if (convId) { try { codexHist.appendTurn(convId, message, stored, histDir, commonMeta); } catch {} }
      send({ type: 'interrupted', result: r.text || '', status: 'interrupted', sessionId: convId, usage: r.usage || undefined, attachments: assistantAttachments });
    } else {
      const why = r.errorMsg || 'Codex 未生成最终答复';
      if (convId && String(r.text || '').trim()) {
        try { codexHist.appendTurn(convId, message, `${r.text}\n\n*（任务失败：${why}）*`, histDir, commonMeta); } catch {}
      }
      send({ type: 'error', status: r.status || 'failed', message: 'Codex 调用失败：' + why, result: r.text || '', sessionId: convId, attachments: assistantAttachments });
    }
  } catch (err) {
    // Disconnect/crash after some text streamed: persist the partial so reopening the
    // conversation still shows it (needs a known thread id; on turn 1 a pre-id crash
    // has nowhere to file it — acceptable, nothing was shown either).
    if (acc.trim() && resumeId) {
      try {
        codexHist.appendTurn(resumeId, message, acc + '\n\n*（连接中断，回答到此截断）*', histDir, {
          projectId: codexProject?.id,
          projectName: codexProject?.name,
          titleHint: message || userAttachments.map((a) => a.name).join('、'),
          userAttachments,
        });
      } catch {}
    }
    send({ type: 'error', message: 'Codex 调用失败：' + String(err?.message ?? err) });
  } finally {
    clearInterval(hb);
    genFinish(gen);
    if (settleGen) settleGen();
    // Keep a completed Codex event buffer longer than Claude's default: mobile
    // background/network transitions can easily last several minutes.
    setTimeout(() => { clearCurrentGenIfMatches(genKey, gen); }, 5 * 60_000).unref?.();
  }
}
