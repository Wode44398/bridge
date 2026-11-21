// Bridge-owned chat history for Codex CLI. Codex itself persists the real thread
// context under CODEX_HOME (~/.codex), keyed by thread_id, so "resume" hands the
// thread_id back to App Server's `thread/resume` — we do NOT replay turns into the
// prompt. This sidecar exists only so the phone UI gets a conversation list +
// transcript, and so we can gate resume to threads the caller actually owns
// (cross-user thread-id guessing is refused: an id must exist in the caller's dir).
//
// convId == codex thread_id. On-disk shape mirrors vertex-history.mjs so the phone
// session view can reuse the same /api/*/session response.
//
// Multi-user: every function takes an optional `dir` (defaults to the admin/global
// codex-history dir). Per-user callers pass their own .bridge/codex-history.
import { mkdirSync, readdirSync, readFileSync, existsSync, statSync, rmSync } from 'node:fs';
import { ID_RE, writeJson } from '@bridge/core/jsonfile.mjs';
import path from 'node:path';
import os from 'node:os';
import { DATA_ROOT } from '@bridge/core/runtime/paths.mjs';

const ROOT = DATA_ROOT;
export const HIST = path.join(ROOT, 'codex-history'); // admin / default
mkdirSync(HIST, { recursive: true });

const fileFor = (id, dir) => path.join(dir, id + '.json');

function attachmentKind(name = '') {
  const ext = path.extname(String(name)).slice(1).toLowerCase();
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'heic', 'heif', 'avif', 'svg'].includes(ext)) return 'image';
  if (['mp4', 'webm', 'mov', 'm4v', 'avi', 'mkv'].includes(ext)) return 'video';
  if (['mp3', 'wav', 'm4a', 'aac', 'ogg', 'flac', 'opus'].includes(ext)) return 'audio';
  if (ext === 'pdf') return 'pdf';
  if (['md', 'txt', 'json', 'csv', 'tsv', 'html', 'htm', 'js', 'mjs', 'ts', 'tsx', 'jsx', 'css', 'py', 'ps1', 'sh', 'yaml', 'yml', 'xml', 'log'].includes(ext)) return 'text';
  if (['doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx'].includes(ext)) return 'office';
  return 'file';
}

function legacyGeneratedAttachments(id) {
  const dir = path.join(os.homedir(), '.codex', 'generated_images', id);
  try {
    return readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => {
      const file = path.join(dir, entry.name);
      const st = statSync(file);
      return { name: entry.name, path: file, kind: attachmentKind(entry.name), size: st.size, source: 'generated' };
    });
  } catch { return []; }
}

function legacyUserTurn(turn, dir) {
  const text = String(turn?.text || '');
  const match = /^📎\s+([^\r\n]+)(?:\r?\n|$)/.exec(text);
  if (!match) return { text, attachments: [] };
  const uploadDir = path.resolve(dir) === path.resolve(HIST)
    ? path.join(ROOT, 'uploads') : path.join(path.dirname(dir), 'uploads');
  const attachments = match[1].split('、').map((value) => value.trim()).filter(Boolean).map((storedName) => {
    const file = path.join(uploadDir, path.basename(storedName));
    try {
      const st = statSync(file);
      if (!st.isFile()) return null;
      const name = path.basename(storedName).replace(/^\d{13}-/, '');
      return { name, path: file, kind: attachmentKind(name), size: st.size, source: 'upload' };
    } catch { return null; }
  }).filter(Boolean);
  return attachments.length ? { text: text.slice(match[0].length), attachments } : { text, attachments: [] };
}

export function listConversations(dir = HIST) {
  let names = [];
  try { names = readdirSync(dir).filter((n) => n.endsWith('.json')); } catch {}
  const out = [];
  for (const n of names) {
    const f = path.join(dir, n);
    try {
      const j = JSON.parse(readFileSync(f, 'utf8'));
      const st = statSync(f);
      out.push({
        id: j.id || n.slice(0, -5),
        title: j.title || '(无标题)',
        mtime: st.mtimeMs,
        projectId: j.projectId || null,
        projectName: j.projectName || '',
      });
    } catch {}
  }
  return out.sort((a, b) => b.mtime - a.mtime);
}

// Same shape as the Claude/Vertex /api/session response so the phone UI can reuse it.
export function loadConversation(id, dir = HIST) {
  if (!ID_RE.test(id)) return null;
  const f = fileFor(id, dir);
  if (!existsSync(f)) return null;
  try {
    const j = JSON.parse(readFileSync(f, 'utf8'));
    const messages = (j.turns || []).map((t) => {
      const legacy = t.role === 'user' && !Array.isArray(t.attachments) ? legacyUserTurn(t, dir) : null;
      return {
        role: t.role,
        text: legacy ? legacy.text : t.text,
        attachments: Array.isArray(t.attachments) ? t.attachments : (legacy?.attachments || []),
      };
    });
    const knownPaths = new Set(messages.flatMap((m) => m.attachments || []).map((item) => path.resolve(item.path || '')));
    const generated = legacyGeneratedAttachments(id).filter((item) => !knownPaths.has(path.resolve(item.path)));
    const lastAssistant = messages.findLast?.((m) => m.role === 'assistant')
      || [...messages].reverse().find((m) => m.role === 'assistant');
    if (lastAssistant && generated.length) lastAssistant.attachments = (lastAssistant.attachments || []).concat(generated);
    return {
      projectId: j.projectId || null,
      projectName: j.projectName || '',
      messages,
      contextUsage: j.contextUsage || null,
    };
  } catch { return null; }
}

// Does the caller own this thread? Gate for resume (prevents cross-user resume of a
// guessed thread_id, and treats a deleted/unknown id as "start fresh").
export function owns(id, dir = HIST) {
  return ID_RE.test(id) && existsSync(fileFor(id, dir));
}

export function appendTurn(id, userText, agentText, dir = HIST, meta = {}) {
  if (!ID_RE.test(id)) return;
  try { mkdirSync(dir, { recursive: true }); } catch {}
  const f = fileFor(id, dir);
  let j = { id, title: '', created: Date.now(), turns: [] };
  if (existsSync(f)) { try { j = JSON.parse(readFileSync(f, 'utf8')); } catch {} }
  if (!j.turns) j.turns = [];
  if (meta.contextUsage) j.contextUsage = meta.contextUsage;
  if (!j.projectId && meta.projectId) j.projectId = meta.projectId;
  if (!j.projectName && meta.projectName) j.projectName = meta.projectName;
  if (!j.title && (userText || meta.titleHint)) j.title = String(userText || meta.titleHint).replace(/\s+/g, ' ').slice(0, 60);
  j.turns.push({ role: 'user', text: userText, attachments: Array.isArray(meta.userAttachments) ? meta.userAttachments : [] });
  j.turns.push({ role: 'assistant', text: agentText, attachments: Array.isArray(meta.assistantAttachments) ? meta.assistantAttachments : [] });
  j.updated = Date.now();
  writeJson(f, j);
}

// Attach legacy sidecars (created before projects existed) to a real project.
// This is intentionally idempotent: project-bound conversations are never moved.
export function assignUnassignedProject(dir = HIST, project) {
  if (!project?.id) return 0;
  let names = [];
  try { names = readdirSync(dir).filter((n) => n.endsWith('.json')); } catch {}
  let changed = 0;
  for (const name of names) {
    const f = path.join(dir, name);
    try {
      const j = JSON.parse(readFileSync(f, 'utf8'));
      if (j.projectId) continue;
      j.projectId = project.id;
      j.projectName = project.name || '';
      writeJson(f, j);
      changed++;
    } catch {}
  }
  return changed;
}

export function assignProject(id, dir = HIST, project) {
  if (!ID_RE.test(id) || !project?.id) return false;
  const f = fileFor(id, dir);
  if (!existsSync(f)) return false;
  try {
    const j = JSON.parse(readFileSync(f, 'utf8'));
    if (j.projectId) return j.projectId === project.id;
    j.projectId = project.id;
    j.projectName = project.name || '';
    writeJson(f, j);
    return true;
  } catch { return false; }
}

export function removeConversation(id, dir = HIST) {
  if (!ID_RE.test(id)) return false;
  try { rmSync(fileFor(id, dir), { force: true }); return true; } catch { return false; }
}
