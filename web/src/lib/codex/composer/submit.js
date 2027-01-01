import { t } from '../../i18n.js';
import { current, send, enqueue } from '../store.svelte.js';
import { currentDraft, removeAtt, sendShape } from './atts.svelte.js';

// 等待上传可以取消，已提交到队列的请求则必须处理回执。两者都只操作最初的草稿。
export async function submitDraft({ delivery, launch, steerFly, onQueued }) {
  const d = currentDraft();
  if (d.pending) return;
  const th = current();
  const run = th.running ? th.turns.at(-1) : null;
  const text = d.text.trim();
  const atts = [...d.atts];
  if (!text && !atts.length) return;
  const revision = d.revision;
  const view = d.view;
  const here = () => currentDraft() === d && d.view === view && current() === th;
  d.pending = true;
  try {
    if (d.uploading) {
      const done = await new Promise(resolve => {
        d.wait = (ok) => { d.wait = null; resolve(ok); };
      });
      if (!done || !here() || d.revision !== revision || th.ask || (th.running && th.turns.at(-1) !== run)) return;
    }
    // 引用失败时共用整理器会移除原卡。不能在少了附件后继续自动发送。
    if (atts.some(a => !a.path || a.error || !d.atts.includes(a))) return t('上传失败');
    const attachments = sendShape(atts);
    if (th.running) {
      if (delivery !== 'queue') steerFly();
      const ok = await enqueue(text, { attachments, delivery });
      if (!ok) return here() && !th.error ? t('排队失败') : '';
      if (here()) onQueued?.();
    } else {
      launch();
      if (!send(text, { attachments })) return;
    }
    // 回执可能晚于用户编写的下一条。只清走这一次提交的内容。
    if (d.text.trim() === text) d.text = '';
    for (const a of atts) removeAtt(a.id, d);
    d.flush(true);
  } finally {
    d.pending = false;
    d.release();
  }
}
