<script>
  // 步骤展开后：agy 在这一步看到、听到的内容直接摆出来。
  // 图片、视频是预览图，点开进查看器；音频就地播放；其余（PDF 等）用类型卡。右键 / 长按出菜单。
  import { longPress } from '../../lib/longPress.js';
  import { agyArtifactUrl } from '../../lib/preview.svelte.js';
  import { knownDuration, probeDuration, whenVisible } from '../../lib/mediaProbe.js';
  import { openFileMenu, openSeen } from '../../lib/agy/seen-open.svelte.js';
  import AgyAttachment from './AgyAttachment.svelte';
  import AgyVoiceBubble from './AgyVoiceBubble.svelte';

  // siblings：点开后左右翻的范围；不给就是主对话里看过的全部图片
  const { items = [], siblings = null } = $props();

  const rows = $derived([
    { id: 'pic', list: items.filter((x) => x.kind === 'image' || x.kind === 'video') },
    { id: 'audio', list: items.filter((x) => x.kind === 'audio') },
    { id: 'file', list: items.filter((x) => x.kind === 'file') },
  ].filter((r) => r.list.length));

  let secs = $state({});
  function probe(node, it) {
    const known = knownDuration(it.key);
    if (known) { secs[it.key] = known; return {}; }
    let alive = true;
    const stop = whenVisible(node, () => {
      probeDuration(it.key, agyArtifactUrl(it.sid, it.path, { name: it.name, media: true, v: it.at }), 'audio').then((s) => { if (alive && s) secs[it.key] = s; });
    });
    return { destroy() { alive = false; stop(); } };
  }
  const menu = (it) => ({ onTrigger: (at) => openFileMenu({ kind: 'seen', item: it, el: at.el.firstElementChild, siblings }, at) });
  const attOf = (it) => ({ path: it.path, name: it.name, kind: it.kind, mime: it.mime, v: it.at, note: it.src || it.name });
</script>

{#each rows as row (row.id)}
  <div class="seen-row {row.id}">
    {#each row.list as it (it.key)}
      {#if row.id === 'audio'}
        <div class="snd" use:longPress={menu(it)} use:probe={it}>
          <AgyVoiceBubble att={{ path: it.path, url: agyArtifactUrl(it.sid, it.path, { name: it.name, media: true, v: it.at }), duration: secs[it.key] || 0 }} sessionId={it.sid} flat />
        </div>
      {:else}
        <div class="tile" use:longPress={menu(it)}>
          <AgyAttachment att={attOf(it)} sessionId={it.sid} variant="deliv" solo={row.id === 'pic' && row.list.length === 1} onopen={(_att, el) => openSeen(it, el, siblings)} />
        </div>
      {/if}
    {/each}
  </div>
{/each}

<style>
  .seen-row { display: flex; flex-wrap: wrap; gap: 8px; min-width: 0; }
  .seen-row.audio { flex-direction: column; }
  .tile { display: contents; }
  .snd { display: flex; min-width: 0; -webkit-touch-callout: none; }
</style>
