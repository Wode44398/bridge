// Studio 的实时帧按作品编号更新，Codex 的动态工具和历史只有调用编号、文字回执。
// 同一调用可能产出多件作品；进度与回执都挂在原工具行下，不能随插话移到下一段。
export const MEDIA_TOOL = { generate_image: 'image', generate_video: 'video', generate_speech: 'audio', generate_music: 'music' };
const kinds = new Set(Object.values(MEDIA_TOOL));
export const mediaKindOf = (row) => row?.kind === 'tool' && /media/i.test(row.ns) ? MEDIA_TOOL[row.tool] || null : null;
const MEDIA_ID_RE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.([a-z0-9]{2,5})\b/gi;
const part = (mediaKind, id, prompt = '') => ({
  kind: 'media', id, mediaKind, status: 'generating', elapsed: 0, error: null, prompt: String(prompt || ''), dataUrl: null,
});
const promptOf = (row) => row.args?.prompt || row.args?.text || '';
const find = (row, id) => row?.media?.find((s) => s.id.toLowerCase() === id.toLowerCase());

/** 回执里的媒体库文件名是 uuid.扩展名。多件照回执顺序，重复的路径只认一次。 */
export function mediaFromText(kind, text, prompt = '') {
  const seen = new Set(), out = [];
  for (const [, id, ext] of String(text || '').matchAll(MEDIA_ID_RE)) {
    const k = id.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ ...part(kind, id, prompt), status: 'ready', ext: ext.toLowerCase() });
  }
  return out;
}

export function applyMedia(turn, ev) {
  const id = String(ev.id || '');
  if (!id) return null;
  let row = turn.rows.find((r) => find(r, id));
  if (!row && ev.callId) row = turn.rows.find((r) => r.id === ev.callId);
  let seg = find(row, id);
  const kind = seg?.mediaKind || mediaKindOf(row) || (ev.kind === 'speech' ? 'audio' : ev.kind);
  if (!kinds.has(kind)) return null;
  // 老服务没有 callId。只有一条同类工具正在运行才能认领，手机截图始终单独显示。
  if (!row && !ev.callId && !id.startsWith('shot-')) {
    const waiting = turn.rows.filter((r) => mediaKindOf(r) === kind && r.status === 'run');
    if (waiting.length === 1) row = waiting[0];
  }
  if (!row) {
    // 帧先到时让随后同编号的工具直接更新这一行。
    turn.rows.push({ kind: 'media', id: ev.callId || 'media:' + id, status: 'run' });
    row = turn.rows.at(-1);
  }
  if (!seg) {
    if (row.status === 'fail' && row.media?.some((s) => s.status === 'error')) return row;
    if (!row.media) row.media = [];
    row.media.push(part(kind, id, promptOf(row)));
    seg = row.media.at(-1);
  }
  // 迟到的开始、进度和重复回放都不能让已经显示的作品倒退。
  if (seg.status !== 'generating') return row;
  if (ev.type === 'gen_media_progress' && Number.isFinite(ev.elapsed)) seg.elapsed = Math.max(seg.elapsed, ev.elapsed);
  if (ev.type === 'gen_media_error') {
    seg.status = 'error';
    seg.error = String(ev.message || '');
    row.status = 'fail';
  }
  if (ev.type === 'gen_media') {
    seg.status = 'ready';
    if (ev.prompt) seg.prompt = String(ev.prompt);
    if (ev.ext) seg.ext = String(ev.ext).toLowerCase();
    if (kind === 'image' && /^data:image\/(png|jpe?g|webp|gif);base64,/i.test(ev.dataUrl)) seg.dataUrl = ev.dataUrl;
    if (row.kind === 'media') row.status = 'ok';
  }
  return row;
}

/** 收到工具回执时补齐缺失的帧。实时摘要可能截短，不能用回执替换整组作品。 */
export function reconcileMedia(turn, row) {
  const kind = mediaKindOf(row);
  if (!kind || row.status === 'run') return;
  const parts = row.media || [];
  if (row.status === 'fail') {
    // 失败回执里可能带输入素材的路径，绝不能把它当成生成结果。
    if (!parts.length) parts.push(part(kind, 'failure:' + row.id, promptOf(row)));
    for (const s of parts) if (s.status === 'generating') {
      s.status = 'error';
      s.error = row.text;
    }
    row.media = parts;
    return;
  }
  for (const saved of mediaFromText(kind, row.text, promptOf(row))) {
    // 旧帧在并行调用或工具行出现前无法归属，回执给出了确切的对应关系。
    const i = turn.rows.findIndex((r) => r.kind === 'media' && find(r, saved.id));
    if (i >= 0) {
      const orphan = turn.rows[i];
      const seg = find(orphan, saved.id);
      parts.push(seg);
      orphan.media = orphan.media.filter((s) => s !== seg);
      if (!orphan.media.length) turn.rows.splice(i, 1);
    }
    const live = parts.find((s) => s.id.toLowerCase() === saved.id.toLowerCase());
    if (!live) parts.push(saved);
    else if (live.status === 'generating') Object.assign(live, saved);
  }
  row.media = parts.filter((s) => s.status !== 'generating');
}

export function mediaSegments(row) {
  if (row?.media) return row.media;
  const kind = mediaKindOf(row);
  return kind && row.status === 'ok' ? mediaFromText(kind, row.text, promptOf(row)) : [];
}
