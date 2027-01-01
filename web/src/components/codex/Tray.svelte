<script>
  // 托盘：官方那条压在输入栏后面的「文件夹标签」。左边 = 在哪跑（项目、运行环境、分支），
  // 右边 = 怎么跑、还剩多少（权限、上下文环）。每样只有一个入口：
  //   项目   首页点开换项目；线程里项目定了，点它在工作区打开项目文件
  //   环境 / 分支  只是写明白，不可点
  //   权限   三档等宽，完整名称保留在提示和菜单里
  //   环     悬停露出百分比，超过 85% 一直露着并且呼吸；点开是用量卡
  //   协作   只在协作空间的项目里（space 不为空）：环境之后一枚协作芯片（components/collab/inpage/CollabChip），点开是这个空间的
  //          工作组卡。卡由输入栏挂在 .comp-wrap 上（Composer.svelte），这一排里只有芯片；开合同别的弹层（cxPop 的 'collab'）
  import { t } from '../../lib/i18n.js';
  import Icon from './Icon.svelte';
  import { codex, current, projectOf, permOf, isAdmin } from '../../lib/codex/store.svelte.js';
  import { codexPresets } from '../../lib/codex/promptPresets.svelte.js';
  import { presetName } from '../../lib/promptPresets/create.svelte.js';
  import { cxPop, togglePop } from '../../lib/codex/ui.svelte.js';
  import { rolled } from '../../lib/codex/motion.js';
  import { cacheClock, shownContext } from '../../lib/codex/context.svelte.js';
  import { openCodexDock } from '../../lib/dock.svelte.js';
  import { ui } from '../../lib/state.svelte.js';
  import { newbornOf } from '../../lib/collab/newborn.svelte.js';
  import CollabChip from '../collab/inpage/CollabChip.svelte';

  // space：这条线程所在项目的协作空间（不是协作空间为 null，芯片不出现）；collabChip（可绑定）：协作芯片的元素，交给卡当锚点
  let { ring = $bindable(null), space = null, collabChip = $bindable(null) } = $props();

  const thread = $derived(current());
  const inThread = $derived(!!codex.sessionId);
  const proj = $derived(projectOf(inThread ? thread.projectId : codex.projectId));
  const projectless = $derived(inThread ? thread.projectId === 'projectless' : !codex.projectId);
  const projName = $derived(projectless ? t('无项目') : proj?.name || t('项目'));
  const branch = $derived(proj?.branch || '');
  const host = $derived(codex.host || proj?.host || '');
  const perm = $derived(permOf());
  const permLabel = $derived(perm === 'ask' ? t('每次询问') : perm === 'full' ? t('完全访问') : t('工作区内自动'));
  // 与权限菜单共用当前对话的选择，草稿、项目指派和切换失败回退也都跟着菜单走。
  const preset = $derived(isAdmin() ? codexPresets.currentPreset() : null);
  const mark = $derived(preset && (preset.id !== 'default' || preset.customized || (preset.body && preset.body !== 'official'))
    ? (preset.id === 'default' ? t('默认（已自定义）') : presetName(preset)) : '');
  const permTitle = $derived(t('权限：{p}', { p: permLabel }) + (mark ? ' · ' + t('提示词预设：{name}', { name: mark }) : ''));
  const ctx = $derived(shownContext());   // 新对话还没发消息时是预计占用
  const pct = $derived(Math.round(ctx?.pct || 0));
  const hot = $derived(pct >= 85);
  const clock = cacheClock();
  const cache = $derived(clock());
  const cacheHint = $derived(cache?.long ? ' · ' + cache.text : '');

  let wrap = $state(null);

  function onProj(e) {
    e.stopPropagation();
    if (inThread) { openCodexDock('files'); return; }
    togglePop('proj', e.currentTarget);
  }
  function onPerm(e) { e.stopPropagation(); togglePop('perm', e.currentTarget); }
  function onRing(e) { e.stopPropagation(); togglePop('usage', e.currentTarget); }
  // 协作芯片：开的时候收掉这一页别的弹层（同一时间只开一个），再点一次收起
  function onCollab() { togglePop('collab', collabChip); }

  // 名字放不下时右端淡出（滚动字是一串小格子，用不了省略号）。托盘本身不变宽、只是旁边的一颗被收起
  // （手机宽度藏掉「本地」那颗）时名字也会变得放得下：每个名字自己也盯着，宽度一变就重算
  let ro = null;
  function clipCheck() {
    requestAnimationFrame(() => wrap?.querySelectorAll('.tchip .t.roll').forEach((el) => {
      ro?.observe(el);
      el.classList.toggle('clip', el.scrollWidth > el.clientWidth + 1);
    }));
  }
  $effect(() => {
    if (!wrap) return;
    ro = new ResizeObserver(clipCheck);
    ro.observe(wrap);
    clipCheck();
    return () => { ro.disconnect(); ro = null; };
  });
  $effect(() => { void projName; void branch; clipCheck(); });
</script>

<div class="tray" bind:this={wrap}>
  <div class="tr-l">
    <button
      type="button"
      class="tchip"
      id="tcProj"
      title={inThread ? (projectless ? t('打开对话文件') : t('在工作区打开项目文件')) : t('切换项目')}
      aria-expanded={cxPop.id === 'proj' ? 'true' : undefined}
      onclick={onProj}
    ><Icon name={projectless ? "msg" : "folder"} /><span class="t roll" use:rolled={projName}></span></button>
    <span class="tchip ro" id="tcEnv" title={host ? t('在 {host} 上本地运行', { host }) : t('在此电脑上本地运行')}>
      <Icon name="laptop" /><span class="t">{t('本地')}{#if host}<span class="dim">{' · ' + host}</span>{/if}</span>
    </span>
    {#if space}
      <CollabChip agent="codex" sessionId={codex.sessionId} newborn={newbornOf('codex')} {space} open={cxPop.id === 'collab'} dark={ui.theme !== 'light'} bind:el={collabChip} ontoggle={onCollab} />
    {/if}
    {#if branch}
      <span class="tchip ro" id="tcBranch" title={t('分支')}><Icon name="branch" /><span class="t roll" use:rolled={branch}></span></span>
    {/if}
  </div>
  <div class="tr-r">
    <button
      type="button"
      class="tchip perm"
      id="tcPerm"
      data-perm={perm}
      class:marked={!!mark}
      title={permTitle}
      aria-label={permTitle}
      aria-expanded={cxPop.id === 'perm' ? 'true' : undefined}
      onclick={onPerm}
    >
      <Icon name={`perm-${perm}`} />
      {#if mark}
        <svg class="preset-pen" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
          <path d="m12 20 .6-3.2 5.1-5.1 2.6 2.6-5.1 5.1L12 20Zm6.6-9.2 1-1a1.2 1.2 0 0 1 1.7 0l.9.9a1.2 1.2 0 0 1 0 1.7l-1 1Z" />
        </svg>
      {/if}
    </button>
    <button
      bind:this={ring}
      type="button"
      class="tchip ring-btn"
      class:hot
      id="usage"
      title={(ctx?.draft ? t('预计上下文占用 {p}%', { p: pct }) : hot ? t('上下文已用 {p}%，即将用尽，点击可压缩', { p: pct }) : t('上下文已用 {p}%', { p: pct })) + cacheHint}
      aria-label={t('上下文与额度') + cacheHint}
      class:cache-hint={!!cacheHint}
      aria-expanded={cxPop.id === 'usage' ? 'true' : undefined}
      onclick={onRing}
    >
      <span class="ring"><svg viewBox="0 0 16 16" aria-hidden="true"><circle class="t" cx="8" cy="8" r="6.2" /><circle class="v" cx="8" cy="8" r="6.2" pathLength="100" stroke-dasharray="{pct} 100" /></svg></span>
      <span class="pct roll" use:rolled={pct + '%'}></span>
    </button>
  </div>
</div>

<style>
  .cache-hint .ring::after { content: ""; position: absolute; right: -2px; top: -2px; width: 5px; height: 5px; border-radius: 50%; background: var(--fg); box-shadow: 0 0 0 1.5px var(--menu); }
  /* 笔和权限图标共用一个坐标系；切开轮廓而不垫底色，悬停时也保留笔尖的留白。 */
  .perm.marked > :global(svg:first-child) { clip-path: polygon(0 0, 100% 0, 100% 36%, 36% 100%, 0 100%); }
  .preset-pen { position: absolute; left: 50%; top: 50%; transform: translate(-50%, -50%); overflow: visible; pointer-events: none; }
</style>
