import { untrack } from 'svelte';
import { me } from '../../state.svelte.js';
import { accountKey } from '../../accountVault.js';
import { cacheNamespace } from '../../serverProfiles.js';
import { codex, current, NEW } from '../store/state.svelte.js';
import { kindOf } from '../../fileKinds.js';
import { codexArtifactUrl, preview } from '../../preview.svelte.js';
import { t } from '../../i18n.js';
import { draftKey, draftWriter, loadDraft, saveDraft } from './draft-storage.js';

const server = cacheNamespace();
let seq = 0;
export const nextId = () => 'a' + (++seq).toString(36) + Date.now().toString(36).slice(-4);

export function attachment(x) {
  const name = String(x.name || String(x.path).split(/[\\/]/).pop());
  const kind = x.kind && x.kind !== 'other' ? x.kind : kindOf(name, x.mime || '');
  return {
    id: nextId(), name, size: x.size || 0, mime: x.mime || '', kind, path: x.path, progress: null,
    error: x.path ? '' : t('上传失败'),
    thumb: kind === 'image' && x.path ? codexArtifactUrl('', x.path, { thumb: 'grid' }) : '',
    ...(kind === 'chat' ? { quoteId: x.quoteId, quoteAgent: x.quoteAgent, count: x.count } : {}),
  };
}

export function releaseThumb(url) {
  if (!url?.startsWith('blob:')) return;
  // 等上传时仍能打开预览。自动发送、换线程后，查看器放开原件才能回收。
  const inUse = () => preview.items.some(item => item.url === url);
  if (!inUse()) return URL.revokeObjectURL(url);
  const stop = $effect.root(() => {
    $effect(() => {
      if (inUse()) return;
      URL.revokeObjectURL(url);
      stop();
    });
  });
}

// 只有当前输入栏、还在等上传 / 排队回执 / 首轮线程编号的草稿需要保留活对象。
// 引用对话也拿着原数组回填路径，移除某一项时不能换掉整个数组。
const live = new Map();
// 登录身份切换和线程缓存重建不一定在同一拍，旧请求的编号只属于发起时的身份。
const homeOwners = new WeakMap();
let active = null;
class Draft {
  #text = $state('');
  pending = $state(false);
  revision = 0;
  holds = 0;
  wait = null;
  timer = null;
  view = {};

  constructor(key, account, home) {
    this.key = key;
    this.account = account;
    this.home = home;
    const data = loadDraft(key);
    this.writer = draftWriter(data);
    this.#text = data?.text || '';
    this.atts = $state((data?.atts || []).map(attachment));
  }
  get text() { return this.#text; }
  set text(value) {
    if (value === this.#text) return;
    this.#text = value;
    this.edit();
  }
  get uploading() { return this.atts.some(a => a.progress != null); }

  edit() {
    this.revision++;
    this.wait?.(false);
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), 350);
  }
  flush(sent = false) {
    if (!sent && !this.timer) return;
    clearTimeout(this.timer);
    this.timer = null;
    saveDraft(this.key, this.text, this.atts, {
      writer: this.writer, sent, guarded: this.pending || (!this.text && !this.atts.length),
    });
  }
  settle() {
    if (live.get(this.key) !== this) return;
    this.promote();
    if (!this.uploading) this.wait?.(true);
    clearTimeout(this.timer);
    this.timer = null;
    saveDraft(this.key, this.text, this.atts, { writer: this.writer, guarded: true });
    this.release();
  }
  release() {
    if (live.get(this.key) !== this || this === active || this.holds || this.pending || this.uploading || (this.home && this.home === codex._pendingNew)) return;
    this.promote();
    this.flush();
    for (const a of this.atts) releaseThumb(a.thumb);
    live.delete(this.key);
  }
  // 首轮回来的是真编号，同一个线程对象接着写。在别的线程看消息时也要迁移。
  promote() {
    const sid = this.home?.id;
    if (!sid || homeOwners.get(this.home) !== this.account) return;
    const old = this.key;
    this.home = null;
    this.key = draftKey(server, this.account, sid);
    live.delete(old);
    live.set(this.key, this);
    // 旧定时器不能在迁移后再按普通编辑覆盖目标。两个键可能分别被其他窗口写过。
    clearTimeout(this.timer);
    this.timer = null;
    const previous = this.writer;
    this.writer = draftWriter();
    if (saveDraft(this.key, this.text, this.atts, { writer: this.writer, guarded: true, migrating: true })) {
      saveDraft(old, '', [], { writer: previous, guarded: true });
    }
  }
}

let lastThread, lastProject;
// 在另一行上悬停时只读那条线程的附件，不能因此切走正在编辑的草稿。
export function attachmentsOf(sid) {
  if (sid === codex.sessionId) return currentDraft().atts;
  const key = draftKey(server, accountKey(me), sid);
  return live.get(key)?.atts ?? loadDraft(key)?.atts ?? [];
}

// 切换线程后同一拍就可能拖入附件。读取时同步选择，不能只等组件的下一次 effect。
export function currentDraft() {
  const account = accountKey(me);
  const sid = codex.sessionId || '';
  const thread = current();
  const project = sid ? '' : codex.projectId;
  void codex.threads[NEW];
  const pending = codex._pendingNew;
  return untrack(() => {
    for (const d of [...live.values()]) {
      d.promote();
      if (d !== active) d.release();
    }
    const key = draftKey(server, account, sid);
    const old = active;
    if (old?.key !== key) {
      old?.flush();
      active = live.get(key) || new Draft(key, account, sid ? null : thread);
      live.set(key, active);
      old?.release();
    }
    // 首页未发出的文字跟着项目选择走，已点下的发送动作不能换目标。
    if (old !== active || lastThread !== thread || (!sid && lastProject !== project)) {
      if (old) { old.view = {}; old.wait?.(false); }
      lastThread = thread;
      lastProject = project;
    }
    if (!sid) {
      if (thread !== pending || !homeOwners.has(thread)) homeOwners.set(thread, account);
      active.home = homeOwners.get(thread) === account ? thread : null;
    }
    return active;
  });
}

if (typeof window !== 'undefined') {
  $effect.root(() => { $effect(() => { currentDraft(); }); });
  const flush = () => { for (const d of live.values()) d.flush(); };
  window.addEventListener('pagehide', flush);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flush(); });
}
