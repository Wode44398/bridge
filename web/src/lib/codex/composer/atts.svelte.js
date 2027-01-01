// Codex 输入栏待发的附件（和输入栏本身的几个钩子）。放在模块里而不是组件里：
// 页面级的拖放区（工作空间文件拖进来、整页接住的系统文件）也要往这里塞，塞完输入栏自己会长出附件卡。
//
// 一项附件：{ id, name, size, mime, kind, path, progress, error, thumb }
//   path      上传好后服务端给的路径（发送时用它）；没好之前是 ''
//   progress  0–1 = 上传中；null = 好了或失败
//   thumb     本地图片或视频的 blob URL，或服务端图片地址

import { api } from '../../api.js';
import { kindOf } from '../../fileKinds.js';
import { codexArtifactUrl, openPreview } from '../../preview.svelte.js';
import { t } from '../../i18n.js';
import { errText } from '../store.svelte.js';

import { attachment, currentDraft, nextId, releaseThumb } from './drafts.svelte.js';
export { currentDraft } from './drafts.svelte.js';
export { sendShape } from './draft-storage.js';

// 侧栏和页面拖放共享这个入口。回调跨过 await 时必须持有发起时的那份草稿。
export const draft = { get atts() { return currentDraft().atts; } };

// 输入栏挂载时登记的几个动作（页面、斜杠命令之外的地方要聚焦输入栏 / 塞一段字时用）
const hooks = { focus: null, insert: null };
export function registerComposer(h) {
  Object.assign(hooks, h);
  return () => { for (const k of Object.keys(h)) if (hooks[k] === h[k]) hooks[k] = null; };
}
export const focusComposer = () => hooks.focus?.();
/** 往输入框光标处插一段字（比如从别处引用一句）。 */
export const insertIntoComposer = (text) => hooks.insert?.(text);

async function upload(owner, name, kind, file, ws) {
  const local = !!file;
  const msg = local ? t('上传失败') : t('准备失败');
  const item = {
    id: nextId(), name, size: file?.size || 0, mime: file?.type || '', kind, path: '', progress: 0, error: '',
    thumb: local && (kind === 'image' || kind === 'video') ? URL.createObjectURL(file) : '',
  };
  owner.atts.push(item);
  const a = owner.atts.at(-1);
  owner.edit();
  try {
    const d = local ? await api.uploadBlob(name, file, {
      onProgress: (p) => { if (a.progress != null) a.progress = Math.min(0.99, p); },
    }) : await api.fileToUpload(ws.rel, true, ws.id);
    if (!owner.atts.includes(a)) return false;
    a.path = d?.path || '';
    a.name = d?.name || a.name;
    if (!a.path) a.error = msg;
    else if (!local && kind === 'image') a.thumb = codexArtifactUrl('', a.path, { thumb: 'grid' });
    return !!a.path;
  } catch (e) {
    a.error = errText(e, msg);
    return false;
  } finally {
    a.progress = null;
    if (owner.atts.includes(a)) owner.settle();
  }
}

/** 系统文件（选择框、粘贴、拖进输入栏）：先放一张卡，边传边走进度。 */
export function addFiles(files) {
  const owner = currentDraft();
  const list = Array.from(files || []).filter(Boolean);
  for (const file of list) {
    const name = file.name || t('粘贴的图片');
    upload(owner, name, kindOf(name, file.type || ''), file);
  }
  return list.length;
}

/** 拖入时同步占位，防止等待准备期间提前发出或挂进另一条线程。 */
export async function addWsFiles(rels, ws = '') {
  const owner = currentDraft();
  const results = await Promise.all(Array.from(rels || [], (rel) => {
    const name = String(rel).split(/[\\/]/).pop() || String(rel);
    return upload(owner, name, kindOf(name), null, { rel, id: ws });
  }));
  return results.filter(Boolean).length;
}

/** 已经在服务器上的（别处传好的）：直接挂上。 */
export function addAttachments(list, owner = currentDraft()) {
  const items = (Array.isArray(list) ? list : []).filter(x => x?.path).map(attachment);
  if (items.length) {
    owner.atts.push(...items);
    owner.edit();
  }
  return items.length;
}

export function canPreview(a) {
  return (a.kind === 'image' || a.kind === 'video') && !!(a.thumb || a.path);
}

export function previewAtt(id, originRect) {
  const media = draft.atts.filter(canPreview);
  const index = media.findIndex(a => a.id === id);
  if (index < 0) return;
  openPreview(media.map(a => {
    const item = { key: 'cx-draft:' + a.id, name: a.name, kind: a.kind, size: a.size, mime: a.mime,
      originRect: a.id === id ? originRect : null };
    // 上传后的视频交给支持 Range 的原件通道，手机原生播放器无法读取 WebView 的 blob。
    const file = /[\\/]uploads[\\/]([^\\/]+)$/.exec(a.path)?.[1];
    if (a.kind === 'video' && file) return { ...item, origin: 'upload', file };
    if (a.thumb?.startsWith('blob:')) return { ...item, origin: 'url', url: a.thumb };
    return { ...item, origin: 'codex', path: a.path };
  }), index);
}

export function removeAtt(id, owner = currentDraft()) {
  const i = owner.atts.findIndex(a => a.id === id);
  if (i < 0) return;
  releaseThumb(owner.atts[i].thumb);
  owner.atts.splice(i, 1);
  owner.edit();
}
