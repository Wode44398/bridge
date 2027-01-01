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
import { isDeepStrictEqual } from 'node:util';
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

function legacyGeneratedAttachments(id, home) {
  if (Array.isArray(home)) return home.flatMap((h) => legacyGeneratedAttachments(id, h));
  const dir = path.join(home || path.join(os.homedir(), '.codex'), 'generated_images', id);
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

function latestOf(turns) {
  const last = turns?.at(-1);
  if (!last?.record) return {};
  const { at, status, turnId, report, nativeId } = last.record;
  return { latest: { at, status, turnId, ...(nativeId ? { nativeId } : {}), report, preview: String(last.text || '').slice(0,180) } };
}
export function listConversations(dir = HIST, { inbox = false } = {}) {
  let names = [];
  try { names = readdirSync(dir).filter((n) => n.endsWith('.json')); } catch {}
  const out = [];
  for (const n of names) {
    const f = path.join(dir, n);
    try {
      const j = JSON.parse(readFileSync(f, 'utf8'));
      // 侧栏按聊天时间排，重命名、迁移账号等也会重写文件。分叉带有父会话的旧记录，最早按分叉时刻算。
      const at = j.turns?.length ? j.turns.at(-1)?.record?.at || j.updated : j.created;
      const mtime = inbox && at ? Math.max(j.created || 0, at)
        : (j.desktop && j.updated) || statSync(f).mtimeMs;
      out.push({
        id: j.id || n.slice(0, -5),
        title: j.title || '无标题',
        mtime,
        ...(j.pinned ? { pinned: true } : {}),
        projectId: j.projectId || null,
        projectName: j.projectName || '',
        ...(j.workspacePath ? { workspacePath: j.workspacePath } : {}),
        accountId: j.accountId || null,
        parentId: j.parentId || null,
        archived: j.archived === true,
        ...(inbox ? latestOf(j.turns) : {}),
        ...(inbox && j.contextUsage?.compacted ? { compactedUsage: j.contextUsage } : {}),
      });
    } catch {}
  }
  return out.sort((a, b) => b.mtime - a.mtime);
}

// Same shape as the Claude/Vertex /api/session response so the phone UI can reuse it.
// home：会话所属号的 CODEX_HOME（生图目录在那里），可以是几个；不给 = 本机 ~/.codex
// home 不给（内部调用）= 本机 ~/.codex；给 null = 不补生图（不是本人的会话：别把别人线程的生图清单带出来）
export function loadConversation(id, dir = HIST, { home, journal = false } = {}) {
  if (!ID_RE.test(id)) return null;
  const f = fileFor(id, dir);
  if (!existsSync(f)) return null;
  try {
    const j = JSON.parse(readFileSync(f, 'utf8'));
    const messages = (j.turns || []).map((t) => {
      const legacy = t.role === 'user' && !Array.isArray(t.attachments) ? legacyUserTurn(t, dir) : null;
      return {
        role: t.role,
        ...(t.record ? { record: journal ? t.record : { turnId: t.record.turnId, ...(t.record.switches ? { switches: t.record.switches } : {}), ...(t.record.stuck ? { stuck: t.record.stuck } : {}) } } : {}),
        text: legacy ? legacy.text : t.text,
        attachments: Array.isArray(t.attachments) ? t.attachments : (legacy?.attachments || []),
      };
    });
    const knownPaths = new Set(messages.flatMap((m) => m.attachments || []).map((item) => path.resolve(item.path || '')));
    const generated = (home === null ? [] : legacyGeneratedAttachments(id, home)).filter((item) => !knownPaths.has(path.resolve(item.path)));
    const lastAssistant = messages.findLast?.((m) => m.role === 'assistant')
      || [...messages].reverse().find((m) => m.role === 'assistant');
    if (lastAssistant && generated.length) lastAssistant.attachments = (lastAssistant.attachments || []).concat(generated);
    return {
      title: j.title || '',
      projectId: j.projectId || null,
      projectName: j.projectName || '',
      ...(j.workspacePath ? { workspacePath: j.workspacePath } : {}),
      accountId: j.accountId || null,
      ...(j.desktop ? { desktop: true } : {}),
      ...(j.pinAccount && j.pinAccount === j.accountId ? { accountPinned: true } : {}),
      parentId: j.parentId || null,
      last: { model: j.model || null, effort: j.effort || null, ultra: j.ultra === true, serviceTier: j.serviceTier || null, sandbox: j.sandbox || null, approvalPolicy: j.approvalPolicy || null },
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

// 拿到 thread id 就先占位：sidecar 是 owns() 的凭据，首轮还没跑完 bridge 就重启的话，
// 没有它下一条消息会另开新线程。已存在就不动，正文仍由 appendTurn 在轮末写。
export function ensureConversation(id, dir = HIST, meta = {}) {
  if (!ID_RE.test(id)) return false;
  const f = fileFor(id, dir);
  if (existsSync(f)) return false;
  try { mkdirSync(dir, { recursive: true }); } catch {}
  const now = Date.now();
  return writeJson(f, {
    id,
    title: meta.titleHint ? String(meta.titleHint).replace(/\s+/g, ' ').slice(0, 60) : '',
    created: now,
    updated: now,
    turns: [],
    ...(meta.projectId ? { projectId: meta.projectId, projectName: meta.projectName || '' } : {}),
    ...(meta.workspacePath ? { workspacePath: meta.workspacePath } : {}),
    ...pickThreadMeta(meta),
  });
}

// 线程级的元数据（不是对话正文）：所属账号、工具形态、分叉来源。只收这几个键，免得调用方把别的东西写进来。
// 线程级元数据。model / effort / serviceTier / sandbox / approvalPolicy = 上一轮实际用的（续聊、会话操作载线程、前端恢复选择器都看它）
// relayPermission = 会话管理 permission_mode 设的档（ask / auto / full），只管 bridge 发起的轮（agents/codex.mjs），每轮收尾不覆盖
// pinAccount = 成员点名让这个会话留在哪个号上（threads/ops.mjs migrate），只影响他自己的选号
// dispatch = Codex 手里此刻有没有子智能体调用策略的要求（dispatch.mjs）；从没说过的不记，回退与分叉据此知道历史里可能有
// promptPreset = 这个会话用哪套系统提示词预设（默认的不记）；promptBody = 'custom'：带过自定义正文（prompt/turn.mjs）
const THREAD_META_KEYS = ['accountId', 'tooling', 'parentId', 'forkedFromTurnId', 'model', 'effort', 'ultra', 'serviceTier', 'sandbox', 'approvalPolicy', 'relayPermission', 'pinAccount', 'promptPreset', 'promptBody', 'dispatch'];
const metaValue = (key, value) => key === 'ultra' || key === 'dispatch' ? value === true : String(value).slice(0, 200);
function pickThreadMeta(meta = {}) {
  const out = {};
  for (const k of THREAD_META_KEYS) if (meta[k] != null && meta[k] !== '') out[k] = metaValue(k, meta[k]);
  return out;
}

/** sidecar 里的线程元数据（accountId / tooling / parentId…）；会话不存在返回 null。 */
export function readThreadMeta(id, dir = HIST) {
  if (!ID_RE.test(id)) return null;
  try {
    const j = JSON.parse(readFileSync(fileFor(id, dir), 'utf8'));
    const out = j.desktop ? { desktop: true } : {};
    for (const k of THREAD_META_KEYS) if (j[k] != null) out[k] = j[k];
    return out;
  } catch { return null; }
}

/** 最近一轮：{ turnId, status, why, accountId }，why / accountId = 因为哪个号的什么没跑成（finish.mjs 记的 stuck）；没有回 null。 */
export function lastTurn(id, dir = HIST) {
  if (!ID_RE.test(id)) return null;
  try {
    const r = JSON.parse(readFileSync(fileFor(id, dir), 'utf8')).turns?.at(-1)?.record;
    return r ? { turnId: r.turnId || '', ...(r.nativeId ? { nativeId: r.nativeId } : {}), status: r.status || '', why: r.stuck?.why || '', accountId: r.stuck?.accountId || '' } : null;
  } catch { return null; }
}

// 上一次的用量不包含消息文本。新一轮、排队续跑及原生压缩开始时只取一次，供事件流与落盘共用。
export function contextSnapshot(id, dir = HIST) {
  if (!ID_RE.test(id)) return null;
  try {
    const { model, contextUsage: u, projectId, promptPreset } = JSON.parse(readFileSync(fileFor(id, dir), 'utf8'));
    return { model, projectId, promptPreset, baseTokens: u?.baseTokens, parts: u?.parts };
  } catch { return null; }
}

// 改名无妨。归档、回退、继续、失败或已单独压缩过的会话，不再执行原来那一轮的定时任务。
export function stillIdle(id, dir, { turnId, updatedAt }) {
  if (!ID_RE.test(id)) return false;
  try {
    const j = JSON.parse(readFileSync(fileFor(id, dir), 'utf8'));
    const last = j.turns?.at(-1)?.record;
    return !j.archived && !j.desktop && !j.inflight && last?.status === 'done' && last.turnId === turnId
      && j.contextUsage?.updatedAt === updatedAt;
  } catch { return false; }
}

// 首轮只占了一个空侧车，异常退出时还没写入原话。把显示用的原文留在本人目录，恢复台账只记编号和参数。
// 接续段与换号段仍属同一问，不能用合成的「继续」或提问答复覆盖第一段。
export function checkpointTurn(id, dir = HIST, { turnId, text, attachments }) {
  if (!ID_RE.test(id) || !turnId) return false;
  const f = fileFor(id, dir);
  try {
    const j = JSON.parse(readFileSync(f, 'utf8'));
    if (j.archived || !Array.isArray(j.turns)) return false;
    if (j.turns.at(-1)?.record?.turnId === turnId || j.inflight?.turnId === turnId) return true;
    j.inflight = { turnId, text, attachments, index: j.turns.length };
    return writeJson(f, j);
  } catch { return false; }
}

// 先与原生记录核对，确认中断后才补上没来得及落盘的那一问。之后仍由 joinLast 合并结果。
export function canContinueTurn(id, dir = HIST, turnId, repair = false, relay = null) {
  if (!ID_RE.test(id) || !turnId) return false;
  try {
    const j = JSON.parse(readFileSync(fileFor(id, dir), 'utf8'));
    if (j.archived || !Array.isArray(j.turns)) return false;
    if ((j.relayPermission || null) !== relay) return false;
    const last = j.turns.at(-1)?.record;
    if (last?.turnId === turnId) return last.status === 'error';
    const p = j.inflight;
    if (p?.turnId !== turnId || p.index !== j.turns.length) return false;
    if (!repair) return true;
    appendTurn(id, p.text, '*（连接中断，尚未生成答复）*', dir, {
      userAttachments: p.attachments, record: { at: Date.now(), turnId, status: 'error', incomplete: true },
    });
    return lastTurn(id, dir)?.turnId === turnId;
  } catch { return false; }
}

/** 改线程元数据（换号迁移、补标记）；值为 null 删掉该键。会话不存在返回 false。 */
export function updateThreadMeta(id, dir = HIST, patch = {}) {
  return editConversation(id, dir, (j) => {
    for (const k of THREAD_META_KEYS) {
      if (!Object.hasOwn(patch, k)) continue;
      if (patch[k] == null || patch[k] === '') delete j[k];
      else j[k] = metaValue(k, patch[k]);
    }
  });
}

const FAILED_TAIL = /(?:^|\n\n)\*（(?:任务失败：|任务已停止|连接中断)[\s\S]*）\*$/;
// 没跑成的那一轮接着跑出来的结果，并进它那一条：对用户来说是同一轮。最后一条不是它（中途又说了别的）回 false，照新的一条记
function joinLast(last, agentText, { continues, record, assistantAttachments }) {
  if (last?.role !== 'assistant' || last.record?.turnId !== continues) return false;
  const old = last.record, diff = [old.diff, record?.diff].filter(Boolean).join('\n'), switches = [...(old.switches || []), ...(record?.switches || [])];
  last.text = [String(last.text || '').replace(FAILED_TAIL, ''), agentText].filter(Boolean).join('\n\n');
  last.attachments = [...(last.attachments || []), ...(assistantAttachments || [])];
  const { diff: _d, incomplete: _i, ...rest } = record || {};
  last.record = {
    ...rest, turnId: continues, report: old.report || record?.report, ...(switches.length ? { switches } : {}),
    ...(old.incomplete || record?.incomplete || diff.length > 262144 ? { incomplete: true } : diff ? { diff } : {}),
  };
  return true;
}

/** meta.continues：这是接着跑哪一轮（那一轮的编号，agents/codex.mjs）。 */
export function appendTurn(id, userText, agentText, dir = HIST, meta = {}) {
  if (!ID_RE.test(id)) return;
  try { mkdirSync(dir, { recursive: true }); } catch {}
  const f = fileFor(id, dir);
  let j = { id, title: '', created: Date.now(), turns: [] };
  if (existsSync(f)) { try { j = JSON.parse(readFileSync(f, 'utf8')); } catch {} }
  if (!j.turns) j.turns = [];
  delete j.inflight;
  if (meta.contextUsage) {
    if (j.contextUsage?.baseTokens && !meta.contextUsage.baseTokens) meta.contextUsage.baseTokens = j.contextUsage.baseTokens;
    j.contextUsage = meta.contextUsage;
  }
  if (!j.projectId && meta.projectId) j.projectId = meta.projectId;
  if (!j.workspacePath && meta.workspacePath) j.workspacePath = meta.workspacePath;
  if (!j.projectName && meta.projectName) j.projectName = meta.projectName;
  if (!j.title && (userText || meta.titleHint)) j.title = String(userText || meta.titleHint).replace(/\s+/g, ' ').slice(0, 60);
  if (meta.continues && joinLast(j.turns.at(-1), agentText, meta)) { j.updated = Date.now(); writeJson(f, j); return; }
  j.turns.push({ role: 'user', text: userText, attachments: Array.isArray(meta.userAttachments) ? meta.userAttachments : [] });
  j.turns.push({ role: 'assistant', ...(meta.record ? { record: meta.record } : {}), text: agentText, attachments: Array.isArray(meta.assistantAttachments) ? meta.assistantAttachments : [] });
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

function editConversation(id, dir, fn) {
  if (!ID_RE.test(id)) return false;
  const f = fileFor(id, dir);
  if (!existsSync(f)) return false;
  try {
    const j = JSON.parse(readFileSync(f, 'utf8'));
    // 旧记录没有逐轮时间，updated 是唯一的聊天时间。改标题、归档时要保留。
    j.updated ||= statSync(f).mtimeMs;
    fn(j);
    return writeJson(f, j);
  } catch { return false; }
}

// 原生压缩没有消息，不能为了保存新用量伪造一问一答。
export function saveCompactedUsage(id, dir, usage) {
  if (!usage) return false;
  return editConversation(id, dir, j => {
    if ((j.contextUsage?.updatedAt || 0) > usage.updatedAt) return;
    j.contextUsage = { baseTokens: j.contextUsage?.baseTokens, parts: j.contextUsage?.parts, ...usage, compacted: true };
  });
}

/** 改标题（用户改名）。 */
export function setTitle(id, dir = HIST, title = '') {
  return editConversation(id, dir, (j) => { j.title = String(title).replace(/\s+/g, ' ').slice(0, 60); j.customTitle = true; });
}

/** 归档 / 取消归档（会话列表据此分开显示）。 */
export function setArchived(id, dir = HIST, archived = true) {
  return editConversation(id, dir, (j) => {
    if (j.desktop) j.archiveOverride = !!archived;
    if (archived) j.archived = true; else delete j.archived;
  });
}

/** 回退后只留前 keepTurns 轮（每轮 = 一问一答两条）。 */
export function truncateTurns(id, dir = HIST, keepTurns = 0) {
  return editConversation(id, dir, (j) => {
    delete j.inflight;
    j.turns = (j.turns || []).slice(0, Math.max(0, keepTurns) * 2);
    j.updated = Date.now();
  });
}

/** 分叉时把父会话的轮次抄给新会话（新会话已用 ensureConversation 占位）。 */
export function copyTurns(fromId, toId, dir = HIST, rewrite = null) {
  if (!ID_RE.test(fromId)) return false;
  let src;
  try { src = JSON.parse(readFileSync(fileFor(fromId, dir), 'utf8')); } catch { return false; }
  return editConversation(toId, dir, (j) => {
    const turns = Array.isArray(src.turns) ? src.turns.slice() : [];
    j.turns = rewrite ? rewrite(turns) : turns;
    j.updated = Date.now();
    if (src.contextUsage) j.contextUsage = src.contextUsage;
  });
}

// 原生分支与侧车要一并可用。已归档、回退过头或写入不完整的候选不可复用。
export function hasForkHistory(fromId, toId, dir = HIST) {
  if (!ID_RE.test(fromId) || !ID_RE.test(toId)) return false;
  try {
    const src = JSON.parse(readFileSync(fileFor(fromId, dir), 'utf8'));
    const dst = JSON.parse(readFileSync(fileFor(toId, dir), 'utf8'));
    if (dst.id !== toId || dst.parentId !== fromId || dst.archived || !Array.isArray(src.turns)
      || !Array.isArray(dst.turns) || dst.turns.length < src.turns.length) return false;
    // 生成图在分支里有独立副本。只允许生成目录中的同名文件改到新会话名下。
    for (let i = 0; i < src.turns.length; i++) {
      for (const [j, a] of (src.turns[i]?.attachments || []).entries()) {
        const b = dst.turns[i]?.attachments?.[j];
        if (!a?.path || !b?.path || a.path === b.path) continue;
        const [name, owner, dir] = String(a.path).split(/[\\/]/).reverse();
        if (dir === 'generated_images' && owner === fromId && String(b.path).replaceAll('\\', '/').endsWith('/generated_images/' + toId + '/' + name)) b.path = a.path;
      }
    }
    return isDeepStrictEqual(src.turns, dst.turns.slice(0, src.turns.length));
  } catch { return false; }
}
