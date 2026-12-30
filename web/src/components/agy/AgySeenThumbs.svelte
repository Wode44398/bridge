<script>
  // 步骤行尾的小图条：这一步（或这一段）agy 看过、听过的内容，同 Claude 分页的 ToolThumbs。
  //   · 最多三张，多出来的写「+N」；窄屏只留最后一张；运行中自然跟着最新的走；
  //   · 图片、视频是缩略图，音频、文档没有画面，画类型字形；
  //   · 鼠标停留弹大图；点开进查看器；右键 / 长按出菜单（在文件面板中显示……）。
  import { agyArtifactUrl } from '../../lib/preview.svelte.js';
  import { mediaFallbackUrl } from '../../lib/server.js';
  import { queuedThumbSrc } from '../../lib/mediaProbe.js';
  import { longPress } from '../../lib/longPress.js';
  import { openFileMenu, openSeen } from '../../lib/agy/seen-open.svelte.js';
  import { t } from '../../lib/i18n.js';

  // siblings：点开后左右翻的范围；不给就是主对话里看过的全部图片
  const { items = [], siblings = null } = $props();
  const MAX = 3;
  const shown = $derived(items.slice(-MAX));
  const hidden = $derived(items.length - shown.length);

  // 出不来的图：先换线路（局域网 → 隧道），再隔一会儿重试一次，仍不行画类型字形
  let retry = $state({});
  let dead = $state({});
  const thumbOf = (it, tier) => retry[it.key + tier] || agyArtifactUrl(it.sid, it.path, { name: it.name, thumb: tier, v: it.at });
  function onError(it, tier, e) {
    const key = it.key + tier;
    const cur = e.currentTarget.src;
    if (!cur) return;
    const alt = mediaFallbackUrl(cur);
    if (alt !== cur) { retry[key] = alt; return; }
    if (/&r=1$/.test(cur)) { dead[key] = true; return; }
    setTimeout(() => { retry[key] = cur + '&r=1'; }, 1500);
  }

  let hover = $state(null);   // { it, style }
  let timer = 0;
  function enter(it, el) {
    clearTimeout(timer);
    if (it.kind !== 'image' && it.kind !== 'video') return;
    timer = setTimeout(() => {
      const r = el.getBoundingClientRect();
      const w = Math.min(320, innerWidth - 24);
      const left = Math.max(12, Math.min(r.right - w, innerWidth - w - 12));
      const above = r.top > 260;
      hover = { it, style: `left:${left}px;width:${w}px;` + (above ? `bottom:${innerHeight - r.top + 8}px` : `top:${r.bottom + 8}px`) };
    }, 150);
  }
  function leave() { clearTimeout(timer); hover = null; }
  // 新内容进来，指着的那张可能被挤出最后三张：元素没了等不到 pointerleave
  $effect(() => { if (hover && !shown.some((x) => x.key === hover.it.key)) leave(); });
  $effect(() => () => clearTimeout(timer));
  // 滚动时小图跟着走，浮着的大图不跟：收掉
  $effect(() => {
    if (!hover) return;
    addEventListener('scroll', leave, true);
    return () => removeEventListener('scroll', leave, true);
  });

  // 步骤卡片会裁切超出的部分，大图挂到页面根上
  function toRoot(node) {
    (document.querySelector('.agy-root') || document.body).appendChild(node);
    return { destroy() { node.remove(); } };
  }
  const label = (it) => t('预览 {name}', { name: it.name });
  const GLYPH = { audio: 'graphic_eq', video: 'movie', image: 'image', file: 'draft' };
</script>

{#if items.length}
  <span class="seen">
    {#if hidden > 0}<span class="more wide" aria-hidden="true">+{hidden}</span>{/if}
    {#if items.length > 1}<span class="more narrow" aria-hidden="true">+{items.length - 1}</span>{/if}
    {#each shown as it, j (it.key)}
      {@const pic = (it.kind === 'image' || it.kind === 'video') && !dead[it.key + '1']}
      <button
        type="button"
        class="th"
        class:last={j === shown.length - 1}
        class:glyph={!pic}
        aria-label={label(it)}
        title={pic ? undefined : it.name}
        use:longPress={{ onTrigger: (at) => { leave(); openFileMenu({ kind: 'seen', item: it, el: at.el, siblings }, at); } }}
        onpointerenter={(e) => { if (e.pointerType === 'mouse') enter(it, e.currentTarget); }}
        onpointerleave={leave}
        onclick={(e) => { e.stopPropagation(); leave(); openSeen(it, e.currentTarget, siblings); }}
      >
        {#if !pic}
          <span class="msr4" aria-hidden="true">{GLYPH[it.kind]}</span>
        {:else if it.kind === 'video'}
          <img use:queuedThumbSrc={thumbOf(it, '1')} alt="" decoding="async" draggable="false" data-noheal onerror={(e) => onError(it, '1', e)} />
          <span class="msr-f play" aria-hidden="true">play_arrow</span>
        {:else}
          <img src={thumbOf(it, '1')} alt="" loading="lazy" decoding="async" draggable="false" data-noheal onerror={(e) => onError(it, '1', e)} />
        {/if}
      </button>
    {/each}
  </span>
{/if}

{#if hover}
  <div class="pop" style={hover.style} role="tooltip" use:toRoot>
    <img src={thumbOf(hover.it, 'grid')} alt="" />
    <span class="cap"><bdi class="nm">{hover.it.caption}</bdi>{#if hover.it.range}<span class="rg">{hover.it.range}</span>{/if}</span>
  </div>
{/if}

<style>
  .seen { flex: none; display: inline-flex; align-items: center; gap: 4px; }
  .more { margin-inline-end: 2px; font-size: 12px; color: var(--ag-on-faint); font-variant-numeric: tabular-nums; }
  .narrow { display: none; }
  .th {
    position: relative;
    flex: none;
    width: 32px;
    height: 24px;
    padding: 0;
    border-radius: 6px;
    overflow: hidden;
    background: var(--ag-surface-3);
    cursor: pointer;
    -webkit-touch-callout: none;
    -webkit-tap-highlight-color: transparent;
  }
  .th::after {
    content: '';
    position: absolute;
    inset: 0;
    border-radius: inherit;
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--ag-on) 12%, transparent);
    pointer-events: none;
  }
  .th img { display: block; width: 100%; height: 100%; object-fit: cover; }
  .th.glyph { display: grid; place-items: center; color: var(--ag-on-dim); }
  .th.glyph .msr4 { font-size: 16px; }
  .th.glyph:hover { background: var(--ag-hover); color: var(--ag-on); }
  .th:focus-visible { outline: 2px solid var(--ag-accent); outline-offset: 1px; }
  .th .play {
    position: absolute;
    left: 50%;
    top: 50%;
    transform: translate(-50%, -50%);
    font-size: 16px;
    color: #fff;
    text-shadow: 0 0 4px rgba(0, 0, 0, 0.7);
  }
  .th:global(.lp-arming) { transform: scale(0.94); transition: transform 0.2s var(--ag-ease-std); }

  .pop {
    position: fixed;
    z-index: 88;
    display: flex;
    flex-direction: column;
    overflow: hidden;
    border-radius: 12px;
    background: var(--ag-pop-bg);
    box-shadow: var(--ag-elev-shadow);
    pointer-events: none;
    animation: agy-seen-pop 0.16s var(--ag-ease-decel);
  }
  .pop > img { display: block; width: 100%; max-height: 210px; min-height: 60px; object-fit: contain; background: var(--ag-surface-2); }
  .cap { display: flex; align-items: baseline; gap: 8px; padding: 8px 12px; font-size: 12px; }
  .nm { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--ag-on); }
  .rg { flex: none; color: var(--ag-on-faint); font-variant-numeric: tabular-nums; }
  @keyframes agy-seen-pop { from { opacity: 0; transform: translateY(4px); } }
  @media (prefers-reduced-motion: reduce) { .pop { animation: none; } .th:global(.lp-arming) { transform: none; } }

  @media (max-width: 599px) {
    .wide { display: none; }
    .narrow { display: inline; }
    .th:not(.last) { display: none; }
  }
  :global(.agy-root.ag-touch) .th { width: 40px; height: 30px; border-radius: 7px; }
</style>
