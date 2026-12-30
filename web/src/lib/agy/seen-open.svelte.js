// 看过、听过的媒体与步骤里的文件：点开预览，右键 / 长按出菜单（预览、在文件面板中显示、复制路径、下载）。
// 菜单只有一份，挂在页面根上（components/agy/AgyFileMenu.svelte），各处步骤行只管把条目交过来。
import { agyArtifactUrl, closePreview, openPreview } from '../preview.svelte.js';
import { rectOf } from '../chatGallery.js';
import { copyText } from '../clipboard.js';
import { saveLabel, saveToDisk } from '../save.js';
import { showToast } from '../toast.svelte.js';
import { t } from '../i18n.js';
import { agy, locateAgyFileInWorkspace } from './store.svelte.js';
import { seenDescriptor, seenGallery, seenOfMessages } from './seen.js';

export const fileMenu = $state({ target: null, point: null, pointerId: null, seq: 0 });

const whereOf = (it) => it.src || it.path;

export function locateFile(it) {
  if (!locateAgyFileInWorkspace(whereOf(it))) showToast(t('无法定位此文件'), 'err');
}

/** 点开一份看过、听过的媒体。siblings：不在主对话里的（子代理转录）就在它们之间翻 */
export function openSeen(it, el, siblings = null) {
  if (it.raw) { openStepFile(it.path, it.sid); return; }   // 原文件：会话的取件接口未必放行，走文件面板
  const { items, index } = seenGallery(it, siblings || seenOfMessages(agy.messages, agy.sessionId));
  const rect = rectOf(el);
  openPreview(
    items.map((x, i) => ({ ...seenDescriptor(x), ...(i === index && rect ? { originRect: rect } : {}) })),
    index,
    { actions: { locate: (cur) => { closePreview(); locateFile({ path: cur.absPath, src: cur.srcPath }); } } },
  );
}

/** 点开步骤里写着的一个文件（代码、文档……）：在右侧文件面板里打开；定位不了才用全屏查看器 */
export function openStepFile(path, sid) {
  if (!path) return;
  if (locateAgyFileInWorkspace(path, { openFile: true })) return;
  openPreview({ origin: 'agy', id: sid, path, name: path.split(/[\\/]/).pop() || path });
}

/**
 * target：{ kind: 'seen', item, el, siblings } | { kind: 'file', path, sid, folder }；at：长按 / 右键手势给的 { x, y, pointerId }
 */
export function openFileMenu(target, at) {
  fileMenu.target = target;
  fileMenu.point = { x: at.x, y: at.y };
  fileMenu.pointerId = at.pointerId ?? null;
  fileMenu.seq += 1;
}
export function closeFileMenu() { fileMenu.target = null; }

export function fileMenuItems(target) {
  if (!target) return [];
  const seen = target.kind === 'seen' ? target.item : null;
  const path = seen ? whereOf(seen) : target.path;
  return [
    ...(target.folder ? [] : [{
      id: 'open', icon: 'open_in_new', label: t('预览'),
      onclick: () => (seen ? openSeen(seen, target.el, target.siblings) : openStepFile(path, target.sid)),
    }]),
    { id: 'locate', icon: 'folder_open', label: t('在文件面板中显示'), onclick: () => locateFile({ path }) },
    { id: 'copy', icon: 'content_copy', label: t('复制路径'), onclick: async () => {
      const ok = await copyText(path);
      showToast(ok ? t('已复制路径') : t('复制失败'), ok ? undefined : 'err');
    } },
    ...(seen && !seen.raw ? [{ sep: true }, { id: 'save', icon: 'download', label: saveLabel(t('下载')), onclick: () => {
      saveToDisk({ url: agyArtifactUrl(seen.sid, seen.path, { dl: true, name: seen.name }), name: seen.name, path: seen.path })
        .catch(() => showToast(t('下载失败'), 'err'));
    } }] : []),
  ];
}
